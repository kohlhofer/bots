// A persona's proposal to install a script: the one path by which persona-written text becomes a program that runs as
// The owner, unsandboxed. The tool only writes a card; on the owner's approval the runtime writes exactly the card's bytes to
// <house>/scripts/<name> and, if the card has a job, adds it to the proposing persona's own persona.md. A script still
// runs only at its cron fire, through src/jobs.ts. Files are the truth: a pending card is
// runs/proposals/script/pending/<id>.json, an answered one moves to done/; a rollback simply ignores the folder.
//
// The script is attacker-writable text until the owner reads it, so what he approves is bound by a hash over everything the
// card shows, and it must be plain visible ASCII of a size a person can read: a character that could hide what the text
// says, or a screenful of blank lines before the part that matters, is refused rather than shown.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { askedLine, canonical, isObj, isOrigin, isStr, isStrs, readCardFile } from "./approval.ts";
import { DEFAULT_LIMITS, formatDuration, type LimitDefaults } from "./config.ts";
import { unified } from "./diff.ts";
import type { Origin } from "./gate.ts";
import { PERSONA, split, ulid, type House } from "./house.ts";
import { DEFAULT_JOB_TIMEOUT_MS, parseCron, parsePersona, type Persona } from "./persona.ts";
import { localIso } from "./records.ts";
import { escapeControls } from "./text.ts";
import { type Owner } from "./owner.ts";
import { dropAnswered } from "./pending-cards.ts";
import { markPersonaWrite } from "./persona-edits.ts";

/** The most cards one persona may have waiting. */
export const MAX_PENDING_SCRIPT_CARDS = 3;
export const MAX_SCRIPT_BYTES = 32 * 1024;
export const MAX_WHY_BYTES = 2 * 1024;
/** Readable means someone can read it: bounds on how far the text can stretch out on the page. */
export const MAX_SCRIPT_LINES = 1000;
export const MAX_LINE_CHARS = 500;
/** Lines with at most one visible character (blank, a lone `#` or `}`) in a row: past this they push text out of view. */
const MAX_THIN_LINES = 4;
/** Columns of whitespace in a row, a tab counting as the 8 it renders as. */
const MAX_SPACE_RUN = 40;
/** After the owner refuses one of its scripts, a persona waits this long before it may propose another. */
export const REFUSAL_COOLDOWN_MS = 30 * 60_000;
/**
 * A name a card may install: lower case, digits, _ and -, optionally .sh. Jobs run with scripts/ as their working
 * directory, so a file there named like a module (json.py), a config file (package.json, Makefile, .npmrc) or anything a
 * sibling script might load by name changes what other scripts do. This keeps those names out; `mentioned_by` covers a
 * sibling that names this one.
 */
export const CARD_NAME = /^[a-z0-9][a-z0-9_-]{0,59}(\.sh)?$/;
/** Names tools read from their working directory with no extension (APFS folds case, so Gemfile is gemfile): never a card's. */
const CWD_FILES = new Set(["makefile", "gnumakefile", "bsdmakefile", "justfile", "rakefile", "gemfile", "brewfile", "procfile", "dockerfile", "containerfile", "vagrantfile", "podfile", "fastfile", "appfile", "guardfile", "capfile", "berksfile", "jenkinsfile", "snakefile", "tiltfile", "earthfile", "taskfile", "dangerfile", "cartfile", "puppetfile", "thorfile"]);
/** Past this, a file already in scripts/ cannot be shown as a diff, so a card cannot replace it. */
export const MAX_BASE_BYTES = 256 * 1024;

// `to: "alex"` is a state token, not the owner id (src/owner.ts): it is in hashed script cards. See persona.ts Job.
export type CardJob = { id: string; cron: string; to: "alex" | "persona"; timeoutMs: number };
export type JobUsing = { persona: string; job: string; cron: string };
export type Ending = { decision: "approved" | "rejected" | "stale" | "failed"; outcome: "installed" | "partial" | "refused" | "stale" | "failed"; message: string; note?: string; alex?: string };
/** The script as it was on disk when the card was made, absent as null. */
export type BaseScript = { sha256: string; mode: number; text: string };

