// The life of a run, from the commit that starts it to the slot it gives back: the one way in (submit), the watch on its submission, its deadline
// and Stop, the steers it took, the finalizer's tries, and the ways it can end without one (abandon, giveUp). What a finished run means (its
// record, its session, its notices, its goal) is the runtime's finalize, called from here. Every step after the first commit can be repeated: a
// crash anywhere leaves a RunDoc that is not `reported`, and the next start goes on from it. docs/runs.md.
import fs from "node:fs";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { LiveDoc, type Conversation, type ConversationId, type Harness, type SettledSubmissionRecord, type SubmissionId } from "@earendil-works/pi-durable";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { SleepClock } from "./clock.ts";
import { ConvDoc, RunDoc, type RunState } from "./docs.ts";
import type { House } from "./house.ts";
import type { Goals } from "./goals.ts";
import type { Houses } from "./plugin-house.ts";
import type { Queue } from "./queue.ts";
import { localIso, recordPath, runningRecord, senderTail, writeRecord, type RunRecord } from "./records.ts";
import type { RetryLater } from "./retry-later.ts";
import { escapeControls } from "./text.ts";

/** How long an aborted run may go on before it is given up on. */
const ABORT_GRACE_MS = 2 * 60_000;
/** A second Stop this long after the first gives up on a run whose tool ignores the abort. */
const STOP_AGAIN_MS = 10_000;

/** A run this process holds a slot for. */
export type Active = { conv: Conversation; run: RunState; timeoutMs: number; key?: string; /** The name of the model it runs on. */ model?: string; tries?: number; watchFails?: number; retryAt?: number; finalizing?: boolean; settled?: boolean; abortedAt?: number; abortWhy?: "timedOut" | "stopped" };

/** What a start gives submit() beside the run's state. */
export type Submit = {
	content: string | (TextContent | ImageContent)[];
	/** What the run's entry says beside its id. */
	entry: Record<string, string | boolean | string[]>;
	/** Absent: the run's id. */
	requestId?: string;
	/** The about section this input carries, for the next run's notes. */
	aboutHash?: string;
	timeoutMs: number;
	/** The end of the log's `EVENT submitted` line. */
	said: string;
	/** File effects after the commit, by name; the record comes before them and the event after. */
	effects?: [string, (run: RunState) => void][];
	/** The run.started event's data beside the triggers; absent: the messages. */
	started?: Record<string, unknown>;
};

export type LifecycleEnv = {
	house: House;
	log: (line: string) => void;
	now: () => number;
	active: Map<string, Active>;
	harness: () => Harness;
	closing: () => boolean;
	sleep: SleepClock;
	opts: { finalizeTries?: number; finalizeBackoffMs?: number; abortGraceMs?: number; stopWaitMs?: number; faults?: { afterCommit?(key: string): void; effect?(name: string): void; finalize?(key: string): void } };
	queue: Queue;
	kick: () => void;
	probeNow: () => Promise<void>;
	/** A start went through: its key's failures are forgotten. Gives the model it runs on, and its key. */
	started: (key: string, run: RunState) => { model: string; key?: string };
	/** What the settled run means: its record, session, notices; ends with release(). */
	finalize: (key: string, a: Active, sub: SettledSubmissionRecord) => Promise<void>;
	browsers: { close(run: string): Promise<unknown> };
	boxes: { endRun(run: string): void };
	tools: () => { endRun(run: string): void };
	goals: Goals;
	houses: () => Houses;
	retries: RetryLater;
	bus: { emitBots(type: string, persona: string | null, run: string | null, data: unknown): void };
	notice: (text: string, id: string, about?: string) => void;
	deliverReport: (rec: RunRecord, report: string | undefined) => void;
	answeredTitle: (key: string, run: RunState) => string | { spoken: string; agent?: string } | undefined;
	ownerHeld: (key: string) => boolean;
};

