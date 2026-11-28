// The task board: runs/tasks/<id>.json, written atomically, the truth about each task. Every transition is one
// synchronous read-modify-write, so the one process serializes them, and whatever a transition must tell someone goes
// into the task's `outbox` in the same write as the new state. The sweep flushes outboxes by message id, so a kill at
// any point leaves the task in one state and each message written once. A task's run is an ordinary message of kind
// `task` from bots, through the inbox and the queue: there is no second way to run anything.
import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.ts";
import { PERSONA, TOKEN, ulid, writeAtomic, type House, type Message, type Meta } from "./house.ts";
import { ADMIN, type Loaded } from "./persona.ts";
import { localDate } from "./records.ts";
import { chars, escapeControls, hasHidden, quote, truncateBytes } from "./text.ts";
import { MAX_TEXT } from "./tools/common.ts";

export const TASK_STATES = ["todo", "ready", "running", "blocked", "review", "done", "cancelled"] as const;
export type TaskState = (typeof TASK_STATES)[number];
/** Runs that may end without completing before the task blocks and the owner is told. */
export const MAX_ATTEMPTS = 3;
/** Rounds of `changes` before a task blocks: two personas could otherwise bounce it for as long as the rate allows. */
export const MAX_REVIEWS = 5;
export const MAX_TITLE = 120;
const MAX_DEPS = 20;
const MAX_COMMENTS = 100;
/** How many operations a task remembers, for a rerun after a crash: far more than can be in flight at once. */
const MAX_OPS = 64;
/** The most of a task's comments a dispatch message repeats. */
const COMMENTS_QUOTED = 16 * 1024;

export type Comment = { id: string; at: string; by: string; text: string };
/** Why a task is blocked: a question for the owner, attempts or review rounds used up, a lost dependency or assignee, or the owner's Stop. */
export type BlockReason = "question" | "attempts" | "reviews" | "dependency" | "assignee" | "stopped";
export type Task = {
	id: string;
	title: string;
	body: string;
	/** A persona id, or alex. */
	creator: string;
	assignee: string;
	/** A persona id or alex; absent when the task needs no review. */
	reviewer?: string;
	depends_on: string[];
	state: TaskState;
	/** Dispatches so far: the number in `task-<id>-<attempts>`, never reset, so that id is always new. */
	attempts: number;
	/** Runs since the last fresh chance (a dispatch, reset by the owner's answer or a round of `changes`): capped at MAX_ATTEMPTS. */
	tries: number;
	comments: Comment[];
	result: string | null;
	created: string;
	updated: string;
	finished?: string;
	/** The chain of tasks and messages that led here: the same counter as message hops, capped by hop_limit. */
	depth: number;
	/** Rounds of `changes` so far; only the owner's answer or a reassign resets it. */
	reviews: number;
	/** Review requests sent so far: the number in `task-<id>-r<n>`, never reset. */
	review_sends: number;
	block?: BlockReason;
	question?: string;
	/** The id of the current dispatch message. */
	message?: string;
	/** Set when the sweep dropped a review request because the reviewer could not take tasks; the request goes out again if it can later. Old code ignores it. */
	review_lost?: true;
	/** Messages this state must still send, written with the state itself. */
	outbox: { meta: Meta; body: string }[];
	/** Tool calls already applied, memoized by each call before its write: what makes a rerun a no-op. */
	ops: string[];
};

export type Refusal = { ok: false; status: 400 | 403 | 404 | 409; error: string };
export type Outcome = { ok: true; task: Task; again?: boolean } | Refusal;
const no = (status: Refusal["status"], error: string): Refusal => ({ ok: false, status, error });

const TERMINAL: readonly TaskState[] = ["done", "cancelled"];
/** The message that starts a run for a task, its assignee's (`task-<id>-<n>`) or its reviewer's (`task-<id>-r<n>`). Notices have ulid ids and never match. */
const DISPATCH = /^task-([A-Za-z0-9]+)-r?\d+$/;
export const dispatchId = (id: string, attempt: number) => `task-${id}-${attempt}`;
/** Whether a run's messages hold a task's dispatch: such a run's retry is the task's own, never a continue card. */
export const holdsTask = (messages: readonly string[]): boolean => messages.some((m) => DISPATCH.test(m));
export const taskThread = (id: string) => `task-${id}`;
/** Whose tasks a persona sees. */
export const related = (t: Task, who: string): boolean => t.creator === who || t.assignee === who || t.reviewer === who;

