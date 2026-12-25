// The plugin loader and installer, and bots.yaml's plugins: key. No runtime here: the wiring is tested in test/plugin-tools.test.ts.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { declarationWords, installPlugins, loadPlugins, pluginEnv, pluginNotices, startRefusal, unloadedRefusal, type Reserved } from "../src/plugin.ts";
import { clearPluginPaths, setPluginPaths, shellBox, shellPathProblem } from "../src/shell-box.ts";
import { reservedNames } from "../src/tools/index.ts";
import { makeHouse, persona } from "./helpers.ts";

const FIXTURES = path.join(import.meta.dirname, "fixtures", "plugins");
const fixture = (name: string) => path.join(FIXTURES, name);
const MOON = path.join(import.meta.dirname, "..", "plugins", "moon");
const NONE: Reserved = { names: new Set(["shell", "bots_send"]), prefixes: ["bots_"] };

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "pibots-plugin-"));

/** Loads these folders in a scratch house and installs them. */
async function install(specs: string[], reserved: Reserved = NONE, house = makeHouse({})) {
	const loads = await loadPlugins(specs, house.root);
	const env = pluginEnv(house, () => {}, Date.now);
	return { loads, got: installPlugins(loads, env, reserved) };
}

// --- bots.yaml's plugins: key

function config(yaml: string, env: Record<string, string> = {}) {
	const house = makeHouse({}, yaml);
	return loadConfig(house.root, env);
}

test("plugins: absent is undefined, an empty list is an empty list, and paths are made absolute", () => {
	assert.equal(config("").plugins, undefined);
	assert.equal(config("plugins:\n").plugins, undefined);
	assert.deepEqual(config("plugins: []\n").plugins, []);
	const house = makeHouse({}, "plugins:\n  - ~/code/p\n  - ./plugins/q\n  - ../elsewhere\n  - /abs/r\n");
	const c = loadConfig(house.root, { HOME: "/home/x" });
	assert.deepEqual(c.plugins, ["/home/x/code/p", path.join(house.root, "plugins", "q"), path.resolve(house.root, "..", "elsewhere"), "/abs/r"]);
});

test("plugins: a mapping, a number, a name that is not a path and a repeat fail the load", () => {
	assert.throws(() => config("plugins:\n  a: 1\n"), /plugins must be a list of folders/);
	assert.throws(() => config("plugins: 3\n"), /plugins must be a list of folders/);
	assert.throws(() => config("plugins:\n  - some-package\n"), /is not a folder path/);
	assert.throws(() => config("plugins:\n  - /a/b\n  - /a/b/../b\n"), /plugins names \/a\/b twice/);
	assert.throws(() => config("plugins:\n  - ./x\n  - ./x\n"), /twice/);
});

// --- loading

test("a plugin folder loads by its path and says what it gives", async () => {
	const { loads, got } = await install([MOON]);
	assert.equal(loads[0].state, "loaded");
	assert.equal(got.report[0].name, "moon");
	assert.equal(got.report[0].state, "loaded");
	assert.deepEqual(got.report[0].tools.map((t) => [t.name, t.effect, t.taints, t.workers]), [["moon_phase", "read", false, true]]);
	assert.equal(got.catalog.get("moon_phase")?.guide, "moon_phase(date?): the moon's phase on a date, worked out here.");
});

test("a module with no default export, with an empty one, or with a syntax error is told so, and a syntax error keeps its file and line", async () => {
	const dir = tmp();
	const put = (name: string, code: string) => {
		fs.mkdirSync(path.join(dir, name));
		fs.writeFileSync(path.join(dir, name, "index.ts"), code);
		return path.join(dir, name);
	};
	const typesOnly = put("types-only", 'import type { Plugin } from "bots-plugin";\nconst plugin: Plugin = { name: "mine", tools: () => [] };\n');
	const empty = put("empty", "export default {};\n");
	const named = put("named", 'export default { name: "Bad Name", tools: () => [] };\n');
	const syntax = put("syntax", "export const a = 1;\nexport default {{;\n");
	const loads = await loadPlugins([typesOnly, empty, named, syntax], makeHouse({}).root);
	assert.deepEqual(loads.map((l) => l.state), ["refused", "refused", "refused", "failed"]);
	assert.equal(loads[0].error, "its default export is not a plugin: export default { name, tools }");
	assert.equal(loads[1].error, "its default export is not a plugin: export default { name, tools }");
	assert.match(loads[2].error!, /^its name must be a-z/);
	assert.match(loads[3].error!, /index\.ts:2: /, loads[3].error);
});

