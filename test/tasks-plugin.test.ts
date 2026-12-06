// The tasks plugin (plugins/tasks): the switch for the core's task engine. Off, a persona holding `tasks` gets no task tools, the sweep
// dispatches nothing and the routes say it is off; a house that had tasks keeps it on with nothing in bots.yaml; an installed copy names a
// shipped plugin through `current`, so an update does not lose it.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { keptOn, loadPlugins, pluginSpecs } from "../src/plugin.ts";
import { specFor, stableDir } from "../src/plugin-folder.ts";
import { realOr } from "../src/shell-box.ts";
import { listen } from "../src/web.ts";
import { boardIn, LOCAL_TOOLS, makeHouse, openRuntime, persona, TASKS_DIR } from "./helpers.ts";

const TASKER = persona("Tasker.", "  tools: [tasks]\n");

/** Whether the tasks plugin loaded. */
const tasksOn = (plugins: { readonly report: readonly { readonly state: string; readonly path?: string }[] }): boolean => plugins.report.some((r) => r.state === "loaded" && r.path !== undefined && realOr(r.path) === realOr(TASKS_DIR));

test("a house with a task in runs/tasks/ keeps the plugin on with nothing in bots.yaml; plugins_off still turns it off", () => {
	const house = makeHouse({ ops: TASKER });
	assert.deepEqual(keptOn({ house: house.root }), [], "a new house: off");
	assert.ok(!pluginSpecs({ house: house.root }).includes(TASKS_DIR));
	fs.mkdirSync(path.join(house.root, "runs", "tasks"), { recursive: true });
	fs.writeFileSync(path.join(house.root, "runs", "tasks", "AAA.json"), "{}");
	assert.deepEqual(keptOn({ house: house.root }), [TASKS_DIR]);
	assert.ok(pluginSpecs({ house: house.root }).includes(TASKS_DIR));
	assert.ok(!pluginSpecs({ house: house.root, pluginsOff: [TASKS_DIR] }).includes(TASKS_DIR));
	assert.equal(pluginSpecs({ house: house.root, plugins: [TASKS_DIR] }).filter((d) => d === TASKS_DIR).length, 1, "listed and kept loads once");
});

test("not loaded: a persona that names tasks gets no task tools and is told it is not installed, nothing is dispatched, and its routes are not there", async () => {
	const house = makeHouse({ ops: TASKER });
	const { rt } = await openRuntime(house, [], { plugins: await loadPlugins([LOCAL_TOOLS], house.root) });
	assert.equal(tasksOn(rt.plugins), false);
	const tools = (rt as unknown as { tools: { toolNames(c: object, p: unknown): string[] } }).tools;
	const ops = rt.personas.personas.get("ops")!;
	assert.ok(tools.toolNames({ kind: "persona", persona: "ops" }, ops).every((n) => !n.startsWith("task_")), "no task tools");
	assert.ok(ops.warnings.some((w) => /tasks is not installed/.test(w)), ops.warnings.join("; "));
	assert.equal(rt.houses.retries(["task-AAA-1"]), undefined, "no plugin claims a task's run");
	const port = await new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});
	const web = await listen({ ...rt.config, port }, "tok");
	web.attach(rt);
	try {
		const call = (route: string) => fetch(`http://127.0.0.1:${port}${route}`, { headers: { host: `127.0.0.1:${port}`, authorization: "Bearer tok" } });
		assert.equal((await call("/api/plugins/tasks/tasks")).status, 404);
		const personas = (await (await call("/api/personas")).json()) as { pages: { plugin: string }[] };
		assert.ok(!personas.pages.some((p) => p.plugin === "tasks"), "no Board in the sidebar");
	} finally {
		await web.close();
		await rt.close();
	}
});