/** Same limits and refusals as a message's text. */
function badText(what: string, v: unknown, max = MAX_TEXT): string | undefined {
	const s = typeof v === "string" ? v : "";
	if (!s.trim()) return `the ${what} is empty`;
	if (Buffer.byteLength(s) > max) return `the ${what} is over ${max} bytes`;
	if (hasHidden(s)) return `the ${what} has control or bidi characters`;
	return undefined;
}

/** The newest comments that fit, oldest first. */
function recentComments(t: Task): string[] {
	const out: string[] = [];
	let n = 0;
	for (const c of [...t.comments].reverse()) {
		// Continuation lines indented: a comment's text cannot start a line that looks like another comment, the owner's included.
		const line = `- ${c.by}, ${c.at}: ${c.text.replace(/\n/g, "\n  ")}`;
		n += Buffer.byteLength(line);
		if (n > COMMENTS_QUOTED) break;
		out.unshift(line);
	}
	return out;
}

/**
 * The title, the body indented two spaces, then the comments at the margin: no line the creator wrote can start at the
 * margin, so none passes for the comments heading or for a comment, the owner's included.
 */
function dispatchBody(t: Task): string {
	const lines = [t.title, "", ...t.body.trimEnd().split("\n").map((l) => (l ? `  ${l}` : l))];
	const comments = recentComments(t);
	if (comments.length) lines.push("", "Comments on this task:", ...comments);
	return `${lines.join("\n")}\n`;
}

/** Who else wrote words a dispatch carries: a card names them beside the creator. */
function commenters(t: Task): string[] | undefined {
	const by = [...new Set(t.comments.map((c) => c.by).filter((b) => b !== t.creator))];
	return by.length ? by : undefined;
}

/** What a reviewer gets: the task as asked, then the result to judge against it. */
function reviewBody(t: Task): string {
	return `${t.title}\n\nThe task:\n\n${truncateBytes(t.body.trimEnd(), 16 * 1024)}\n\nThe result:\n\n${(t.result ?? "").trimEnd()}\n`;
}

export class TaskBoard {
	private readonly house: House;
	private readonly config: Pick<Config, "hopLimit" | "tasksDaily">;
	private readonly now: () => number;
	private readonly log: (line: string) => void;
	private readonly loaded: () => Loaded;
	private readonly changed: (id: string) => void;
	/** Files of tasks in a terminal state: they never change again, so a sweep need not read them. */
	private closed = new Set<string>();
	private warned = new Set<string>();

	constructor(house: House, config: Pick<Config, "hopLimit" | "tasksDaily">, now: () => number, log: (line: string) => void, loaded: () => Loaded, changed: (id: string) => void = () => {}) {
		this.house = house;
		this.config = config;
		this.now = now;
		this.log = log;
		this.loaded = loaded;
		this.changed = changed;
	}

	private dir(): string {
		return path.join(this.house.runsDir(), "tasks");
	}

	read(id: string): Task | undefined {
		if (!TOKEN.test(id)) return undefined;
		return this.parseFile(`${id}.json`);
	}

	/** A task from its file; an unreadable one is logged once and skipped. */
	private parseFile(name: string): Task | undefined {
		try {
			const t = JSON.parse(fs.readFileSync(path.join(this.dir(), name), "utf8")) as Task;
			if (t && typeof t.id === "string" && `${t.id}.json` === name && TASK_STATES.includes(t.state)) return t;
			throw new Error("not a task file");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			if (!this.warned.has(name)) {
				this.warned.add(name);
				this.log(`WARN task file ${name}: ${(err as Error).message}`);
			}
			return undefined;
		}
	}

	private names(): string[] {
		try {
			return fs.readdirSync(this.dir()).filter((n) => !n.startsWith(".") && n.endsWith(".json")).sort();
		} catch {
			return [];
		}
	}

