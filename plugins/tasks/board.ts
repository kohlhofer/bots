// The task board: <dataDir>/<id>.json (runs/tasks/ of the house), written atomically, the truth about each task. Every transition is one
// synchronous read-modify-write, so the one process serializes them, and whatever a transition must tell someone goes
// into the task's `outbox` in the same write as the new state. The sweep flushes outboxes by message id, so a kill at
// any point leaves the task in one state and each message written once. A task's run is an ordinary message of kind
// `task` from bots, through the inbox and the queue: there is no second way to run anything.
//
// Boards: the owner sorts tasks onto boards (one per project, say), listed in runs/boards.json. A task names its board in
// `board`; a task without one, or whose board was deleted, is on the main board, which always exists and is never in the
// file unless renamed. A board only groups: dispatch, dependencies and reviews work across boards as they did on one.
import fs from "node:fs";
import path from "node:path";
import type { PluginMail, PluginOwnMessage, PluginPersona } from "../../src/plugin-api.ts";
import { chars, escapeControls, hasHidden, localDate, PERSONA, quote, TOKEN, truncateBytes, ulid, writeAtomic } from "../../src/plugin-util.ts";

/** The most a task's text may hold: a message's limit. */
const MAX_TEXT = 32 * 1024;

/** What the board needs of the house: the plugin's HouseEnv, narrowed. */
export type BoardHost = {
	readonly owner: { readonly id: string; readonly name: string };
	/** Where the task files are: runs/tasks/ of the house. */
	readonly dataDir: string;
	readonly hopLimit: number;
	/** Tasks a persona may create in a day (`tasks_daily`). */
	daily(): number;
	now(): number;
	log(line: string): void;
	personas(): readonly PluginPersona[];
	readonly mail: PluginMail;
	changed(id: string): void;
};
/** A message the board wrote, as it reads back. */
type Meta = { id: string; to: string; kind: string; thread: string; hop: number; task?: TaskRef };
/** What a task's message carries in `data`: which task, which attempt, and whose it is. */
export type TaskRef = { id: string; attempt: number; creator: string; assignee?: string; commenters?: string[] };

export const TASK_STATES = ["todo", "ready", "running", "blocked", "review", "done", "cancelled"] as const;
export type TaskState = (typeof TASK_STATES)[number];
/** Runs that may end without completing before the task blocks and the owner is told. */
export const MAX_ATTEMPTS = 3;
/** Runs in a row the model's server failed that cost a task no attempt; with the holds between them (src/model-health.ts) that is most of a day. */
export const MAX_STALLS = 20;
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
	/** Runs in a row that the model's server or the network failed; absent for none. */
	stalls?: number;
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
	/** The board it is on; absent for the main board. Old code ignores it and shows every task on its one board. */
	board?: string;
	/** The owner's comments made while a run was already on the task, which that run has not seen: its next task_complete, task_wait or task_review is refused once with them. Old code ignores it. */
	unseen?: string[];
	/** Who approved a done task, its persona reviewer or the owner: a reviewer reopens (task_reopen) only what it approved itself. Old code ignores it. */
	approved?: string;
};

/** The board every house has: where a task without a `board` is. */
export const MAIN_BOARD = "main";
export const MAX_BOARDS = 100;
const MAX_BOARD_NAME = 60;
export type Board = { id: string; name: string; created: string };

/** `keep`: the transition changed the task even though it refuses the call (it showed the caller the owner's unseen comments), so it is written. */
export type Refusal = { ok: false; status: 400 | 403 | 404 | 409; error: string; keep?: true };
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
	// A task sent back (a round of changes, or the owner reopened it) shows what was delivered last, indented as the body is.
	if (t.result) lines.push("", "Your last result:", "", ...truncateBytes(t.result.trimEnd(), 8 * 1024).split("\n").map((l) => (l ? `  ${l}` : l)));
	const comments = recentComments(t);
	if (comments.length) lines.push("", "Comments on this task:", ...comments);
	return `${lines.join("\n")}\n`;
}

