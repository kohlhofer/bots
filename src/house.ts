// The house on disk, in the format the Rust daemon and the web UI read: messages are `<id>.md` files with
// frontmatter in personas/<id>/inbox/ and <owner id>/inbox/ (alex/ in a house that has one, else owner/), memory is personas/<id>/memory.md.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { parseBlock, type Block } from "./block.ts";
import { loadOwner, RESERVED, type Owner } from "./owner.ts";
import { writeAtomic } from "./fsx.ts";
import { isObj } from "./text.ts";
import type { PluginHeader } from "./plugin-api.ts";

// Plugins import it from here (plugins/tasks); src/fsx.ts is its home.
export { writeAtomic };

export const PERSONA = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** The most a plugin's `data` on a message may hold, as JSON. */
export const MAX_PLUGIN_DATA = 4096;
/** A surface's id (src/surface.ts): `s_` and a ULID. */
export const SURFACE_ID = /^s_[0-9A-HJKMNP-TV-Z]{26}$/;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** The last id's time and random part: a second id in the same millisecond takes the next random part, so ids sort in the order made. */
let last = { time: -1, rand: "" };

/**
 * A ULID, as the plugin makes them: 48-bit millisecond time and 80 random bits in Crockford base32. Monotonic within a millisecond:
 * two parallel sends to one persona are read in the order they were made (house.scan sorts by id).
 */
export function ulid(now = Date.now()): string {
	let time = "";
	for (let i = 0, t = now; i < 10; i++, t = Math.floor(t / 32)) time = CROCKFORD[t % 32] + time;
	let rand = now === last.time ? increment(last.rand) : undefined;
	if (!rand) {
		rand = "";
		for (const b of randomBytes(16)) rand += CROCKFORD[b % 32];
	}
	last = { time: now, rand };
	return time + rand;
}

/** The base32 string one more, or undefined past its last value. */
function increment(s: string): string | undefined {
	const out = s.split("");
	for (let i = out.length - 1; i >= 0; i--) {
		const d = CROCKFORD.indexOf(out[i]);
		if (d < 31) {
			out[i] = CROCKFORD[d + 1];
			return out.join("");
		}
		out[i] = CROCKFORD[0];
	}
	return undefined;
}

/** One input of a surface as answered, by the id of its component, in form order. `value` is what the owner typed, or for a choice the values of the options he picked; empty is "left empty". */
export type UiField = { id: string; label: string; type: "text" | "number" | "date" | "choice"; value: string | string[]; options?: { value: string; label: string }[] };

/**
 * What the owner did on a surface, as a `ui-action` message from bots carries it (src/surface.ts, prompt.ts uiActionFrame). The persona wrote the
 * question, the labels, the options and the button words; they are quoted data wherever a run or a card reads them. Only the values in `fields`
 * (and which button) are the owner's, and those are read by id, never by a label a persona chose. `hidden` is always empty in slice 1.
 */
export type UiMeta = {
	surface: string;
	rev: number;
	kind: "choice" | "form";
	title: string;
	message: string;
	component: string;
	pressed: string;
	/** A choice: the whole question and every option (button o1, o2, ...), so a fresh run can tell what was answered. */
	question?: string;
	options?: string[];
	/** A choice: the id of each button, in the order of `options` (a record from before this field has none, and its buttons are o1, o2, ...). */
	buttonIds?: string[];
	/** A form: its inputs in form order with what the owner sent. */
	fields: UiField[];
	hidden: Record<string, string>;
	/** The ids of the inputs whose typed value looked like a saved secret and was replaced. */
	masked?: string[];
	browsed?: boolean;
	tainted?: boolean;
	/** Who started the run that made the surface, when it was not the owner alone (a neutral mark, and a sentence in the frame). */
	by?: string;
	/** The same press as an A2UI v1.0 renderer-to-agent action, for portability. */
	a2ui?: Record<string, unknown>;
};