	/** Every task, oldest first. */
	readAll(): Task[] {
		return this.names().flatMap((n) => this.parseFile(n) ?? []);
	}

	/** The tasks not done or cancelled, oldest first; what a sweep looks at. */
	private readOpen(): Task[] {
		const out: Task[] = [];
		for (const n of this.names()) {
			if (this.closed.has(n)) continue;
			const t = this.parseFile(n);
			if (!t) continue;
			// Terminal with an outbox left by a crash: one more pass flushes it.
			if (TERMINAL.includes(t.state) && !t.outbox.length) this.closed.add(n);
			else out.push(t);
		}
		return out;
	}

	private iso(): string {
		return new Date(this.now()).toISOString();
	}

	private save(t: Task): void {
		t.updated = this.iso();
		writeAtomic(path.join(this.dir(), `${t.id}.json`), `${JSON.stringify(t, null, 2)}\n`);
		this.changed(t.id);
	}

	/** Writes what the outbox holds, each once by its id. The task is rewritten only after, so a kill between sends nothing twice. */
	private flush(t: Task): void {
		if (!t.outbox.length) return;
		for (const m of t.outbox) {
			const to = m.meta.to;
			if (to !== this.house.owner.id && !this.house.isPersona(to)) {
				this.log(`WARN task ${t.id}: ${to} is gone, ${m.meta.kind} message dropped`);
				continue;
			}
			if (!this.house.exists(to, m.meta.id)) this.house.write(m.meta, m.body);
		}
		t.outbox = [];
		writeAtomic(path.join(this.dir(), `${t.id}.json`), `${JSON.stringify(t, null, 2)}\n`);
	}

	private commit(t: Task): void {
		this.save(t);
		this.flush(t);
	}

	private enqueue(t: Task, to: string, id: string, kind: string, body: string, task?: Meta["task"]): void {
		const meta: Meta = { id, from: "bots", to, thread: taskThread(t.id), hop: Math.min(t.depth, this.config.hopLimit), created: this.iso(), kind };
		if (task) meta.task = task;
		t.outbox.push({ meta, body });
	}

	private notify(t: Task, text: string): void {
		const id = `tasknote-${ulid(this.now())}`;
		this.enqueue(t, this.house.owner.id, id, "notice", text);
	}

	private setBlocked(t: Task, why: BlockReason, question: string | undefined, notice: string | undefined): void {
		t.state = "blocked";
		t.block = why;
		if (question !== undefined) t.question = question;
		else delete t.question;
		if (notice) this.notify(t, notice);
	}

	/**
	 * Back to ready with a fresh set of attempts. Round counts: `tries` resets on every return (a new round of changes
	 * gets its 3 runs); `reviews` resets only for the owner, so no persona call can reset the cap on rounds. Worst case for one
	 * task between two of the owner's actions: MAX_REVIEWS rounds of 3 assignee runs and 3 review runs, 30 runs.
	 */
	private reopen(t: Task, byAlex: boolean): void {
		// Blocked on a lost dependency: going on drops it, and the rest still have to finish first.
		const lostDep = t.state === "blocked" && t.block === "dependency";
		if (lostDep) t.depends_on = t.depends_on.filter((d) => { const dep = this.read(d); return !!dep && dep.state !== "cancelled"; });
		t.state = lostDep && !t.depends_on.every((d) => this.read(d)?.state === "done") ? "todo" : "ready";
		t.tries = 0;
		if (byAlex) t.reviews = 0;
		delete t.block;
		delete t.question;
		delete t.message;
	}

	/** The review request: one more send of the same task, while the reviewer has tries left. */
	private sendReview(t: Task): void {
		t.tries += 1;
		t.review_sends += 1;
		delete t.review_lost;
		t.message = `task-${t.id}-r${t.review_sends}`;
		this.enqueue(t, t.reviewer!, t.message, "task-review", reviewBody(t), { id: t.id, attempt: t.review_sends, creator: t.creator, assignee: t.assignee });
	}

