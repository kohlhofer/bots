// Admin asks for a git connection a shell can use: a card the owner answers on the Approvals page. The card holds the request (a name,
// a GitHub address, a description and why) and never a credential. Its definition is fixed by the code from the address: basic auth as
// x-access-token, a ping, and a `shell` field that lets a shell reach git's three smart-HTTP paths of one repository (an address of a
// repository) or of every repository under an account (an address of an account). Approving is the owner's Add on the card: the
// server writes that definition (POST /api/connections/from-card, the one way `shell` is written other than by hand), the owner's
// token goes to the Keychain through the Apps page's own secret route, and only then is the card marked approved. Files are the truth:
// runs/proposals/git/pending/<id>.json, answered ones in done/.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { readCardFile } from "./approval.ts";
import { CONN_NAME, type Connection } from "./connections.ts";
import { ulid, type House } from "./house.ts";
import { writeAtomic } from "./fsx.ts";
import { cap } from "./owner.ts";
import { ADMIN } from "./persona.ts";
import { localIso } from "./records.ts";
import { escapeControls, hasHidden } from "./text.ts";
import { dropAnswered } from "./pending-cards.ts";
import type { CardKind } from "./cards.ts";

export const MAX_PENDING_GIT = 5;
export const GIT_CARD_ID = /^git_[0-9A-Z]{26}$/;
/** The one host for now: the token kind (x-access-token) and the path shapes are GitHub's. */
export const GIT_HOST = "github.com";
const MAX_TEXT = 500;
/** A connection's description is at most this (src/connections.ts). */
const MAX_DESCRIPTION = 200;
/** A GitHub account or repository name: letters, digits, `-`, `_` and `.`, never `.` or `..`. */
const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;

export type GitCard = {
	id: string;
	persona: string;
	run: string;
	name: string;
	/** `https://github.com/<account>` or `https://github.com/<account>/<repo>`, as checked. */
	url: string;
	description: string;
	why: string;
	hash: string;
	asked_at: string;
	decision?: string;
	decided_at?: string;
	note?: string;
};

const isStr = (v: unknown): v is string => typeof v === "string";
export function isGitCard(c: unknown): c is GitCard {
	if (!c || typeof c !== "object" || Array.isArray(c)) return false;
	const o = c as Record<string, unknown>;
	return ["id", "persona", "run", "name", "url", "description", "why", "hash", "asked_at"].every((k) => isStr(o[k]));
}

const dirs = (house: House) => ({ pending: path.join(house.runsDir(), "proposals", "git", "pending"), done: path.join(house.runsDir(), "proposals", "git", "done") });
type Hashed = Pick<GitCard, "name" | "url" | "description" | "why" | "persona" | "run" | "asked_at">;
/** Everything the card shows, hashed: an edit after the owner looked makes the approve a 409. */
export const gitCardHash = (c: Hashed) => createHash("sha256").update(JSON.stringify(["git-card/1", c.name, c.url, c.description, c.why, c.persona, c.run, c.asked_at])).digest("hex");

/** A GitHub address as one account or one repository, or the sentence for why it is neither. */
export function parseGitUrl(raw: string): { url: string; account: string; repo?: string } | string {
	let u: URL;
	try {
		u = new URL(raw.trim());
	} catch {
		return "the address is not a URL";
	}
	if (u.protocol !== "https:") return "the address is https";
	if (u.hostname !== GIT_HOST || u.port) return `the address is on ${GIT_HOST}: git cards are for GitHub for now`;
	if (u.username || u.password || u.search || u.hash) return "the address has no user name, password, query or fragment";
	const parts = u.pathname.replace(/\/+$/, "").split("/").slice(1);
	if (parts[1]?.endsWith(".git")) parts[1] = parts[1].slice(0, -4);
	if (parts.length < 1 || parts.length > 2 || !parts.every((p) => SEGMENT.test(p))) return `the address is https://${GIT_HOST}/<account> for every repository of an account, or https://${GIT_HOST}/<account>/<repository> for one`;
	return { url: `https://${GIT_HOST}/${parts.join("/")}`, account: parts[0], ...(parts[1] ? { repo: parts[1] } : {}) };
}

/** What a shell may reach, in words, for the card and the prompt: one repository, or every one of an account. */
export function gitReach(url: string): string {
	const g = parseGitUrl(url);
	if (typeof g === "string") return url;
	return g.repo ? `git fetch and push for the repository ${g.account}/${g.repo} only` : `git fetch and push for every repository of ${g.account} that the token you type reaches`;
}