/** Who else wrote words a dispatch carries: a card names them beside the creator. */
function commenters(t: Task): string[] | undefined {
	const by = [...new Set(t.comments.map((c) => c.by).filter((b) => b !== t.creator))];
	return by.length ? by : undefined;
}

/** What a reviewer gets: the task as asked, then the result to judge against it, then the comments, at the margin as a dispatch has them. */
function reviewBody(t: Task): string {
	const comments = recentComments(t);
	return `${t.title}\n\nThe task:\n\n${truncateBytes(t.body.trimEnd(), 16 * 1024)}\n\nThe result:\n\n${(t.result ?? "").trimEnd()}\n${comments.length ? `\nComments on this task:\n${comments.join("\n")}\n` : ""}`;
}

/** Whose words a task's message carries: a dispatch its creator and commenters, a review request its creator, assignee and commenters. Never bots. */
export function authorsOf(kind: string, ref: TaskRef): string[] {
	return [...new Set([ref.creator, ...(kind === "task-review" && ref.assignee ? [ref.assignee] : []), ...(ref.commenters ?? [])])];
}

export class TaskBoard {
	private readonly host: BoardHost;
	/** Files of tasks in a terminal state, which a sweep need not read; `save` drops a task that leaves one (a reopen). */
	private closed = new Set<string>();
	private warned = new Set<string>();

	constructor(host: BoardHost) {
		this.host = host;
	}

	private now(): number {
		return this.host.now();
	}

	private log(line: string): void {
		this.host.log(line);
	}

	private changed(id: string): void {
		this.host.changed(id);
	}

	/** The personas by id, and the ids of those whose persona.md has an error (still there; their messages wait). */
	private loaded(): { personas: Map<string, PluginPersona>; errors: Set<string> } {
		const all = this.host.personas();
		return { personas: new Map(all.filter((p) => !p.broken).map((p) => [p.id, p])), errors: new Set(all.filter((p) => p.broken).map((p) => p.id)) };
	}

