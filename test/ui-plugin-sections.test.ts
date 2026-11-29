// A plugin's sections (a page placed "home" or "chat", plugins.js pluginSections): drawn on Home after what needs you and in a persona's chat above
// the thread, with ctx.persona there, only when the module has something to show, and never listed in the sidebar. The tasks plugin's are the case.
import assert from "node:assert/strict";
import { test } from "node:test";
import { findAll, loadMain, mod, pageText, persona, pluginMod, settle, startPage } from "./ui-dom.ts";

const PAGES = [
	{ plugin: "tasks", id: "board", label: "Board", module: "board.js", styles: [], place: "sidebar", alias: "board", icon: "board" },
	{ plugin: "tasks", id: "home", label: "Tasks", module: "sections.js", styles: [], place: "home" },
	{ plugin: "tasks", id: "chat", label: "Open tasks", module: "sections.js", styles: ["sections.css"], place: "chat" },
];
const task = (id: string, state: string, over: Record<string, unknown> = {}) => ({ id, title: "Task " + id, state, assignee: "ops", creator: "alex", reviewer: null, message: null, question: null, ...over });

async function shell(t: Parameters<typeof startPage>[0], tasks: unknown[]) {
	const started = await startPage(t);
	const root = started.page.mountRoot();
	await loadMain();
	(await mod("net")).setToken("t");
	const { S } = await mod("state");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona(), persona({ id: "news", name: "News" })];
	S.status = { running: [], pending: [], model: "ok" };
	S.pages = PAGES;
	const sections = await pluginMod("tasks", "sections.js");
	sections.resetForTest();
	t.after(() => sections.resetForTest());
	const plugins = await mod("plugins");
	plugins.setImporter(async () => sections);
	t.after(() => plugins.resetForTest());
	let reads = 0;
	started.page.on("GET", "/api/plugins/tasks/tasks", () => (reads++, { tasks, boards: [] }));
	// What a chat loads besides: nothing of interest here.
	started.page.on("GET", /^\/api\/(personas\/[^/]+\/sessions|feedback|outcomes)/, () => ({ sessions: [], feedback: [], weeks: [] }));
	started.page.on("POST", /^\/api\/personas\/[^/]+\/read$/, () => ({ ok: true }));
	const section = (label: string) => findAll(root, (n) => n.tag === "section" && n.attrs["aria-label"] === label)[0];
	return { ...started, root, S, section, reads: () => reads, text: () => pageText(root).replace(/\s+/g, " ") };
}

test("Home shows the tasks waiting on you under the page's label, linked to the Board; the sections are not sidebar entries", async (t) => {
	const s = await shell(t, [task("a", "blocked", { question: "which repo?" }), task("b", "review", { reviewer: "alex", message: "m1" }), task("c", "running"), task("d", "review", { reviewer: "news", message: "m2" })]);
	await s.page.go("#/");
	await settle(6);
	const home = s.section("Tasks");
	assert.ok(home, s.text().slice(0, 400));
	assert.deepEqual(findAll(home, (n) => n.tag === "a" && String(n.attrs.class).startsWith("item")).map((n) => n.attrs.href), ["#/board/a", "#/board/b"], "only what waits on you");
	assert.match(pageText(home), /Blocked: which repo\?/);
	assert.doesNotMatch(s.text(), /Nothing needs you/, "a section with something in it is something that needs you");
	const side = findAll(s.root, (n) => n.tag === "a" && /^#\/(plugin\/tasks|board)/.test(String(n.attrs.href)) && !String(n.attrs.class).startsWith("item")).map((n) => n.attrs.href);
	assert.deepEqual(side, ["#/board"], "the Board is the plugin's one sidebar entry");
	assert.ok(s.reads() >= 1, "opening Home loads the section");
});

test("a persona's chat shows its open tasks, assigned or to review, and a persona with none shows no section", async (t) => {
	const s = await shell(t, [task("a", "ready"), task("b", "done"), task("c", "review", { assignee: "news", reviewer: "ops" })]);
	await s.page.go("#/p/ops");
	await settle(6);
	const chat = s.section("Open tasks");
	assert.ok(chat, s.text().slice(0, 400));
	assert.deepEqual(findAll(chat, (n) => n.tag === "a").map((n) => n.attrs.href), ["#/board/a", "#/board/c"]);
	assert.match(pageText(chat), /to review, in review/);
	await s.page.go("#/p/news");
	await settle(6);
	assert.ok(s.section("Open tasks"), "news has c");
	s.S.personas = [...s.S.personas, persona({ id: "idle", name: "Idle" })];
	await s.page.go("#/p/idle");
	await settle(6);
	assert.equal(s.section("Open tasks"), undefined);
});

test("with nothing waiting, Home draws no section for the plugin", async (t) => {
	const s = await shell(t, [task("a", "ready")]);
	await s.page.go("#/");
	await settle(6);
	assert.equal(s.section("Tasks"), undefined);
	assert.match(s.text(), /Nothing needs you right now/);
});