/** A spoken request: the voice session it came from, what the voice model passed on as the request, and whether a reply that session delivered came from a run that read outside text or browsed. */
export type VoiceMeta = { session: string; asked: string; tainted?: true; browsed?: true; /** Set when an agent passed it on over MCP (plugins/mcp-server), not a voice model: the agent's name as the owner gave it. */ agent?: string; /** With `agent`: not an agent but a channel the owner paired (plugins/telegram), and `agent` is its name: the words came in through it, most likely the owner's, which nothing here proves. */ channel?: true };

/** An agent's name as the owner gives it on the Agents page: a word or a few, letters and digits first. */
export const AGENT_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u;

export type Meta = {
	id: string;
	from: string;
	to: string;
	thread: string;
	hop: number;
	created: string;
	kind?: string;
	rerouted_from?: string;
	/** On a message turned around at the hop limit: when the owner passed it on to `rerouted_from`. */
	passed_on?: string;
	/** On a message one persona sends to another with bots_send: the run that sent it, so a reader can tell whose message it is without guessing from a file's time. Absent on every other message. */
	run?: string;
	note?: string;
	schedule?: string;
	/** On a notice from bots: the persona it is about, so it is read with that persona's conversation. */
	about?: string;
	/** work/ paths that travel with the message. The Rust daemon does not know this field. */
	attachments?: string[];
	/** On a message a plugin wrote (from bots, one of its kinds): the plugin, read by its house hooks (src/plugin-api.ts PluginMail). */
	plugin?: string;
	/** The plugin's own data on its message, JSON of at most 4 KB. */
	data?: Record<string, unknown>;
	/** Whose words a plugin's message carries: a card names them, never bots (gate.ts). */
	authors?: string[];
	/** A plugin's message for work the owner asked for: the owner's priority, outside the rate, no more trusted (limits.ts isApprovalResult). */
	owned?: true;
	/** On a `mcp-result` from bots: who a gated call was for and how it ended (prompt.ts mcpResultFrame). */
	origin?: { from: string; thread?: string; quote: string; card: string; tool: string; outcome: string; /** Only when the run that asked was woken by an answer on a surface: that, and whose message the question was made on. */ via?: "surface" | "voice"; by?: string; /** On `via: "voice"`: what the voice session had read. */ browsed?: boolean; tainted?: boolean; /** On `via: "voice"`: the agent that passed the request on over MCP, when not a voice model. */ agent?: string; /** `agent` is a channel's name (Telegram), not an agent's. */ channel?: true };
	/** On a persona's message to the owner that shows a surface (src/surface.ts): its id. The body is the plain-text fallback older code shows. */
	surface?: string;
	/** On a persona's message to the owner made with bots_show (src/block.ts): the display block the page draws. The body is its plain text. */
	block?: Block;
	/** On a `ui-action` from bots: what the owner did on a surface. Only the runtime writes it (src/surface.ts answerSurface). */
	ui?: UiMeta;
	/** On a notice from bots: the receipt of a persona's own change to a skill or schedule it names (src/receipts.ts), which Undo takes back. */
	receipt?: string;
	/** On a `voice` message from bots: a spoken request a voice model wrote from the owner's speech (src/voice-ask.ts). Only the runtime writes it; it is never the owner's words. */
	voice?: VoiceMeta;
	/**
	 * On a persona's message to the owner in the thread of an agent's request (docs/agents.md) that the owner had not written in: the agent's
	 * name. It is not unread: no badge, no Home row (src/unread.ts). Older code drops the field and counts it as unread.
	 */
	agent_thread?: string;
};
export type Message = { meta: Meta; body: string; path: string };

/** The plugin's `document()`: one `key: <JSON>` line per set field, then the body ending in a newline. */
export function render(meta: Meta, body: string): string {
	const lines = Object.entries(meta)
		.filter(([, v]) => v !== undefined && v !== null)
		.map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
	return `---\n${lines.join("\n")}\n---\n${body.endsWith("\n") ? body : `${body}\n`}`;
}

