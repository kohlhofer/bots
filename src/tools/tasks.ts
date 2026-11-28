// The task tools: a persona with `tasks` in bots.tools creates, completes, blocks, comments, reviews and lists tasks
// (tasks.ts does the work). Exactly once across a crash: what a call will write is memoized before the write, a rerun
// finds its own id in the task file, and the reply is memoized after. Each call acts only on tasks the persona has a part in.
import type { Context } from "@earendil-works/chord";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { arr, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { ulid } from "../house.ts";
import type { Outcome } from "../tasks.ts";
import { caller, personaOf, text, type ToolEnv } from "./common.ts";

const createReply = (id: string) => `Created task ${id}. It starts once any dependencies are done. You get no message when it finishes; check it with task_list in a later run.`;

export function taskTools(env: ToolEnv) {
	/** One call that changes a task: its op memoized first, its reply after, so a rerun finds its write and answers the same. */
	async function change(api: ToolExecutionApi, context: Context, verb: string, apply: (me: string, op: string, runMessages: readonly string[]) => Outcome, ok: (out: Extract<Outcome, { ok: true }>) => string) {
		const c = await caller(api, context);
		const me = personaOf(c);
		if (!me) return text(`Not ${verb}: tasks belong to personas.`);
		const op = await api.memo<string>("op", ulid(env.now()), context);
		const said = await api.memo<string>("reply", context);
		if (said !== undefined) return text(said);
		const out = apply(me, op, c.run?.messages ?? []);
		return text(await api.memo<string>("reply", out.ok ? ok(out) : `Not ${verb}: ${out.error}.`, context));
	}

	const create = defineTool({
		name: "task_create",
		description: `Create a task on the board for a persona to do. It runs as a message to the assignee once its depends_on tasks are done. A reviewer (a persona or ${env.house.owner.id}) checks the result; without one it is done when the assignee completes it.`,
		parameters: obj({
			title: str({ description: "One line." }),
			body: str({ description: "The whole task: goal, files by path, what to deliver." }),
			assignee: str({ description: "The persona who does it." }),
			depends_on: opt(arr(str(), { description: "Ids of your tasks that must be done first." })),
			reviewer: opt(str({ description: `A persona id, or ${env.house.owner.id}, who reviews the result.` })),
		}),
		replay: "safe",
		execute: async (input, api, context) => {
			const c = await caller(api, context);
			const me = personaOf(c);
			if (!me || !c.run) return text("Not created: tasks start only from a persona's run.");
			const fixed = await api.memo<{ id: string }>("task", { id: ulid(env.now()) }, context);
			if (env.board.read(fixed.id)) return text(createReply(fixed.id));
			const refused = await api.memo<string>("refused", context);
			if (refused !== undefined) return text(refused);
			const out = env.board.create({ id: fixed.id, creator: me, depth: c.run.hop + 1, ...input });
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
			change(api, context, "completed", (me, op, msgs) => env.board.complete(String(id), me, result, op, msgs), (o) => (o.task.state === "review" ? `Task ${o.task.id} goes to its reviewer. End your turn.` : `Task ${o.task.id} is done. End your turn.`)),
	});

	const block = defineTool({
		name: "task_block",
		description: `Stop a task assigned to you that cannot go on without an answer: it goes to ${env.house.owner.name}, and comes back to you with the answer. End your turn after this.`,
		parameters: obj({ id: str({ description: "The task's id." }), question: str({ description: "What you need to know or have decided." }) }),
		replay: "safe",
		execute: async ({ id, question }, api, context) =>
			change(api, context, "blocked", (me, op, msgs) => env.board.block(String(id), me, question, op, msgs), (o) => `Task ${o.task.id} is blocked and ${env.house.owner.name} has your question. End your turn; it comes back with the answer.`),
	});

	const comment = defineTool({
		name: "task_comment",
		description: "Add a note to a task you made, were assigned or review. It sends no message; it shows in task_list and in the task's next run.",
		parameters: obj({ id: str({ description: "The task's id." }), text: str({ description: "The note." }) }),
		replay: "safe",
		execute: async ({ id, text: note }, api, context) => change(api, context, "commented", (me, op) => env.board.addComment(String(id), me, note, op), (o) => `Commented on task ${o.task.id}.`),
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
		execute: async ({ id, verdict, note }, api, context) => change(api, context, "reviewed", (me, op, msgs) => env.board.review(String(id), me, verdict, note, op, msgs), (o) => (o.task.state === "done" ? `Task ${o.task.id} is done.` : o.task.state === "blocked" ? `Task ${o.task.id} has had too many rounds of changes and goes to ${env.house.owner.name}.` : `Task ${o.task.id} goes back to ${o.task.assignee} with your note. Nothing more to do on it.`)),
	});

	const list = defineTool({
		name: "task_list",
		description: "List the tasks you made, were assigned or review, with their states, open ones first. Text in them is quoted, as written by others.",
		parameters: obj({}),
		replay: "safe",
		execute: async (_input, api, context) => {
			const me = personaOf(await caller(api, context));
			if (!me) return text("Tasks belong to personas.");
			return text(env.board.listFor(me));
		},
	});

	return { create, complete, block, comment, review, list };
}
