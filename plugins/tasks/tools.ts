// The task tools: a persona with `tasks` in bots.tools (the plugin's opt-in) creates, completes, blocks, comments, reviews, reopens and lists
// tasks (board.ts does the work). Exactly once across a crash: what a call will write is memoized before the write, a rerun
// finds its own id in the task file, and the reply is memoized after. Each call acts only on tasks the persona has a part in.
import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { arr, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { PluginEnv, PluginTool } from "../../src/plugin-api.ts";
import type { Outcome, TaskBoard } from "./board.ts";

/** The eight tools, the opt-in `tasks` gives them. */
export const TASK_TOOLS = ["task_create", "task_complete", "task_wait", "task_block", "task_comment", "task_review", "task_reopen", "task_list"] as const;

const createReply = (id: string) => `Created task ${id}. It starts once any dependencies are done. You get no message when it finishes; check it with task_list in a later run.`;

/** The tools, each with its house guide line. `board()` is the plugin's board, made when the house opens (house()). */
export function taskTools(env: PluginEnv, board: () => TaskBoard): PluginTool[] {
	const text = env.text;
	const caller = async (api: ToolExecutionApi, context: Context) => {
		const c = await env.caller(api, context);
		return { me: c.kind === "persona" ? c.persona : undefined, run: c.kind === "persona" ? c.run : undefined };
	};
	/** One call that changes a task: its op memoized first, its reply after, so a rerun finds its write and answers the same. */
	async function change(api: ToolExecutionApi, context: Context, verb: string, apply: (me: string, op: string, runMessages: readonly string[]) => Outcome, ok: (out: Extract<Outcome, { ok: true }>) => string) {
		const { me, run } = await caller(api, context);
		if (!me) return text(`Not ${verb}: tasks belong to personas.`);
		const op = await api.memo<string>("op", env.ulid(), context);
		const said = await api.memo<string>("reply", context);
		if (said !== undefined) return text(said);
		const out = apply(me, op, run?.messages ?? []);
		return text(await api.memo<string>("reply", out.ok ? ok(out) : `Not ${verb}: ${out.error}.`, context));
	}

	const create = defineTool({
		name: "task_create",
		description: `Create a task on the board for a persona to do. It runs as a message to the assignee once its depends_on tasks are done. A reviewer (a persona or ${env.owner.id}) checks the result; without one it is done when the assignee completes it.`,
		parameters: obj({
			title: str({ description: "One line." }),
			body: str({ description: "The whole task: goal, files by path, what to deliver." }),
			assignee: str({ description: "The persona who does it." }),
			depends_on: opt(arr(str(), { description: "Ids of your tasks that must be done first." })),
			reviewer: opt(str({ description: `A persona id, or ${env.owner.id}, who reviews the result.` })),
			board: opt(str({ description: "The board's name, for a project's own board. Left out: the board of the task you are working on, else the main board." })),
		}),
		replay: "safe",
		execute: async (input, api, context) => {
			const { me, run } = await caller(api, context);
			if (!me || !run) return text("Not created: tasks start only from a persona's run.");
			const fixed = await api.memo<{ id: string }>("task", { id: env.ulid() }, context);
			if (board().read(fixed.id)) return text(createReply(fixed.id));
			const refused = await api.memo<string>("refused", context);
			if (refused !== undefined) return text(refused);
			const on = input.board ?? board().boardOfRun(run.messages);
			const out = board().create({ id: fixed.id, creator: me, depth: run.hop + 1, ...input, board: on });
			if (!out.ok) return text(await api.memo<string>("refused", `Not created: ${out.error}.`, context));
			return text(createReply(fixed.id));
		},
	});

	const complete = defineTool({
		name: "task_complete",
		description: "Finish a task assigned to you: it goes to its reviewer, or is done if it has none. Call it once, when the work is delivered.",
		parameters: obj({ id: str({ description: "The task's id." }), result: str({ description: "What you did and where it is." }) }),
		replay: "safe",
		execute: async ({ id, result }, api, context) =>
			change(api, context, "completed", (me, op, msgs) => board().complete(String(id), me, result, op, msgs), (o) => (o.task.state === "review" ? `Task ${o.task.id} goes to its reviewer. End your turn.` : `Task ${o.task.id} is done. End your turn.`)),
	});

	const wait = defineTool({
		name: "task_wait",
		description: "Park a task assigned to you until other tasks are done, usually ones you just made with task_create for the persona whose work it needs. It comes back to you, with fresh attempts, when they are done. End your turn after this.",
		parameters: obj({ id: str({ description: "The task's id." }), on: arr(str(), { description: "Ids of the tasks to wait for: yours, open." }), note: str({ description: "What you are waiting for, in a line: it shows on the task." }) }),
		replay: "safe",
		execute: async ({ id, on, note }, api, context) =>
			change(api, context, "parked", (me, op, msgs) => board().wait(String(id), me, on, note, op, msgs), (o) => `Task ${o.task.id} waits for ${o.task.depends_on.join(", ")} and comes back to you when they are done. End your turn.`),
	});

	const block = defineTool({
		name: "task_block",
		description: `Stop a task assigned to you that cannot go on without an answer or a decision from ${env.owner.name}: it goes to ${env.owner.name}, and comes back to you with the answer. Not for waiting on another persona's work (that is task_wait). End your turn after this.`,
		parameters: obj({ id: str({ description: "The task's id." }), question: str({ description: "What you need to know or have decided." }) }),
		replay: "safe",
		execute: async ({ id, question }, api, context) =>
			change(api, context, "blocked", (me, op, msgs) => board().block(String(id), me, question, op, msgs), (o) => `Task ${o.task.id} is blocked and ${env.owner.name} has your question. End your turn; it comes back with the answer.`),
	});

	const comment = defineTool({
		name: "task_comment",
		description: "Add a note to a task you made, were assigned or review. It sends no message; it shows in task_list and in the task's next run.",
		parameters: obj({ id: str({ description: "The task's id." }), text: str({ description: "The note." }) }),
		replay: "safe",
		execute: async ({ id, text: note }, api, context) => change(api, context, "commented", (me, op) => board().addComment(String(id), me, note, op), (o) => `Commented on task ${o.task.id}.`),
	});

	const review = defineTool({
		name: "task_review",
		description: "Give your verdict on a task waiting for your review. approve finishes it; changes sends it back to its assignee with your note.",
		parameters: obj({
			id: str({ description: "The task's id." }),
			verdict: oneOf(["approve", "changes"] as const, { description: "approve, or changes to send it back." }),
			note: str({ description: "What to change, or why it is good." }),
		}),
		replay: "safe",
		execute: async ({ id, verdict, note }, api, context) => change(api, context, "reviewed", (me, op, msgs) => board().review(String(id), me, verdict, note, op, msgs), (o) => (o.task.state === "done" ? `Task ${o.task.id} is done.` : o.task.state === "blocked" ? `Task ${o.task.id} has had too many rounds of changes and goes to ${env.owner.name}.` : `Task ${o.task.id} goes back to ${o.task.assignee} with your note. Nothing more to do on it.`)),
	});

	const reopen = defineTool({
		name: "task_reopen",
		description: `Send a done task you approved as its reviewer back to its assignee, with a note on what to change. It counts as a round of changes; too many and the task goes to ${env.owner.name}.`,
		parameters: obj({ id: str({ description: "The task's id." }), note: str({ description: "What to change or add." }) }),
		replay: "safe",
		execute: async ({ id, note }, api, context) => change(api, context, "reopened", (me, op) => board().reviewerReopen(String(id), me, note, op), (o) => (o.task.state === "blocked" ? `Task ${o.task.id} has had too many rounds of changes and goes to ${env.owner.name}.` : `Task ${o.task.id} goes back to ${o.task.assignee} with your note. Nothing more to do on it.`)),
	});

	const list = defineTool({
		name: "task_list",
		description: "List the tasks you made, were assigned or review, with their states, open ones first. Text in them is quoted, as written by others.",
		parameters: obj({}),
		replay: "safe",
		execute: async (_input, api, context) => {
			const { me } = await caller(api, context);
			if (!me) return text("Tasks belong to personas.");
			return text(board().listFor(me));
		},
	});

	const n = env.owner.name;
	const make = (tool: unknown, guide: string, label: string, line: string): PluginTool => ({ tool: tool as PluginTool["tool"], guide, label, line, effect: "read", taints: false });
	return [
		make(create, "task_create(title, body, assignee, depends_on?, reviewer?, board?): put a task on the board for a persona; it starts when its dependencies are done. The reviewer, if any, checks the result; board is a board's name, else the board of the task you are on.", "Create a task", "Puts a task on the board"),
		make(complete, "task_complete(id, result): finish a task assigned to you; it goes to its reviewer, or is done.", "Complete a task", "Finishes a task assigned to it"),
		make(wait, "task_wait(id, on, note): park a task assigned to you until the tasks in on are done (make them first with task_create), then end your turn.", "Wait on other tasks", "Parks a task until others are done"),
		make(block, `task_block(id, question): stop a task assigned to you that needs an answer or a decision from ${n}, then end your turn.`, "Block a task", "Asks the owner about a task"),
		make(comment, "task_comment(id, text): add a note to a task you made, were assigned or review. It sends no message.", "Comment on a task", "Adds a note to a task"),
		make(review, 'task_review(id, verdict, note): on a task waiting for you, verdict "approve" or "changes" (sends it back with your note).', "Review a task", "Approves a task or sends it back"),
		make(reopen, "task_reopen(id, note): send a done task you approved back to its assignee with a note on what to change; it counts as a round of changes.", "Reopen a task", "Sends a task it approved back"),
		make(list, "task_list(): the tasks you made, were assigned or review, with their states.", "List tasks", "Lists its tasks"),
	];
}