export type ScriptCard = {
	id: string;
	persona: string;
	run: string;
	requested_by: string[];
	name: string;
	/** Exactly the text that is installed. */
	content: string;
	/** sha256 of the script's bytes, shown on the card. */
	sha256: string;
	/** What the owner approves and sends back: sha256 over everything the card shows. */
	hash: string;
	why: string;
	job: CardJob | null;
	base: BaseScript | null;
	/** sha256 of persona.md when the card was made. */
	persona_md: string;
	origin: Origin;
	/** The run was not started by the owner alone: it may have read attacker-written text. */
	untrusted: boolean;
	/** A continuous session: even a run the owner started carries earlier runs' text in its context. */
	continuous: boolean;
	/** Every job that names this script, when the card was made: they would run this text. */
	jobs_using: JobUsing[];
	/** Other scripts in scripts/ whose text names this one, when the card was made: they may load or run it. */
	mentioned_by: string[];
	asked_at: string;
	/** Written before anything changes, so a crash finishes the owner's answer rather than guessing it. */
	approved_at?: string;
	/** sha256 persona.md must have once the job is in. */
	persona_after?: string;
	/** How the card ended, written before the persona is told, so a crash finishes this ending and no other. */
	ending?: Ending;
	decision?: string;
	decided_at?: string;
	note?: string;
};

export const sha256 = (bytes: string | Buffer): string => createHash("sha256").update(bytes).digest("hex");

const dirs = (house: House) => ({ pending: path.join(house.runsDir(), "proposals", "script", "pending"), done: path.join(house.runsDir(), "proposals", "script", "done") });
export const scriptsDir = (root: string): string => path.join(root, "scripts");

/** Everything on the card, hashed. The bytes the runtime installs are in `content`, so that is what is hashed, not a stored sum. */
export function scriptCardHash(c: Pick<ScriptCard, "persona" | "name" | "content" | "why" | "job" | "base" | "persona_md" | "origin" | "untrusted" | "continuous" | "asked_at" | "requested_by" | "jobs_using" | "mentioned_by" | "sha256">): string {
	return sha256(
		canonical({
			jobs_using: c.jobs_using,
			mentioned_by: c.mentioned_by,
			sha256: c.sha256,
			persona: c.persona,
			name: c.name,
			content: sha256(c.content),
			why: c.why,
			job: c.job,
			base: c.base ? { sha256: c.base.sha256, mode: c.base.mode, text: sha256(c.base.text) } : null,
			persona_md: c.persona_md,
			origin: c.origin,
			untrusted: c.untrusted,
			continuous: c.continuous,
			requested_by: c.requested_by,
			asked_at: c.asked_at,
		}),
	);
}

/** Whether a parsed file has every field `scriptCardJson`, `staleReason` and `applyScriptCard` read; `mentioned_by` may be missing from a card made before it existed. */
export function isScriptCard(c: unknown): c is ScriptCard {
	if (!isObj(c)) return false;
	for (const k of ["id", "persona", "run", "name", "content", "sha256", "hash", "why", "persona_md", "asked_at"]) if (!isStr(c[k])) return false;
	if (!isStrs(c.requested_by) || !isOrigin(c.origin) || typeof c.untrusted !== "boolean" || typeof c.continuous !== "boolean") return false;
	if (!Array.isArray(c.jobs_using) || !(c.mentioned_by === undefined || isStrs(c.mentioned_by))) return false;
	const j = c.job;
	if (j !== null && (!isObj(j) || !isStr(j.id) || !isStr(j.cron) || !isStr(j.to) || typeof j.timeoutMs !== "number")) return false;
	const b = c.base;
	if (b !== null && (!isObj(b) || !isStr(b.sha256) || typeof b.mode !== "number" || !isStr(b.text))) return false;
	return true;
}