	/** Validates and writes a new task. `id` is memoized by the caller, so a rerun finds its own file and never reaches this. */
	create(input: { id: string; creator: string; depth: number; title: unknown; body: unknown; assignee: unknown; reviewer?: unknown; depends_on?: unknown }): Outcome {
		const { personas } = this.loaded();
		const title = typeof input.title === "string" ? input.title.trim() : "";
		if (!title) return no(400, "the title is empty");
		if (chars(title) > MAX_TITLE) return no(400, `the title is over ${MAX_TITLE} characters`);
		if (/[\r\n\t]/.test(title) || hasHidden(title)) return no(400, "the title must be one line without control or bidi characters");
		const bad = badText("body", input.body);
		if (bad) return no(400, bad);
		const assignee = String(input.assignee ?? "");
		const refuseAssignee = this.cannotTakeTasks(assignee, personas);
		if (refuseAssignee) return no(400, `the assignee ${refuseAssignee}`);
		const reviewer = input.reviewer === undefined || input.reviewer === null || input.reviewer === "" ? undefined : String(input.reviewer);
		if (reviewer !== undefined) {
			if (reviewer !== this.house.owner.id) {
				const refuseReviewer = this.cannotTakeTasks(reviewer, personas);
				if (refuseReviewer) return no(400, `the reviewer ${refuseReviewer}`);
			}
			if (reviewer === assignee) return no(400, "the reviewer cannot be the assignee");
		}
		if (input.depth > this.config.hopLimit) return no(409, `depth ${input.depth} is over the hop limit of ${this.config.hopLimit}; finish this yourself or tell ${this.house.owner.id}`);
		const given = input.depends_on === undefined || input.depends_on === null ? [] : input.depends_on;
		if (!Array.isArray(given) || given.some((d) => typeof d !== "string")) return no(400, "depends_on must be a list of task ids");
		const depends_on = [...new Set(given as string[])];
		if (depends_on.length > MAX_DEPS) return no(400, `a task may depend on at most ${MAX_DEPS} others`);
		const all = new Map(this.readAll().map((t) => [t.id, t]));
		for (const d of depends_on) {
			const dep = all.get(d);
			// The owner sees every task; a persona only its own, and a dependency on a stranger's task reads as one that does not exist.
			if (!dep || (input.creator !== this.house.owner.id && !related(dep, input.creator))) return no(404, `no task ${escapeControls(d.slice(0, 64))} of yours`);
		}
		if (this.reachesCycle(input.id, depends_on, all)) return no(409, "this would make a dependency cycle");
		if (input.creator !== this.house.owner.id) {
			const today = localDate(this.now());
			const made = [...all.values()].filter((t) => t.creator === input.creator && localDate(Date.parse(t.created)) === today).length;
			if (made >= this.config.tasksDaily) return no(409, `you have made all ${this.config.tasksDaily} of today's tasks`);
		}
		const at = this.iso();
		const task: Task = {
			id: input.id,
			title,
			body: String(input.body),
			creator: input.creator,
			assignee,
			...(reviewer === undefined ? {} : { reviewer }),
			depends_on,
			state: depends_on.every((d) => all.get(d)?.state === "done") ? "ready" : "todo",
			attempts: 0,
			tries: 0,
			comments: [],
			result: null,
			created: at,
			updated: at,
			depth: input.depth,
			reviews: 0,
			review_sends: 0,
			outbox: [],
			ops: [],
		};
		this.commit(task);
		this.log(`EVENT task ${task.id} ${task.state} for ${assignee} by ${input.creator}`);
		return { ok: true, task };
	}

	/** Whether the graph from `deps` loops back to `id` or holds a cycle already: a task in one could never start. */
	private reachesCycle(id: string, deps: readonly string[], all: ReadonlyMap<string, Task>): boolean {
		const path = new Set<string>();
		const seen = new Set<string>();
		const walk = (d: string): boolean => {
			if (d === id || path.has(d)) return true;
			if (seen.has(d)) return false;
			seen.add(d);
			path.add(d);
			const hit = (all.get(d)?.depends_on ?? []).some(walk);
			path.delete(d);
			return hit;
		};
		return deps.some(walk);
	}

