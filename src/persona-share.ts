// Sharing a persona: export one to a folder or a zip someone else can import, and import one as a card the owner approves.
// An export holds persona.md and the persona's skills, with whatever belongs to this house left out (memory, records, schedules,
// scripts, the shell's folders and secrets) and secret-shaped text scrubbed. An import reads a folder, a zip or a public GitHub
// folder, drops what this house lacks, and becomes a persona proposal (src/proposal.ts) with its skills: nothing is written
// until the owner approves it on Approvals. Only the owner's routes and the CLI reach it; no persona tool does.
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { CMD } from "./cmd-name.ts";
import { type LimitDefaults } from "./config.ts";
import { PERSONA, split, ulid, type House } from "./house.ts";
import { ADMIN, optInNames, parsePersona, RESERVED, RETIRED, type McpCheck } from "./persona.ts";
import { check, MAX_PENDING, readPending, yamlNodes, type Proposal } from "./proposal.ts";
import { localIso } from "./records.ts";
import { checkSkill, listSkills, MAX_SKILLS, parseSkill, readSkill, type Skill } from "./skills.ts";
import { CREDENTIALS } from "./surface.ts";
import { escapeControls, hasHidden, sha256 } from "./text.ts";
import { makeZip, readZip } from "./zip.ts";

/** At most this many names in a shared folder, and this many bytes of the files read. */
export const MAX_FILES = 200;
export const MAX_READ = 512 * 1024;
/** The largest zip the import takes. */
export const MAX_ZIP = 2 * 1024 * 1024;
export const README = "README.md";

export type ExportFile = { path: string; text: string };
export type Exported = { id: string; files: ExportFile[]; leftOut: string[]; scrubbed: number; warnings: string[] };

// ---- secrets ----

const PEM = /-----BEGIN ([A-Z ]{3,})-----[\s\S]*?(?:-----END \1-----|$)/g;

