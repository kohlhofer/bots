// What the plugin remembers between starts, in runs/telegram/state.json (mode 600): the bot, the one paired account, how far Telegram's messages were
// read, which threads are Telegram's, and what still has to be sent. Never the token (the house's secret store has it), and no words of a persona's:
// an answer waiting to be sent is named by its message's id. A file that does not check reads as nobody paired.
import path from "node:path";
import { isObj, readJson, writeAtomic } from "../../src/plugin-util.ts";

/** A thread Telegram started: with whom, when last used, the request from which on its answers go to Telegram, and whether the owner has written in it on the page since. */
export type Thread = { persona: string; at: number; since: string; page?: true };
/** Something to send: a persona's message to the owner by id, or a sentence of the plugin's own. `part`: how many of its messages went out. */
export type Out = { message?: string; text?: string; persona?: string; thread?: string; part: number };
/** A run that works on something from Telegram, until it ends. */
export type Open = { persona: string; thread: string; at: number; replied?: true; carded?: true; handed?: true };
export type State = {
	bot?: { id: string; username: string };
	/** `by`: the device whose page made the code, null for this computer's own. */
	paired?: { id: number; name: string; at: string; by?: string | null };
	/** The next update to ask Telegram for. */
	offset: number;
	/** The bot a message goes to when it names none. */
	to?: string;
	/** Messages the bots send on their own go to Telegram too. */
	forward: boolean;
	threads: Record<string, Thread>;
	open: Record<string, Open>;
	/** The request being passed on, written down before it is: the same update after a crash is asked under the same id, so once. */
	pending?: { update: number; id: string; persona: string };
	out: Out[];
	/** Ids of messages already queued or sent. */
	sent: string[];
	/** Which bot and thread each message sent to Telegram was, so a reply to it there goes back to them: [Telegram's message id, persona, thread]. */
	replies: [number, string, string][];
	/** When a run behind an answer sent to Telegram last read outside text, or a web page. */
	read: { tainted?: number; browsed?: number };
};

export const fresh = (): State => ({ offset: 0, forward: false, threads: {}, open: {}, out: [], sent: [], replies: [], read: {} });

const THREADS = 200;
const SENT = 500;
const REPLIES = 300;
const OPEN_MS = 24 * 60 * 60_000;

const str = (v: unknown): v is string => typeof v === "string";
const num = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

export class SaveError extends Error {}

export class Store {
	private readonly file: string;
	private readonly now: () => number;
	state: State;

	constructor(dir: string, now: () => number) {
		this.file = path.join(dir, "state.json");
		this.now = now;
		this.state = this.read();
	}

	private read(): State {
		const s = fresh();
		const raw = readJson(this.file);
		if (!isObj(raw)) return s;
		const entries = (v: unknown) => (isObj(v) ? Object.entries(v) : []);
		if (isObj(raw.bot) && str(raw.bot.id) && str(raw.bot.username)) s.bot = { id: raw.bot.id, username: raw.bot.username };
		if (s.bot && isObj(raw.paired) && num(raw.paired.id) && raw.paired.id > 0 && str(raw.paired.name) && str(raw.paired.at)) s.paired = { id: raw.paired.id, name: raw.paired.name, at: raw.paired.at, ...(raw.paired.by === null || str(raw.paired.by) ? { by: raw.paired.by } : {}) };
		if (num(raw.offset) && raw.offset >= 0) s.offset = raw.offset;
		if (str(raw.to)) s.to = raw.to;
		if (!s.paired) return s;
		s.forward = raw.forward === true;
		for (const [id, t] of entries(raw.threads)) if (isObj(t) && str(t.persona) && num(t.at) && str(t.since)) s.threads[id] = { persona: t.persona, at: t.at, since: t.since, ...(t.page === true ? { page: true as const } : {}) };
		for (const [id, o] of entries(raw.open))
			if (isObj(o) && str(o.persona) && str(o.thread) && num(o.at)) s.open[id] = { persona: o.persona, thread: o.thread, at: o.at, ...(o.replied === true ? { replied: true as const } : {}), ...(o.carded === true ? { carded: true as const } : {}), ...(o.handed === true ? { handed: true as const } : {}) };
		if (isObj(raw.pending) && num(raw.pending.update) && str(raw.pending.id) && str(raw.pending.persona)) s.pending = { update: raw.pending.update, id: raw.pending.id, persona: raw.pending.persona };
		if (Array.isArray(raw.out)) for (const o of raw.out as unknown[]) if (isObj(o) && (str(o.message) || str(o.text)) && num(o.part)) s.out.push({ ...(str(o.message) ? { message: o.message } : { text: o.text as string }), ...(str(o.persona) ? { persona: o.persona } : {}), ...(str(o.thread) ? { thread: o.thread } : {}), part: o.part });
		if (Array.isArray(raw.sent)) s.sent = raw.sent.filter(str);
		if (Array.isArray(raw.replies)) s.replies = (raw.replies as unknown[]).filter((r): r is [number, string, string] => Array.isArray(r) && num(r[0]) && str(r[1]) && str(r[2]));
		if (isObj(raw.read)) s.read = { ...(num(raw.read.tainted) ? { tainted: raw.read.tainted } : {}), ...(num(raw.read.browsed) ? { browsed: raw.read.browsed } : {}) };
		return s;
	}

	/** Writes it, the oldest of each list dropped. Throws a SaveError: what depends on it having been written then waits. */
	save(): void {
		const s = this.state;
		const old = Object.entries(s.threads).sort(([, a], [, b]) => b.at - a.at).slice(THREADS);
		for (const [id] of old) delete s.threads[id];
		for (const [id, o] of Object.entries(s.open)) if (this.now() - o.at > OPEN_MS) delete s.open[id];
		s.sent = s.sent.slice(-SENT);
		s.replies = s.replies.slice(-REPLIES);
		try {
			writeAtomic(this.file, `${JSON.stringify(s)}\n`, { mode: 0o600 });
		} catch (err) {
			throw new SaveError((err as Error).message);
		}
	}
}