export class RunLifecycle {
	readonly active: Map<string, Active>;
	private readonly env: LifecycleEnv;
	/** Runs the watchdog is aborting, so a slow abort does not stall the next tick. */
	private readonly aborting = new Set<string>();
	/** Runs the watchdog already aborted: never aborted twice, never the next run by mistake. */
	readonly aborted = new Set<string>();
	/** Runs given up on in this process: no tool runs in one any more (its RunDoc says `reported` only once that commit lands). */
	private readonly gaveUp = new Set<string>();

	constructor(env: LifecycleEnv) {
		this.env = env;
		this.active = env.active;
	}

	/** Whether this process gave up on a run that may still be going. */
	isGivenUp(run: string): boolean {
		return this.gaveUp.has(run);
	}

	/**
	 * The one way a run starts: its input and its RunDoc in one commit (so a crash leaves both or neither), then the record, the caller's own file
	 * effects and the event, each of which recovery can redo.
	 */
	async submit(conv: Conversation, state: Omit<RunState, "submissionId">, s: Submit): Promise<RunState> {
		const { runId, key } = state;
		const run = await conv.commit(async (tx) => {
			const submissionId = await conv.admit(tx, { type: "input", requestId: s.requestId ?? runId, content: s.content, whenBusy: "reject", entry: { kind: "bots.run", data: { run: runId, ...s.entry } } });
			const current: RunState = { ...state, submissionId };
			(await tx.doc(RunDoc, conv.id)).current = current;
			if (s.aboutHash !== undefined) (await tx.doc(ConvDoc, conv.id)).aboutHash = s.aboutHash;
			return current;
		}, context);
		this.env.log(`EVENT submitted ${runId} ${key} ${s.said}`);
		this.committed(key, { conv, run, timeoutMs: s.timeoutMs }, [
			["record", () => writeRecord(this.env.house.runsDir(), runningRecord(run, this.env.house.root, conv.id))],
			...(s.effects ?? []).map(([name, fn]): [string, () => void] => [name, () => fn(run)]),
			["events", () => this.env.bus.emitBots("run.started", key, runId, { triggers: run.triggers, ...(s.started ?? { consumed: run.messages }) })],
		]);
		return run;
	}

	/**
	 * After the dispatch commit the run belongs to the finalizer: the slot is held, the watch starts at once, and every
	 * file effect that follows only logs when it fails (recovery and the finalizer redo them).
	 */
	private committed(key: string, a: Active, effects: [string, () => void][]): void {
		Object.assign(a, this.env.started(key, a.run));
		this.active.set(key, a);
		void this.watch(key);
		try {
			this.env.opts.faults?.afterCommit?.(key);
		} catch (err) {
			this.env.log(`ERROR after the commit of ${a.run.runId} ${key}: ${(err as Error).message}`);
		}
		// Each on its own: a record that cannot be written must not keep the messages in the inbox, nor the reverse.
		for (const [name, fn] of effects)
			try {
				this.env.opts.faults?.effect?.(name);
				fn();
			} catch (err) {
				this.env.log(`ERROR after the commit of ${a.run.runId} ${key}, ${name}: ${(err as Error).message}`);
			}
		// The owner paused while this start was on its way (past the dispatcher's check, before the commit): pause() did not
		// see it in `active`, so it is stopped here as pause() stops a run going.
		if (this.env.ownerHeld(key)) void this.stop(a.run.runId);
	}