/** Text with every credential-shaped value (the kinds `credentialIn` knows, src/surface.ts) and every given value replaced by a mark, and how many went. */
export function scrub(text: string, values: string[] = []): { text: string; count: number } {
	let count = 0;
	const mark = (kind: string) => () => {
		count++;
		return `[removed: ${kind}]`;
	};
	let out = text.replace(PEM, mark("a private key block"));
	for (const v of values) {
		if (v.length < 8 || !out.includes(v)) continue;
		const parts = out.split(v);
		count += parts.length - 1;
		out = parts.join("[removed: a secret of this house]");
	}
	for (const [kind, re] of CREDENTIALS) out = out.replace(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`), mark(kind));
	return { text: out, count };
}

// ---- export ----

const comment = (s: string) => `# ${s.replace(/[\r\n]+/g, " ")}`;

/** The frontmatter as text: YAML for the map, then the comment lines, nothing when both are empty. */
function renderFront(front: Record<string, unknown>, comments: string[], body: string): string {
	const yaml = Object.keys(front).length ? YAML.stringify(front, { lineWidth: 0 }) : "";
	return `---\n${yaml}${comments.map((c) => `${comment(c)}\n`).join("")}---\n${body}`;
}

/**
 * `text` with each word of `words` (the owner's name or id, case ignored, a whole word) replaced with "the owner", or "The owner" where a
 * sentence or line starts; a possessive keeps its 's. A mention joined to an address, a path or another word (`alex@x.com`, `/alex/`,
 * `alex-bot`) is left as it is: replacing it would break what it names.
 */
export function unname(text: string, words: string[]): { text: string; count: number } {
	let count = 0;
	let out = text;
	for (const w of words) {
		const esc = w.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const re = new RegExp(`(^|[^\\p{L}\\p{N}_@./\\\\-])${esc}(?![\\p{L}\\p{N}_@/\\\\-])(?!\\.[\\p{L}\\p{N}])`, "giu");
		out = out.replace(re, (_m, before: string, at: number, all: string) => {
			count++;
			const start = /(?:(?:^|\n)[\t ]*(?:[-*>#]+[\t ]*)?|[.!?]\s+)$/u.test(all.slice(0, at + before.length));
			return `${before}${start ? "The owner" : "the owner"}`;
		});
	}
	return { text: out, count };
}

/** How often `word` stands as a word in `text`, case ignored. */
function mentions(text: string, word: string): number {
	if (!word.trim()) return 0;
	const re = new RegExp(`(^|[^\\p{L}\\p{N}_])${word.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[^\\p{L}\\p{N}_])`, "giu");
	return [...text.matchAll(re)].length;
}

/**
 * What an export of `id` holds: persona.md with its schedule and jobs turned into comments and its shell's folders, environment and
 * secrets left out, each skill, and a README that says what was left out. Every text is scrubbed of credential-shaped values and of the
 * `secrets` given (the house's token). Throws why it cannot.
 */
export function exportPersona(house: House, id: string, secrets: string[] = []): Exported {
	if (!PERSONA.test(id)) throw new Error(`${JSON.stringify(id.slice(0, 40))} is not a persona id`);
	if (id === ADMIN) throw new Error("the admin is the house's own, and every house has one: it is not shared");
	let raw: string;
	try {
		raw = fs.readFileSync(path.join(house.personaDir(id), "persona.md"), "utf8");
	} catch {
		throw new Error(`there is no persona ${id}`);
	}
	const { yaml, body } = split(raw.replace(/\r\n/g, "\n"));
	const front = ((yaml.trim() ? YAML.parse(yaml) : {}) ?? {}) as Record<string, unknown>;
	const leftOut = [
		"its memory (memory.md) and what it learned about you",
		"its conversation, run records, problems and corrections",
		"its own schedules (schedule.json)",
		"cards, approvals and the calls you always allow",
		"the model, connection secrets and keys: those are the house's",
		`About you (about-${house.owner.id}.md)`,
		"its work folder and workspace files",
	];
	const comments: string[] = [];
	const bots = front.bots && typeof front.bots === "object" && !Array.isArray(front.bots) ? { ...(front.bots as Record<string, unknown>) } : undefined;
	if (bots) {
		const sched = bots.schedule;
		const crons = typeof sched === "string" ? [sched] : Array.isArray(sched) ? sched.filter((s): s is string => typeof s === "string") : [];
		if (crons.length) {
			comments.push("Its schedule is off in this copy. To turn it on, put these lines under When it runs on its Setup page:");
			for (const c of crons) comments.push(`  ${c}`);
			leftOut.push("its schedule: kept in persona.md as a comment, and off");
		}
		delete bots.schedule;
		const jobs = Array.isArray(bots.jobs) ? (bots.jobs as Record<string, unknown>[]) : [];
		if (jobs.length) {
			comments.push("Its scripts are not in this copy; each ran on a cron:");
			for (const j of jobs) comments.push(`  job ${String(j?.id)} ran script ${String(j?.script)} on ${String(j?.cron)}`);
			leftOut.push(`its scripts and the ${jobs.length === 1 ? "job" : "jobs"} that ran them (scripts reach a house only on a card its owner approves)`);
		}
		delete bots.jobs;
		const sh = bots.shell && typeof bots.shell === "object" && !Array.isArray(bots.shell) ? (bots.shell as Record<string, unknown>) : undefined;
		if (sh) {
			const gone = ["write", "read", "env", "secrets", "connections"].filter((k) => Array.isArray(sh[k]) && (sh[k] as unknown[]).length);
			if (gone.length) leftOut.push(`its shell's ${gone.join(", ")} (folders and secrets of this computer)`);
			if (Array.isArray(sh.hosts) && sh.hosts.length) bots.shell = { hosts: sh.hosts };
			else delete bots.shell;
		}
		if (Object.keys(bots).length) front.bots = bots;
		else delete front.bots;
	}
	let scrubbed = 0;
	let renamed = 0;
	const owner = house.owner;
	// The words that name the owner: the whole name when the house has one, and the id unless it is the generic `owner`.
	const words = [owner.named ? owner.name : "", owner.id !== "owner" ? owner.id : ""].filter((w, i, all) => w.trim() && all.findIndex((x) => x.toLowerCase() === w.toLowerCase()) === i);
	const clean = (t: string) => {
		const s = scrub(t, secrets);
		scrubbed += s.count;
		const r = unname(s.text, words);
		renamed += r.count;
		return r.text;
	};
	if (typeof front.description === "string") front.description = clean(front.description);
	const files: ExportFile[] = [{ path: "persona.md", text: renderFront(front, comments, clean(body)) }];
	for (const info of listSkills(house, id)) {
		const sk = readSkill(house, id, info.name);
		if (!sk) continue;
		files.push({ path: `skills/${sk.name}.md`, text: `---\nsummary: ${clean(sk.summary)}\n---\n${clean(sk.body)}` });
	}
	if (renamed) leftOut.push(`your name: ${renamed} ${renamed === 1 ? "mention" : "mentions"} replaced with "the owner"`);
	const warnings: string[] = [];
	// What could not be replaced safely (inside an address, a path or a word joined to it, or a part of a longer name) is left as written and named.
	const parts = owner.named ? owner.name.split(/\s+/).filter((p) => p.length >= 3 && !words.some((w) => w.toLowerCase() === p.toLowerCase())) : [];
	const left = [...words, ...parts];
	for (const f of files) {
		const n = left.reduce((a, w) => a + mentions(f.text, w), 0);
		if (n) warnings.push(`${f.path} still names you ${n === 1 ? "once" : `${n} times`} where it could not be replaced safely (${left.join(", ")}): read it before you share it`);
	}
	if (renamed) warnings.push(`${renamed} ${renamed === 1 ? "mention" : "mentions"} of you replaced with "the owner"`);
	if (scrubbed) warnings.push(`${scrubbed} ${scrubbed === 1 ? "value that looked" : "values that looked"} like a key or token ${scrubbed === 1 ? "was" : "were"} replaced with [removed: ...]`);
	files.push({ path: README, text: readme(id, front, files, leftOut, scrubbed) });
	return { id, files, leftOut, scrubbed, warnings };
}

function readme(id: string, front: Record<string, unknown>, files: ExportFile[], leftOut: string[], scrubbed: number): string {
	const skills = files.filter((f) => f.path.startsWith("skills/")).map((f) => f.path.slice(7, -3));
	const title = typeof front.name === "string" ? `${front.name} (${id})` : id;
	return [
		`# ${title}`,
		"",
		typeof front.description === "string" ? `${front.description}\n` : "",
		`A persona shared from a bots house: its instructions (persona.md) and ${skills.length ? `its skills (${skills.join(", ")})` : "no skills"}.`,
		"",
		"## Import it",
		"",
		"On the Bots page, press Import a bot and give this folder as a zip, or its address on GitHub. From a terminal: `bots persona import <this folder>`.",
		"Nothing is written until you approve the card on Approvals. Its schedule arrives off, a tool your house does not have is left out, and its MCP servers and connections never come in: ask your Admin for them. The card names everything left out.",
		"",
		"## Left out",
		"",
		...leftOut.map((l) => `- ${l}`),
		...(scrubbed ? [`- ${scrubbed} ${scrubbed === 1 ? "value that looked" : "values that looked"} like a key or token, marked [removed: ...]`] : []),
		"",
	].join("\n");
}

/** Writes an export: a folder (refused when it exists and is not empty) or, for a path ending in .zip, one zip file (refused when it exists). */
export function writeExport(dest: string, ex: Exported): string {
	const out = path.resolve(dest);
	if (out.endsWith(".zip")) {
		if (fs.existsSync(out)) throw new Error(`${out} already exists`);
		fs.writeFileSync(out, zipOf(ex), { flag: "wx" });
		return out;
	}
	let entries: string[] = [];
	try {
		entries = fs.readdirSync(out);
	} catch {}
	if (entries.length) throw new Error(`${out} already exists and is not empty`);
	for (const f of ex.files) {
		const p = path.join(out, f.path);
		fs.mkdirSync(path.dirname(p), { recursive: true });
		fs.writeFileSync(p, f.text, { flag: "wx" });
	}
	return out;
}

/** The export as one zip, its files under a folder named for the persona. */
export const zipOf = (ex: Exported): Buffer => makeZip(ex.files.map((f) => ({ path: `${ex.id}/${f.path}`, data: Buffer.from(f.text, "utf8") })));

// ---- the sources an import reads ----

/** What an import was given: each path in it, with its bytes where they were read (persona.md and skills), or null where only the name is known. */
export type Bundle = { files: Map<string, Buffer | null>; source: string; name: string };

/** Whether a path's bytes are read: only what can come in. */
const wanted = (p: string) => p === "persona.md" || /^skills\/[^/]+\.md$/.test(p) || /^skills\/[^/]+\/SKILL\.md$/.test(p);

/** The paths without a folder every one of them shares, when persona.md is not at the top (a zip of a folder). */
function unwrap(files: Map<string, Buffer | null>): Map<string, Buffer | null> {
	if (files.has("persona.md")) return files;
	const tops = new Set([...files.keys()].map((p) => p.split("/")[0]));
	const [top] = tops;
	if (tops.size !== 1 || ![...files.keys()].every((p) => p.startsWith(`${top}/`))) return files;
	return new Map([...files].map(([p, d]) => [p.slice(top.length + 1), d]));
}

/** A persona id from a folder or file name: lower case, other characters as `-`, at most 32. */
export const idFrom = (name: string): string =>
	name
		.toLowerCase()
		.replace(/\.zip$/, "")
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^[-_]+|[-_]+$/g, "")
		.slice(0, 32);

/** A folder on this computer. Links are not followed, and only regular files count. */
export function readFolder(dir: string): Bundle {
	const root = path.resolve(dir);
	if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${root} is not a folder`);
	const files = new Map<string, Buffer | null>();
	let read = 0;
	const walk = (rel: string, depth: number) => {
		for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			if (e.name === ".DS_Store" || e.name === ".git") continue;
			const p = rel ? `${rel}/${e.name}` : e.name;
			if (files.size >= MAX_FILES) throw new Error(`${root} holds more than ${MAX_FILES} files`);
			if (e.isDirectory() && depth < 4) walk(p, depth + 1);
			else if (e.isFile()) {
				let data: Buffer | null = null;
				if (wanted(p)) {
					data = fs.readFileSync(path.join(root, p));
					read += data.length;
					if (read > MAX_READ) throw new Error(`its files come to more than ${MAX_READ / 1024} KB`);
				}
				files.set(p, data);
			} else files.set(p, null);
		}
	};
	walk("", 0);
	return { files: unwrap(files), source: root, name: path.basename(root) };
}

/** A zip's bytes. */
export function readZipBundle(buf: Buffer, name: string): Bundle {
	if (buf.length > MAX_ZIP) throw new Error(`the zip is over ${MAX_ZIP / 1024 / 1024} MB`);
	const files = new Map<string, Buffer | null>();
	for (const e of readZip(buf, { files: MAX_FILES, bytes: MAX_READ * 4 })) files.set(e.path, e.data);
	return { files: unwrap(files), source: name, name: name.replace(/\.zip$/i, "") };
}

export type GitHubPlace = { owner: string; repo: string; ref?: string; dir: string };
const GH_NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/** Where a GitHub address points: a repository, a folder in it (`/tree/<ref>/<path>`) or its persona.md (`/blob/...` or raw). Throws for anything else. */
export function parseGitHub(address: string): GitHubPlace {
	let u: URL;
	try {
		u = new URL(address.trim());
	} catch {
		throw new Error("that is not an address");
	}
	if (u.protocol !== "https:") throw new Error("only an https address is imported");
	if (u.username || u.password || u.port) throw new Error("the address may not carry a name, password or port");
	const parts = u.pathname.split("/").filter(Boolean).map(decodeURIComponent);
	if (parts.some((p) => p === ".." || p === "." || p.includes("\\"))) throw new Error("the address has a . or .. in its path");
	const fileDir = (rest: string[]) => {
		if (rest.at(-1) !== "persona.md") throw new Error("a file address must point at a persona.md");
		return rest.slice(0, -1).join("/");
	};
	let place: GitHubPlace;
	if (u.hostname === "github.com" || u.hostname === "www.github.com") {
		const [owner, repo, kind, ref, ...rest] = parts;
		if (!owner || !repo) throw new Error("a GitHub address names a repository: https://github.com/<owner>/<repo>");
		const r = repo.replace(/\.git$/, "");
		if (kind === undefined) place = { owner, repo: r, dir: "" };
		else if ((kind === "tree" || kind === "blob") && ref) place = { owner, repo: r, ref, dir: kind === "blob" ? fileDir(rest) : rest.join("/") };
		else throw new Error("a GitHub address is a repository, a folder in it (…/tree/<branch>/<folder>) or its persona.md");
	} else if (u.hostname === "raw.githubusercontent.com") {
		const [owner, repo, ref, ...rest] = parts;
		if (!owner || !repo || !ref) throw new Error("a raw address names a file: https://raw.githubusercontent.com/<owner>/<repo>/<branch>/…/persona.md");
		place = { owner, repo, ref, dir: fileDir(rest) };
	} else throw new Error("only a public GitHub address is imported (github.com or raw.githubusercontent.com)");
	if (!GH_NAME.test(place.owner) || !GH_NAME.test(place.repo) || (place.ref !== undefined && !GH_NAME.test(place.ref.replace(/\//g, "")))) throw new Error("the address names an owner, repository or branch GitHub would not");
	return place;
}

type Listing = { type: string; name: string; path: string; download_url: string | null; size: number }[];

/**
 * A public GitHub folder, read through GitHub's contents API with no credentials (so a private repository is not found) and each file
 * from raw.githubusercontent.com. A redirect is refused, so nothing is fetched from any other host.
 */
export async function readGitHub(address: string, fetchFn: typeof fetch = fetch): Promise<Bundle> {
	const at = parseGitHub(address);
	const headers = { accept: "application/vnd.github+json", "user-agent": "bots-persona-import" };
	const enc = (p: string) => p.split("/").map(encodeURIComponent).join("/");
	const list = async (dir: string): Promise<Listing> => {
		const url = `https://api.github.com/repos/${enc(at.owner)}/${enc(at.repo)}/contents/${enc(dir)}${at.ref ? `?ref=${encodeURIComponent(at.ref)}` : ""}`;
		let res: Response;
		try {
			res = await fetchFn(url, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
		} catch (err) {
			throw new Error(`GitHub could not be reached: ${(err as Error).message}`);
		}
		if (res.status === 404) throw new Error(`GitHub has nothing public at ${at.owner}/${at.repo}${dir ? `/${dir}` : ""}${at.ref ? ` on ${at.ref}` : ""}: the repository is private, or the address is wrong. Only a public repository can be imported`);
		if (!res.ok) throw new Error(`GitHub answered ${res.status}${res.status === 403 || res.status === 429 ? " (too many requests from this computer; try again in an hour)" : ""}`);
		const out = (await res.json()) as unknown;
		if (!Array.isArray(out)) throw new Error(`${dir || "the address"} is a file, not a folder`);
		return out as Listing;
	};
	const files = new Map<string, Buffer | null>();
	let read = 0;
	const get = async (rel: string, url: string | null) => {
		if (!url || !url.startsWith("https://raw.githubusercontent.com/")) throw new Error(`GitHub gave no plain address for ${rel}`);
		const res = await fetchFn(url, { headers: { "user-agent": headers["user-agent"] }, redirect: "error", signal: AbortSignal.timeout(15_000) });
		if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${rel}`);
		const data = Buffer.from(await res.arrayBuffer());
		read += data.length;
		if (read > MAX_READ) throw new Error(`its files come to more than ${MAX_READ / 1024} KB`);
		files.set(rel, data);
	};
	const base = at.dir;
	const relOf = (p: string) => (base ? p.slice(base.length + 1) : p);
	const walk = async (dir: string, depth: number) => {
		for (const e of await list(dir)) {
			if (files.size >= MAX_FILES) throw new Error(`the folder holds more than ${MAX_FILES} files`);
			const rel = relOf(e.path);
			// Only what can come in is read; the rest is named so the card can say it was left out. Folders under skills/ are looked into, to see what a skill bundles.
			if (e.type === "dir" && (rel === "skills" || (/^skills\/[^/]+$/.test(rel) && depth < 3))) await walk(e.path, depth + 1);
			else if (e.type === "file" && wanted(rel)) await get(rel, e.download_url);
			else files.set(e.type === "dir" ? `${rel}/` : rel, null);
		}
	};
	await walk(base, 0);
	const name = base ? base.split("/").at(-1)! : at.repo;
	return { files, source: `https://github.com/${at.owner}/${at.repo}${at.ref ? `/tree/${at.ref}` : ""}${base ? `/${base}` : ""}`, name };
}

// ---- the import ----

export type ImportContext = {
	house: House;
	mcpCheck: McpCheck;
	limits: LimitDefaults;
	/** Whether the house has a secret file by this name (for bots.shell.secrets). */
	hasSecret(name: string): boolean;
	scriptProblem?: (script: string) => string | undefined;
	shellProblem?: (p: string) => string | undefined;
};
export type ImportPlan = { target: string; content: string; skills: Skill[]; notes: string[]; warnings: string[]; source: string };

const utf8 = (b: Buffer, what: string): string => {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(b).replace(/\r\n/g, "\n");
	} catch {
		throw new Error(`${what} is not UTF-8 text`);
	}
};
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : typeof v === "string" ? [v] : []);
const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Whether an id is free for a new persona: no folder, no proposal waiting for it, not reserved, not the owner's. */
function taken(house: House, id: string, pending: Proposal[]): boolean {
	return id === ADMIN || RESERVED.includes(id) || id === house.owner.id || fs.existsSync(house.personaDir(id)) || pending.some((p) => p.target === id);
}

/** The skills of a bundle, each checked as a save is; one that cannot come in is left out with a note. */
function skillsOf(files: Map<string, Buffer | null>, notes: string[]): Skill[] {
	const out: Skill[] = [];
	const folders = new Map<string, string[]>();
	for (const p of files.keys()) {
		const m = /^skills\/([^/]+)\/(.+)$/.exec(p);
		if (m) folders.set(m[1], [...(folders.get(m[1]) ?? []), m[2]]);
	}
	const add = (name: string, summary: unknown, body: string) => {
		const why = checkSkill(name, summary, body);
		if (why) return notes.push(`skill ${escapeControls(name.slice(0, 48))} left out: ${why}`);
		if (out.some((s) => s.name === name)) return notes.push(`skill ${name} left out: there are two by that name`);
		if (out.length >= MAX_SKILLS) return notes.push(`skill ${name} left out: a persona has at most ${MAX_SKILLS} skills`);
		out.push({ name, summary: String(summary).trim(), body });
	};
	for (const [p, data] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
		let m = /^skills\/([^/]+)\.md$/.exec(p);
		if (m && data) {
			const { summary, body } = parseSkill(utf8(data, p));
			add(m[1], summary, body);
			continue;
		}
		m = /^skills\/([^/]+)\/SKILL\.md$/.exec(p);
		if (!m || !data) continue;
		// The rule of `skill import`: a skill that bundles files (scripts/, references/, assets/) is not a text-only skill, and does not come in.
		const extra = (folders.get(m[1]) ?? []).filter((f) => f !== "SKILL.md");
		if (extra.length) {
			notes.push(`skill ${escapeControls(m[1])} left out: it bundles ${escapeControls([...new Set(extra.map((f) => f.split("/")[0]))].slice(0, 4).join(", "))}; only a skill that is text alone comes in, and a script reaches this house only on a script card`);
			continue;
		}
		let front: Record<string, unknown> = {};
		let body: string;
		try {
			const s = split(utf8(data, p));
			const f = YAML.parse(s.yaml);
			if (isMap(f)) front = f;
			body = s.body.replace(/^\n+/, "");
		} catch (err) {
			notes.push(`skill ${escapeControls(m[1])} left out: its SKILL.md does not read (${escapeControls((err as Error).message.split("\n")[0])})`);
			continue;
		}
		add(m[1], front.description, body);
	}
	return out;
}

/**
 * Plans an import: the persona.md that would be written, its skills and what was left out, each said in a note. Throws why the whole of it
 * is refused: no persona.md, one this runtime would not load (an unknown key among them), or nothing the card's own check passes.
 */
export function planImport(b: Bundle, ctx: ImportContext, as?: string): ImportPlan {
	const notes: string[] = [];
	const raw = b.files.get("persona.md");
	if (!raw) throw new Error("there is no persona.md at its top");
	const text = utf8(raw, "persona.md").replace(/^﻿/, "");
	if (!text.startsWith("---\n")) throw new Error("persona.md must start with a --- frontmatter line");
	if (hasHidden(text)) throw new Error("persona.md has control, bidi or zero-width characters");
	const { yaml, body } = split(text);
	const nodes = yamlNodes(yaml);
	if (nodes) throw new Error(`persona.md: ${nodes}`);
	// The shape first, with today's parser and nothing of this house: an unknown key, a bad cron or a bad value refuses the import whole.
	try {
		parsePersona("imported", text, {}, ctx.limits);
	} catch (err) {
		throw new Error(`persona.md would not load here: ${(err as Error).message}`);
	}
	const front = (YAML.parse(yaml) ?? {}) as Record<string, unknown>;
	for (const k of Object.keys(front)) if (RETIRED.has(k)) delete front[k];
	const bots = isMap(front.bots) ? front.bots : {};
	for (const k of Object.keys(bots))
		if (RETIRED.has(k) || k === "skills") {
			delete bots[k];
			notes.push(`bots.${k} left out: this runtime ignores it`);
		}
	if (isMap(bots.workers)) for (const k of Object.keys(bots.workers)) if (RETIRED.has(k)) delete bots.workers[k];
	// The source's own comment lines come along (an export's schedule is one), then this import's.
	const comments = yaml
		.split("\n")
		.filter((l) => l.startsWith("#"))
		.slice(0, 40)
		.map((l) => l.replace(/^# ?/, ""));
	const crons = list(bots.schedule);
	if (crons.length) {
		comments.push("Its schedule came in off. To turn it on, put these lines under When it runs on its Setup page:");
		for (const c of crons) comments.push(`  ${c}`);
		notes.push(`its schedule arrives off (${crons.join("; ")}): turn it on under When it runs on its Setup page`);
	}
	delete bots.schedule;
	const jobs = Array.isArray(bots.jobs) ? bots.jobs : [];
	if (jobs.length) notes.push(`${jobs.length === 1 ? "its job" : `its ${jobs.length} jobs`} left out (${jobs.map((j) => (isMap(j) ? `${String(j.id)}: ${String(j.script)}` : "?")).join(", ")}): scripts are never imported; a script reaches this house only on a script card`);
	delete bots.jobs;
	const mc = ctx.mcpCheck;
	// Tools this house gives, and can run here.
	const known = optInNames(mc.catalog);
	const tools = list(bots.tools);
	const keep = tools.filter((t) => {
		if (mc.catalog && !known.includes(t)) return !notes.push(`tool ${t} left out: no plugin here gives it`);
		const here = (t === "shell" || t === "build") && mc.notHere?.(t);
		if (here) return !notes.push(`tool ${t} left out: ${here}`);
		return true;
	});
	if (tools.length) bots.tools = keep;
	if (!keep.length) delete bots.tools;
	if (isMap(bots.workers)) {
		const wt = list(bots.workers.tools);
		const wk = wt.filter((t) => keep.includes(t) && (!mc.catalog || mc.catalog.get(t)?.workers === true));
		for (const t of wt) if (!wk.includes(t)) notes.push(`worker tool ${t} left out: this house does not give it to workers`);
		if (wt.length) bots.workers.tools = wk;
	}
	// Every MCP and connection grant is dropped, even one this house has by the same name: the same name here may be another server or
	// another account, so the owner wires them afterwards through Admin's cards, each said in full.
	const mcp = list(bots.mcp);
	if (mcp.length) notes.push(`MCP ${mcp.length === 1 ? "grant" : "grants"} left out (${mcp.join(", ")}): ask Admin to give it MCP tools here`);
	delete bots.mcp;
	const conns = Object.entries(isMap(bots.connections) ? bots.connections : {});
	if (conns.length) notes.push(`connection ${conns.length === 1 ? "grant" : "grants"} left out (${conns.map(([n, ops]) => `${n}: ${list(ops).join(", ")}`).join("; ")}): ask Admin to give it connections here`);
	delete bots.connections;
	if (isMap(bots.shell)) {
		const sh = bots.shell;
		for (const key of ["write", "read"] as const) {
			const paths = list(sh[key]).filter((p) => {
				const why = ctx.shellProblem ? ctx.shellProblem(p) : "cannot be checked here";
				return why ? !notes.push(`shell folder ${p} left out: it ${why}`) : true;
			});
			if (paths.length) sh[key] = paths;
			else delete sh[key];
		}
		const secrets = list(sh.secrets).filter((s) => ctx.hasSecret(s) || !notes.push(`shell secret ${s} left out: this house has no secret by that name`));
		if (secrets.length) sh.secrets = secrets;
		else delete sh.secrets;
		const sc = list(sh.connections);
		if (sc.length) notes.push(`shell ${sc.length === 1 ? "connection" : "connections"} left out (${sc.join(", ")}): ask Admin to give its shell connections here`);
		delete sh.connections;
		if (!Object.keys(sh).length) delete bots.shell;
	}
	if (bots.runs_on !== undefined && bots.runs_on !== "mac" && mc.notHere?.("shell")) {
		notes.push(`runs_on ${String(bots.runs_on)} left out: ${mc.notHere("shell")}`);
		delete bots.runs_on;
	}
	if (Object.keys(bots).length) front.bots = bots;
	else delete front.bots;
	const content = renderFront(front, comments, body);
	// What else the folder held: named, never read.
	const other = [...b.files.keys()].filter((p) => p !== "persona.md" && !/^readme(\.md)?$/i.test(p) && !p.startsWith("skills/"));
	const scripts = other.filter((p) => p.split("/")[0] === "scripts");
	if (scripts.length) notes.push(`scripts/ left out: scripts are never imported; a script reaches this house only on a script card`);
	const rest = [...new Set(other.filter((p) => !scripts.includes(p)).map((p) => (p.includes("/") ? `${p.split("/")[0]}/` : p)))];
	if (rest.length) notes.push(`left out ${escapeControls(rest.slice(0, 6).join(", "))}${rest.length > 6 ? " and more" : ""}: only persona.md and skills/ come in`);
	const skills = skillsOf(b.files, notes);
	// The id: the one asked for, or one from the folder's name with -2, -3 ... when that is taken.
	const pending = readPending(ctx.house);
	let target: string;
	if (as !== undefined) {
		if (!PERSONA.test(as)) throw new Error(`${JSON.stringify(as.slice(0, 40))} is not a persona id: a-z, 0-9, _ and -, at most 32`);
		if (taken(ctx.house, as, pending)) throw new Error(`there is already a persona ${as}, or a card waits to make one; pick another id`);
		target = as;
	} else {
		const stem = idFrom(b.name);
		if (!PERSONA.test(stem)) throw new Error(`no persona id can be made from ${JSON.stringify(b.name.slice(0, 40))}; give one`);
		target = stem;
		for (let n = 2; taken(ctx.house, target, pending); n++) {
			if (n > 99) throw new Error(`${stem} and ${stem}-2 to -99 are all taken; give an id`);
			target = `${stem.slice(0, 32 - String(n).length - 1)}-${n}`;
		}
		if (target !== stem) notes.push(`named ${target}: ${stem} is taken`);
	}
	if (pending.length >= MAX_PENDING) throw new Error(`${MAX_PENDING} persona cards already wait on Approvals; answer one first`);
	const source = escapeControls(b.source).slice(0, 300);
	// The check every Admin card gets: what it would give, said in full, or why it cannot be.
	const warnings = check(target, content, `imported from ${source}`, null, mc, ctx.limits, ctx.scriptProblem, ctx.shellProblem, ctx.house.owner);
	return { target, content, skills, notes, warnings, source };
}

/** The hash a card shows and the owner's approval sends: persona.md and every skill, so neither changes unseen. */
export const importHash = (content: string, skills: Skill[]): string => sha256(skills.length ? `${content}\0${JSON.stringify(skills)}` : content);

/** The pending proposal an import becomes: from bots, asked by the owner, with its skills and notes. */
export function importProposal(plan: ImportPlan, ownerId: string, now: number): Proposal {
	return {
		id: `prop_${ulid(now)}`,
		from: "bots",
		run: "",
		session: "",
		requested_by: [ownerId],
		action: "write",
		target: plan.target,
		content: plan.content,
		reason: `Imported from ${plan.source}.`,
		base: null,
		hash: importHash(plan.content, plan.skills),
		warnings: plan.warnings,
		asked_at: localIso(now),
		source: plan.source,
		skills: plan.skills,
		notes: plan.notes,
	};
}

// ---- the CLI ----

const USAGE = `usage: ${CMD} persona export <persona> [folder|file.zip] | persona import <folder|file.zip|https://github.com/...> [--as <id>]`;

export type PersonaCliEnv = { api(method: string, route: string, body?: unknown): Promise<unknown>; out(line: string): void; err(line: string): void; token?: string };

/** `persona <args>`: export writes on this computer with or without a running bots; import asks the running bots for a card. Returns the exit code. */
export async function personaCommand(house: House, args: string[], env: PersonaCliEnv): Promise<number> {
	const [sub, ...rest] = args;
	const flag = rest.indexOf("--as");
	const as = flag >= 0 ? rest[flag + 1] : undefined;
	const pos = flag >= 0 ? rest.filter((_, i) => i !== flag && i !== flag + 1) : rest;
	if (sub === "export" && pos.length >= 1 && pos.length <= 2 && flag < 0) {
		try {
			const ex = exportPersona(house, pos[0], env.token ? [env.token] : []);
			const where = writeExport(pos[1] ?? pos[0], ex);
			const skills = ex.files.filter((f) => f.path.startsWith("skills/")).length;
			env.out(`Exported ${ex.id} to ${where}: persona.md, ${skills} ${skills === 1 ? "skill" : "skills"} and ${README}.`);
			env.out(`Left out: ${ex.leftOut.join("; ")}.`);
			for (const w of ex.warnings) env.out(`Note: ${w}.`);
			return 0;
		} catch (err) {
			env.err(`Not exported: ${escapeControls((err as Error).message.split("\n")[0])}`);
			return 1;
		}
	}
	if (sub === "import" && pos.length === 1 && (flag < 0 || as)) {
		const src = pos[0];
		let body: Record<string, unknown>;
		try {
			if (/^[a-z]+:\/\//i.test(src)) body = { url: src };
			else {
				const p = path.resolve(src);
				const st = fs.statSync(p, { throwIfNoEntry: false });
				if (st?.isDirectory()) {
					const b = readFolder(p);
					body = { files: Object.fromEntries([...b.files].map(([k, v]) => [k, v ? v.toString("base64") : null])), name: b.name, source: b.source };
				} else if (st?.isFile() && p.toLowerCase().endsWith(".zip")) body = { zip: fs.readFileSync(p).toString("base64"), name: path.basename(p) };
				else throw new Error(`${p} is not a folder, a .zip or an https address`);
			}
		} catch (err) {
			env.err(`Not imported: ${escapeControls((err as Error).message.split("\n")[0])}`);
			return 1;
		}
		try {
			const r = (await env.api("POST", "/api/personas/import", { ...body, ...(as ? { as } : {}) })) as { id: string; target: string; skills: string[]; notes: string[]; warnings: string[] };
			env.out(`A card to create ${r.target}${r.skills.length ? ` with ${r.skills.length} ${r.skills.length === 1 ? "skill" : "skills"}` : ""} waits on Approvals (${r.id}). Nothing is written until you approve it.`);
			for (const n of r.notes) env.out(`Left out: ${n}.`);
			for (const w of r.warnings) env.out(`The card says: ${w}.`);
			return 0;
		} catch (err) {
			const e = err as Error & { cause?: { code?: string } };
			const down = e.cause?.code === "ECONNREFUSED" || /fetch failed/.test(e.message);
			env.err(`Not imported: ${down ? "bots is not running here. Start it (bots up, or bots service start), then import again: an import becomes a card the running bots shows" : escapeControls(e.message.split("\n")[0])}`);
			return 1;
		}
	}
	env.err(USAGE);
	return 2;
}