test("loaded: the opt-in tasks gives the eight tools, the Board is a sidebar page at #/board with a badge, and the routes answer", async () => {
	const house = makeHouse({ ops: TASKER });
	const plugins = await loadPlugins([TASKS_DIR], house.root);
	assert.equal(plugins[0].state, "loaded");
	const { rt } = await openRuntime(house, [], { plugins });
	assert.ok(tasksOn(rt.plugins));
	const report = rt.plugins.report.find((r) => r.name === "tasks")!;
	assert.deepEqual(report.tools.find((t) => t.name === "tasks")?.gives, ["task_create", "task_complete", "task_wait", "task_block", "task_comment", "task_review", "task_reopen", "task_list"]);
	assert.ok(report.tools.filter((t) => t.in === "tasks").length === 8, "its eight tools come with the opt-in");
	const card = (rt.settingsSetup() as unknown as { plugins: { items: { name: string; tools: { name: string; gives?: string[]; in?: string }[] }[] } }).plugins.items.find((i) => i.name === "tasks")!;
	assert.deepEqual(card.tools.filter((t) => t.gives).map((t) => t.name), ["tasks"], "the Settings card shows the opt-in as one switch");
	assert.equal(card.tools.filter((t) => t.in === "tasks").length, 8);
	const port = await new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});
	const web = await listen({ ...rt.config, port }, "tok");
	web.attach(rt);
	try {
		const call = (route: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${route}`, { ...init, headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", authorization: "Bearer tok" } });
		const made = await call("/api/plugins/tasks/tasks", { method: "POST", body: JSON.stringify({ title: "t", body: "b", assignee: "ops", reviewer: house.owner.id }) });
		assert.equal(made.status, 201);
		const id = ((await made.json()) as { id: string }).id;
		boardIn(rt).pass();
		assert.ok(boardIn(rt).complete(id, "ops", "done", "o", [boardIn(rt).read(id)!.message!]).ok);
		const pages = ((await (await call("/api/personas")).json()) as { pages: { plugin: string; id: string; alias?: string; icon?: string; badge?: number }[] }).pages;
		assert.deepEqual(pages.find((p) => p.plugin === "tasks"), { plugin: "tasks", id: "board", label: "Board", module: "board.js", styles: ["board.css"], place: "sidebar", alias: "board", icon: "board", badge: 1 });
		assert.equal((await call("/ui/plugins/tasks/board.js")).status, 200, "the page's module is served");
	} finally {
		await web.close();
		await rt.close();
	}
});

test("naming one of the opt-in's tools alone is refused: tasks gives them", async () => {
	const house = makeHouse({ ops: TASKER, lone: persona("Lone.", "  tools: [task_list]\n") });
	const { rt } = await openRuntime(house, [], { plugins: await loadPlugins([TASKS_DIR], house.root) });
	assert.match(rt.personas.errors.get("lone") ?? "", /task_list comes with tasks; name tasks instead/);
	await rt.close();
});

test("an installed copy's shipped plugin is named through current, so an update keeps it", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "bots-stable-"));
	try {
		fs.mkdirSync(path.join(root, "versions", "v1.2.0", "plugins", "tasks"), { recursive: true });
		fs.symlinkSync("versions/v1.2.0", path.join(root, "current"));
		const dir = path.join(fs.realpathSync(root), "versions", "v1.2.0", "plugins", "tasks");
		assert.equal(stableDir(dir), path.join(fs.realpathSync(root), "current", "plugins", "tasks"));
		assert.equal(specFor("repo", "tasks", dir, "/nobody"), path.join(fs.realpathSync(root), "current", "plugins", "tasks"));
		assert.equal(stableDir("/src/bots/plugins/tasks"), "/src/bots/plugins/tasks", "a clone as it is");
		fs.mkdirSync(path.join(root, "versions", "v1.1.0", "plugins"), { recursive: true });
		const old = path.join(fs.realpathSync(root), "versions", "v1.1.0", "plugins");
		assert.equal(stableDir(old), old, "a version current does not point at stays as it is");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