/** The retired Rust daemon's frontmatter split: the YAML up to the first `---` line; a `---` or `...` line inside it is refused. */
export function split(text: string): { yaml: string; body: string } {
	const rest = text.startsWith("---\n") ? text.slice(4) : text.startsWith("---\r\n") ? text.slice(5) : undefined;
	if (rest === undefined) throw new Error("no frontmatter: the file must start with a --- line");
	let offset = 0;
	for (const line of rest.split(/(?<=\n)/)) {
		if (line.replace(/\r?\n$/, "") === "---") return { yaml: rest.slice(0, offset), body: rest.slice(offset + line.length) };
		if (line.startsWith("---") || line.startsWith("...")) throw new Error("frontmatter has a --- or ... line before its end");
		offset += line.length;
	}
	throw new Error("frontmatter has no closing --- line");
}

/**
 * persona.md's frontmatter as an edit reads it: the YAML and body (`split`, which throws), the parsed document (check `doc.errors`), where
 * the YAML starts in the file (after `---` and its line end), the file's line end, and the top-level `bots:` pair when the document is a map.
 */
export function frontmatterDoc(raw: string): { yaml: string; body: string; doc: YAML.Document; prefix: number; eol: "\n" | "\r\n"; botsPair?: YAML.Pair } {
	const { yaml, body } = split(raw);
	const crlf = raw.startsWith("---\r\n");
	const doc = YAML.parseDocument(yaml);
	const botsPair = YAML.isMap(doc.contents) ? doc.contents.items.find((p) => YAML.isScalar(p.key) && p.key.value === "bots") : undefined;
	return { yaml, body, doc, prefix: crlf ? 5 : 4, eol: crlf ? "\r\n" : "\n", ...(botsPair ? { botsPair } : {}) };
}

const isStr = (v: unknown): v is string => typeof v === "string";
const strList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const strMap = (v: unknown): v is Record<string, string> => isObj(v) && Object.values(v).every(isStr);

/** The `ui` of a ui-action, or undefined when any part is not the shape src/surface.ts writes: such a message is read as a plain one from bots. */
export function parseUi(raw: unknown): UiMeta | undefined {
	if (!isObj(raw)) return undefined;
	const { surface, rev, kind, title, message, component, pressed, fields, hidden } = raw;
	if (!isStr(surface) || !SURFACE_ID.test(surface) || !Number.isInteger(rev) || (kind !== "choice" && kind !== "form")) return undefined;
	if (!isStr(title) || !isStr(message) || !TOKEN.test(message) || !isStr(component) || !isStr(pressed)) return undefined;
	if (!strMap(hidden) || !Array.isArray(fields) || fields.length > 12) return undefined;
	const ok = fields.every((f) => isObj(f) && isStr(f.id) && isStr(f.label) && ["text", "number", "date", "choice"].includes(f.type as string) && (isStr(f.value) || strList(f.value)) && (f.options === undefined || (Array.isArray(f.options) && f.options.every((o) => isObj(o) && isStr(o.value) && isStr(o.label)))));
	if (!ok) return undefined;
	const ui: UiMeta = { surface, rev: rev as number, kind, title, message, component, pressed, fields: fields as UiField[], hidden };
	if (isStr(raw.question)) ui.question = raw.question;
	if (strList(raw.options)) ui.options = raw.options;
	if (strList(raw.buttonIds)) ui.buttonIds = raw.buttonIds;
	if (strList(raw.masked)) ui.masked = raw.masked;
	if (raw.browsed === true) ui.browsed = true;
	if (raw.tainted === true) ui.tainted = true;
	if (isStr(raw.by)) ui.by = raw.by;
	if (isObj(raw.a2ui)) ui.a2ui = raw.a2ui;
	return ui;
}

/** The `voice` of a voice message, or undefined when any part is not the shape src/voice-ask.ts writes: such a message is read as a plain one from bots. */
export function parseVoice(raw: unknown): VoiceMeta | undefined {
	if (!isObj(raw) || !isStr(raw.session) || !TOKEN.test(raw.session) || !isStr(raw.asked)) return undefined;
	return { session: raw.session, asked: raw.asked, ...(raw.tainted === true ? { tainted: true as const } : {}), ...(raw.browsed === true ? { browsed: true as const } : {}), ...(isStr(raw.agent) && AGENT_NAME.test(raw.agent) ? { agent: raw.agent, ...(raw.channel === true ? { channel: true as const } : {}) } : {}) };
}

