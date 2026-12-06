// Admin asks to add an MCP server: a card the owner answers on the Approvals page. The card holds only the request (a name, the server's
// address, a description, which bots get it and why); it makes nothing and holds no credential. Approving it is the owner's own Add on the
// Apps page, from the card (src/web-connections.ts POST /api/connections/mcp, then the bots' switches, then the sign-in), and the card is marked approved
// only once an app of that name at that address exists. Files are the truth: runs/proposals/apps/pending/<id>.json, answered ones in done/.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { readCardFile } from "./approval.ts";
import { CONN_NAME, parseBase } from "./connections.ts";
import { privateHost } from "./egress.ts";
import { ulid, type House } from "./house.ts";
import { writeAtomic } from "./fsx.ts";
import { cap } from "./owner.ts";
import { ADMIN } from "./persona.ts";
import { localIso } from "./records.ts";
import { escapeControls, hasHidden } from "./text.ts";
import { dropAnswered } from "./pending-cards.ts";
import type { CardKind } from "./cards.ts";

export const MAX_PENDING_APPS = 5;
const MAX_TEXT = 500;

export type AppCard = {
	id: string;
	/** Who asked: the admin. */
	persona: string;
	run: string;
	name: string;
	url: string;
	description: string;
	/** The bots that get the server once it is added. */
	give: string[];
	why: string;
	/** What the owner approves, and sends back. */
	hash: string;
	asked_at: string;
	decision?: string;
	decided_at?: string;
	note?: string;
};

const isStr = (v: unknown): v is string => typeof v === "string";
export function isAppCard(c: unknown): c is AppCard {
	if (!c || typeof c !== "object" || Array.isArray(c)) return false;
	const o = c as Record<string, unknown>;
	return ["id", "persona", "run", "name", "url", "description", "why", "hash", "asked_at"].every((k) => isStr(o[k])) && Array.isArray(o.give) && o.give.every(isStr);
}

const dirs = (house: House) => ({ pending: path.join(house.runsDir(), "proposals", "apps", "pending"), done: path.join(house.runsDir(), "proposals", "apps", "done") });
type Hashed = Pick<AppCard, "name" | "url" | "description" | "give" | "why" | "persona" | "run" | "asked_at">;
/** Everything the card shows, hashed, as a script card's is: an edit of any of it after the owner looked makes the approve a 409. */
export const appCardHash = (c: Hashed) => createHash("sha256").update(JSON.stringify(["app-card/2", c.name, c.url, c.description, c.give, c.why, c.persona, c.run, c.asked_at])).digest("hex");
/** The hash cards were made with before it covered why, who asked, the run and when: what a card still pending from then carries. */
const legacyHash = (c: Hashed) => createHash("sha256").update(JSON.stringify([c.name, c.url, c.description, c.give])).digest("hex");

/**
 * A card as read: one made with the legacy hash, whose four fields still match it, takes the current hash over what it holds now, in
 * memory only, so the page shows and the owner sends the full hash. Anything else keeps its stored hash, and `answerApp` refuses a
 * card whose hash is not that of what it holds.
 */
function upgraded(c: AppCard): AppCard {
	return c.hash !== appCardHash(c) && c.hash === legacyHash(c) ? { ...c, hash: appCardHash(c) } : c;
}

function readDir(dir: string): AppCard[] {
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
			const c = readCardFile(path.join(dir, n), n.slice(0, -5), isAppCard, "an app card");
			return c ? [upgraded(c)] : [];
		});
}

/** Pending cards. done/ is authoritative: a pending file left beside its answer is removed. */
export function readPendingApps(house: House): AppCard[] {
	const d = dirs(house);
	return dropAnswered(readDir(d.pending), d);
}

export function readAppCard(house: House, id: string): { card: AppCard; done: boolean } | undefined {
	for (const [dir, done] of [
		[dirs(house).done, true],
		[dirs(house).pending, false],
	] as const) {
		const card = readCardFile(path.join(dir, `${id}.json`), id, isAppCard, "an app card");
		if (card) return { card: upgraded(card), done };
	}
	return undefined;
}

export type AppCardEnv = {
	house: House;
	now(): number;
	log(line: string): void;
	/** The apps there are, and the names an mcp.json server has: a card for one of them is refused. */
	taken(name: string): boolean;
	/** The bots that can be given an MCP server: every persona but the admin. */
	personas(): string[];
	added?(c: AppCard): void;
};

/** Why a request cannot be a card, or undefined. */
export function appRequestProblem(env: AppCardEnv, req: { name: string; url: string; description: string; give: string[]; why: string }): string | undefined {
	if (!CONN_NAME.test(req.name)) return "the name is lowercase letters, digits, - and _, at most 32";
	if (env.taken(req.name)) return `there is already an app or MCP server called ${req.name}`;
	let u: URL;
	try {
		u = parseBase(req.url, "the address", { query: true });
	} catch (err) {
		return (err as Error).message;
	}
	// Admin's address is a request someone else wrote: never one on this computer or its network. The owner's own Add may use one.
	if (privateHost(u.hostname)) return `the address is on this computer or its network (${u.hostname}); only ${env.house.owner.name} adds such a server, on the Apps page`;
	for (const [k, v] of [["description", req.description], ["why", req.why]] as const) if (v.length > MAX_TEXT || /[\r\n]/.test(v) || hasHidden(v)) return `${k} is one line of at most ${MAX_TEXT} characters`;
	if (!req.why.trim()) return "say why, in one line";
	const known = new Set(env.personas());
	const bad = req.give.filter((p) => !known.has(p));
	if (bad.length) return `${bad.join(", ")} ${bad.length === 1 ? "is not a bot" : "are not bots"} that can be given an MCP server (the admin gets none)`;
	if (new Set(req.give).size !== req.give.length) return "give names a bot twice";
	if (readPendingApps(env.house).some((c) => c.name === req.name)) return `a card to add ${req.name} is already waiting`;
	if (readPendingApps(env.house).length >= MAX_PENDING_APPS) return `${MAX_PENDING_APPS} app cards are already waiting`;
	return undefined;
}

