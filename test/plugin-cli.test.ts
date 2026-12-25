// `node src/cli.ts plugins`: what bots.yaml's plugins give, and the exit code a deploy or an operator can rely on.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { judgePlugins, pluginCommand, type PluginsJson } from "../src/plugin-cli.ts";
import { LOCAL_TOOLS, makeHouse, persona } from "./helpers.ts";

const FIXTURES = path.join(import.meta.dirname, "fixtures", "plugins");
const MOON = path.join(import.meta.dirname, "..", "plugins", "moon");

/** Runs the command on a scratch house whose bots.yaml lists these folders (undefined: no plugins: key). */
async function plugins(list: string[] | undefined, personas: Record<string, string> = {}, args: string[] = []) {
	const none = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-plugin-cli-")), "none.json");
	const yaml = `mcp_config: ${none}\n${list === undefined ? "" : `plugins:\n${list.map((p) => `  - ${p}\n`).join("")}`}`;
	const house = makeHouse(personas, list?.length === 0 ? `${yaml.replace("plugins:\n", "plugins: []\n")}` : yaml);
	const out: string[] = [];
	const err: string[] = [];
	const code = await pluginCommand(house.root, args, {}, (l) => out.push(l), (l) => err.push(l), none);
	return { code, out: out.join("\n"), err: err.join("\n") };
}

test("plugins: lists each plugin and tool with what it declares, and exits 0 when all load", async () => {
	const r = await plugins([MOON, path.join(FIXTURES, "reader"), path.join(FIXTURES, "unavailable")]);
	assert.equal(r.code, 0, r.out + r.err);
	assert.match(r.out.split("\n")[0], /^loading a plugin runs its code as you, so read a plugin before you list it$/);
	assert.match(r.out, /^bots\.yaml plugins: 3 listed$/m);
	assert.match(r.out, /^moon: loaded$/m);
	assert.match(r.out, /^  moon_phase: says it changes nothing outside the house, workers may use it; available$/m);
	assert.match(r.out, /^  reader_tool: says it changes nothing outside the house, brings in outside text, workers may use it; available$/m);
	assert.match(r.out, /^  gone_prog: says it changes nothing outside the house; Gone needs the gone program, which is not installed on this Mac\.$/m);
	// What the plugin warns and the timeout its tool needs are printed under it.
	assert.match(r.out, /^    warning: reader_tool reads a feed on this Mac\.$/m);
	assert.match(r.out, /^    needs a timeout of at least 20m$/m);
});

test("plugins: a write that was declared and one that was left to the default are told apart", async () => {
	const r = await plugins([path.join(FIXTURES, "writer"), path.join(FIXTURES, "undeclared")]);
	assert.equal(r.code, 0, r.out + r.err);
	assert.match(r.out, /^  writer_tool: acts outside the house \(declared\); available$/m);
	assert.match(r.out, /^  undeclared_tool: acts outside the house \(not declared: counts as the same\), brings in outside text; available$/m);
});

test("plugins: a house with no plugins: key, or an empty list, loads none, and a persona that names oc then names a tool nothing gives", async () => {
	const r = await plugins(undefined, { ops: persona("Ops.", "  tools: [oc, kb_search]\n") });
	assert.equal(r.code, 1);
	assert.match(r.out, /^bots\.yaml has no plugins: key, so no plugin is loaded$/m);
	assert.match(r.out, /^no plugins$/m);
	assert.match(r.out, /^persona ops names oc, kb_search, which no plugin gives$/m);
	const empty = await plugins([]);
	assert.equal(empty.code, 0);
	assert.match(empty.out, /^bots\.yaml plugins: 0 listed$/m);
	assert.match(empty.out, /^no plugins$/m);
	const listed = await plugins([LOCAL_TOOLS], { ops: persona("Ops.", "  tools: [oc, kb_search]\n") });
	assert.equal(listed.code, 0, listed.out + listed.err);
	assert.match(listed.out, /^local-tools: loaded$/m);
	for (const t of ["oc", "kb_search", "vox", "check", "imagegen", "videogen"]) assert.match(listed.out, new RegExp(`^  ${t}: `, "m"));
});