function readDir(dir: string): ScriptCard[] {
	let names: string[] = [];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	const out: ScriptCard[] = [];
	for (const n of names.sort()) {
		if (n.startsWith(".") || !n.endsWith(".json")) continue;
		const c = readCardFile(path.join(dir, n), n.slice(0, -5), isScriptCard);
		if (c) out.push(c);
	}
	return out;
}

/** Pending cards. done/ is authoritative: a pending file left beside its answer (a crash in finishScriptCard) is removed. */
export function readPendingScriptCards(house: House): ScriptCard[] {
	const d = dirs(house);
	return dropAnswered(readDir(d.pending), d);
}

export function readScriptCard(house: House, id: string): { card: ScriptCard; done: boolean } | undefined {
	for (const [dir, done] of [
		[dirs(house).done, true],
		[dirs(house).pending, false],
	] as const) {
		const card = readCardFile(path.join(dir, `${id}.json`), id, isScriptCard);
		if (card) return { card, done };
	}
	return undefined;
}

/** writeAtomic, with the file and its folder synced: an answer recorded here must survive a power cut ahead of what it changes. `beforeRename` runs after the temp file is written and before it replaces `dest`. */
export function writeDurable(dest: string, text: string, beforeRename?: () => void): void {
	const dir = path.dirname(dest);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = path.join(dir, `.${path.basename(dest)}.${ulid()}.tmp`);
	try {
		const fd = fs.openSync(tmp, "wx", 0o644);
		try {
			fs.writeFileSync(fd, text);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		// A last look at what the rename is about to replace: a throw here leaves dest as it was.
		beforeRename?.();
		fs.renameSync(tmp, dest);
	} catch (err) {
		fs.rmSync(tmp, { force: true });
		throw err;
	}
	syncDir(dir);
}

function syncDir(dir: string): void {
	const fd = fs.openSync(dir, "r");
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

export const writeScriptCard = (house: House, c: ScriptCard) => writeDurable(path.join(dirs(house).pending, `${c.id}.json`), JSON.stringify(c, null, 2));

/** Answered cards, for the cooldown after a refusal. */
export const readDoneScriptCards = (house: House): ScriptCard[] => readDir(dirs(house).done);

export function finishScriptCard(house: House, c: ScriptCard, decision: string, note: string | undefined, now: number): void {
	c.decision = decision;
	c.decided_at = localIso(now);
	if (note !== undefined) c.note = note;
	writeDurable(path.join(dirs(house).done, `${c.id}.json`), JSON.stringify(c, null, 2));
	fs.rmSync(path.join(dirs(house).pending, `${c.id}.json`), { force: true });
}

/** A shebang the kernel runs directly: no arguments, so line 1 cannot point at a program elsewhere (a file in work/, say). */
const SHEBANG = /^#!(?:\/bin\/(?:sh|bash|zsh)|\/usr\/bin\/env [A-Za-z0-9][A-Za-z0-9._+-]*)$/;
/** Tab, newline and printable ASCII. Everything else, hidden characters and homoglyphs alike, stays out of a program. */
const PLAIN = /^[\t\n\x20-\x7e]*$/;

/** Columns a line takes on the card, a tab moving to the next multiple of 8 as it renders (tab-size 8). */
function columns(text: string, from = 0): number {
	let col = from;
	for (const ch of text) col = ch === "\t" ? col + 8 - (col % 8) : col + 1;
	return col - from;
}

/** The script's lines as the card numbers them: a final newline ends the last line, it does not start another. */
export const scriptLines = (content: string): string[] => content.replace(/\n$/, "").split("\n");

/** The script's own rules. Throws why it is refused. */
export function checkScriptText(name: unknown, content: unknown, owner: Owner): asserts name is string {
	if (typeof name !== "string" || !CARD_NAME.test(name)) throw new Error("the name must be lower case letters, digits, _ and -, starting with a letter or digit, at most 60, optionally ending in .sh: no dotfiles, module or config names");
	if (CWD_FILES.has(name.replace(/\.sh$/, "").replace(/[-_]/g, ""))) throw new Error(`${name} is a file name tools read from their working directory; pick another`);
	if (typeof content !== "string") throw new Error("the content must be text");
	if (Buffer.byteLength(content) > MAX_SCRIPT_BYTES) throw new Error(`the content is over ${MAX_SCRIPT_BYTES} bytes`);
	if (!content.startsWith("#!")) throw new Error("a script must start with #!");
	if (!PLAIN.test(content)) throw new Error("the content has a character outside plain ASCII (control, bidi, zero-width or anything else that may not show as what it is); use only tab, newline and printable ASCII");
	const lines = scriptLines(content);
	if (!SHEBANG.test(lines[0])) throw new Error("line 1 must be #!/bin/sh, #!/bin/bash, #!/bin/zsh or #!/usr/bin/env <program>, with no arguments");
	if (lines.length > MAX_SCRIPT_LINES) throw new Error(`the script has more than ${MAX_SCRIPT_LINES} lines; ${owner.name} has to read it`);
	let thin = 0;
	for (const [i, line] of lines.entries()) {
		if (columns(line) > MAX_LINE_CHARS) throw new Error(`line ${i + 1} is over ${MAX_LINE_CHARS} columns (a tab counts as up to 8); ${owner.name} has to read it`);
		thin = line.trim().length <= 1 ? thin + 1 : 0;
		if (thin > MAX_THIN_LINES) throw new Error(`there are more than ${MAX_THIN_LINES} blank or nearly blank lines in a row at line ${i + 1}, which would push text out of view`);
		let col = 0;
		for (const m of line.matchAll(/[^ \t]+|[ \t]+/g)) {
			const w = columns(m[0], col);
			if (/^[ \t]/.test(m[0]) && w > MAX_SPACE_RUN) throw new Error(`line ${i + 1} has a run of more than ${MAX_SPACE_RUN} columns of spaces or tabs, which would push text out of view`);
			col += w;
		}
	}
}

/** Other scripts in scripts/ whose text names this one as a word: a sibling that sources or runs it by name gets this text. */
export function mentionedBy(root: string, name: string): string[] {
	const dir = scriptsDir(root);
	let names: string[] = [];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	const word = new RegExp(`(^|[^A-Za-z0-9._-])${name.replace(/[.\-]/g, "\\$&")}($|[^A-Za-z0-9._-])`, "i");
	const out: string[] = [];
	for (const n of names.sort()) {
		if (n === name || n.startsWith(".")) continue;
		try {
			const file = path.join(dir, n);
			const st = fs.lstatSync(file);
			if (!st.isFile()) continue;
			// A file too big to read here is listed: it cannot be shown not to name this script.
			if (st.size > MAX_BASE_BYTES || word.test(fs.readFileSync(file, "latin1"))) out.push(n);
		} catch {}
	}
	return out;
}

/**
 * Every job in the house that names this script, read from the files so a persona that fails to load still counts: it runs
 * again the moment it loads. A persona.md that cannot be parsed but mentions the name is listed as unknown.
 */
export function jobsUsing(house: House, name: string): JobUsing[] {
	const lower = name.toLowerCase();
	const out: JobUsing[] = [];
	let ids: string[] = [];
	try {
		ids = fs.readdirSync(path.join(house.root, "personas"));
	} catch {
		return out;
	}
	for (const id of ids.sort()) {
		if (!PERSONA.test(id)) continue;
		let raw: string;
		try {
			raw = fs.readFileSync(path.join(house.personaDir(id), "persona.md"), "utf8");
		} catch {
			continue;
		}
		try {
			const jobs = ((YAML.parse(split(raw).yaml) ?? {}) as { bots?: { jobs?: unknown } }).bots?.jobs;
			if (Array.isArray(jobs))
				for (const j of jobs as { id?: unknown; cron?: unknown; script?: unknown }[]) if (typeof j?.script === "string" && j.script.toLowerCase() === lower) out.push({ persona: id, job: String(j.id ?? "?"), cron: String(j.cron ?? "?") });
		} catch {
			if (raw.toLowerCase().includes(lower)) out.push({ persona: id, job: "?", cron: "persona.md does not parse; it may name this script" });
		}
	}
	return out;
}

export type ScriptState = { kind: "absent" } | { kind: "file"; sha256: string; mode: number; text: string } | { kind: "bad"; why: string };

/** What is at scripts/<name> now, without following a symlink anywhere on the way. `root` is the house's canonical path. */
export function scriptState(root: string, name: string): ScriptState {
	const dir = scriptsDir(root);
	let st: fs.Stats;
	try {
		st = fs.lstatSync(dir);
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "bad", why: `scripts/ cannot be read: ${(err as Error).message}` };
	}
	if (st.isSymbolicLink()) return { kind: "bad", why: "scripts/ is a symlink" };
	if (!st.isDirectory()) return { kind: "bad", why: "scripts/ is not a folder" };
	try {
		if (fs.realpathSync(dir) !== dir) return { kind: "bad", why: "scripts/ is reached through a symlink" };
		// APFS folds case: Deploy and deploy are one file, and a job names the exact spelling.
		const clash = fs.readdirSync(dir).find((n) => n !== name && n.toLowerCase() === name.toLowerCase());
		if (clash) return { kind: "bad", why: `scripts/ already has ${clash}, which differs only in case` };
	} catch (err) {
		return { kind: "bad", why: `scripts/ cannot be read: ${(err as Error).message}` };
	}
	const file = path.join(dir, name);
	let lst: fs.Stats;
	try {
		lst = fs.lstatSync(file);
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "bad", why: `scripts/${name} cannot be read: ${(err as Error).message}` };
	}
	if (lst.isSymbolicLink()) return { kind: "bad", why: `scripts/${name} is a symlink` };
	if (!lst.isFile()) return { kind: "bad", why: `scripts/${name} is not a regular file` };
	if (lst.size > MAX_BASE_BYTES) return { kind: "bad", why: `scripts/${name} is over ${MAX_BASE_BYTES} bytes, too long to show a diff` };
	let bytes: Buffer;
	try {
		const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
		try {
			bytes = fs.readFileSync(fd);
		} finally {
			fs.closeSync(fd);
		}
	} catch (err) {
		return { kind: "bad", why: `scripts/${name} cannot be read: ${(err as Error).message}` };
	}
	const text = bytes.toString("utf8");
	if (!Buffer.from(text, "utf8").equals(bytes)) return { kind: "bad", why: `scripts/${name} is not text, so no diff can be shown` };
	return { kind: "file", sha256: sha256(bytes), mode: lst.mode & 0o777, text };
}