/** The headers parse reads itself: a plugin's old header is never one of these. */
export const CORE_HEADERS: ReadonlySet<string> = new Set(["id", "from", "to", "thread", "hop", "created", "kind", "rerouted_from", "passed_on", "run", "note", "schedule", "about", "attachments", "plugin", "data", "authors", "owned", "origin", "surface", "block", "ui", "voice", "receipt", "agent_thread"]);

/**
 * The old headers plugins read as their messages (Plugin.headers), by name: a message written before its feature was a plugin's. A reader is
 * pure, so one stays for the process; a plugin that comes with bots has its readers here while it is off too (src/plugin.ts readBundledHeaders).
 */
const oldHeaders = new Map<string, { plugin: string; kinds: ReadonlySet<string>; read: PluginHeader["read"] }>();

/** Reads these headers as `plugin`'s messages of `kinds` from now on. */
export function readHeaders(plugin: string, kinds: readonly string[], headers: readonly PluginHeader[]): void {
	for (const h of headers) oldHeaders.set(h.name, { plugin, kinds: new Set(kinds), read: h.read });
}

/** The plugin message an old header makes of a message of this kind, or undefined when none does: what a reader gives that does not check is dropped. */
function oldHeader(raw: Record<string, unknown>, kind: string): { plugin: string; data: Record<string, unknown>; authors: string[] } | undefined {
	for (const [name, h] of oldHeaders) {
		if (raw[name] === undefined || raw[name] === null || !h.kinds.has(kind)) continue;
		let got: ReturnType<PluginHeader["read"]>;
		try {
			got = h.read(raw[name], kind);
		} catch {
			continue;
		}
		if (!got || !isObj(got.data) || JSON.stringify(got.data).length > MAX_PLUGIN_DATA) continue;
		const authors = got.authors ?? [];
		if (!Array.isArray(authors) || !authors.every((a) => typeof a === "string" && TOKEN.test(a))) continue;
		return { plugin: h.plugin, data: { ...got.data }, authors: [...new Set(authors)] };
	}
	return undefined;
}

/** The retired Rust daemon's message parse, with its defaults: id = file stem, hop 0, thread = id, to = the inbox owner. */
export function parse(text: string, stem: string, owner: string): { meta: Meta; body: string } {
	const { yaml, body } = split(text);
	const raw = (yaml.trim() ? YAML.parse(yaml) : {}) ?? {};
	const id = String(raw.id ?? stem);
	if (!TOKEN.test(id)) throw new Error(`bad message id ${JSON.stringify(id)}`);
	if (typeof raw.from !== "string") throw new Error("message has no from");
	const meta: Meta = {
		id,
		from: raw.from,
		to: String(raw.to ?? owner),
		thread: String(raw.thread ?? id),
		hop: Number.isInteger(raw.hop) ? raw.hop : 0,
		created: String(raw.created ?? ""),
	};
	for (const k of ["kind", "rerouted_from", "passed_on", "run", "note", "schedule", "about"] as const) if (typeof raw[k] === "string") meta[k] = raw[k];
	if (raw.attachments !== undefined && raw.attachments !== null) {
		if (!Array.isArray(raw.attachments) || raw.attachments.some((a: unknown) => typeof a !== "string")) throw new Error("attachments must be a list of paths");
		if (raw.attachments.length) meta.attachments = raw.attachments;
	}
	if (typeof raw.plugin === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(raw.plugin)) meta.plugin = raw.plugin;
	if (raw.data && typeof raw.data === "object" && !Array.isArray(raw.data) && JSON.stringify(raw.data).length <= MAX_PLUGIN_DATA) meta.data = raw.data as Record<string, unknown>;
	if (Array.isArray(raw.authors) && raw.authors.every((a: unknown) => typeof a === "string" && TOKEN.test(a))) meta.authors = raw.authors as string[];
	if (raw.owned === true) meta.owned = true;
	if (!meta.plugin && meta.kind) {
		const old = oldHeader(raw, meta.kind);
		if (old) {
			meta.plugin = old.plugin;
			meta.data = old.data;
			if (old.authors.length) meta.authors = old.authors;
		}
	}
	const o = raw.origin as Record<string, unknown> | undefined;
	if (o && typeof o === "object" && ["from", "quote", "card", "tool", "outcome"].every((k) => typeof o[k] === "string"))
		meta.origin = { from: String(o.from), ...(typeof o.thread === "string" ? { thread: o.thread } : {}), quote: String(o.quote), card: String(o.card), tool: String(o.tool), outcome: String(o.outcome), ...(o.via === "surface" || o.via === "voice" ? { via: o.via } : {}), ...(o.via === "surface" && typeof o.by === "string" ? { by: o.by } : {}), ...(o.via === "voice" && o.browsed === true ? { browsed: true } : {}), ...(o.via === "voice" && o.tainted === true ? { tainted: true } : {}), ...(o.via === "voice" && typeof o.agent === "string" && AGENT_NAME.test(o.agent) ? { agent: o.agent, ...(o.channel === true ? { channel: true as const } : {}) } : {}) };
	if (typeof raw.surface === "string" && SURFACE_ID.test(raw.surface)) meta.surface = raw.surface;
	// A block that does not check is dropped: the body says the same in plain text.
	const block = raw.block === undefined ? undefined : parseBlock(raw.block);
	if (block) meta.block = block;
	const ui = parseUi(raw.ui);
	if (ui) meta.ui = ui;
	const voice = parseVoice(raw.voice);
	if (voice) meta.voice = voice;
	if (meta.from === "bots" && typeof raw.receipt === "string" && /^(skill|sched)_[0-9A-Z]{26}$/.test(raw.receipt)) meta.receipt = raw.receipt;
	if (typeof raw.agent_thread === "string" && AGENT_NAME.test(raw.agent_thread)) meta.agent_thread = raw.agent_thread;
	return { meta, body };
}