test("plugins: a plugin that does not load, or is refused, exits 1 and says why", async () => {
	const r = await plugins([MOON, path.join(FIXTURES, "throws"), path.join(FIXTURES, "badkey"), path.join(os.tmpdir(), "pibots-no-such-plugin")]);
	assert.equal(r.code, 1);
	// A plugin that did not load has no name of its own: it is labelled by its folder.
	assert.match(r.out, /^throws: failed \(boom\)$/m);
	assert.match(r.out, /^badkey: refused \(.*not effects\)$/m);
	assert.match(r.out, /^pibots-no-such-plugin: failed \(not found: /m);
	assert.match(r.out, /^  spec .*throws$/m);
	assert.doesNotMatch(r.out, /, at .*throws\n/, "the spec and the path are not said twice when they are the same");
	assert.match(r.out, /^moon: loaded$/m);
});

test("plugins: a tool a plugin could not install is listed, and a persona that names a tool no plugin gives exits 1", async () => {
	const r = await plugins([MOON, path.join(FIXTURES, "collide-core")], { ops: persona("Ops.", "  tools: [moon_phase, gone_tool]\n"), fine: persona("Fine.", "  tools: [moon_phase]\n") });
	assert.equal(r.code, 1);
	assert.match(r.out, /^  shell: not installed, a core tool has this name$/m);
	assert.match(r.out, /^1 tool was not installed$/m);
	assert.match(r.out, /^persona ops names gone_tool, which no plugin gives$/m);
	assert.doesNotMatch(r.out, /persona fine/);
});

test("plugins: a tool left out for a name collision alone makes the exit 1, so a deploy check sees it", async () => {
	const r = await plugins([MOON, path.join(FIXTURES, "collide-core")]);
	assert.equal(r.code, 1, r.out);
	const ok = await plugins([MOON]);
	assert.equal(ok.code, 0);
});

test("plugins <folder> inspects one folder that bots.yaml does not list, and loads nothing else", async () => {
	const r = await plugins([MOON], {}, [path.join(FIXTURES, "reader")]);
	assert.equal(r.code, 0, r.out + r.err);
	assert.match(r.out, /^loading a plugin runs its code as you/m);
	assert.match(r.out, /^inspecting .*reader, which bots\.yaml need not list$/m);
	assert.match(r.out, /^reader: loaded$/m);
	assert.doesNotMatch(r.out, /moon/);
	// A house whose personas name a tool another listed plugin gives is not a failure of the one folder looked at.
	const named = await plugins([MOON], { ops: persona("Ops.", "  tools: [moon_phase]\n") }, [path.join(FIXTURES, "reader")]);
	assert.equal(named.code, 0, named.out + named.err);
	assert.doesNotMatch(named.out, /which no plugin gives/);
	const bad = await plugins([], {}, [path.join(os.tmpdir(), "pibots-no-such-plugin")]);
	assert.equal(bad.code, 1);
	assert.match(bad.out, /^pibots-no-such-plugin: failed \(not found: /m);
});

test("plugins: more than one argument is a usage error, and a missing house is said", async () => {
	assert.equal((await plugins([MOON], {}, ["x", "y"])).code, 64);
	const out: string[] = [];
	const code = await pluginCommand(path.join(os.tmpdir(), "pibots-no-such-house"), [], {}, (l) => out.push(l), (l) => out.push(l));
	assert.equal(code, 1);
	assert.match(out.join("\n"), /house .* not found/);
});

test("plugins: a persona that does not load (it names mcp_call) is printed and fails the exit code", async () => {
	const r = await plugins([MOON], { ops: persona("Ops.", "  tools: [moon_phase, mcp_call]\n") });
	assert.equal(r.code, 1, r.out + r.err);
	assert.match(r.out, /^persona ops does not load: .*mcp_call/m);
});

const asJson = (r: { out: string }) => JSON.parse(r.out) as PluginsJson;

test("plugins --json: one line of JSON for what the words say, the exit code unchanged, and nothing else on stdout", async () => {
	const r = await plugins([MOON, path.join(FIXTURES, "reader")], { ops: persona("Ops.", "  tools: [moon_phase]\n"), news: persona("News.", "  tools: [nothing_gives_this]\n") }, ["--json"]);
	assert.equal(r.code, 1, "a persona names a tool no plugin gives, as it did without --json");
	assert.equal(r.out.split("\n").length, 1);
	const j = asJson(r);
	assert.ok("plugins" in j);
	if (!("plugins" in j)) return;
	assert.equal(j.ok, false);
	assert.equal(j.listed, 2);
	assert.deepEqual(j.plugins.map((p) => [p.name, p.state]), [["moon", "loaded"], ["reader", "loaded"]]);
	assert.equal(j.plugins[0].tools[0].name, "moon_phase");
	assert.equal(j.plugins[0].tools[0].says, "says it changes nothing outside the house, workers may use it");
	assert.deepEqual(j.persona_missing, [{ persona: "news", tools: ["nothing_gives_this"] }]);
	assert.equal(judgePlugins(j), undefined, "a persona that names a missing tool does not stop a start");
});

test("plugins --json for one folder: its own state, and the personas are not checked", async () => {
	const r = await plugins([], {}, ["--json", MOON]);
	assert.equal(r.code, 0, r.out + r.err);
	const j = asJson(r);
	assert.ok("plugins" in j && j.only === MOON && j.listed === 1 && j.plugins[0].name === "moon");
});

test("judgePlugins reads the JSON: a plugin that did not load stops a start, a tool left out for its name does not", async () => {
	const fail = asJson(await plugins([path.join(FIXTURES, "throws"), MOON], {}, ["--json"]));
	assert.match(judgePlugins(fail)!, /throws: (failed|refused)/);
	const clash = asJson(await plugins([path.join(FIXTURES, "dup-a"), path.join(FIXTURES, "dup-name")], {}, ["--json"]));
	assert.match(judgePlugins(clash) ?? "", /dup-a: refused \(another plugin is called dup-a/, "the second plugin of a name is refused, as a start refuses it");
	const left = asJson(await plugins([path.join(FIXTURES, "collide-core")], {}, ["--json"]));
	assert.ok("plugins" in left && left.plugins[0].skipped.length > 0, "a tool is left out");
	assert.equal(judgePlugins(left), undefined, "and the start allows that");
	assert.match(judgePlugins(undefined)!, /did not answer/);
	assert.equal(judgePlugins({ ok: false, error: "house x not found" }), "house x not found");
});

test("plugins --json answers an error as JSON too, with exit 1", async () => {
	const out: string[] = [];
	const code = await pluginCommand(path.join(os.tmpdir(), "pibots-no-such-house"), ["--json"], {}, (l) => out.push(l), () => {});
	assert.equal(code, 1);
	assert.match((JSON.parse(out[0]) as { error: string }).error, /not found/);
});

test("plugins --json carries startRefusal's sentence for a file with no plugins key that a persona's tool needs, and judgePlugins stops on it", async () => {
	const none = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-plugin-cli-")), "none.json");
	const house = makeHouse({ ops: persona("Ops.", "  tools: [moon_phase]\n") }, `mcp_config: ${none}\n`);
	const out: string[] = [];
	await pluginCommand(house.root, ["--json"], {}, (l) => out.push(l), () => {}, none);
	const j = JSON.parse(out[0]) as PluginsJson;
	assert.ok("start_refusal" in j);
	assert.match(judgePlugins(j)!, /bots\.yaml has no plugins: key, and ops names moon_phase, which nothing gives/);
});

test("judgePlugins: a plugin a release dropped does not stop a start", () => {
	const plugin = { name: null, spec: "~/.local/share/bots/current/plugins/local-tools", path: null, state: "failed", error: "bots no longer comes with this plugin", description: null, tools: [], skipped: [] };
	const j = { ok: true, listed: 1, only: null, plugins: [{ ...plugin, gone: true }], persona_errors: [], persona_missing: [], start_refusal: null } as unknown as PluginsJson;
	assert.equal(judgePlugins(j), undefined);
	assert.match(judgePlugins({ ...j, plugins: [plugin] } as unknown as PluginsJson)!, /failed/);
});