	/**
	 * The computer slept: a run did nothing meanwhile, so its deadline (or, once aborted, its grace) moves on by the sleep, in the RunDoc too,
	 * where the tools and the next start read it. The models are asked again now: the network they answered on may be gone.
	 */
	private woke(now: number, slept: number): void {
		this.env.log(`EVENT woke after ${Math.round(slept / 1000)} s asleep`);
		void this.env.probeNow();
		for (const [key, a] of this.active) {
			if (a.settled) continue;
			const by = Math.min(slept, Math.max(0, now - a.run.started));
			if (a.abortedAt !== undefined) {
				a.abortedAt += by;
				continue;
			}
			a.run = { ...a.run, deadline: a.run.deadline + by, slept: (a.run.slept ?? 0) + by };
			const { runId, deadline, slept: total } = a.run;
			void a.conv
				.commit(async (tx) => {
					const doc = await tx.doc(RunDoc, a.conv.id);
					if (doc.current?.runId === runId && !doc.current.reported) Object.assign(doc.current, { deadline, slept: total });
				}, context)
				.catch((e) => this.env.closing() || this.env.log(`ERROR moving the deadline of ${runId} ${key}: ${(e as Error).message}`));
		}
	}

	/**
	 * Aborts runs past their deadline: marks the RunDoc timedOut first, then aborts without waiting for it. A run still going a grace period
	 * after its abort went out is given up on; one whose abort was never sent is not, since it could still act.
	 */
	tick(): void {
		const now = this.env.now();
		const slept = this.env.sleep.tick(now);
		if (slept) this.woke(now, slept);
		for (const [key, a] of [...this.active]) {
			if (!a.settled && !a.finalizing && !this.env.closing() && a.abortedAt !== undefined && now >= a.abortedAt + (this.env.opts.abortGraceMs ?? ABORT_GRACE_MS)) {
				this.abandon(key, a, a.abortWhy ?? "timedOut");
				continue;
			}
			if (now < a.run.deadline || a.settled || this.aborting.has(key) || this.aborted.has(a.run.runId) || this.env.closing()) continue;
			this.aborting.add(key);
			void this.abortRun(key, a, "timedOut").finally(() => this.aborting.delete(key));
		}
	}

	/** Marks the run, then aborts it; the finalizer turns the mark into status timeout or stopped. "ended": it was already over. */
	private async abortRun(key: string, a: Active, why: "timedOut" | "stopped"): Promise<"aborted" | "ended" | "failed"> {
		if (this.active.get(key) !== a || this.aborted.has(a.run.runId)) return "ended";
		try {
			// A run that already settled is being finalized: an abort now would cut off an upkeep's compaction.
			if (await this.isOver(a)) {
				a.settled = true;
				return "ended";
			}
			await a.conv.commit(async (tx) => {
				const doc = await tx.doc(RunDoc, a.conv.id);
				if (doc.current?.runId !== a.run.runId) return;
				// One mark at a time, the latest attempt's: a Stop whose abort threw must not turn a later timeout into a stop.
				delete doc.current[why === "stopped" ? "timedOut" : "stopped"];
				doc.current[why] = true;
			}, context);
			this.env.log(why === "timedOut" ? `EVENT timeout ${a.run.runId} ${key} after ${Math.round(a.timeoutMs / 1000)}s` : `EVENT stop ${a.run.runId} ${key}`);
			// Test hook: die like kill -9 between Stop's mark and its abort; recovery must finish the stop.
			if (why === "stopped" && process.env.BOTS_TEST_EXIT_AFTER_STOP) process.kill(process.pid, "SIGKILL");
			// The run may have ended while the commit ran; a later run on this conversation must not be aborted.
			if (this.active.get(key) !== a || a.settled) return "ended";
			const doc = await this.env.harness().snapshot(RunDoc, a.conv.id, context);
			if (doc?.current?.runId !== a.run.runId || doc.current.reported) return "ended";
			// From here the grace runs: an abort that never returns (a tool deaf to its signal) is given up on by the watchdog.
			// One that throws takes its mark back, so a second Stop tries the abort again and the watchdog does not give up on
			// a run whose harness was never aborted.
			const was = { at: a.abortedAt, why: a.abortWhy };
			a.abortedAt ??= this.env.now();
			a.abortWhy = why;
			try {
				await a.conv.abort(context);
			} catch (err) {
				a.abortedAt = was.at;
				a.abortWhy = was.why;
				throw err;
			}
			// Only an abort that went through counts; one that threw is tried again on the next tick. A run given up on meanwhile is not kept.
			if (this.active.get(key) === a) this.aborted.add(a.run.runId);
			return "aborted";
		} catch (err) {
			if (!this.env.closing()) this.env.log(`ERROR aborting ${a.run.runId}: ${(err as Error).message}`);
			return "failed";
		}
	}