/** The definition an approved card writes: fixed by the code, from the address alone. */
export function gitDefinition(c: Pick<GitCard, "url" | "description">): Record<string, unknown> {
	const g = parseGitUrl(c.url);
	if (typeof g === "string") throw new Error(g);
	const one = !!g.repo;
	return {
		type: "api",
		base_url: g.url,
		description: c.description,
		auth: { kind: "basic", username: "x-access-token" },
		operations: { ping: { method: "GET", path: one ? "/info/refs" : "/{repo}/info/refs", read: true, description: "Check that the token reaches a repository" } },
		shell: one ? true : { paths: ["/{repo}/info/refs", "/{repo}/git-upload-pack", "/{repo}/git-receive-pack"], methods: ["GET", "POST"] },
	};
}

/** Whether a connection is the one a card writes: what the definition gives, compared as parsed (the file's key order does not count). */
export function matchesCard(c: Connection | undefined, card: Pick<GitCard, "url">): boolean {
	if (!c || c.type !== "api") return false;
	const want = gitDefinition({ url: card.url, description: "" });
	const shell = want.shell === true ? true : (want.shell as { paths: string[]; methods: string[] });
	const same = shell === true ? c.shell === true : c.shell !== true && !!c.shell && JSON.stringify(c.shell.paths) === JSON.stringify(shell.paths) && JSON.stringify([...c.shell.methods].sort()) === JSON.stringify([...shell.methods].sort());
	return new URL(c.base_url).href.replace(/\/+$/, "") === String(want.base_url) && c.auth.kind === "basic" && same;
}

function readDir(dir: string): GitCard[] {
	let names: string[] = [];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	return names
		.sort()
		.filter((n) => !n.startsWith(".") && n.endsWith(".json"))
		.flatMap((n) => {
			const c = readCardFile(path.join(dir, n), n.slice(0, -5), isGitCard, "a git card");
			return c ? [c] : [];
		});
}

/** Pending cards. done/ is authoritative: a pending file left beside its answer is removed. */
export function readPendingGit(house: House): GitCard[] {
	const d = dirs(house);
	return dropAnswered(readDir(d.pending), d);
}

export function readGitCard(house: House, id: string): { card: GitCard; done: boolean } | undefined {
	for (const [dir, done] of [
		[dirs(house).done, true],
		[dirs(house).pending, false],
	] as const) {
		const card = readCardFile(path.join(dir, `${id}.json`), id, isGitCard, "a git card");
		if (card) return { card, done };
	}
	return undefined;
}

export type GitCardEnv = {
	house: House;
	now(): number;
	log(line: string): void;
	/** A connection, an mcp.json server or a plugin's name already has it. */
	taken(name: string): boolean;
	added?(c: GitCard): void;
};

/** Why a request cannot be a card, or undefined. */
export function gitRequestProblem(env: GitCardEnv, req: { name: string; url: string; description: string; why: string }): string | undefined {
	if (!CONN_NAME.test(req.name)) return "the name is lowercase letters, digits, - and _, at most 32";
	if (env.taken(req.name)) return `there is already a connection or MCP server called ${req.name}`;
	const g = parseGitUrl(req.url);
	if (typeof g === "string") return g;
	for (const [k, v, max] of [["description", req.description, MAX_DESCRIPTION], ["why", req.why, MAX_TEXT]] as const) if (!v.trim() || v.length > max || /[\r\n]/.test(v) || hasHidden(v)) return `${k} is one line of at most ${max} characters, not empty`;
	const pending = readPendingGit(env.house);
	if (pending.some((c) => c.name === req.name)) return `a card for ${req.name} is already waiting`;
	if (pending.length >= MAX_PENDING_GIT) return `${MAX_PENDING_GIT} git cards are already waiting`;
	return undefined;
}

/** The tool: makes the card once across a crash, or says why not. Returns what the model is told. */
export async function proposeGit(env: GitCardEnv, api: ToolExecutionApi, context: Context, run: string, req: { name: string; url: string; description: string; why: string }): Promise<string> {
	const owner = env.house.owner;
	const told = (id: string, name: string) =>
		`Proposed as card ${id}. Nothing has changed: ${cap(owner.name)} adds ${name} from the card and types its token there, and the outcome comes back as a message. Then propose the persona.md that names it under bots.shell.connections. Never ask ${owner.name} for a token in a message: it is typed on the card only.`;
	const fixed = await api.memo<{ id: string; asked_at: string }>("git-card", { id: `git_${ulid(env.now())}`, asked_at: localIso(env.now()) }, context);
	const already = readGitCard(env.house, fixed.id);
	if (already) return told(fixed.id, already.card.name);
	const r = { name: req.name.trim(), url: req.url.trim(), description: req.description.trim(), why: req.why.trim() };
	const wrong = gitRequestProblem(env, r);
	if (wrong) return `Not proposed: ${wrong}.`;
	const g = parseGitUrl(r.url) as { url: string };
	const shown = { persona: ADMIN, run, name: r.name, url: g.url, description: r.description, why: r.why, asked_at: fixed.asked_at };
	const card: GitCard = { id: fixed.id, ...shown, hash: gitCardHash(shown) };
	writeAtomic(path.join(dirs(env.house).pending, `${card.id}.json`), JSON.stringify(card, null, 2));
	env.log(`EVENT git-card ${card.id} ${card.name}`);
	env.added?.(card);
	return told(card.id, card.name);
}