	/** Why this persona cannot be given a task: not there, the admin, or without the opt-in. */
	private cannotTakeTasks(id: string, personas: Loaded["personas"]): string | undefined {
		if (!PERSONA.test(id)) return `${JSON.stringify(id)} is not a persona id`;
		if (id === ADMIN) return "must not be the admin";
		const p = personas.get(id);
		if (!p) return `${id} is not a persona`;
		if (!p.tools.includes("tasks")) return `${id} does not have the tasks tool`;
		return undefined;
	}

	/** One transition: read, check, apply, write state and outbox as one, flush. `op` makes a rerun find its own write. */
	private act(id: string, op: string | undefined, allowed: (t: Task) => boolean, apply: (t: Task, at: string) => Refusal | void): Outcome {
		const t = typeof id === "string" ? this.read(id) : undefined;
		// A rerun first: its write happened, even if the task changed hands since. Op ids are memoized ulids; this leaks nothing.
		if (t && op && (t.ops.includes(op) || t.comments.some((c) => c.id === op))) return { ok: true, task: t, again: true };
		if (!t || !allowed(t)) return no(404, `no task ${escapeControls(String(id).slice(0, 64))} of yours`);
		const refused = apply(t, this.iso());
		if (refused) return refused;
		if (op) t.ops = [...t.ops, op].slice(-MAX_OPS);
		this.commit(t);
		return { ok: true, task: t };
	}

	private comment(t: Task, by: string, text: string, at: string, id: string = ulid(this.now())): void {
		t.comments.push({ id, at, by, text });
	}

	/**
	 * `runMessages` are the messages of the calling run: only the run holding the task's current message may close it,
	 * so an unrelated run, or text injected into one, cannot.
	 */
	complete(id: string, by: string, result: unknown, op: string, runMessages: readonly string[]): Outcome {
		return this.act(id, op, (t) => t.assignee === by, (t, at) => {
			if (t.state !== "running") return no(409, `task ${t.id} is ${t.state}, not running`);
			if (!t.message || !runMessages.includes(t.message)) return no(409, `this run is not working on task ${t.id}`);
			const bad = badText("result", result);
			if (bad) return no(400, bad);
			t.result = String(result);
			delete t.message;
			t.tries = 0;
			if (t.reviewer) {
				t.state = "review";
				if (t.reviewer !== this.house.owner.id) this.sendReview(t);
			} else {
				t.state = "done";
				t.finished = at;
			}
		});
	}

	block(id: string, by: string, question: unknown, op: string, runMessages: readonly string[]): Outcome {
		return this.act(id, op, (t) => t.assignee === by, (t, at) => {
			if (t.state !== "running") return no(409, `task ${t.id} is ${t.state}, not running`);
			if (!t.message || !runMessages.includes(t.message)) return no(409, `this run is not working on task ${t.id}`);
			const bad = badText("question", question);
			if (bad) return no(400, bad);
			const q = String(question);
			this.comment(t, by, q, at, op);
			delete t.message;
			this.setBlocked(t, "question", q, `${by} is blocked on task ${t.id} ${JSON.stringify(t.title)} and asks:\n\n${quote(q)}\n\nAnswer it on the Board.`);
		});
	}

	addComment(id: string, by: string, text: unknown, op: string): Outcome {
		return this.act(id, op, (t) => related(t, by), (t, at) => {
			const bad = badText("comment", text);
			if (bad) return no(400, bad);
			if (t.comments.length >= MAX_COMMENTS) return no(409, `task ${t.id} has ${MAX_COMMENTS} comments`);
			this.comment(t, by, String(text), at, op);
		});
	}

