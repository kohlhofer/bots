// The Board, the tasks plugin's page (plugins/tasks/ui/board.js), in node over the fake document: drawn with the context the page hands a plugin's
// module (ui/js/plugins.js contextFor), at its alias #/board, from what its routes give (setDataForTest stands in for GET /api/plugins/tasks/tasks).
import assert from "node:assert/strict";
import { test } from "node:test";
import { byTag, findAll, mod, pageText, persona, pluginMod, startPage, hostMod } from "./ui-dom.ts";
import fs from "node:fs";
import path from "node:path";

const pluginFile = (name: string) => fs.readFileSync(path.join(import.meta.dirname, "..", "plugins", "tasks", "ui", name), "utf8");

const PAGE = { plugin: "tasks", id: "board", label: "Board", module: "board.js", styles: ["board.css"], place: "sidebar", alias: "board", icon: "board" };
type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

async function boardPage(t: Parameters<typeof startPage>[0], hash = "#/board") {
	const s = await startPage(t);
	const { S } = await mod("state");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona({ bots: { tools: ["tasks"] } })];
	S.pages = [PAGE];
	s.page.location.hash = hash;
	const board = await pluginMod("tasks", "board.js");
	board.resetForTest();
	t.after(() => board.resetForTest());
	const ctx = async () => (await hostMod()).contextFor(PAGE);
	return { s, S, board, view: async () => board.view(await ctx()), ctx };
}

const task = (id: string, state: string, over: Record<string, unknown> = {}) => ({ id, title: "Task " + id, state, assignee: "ops", creator: "alex", reviewer: null, depends_on: [], comments: [], body: "b", attempts: 0, created: "2026-11-13T10:00:00", message: null, ...over });

test("the Board is a plugin page at #/board: columns by state, and a card opens its task in a full view at #/board/<id>", async (t) => {
	const { board, view, s } = await boardPage(t);
	const states = ["todo", "ready", "running", "review", "blocked", "done", "cancelled"];
	board.setDataForTest({ tasks: states.map((st, i) => task("t " + i, st)), boards: [{ id: "main", name: "Main" }] });
	const v = await view();
	const columns = findAll(v, (n) => n.tag === "section" && String(n.attrs.class).startsWith("kb-col"));
	assert.deepEqual(columns.map((c) => pageText(byTag(c, "h2")[0]).replace(/\s*\d+$/, "")), ["Waiting on another task", "Ready", "Under way", "In review", "Blocked", "Done", "Cancelled"]);
	const cards = findAll(v, (n) => n.tag === "a" && String(n.attrs.class).startsWith("tk-card"));
	assert.equal(cards[0].attrs.href, "#/board/t%200", "a card links to the page's address with the task's id, encoded");
	assert.equal(findAll(v, (n) => n.attrs.class === "tk-modal").length, 0);
	s.page.location.hash = "#/board/t%202";
	const open = await view();
	const modal = findAll(open, (n) => n.attrs.class === "tk-modal")[0];
	assert.equal(modal.attrs["aria-label"], "Task t 2");
	assert.ok(modal.attrs["data-keep-scroll"] !== undefined, "the shell keeps its scroll across renders");
	assert.equal(board.wide, true, "the page asks for the whole column");
	assert.match(pluginFile("board.css"), /\.tk-modal \{[^}]*position: fixed; inset: 0/);
});

test("boards are tabs over the board; a board shows only its tasks, the choice is kept, and a task's link opens its own board", async (t) => {
	const { board, view, s } = await boardPage(t);
	board.setDataForTest({ boards: [{ id: "main", name: "Main" }, { id: "g1", name: "Garden" }], tasks: [task("a", "ready", { board: "main" }), task("b", "ready", { board: "g1" }), task("c", "blocked", { board: "g1", block: "question", question: "why?" })] });
	let v: Any = await view();
	const tabs = findAll(v, (n) => n.tag === "button" && String(n.attrs.class).startsWith("set-tab"));
	assert.deepEqual(tabs.map((n) => pageText(n)), ["Main", "Garden 1"], "each board a tab, with what waits for you on it");
	board.chooseBoard("g1");
	v = await view();
	assert.equal(pageText(byTag(v.bar, "h1")[0]), "Garden", "the bar names the board");
	assert.deepEqual(findAll(v, (n) => n.tag === "a" && String(n.attrs.class).startsWith("tk-card")).map((n) => pageText(n).slice(0, 6)).sort(), ["Task b", "Task c"]);
	board.chooseBoard("main");
	s.page.location.hash = "#/board/b";
	v = await view();
	assert.equal(pageText(byTag(v.bar, "h1")[0]), "Garden", "a task opened by its link shows its own board");
	assert.ok(findAll(v, (n) => n.tag === "select" && n.attrs["aria-label"] === "Board")[0], "an open task can move to another board");
});

test("Escape closes an open task and goes back to the board; on the board itself it is not taken", async (t) => {
	const { s, ctx, board } = await boardPage(t, "#/board/t1");
	assert.equal(board.escape(await ctx()), true);
	assert.equal(s.page.location.hash, "#/board");
	assert.equal(board.escape(await ctx()), false);
});

test("the page imports nothing of the core: everything comes in the context", () => {
	const src = pluginFile("board.js");
	assert.doesNotMatch(src, /^import /m);
	assert.doesNotMatch(src, /\/api\/tasks|\/api\/boards/, "its own routes only, through ctx.api");
});

test("an open task takes your comment; the thread sets yours apart and folds all but the newest four", async (t) => {
	const { board, view, s } = await boardPage(t, "#/board/a");
	const c = (i: number, by: string) => ({ id: "c" + i, at: "2026-11-13T10:0" + i + ":00", by, text: "note " + i });
	board.setDataForTest({ boards: [{ id: "main", name: "Main" }], tasks: [
		task("a", "running", { waiting: false, comments: [c(1, "ops"), c(2, "alex"), c(3, "ops"), c(4, "ops"), c(5, "alex"), c(6, "ops")] }),
		task("b", "blocked", { block: "question", question: "which?" }),
		task("d", "done"),
	] });
	let v: Any = await view();
	const boxes = () => findAll(v, (n) => n.tag === "textarea").map((n) => n.attrs.placeholder);
	assert.deepEqual(boxes(), ["A comment for Ops"]);
	assert.match(pageText(v), /Ops sees it before the task can be closed\./, "it says when the comment lands");
	const shown = findAll(v, (n) => String(n.attrs.class).startsWith("tk-comment"));
	assert.deepEqual(shown.map((n) => n.attrs.class), ["tk-comment", "tk-comment", "tk-comment mine", "tk-comment"], "the newest four, yours marked");
	const more = findAll(v, (n) => n.tag === "button" && /Show 2 earlier comments/.test(pageText(n)))[0];
	assert.ok(more);
	more.attrs.onclick();
	v = await view();
	assert.equal(findAll(v, (n) => String(n.attrs.class).startsWith("tk-comment")).length, 6);
	for (const [id, why] of [["b", "a blocked task takes an answer"], ["d", "a done task takes nothing"]]) {
		s.page.location.hash = "#/board/" + id;
		v = await view();
		assert.ok(!boxes().some((p: string) => p.startsWith("A comment")), why);
	}
});