/** The tool: makes the card once across a crash, or says why not. Returns what the model is told. */
export async function proposeApp(env: AppCardEnv, api: ToolExecutionApi, context: Context, run: string, req: { name: string; url: string; description: string; give: string[]; why: string }): Promise<string> {
	const owner = env.house.owner;
	const told = (id: string) =>
		`Proposed as card ${id}. Nothing has changed: ${cap(owner.name)} adds it from the card, signs in where the server asks for it, and the outcome comes back as a message. Never ask ${owner.name} for a token or password in a message: secrets are typed on the Apps page only.`;
	const fixed = await api.memo<{ id: string; asked_at: string }>("app-card", { id: `app_${ulid(env.now())}`, asked_at: localIso(env.now()) }, context);
	if (readAppCard(env.house, fixed.id)) return told(fixed.id);
	const r = { ...req, name: req.name.trim(), url: req.url.trim(), description: req.description.trim(), why: req.why.trim() };
	const wrong = appRequestProblem(env, r);
	if (wrong) return `Not proposed: ${wrong}.`;
	const shown = { persona: ADMIN, run, name: r.name, url: r.url, description: r.description, give: r.give, why: r.why, asked_at: fixed.asked_at };
	const card: AppCard = { id: fixed.id, ...shown, hash: appCardHash(shown) };
	writeAtomic(path.join(dirs(env.house).pending, `${card.id}.json`), JSON.stringify(card, null, 2));
	env.log(`EVENT app-card ${card.id} ${card.name}`);
	env.added?.(card);
	return told(card.id);
}

/** Answers a card: `once` only when an app of its name at its address exists (the owner's Add from the card made it), `reject` any time. */
export function answerApp(
	env: AppCardEnv & { emit(type: string, persona: string, run: string, data: unknown): void; tell(text: string, id: string): void; app(name: string): { url: string } | undefined },
	id: string,
	decision: "once" | "reject",
	body: Record<string, unknown>,
): { status: number; body: unknown } {
	const found = readAppCard(env.house, id);
	if (!found || found.done) return { status: 404, body: { error: `no pending approval ${id}` } };
	const c = found.card;
	const note = typeof body.message === "string" && body.message.trim() ? escapeControls(body.message.trim()).slice(0, MAX_TEXT) : undefined;
	if (decision === "once") {
		if (appCardHash(c) !== c.hash) return { status: 409, body: { error: "the card was altered after it was made; reject it and ask again" } };
		if (body.hash !== c.hash) return { status: 409, body: { error: "this card is not the one you saw; reload the page and look again" } };
		const app = env.app(c.name);
		if (!app) return { status: 409, body: { error: `${c.name} has not been added yet: press Add on the card` } };
		if (app.url !== new URL(c.url).href) return { status: 409, body: { error: `the app called ${c.name} talks to another address than the card asked for` } };
	}
	c.decision = decision === "once" ? "approved" : "rejected";
	c.decided_at = localIso(env.now());
	if (note) c.note = note;
	const { pending, done } = dirs(env.house);
	writeAtomic(path.join(done, `${c.id}.json`), JSON.stringify(c, null, 2));
	fs.rmSync(path.join(pending, `${c.id}.json`), { force: true });
	env.emit("approval.removed", c.persona, c.run, { id: c.id });
	env.log(`EVENT app-card-done ${c.id} ${c.decision}`);
	const who = cap(env.house.owner.name);
	env.tell(
		decision === "once"
			? `${who} added the MCP server ${c.name}${c.give.length ? ` and gave it to ${c.give.join(", ")}` : ""} (card ${c.id}). A sign-in it needs is ${env.house.owner.name}'s to finish on the Apps page.`
			: `${who} rejected your card ${c.id} to add ${c.name}${note ? `: ${note.replace(/\.+$/, "")}` : ""}.`,
		`app-card-${decision === "once" ? "approved" : "rejected"}-${c.id}`,
	);
	return { status: 200, body: { ok: true } };
}

/** The card as the Approvals page draws it. */
export function appCardJson(c: AppCard, name: (id: string) => string) {
	return { kind: "app", id: c.id, from: c.persona, from_name: name(c.persona), name: c.name, url: c.url, description: c.description, give: c.give.map((p) => ({ id: p, name: name(p) })), why: c.why, hash: c.hash, asked_at: c.asked_at };
}

/** The owner's notice that a card waits. */
export const appCardNotice = (c: AppCard, name: (id: string) => string) => `${cap(name(c.persona))} asks to add the MCP server ${c.name} (${new URL(c.url).host})${c.give.length ? ` for ${c.give.map(name).join(", ")}` : ""}: ${c.why}`;

/** The app card as one kind of card (src/cards.ts). */
export const appCardKind = (env: Parameters<typeof answerApp>[0] & { name(id: string): string }): CardKind<AppCard> => ({
	kind: "app",
	id: /^app_[0-9A-Z]{26}$/,
	pending: () => readPendingApps(env.house),
	json: (c) => appCardJson(c, env.name),
	who: (c) => ({ persona: c.persona, run: c.run }),
	notice: (c) => ({ text: appCardNotice(c, env.name), id: `app-card-${c.id}` }),
	answer: (id, decision, body) => answerApp(env, id, decision, body),
});