test("plugins/moon copied to a folder outside the repo, with nothing installed beside it, loads and works", async () => {
	const dir = tmp();
	fs.cpSync(MOON, path.join(dir, "moon"), { recursive: true });
	assert.ok(path.relative(path.join(import.meta.dirname, ".."), dir).startsWith(".."), "a folder outside the repo: no package resolves from it");
	const { loads, got } = await install([path.join(dir, "moon")], reservedNames([]));
	assert.deepEqual(loads.map((l) => [l.state, l.error]), [["loaded", undefined]]);
	assert.deepEqual(got.report.map((r) => [r.name, r.state, r.tools.map((t) => t.name)]), [["moon", "loaded", ["moon_phase"]]]);
	const run = got.tools[0].tool.execute as (args: object, api: unknown, ctx: unknown) => Promise<{ output: { text: string }[]; isError?: boolean }>;
	assert.match((await run({ date: "2000-01-06" }, {}, {})).output[0].text, /^2000-01-06: new moon/);
	const bad = await run({ date: "soon" }, {}, {});
	assert.equal(bad.isError, true);
});

test("a path that is not there, a module that throws and one with no plugin in it each fail on their own", async () => {
	const missing = path.join(tmp(), "nope");
	const loads = await loadPlugins([missing, fixture("throws"), fixture("noexport"), MOON], makeHouse({}).root);
	assert.deepEqual(loads.map((l) => l.state), ["failed", "failed", "refused", "loaded"]);
	assert.match(loads[0].error!, /not found/);
	assert.match(loads[1].error!, /boom/);
	assert.match(loads[2].error!, /default export is not a plugin/);
});

test("a plugin outside the repo that never finishes loading fails after its timeout, and the others still load", async () => {
	const dir = tmp();
	fs.mkdirSync(path.join(dir, "hangs"));
	fs.copyFileSync(path.join(fixture("hangs"), "index.ts"), path.join(dir, "hangs", "index.ts"));
	const loads = await loadPlugins([path.join(dir, "hangs"), MOON], makeHouse({}).root, { timeoutMs: 200 });
	assert.equal(loads[0].state, "failed");
	assert.match(loads[0].error!, /did not load within 200 ms/);
	assert.equal(loads[1].state, "loaded");
});

test("a file plugin needs a .ts, .js or .mjs name, and a folder needs an index", async () => {
	const dir = tmp();
	fs.writeFileSync(path.join(dir, "p.txt"), "x");
	fs.mkdirSync(path.join(dir, "empty"));
	fs.writeFileSync(path.join(dir, "ok.mjs"), "export default { name: 'ok', tools: () => [] };");
	const loads = await loadPlugins([path.join(dir, "p.txt"), path.join(dir, "empty"), path.join(dir, "ok.mjs")], makeHouse({}).root);
	assert.deepEqual(loads.map((l) => l.state), ["failed", "failed", "loaded"]);
	assert.match(loads[0].error!, /not a \.ts, \.js or \.mjs file/);
	assert.match(loads[1].error!, /no index\.ts or index\.js/);
});

test("inside the house only <house>/plugins/ is accepted", async () => {
	const house = makeHouse({});
	const code = "export default { name: 'inside', tools: () => [] };";
	for (const d of ["plugins/p", "work/p", "personas/p", "builds/p"]) {
		fs.mkdirSync(path.join(house.root, d), { recursive: true });
		fs.writeFileSync(path.join(house.root, d, "index.js"), code);
	}
	const loads = await loadPlugins(["plugins/p", "work/p", "personas/p", "builds/p"].map((d) => path.join(house.root, d)), house.root);
	assert.deepEqual(loads.map((l) => l.state), ["loaded", "refused", "refused", "refused"]);
	assert.match(loads[1].error!, /must be under .*plugins/);
});