	review(id: string, by: string, verdict: unknown, note: unknown, op?: string, runMessages?: readonly string[]): Outcome {
		const allowed = by === this.house.owner.id ? () => true : (t: Task) => t.reviewer === by;
		return this.act(id, op, allowed, (t, at) => {
			// Out of review rounds, the task is blocked and the owner decides on the result himself.
			const alexDecides = by === this.house.owner.id && t.state === "blocked" && t.block === "reviews";
			if (t.state !== "review" && !alexDecides) return no(409, `task ${t.id} is ${t.state}, not waiting for review`);
			if (by !== this.house.owner.id && (!t.message || !runMessages?.includes(t.message))) return no(409, `this run is not reviewing task ${t.id}`);
			if (verdict !== "approve" && verdict !== "changes") return no(400, "the verdict must be approve or changes");
			const given = typeof note === "string" ? note.trim() : "";
			if (verdict === "changes" || given) {
				const bad = badText("note", note);
				if (bad) return no(400, bad);
				this.comment(t, by, String(note), at, op ?? ulid(this.now()));
			}
			if (verdict === "approve") {
				t.state = "done";
				t.finished = at;
				delete t.message;
				delete t.block;
				delete t.question;
				return;
			}
			t.reviews += 1;
			delete t.message;
			if (t.reviews >= MAX_REVIEWS && !alexDecides) {
				this.setBlocked(t, "reviews", undefined, `Task ${t.id} ${JSON.stringify(t.title)} has had ${t.reviews} rounds of changes from ${by} and is blocked. Decide on the Board.`);
				return;
			}
			this.reopen(t, by === this.house.owner.id);
		});
	}

	/** The owner's answer to a blocked task: it goes back to ready, with his answer as a comment for the next run. Only a question needs words. */
	answer(id: string, text: unknown): Outcome {
		return this.act(id, undefined, () => true, (t, at) => {
			if (t.state !== "blocked") return no(409, `task ${t.id} is ${t.state}, not blocked`);
			const given = typeof text === "string" && text.trim() !== "";
			if (given || t.block === "question") {
				const bad = badText("answer", text);
				if (bad) return no(400, bad);
				this.comment(t, this.house.owner.id, String(text), at);
			}
			this.reopen(t, true);
		});
	}

	/** The owner gives the task to someone else; a blocked one gets a fresh chance with its new assignee. A run under way must end first. */
	assign(id: string, assignee: unknown): Outcome {
		return this.act(id, undefined, () => true, (t) => {
			if (t.state !== "todo" && t.state !== "ready" && t.state !== "blocked") return no(409, `task ${t.id} is ${t.state}; only todo, ready and blocked tasks can be reassigned`);
			const to = String(assignee ?? "");
			const refused = this.cannotTakeTasks(to, this.loaded().personas);
			if (refused) return no(400, `the assignee ${refused}`);
			if (to === t.reviewer) return no(400, "the reviewer cannot be the assignee");
			t.assignee = to;
			if (t.state === "blocked") this.reopen(t, true);
		});
	}

	/**
	 * A task's message that is no longer the task's current one: cancelled, reassigned, answered or moved on since it
	 * was written. start1 drops it before a run takes it; the board is the truth and the inbox copy only follows it.
	 */
	stale(m: Message): boolean {
		if (m.meta.from !== "bots" || !m.meta.task || (m.meta.kind !== "task" && m.meta.kind !== "task-review")) return false;
		const t = this.read(m.meta.task.id);
		// An unreadable file is not a moved-on task: leave the message until it reads again.
		if (!t) return !TOKEN.test(m.meta.task.id) || !fs.existsSync(path.join(this.dir(), `${m.meta.task.id}.json`));
		return t.message !== m.meta.id;
	}

	cancel(id: string): Outcome {
		return this.act(id, undefined, () => true, (t, at) => {
			if (TERMINAL.includes(t.state)) return no(409, `task ${t.id} is already ${t.state}`);
			t.state = "cancelled";
			t.finished = at;
			delete t.block;
			delete t.question;
			// With no current message, a dispatch or review request still in an inbox is stale and never starts a run.
			delete t.message;
			t.outbox = t.outbox.filter((m) => m.meta.kind !== "task" && m.meta.kind !== "task-review");
		});
	}