	/** At a start: a deadline that passed while the runtime was down, or a Stop cut off between its mark and its abort. Aborted before the run can take another turn. */
	async abortOverdue(): Promise<void> {
		for (const [key, a] of this.active) {
			if (a.run.stopped) await this.abortRun(key, a, "stopped");
			else if (a.run.deadline <= this.env.now()) await this.abortRun(key, a, "timedOut");
		}
	}

	/**
	 * Whether the run has ended. The run's submission settling is not enough when the owner steered into it: a steer still
	 * queued at the final answer starts a harness run of its own behind it.
	 */
	private async isOver(a: Active): Promise<boolean> {
		const s = await (await this.env.harness().submission(a.run.submissionId, context))?.status(context);
		if (s?.status !== "done" && s?.status !== "unanswered") return false;
		if (!(await this.env.harness().snapshot(RunDoc, a.conv.id, context))?.current?.steers?.length) return true;
		return (await this.env.harness().snapshot(LiveDoc, a.conv.id, context))?.run === undefined;
	}

	/**
	 * The harness has settled the run's submission; if steers joined it, whatever they started behind it must end too
	 * before this run counts as over, so the deadline and Stop still reach it.
	 */
	private async drainSteers(a: Active): Promise<void> {
		if ((await this.env.harness().snapshot(RunDoc, a.conv.id, context))?.current?.steers?.length) await a.conv.waitForIdle(context);
	}

	/** The owner stops a persona's run or a worker. Builds run outside `active` and cannot be stopped this way. */
	async stop(runId: string): Promise<{ status: number; body: unknown }> {
		const found = [...this.active].find(([, x]) => x.run.runId === runId);
		if (!found || found[1].settled || found[1].finalizing || this.env.closing()) return { status: 409, body: { error: "there is nothing to stop" } };
		const [key, a] = found;
		// Aborted, and still going: a tool in it ignores the abort. A Stop a little later gives up on it, so its slot is free.
		if (a.abortedAt !== undefined) {
			if (this.env.now() - a.abortedAt < STOP_AGAIN_MS) return { status: 409, body: { error: "this run is already being stopped" } };
			this.abandon(key, a, "stopped");
			return { status: 202, body: { ok: true, stopping: false, abandoned: true } };
		}
		if (this.aborting.has(key)) return { status: 409, body: { error: "this run is already being stopped" } };
		this.aborting.add(key);
		const abort = this.abortRun(key, a, "stopped").finally(() => this.aborting.delete(key));
		// The abort returns once the run is idle; a tool slow to answer it must not hold the request open. The mark is down by then.
		let wait: NodeJS.Timeout | undefined;
		const slow = new Promise<"slow">((r) => (wait = setTimeout(() => r("slow"), this.env.opts.stopWaitMs ?? 5000)));
		try {
			const first = await Promise.race([abort, slow]);
			if (first === "slow" && a.abortedAt !== undefined) return { status: 202, body: { ok: true, stopping: true } };
			const out = first === "slow" ? await abort : first;
			if (out === "aborted") return { status: 202, body: { ok: true, stopping: true } };
			return out === "failed" ? { status: 500, body: { error: "the run could not be stopped; try again" } } : { status: 409, body: { error: "there is nothing to stop" } };
		} finally {
			clearTimeout(wait);
		}
	}

	/** Messages a committed run lists are moved to done/, never batched again; but for those that went back for another try. */
	moveHandled(run: RunState): void {
		const ids = new Set(run.messages);
		for (const m of this.env.house.scan(run.key).messages) if (ids.has(m.meta.id) && !this.env.retries.wentBack(run.runId, m.meta.id)) this.env.house.moveToDone(m);
	}