test("a plugin whose folder overlaps a persona's shell write path is refused before it is imported, in either direction", async () => {
	const base = tmp();
	const marker = path.join(base, "ran");
	const make = (d: string) => {
		fs.mkdirSync(path.join(base, d), { recursive: true });
		fs.writeFileSync(path.join(base, d, "index.js"), `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(marker)}, "x"); export default { name: "p", tools: () => [] };`);
	};
	for (const d of ["inside/deeper", "holds", "clear"]) make(d);
	// The shell may write the folder the plugin is in, a folder inside the plugin, and a folder elsewhere.
	const shell = (w: string) => persona("Shell.", `  tools: [shell]\n  shell:\n    write: [${JSON.stringify(w)}]\n`);
	const house = makeHouse({ a: shell(path.join(base, "inside")), b: shell(path.join(base, "holds", "sub")) });
	fs.mkdirSync(path.join(base, "holds", "sub"));
	const loads = await loadPlugins([path.join(base, "inside", "deeper"), path.join(base, "holds"), path.join(base, "clear")], house.root);
	assert.deepEqual(loads.map((l) => l.state), ["refused", "refused", "loaded"]);
	assert.match(loads[0].error!, /a persona's shell can write there/);
	assert.match(loads[1].error!, /a persona's shell can write there/);
	// Only the clear one ran its top level.
	assert.equal(fs.readFileSync(marker, "utf8"), "x");
});

test("a plugin whose entry file is a link into a folder a persona's shell can write is refused before it is imported, and one whose folder holds the house is refused", async () => {
	const base = fs.realpathSync(tmp());
	const marker = path.join(base, "ran");
	const code = `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(marker)}, "x"); export default { name: "p", tools: () => [] };`;
	for (const d of ["writable", "elsewhere", "bad", "good", "holder/house"]) fs.mkdirSync(path.join(base, d), { recursive: true });
	fs.writeFileSync(path.join(base, "writable", "real.js"), code);
	fs.writeFileSync(path.join(base, "elsewhere", "real.js"), code);
	fs.symlinkSync(path.join(base, "writable", "real.js"), path.join(base, "bad", "index.js"));
	fs.symlinkSync(path.join(base, "elsewhere", "real.js"), path.join(base, "good", "index.js"));
	fs.writeFileSync(path.join(base, "holder", "index.js"), code);
	const house = makeHouse({ a: persona("Shell.", `  tools: [shell]\n  shell:\n    write: [${JSON.stringify(path.join(base, "writable"))}]\n`) });
	const loads = await loadPlugins([path.join(base, "bad"), path.join(base, "good")], house.root);
	assert.deepEqual(loads.map((l) => l.state), ["refused", "loaded"]);
	assert.match(loads[0].error!, /a persona's shell can write there/);
	assert.equal(loads[1].entry, path.join(base, "elsewhere", "real.js"));
	assert.equal(fs.readFileSync(marker, "utf8"), "x", "only the good one ran");
	const holds = await loadPlugins([path.join(base, "holder")], path.join(base, "holder", "house"));
	assert.equal(holds[0].state, "refused");
	assert.match(holds[0].error!, /a plugin folder may not hold the house/);
	assert.equal(fs.readFileSync(marker, "utf8"), "x", "it was not imported");
});

test("a linked entry is place-checked as its folder: a folder holding a persona's write folder, and one holding the house, are refused before import", async () => {
	const base = fs.realpathSync(tmp());
	const marker = path.join(base, "ran");
	const code = `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(marker)}, "x"); export default { name: "p", tools: () => [] };`;
	for (const d of ["plug", "holder/house", "holder/plug2", "elsewhere/proj"]) fs.mkdirSync(path.join(base, d), { recursive: true });
	// The entry's folder is `elsewhere`, which holds the persona's write folder `elsewhere/proj`.
	fs.writeFileSync(path.join(base, "elsewhere", "real.js"), code);
	fs.symlinkSync(path.join(base, "elsewhere", "real.js"), path.join(base, "plug", "index.js"));
	// The entry's folder is `holder`, which holds the house.
	fs.writeFileSync(path.join(base, "holder", "real.js"), code);
	fs.symlinkSync(path.join(base, "holder", "real.js"), path.join(base, "holder", "plug2", "index.js"));
	const house = makeHouse({ a: persona("Shell.", `  tools: [shell]\n  shell:\n    write: [${JSON.stringify(path.join(base, "elsewhere", "proj"))}]\n`) });
	const writeHit = await loadPlugins([path.join(base, "plug")], house.root);
	assert.equal(writeHit[0].state, "refused");
	assert.match(writeHit[0].error!, /a persona's shell can write there/);
	const holdsHouse = await loadPlugins([path.join(base, "holder", "plug2")], path.join(base, "holder", "house"));
	assert.equal(holdsHouse[0].state, "refused");
	assert.match(holdsHouse[0].error!, /may not hold the house/);
	assert.ok(!fs.existsSync(marker), "neither was imported");
});

test("replay: safe is refused on a tool whose effect is write or undeclared, and allowed on a read", async () => {
	const dir = tmp();
	const put = (name: string, effect: string, replay: string) => {
		fs.mkdirSync(path.join(dir, name));
		fs.writeFileSync(path.join(dir, name, "index.js"), `export default { name: ${JSON.stringify(name)}, tools: () => [{ tool: { name: "t_${name}", description: "d", parameters: { type: "object" }, replay: ${JSON.stringify(replay)}, execute: async () => ({ output: [] }) }, guide: "g", label: "L", line: "l"${effect ? `, effect: ${JSON.stringify(effect)}` : ""} }] };`);
		return path.join(dir, name);
	};
	const { got } = await install([put("w", "write", "safe"), put("u", "", "safe"), put("r", "read", "safe"), put("wu", "write", "unsafe")]);
	assert.deepEqual(got.report.map((r) => r.state), ["refused", "refused", "loaded", "loaded"]);
	assert.match(got.report[0].error!, /^t_w: replay safe is only for a tool whose effect is read: a crash mid-call would repeat an outside write/);
	assert.match(got.report[1].error!, /^t_u: replay safe is only for a tool whose effect is read/);
});

// --- installing

test("a tool that takes a core name or an MCP server's prefix is left out alone, and the plugin's other tools stay", async () => {
	const { got } = await install([fixture("collide-core"), fixture("collide-prefix")], { names: new Set(["shell"]), prefixes: ["bots_", "srv_"] });
	assert.equal(got.report[0].state, "loaded");
	assert.deepEqual(got.report[0].tools.map((t) => t.name), ["fine_tool"]);
	assert.deepEqual(got.report[0].skipped.map((s) => s.name), ["shell"]);
	assert.deepEqual(got.report[1].skipped.map((s) => s.name), ["bots_x"]);
	assert.deepEqual([...got.catalog.keys()], ["fine_tool"]);
	const { got: viaServer } = await install([fixture("reader")], { names: new Set(), prefixes: ["reader_"] });
	assert.deepEqual(viaServer.report[0].skipped.map((s) => s.name), ["reader_tool"]);
	assert.equal(viaServer.catalog.size, 0);
});

test("an mcp.json server whose name has a dot reaches the model sanitised, and a plugin tool with that prefix is left out too", async () => {
	const { got } = await install([fixture("dotted")], reservedNames(["a.b"]));
	assert.deepEqual(got.report[0].skipped.map((s) => s.name), ["a_b_tool"]);
	assert.equal(got.catalog.size, 0);
	const { got: other } = await install([fixture("dotted")], reservedNames(["a-b"]));
	assert.equal(other.catalog.size, 1, "a hyphen stays a hyphen: another prefix");
});

test("the first plugin to name a tool keeps it, and a second plugin with the same name is refused whole", async () => {
	const { got } = await install([fixture("dup-a"), fixture("dup-b"), fixture("dup-name")]);
	assert.deepEqual([...got.catalog].map(([n, d]) => [n, d.plugin]), [["same_tool", "dup-a"], ["other_tool", "dup-b"]]);
	assert.deepEqual(got.report[1].skipped.map((s) => s.name), ["same_tool"]);
	assert.equal(got.report[2].state, "refused");
	assert.match(got.report[2].error!, /another plugin is called dup-a/);
});

test("what a tool does not declare is read as the worst: it acts outside the house and brings in outside text, and no worker has it", async () => {
	const { got } = await install([fixture("undeclared"), fixture("writer"), fixture("reader")]);
	const d = (n: string) => got.catalog.get(n)!;
	assert.deepEqual([d("undeclared_tool").effect, d("undeclared_tool").taints, d("undeclared_tool").workers], ["write", true, false]);
	assert.deepEqual([d("writer_tool").effect, d("writer_tool").taints, d("writer_tool").workers], ["write", false, false]);
	assert.deepEqual([d("reader_tool").effect, d("reader_tool").taints, d("reader_tool").workers], ["read", true, true]);
	assert.equal(d("reader_tool").warning, "reader_tool reads a feed on this Mac.");
	assert.equal(d("reader_tool").minTimeoutMs, 20 * 60_000);
});

test("a typo in a declaration, a forbidden registration key, a write tool for workers and a throwing tools() each refuse the plugin", async () => {
	const { got } = await install([fixture("badkey"), fixture("deferred"), fixture("workers-write"), fixture("tools-throw"), MOON]);
	assert.deepEqual(got.report.map((r) => r.state), ["refused", "refused", "refused", "refused", "loaded"]);
	assert.match(got.report[0].error!, /not effects/);
	assert.match(got.report[1].error!, /deferred is not allowed/);
	assert.match(got.report[2].error!, /cannot be given to workers/);
	assert.match(got.report[3].error!, /tools\(\) failed: no thanks/);
	assert.deepEqual([...got.catalog.keys()], ["moon_phase"]);
});

test("an installed registration is a fresh object with only the keys the core copies", async () => {
	const { got } = await install([MOON]);
	const reg = got.tools[0].tool as unknown as Record<string, unknown>;
	assert.deepEqual(Object.keys(reg).sort(), ["description", "execute", "name", "parameters", "replay"]);
});

test("available() reads the plugin's reason, and a check that throws reads as a reason instead of throwing", async () => {
	const { got } = await install([fixture("unavailable"), MOON]);
	assert.equal(got.catalog.get("gone_prog")!.available(), "Gone needs the gone program, which is not installed on this Mac.");
	assert.match(got.catalog.get("bad_check")!.available()!, /its check failed: oops/);
	assert.equal(got.catalog.get("moon_phase")!.available(), undefined);
});

test("the example plugin's tool runs and says the phase of a known day", async () => {
	const { got } = await install([MOON]);
	const run = (got.tools[0].tool as unknown as { execute(a: unknown): Promise<{ output: { text: string }[]; isError?: boolean }> }).execute;
	assert.match((await run({ date: "2000-01-06" })).output[0].text, /^2000-01-06: new moon, \d% lit\.$/);
	assert.match((await run({ date: "2000-01-21" })).output[0].text, /full moon|waxing gibbous|waning gibbous/);
	const bad = await run({ date: "soon" });
	assert.equal(bad.isError, true);
});

test("the folders of the plugins that are loaded are places no shell reads or writes, and the sandbox denies writes there", () => {
	const house = makeHouse({});
	const dir = fs.realpathSync(tmp());
	fs.mkdirSync(path.join(dir, "p", "sub"), { recursive: true });
	const plugin = path.join(dir, "p");
	assert.equal(shellPathProblem(house.root, plugin), undefined);
	const paths = [plugin];
	const other = makeHouse({});
	const theirs = path.join(dir, "theirs");
	fs.mkdirSync(theirs);
	setPluginPaths(house.root, paths);
	// A second house in the same process keeps its own plugin folders and does not replace the first's.
	setPluginPaths(other.root, [theirs]);
	try {
		assert.match(shellPathProblem(house.root, path.join(plugin, "sub"))!, /is in a plugin's folder/);
		assert.match(shellPathProblem(house.root, dir)!, /holds a plugin's folder/);
		assert.equal(shellPathProblem(house.root, path.join(dir, "elsewhere")), "does not exist");
		assert.ok(shellBox(house.root, "a", undefined, dir).policy.denyWrite.includes(plugin));
		assert.ok(!shellBox(house.root, "a", undefined, dir).policy.denyWrite.includes(theirs));
		assert.equal(shellPathProblem(house.root, theirs), undefined);
		assert.match(shellPathProblem(other.root, theirs)!, /is in a plugin's folder/);
		assert.equal(shellPathProblem(other.root, plugin), undefined);
	} finally {
		clearPluginPaths(house.root, paths);
		clearPluginPaths(other.root, [theirs]);
	}
	assert.equal(shellPathProblem(house.root, plugin), undefined);
});

test("declarationWords says what a tool's plugin declared: a read, or an act outside the house with whether it said so, and the taint and worker flags", () => {
	assert.equal(declarationWords({ effect: "read", effectDeclared: true, taints: false, workers: false }), "says it changes nothing outside the house");
	assert.equal(declarationWords({ effect: "write", effectDeclared: true, taints: true, workers: true }), "acts outside the house (declared), brings in outside text, workers may use it");
	assert.equal(declarationWords({ effect: "write", effectDeclared: false, taints: false, workers: false }), "acts outside the house (not declared: counts as the same)");
});

test("startRefusal names the personas whose tools nothing gives when there is no plugins: key, and never when the key is listed", () => {
	const personas = [["news", { tools: ["oc", "weather_now"] }], ["ops", { tools: ["shell"] }]] as const;
	const none = new Map();
	assert.match(startRefusal({}, personas, none, ["shell"])!, /bots\.yaml has no plugins: key, and news names oc, weather_now, which nothing gives/);
	assert.match(startRefusal({ pluginsEmpty: true }, personas, none, ["shell"])!, /plugins: key is empty/);
	assert.equal(startRefusal({ plugins: [] }, personas, none, ["shell"]), undefined, "plugins: [] is the owner's choice");
	assert.equal(startRefusal({}, [["ops", { tools: ["shell"] }]], none, ["shell"]), undefined);
});

test("unloadedRefusal lists each plugin that did not load, and is silent when all did", () => {
	const ok = { spec: "~/a", state: "loaded" as const, tools: [], skipped: [] };
	assert.equal(unloadedRefusal([ok]), undefined);
	assert.match(unloadedRefusal([ok, { ...ok, spec: "~/b", state: "failed", error: "boom" }])!, /^the plugin named in bots\.yaml did not load: ~\/b: boom$/);
});

test("a listed plugin that was one of bots' own and that this version no longer carries is not loaded and does not stop the start; any other missing folder still does", async () => {
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-gone-"));
	const own = path.join(scratch, "versions", "v2", "plugins");
	fs.mkdirSync(own, { recursive: true });
	// As an installed copy writes it: through the `current` link, which an update moved to a version without the folder.
	fs.symlinkSync(path.join(scratch, "versions", "v2"), path.join(scratch, "current"));
	const house = makeHouse({ news: persona("N.", "  tools: [oc]\n") }, "", { legacy: false });
	const dropped = path.join(scratch, "current", "plugins", "local-tools");
	const elsewhere = path.join(scratch, "elsewhere", "mine");
	const loads = await loadPlugins([dropped, elsewhere], house.root, { repoPlugins: own });
	assert.deepEqual(loads.map((l) => [l.state, l.gone ?? false, l.error]), [["failed", true, "bots no longer comes with this plugin, so it is not loaded and its tools are off. Remove it in Settings, Plugins, or take its block out of bots.yaml."], ["failed", false, `not found: ${elsewhere}`]]);
	const env = pluginEnv(house, () => {}, Date.now);
	const both = installPlugins(loads, env, reservedNames([]));
	assert.match(unloadedRefusal(both.report)!, /did not load: .*mine: not found/);
	assert.doesNotMatch(unloadedRefusal(both.report)!, /local-tools/);
	const one = installPlugins(loads.slice(0, 1), env, reservedNames([]));
	assert.equal(unloadedRefusal(one.report), undefined);
	assert.equal(one.report[0].gone, true);
	assert.deepEqual(pluginNotices(one.report).map((n) => n.text), ["The plugin local-tools is in bots.yaml, and bots no longer comes with this plugin, so it is not loaded and its tools are off. Remove it in Settings, Plugins, or take its block out of bots.yaml."]);
});
