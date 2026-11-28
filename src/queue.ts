// The run queue, a port of the retired Rust daemon's queue without the opencode parts (parked slots, reload gates): one pending entry per
// key (triggers coalesce), priority the owner > Message > Cron then oldest, a concurrency limit, an hourly rate per persona,
// and workers held to concurrency - 1 slots (at least one). Pure: no I/O and no clock; callers pass the time.
// It lives in memory and is rebuilt from the house's files by each sweep.

// "alex" in Priority and Trigger is a state token, not the owner id (src/owner.ts): it is persisted, and old code reads it.
export type Priority = "cron" | "message" | "alex";
/**
 * `upkeep`: a session's save turn before a compaction or a new session (runtime.ts); `reflect`: the weekly review
 * (reflect.ts). `continue`: the owner answered a continue card. Neither upkeep nor reflect counts against the rate or is ever held by it.
 */
export type Trigger = "cron" | "message" | "alex" | "manual" | "worker" | "upkeep" | "reflect" | "build" | "continue";
const RANK: Record<Priority, number> = { cron: 0, message: 1, alex: 2 };
/** The sliding window the hourly rate counts over. */
export const WINDOW_MS = 60 * 60_000;

export function priorityOf(t: Trigger): Priority {
	return t === "cron" || t === "reflect" ? "cron" : t === "alex" || t === "manual" || t === "upkeep" || t === "continue" ? "alex" : "message";
}
export const maxPriority = (a: Priority, b: Priority): Priority => (RANK[a] >= RANK[b] ? a : b);

/** The queue key of a worker: persona ids cannot hold a `:`. */
export const workerKey = (id: string) => `worker:${id}`;
export const workerId = (key: string): string | undefined => (key.startsWith("worker:") ? key.slice(7) : undefined);
/** The queue key of a build (build.ts): a job on the shared model, like a worker. */
export const buildKey = (id: string) => `build:${id}`;
export const buildId = (key: string): string | undefined => (key.startsWith("build:") ? key.slice(6) : undefined);
/** Workers and builds: background jobs, held to concurrency - 1 slots and outside the rate. */
const background = (key: string) => workerId(key) !== undefined || buildId(key) !== undefined;

const EXEMPT: readonly Trigger[] = ["worker", "build", "upkeep", "reflect"];

export type Pending = { priority: Priority; triggers: Trigger[]; since: number; seq: number };
export type Next = { kind: "dispatch"; key: string; pending: Pending } | { kind: "limited"; key: string; pending: Pending };

export class Queue {
	concurrency: number;
	readonly pending = new Map<string, Pending>();
	/** Keys with a live run; each holds a slot. */
	readonly running = new Set<string>();
	private rates = new Map<string, number>();
	/** Start times of the runs the rate counts, per key, oldest first. */
	private runs = new Map<string, number[]>();
	private seq = 0;

	constructor(concurrency: number) {
		this.concurrency = Math.max(1, concurrency);
	}

	setRate(key: string, runsPerHour: number): void {
		this.rates.set(key, runsPerHour);
	}
	/** A key with no rate set is not limited. */
	rate(key: string): number {
		return this.rates.get(key) ?? Infinity;
	}
	/** Drops a key's pending entry and what is counted for it (the persona was removed). */
	forget(key: string): void {
		this.pending.delete(key);
		this.rates.delete(key);
		this.runs.delete(key);
	}

	/** Adds a trigger. An existing entry keeps its place and takes the higher priority. */
	push(key: string, trigger: Trigger, now: number, priority: Priority = priorityOf(trigger)): void {
		const p = this.pending.get(key);
		if (p) {
			p.priority = maxPriority(p.priority, priority);
			if (!p.triggers.includes(trigger)) p.triggers.push(trigger);
			return;
		}
		this.pending.set(key, { priority, triggers: [trigger], since: now, seq: ++this.seq });
	}

	/** Puts back an entry `next` handed out and the caller did not start: it keeps its place, and takes in what was pushed meanwhile. */
	putBack(key: string, entry: Pending): void {
		const p = this.pending.get(key);
		if (!p) return void this.pending.set(key, entry);
		this.pending.set(key, { priority: maxPriority(p.priority, entry.priority), triggers: [...new Set([...entry.triggers, ...p.triggers])], since: Math.min(p.since, entry.since), seq: Math.min(p.seq, entry.seq) });
	}

	/**
	 * The next thing to do: highest priority first, then oldest; keys with a live run are skipped (their entry waits);
	 * nothing while every slot is in use. `limited`: the entry is gone and the caller pauses the persona; `paused` are the
	 * personas already paused. The owner's priority, workers, builds, upkeep and the weekly review are never limited.
	 */
	next(now: number, paused: ReadonlySet<string> = new Set()): Next | undefined {
		if (this.running.size >= this.concurrency) return undefined;
		const workers = [...this.running].filter(background).length;
		const workerRoom = workers < Math.max(1, this.concurrency - 1);
		let best: [string, Pending] | undefined;
		for (const [key, p] of this.pending) {
			if (this.running.has(key)) continue;
			if (!workerRoom && background(key)) continue;
			if (!best || RANK[p.priority] > RANK[best[1].priority] || (p.priority === best[1].priority && p.seq < best[1].seq)) best = [key, p];
		}
		if (!best) return undefined;
		const [key, entry] = best;
		this.pending.delete(key);
		if (entry.priority !== "alex" && !entry.triggers.some((t) => EXEMPT.includes(t)) && (paused.has(key) || this.runsInWindow(key, now) >= this.rate(key))) return { kind: "limited", key, pending: entry };
		this.running.add(key);
		return { kind: "dispatch", key, pending: entry };
	}

	/** A run ended (or never started): its slot is free. */
	finish(key: string): void {
		this.running.delete(key);
	}
	/** Registers a run that is live without having been dispatched (found at startup). */
	adopt(key: string): void {
		this.running.add(key);
	}

	/** A run the rate counts has started. */
	noteRun(key: string, now: number): void {
		const runs = this.runs.get(key) ?? [];
		runs.push(now);
		this.runs.set(key, runs);
	}
	/** How many counted runs started in the last hour. */
	runsInWindow(key: string, now: number): number {
		const kept = (this.runs.get(key) ?? []).filter((t) => t > now - WINDOW_MS);
		if (kept.length) this.runs.set(key, kept);
		else this.runs.delete(key);
		return kept.length;
	}
	/** The owner said keep going: a full new allowance. */
	resetWindow(key: string): void {
		this.runs.delete(key);
	}

	isPending(key: string): boolean {
		return this.pending.has(key);
	}
	isRunning(key: string): boolean {
		return this.running.has(key);
	}
}