	/** Waits for a run's submission to settle, then finalizes it. */
	async watch(key: string): Promise<void> {
		const a = this.active.get(key);
		if (!a) return;
		let live: { stop(): Promise<unknown> } | undefined;
		try {
			live = await this.watchLive(key, a.conv);
		} catch (err) {
			// Progress lines and live text only; the run goes on without them.
			this.env.log(`WARN no live view of ${a.run.runId} ${key}: ${(err as Error).message}`);
		}
		let sub: SettledSubmissionRecord;
		try {
			const s = await this.env.harness().submission(a.run.submissionId, context);
			if (!s) throw new Error(`submission ${a.run.submissionId} is missing`);
			sub = await s.wait(context);
			await this.drainSteers(a);
			a.settled = true;
		} catch (err) {
			await live?.stop().catch(() => {});
			return this.watchFailed(key, a, err);
		}
		await live?.stop().catch(() => {});
		await this.finalizeOnce(key, a, sub);
	}

	/**
	 * Watching failed before the run was known to have settled. It is never given up: the run keeps its slot and its
	 * deadline, and the tick watches it again, backing off to 30 s.
	 */
	private watchFailed(key: string, a: Active, err: unknown): void {
		if (this.env.closing() || this.active.get(key) !== a) return;
		a.watchFails = (a.watchFails ?? 0) + 1;
		this.env.log(`ERROR watching ${a.run.runId} ${key} (${a.watchFails}): ${(err as Error).message ?? err}; watching again`);
		a.retryAt = this.env.now() + Math.min(30_000, (this.env.opts.finalizeBackoffMs ?? 2000) * 2 ** Math.min(a.watchFails - 1, 10));
	}

	/** One finalizer attempt on a settled submission; a failure is retried from the tick. */
	private async finalizeOnce(key: string, a: Active, sub: SettledSubmissionRecord): Promise<void> {
		if (this.active.get(key) !== a || a.finalizing) return;
		a.finalizing = true;
		try {
			this.env.opts.faults?.finalize?.(key);
			await this.env.finalize(key, a, sub);
		} catch (err) {
			a.finalizing = false;
			return this.finalizeFailed(key, a, err, sub);
		}
		a.finalizing = false;
	}

	/** Counts a failed finalizer attempt (the run has settled): retried with backoff, given up after the last try. */
	private finalizeFailed(key: string, a: Active, err: unknown, sub: SettledSubmissionRecord): void {
		if (this.env.closing() || this.active.get(key) !== a) return;
		a.tries = (a.tries ?? 0) + 1;
		this.env.log(`ERROR finalizing ${a.run.runId} ${key} (try ${a.tries}): ${(err as Error).message ?? err}`);
		if (a.tries >= (this.env.opts.finalizeTries ?? 5)) {
			void this.giveUp(key, a, err, sub);
			return;
		}
		a.retryAt = this.env.now() + (this.env.opts.finalizeBackoffMs ?? 2000) * 2 ** (a.tries - 1);
	}

	/** Finalizes or watches again the runs whose retry time came. */
	async retryFinalizers(): Promise<void> {
		for (const [key, a] of [...this.active]) {
			if (a.retryAt === undefined || this.env.now() < a.retryAt) continue;
			a.retryAt = undefined;
			let rec;
			let over = false;
			try {
				const s = await this.env.harness().submission(a.run.submissionId, context);
				if (!s) throw new Error(`submission ${a.run.submissionId} is missing`);
				rec = await s.status(context);
				over = await this.isOver(a);
			} catch (err) {
				this.watchFailed(key, a, err);
				continue;
			}
			if (over) {
				a.settled = true;
				await this.finalizeOnce(key, a, rec as SettledSubmissionRecord);
			}
			// Not over, or a steer's run still going behind it: the tick must not wait on that, so a watch does.
			else void this.watch(key);
		}
	}