	/**
	 * A run ended holding the task's current message and the task did not move on: the assignee neither completed nor
	 * blocked it, or the reviewer gave no verdict. Called before the run's `reported` commit, so a finalizer that runs
	 * again finds the state already moved (the message is no longer current). Stop is the owner's: nothing retries past it.
	 */
	runEnded(messages: readonly string[], status: string): void {
		for (const m of messages) {
			const hit = DISPATCH.exec(m);
			if (!hit) continue;
			const t = this.read(hit[1]);
			if (!t || t.message !== m) continue;
			if (t.state === "running") {
				delete t.message;
				if (status === "stopped") this.setBlocked(t, "stopped", undefined, undefined);
				else if (t.tries >= MAX_ATTEMPTS) this.setBlocked(t, "attempts", undefined, `Task ${t.id} ${JSON.stringify(t.title)} ended without being completed ${t.tries} times and is blocked. Try it again, reassign or cancel it on the Board.`);
				else t.state = "ready";
			} else if (t.state === "review") {
				delete t.message;
				// The reviewer stays the reviewer; out of tries, the task waits on the Board for the owner, who can always decide it.
				if (status !== "stopped") {
					if (t.tries >= MAX_ATTEMPTS) this.notify(t, `Task ${t.id} ${JSON.stringify(t.title)} got no review from ${t.reviewer} after ${t.tries} tries. It waits for your verdict on the Board.`);
					else this.sendReview(t);
				}
			} else continue;
			this.commit(t);
			this.log(`EVENT task-run-end ${t.id} ${t.state}`);
		}
	}

	/** Runs `fn` on each task; one bad file must not stall the rest of the board. */
	private each(tasks: readonly Task[], fn: (t: Task) => void): void {
		for (const t of tasks)
			try {
				fn(t);
			} catch (err) {
				this.log(`ERROR task ${t.id}: ${(err as Error).message}`);
			}
	}

	/** One sweep: flush what a crash left, settle dependencies, repair what a run left behind, dispatch at most one task per assignee. */
	pass(isRunning: (persona: string) => boolean = () => false): void {
		const open = this.readOpen();
		const { personas, errors } = this.loaded();
		this.each(open, (t) => this.flush(t));
		const byId = new Map(open.map((t) => [t.id, t]));
		this.each(open, (t) => {
			if (t.state !== "todo") return;
			const deps = t.depends_on.map((d) => byId.get(d) ?? this.read(d));
			const lost = t.depends_on.filter((_, i) => !deps[i] || deps[i]!.state === "cancelled");
			if (lost.length) {
				this.setBlocked(t, "dependency", undefined, `Task ${t.id} ${JSON.stringify(t.title)} depends on ${lost.join(", ")}, which is cancelled or gone. It is blocked; answer, reassign or cancel it on the Board.`);
				this.commit(t);
				return;
			}
			if (deps.every((d) => d!.state === "done")) {
				t.state = "ready";
				this.commit(t);
			}
		});
		this.each(open, (t) => {
			if (t.state !== "ready" && t.state !== "running" && t.state !== "review") return;
			const who = t.state === "review" ? t.reviewer : t.assignee;
			// A review by the owner needs no persona; a persona with an error in persona.md is still there and its messages wait.
			if (!who || who === this.house.owner.id || (!personas.has(who) && errors.has(who))) return;
			const refused = this.cannotTakeTasks(who, personas);
			if (refused) {
				if (t.state === "review") {
					// The task stays on the Board for the owner; the reviewer is told once, by clearing the message.
					if (!t.message) return;
					delete t.message;
					t.review_lost = true;
					this.notify(t, `Task ${t.id} ${JSON.stringify(t.title)} waits for a review, but ${refused}. Decide it on the Board.`);
				} else {
					delete t.message;
					this.setBlocked(t, "assignee", undefined, `Task ${t.id} ${JSON.stringify(t.title)}: the assignee ${refused}. It is blocked; reassign or cancel it on the Board.`);
				}
				this.commit(t);
				return;
			}
			if (!t.message) {
				// A reviewer who is back gets the review again, each send costing one of the review tries, so a flapping tool
				// cannot send more than MAX_ATTEMPTS. Without the mark (a stop, tries used up) the task waits for the owner.
				if (t.state === "review" && t.review_lost && t.tries < MAX_ATTEMPTS) {
					this.sendReview(t);
					this.commit(t);
				}
				return;
			}
			// A task's message reconciled against the files, whatever happened to it: gone (redeliver); consumed and no run
			// live, so the finalizer's hook was somehow missed (end the attempt, or the task would run forever).
			if (!this.house.exists(who, t.message)) {
				this.log(`WARN task ${t.id}: message ${t.message} is gone, redelivering`);
				this.enqueue(t, who, t.message, t.state === "review" ? "task-review" : "task", t.state === "review" ? reviewBody(t) : dispatchBody(t), { id: t.id, attempt: t.state === "review" ? t.review_sends : t.attempts, creator: t.creator, assignee: t.assignee });
				this.commit(t);
			} else if (!fs.existsSync(path.join(this.house.inbox(who), `${t.message}.md`)) && !isRunning(who)) {
				this.log(`WARN task ${t.id}: ${t.message} was consumed and no run is live; ending the attempt`);
				this.runEnded([t.message], "failed");
				const again = this.read(t.id);
				if (again) Object.assign(t, again);
			}
		});
		const busy = new Set(open.filter((t) => t.state === "running").map((t) => t.assignee));
		// The owner's tasks first, as his messages come first; then oldest.
		const ready = open.filter((t) => t.state === "ready").sort((a, b) => Number(b.creator === this.house.owner.id) - Number(a.creator === this.house.owner.id) || (a.id < b.id ? -1 : 1));
		for (const t of ready) {
			if (busy.has(t.assignee) || !personas.has(t.assignee)) continue;
			busy.add(t.assignee);
			this.each([t], (x) => this.dispatch(x));
		}
	}