/** A pending card whose stored hash is that of what it holds, for the Add route: anything else is not one to act on. */
export function pendingGitCard(house: House, id: string): GitCard | string {
	if (!GIT_CARD_ID.test(id)) return "That is not a git card.";
	const found = readGitCard(house, id);
	if (!found || found.done) return "That card is not waiting any more. Reload the page.";
	if (gitCardHash(found.card) !== found.card.hash) return "The card was altered after it was made; refuse it and ask again.";
	return found.card;
}

/** Answers a card: `once` only when the connection it asks for exists as the card defines it and its token is set; `reject` any time. */
export async function answerGit(
	env: GitCardEnv & { emit(type: string, persona: string, run: string, data: unknown): void; tell(text: string, id: string): void; connection(name: string): Connection | undefined; tokenSet(name: string): Promise<boolean> },
	id: string,
	decision: "once" | "reject",
	body: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
	const found = readGitCard(env.house, id);
	if (!found || found.done) return { status: 404, body: { error: `no pending approval ${id}` } };
	const c = found.card;
	const note = typeof body.message === "string" && body.message.trim() ? escapeControls(body.message.trim()).slice(0, MAX_TEXT) : undefined;
	if (decision === "once") {
		if (gitCardHash(c) !== c.hash) return { status: 409, body: { error: "the card was altered after it was made; reject it and ask again" } };
		if (body.hash !== c.hash) return { status: 409, body: { error: "this card is not the one you saw; reload the page and look again" } };
		const conn = env.connection(c.name);
		if (!conn) return { status: 409, body: { error: `${c.name} has not been added yet: press Add on the card` } };
		if (!matchesCard(conn, c)) return { status: 409, body: { error: `the connection called ${c.name} is not the one the card asked for` } };
		if (!(await env.tokenSet(c.name))) return { status: 409, body: { error: `${c.name} has no token yet: type it on the card` } };
	}
	c.decision = decision === "once" ? "approved" : "rejected";
	c.decided_at = localIso(env.now());
	if (note) c.note = note;
	const { pending, done } = dirs(env.house);
	writeAtomic(path.join(done, `${c.id}.json`), JSON.stringify(c, null, 2));
	fs.rmSync(path.join(pending, `${c.id}.json`), { force: true });
	env.emit("approval.removed", c.persona, c.run, { id: c.id });
	env.log(`EVENT git-card-done ${c.id} ${c.decision}`);
	const who = cap(env.house.owner.name);
	env.tell(
		decision === "once"
			? `${who} added the git connection ${c.name} (${gitReach(c.url)}) and typed its token (card ${c.id}). A persona gets it when its persona.md names ${c.name} under bots.shell.connections: propose that next. Its clone URLs must start with ${c.url}/.`
			: `${who} rejected your card ${c.id} for the git connection ${c.name}${note ? `: ${note.replace(/\.+$/, "")}` : ""}.`,
		`git-card-${decision === "once" ? "approved" : "rejected"}-${c.id}`,
	);
	return { status: 200, body: { ok: true } };
}

/** The card as the Approvals page draws it. */
export function gitCardJson(c: GitCard, name: (id: string) => string) {
	return { kind: "git", id: c.id, from: c.persona, from_name: name(c.persona), name: c.name, url: c.url, reach: gitReach(c.url), description: c.description, why: c.why, hash: c.hash, asked_at: c.asked_at };
}

/** The owner's notice that a card waits. */
export const gitCardNotice = (c: GitCard, name: (id: string) => string) => `${cap(name(c.persona))} asks for the git connection ${c.name} (${gitReach(c.url)}): ${c.why}`;

/** The git card as one kind of card (src/cards.ts). */
export const gitCardKind = (env: Parameters<typeof answerGit>[0] & { name(id: string): string }): CardKind<GitCard> => ({
	kind: "git",
	id: GIT_CARD_ID,
	pending: () => readPendingGit(env.house),
	json: (c) => gitCardJson(c, env.name),
	who: (c) => ({ persona: c.persona, run: c.run }),
	notice: (c) => ({ text: gitCardNotice(c, env.name), id: `git-card-${c.id}` }),
	answer: (id, decision, body) => answerGit(env, id, decision, body),
});