	/**
	 * An aborted run that did not end: a tool in it ignores its AbortSignal, so the submission never settles. It is given up on
	 * like a run giveUp ends (a failed record with outcome faulted, so recovery does not adopt it; a worker's report, the goal's
	 * round, the board, one notice, `reported`), and its slot is freed so the house goes on. Its conversation stays busy until
	 * the tool returns or bots restarts; whatever the run does after this is not finalized.
	 */
	private abandon(key: string, a: Active, why: "timedOut" | "stopped"): void {
		if (this.active.get(key) !== a || a.settled || a.finalizing) return;
		// Out of the table at once, before the steps below: nothing may finalize it from here. The slot itself goes back at the end.
		this.active.delete(key);
		this.gaveUp.add(a.run.runId);
		this.endTools(a.run.runId);
		const now = this.env.now();
		const after = Math.round((now - (a.abortedAt ?? now)) / 1000);
		const was = why === "stopped" ? "it was stopped" : `it timed out after ${Math.round(a.timeoutMs / 1000)} s`;
		const error = `${was} and did not end ${after} s after that (a tool in it does not answer its abort); bots gave up on it`;
		const rec = runningRecord(a.run, this.env.house.root, a.conv.id);
		Object.assign(rec, { status: "failed", error, outcome: "faulted", given_up: true, ended: localIso(now), duration_ms: now - a.run.started });
		this.failedEnd(rec, a.run, a.conv.id, why === "stopped");
		this.step(rec.id, "telling the owner", () => {
			const who = rec.worker ? `${rec.worker.parent}'s worker ${rec.id}` : `${key}'s run`;
			this.env.notice(
				`${who} did not end after ${why === "stopped" ? "it was stopped" : "it timed out"}: a tool in it does not answer. bots gave up on it so other runs can start; ${rec.worker ? "the worker" : key} runs again once that tool returns or bots restarts. (run ${rec.id})`,
				`run-failed-${rec.id}`,
				rec.worker?.parent ?? key,
			);
		});
		this.env.log(`EVENT run-end ${a.run.runId} ${key} failed ${error}`);
		this.env.bus.emitBots("run.finished", key, rec.id, { status: rec.status, error: rec.error, session_id: null, summary: null });
		this.release(key, a);
		void this.markReported(a.conv, a.run.runId);
	}

	/**
	 * A settled run the finalizer cannot finish: a failed record (unless one already ended it on disk), a worker's report,
	 * one notice, `reported`, the run.finished event, and the slot back, each as far as it goes.
	 */
	private async giveUp(key: string, a: Active, err: unknown, sub: SettledSubmissionRecord): Promise<void> {
		// A run that cannot be finalized must not keep its browser or its place among the house's two.
		this.endTools(a.run.runId);
		const msg = (err as Error).message ?? String(err);
		const why = `bots could not finish this run: ${msg}`;
		const now = this.env.now();
		let run = a.run;
		// Its steers are decided as far as that still works; what cannot be, the next start1 decides before it batches.
		try {
			await this.foldSteers(a.conv, a.run.runId, sub);
			run = (await this.env.harness().snapshot(RunDoc, a.conv.id, context))?.current ?? a.run;
		} catch (e) {
			this.env.log(`ERROR folding the steers of ${a.run.runId}: ${(e as Error).message}`);
		}
		const rec = runningRecord(run, this.env.house.root, a.conv.id);
		Object.assign(rec, { status: "failed", error: why, outcome: "faulted", given_up: true, ended: localIso(now), duration_ms: now - a.run.started });
		this.failedEnd(rec, run, a.conv.id, run.stopped === true);
		this.step(rec.id, "telling the owner", () => {
			const who = rec.worker ? `${rec.worker.parent}'s worker ${rec.id}` : `${key}'s run`;
			const senders = rec.worker || !rec.consumed.length ? [] : a.run.senders;
			this.env.notice(`${who} could not be finished: ${escapeControls(msg)}.${senderTail(senders, this.env.answeredTitle(key, a.run))} (run ${rec.id})`, `run-failed-${rec.id}`, rec.worker?.parent ?? key);
		});
		await this.markReported(a.conv, a.run.runId);
		this.env.log(`EVENT run-end ${a.run.runId} ${key} failed ${why}`);
		this.env.bus.emitBots("run.finished", key, rec.id, { status: rec.status, error: rec.error, session_id: null, summary: null });
		this.release(key, a);
	}

