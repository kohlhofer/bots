// The tasks plugin's sections, as declarative views (docs/plugins.md, Declarative pages): on Home, the tasks waiting on the owner; in a
// persona's chat, that persona's open tasks. The core draws them with its own components; each answers null when it has nothing to show, so
// the section takes no room, and each task links to the Board's view of it. Read again on the plugin's `changed` event.
import type { PluginView, ViewChild, ViewRequest } from "../../src/plugin-api.ts";
/** What a view reads of a task (board.ts's Task has more): kept apart so the page's tests import no board code. */
export type Task = { id: string; title: string; state: string; assignee: string; reviewer?: string | null; message?: string | null; question?: string | null; block?: string | null };

const SHOWN = 5;
const WORDS: Record<string, string> = { todo: "waits on another task", ready: "ready", running: "under way", review: "in review", blocked: "blocked" };

const open = (t: Task) => t.state !== "done" && t.state !== "cancelled";
const href = (t: Task) => "#/board/" + encodeURIComponent(t.id);
const more = (n: number): ViewChild[] => (n > SHOWN ? [{ c: "Link", label: `and ${n - SHOWN} more on the Board`, href: "#/board" }] : []);

/** What the house gives the views: the board's tasks, who the owner is, and a persona's name as the page shows it. */
export type ViewHost = { tasks(): Task[]; owner: string; name(id: string): string };

/** What a blocked task's one press does, by why it is blocked (the Board has the rest): a question takes an answer, the others go again. */
const AGAIN: Record<string, string> = { dependency: "Go without it", attempts: "Try again", stopped: "Try again" };
const answerFor = (h: ViewHost, t: Task): ViewChild[] =>
	t.state !== "blocked" ? []
	: t.block === "question" ? [{ c: "Reply", label: "Answer", action: "answer", args: { id: t.id }, placeholder: `Your answer to ${h.name(t.assignee)}` }]
	: AGAIN[t.block ?? ""] ? [{ c: "Button", label: AGAIN[t.block!], action: "answer", args: { id: t.id } }]
	: [];

/** Home: a blocked task, or one in review that is the owner's to decide, each with the persona it is with and, when one line settles it, that line. */
export function homeView(h: ViewHost): PluginView {
	const waiting = h.tasks().filter((t) => t.state === "blocked" || (t.state === "review" && (t.reviewer === h.owner || !t.message)));
	if (!waiting.length) return null;
	return {
		c: "Card",
		children: [
			...waiting.slice(0, SHOWN).flatMap((t): ViewChild[] => [
				{
					c: "EntityList",
					items: [{
						c: "Item",
						title: t.title,
						meta: h.name(t.assignee) + " · " + (t.state === "blocked" ? "Blocked: " + (t.question || "it needs you") : "Its result waits for your review"),
						href: href(t),
						persona: t.assignee,
					}],
				},
				...answerFor(h, t),
			]),
			...more(waiting.length),
		],
	};
}

/** A persona's chat: the open tasks it works on or reviews. */
export function chatView(h: ViewHost, req: ViewRequest): PluginView {
	const id = req.persona;
	if (!id) return null;
	const mine = h.tasks().filter((t) => open(t) && (t.assignee === id || t.reviewer === id));
	if (!mine.length) return null;
	return {
		c: "Card",
		children: [
			{ c: "EntityList", items: mine.slice(0, SHOWN).map((t) => ({ c: "Item" as const, title: t.title, meta: (t.reviewer === id && t.assignee !== id ? "to review, " : "") + WORDS[t.state], href: href(t) })) },
			...more(mine.length),
		],
	};
}