export class House {
	readonly root: string;
	readonly owner: Owner;
	/** scan's parsed messages by path, with the file's identity (inode, size, mtime, ctime) they were parsed from: the sweep scans every inbox every tick. */
	private scanned = new Map<string, Map<string, { sig: string; meta: Meta; body: string }>>();
	constructor(root: string, owner?: Owner) {
		// Canonical: every confinement check compares against the realpath, never the spelling we were given.
		this.root = fs.realpathSync(root);
		this.owner = owner ?? loadOwner(this.root);
	}
	inbox(who: string): string {
		return who === this.owner.id ? path.join(this.root, this.owner.id, "inbox") : path.join(this.root, "personas", who, "inbox");
	}
	personaDir(id: string): string {
		return path.join(this.root, "personas", id);
	}
	/** Whether the persona's folder is still the house's: persona.md is there, or the folder is a link whose target is away for now (an unmounted volume). */
	isThere(id: string): boolean {
		if (this.isPersona(id)) return true;
		try {
			return fs.lstatSync(this.personaDir(id)).isSymbolicLink();
		} catch {
			return false;
		}
	}

	isPersona(id: string): boolean {
		return PERSONA.test(id) && !RESERVED.includes(id) && fs.existsSync(path.join(this.personaDir(id), "persona.md"));
	}

	/** Unprocessed messages, sorted by id; dotfiles, done/ and other files skipped, unreadable ones reported. */
	scan(who: string): { messages: Message[]; errors: string[] } {
		const dir = this.inbox(who);
		const messages: Message[] = [];
		const errors: string[] = [];
		let names: string[] = [];
		try {
			names = fs.readdirSync(dir);
		} catch {
			this.scanned.delete(dir);
			return { messages, errors };
		}
		const was = this.scanned.get(dir);
		const cache = new Map<string, { sig: string; meta: Meta; body: string }>();
		for (const name of names) {
			const p = path.join(dir, name);
			if (name.startsWith(".") || !name.endsWith(".md")) continue;
			try {
				// A dangling link throws here: reported like any message that cannot be read, never fatal to the tick.
				const st = fs.statSync(p);
				if (!st.isFile()) continue;
				// Every write here is a rename (a new inode) or at least moves mtime and ctime: an unchanged signature is the same text.
				const sig = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
				let m = was?.get(name);
				if (m?.sig !== sig) m = { sig, ...parse(fs.readFileSync(p, "utf8"), name.slice(0, -3), who) };
				cache.set(name, m);
				// A copy of the meta: a caller that changes it does not change the cache.
				messages.push({ meta: { ...m.meta }, body: m.body, path: p });
			} catch (err) {
				errors.push(`${p}: ${(err as Error).message}`);
			}
		}
		this.scanned.set(dir, cache);
		messages.sort((a, b) => (a.meta.id < b.meta.id ? -1 : a.meta.id > b.meta.id ? 1 : 0));
		return { messages, errors };
	}