	/** Progress lines from the run's LiveDoc: generation attempts, tool calls, a failure. The crash tests wait on them. */
	private async watchLive(key: string, conv: Conversation): Promise<{ stop(): Promise<unknown> }> {
		const live = await this.env.harness().watchDoc(LiveDoc, conv.id, context);
		if (!live) return { stop: async () => {} };
		let lastGen = "";
		const tools = new Map<string, string>();
		let liveTimer: NodeJS.Timeout | undefined;
		let pendingLive: { text: string; tools: { name: string; status: string }[] } = { text: "", tools: [] };
		live.start(async (call) => {
			if (call.kind !== "value") return;
			const v = call.value;
			const g = v?.generation;
			const gen = g ? `attempt=${g.attempt}${g.retry ? ` retry-at=${new Date(g.retry.at).toISOString()} error=${g.retry.error}` : ""}` : "";
			if (gen && gen !== lastGen) this.env.log(`EVENT generation ${key} ${gen}`);
			lastGen = gen;
			let step = false;
			for (const t of v?.tools ?? []) {
				if (tools.get(t.callId) !== t.status) {
					this.env.log(`EVENT tool ${key} ${t.name} ${t.status} call=${t.callId}`);
					if (t.status === "done") step = true;
				}
				tools.set(t.callId, t.status);
			}
			const run = this.active.get(key)?.run.runId ?? null;
			if (step) this.env.bus.emitBots("run.step", key, run, {});
			// The answer being written and the round's tools, at most every 250 ms, for the web UI.
			const msg = g?.message as { content?: { type: string; text?: string }[] } | undefined;
			const textNow = (msg?.content ?? [])
				.filter((c) => c.type === "text")
				.map((c) => c.text ?? "")
				.join("");
			pendingLive = { text: textNow, tools: (v?.tools ?? []).map((t) => ({ name: t.name, status: t.status })) };
			if (!liveTimer)
				liveTimer = setTimeout(() => {
					liveTimer = undefined;
					this.env.bus.emitBots("run.live", key, run, pendingLive);
				}, 250);
		});
		return {
			stop: async () => {
				clearTimeout(liveTimer);
				await live.stop();
			},
		};
	}