	private dir(): string {
		return this.host.dataDir;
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
			return fs.readdirSync(this.dir()).filter((n) => /^[A-Za-z0-9]/.test(n) && n.endsWith(".json")).sort();
		} catch {
			return [];
		}
	}

	/** Every task, oldest first. */
	readAll(): Task[] {
		return this.names().flatMap((n) => this.parseFile(n) ?? []);
	}

	private boardsFile(): string {
		return path.join(this.dir(), "_boards.json");
	}

	/** The boards, main first, then in the order they were made. */
	boards(): Board[] {
		let listed: Board[] = [];
		try {
			const raw = JSON.parse(fs.readFileSync(this.boardsFile(), "utf8")) as { boards?: unknown };
			if (Array.isArray(raw.boards)) listed = raw.boards.filter((b): b is Board => !!b && typeof b.id === "string" && TOKEN.test(b.id) && typeof b.name === "string");
		} catch {}
		const main = listed.find((b) => b.id === MAIN_BOARD) ?? { id: MAIN_BOARD, name: "Main", created: "" };
		return [main, ...listed.filter((b) => b.id !== MAIN_BOARD)];
	}

	private writeBoards(boards: Board[]): void {
		writeAtomic(this.boardsFile(), `${JSON.stringify({ boards }, null, 2)}\n`);
		this.changed("");
	}

	/** The board a task is on: its own when that still exists, else main. */
	boardOf(t: Task, boards: readonly Board[] = this.boards()): string {
		return t.board && boards.some((b) => b.id === t.board) ? t.board : MAIN_BOARD;
	}

	/** A board by its id or, ignoring case, its name. */
	findBoard(ref: unknown, boards: readonly Board[] = this.boards()): Board | undefined {
		if (typeof ref !== "string" || !ref.trim()) return undefined;
		const r = ref.trim();
		return boards.find((b) => b.id === r) ?? boards.find((b) => b.name.toLowerCase() === r.toLowerCase());
	}

	private badBoardName(name: unknown, boards: readonly Board[], self?: string): string | undefined {
		const n = typeof name === "string" ? name.trim() : "";
		if (!n) return "the board's name is empty";
		if (chars(n) > MAX_BOARD_NAME) return `the board's name is over ${MAX_BOARD_NAME} characters`;
		if (/[\r\n\t]/.test(n) || hasHidden(n)) return "the board's name must be one line without control or bidi characters";
		if (boards.some((b) => b.id !== self && b.name.toLowerCase() === n.toLowerCase())) return `there is a board called ${n} already`;
		return undefined;
	}

	createBoard(name: unknown): { ok: true; board: Board } | Refusal {
		const boards = this.boards();
		if (boards.length >= MAX_BOARDS) return no(409, `there are ${MAX_BOARDS} boards already`);
		const bad = this.badBoardName(name, boards);
		if (bad) return no(400, bad);
		const board: Board = { id: ulid(this.now()).toLowerCase(), name: String(name).trim(), created: this.iso() };
		this.writeBoards([...boards.filter((b) => b.id !== MAIN_BOARD || b.created), board]);
		this.log(`EVENT board ${board.id} made`);
		return { ok: true, board };
	}

	renameBoard(id: string, name: unknown): { ok: true; board: Board } | Refusal {
		const boards = this.boards();
		const b = boards.find((x) => x.id === id);
		if (!b) return no(404, "no such board");
		const bad = this.badBoardName(name, boards, id);
		if (bad) return no(400, bad);
		const renamed: Board = { ...b, name: String(name).trim(), created: b.created || this.iso() };
		this.writeBoards(boards.map((x) => (x.id === id ? renamed : x)));
		return { ok: true, board: renamed };
	}

	/** Deletes a board with no open task on it; its done and cancelled tasks show on the main board after. */
	deleteBoard(id: string): { ok: true } | Refusal {
		if (id === MAIN_BOARD) return no(409, "the main board cannot be deleted");
		const boards = this.boards();
		if (!boards.some((b) => b.id === id)) return no(404, "no such board");
		const open = this.readAll().filter((t) => t.board === id && !TERMINAL.includes(t.state)).length;
		if (open) return no(409, `${open} open task${open === 1 ? " is" : "s are"} on this board; finish, cancel or move ${open === 1 ? "it" : "them"} first`);
		this.writeBoards(boards.filter((b) => b.id !== id && (b.id !== MAIN_BOARD || b.created)));
		this.log(`EVENT board ${id} deleted`);
		return { ok: true };
	}

	/** The board of the task a run is working on (a dispatch or review request among its messages), if any: where a task it makes goes. */
	boardOfRun(messages: readonly string[]): string | undefined {
		for (const m of messages) {
			const hit = DISPATCH.exec(m);
			const t = hit ? this.read(hit[1]) : undefined;
			if (t?.board) return this.boardOf(t);
		}
		return undefined;
	}

	/** The owner moves a task to another board, in any state. */
	moveTask(id: string, board: unknown): Outcome {
		const boards = this.boards();
		const to = this.findBoard(board, boards);
		return this.act(id, undefined, () => true, (t) => {
			if (!to) return no(404, "no such board");
			if (to.id === MAIN_BOARD) delete t.board;
			else t.board = to.id;
		});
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
		// A task reopened from done or cancelled is open again: the sweep must read it.
		if (!TERMINAL.includes(t.state)) this.closed.delete(`${t.id}.json`);
		this.changed(t.id);
	}

	/** Writes what the outbox holds, each once by its id. The task is rewritten only after, so a kill between sends nothing twice. */
	private flush(t: Task): void {
		if (!t.outbox.length) return;
		for (const m of t.outbox) {
			const to = m.meta.to;
			if (to !== this.host.owner.id && !this.host.personas().some((p) => p.id === to)) {
				this.log(`WARN task ${t.id}: ${to} is gone, ${m.meta.kind} message dropped`);
				continue;
			}
			if (!this.host.mail.exists(to, m.meta.id)) {
				const ref = m.meta.task;
				this.host.mail.send({
					id: m.meta.id,
					to,
					kind: m.meta.kind,
					thread: m.meta.thread,
					hop: m.meta.hop,
					body: m.body,
					// What the chat shows of the run it starts: "working on the task “<title>”", linked to the Board.
					...(ref ? { data: { ...ref, title: t.title, what: "task", verb: m.meta.kind === "task-review" ? "reviewing" : "working on" }, authors: authorsOf(m.meta.kind, ref), owner: m.meta.kind === "task" && ref.creator === this.host.owner.id } : {}),
				});
			}
		}
		t.outbox = [];
		writeAtomic(path.join(this.dir(), `${t.id}.json`), `${JSON.stringify(t, null, 2)}\n`);
	}

	private commit(t: Task): void {
		this.save(t);
		this.flush(t);
	}

	private enqueue(t: Task, to: string, id: string, kind: string, body: string, task?: Meta["task"]): void {
		const meta: Meta = { id, to, thread: taskThread(t.id), hop: Math.min(t.depth, this.host.hopLimit), kind };
		if (task) meta.task = task;
		t.outbox.push({ meta, body });
	}

	private notify(t: Task, text: string): void {
		const id = `tasknote-${ulid(this.now())}`;
		this.enqueue(t, this.host.owner.id, id, "notice", text);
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
		delete t.stalls;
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
		this.enqueue(t, t.reviewer!, t.message, "task-review", reviewBody(t), this.ref(t, t.review_sends));
	}

	/** What a task's message carries in `data`. */
	private ref(t: Task, attempt: number): TaskRef {
		const by = commenters(t);
		return { id: t.id, attempt, creator: t.creator, assignee: t.assignee, ...(by ? { commenters: by } : {}) };
	}

	/**
	 * The owner's comments the run now on the task has not seen. Shown once: the call is refused with them (the task is written with
	 * the list cleared), and the same call made again goes through, so the run takes them into account before it closes the task.
	 */
	private unheard(t: Task, verb: string): Refusal | undefined {
		const ids = t.unseen ?? [];
		delete t.unseen;
		const said = t.comments.filter((c) => ids.includes(c.id));
		if (!said.length) return undefined;
		const lines = said.map((c) => quote(c.text)).join("\n\n");
		return { ...no(409, `${this.host.owner.name} commented on task ${t.id} while you were on it, and you have not seen it yet:\n\n${lines}\n\nTake it into account, then call ${verb} again`), keep: true };
	}

	/** Validates and writes a new task. `id` is memoized by the caller, so a rerun finds its own file and never reaches this. */
	create(input: { id: string; creator: string; depth: number; title: unknown; body: unknown; assignee: unknown; reviewer?: unknown; depends_on?: unknown; board?: unknown }): Outcome {
		const { personas } = this.loaded();
		const boards = this.boards();
		const wanted = input.board === undefined || input.board === null || input.board === "" ? undefined : input.board;
		const board = wanted === undefined ? undefined : this.findBoard(wanted, boards);
		if (wanted !== undefined && !board) return no(404, `no board ${escapeControls(String(wanted).slice(0, 64))}; the boards are ${boards.map((b) => b.name).join(", ")}`);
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
			if (reviewer !== this.host.owner.id) {
				const refuseReviewer = this.cannotTakeTasks(reviewer, personas);
				if (refuseReviewer) return no(400, `the reviewer ${refuseReviewer}`);
			}
			if (reviewer === assignee) return no(400, "the reviewer cannot be the assignee");
		}
		if (input.depth > this.host.hopLimit) return no(409, `depth ${input.depth} is over the hop limit of ${this.host.hopLimit}; finish this yourself or tell ${this.host.owner.id}`);
		const given = input.depends_on === undefined || input.depends_on === null ? [] : input.depends_on;
		if (!Array.isArray(given) || given.some((d) => typeof d !== "string")) return no(400, "depends_on must be a list of task ids");
		const depends_on = [...new Set(given as string[])];
		if (depends_on.length > MAX_DEPS) return no(400, `a task may depend on at most ${MAX_DEPS} others`);
		const all = new Map(this.readAll().map((t) => [t.id, t]));
		for (const d of depends_on) {
			const dep = all.get(d);
			// The owner sees every task; a persona only its own, and a dependency on a stranger's task reads as one that does not exist.
			if (!dep || (input.creator !== this.host.owner.id && !related(dep, input.creator))) return no(404, `no task ${escapeControls(d.slice(0, 64))} of yours`);
		}
		if (this.reachesCycle(input.id, depends_on, all)) return no(409, "this would make a dependency cycle");
		if (input.creator !== this.host.owner.id) {
			const today = localDate(this.now());
			const made = [...all.values()].filter((t) => t.creator === input.creator && localDate(Date.parse(t.created)) === today).length;
			if (made >= this.host.daily()) return no(409, `you have made all ${this.host.daily()} of today's tasks`);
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
			...(board && board.id !== MAIN_BOARD ? { board: board.id } : {}),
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
	private cannotTakeTasks(id: string, personas: Map<string, PluginPersona>): string | undefined {
		if (!PERSONA.test(id)) return `${JSON.stringify(id)} is not a persona id`;
		if (personas.get(id)?.admin) return "must not be the admin";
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
		if (refused) {
			if (refused.keep) this.commit(t);
			return refused;
		}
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
			const unheard = this.unheard(t, "task_complete");
			if (unheard) return unheard;
			t.result = String(result);
			delete t.message;
			t.tries = 0;
			delete t.stalls;
			if (t.reviewer) {
				t.state = "review";
				if (t.reviewer !== this.host.owner.id) this.sendReview(t);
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
			delete t.unseen;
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

	/**
	 * The owner's comment on an open task that is not blocked (a blocked one takes an answer). It reaches whoever works on the task next:
	 * a ready or waiting task's dispatch carries it; a dispatch or review request still in the inbox is sent again with it, the try it
	 * never had given back; a run already on the task is refused its first task_complete, task_wait or task_review with it (`unseen`).
	 */
	ownerComment(id: string, text: unknown): Outcome {
		return this.act(id, undefined, () => true, (t, at) => {
			if (TERMINAL.includes(t.state)) return no(409, `task ${t.id} is ${t.state}; make a new task for more work`);
			if (t.state === "blocked") return no(409, `task ${t.id} is blocked; answer it instead`);
			const bad = badText("comment", text);
			if (bad) return no(400, bad);
			if (t.comments.length >= MAX_COMMENTS) return no(409, `task ${t.id} has ${MAX_COMMENTS} comments`);
			const cid = ulid(this.now());
			this.comment(t, this.host.owner.id, String(text), at, cid);
			const who = t.state === "review" ? t.reviewer : t.assignee;
			if ((t.state !== "running" && t.state !== "review") || !t.message || !who || who === this.host.owner.id) return;
			if (this.host.mail.waiting(who, t.message)) {
				// Not taken yet: the waiting copy goes stale (`stale`) and a new one carries the comment.
				t.tries = Math.max(0, t.tries - 1);
				if (t.state === "review") this.sendReview(t);
				else {
					t.state = "ready";
					delete t.message;
				}
			} else t.unseen = [...(t.unseen ?? []), cid];
		});
	}

	/**
	 * The assignee parks its task until other tasks are done, usually ones it just made for another persona: the task goes back to
	 * todo with them added to depends_on, and is dispatched again, with fresh tries, when they are done. What a persona does instead
	 * of blocking to ask the owner how someone else's work is going.
	 */
	wait(id: string, by: string, on: unknown, note: unknown, op: string, runMessages: readonly string[]): Outcome {
		return this.act(id, op, (t) => t.assignee === by, (t, at) => {
			if (t.state !== "running") return no(409, `task ${t.id} is ${t.state}, not running`);
			if (!t.message || !runMessages.includes(t.message)) return no(409, `this run is not working on task ${t.id}`);
			if (!Array.isArray(on) || !on.length || on.some((d) => typeof d !== "string")) return no(400, "on must be a list of task ids");
			const bad = badText("note", note);
			if (bad) return no(400, bad);
			const all = new Map(this.readAll().map((x) => [x.id, x]));
			const wanted = [...new Set(on as string[])];
			for (const d of wanted) {
				const dep = all.get(d);
				if (!dep || d === t.id || !related(dep, by)) return no(404, `no task ${escapeControls(d.slice(0, 64))} of yours`);
				if (dep.state === "cancelled") return no(409, `task ${d} is cancelled`);
			}
			const open = wanted.filter((d) => all.get(d)!.state !== "done");
			if (!open.length) return no(409, "those tasks are done already; go on with this one");
			const depends_on = [...new Set([...t.depends_on, ...open])];
			if (depends_on.length > MAX_DEPS) return no(400, `a task may depend on at most ${MAX_DEPS} others`);
			if (this.reachesCycle(t.id, open, all)) return no(409, "this would make a dependency cycle");
			const unheard = this.unheard(t, "task_wait");
			if (unheard) return unheard;
			this.comment(t, by, String(note), at, op);
			t.depends_on = depends_on;
			t.state = "todo";
			t.tries = 0;
			delete t.stalls;
			delete t.message;
		});
	}

	review(id: string, by: string, verdict: unknown, note: unknown, op?: string, runMessages?: readonly string[]): Outcome {
		const allowed = by === this.host.owner.id ? () => true : (t: Task) => t.reviewer === by;
		return this.act(id, op, allowed, (t, at) => {
			// Out of review rounds, the task is blocked and the owner decides on the result himself.
			const alexDecides = by === this.host.owner.id && t.state === "blocked" && t.block === "reviews";
			if (t.state !== "review" && !alexDecides) return no(409, `task ${t.id} is ${t.state}, not waiting for review`);
			if (by !== this.host.owner.id && (!t.message || !runMessages?.includes(t.message))) return no(409, `this run is not reviewing task ${t.id}`);
			if (verdict !== "approve" && verdict !== "changes") return no(400, "the verdict must be approve or changes");
			if (by !== this.host.owner.id) {
				const unheard = this.unheard(t, "task_review");
				if (unheard) return unheard;
			} else delete t.unseen;
			const given = typeof note === "string" ? note.trim() : "";
			if (verdict === "changes" || given) {
				const bad = badText("note", note);
				if (bad) return no(400, bad);
				this.comment(t, by, String(note), at, op ?? ulid(this.now()));
			}
			if (verdict === "approve") {
				t.state = "done";
				t.finished = at;
				t.approved = by;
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
			this.reopen(t, by === this.host.owner.id);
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
				this.comment(t, this.host.owner.id, String(text), at);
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
	stale(m: Pick<PluginOwnMessage, "id" | "kind" | "data">): boolean {
		const ref = m.data as Partial<TaskRef> | undefined;
		if ((m.kind !== "task" && m.kind !== "task-review") || !ref || typeof ref.id !== "string") return false;
		const t = this.read(ref.id);
		// An unreadable file is not a moved-on task: leave the message until it reads again.
		if (!t) return !TOKEN.test(ref.id) || !fs.existsSync(path.join(this.dir(), `${ref.id}.json`));
		return t.message !== m.id;
	}

	/**
	 * The owner takes a done or cancelled task up again: back to ready (todo while a task it depends on is not done; a cancelled or
	 * deleted one is dropped) with fresh attempts and rounds, its last result kept for the assignee to build on, and the owner's note,
	 * if any, as a comment the next run reads.
	 */
	reopenTask(id: string, note: unknown): Outcome {
		return this.act(id, undefined, () => true, (t, at) => {
			if (!TERMINAL.includes(t.state)) return no(409, `task ${t.id} is ${t.state}, not done or cancelled`);
			const given = typeof note === "string" && note.trim() !== "";
			if (given) {
				const bad = badText("note", note);
				if (bad) return no(400, bad);
				if (t.comments.length >= MAX_COMMENTS) return no(409, `task ${t.id} has ${MAX_COMMENTS} comments`);
				this.comment(t, this.host.owner.id, String(note), at);
			}
			this.takeUp(t);
			t.reviews = 0;
		});
	}

	/**
	 * A persona reviewer sends back a task it approved itself, the note saying what to change: a round of changes after the fact. It counts
	 * against MAX_REVIEWS as `changes` does and never resets it, so two personas cannot bounce a task this way either; past the cap the task
	 * blocks for the owner. The owner is told. A cancelled task, or one the owner approved, was his call and stays as it is.
	 */
	reviewerReopen(id: string, by: string, note: unknown, op: string): Outcome {
		return this.act(id, op, (t) => t.reviewer === by, (t, at) => {
			if (t.state !== "done") return no(409, `task ${t.id} is ${t.state}, not done`);
			if (t.approved !== by) return no(409, `you did not approve task ${t.id}; ask ${this.host.owner.name} to reopen it`);
			const bad = badText("note", note);
			if (bad) return no(400, bad);
			if (t.comments.length >= MAX_COMMENTS) return no(409, `task ${t.id} has ${MAX_COMMENTS} comments`);
			this.comment(t, by, String(note), at, op);
			t.reviews += 1;
			if (t.reviews >= MAX_REVIEWS) {
				delete t.finished;
				delete t.approved;
				this.setBlocked(t, "reviews", undefined, `${by} reopened task ${t.id} ${JSON.stringify(t.title)}, which makes ${t.reviews} rounds of changes, and it is blocked. Decide on the Board.`);
				return;
			}
			this.takeUp(t);
			this.notify(t, `${by} reopened task ${t.id} ${JSON.stringify(t.title)} for ${t.assignee}, saying:\n\n${quote(String(note))}`);
		});
	}

	/** A done or cancelled task back to ready (todo while a task it depends on is unfinished; a cancelled or deleted one is dropped) with fresh tries. */
	private takeUp(t: Task): void {
		t.depends_on = t.depends_on.filter((d) => { const dep = this.read(d); return !!dep && dep.state !== "cancelled"; });
		t.state = t.depends_on.every((d) => this.read(d)?.state === "done") ? "ready" : "todo";
		t.tries = 0;
		delete t.stalls;
		delete t.finished;
		delete t.approved;
		delete t.block;
		delete t.question;
		delete t.message;
		delete t.unseen;
		delete t.review_lost;
	}

	/**
	 * The owner removes a done or cancelled task for good: its file goes. An open task is cancelled first, one an open task depends on
	 * stays (that task would wait on it for ever), and so does one whose messages are not all sent yet.
	 */
	deleteTask(id: string): { ok: true } | Refusal {
		const t = typeof id === "string" ? this.read(id) : undefined;
		if (!t) return no(404, `no task ${escapeControls(String(id).slice(0, 64))}`);
		if (!TERMINAL.includes(t.state)) return no(409, `task ${t.id} is ${t.state}; cancel it first`);
		if (t.outbox.length) return no(409, `task ${t.id} still has messages to send; try again in a moment`);
		const waiting = this.readAll().filter((o) => !TERMINAL.includes(o.state) && o.depends_on.includes(t.id));
		if (waiting.length) return no(409, `${waiting.map((o) => JSON.stringify(o.title)).join(", ")} ${waiting.length === 1 ? "depends" : "depend"} on it`);
		fs.rmSync(path.join(this.dir(), `${t.id}.json`), { force: true });
		this.log(`EVENT task ${t.id} deleted`);
		return { ok: true };
	}

	cancel(id: string): Outcome {
		return this.act(id, undefined, () => true, (t, at) => {
			if (TERMINAL.includes(t.state)) return no(409, `task ${t.id} is already ${t.state}`);
			t.state = "cancelled";
			t.finished = at;
			delete t.unseen;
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
	 * A run the model's server or the network failed (`failure` infra) costs no try: bots waits for the model and the task goes again, up to
	 * MAX_STALLS times in a row.
	 */
	runEnded(messages: readonly string[], status: string, failure?: string): void {
		for (const m of messages) {
			const hit = DISPATCH.exec(m);
			if (!hit) continue;
			const t = this.read(hit[1]);
			if (!t || t.message !== m) continue;
			delete t.unseen;
			if (failure === "infra" && (t.stalls ?? 0) < MAX_STALLS) {
				t.stalls = (t.stalls ?? 0) + 1;
				t.tries = Math.max(0, t.tries - 1);
			} else if (failure !== "infra") delete t.stalls;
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
			if (!who || who === this.host.owner.id || (!personas.has(who) && errors.has(who))) return;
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
			if (!this.host.mail.exists(who, t.message)) {
				this.log(`WARN task ${t.id}: message ${t.message} is gone, redelivering`);
				this.enqueue(t, who, t.message, t.state === "review" ? "task-review" : "task", t.state === "review" ? reviewBody(t) : dispatchBody(t), this.ref(t, t.state === "review" ? t.review_sends : t.attempts));
				this.commit(t);
			} else if (!this.host.mail.waiting(who, t.message) && !isRunning(who)) {
				this.log(`WARN task ${t.id}: ${t.message} was consumed and no run is live; ending the attempt`);
				this.runEnded([t.message], "failed");
				const again = this.read(t.id);
				if (again) Object.assign(t, again);
			}
		});
		const busy = new Set(open.filter((t) => t.state === "running").map((t) => t.assignee));
		// The owner's tasks first, as his messages come first; then oldest.
		const ready = open.filter((t) => t.state === "ready").sort((a, b) => Number(b.creator === this.host.owner.id) - Number(a.creator === this.host.owner.id) || (a.id < b.id ? -1 : 1));
		for (const t of ready) {
			if (busy.has(t.assignee) || !personas.has(t.assignee)) continue;
			busy.add(t.assignee);
			this.each([t], (x) => this.dispatch(x));
		}
	}

	private dispatch(t: Task): void {
		// The dispatch carries every comment: nothing is unseen by the run it starts.
		delete t.unseen;
		t.state = "running";
		t.attempts += 1;
		t.tries += 1;
		t.message = dispatchId(t.id, t.attempts);
		this.enqueue(t, t.assignee, t.message, "task", dispatchBody(t), this.ref(t, t.attempts));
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
		const boards = this.boards();
		const onBoard = (t: Task) => (this.boardOf(t, boards) === MAIN_BOARD ? "" : `, board ${JSON.stringify(boards.find((b) => b.id === t.board)!.name)}`);
		const byId = new Map(mine.map((t) => [t.id, t]));
		const rank = (t: Task) => (TERMINAL.includes(t.state) ? 1 : 0);
		mine.sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? 1 : -1));
		const shown = mine.slice(0, 50);
		const blocks = shown.map((t) => {
			// Only dependencies this persona could see itself: the rest are someone else's business.
			const deps = t.depends_on.filter((d) => byId.has(d));
			const lines = [`${t.id} [${t.state}] assignee ${t.assignee}, creator ${t.creator}${t.reviewer ? `, reviewer ${t.reviewer}` : ""}, attempts ${t.attempts}${onBoard(t)}${deps.length ? `, depends on ${deps.join(", ")}` : ""}`];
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
export function taskJson(host: Pick<BoardHost, "owner" | "mail">, t: Task, boards?: readonly Board[]): Omit<Task, "outbox" | "ops"> & { waiting: boolean } {
	const { outbox: _o, ops: _p, ...shown } = t;
	if (boards) shown.board = t.board && boards.some((b) => b.id === t.board) ? t.board : MAIN_BOARD;
	const who = t.state === "review" ? t.reviewer : t.assignee;
	const waiting = !!t.message && !!who && who !== host.owner.id && host.mail.waiting(who, t.message);
	return { ...shown, waiting };
}