	/** Whether a message by this id is in the inbox or in inbox/done/. */
	exists(who: string, id: string): boolean {
		const dir = this.inbox(who);
		return fs.existsSync(path.join(dir, `${id}.md`)) || fs.existsSync(path.join(dir, "done", `${id}.md`));
	}

	write(meta: Meta, body: string): string {
		const p = path.join(this.inbox(meta.to), `${meta.id}.md`);
		writeAtomic(p, render(meta, body));
		return p;
	}

	moveToDone(m: Message): void {
		const done = path.join(path.dirname(m.path), "done");
		fs.mkdirSync(done, { recursive: true });
		try {
			fs.renameSync(m.path, path.join(done, path.basename(m.path)));
		} catch (err) {
			// Already moved by an earlier pass: what matters is that it is out of the inbox.
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
	}

	/** A message a run took goes back to the inbox, for another run (src/retry-later.ts); one that is not in done/ stays where it is. */
	moveBack(who: string, id: string): void {
		const dir = this.inbox(who);
		try {
			fs.renameSync(path.join(dir, "done", `${id}.md`), path.join(dir, `${id}.md`));
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
	}

	/** A notice to the owner that no longer holds goes to done/; whether it was ever sent. */
	settle(id: string): boolean {
		if (!this.exists(this.owner.id, id)) return false;
		this.moveToDone({ meta: { id } as Meta, body: "", path: path.join(this.inbox(this.owner.id), `${id}.md`) });
		return true;
	}

	/** Messages from inbox/done/ by id, in the order given; one that is gone is left out. */
	readDone(who: string, ids: readonly string[]): Message[] {
		const out: Message[] = [];
		for (const id of ids) {
			const p = path.join(this.inbox(who), "done", `${id}.md`);
			try {
				out.push({ ...parse(fs.readFileSync(p, "utf8"), id, who), path: p });
			} catch {}
		}
		return out;
	}

	/** A notice from the daemon (`bots`), hop 0, `about` the persona it concerns. A fixed id makes it idempotent. */
	notice(to: string, text: string, id = ulid(), about?: string): void {
		if (this.exists(to, id)) return;
		this.write({ id, from: "bots", to, thread: id, hop: 0, created: new Date().toISOString(), kind: "notice", ...(about ? { about } : {}) }, text);
	}

	memory(persona: string): string {
		try {
			return fs.readFileSync(path.join(this.personaDir(persona), "memory.md"), "utf8");
		} catch {
			return "";
		}
	}

	runsDir(): string {
		return path.join(this.root, "runs");
	}

	/** A message over the hop limit goes to the owner instead, marked with where it was going (the Rust daemon's reroute rule). */
	rerouteIfOver(m: Message, hopLimit: number): Message | undefined {
		if (m.meta.hop <= hopLimit || m.meta.to === this.owner.id) return undefined;
		const meta: Meta = {
			...m.meta,
			rerouted_from: m.meta.to,
			note: `hop ${m.meta.hop} is over the limit of ${hopLimit}; sent to ${this.owner.id} instead of ${m.meta.to}`,
			to: this.owner.id,
		};
		// A crash between the write and the remove leaves the copy; after the owner read it, it is in done/, and a second write would make it unread again.
		const p = this.exists(this.owner.id, meta.id) ? path.join(this.inbox(this.owner.id), `${meta.id}.md`) : this.write(meta, m.body);
		fs.rmSync(m.path, { force: true });
		return { meta, body: m.body, path: p };
	}

	/** A persona's inbox and memory.md, created when missing. */
	ensurePersona(id: string): void {
		fs.mkdirSync(path.join(this.inbox(id), "done"), { recursive: true });
		const mem = path.join(this.personaDir(id), "memory.md");
		if (!fs.existsSync(mem)) fs.writeFileSync(mem, "# Memory\n");
	}
}

/**
 * Resolves `rel` inside `<house>/work/` or throws. `path.resolve` folds `..`; the result is compared
 * case-insensitively (APFS is case-insensitive) against the canonical work/ path; every existing component from
 * work/ down is lstat'ed and a symlink anywhere refuses the path; and the deepest existing ancestor's realpath must
 * still be inside work/, so a path aliased through /System/Volumes/Data or a case variant cannot escape.
 */
export function confine(house: House, rel: string): string {
	if (typeof rel !== "string" || !rel.trim()) throw new Error("the path is empty");
	if (rel.includes("\0")) throw new Error("the path has a NUL byte");
	const work = path.join(house.root, "work");
	fs.mkdirSync(work, { recursive: true });
	const workReal = fs.realpathSync(work);
	const stripped = rel.replace(/^work\//i, "");
	const target = path.resolve(workReal, stripped);
	const inside = (p: string) => {
		const a = p.toLowerCase();
		const b = workReal.toLowerCase();
		return a === b || a.startsWith(b + path.sep);
	};
	if (!inside(target) || target.toLowerCase() === workReal.toLowerCase()) throw new Error(`${rel} is outside work/`);
	let cur = workReal;
	for (const part of path.relative(workReal, target).split(path.sep)) {
		cur = path.join(cur, part);
		let st: fs.Stats;
		try {
			st = fs.lstatSync(cur);
		} catch {
			break; // the rest does not exist yet
		}
		if (st.isSymbolicLink()) throw new Error(`${rel} goes through a symlink`);
		if (!inside(fs.realpathSync(cur))) throw new Error(`${rel} is outside work/`);
	}
	return target;
}

/** Test hook only: called inside the pinned walk, at "walk" (a folder lstat'ed, before it is entered) and "use" (the final folder entered, before the file is touched). */
export const confineHooks: { hook?: (stage: "walk" | "use", name: string) => void } = {};

/** O_NONBLOCK on every open: a FIFO in work/ (a sandboxed shell can make one) would otherwise block the runtime's only thread. */
const NOFOLLOW_READ = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

const sameNode = (a: fs.Stats, b: fs.Stats) => a.dev === b.dev && a.ino === b.ino;

/**
 * Runs `use` with the process's working folder pinned to the folder that holds `rel`, walked down from work/ one name at a
 * time, and gives it the last name. Node has no openat, so the working folder stands in for a directory fd: each name
 * is lstat'ed in the folder already entered, entered with a one-name chdir, and the folder entered must be the same
 * inode the lstat saw (a folder has one name, so a symlink swapped in between lands somewhere else and is refused).
 * Inside `use`, a relative name is one lookup in a folder that is inside work/, whatever happens to the path above it.
 * `use` must be synchronous: the working folder is the process's, and it is put back before anything else runs.
 */
function inConfined<T>(house: House, rel: string, mkdir: boolean, use: (name: string) => T, folder = false): T {
	const target = confine(house, rel);
	const workReal = fs.realpathSync(path.join(house.root, "work"));
	const parts = path.relative(workReal, target).split(path.sep);
	// With `folder`, rel is itself walked and entered, and `use` gets ".".
	const name = folder ? "." : parts.pop()!;
	let back: string | undefined;
	try {
		back = process.cwd();
	} catch {}
	try {
		const enter = (dir: string, seen: fs.Stats) => {
			process.chdir(dir);
			if (!sameNode(fs.statSync("."), seen)) throw new Error(`${rel} changed while it was being opened`);
		};
		enter(workReal, fs.lstatSync(workReal));
		for (const part of parts) {
			let st: fs.Stats;
			try {
				st = fs.lstatSync(part);
			} catch (err) {
				if (!mkdir || (err as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`${rel} does not exist`);
				fs.mkdirSync(part);
				st = fs.lstatSync(part);
			}
			if (st.isSymbolicLink()) throw new Error(`${rel} goes through a symlink`);
			if (!st.isDirectory()) throw new Error(folder && part === parts.at(-1) ? `${rel} is not a folder` : `${rel} goes through a file that is not a folder`);
			confineHooks.hook?.("walk", part);
			enter(part, st);
		}
		confineHooks.hook?.("use", name);
		return use(name);
	} finally {
		try {
			process.chdir(back ?? house.root);
		} catch {
			process.chdir(house.root);
		}
	}
}

/** An lstat of a work/ path, taken in its pinned folder; undefined when it or a folder on the way does not exist. Throws outside work/ or through a symlink. */
export function statConfined(house: House, rel: string): fs.Stats | undefined {
	try {
		return inConfined(house, rel, false, (name) => fs.lstatSync(name));
	} catch (err) {
		if ((err as Error).message === `${rel} does not exist` || (err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err;
	}
}

/**
 * Opens an existing regular file in work/ for reading, with O_NOFOLLOW in its pinned folder: no symlink anywhere on the path,
 * and the file opened is the one inside work/ even when a folder on the way is swapped while it opens. The caller closes the fd.
 */
export function openConfined(house: House, rel: string): { fd: number; st: fs.Stats } {
	return inConfined(house, rel, false, (name) => {
		let fd: number;
		try {
			fd = fs.openSync(name, NOFOLLOW_READ);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "ELOOP" || code === "EMLINK") throw new Error(`${rel} goes through a symlink`);
			if (code === "ENOENT") throw new Error(`${rel} does not exist`);
			throw err;
		}
		const st = fs.fstatSync(fd);
		if (!st.isFile()) {
			fs.closeSync(fd);
			throw new Error(`${rel} is not a file`);
		}
		return { fd, st };
	});
}

/** The bytes of a regular file in work/ (see openConfined); throws when it is over `max` bytes. */
export function readConfined(house: House, rel: string, max = Infinity): Buffer {
	const { fd, st } = openConfined(house, rel);
	try {
		if (st.size > max) throw new Error(`${rel} is over ${max} bytes`);
		return fs.readFileSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/** The names in a folder of work/, from its pinned folder (folders marked as Dirents say). */
export function listConfined(house: House, rel: string): fs.Dirent[] {
	return inConfined(house, rel, false, (name) => fs.readdirSync(name, { withFileTypes: true }), true);
}

/**
 * Writes a file in work/, the folders on the way made when missing, all from its pinned folder: a dot temp file
 * (O_EXCL|O_NOFOLLOW) renamed over the name, both one name in a folder inside work/, so a scanner never sees half a file
 * and nothing lands outside work/ however the path is swapped meanwhile. `exclusive` creates the file in place instead
 * and refuses one that exists. A symlink or folder at the name is refused, not replaced.
 */
export function writeConfined(house: House, rel: string, data: string | Uint8Array, opts: { exclusive?: boolean } = {}): void {
	inConfined(house, rel, true, (name) => {
		let st: fs.Stats | undefined;
		try {
			st = fs.lstatSync(name);
		} catch {}
		if (st?.isSymbolicLink()) throw new Error(`${rel} goes through a symlink`);
		if (st?.isDirectory()) throw new Error(`${rel} is a folder`);
		const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
		if (opts.exclusive) {
			const fd = fs.openSync(name, flags, 0o666);
			try {
				fs.writeFileSync(fd, data);
			} finally {
				fs.closeSync(fd);
			}
			return;
		}
		const tmp = `.${name}.${ulid()}.tmp`;
		try {
			const fd = fs.openSync(tmp, flags, 0o666);
			try {
				fs.writeFileSync(fd, data);
			} finally {
				fs.closeSync(fd);
			}
			fs.renameSync(tmp, name);
		} catch (err) {
			fs.rmSync(tmp, { force: true });
			throw err;
		}
	});
}

/** Removes a file (or with `folder`, an empty folder) in work/ from its pinned folder; a symlink on the way refuses. */
export function removeConfined(house: House, rel: string, folder = false): void {
	inConfined(house, rel, false, (name) => (folder ? fs.rmdirSync(name) : fs.unlinkSync(name)));
}