	/**
	 * The run is over: its steers are settled. One the model saw joins the run's messages and moves to done/ with them; one
	 * it never saw (a queued steer the run ended without placing, or an abort withdrew) leaves the ledger and its message
	 * stays in the inbox for the next batch. Returns the submission that ended the run, the last that placed a steer.
	 */
	async foldSteers<T extends SettledSubmissionRecord | undefined>(conv: Conversation, runId: string, first: T): Promise<SettledSubmissionRecord | T> {
		const settled = async (id: SubmissionId) => {
			const rec = await (await this.env.harness().submission(id, context))?.status(context);
			return rec?.status === "done" || rec?.status === "unanswered" ? (rec as SettledSubmissionRecord) : undefined;
		};
		const cur = (await this.env.harness().snapshot(RunDoc, conv.id, context))?.current;
		if (cur?.runId !== runId) return first;
		// Folded by an earlier attempt, which may have crashed or failed after it: the ledger is gone, the end is not.
		if (!cur.steers?.length) return (cur.endedBy !== undefined ? await settled(cur.endedBy) : undefined) ?? first;
		let last: SettledSubmissionRecord | T = first;
		let endedBy: SubmissionId | undefined;
		const seen: string[] = [];
		for (const s of cur.steers) {
			let rec = await (await this.env.harness().submission(s.submission, context))?.status(context);
			// The run ended before a boundary placed it (afterFailedRun keeps it queued): take it back, or the next run would place it too.
			if (rec?.status === "queued" && (await this.env.harness().abortSubmission(s.submission, context, conv.id)) === "aborted") rec = await (await this.env.harness().submission(s.submission, context))?.status(context);
			if (!rec || rec.entry === undefined) continue;
			seen.push(s.message);
			if (rec.status === "done" || rec.status === "unanswered") {
				last = rec as SettledSubmissionRecord;
				endedBy = s.submission;
			}
		}
		await conv.commit(async (tx) => {
			const doc = await tx.doc(RunDoc, conv.id);
			if (doc.current?.runId !== runId) return;
			if (seen.length) {
				doc.current.messages = [...doc.current.messages, ...seen];
				doc.current.senders = [...new Set([...doc.current.senders, this.env.house.owner.id])];
			}
			if (endedBy !== undefined) doc.current.endedBy = endedBy;
			delete doc.current.steers;
		}, context);
		return last;
	}

	/** One step of a run's wind-down: a failure is logged against the run, and the steps after it still go. */
	private step(runId: string, what: string, fn: () => void): void {
		try {
			fn();
		} catch (e) {
			this.env.log(`ERROR ${what} for ${runId}: ${(e as Error).message}`);
		}
	}

	/** What a run holds outside its conversation goes with it: its browser (not awaited: the close is bounded but slow, and this holds the persona's slot), its containers' shells, its tools' state. */
	endTools(runId: string): void {
		void this.env.browsers.close(runId);
		this.env.boxes.endRun(runId);
		this.env.tools().endRun(runId);
	}

	/** The slot back, once the run's end is written: the last step of every way a run ends. */
	release(key: string, a: Active): void {
		if (this.active.get(key) === a) this.active.delete(key);
		this.aborted.delete(a.run.runId);
		this.env.queue.finish(key);
		this.env.kick();
	}

	/**
	 * What a failed end that is not the finalizer's owes, each step safe to repeat and one's failure no other's: the record (unless one already
	 * ended the run on disk), the messages, a worker's report, the goal's round, the plugins. A run given up on (abandon, giveUp) goes through it,
	 * and the next start does it again for one whose `reported` did not land.
	 */
	failedEnd(rec: RunRecord, run: RunState, conv: ConversationId, stopped: boolean): void {
		const step = (what: string, fn: () => void) => this.step(run.runId, what, fn);
		step("writing the record", () => {
			let onDisk: RunRecord | undefined;
			try {
				onDisk = JSON.parse(fs.readFileSync(recordPath(this.env.house.runsDir(), rec), "utf8"));
			} catch {}
			if (!onDisk || onDisk.status === "running") writeRecord(this.env.house.runsDir(), rec);
		});
		step("moving the handled messages", () => this.moveHandled(run));
		if (rec.worker) step("delivering the report", () => this.env.deliverReport(rec, undefined));
		if (run.goal) step("ending the goal's round", () => this.env.goals.runOver(run, "failed", "", conv));
		step("the plugins", () => this.env.houses().runEnded(run.key, run.messages, stopped ? "stopped" : "failed"));
	}

	/** The run is over for good: no start adopts it again. False when the commit failed (logged). */
	async markReported(conv: Conversation, runId: string): Promise<boolean> {
		try {
			await conv.commit(async (tx) => {
				const doc = await tx.doc(RunDoc, conv.id);
				if (doc.current?.runId === runId) doc.current.reported = true;
			}, context);
			return true;
		} catch (e) {
			this.env.log(`ERROR marking ${runId} reported: ${(e as Error).message}`);
			return false;
		}
	}
}