/** Whether the file at the target is what the card's base says, comparing bytes and mode. */
const sameAsBase = (st: ScriptState, c: Pick<ScriptCard, "base">): boolean => (c.base ? st.kind === "file" && st.sha256 === c.base.sha256 && st.mode === c.base.mode : st.kind === "absent");

/** persona.md's text and sha256, read once so the two agree; undefined when it cannot be read as a regular file (never through a symlink). */
export function readPersonaFile(house: House, persona: string): { text: string; sha: string } | undefined {
	const file = path.join(house.personaDir(persona), "persona.md");
	try {
		const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
		try {
			if (!fs.fstatSync(fd).isFile()) return undefined;
			const bytes = fs.readFileSync(fd);
			return { text: bytes.toString("utf8"), sha: sha256(bytes) };
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

type JobEntry = { id: string; cron: string; script: string; to?: string; timeout?: string };

/** The mapping that goes in persona.md, with only the fields that differ from the default. */
const jobEntry = (name: string, j: CardJob): JobEntry => ({ id: j.id, cron: j.cron, script: name, ...(j.to === "alex" ? {} : { to: j.to }), ...(j.timeoutMs === DEFAULT_JOB_TIMEOUT_MS ? {} : { timeout: formatDuration(j.timeoutMs) }) });

const sameExceptJobs = (a: Persona, b: Persona): boolean => JSON.stringify({ ...a, jobs: [], raw: "", hash: "", warnings: [] }) === JSON.stringify({ ...b, jobs: [], raw: "", hash: "", warnings: [] }) && JSON.stringify(a.warnings) === JSON.stringify(b.warnings);

/**
 * persona.md with `entry` appended to bots.jobs, everything else as it was, read back through the loader: it must parse, and
 * the only change to the parsed persona must be that one job added. Throws why not. `entry` comes straight from a tool call
 * here, and the loader is what enforces the rules of bots.jobs.
 */
export function withJob(raw: string, persona: string, entry: JobEntry | Record<string, unknown>, owner: Owner, limits: LimitDefaults = DEFAULT_LIMITS): { text: string; parsed: Persona } {
	const { yaml, body } = split(raw);
	const before = parsePersona(persona, raw, {}, limits);
	const doc = YAML.parseDocument(yaml);
	if (doc.errors.length) throw new Error("persona.md's frontmatter could not be read");
	const bots = doc.get("bots", true);
	if (bots === undefined || (YAML.isScalar(bots) && bots.value === null)) doc.set("bots", doc.createNode({ jobs: [entry] }));
	else if (!YAML.isMap(bots)) throw new Error("persona.md's bots: is not a mapping");
	else {
		const jobs = bots.get("jobs", true);
		if (jobs === undefined || (YAML.isScalar(jobs) && jobs.value === null)) bots.set("jobs", doc.createNode([entry]));
		else if (YAML.isSeq(jobs)) jobs.add(doc.createNode(entry));
		else throw new Error("bots.jobs in persona.md is not a list");
	}
	const text = `---\n${doc.toString({ lineWidth: 0, flowCollectionPadding: false })}---\n${body}`;
	// A null bots: or jobs: replaced by a new node takes its comments with it, and the parse-back cannot see that.
	const kept = comments(YAML.parseDocument(split(text).yaml));
	if (comments(YAML.parseDocument(yaml)).some((c) => !kept.includes(c))) throw new Error(`adding the job would drop a comment from persona.md; ${owner.name} adds it by hand`);
	const parsed = parsePersona(persona, text, {}, limits);
	const added = parsed.jobs.at(-1);
	if (parsed.jobs.length !== before.jobs.length + 1 || !added || added.id !== (entry as JobEntry).id || JSON.stringify(parsed.jobs.slice(0, -1)) !== JSON.stringify(before.jobs) || !sameExceptJobs(before, parsed)) throw new Error("persona.md would change more than this job");
	return { text, parsed };
}

/** Every comment in a YAML document, trimmed. */
export function comments(doc: YAML.Document): string[] {
	const out: string[] = [];
	const add = (c: unknown) => {
		if (typeof c === "string") for (const l of c.split("\n")) if (l.trim()) out.push(l.trim());
	};
	add(doc.commentBefore);
	add(doc.comment);
	YAML.visit(doc, {
		Node(_k, n) {
			add((n as { commentBefore?: string }).commentBefore);
			add((n as { comment?: string }).comment);
		},
		Pair(_k, p) {
			add((p.key as { commentBefore?: string } | null)?.commentBefore);
			add((p.key as { comment?: string } | null)?.comment);
		},
	});
	return out;
}

/** The script's bytes at scripts/<name>, mode 0755, by a dotted temp file, never following a symlink: a rename over what the card replaced, or a link for a new name, which fails if something appeared there. Throws on failure. */
export function installScript(root: string, name: string, content: string, replace: boolean): void {
	const dir = scriptsDir(root);
	try {
		fs.mkdirSync(dir, { mode: 0o755 });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
	}
	const st = fs.lstatSync(dir);
	if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(dir) !== dir) throw new Error("scripts/ is not a plain folder");
	removeTemps(root, name);
	const tmp = path.join(dir, `.${name}.${ulid()}.tmp`);
	const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o700);
	try {
		fs.writeFileSync(fd, Buffer.from(content, "utf8"));
		fs.fchmodSync(fd, 0o755);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	try {
		if (replace) fs.renameSync(tmp, path.join(dir, name));
		else {
			fs.linkSync(tmp, path.join(dir, name));
			fs.rmSync(tmp, { force: true });
		}
	} catch (err) {
		fs.rmSync(tmp, { force: true });
		throw err;
	}
	syncDir(dir);
}

/** Dotted temp files an install left behind for this name; a job cannot name one by chance, but they are programs on disk. */
export function removeTemps(root: string, name: string): void {
	const dir = scriptsDir(root);
	let names: string[] = [];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return;
	}
	const temp = new RegExp(`^\\.${name.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")}\\.[0-9A-Z]{26}\\.tmp$`);
	for (const n of names) if (temp.test(n)) fs.rmSync(path.join(dir, n), { force: true });
}

/** The card's own consistency: its hash, its text against the rules, its shown sha256 against its bytes. */
function cardBroken(c: ScriptCard, owner: Owner): string | undefined {
	if (scriptCardHash(c) !== c.hash || sha256(c.content) !== c.sha256) return "the card was altered after it was made";
	try {
		checkScriptText(c.name, c.content, owner);
	} catch (err) {
		return (err as Error).message;
	}
	return undefined;
}

/** The jobs and scripts that would run or load this text, against what the card showed. */
function aroundChanged(house: House, c: ScriptCard): string | undefined {
	if (JSON.stringify(jobsUsing(house, c.name)) !== JSON.stringify(c.jobs_using)) return `the jobs that run scripts/${c.name} changed since this card was made`;
	if (JSON.stringify(mentionedBy(house.root, c.name)) !== JSON.stringify(c.mentioned_by)) return `the scripts that name ${c.name} changed since this card was made`;
	return undefined;
}

/** Why this card cannot be approved now, or undefined. Everything the owner's approval depends on, checked at the moment of approval and shown beforehand. */
export function staleReason(house: House, c: ScriptCard, limits: LimitDefaults = DEFAULT_LIMITS): string | undefined {
	const broken = cardBroken(c, house.owner);
	if (broken) return broken;
	const persona = readPersonaFile(house, c.persona);
	if (!persona) return `personas/${c.persona}/persona.md is gone or is not a plain file`;
	if (persona.sha !== c.persona_md) return `personas/${c.persona}/persona.md changed since this card was made`;
	const st = scriptState(house.root, c.name);
	if (st.kind === "bad") return st.why;
	if (!sameAsBase(st, c)) return `scripts/${c.name} changed since this card was made`;
	const around = aroundChanged(house, c);
	if (around) return around;
	if (c.job) {
		try {
			withJob(persona.text, c.persona, jobEntry(c.name, c.job), house.owner, limits);
		} catch (err) {
			return `the job can no longer be added: ${(err as Error).message}`;
		}
	}
	return undefined;
}

/** The sha256 persona.md will have once the job is in, recorded on the card with the owner's answer. */
export const personaAfter = (house: House, c: ScriptCard, limits: LimitDefaults = DEFAULT_LIMITS): string | undefined => {
	if (!c.job) return undefined;
	const persona = readPersonaFile(house, c.persona);
	return persona ? sha256(withJob(persona.text, c.persona, jobEntry(c.name, c.job), house.owner, limits).text) : undefined;
};

export type Applied = { outcome: "installed" | "partial" | "stale" | "failed"; note?: string };

/**
 * Installs an approved card and adds its job. Idempotent: what is on disk says how far an earlier attempt got, and a step
 * already done is skipped. The script goes in before the job, so a job never names a script that is not there.
 */
export function applyScriptCard(house: House, c: ScriptCard, limits: LimitDefaults, problem: (script: string) => string | undefined, step: (name: string) => void = () => {}): Applied {
	removeTemps(house.root, c.name);
	const st = scriptState(house.root, c.name);
	const installed = st.kind === "file" && st.sha256 === c.sha256 && st.mode === 0o755;
	const persona = readPersonaFile(house, c.persona);
	const personaOk = persona !== undefined && (persona.sha === c.persona_md || (c.persona_after !== undefined && persona.sha === c.persona_after));
	if (!installed) {
		// A recovery installs on the recorded answer, so everything that answer depended on is checked again first.
		const broken = cardBroken(c, house.owner) ?? aroundChanged(house, c);
		if (broken) return { outcome: "stale", note: broken };
		if (st.kind === "bad") return { outcome: "stale", note: st.why };
		if (!sameAsBase(st, c)) return { outcome: "stale", note: `scripts/${c.name} changed since this card was made` };
		if (!personaOk) return { outcome: "stale", note: `personas/${c.persona}/persona.md changed since this card was made` };
		try {
			installScript(house.root, c.name, c.content, st.kind === "file");
		} catch (err) {
			return { outcome: "failed", note: `the script could not be installed: ${(err as Error).message}` };
		}
	}
	removeTemps(house.root, c.name);
	step("installed");
	if (!c.job) return { outcome: "installed" };
	if (!persona || !personaOk) return { outcome: "partial", note: `job ${c.job.id} was not added: personas/${c.persona}/persona.md changed` };
	if (persona.sha === c.persona_after) return { outcome: "installed" };
	const stillBad = problem(c.name);
	if (stillBad) return { outcome: "partial", note: `job ${c.job.id} was not added: ${stillBad}` };
	try {
		const withIt = withJob(persona.text, c.persona, jobEntry(c.name, c.job), house.owner, limits).text;
		markPersonaWrite(house, c.persona, withIt);
		writeDurable(path.join(house.personaDir(c.persona), "persona.md"), withIt);
	} catch (err) {
		return { outcome: "partial", note: `job ${c.job.id} was not added: ${(err as Error).message}` };
	}
	step("job");
	return { outcome: "installed" };
}

/** The owner's notice about a new card: no script text and no `why`, which are the persona's words, only what is at stake. */
export function scriptCardNotice(c: ScriptCard, name: (id: string) => string, ownerId: string): string {
	return `${name(c.persona)} asks to ${c.base ? "replace" : "install"} script ${c.name}${c.job ? `, with job ${c.job.id} on cron ${c.job.cron}` : ""}${c.untrusted ? "; this run was untrusted" : ""}. ${askedLine(c.origin, name, ownerId)} It runs as you, with no sandbox. Read it on the Approvals page before you approve card ${c.id}.`;
}

/** The approvals list entry. */
export function scriptCardJson(house: House, c: ScriptCard, name: (id: string) => string, now: number, limits: LimitDefaults = DEFAULT_LIMITS) {
	const d = c.base ? unified(c.base.text, c.content) : undefined;
	let nextRun: Date | null | undefined;
	try {
		nextRun = c.job ? parseCron(c.job.cron).nextRun(new Date(now)) : undefined;
	} catch {
		nextRun = undefined;
	}
	return {
		kind: "script",
		id: c.id,
		persona: c.persona,
		run: c.run,
		asked: askedLine(c.origin, name, house.owner.id),
		origin: { ...c.origin, quote: escapeControls(c.origin.quote) },
		requested_by: c.requested_by,
		untrusted: c.untrusted,
		continuous: c.continuous,
		name: c.name,
		new: c.base === null,
		content: c.content,
		// From the bytes, not the stored field: this is what the card says will be installed.
		sha256: sha256(c.content),
		lines: scriptLines(c.content).length,
		bytes: Buffer.byteLength(c.content),
		hash: c.hash,
		why: escapeControls(c.why),
		job: c.job ? { id: c.job.id, cron: c.job.cron, to: c.job.to === "persona" ? c.persona : house.owner.id, timeout: formatDuration(c.job.timeoutMs), next_run: nextRun ? localIso(nextRun.getTime()) : null } : null,
		diff: d ? escapeControls(d.text) : null,
		additions: d?.additions ?? 0,
		deletions: d?.deletions ?? 0,
		jobs_using: c.jobs_using,
		mentioned_by: c.mentioned_by ?? [],
		job_only: c.base !== null && c.base.text === c.content,
		not_executable_now: c.base !== null && (c.base.mode & 0o111) === 0,
		stale: staleReason(house, c, limits) ?? null,
		asked_at: c.asked_at,
		approved: !!c.approved_at,
	};
}
