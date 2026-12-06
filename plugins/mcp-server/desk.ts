// What happens to each request an agent passes on, and the answers that come back. The core writes the request (ServiceEnv.relay with `agent`:
// a message from bots the persona reads as the agent's, never the owner's) and the persona answers the owner in the request's thread. The desk
// watches the house's events to tie runs and answers to requests: the run that took the request in, the runs a card's outcome or a hand-off's
// answer woke for it, the cards those runs made, and every message they wrote to the owner. It is the voice desk's bookkeeping
// (plugins/voice/desk.ts) without speech: an agent reads the whole answer, and may come back for it later, so requests are kept on disk.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PluginEvent, PluginMessage, RelayOpts } from "../../src/plugin-api.ts";

/** Requests of one agent that may wait for an answer at once, and in an hour. */
export const MAX_OPEN = 5;
export const MAX_PER_HOUR = 30;
/** A request nothing came back for in this long stops counting as open. */
export const OPEN_MS = 6 * 60 * 60_000;
/** What a request's runs read counts toward the agent's next request this long. */
export const TAINT_MS = 2 * 60 * 60_000;
/** Requests kept on disk, and for how long. */
const KEEP = 300;
const KEEP_MS = 7 * 24 * 60 * 60_000;

export type AskState = "queued" | "working" | "waiting_for_owner" | "handed_off" | "answered" | "finished_silent" | "failed" | "expired";

export type Ask = {
	id: string;
	thread: string;
	persona: string;
	client: string;
	at: number;
	state: AskState;
	runs: string[];
	/** Runs a hand-off's answer woke: their first message to the owner answers the request in whatever thread. */
	linked: string[];
	/** [thread, persona] of each message its runs sent to another persona, while that persona's answer is awaited. */
	handoffs: [string, string][];
	cards: number;
	/** The owner's-box messages that answer it, oldest first. */
	replies: string[];
	/** Runs whose end was seen. */
	ended: string[];
};

export type Reply = { id: string; from: string; name: string; at: string; text: string };
export type Read = { thread: string; bot: string; status: AskState; replies: Reply[]; cards: number };

export type DeskDeps = {
	owner: string;
	message(box: string, id: string): PluginMessage | undefined;
	messages(box: string): PluginMessage[];
	subscribe(fn: (e: PluginEvent) => void): () => void;
	relay(persona: string, request: string, opts: RelayOpts): { ok: true; id: string; thread: string } | { ok: false; error: string };
	name(id: string): string;
	now(): number;
	log(line: string): void;
	/** The folder the requests are kept in; none keeps them in memory only. */
	dataDir?: string;
};

const ACTIVE: readonly AskState[] = ["queued", "working", "handed_off"];

export class AgentDesk {
	private readonly deps: DeskDeps;
	private asks: Ask[];
	private readonly times = new Map<string, number[]>();
	private readonly running = new Map<string, string>();
	private readonly runStart = new Map<string, number>();
	private readonly runFlags = new Map<string, { tainted: boolean; browsed: boolean }>();
	private readonly credited = new Set<string>();
	private readonly waiters = new Set<() => void>();
	private off?: () => void;

	constructor(deps: DeskDeps) {
		this.deps = deps;
		this.asks = this.load();
	}

	start(): void {
		this.off ??= this.deps.subscribe((e) => {
			try {
				this.handle(e);
			} catch (err) {
				// Called inside the bus's emit: nothing may be thrown into it.
				this.deps.log(`ERROR mcp-server: an event could not be handled: ${(err as Error).message}`);
			}
		});
	}

	stop(): void {
		this.off?.();
		this.off = undefined;
		for (const w of [...this.waiters]) w();
		this.waiters.clear();
	}

	private file(): string | undefined {
		return this.deps.dataDir ? path.join(this.deps.dataDir, "requests.json") : undefined;
	}

	private load(): Ask[] {
		const f = this.file();
		if (!f) return [];
		try {
			const raw = JSON.parse(fs.readFileSync(f, "utf8")) as unknown;
			return Array.isArray(raw) ? (raw as Ask[]).filter((a) => a && typeof a.id === "string" && typeof a.thread === "string" && typeof a.persona === "string" && typeof a.client === "string" && Array.isArray(a.runs) && Array.isArray(a.replies)) : [];
		} catch {
			return [];
		}
	}