	private dispatch(t: Task): void {
		t.state = "running";
		t.attempts += 1;
		t.tries += 1;
		t.message = dispatchId(t.id, t.attempts);
		this.enqueue(t, t.assignee, t.message, "task", dispatchBody(t), { id: t.id, attempt: t.attempts, creator: t.creator, assignee: t.assignee, ...(commenters(t) ? { commenters: commenters(t) } : {}) });
		this.save(t);
		// Test hook: die like kill -9 with the state written and its message not.
		if (process.env.BOTS_TEST_EXIT_AFTER_TASK_WRITE) process.kill(process.pid, "SIGKILL");
		this.flush(t);
		this.log(`EVENT task-dispatch ${t.id} attempt ${t.attempts} to ${t.assignee}`);
	}

	/** What a persona's task_list prints: its tasks, open ones first, newest first; the text in them quoted. */
	listFor(who: string): string {
		const mine = this.readAll().filter((t) => related(t, who));
		if (!mine.length) return "You have no tasks.";
		const byId = new Map(mine.map((t) => [t.id, t]));
		const rank = (t: Task) => (TERMINAL.includes(t.state) ? 1 : 0);
		mine.sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? 1 : -1));
		const shown = mine.slice(0, 50);
		const blocks = shown.map((t) => {
			// Only dependencies this persona could see itself: the rest are someone else's business.
			const deps = t.depends_on.filter((d) => byId.has(d));
			const lines = [`${t.id} [${t.state}] assignee ${t.assignee}, creator ${t.creator}${t.reviewer ? `, reviewer ${t.reviewer}` : ""}, attempts ${t.attempts}${deps.length ? `, depends on ${deps.join(", ")}` : ""}`];
			lines.push(quote(t.title));
			if (t.state === "blocked" && t.question) lines.push("Question:", quote(truncateBytes(t.question, 512)));
			if (t.result) lines.push("Result:", quote(truncateBytes(t.result, 512)));
			if (t.comments.length) lines.push(`${t.comments.length} comments; the last:`, quote(truncateBytes(`${t.comments.at(-1)!.by}: ${t.comments.at(-1)!.text}`, 512)));
			return lines.join("\n");
		});
		const out = truncateBytes(blocks.join("\n\n"), 16 * 1024);
		return mine.length > shown.length ? `${out}\n\n[${mine.length - shown.length} older tasks not shown]` : out;
	}
}

/** A task for the API: without the outbox and op log. `waiting`: its dispatch is in the inbox, not yet taken up by a run. */
export function taskJson(house: House, t: Task): Omit<Task, "outbox" | "ops"> & { waiting: boolean } {
	const { outbox: _o, ops: _p, ...shown } = t;
	const who = t.state === "review" ? t.reviewer : t.assignee;
	const waiting = !!t.message && !!who && who !== house.owner.id && fs.existsSync(path.join(house.inbox(who), `${t.message}.md`));
	return { ...shown, waiting };
}