	private save(): void {
		const f = this.file();
		const now = this.deps.now();
		this.asks = this.asks.filter((a) => now - a.at < KEEP_MS).slice(-KEEP);
		if (f) {
			try {
				const tmp = `${f}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
				fs.writeFileSync(tmp, JSON.stringify(this.asks));
				fs.renameSync(tmp, f);
			} catch (err) {
				this.deps.log(`WARN mcp-server: requests not saved: ${(err as Error).message}`);
			}
		}
		for (const w of [...this.waiters]) w();
	}

	private expire(): void {
		const now = this.deps.now();
		let changed = false;
		for (const a of this.asks)
			if (ACTIVE.includes(a.state) && now - a.at > OPEN_MS) {
				a.state = "expired";
				a.handoffs = [];
				changed = true;
			}
		if (changed) this.save();
	}

	/** What the agent's recent requests read, for its next one: a run still going, or one whose end was not seen, counts as having read outside text. */
	flagsOf(client: string): { tainted?: true; browsed?: true } {
		const now = this.deps.now();
		const out: { tainted?: true; browsed?: true } = {};
		for (const a of this.asks) {
			if (a.client !== client || now - a.at > TAINT_MS) continue;
			for (const run of a.runs) {
				const f = this.runFlags.get(run) ?? { tainted: true, browsed: false };
				if (f.tainted || f.browsed || a.linked.includes(run)) out.tainted = true;
				if (f.browsed) out.browsed = true;
			}
		}
		return out;
	}

	/** Passes a request on to a persona as the agent's. A follow-up names the thread of an earlier request of the same agent. */
	ask(client: { id: string; name: string }, persona: string, text: string, thread?: string): { ok: true; ask: Ask } | { ok: false; error: string } {
		this.expire();
		const now = this.deps.now();
		const mine = this.asks.filter((a) => a.client === client.id);
		if (mine.filter((a) => ACTIVE.includes(a.state)).length >= MAX_OPEN) return { ok: false, error: `${MAX_OPEN} of your requests are still being worked on. Read their replies, or wait, before asking more.` };
		const times = (this.times.get(client.id) ?? []).filter((t) => now - t < 60 * 60_000);
		if (times.length >= MAX_PER_HOUR) return { ok: false, error: `That is ${MAX_PER_HOUR} requests in an hour, the most an agent may make. Try again later.` };
		if (thread !== undefined) {
			const earlier = mine.find((a) => a.thread === thread);
			if (!earlier) return { ok: false, error: "That thread is not one of your requests. Leave it out to start a new one." };
			if (earlier.persona !== persona) return { ok: false, error: `That thread is with ${earlier.persona}; a follow-up goes to the same bot.` };
		}
		const r = this.deps.relay(persona, text, { session: client.id, agent: client.name, ...(thread ? { thread } : {}), ...this.flagsOf(client.id) });
		if (!r.ok) return { ok: false, error: r.error };
		times.push(now);
		this.times.set(client.id, times);
		const a: Ask = { id: r.id, thread: r.thread, persona, client: client.id, at: now, state: "queued", runs: [], linked: [], handoffs: [], cards: 0, replies: [], ended: [] };
		this.asks.push(a);
		this.save();
		return { ok: true, ask: a };
	}

	/** The agent's requests in a thread: the newest one's status and every answer, oldest first, after the reply `after` when given. Undefined when the thread is not the agent's. */
	read(client: string, thread: string, after?: string): Read | undefined {
		this.expire();
		const mine = this.asks.filter((a) => a.client === client && a.thread === thread);
		if (!mine.length) return undefined;
		const last = mine[mine.length - 1];
		const ids = [...new Set(mine.flatMap((a) => a.replies))].sort();
		const replies: Reply[] = [];
		for (const id of ids) {
			if (after && id <= after) continue;
			const m = this.deps.message(this.deps.owner, id);
			if (m) replies.push({ id, from: m.from, name: this.deps.name(m.from), at: m.created, text: m.body.trim() });
		}
		return { thread, bot: last.persona, status: last.state, replies, cards: mine.reduce((n, a) => n + a.cards, 0) };
	}

	/** The agent's newest requests, newest first. */
	recent(client: string, limit = 20): Ask[] {
		this.expire();
		return this.asks.filter((a) => a.client === client).slice(-limit).reverse();
	}

	/** Whether a run of the persona is going, as far as the events since start say. */
	isRunning(persona: string): boolean {
		return this.running.has(persona);
	}

	/** Waits up to `ms` for anything to change on the desk; resolves at once when the desk stops. */
	changed(ms: number): Promise<void> {
		return new Promise((resolve) => {
			let timer: NodeJS.Timeout | undefined;
			const done = () => {
				clearTimeout(timer);
				this.waiters.delete(done);
				resolve();
			};
			timer = setTimeout(done, ms);
			timer.unref?.();
			this.waiters.add(done);
		});
	}

	private handle(e: PluginEvent): void {
		const d = (e.data ?? {}) as Record<string, unknown>;
		if (e.type === "run.started" && e.persona && e.run) this.started(e.persona, e.run, Array.isArray(d.consumed) ? d.consumed.filter((x): x is string => typeof x === "string") : []);
		else if (e.type === "approval.added" && e.run) {
			let changed = false;
			for (const a of this.asks) if (a.runs.includes(e.run) && a.state !== "expired") (a.cards++, (changed = true));
			if (changed) this.save();
		} else if (e.type === "message.created" && e.persona === this.deps.owner && typeof d.id === "string" && typeof d.from === "string" && typeof d.thread === "string") {
			if (this.reply(d.id, d.from, d.thread, this.running.get(d.from))) this.save();
		} else if (e.type === "message.created" && e.persona && e.persona !== this.deps.owner && typeof d.run === "string" && typeof d.from === "string" && typeof d.to === "string" && typeof d.thread === "string") {
			let changed = false;
			for (const a of this.asks) {
				if (a.persona !== d.from || d.to === d.from || !a.runs.includes(d.run) || a.state === "expired") continue;
				a.handoffs.push([d.thread, d.to]);
				changed = true;
			}
			if (changed) this.save();
		} else if (e.type === "run.finished" && e.persona && e.run) this.finished(e.persona, e.run, String(d.status ?? ""), { tainted: d.tainted !== false, browsed: d.browsed === true });
	}

	private started(persona: string, run: string, consumed: string[]): void {
		this.running.set(persona, run);
		this.runStart.set(run, Date.now());
		if (this.runStart.size > 400) this.runStart.delete(this.runStart.keys().next().value!);
		let changed = false;
		const add = (a: Ask, linked: boolean) => {
			if (!a.runs.includes(run)) a.runs.push(run);
			if (linked && !a.linked.includes(run)) a.linked.push(run);
			// A card's outcome or a hand-off's answer takes the request up again; an answer it already has stays its status.
			if (a.state !== "answered") a.state = "working";
			changed = true;
		};
		for (const a of this.asks) if (a.persona === persona && consumed.includes(a.id)) add(a, false);
		for (const id of consumed) {
			const m = this.deps.message(persona, id);
			if (!m || m.from === this.deps.owner) continue;
			// A card's outcome for a call a run of the request made: the run that takes it in works for the request too.
			if (m.kind === "mcp-result" && m.from === "bots" && m.origin?.via === "voice" && m.origin.thread)
				for (const a of this.asks) if (a.persona === persona && a.thread === m.origin.thread && a.state !== "expired") add(a, false);
			// The answer of a persona the request was handed to, in the hand-off's thread.
			for (const a of this.asks)
				if (a.persona === persona && a.state !== "expired" && a.handoffs.some(([t, who]) => t === m.thread && who === m.from)) {
					a.handoffs = a.handoffs.filter(([t, who]) => !(t === m.thread && who === m.from));
					add(a, true);
				}
		}
		if (changed) this.save();
	}

	/** A message from the persona to the owner, written by `run`: an answer to the request that run works for, in its thread (a linked run's first, in any). */
	private reply(id: string, from: string, thread: string, run: string | undefined): boolean {
		if (!run) return false;
		const mine = this.asks.filter((a) => a.persona === from && a.state !== "expired" && a.runs.includes(run) && !a.replies.includes(id));
		const ask = mine.find((a) => a.thread === thread || a.id === thread) ?? (this.credited.has(run) ? undefined : mine.find((a) => a.linked.includes(run)));
		if (!ask) return false;
		const m = this.deps.message(this.deps.owner, id);
		if (!m || m.from !== from) return false;
		this.credited.add(run);
		ask.replies.push(id);
		ask.state = "answered";
		return true;
	}

	private finished(persona: string, run: string, status: string, read: { tainted: boolean; browsed: boolean }): void {
		if (this.running.get(persona) === run) this.running.delete(persona);
		if (!read.tainted && this.asks.some((a) => a.linked.includes(run))) read = { ...read, tainted: true };
		this.runFlags.set(run, read);
		if (this.runFlags.size > 400) this.runFlags.delete(this.runFlags.keys().next().value!);
		// The answer is written before the run ends, and the sweep may not have announced it yet: what this run wrote to the owner.
		const since = (this.runStart.get(run) ?? 0) - 1000;
		for (const m of this.deps.messages(this.deps.owner)) if (m.from === persona && Date.parse(m.created) >= since) this.reply(m.id, persona, m.thread, run);
		for (const a of this.asks) {
			if (a.persona !== persona || !a.runs.includes(run) || a.ended.includes(run) || a.state === "expired") continue;
			a.ended.push(run);
			if (status !== "succeeded" && a.state !== "answered") {
				// Failed is its verdict: a hand-off's answer that comes later takes it up no more.
				a.state = "failed";
				a.handoffs = [];
			} else if (a.state === "answered") continue;
			else if (a.handoffs.length) a.state = "handed_off";
			else if (a.cards > 0) a.state = "waiting_for_owner";
			else a.state = "finished_silent";
		}
		this.save();
	}
}
