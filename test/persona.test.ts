import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { connectionsOf } from "../src/connections.ts";
import { memoryStore } from "../src/keychain.ts";
import { loadAll, loadPersona, parsePersona, type LoadCache } from "../src/persona.ts";
import { makeHouse, openRuntime } from "./helpers.ts";

const fixture = (name: string) => fs.readFileSync(new URL(`./fixtures/personas/${name}.md`, import.meta.url), "utf8");
const LIVE = ["admin", "chief", "dadjoke", "example", "news", "ops", "researcher"];
const doc = (fm: string, body = "Body.") => `---\n${fm}---\n${body}\n`;

test("the seven live persona.md files load unchanged", () => {
	for (const id of LIVE) {
		const p = parsePersona(id, fixture(id));
		assert.ok(p.description, id);
		assert.ok(p.body.length > 50, id);
		assert.deepEqual(p.warnings.filter((w) => !/^(bots: )?keys this runtime ignores: (mode|permission|budget)(, permission)?$/.test(w)), [], id);
		assert.equal(p.warnings.length, 2, `${id} carries retired keys: one combined warning per level (${p.warnings})`);
	}
	const r = parsePersona("researcher", fixture("researcher"));
	assert.deepEqual(r.tools, ["oc", "kb_search"]);
	assert.deepEqual(r.workers, { daily: 3, tools: [] });
	assert.equal(r.timeoutMs, 30 * 60_000);
	const chief = parsePersona("chief", fixture("chief"));
	assert.deepEqual(chief.schedule, ["30 7 * * *", "0 18 * * *"]);
	assert.ok(chief.warnings.includes("bots: keys this runtime ignores: budget"), "budget is retired");
});

test("the migrated ops and admin load; ops gets the check tool, admin no tools", () => {
	const ops = parsePersona("ops", fixture("ops.migrated"));
	assert.deepEqual(ops.tools, ["check"]);
	assert.deepEqual(ops.schedule, ["0 */2 * * *"]);
	assert.match(ops.body, /check\(what: "disk"\)/);
	assert.doesNotMatch(ops.body, /opencode|oMLX/, "the runtime's outage notice covers the model");
	const admin = parsePersona("admin", fixture("admin.migrated"));
	assert.deepEqual(admin.tools, []);
	assert.equal(admin.workers, undefined);
	assert.doesNotMatch(admin.body, /shell/);
	assert.match(admin.body, /bots_persona_options/, "the admin reads the options from the runtime instead of a fixed list");
	assert.doesNotMatch(admin.body, /tools from oc/, "no hard-coded tool list in the admin's instructions");
	for (const id of ["admin", "example", "builder"]) assert.doesNotMatch(fs.readFileSync(new URL(`../house-template/personas/${id}/persona.md`, import.meta.url), "utf8"), /^mode:/m);
});

test("the house template's personas load", () => {
	for (const id of ["admin", "example"]) {
		const p = parsePersona(id, fs.readFileSync(new URL(`../house-template/personas/${id}/persona.md`, import.meta.url), "utf8"));
		assert.ok(p.description);
	}
});

test("defaults: timeout 15m, no schedule, no tools, workers daily 5", () => {
	const p = parsePersona("x", doc("description: X\nbots:\n  workers: {}\n"));
	assert.equal(p.timeoutMs, 15 * 60_000);
	assert.deepEqual(p.schedule, []);
	assert.deepEqual(p.workers, { daily: 5, tools: [] });
	assert.deepEqual(parsePersona("y", doc("bots:\n  schedule: \"0 9 * * 1\"\n")).schedule, ["0 9 * * 1"]);
	assert.equal(parsePersona("z", doc("description: Z\n")).workers, undefined);
});

test("run limits: per-persona keys, else the house defaults", () => {
	const plain = parsePersona("x", doc("description: X\n"));
	assert.equal(plain.runsPerHour, 15);
	assert.equal(plain.turns, 40);
	assert.equal(plain.timeoutMs, 15 * 60_000);
	const house = parsePersona("x", doc("description: X\n"), {}, { runsPerHour: 30, turns: 100, timeoutMs: 3_600_000 });
	assert.equal(house.runsPerHour, 30);
	assert.equal(house.turns, 100);
	assert.equal(house.timeoutMs, 3_600_000);
	const own = parsePersona("x", doc("bots:\n  runs_per_hour: 5\n  turns: 10\n  timeout: 30m\n"), {}, { runsPerHour: 30, turns: 100, timeoutMs: 3_600_000 });
	assert.equal(own.runsPerHour, 5);
	assert.equal(own.turns, 10);
	assert.equal(own.timeoutMs, 1_800_000);
	for (const [text, re] of [
		[doc("bots:\n  runs_per_hour: 0\n"), /bots.runs_per_hour must be a whole number of at least 1/],
		[doc("bots:\n  turns: 0\n"), /bots.turns must be a whole number of at least 1/],
		[doc("bots:\n  turns: many\n"), /bots.turns must be a whole number of at least 1/],
	] as const)
		assert.throws(() => parsePersona("x", text), re, text);
});

test("load errors", () => {
	const cases: [string, string, RegExp][] = [
		["x", doc("description: X\nmodel: gpt\n"), /unknown key model/],
		["x", doc("bots:\n  schedul: []\n"), /unknown field `schedul`/],
		["x", doc("bots:\n  tools: [n8n]\n"), /n8n/],
		["x", doc("bots:\n  tools: [Bash]\n"), /"Bash" is not a tool name/],
		["x", doc("bots:\n  tools: [bash-x]\n"), /is not a tool name/],
		["x", doc("bots:\n  workdir: /tmp\n"), /workdir is not supported/],
		["x", doc("bots:\n  schedule: [\"61 * * * *\"]\n"), /bad schedule/],
		["x", doc("bots:\n  timeout: 10\n"), /bad duration/],
		["x", doc("bots:\n  tools: [oc]\n  workers: {tools: [kb_search]}\n"), /not in bots.tools/],
		["x", doc("bots:\n  tools: [shell]\n  workers: {tools: [shell]}\n"), /shell is not a worker tool \(none here\)/],
		["x", doc("bots:\n  workers: {daily: 2, max: 3}\n"), /unknown field `max`/],
		["x", "no frontmatter\n", /no frontmatter/],
		["alex", doc("description: A\n"), /reserved/],
		["Bad", doc("description: A\n"), /bad persona id/],
	];
	for (const [id, text, re] of cases) assert.throws(() => parsePersona(id, text), re, text);
});

test("budget is retired: any value loads with one warning", () => {
	const p = parsePersona("x", doc("bots:\n  budget: -1\n"));
	assert.deepEqual(p.warnings, ["bots: keys this runtime ignores: budget"]);
});

test("skills are accepted with a warning; mode and permission warn at every level, in one line per level", () => {
	const p = parsePersona("x", doc("description: X\nmode: primary\nbots:\n  skills: [disk-space]\npermission:\n  shell: deny\n"));
	assert.deepEqual(p.warnings, ["keys this runtime ignores: mode, permission", "bots.skills is ignored: personas save their own skills with bots_skill_save"]);
	const nested = parsePersona("x", doc("bots:\n  mode: primary\n  permission: {}\n  workers: {daily: 2, permission: x}\n"));
	assert.deepEqual(nested.warnings, ["bots: keys this runtime ignores: mode, permission", "bots.workers: keys this runtime ignores: permission"]);
	assert.deepEqual(nested.workers, { daily: 2, tools: [] });
});

test("every unknown key but the two retired ones still fails the load, at all three levels; malformed known keys too", () => {
	const cases: [string, RegExp][] = [
		[doc("modes: x\n"), /unknown key modes/],
		[doc("permissions: {}\n"), /unknown key permissions/],
		[doc("bots:\n  modes: x\n"), /unknown field `modes`/],
		[doc("bots:\n  workers: {modes: x}\n"), /unknown field `modes`/],
		[doc("mode: primary\nbots: [x]\n"), /bots: must be a mapping/],
		[doc("mode: primary\nname: 42\n"), /name must be text/],
		[doc("mode: primary\nbots:\n  tools: [n8n]\n"), /n8n is an MCP server/],
		[doc("permission: {}\nbots:\n  workdir: /tmp\n"), /workdir is not supported/],
		[doc("mode: primary\nbots:\n  tools: x\n"), /bots.tools must be a list/],
	];
	for (const [text, re] of cases) assert.throws(() => parsePersona("x", text), re, text);
});

test("a persona's load warnings are logged once, not at every sweep", async () => {
	const house = makeHouse({ old: doc("mode: primary\n") });
	const { rt, logs } = await openRuntime(house, []);
	const warned = () => logs.filter((l) => l === "WARN persona old: keys this runtime ignores: mode");
	assert.equal(warned().length, 1);
	fs.appendFileSync(path.join(house.personaDir("old"), "persona.md"), "more\n");
	await rt.tick();
	await rt.tick();
	assert.equal(warned().length, 1, "same warning after a change to the file");
	await rt.close();
});

test("loadAll reports a failing file by its directory and skips dotfiles", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-p-"));
	for (const [id, text] of [["good", doc("description: G\n")], ["bad", doc("nope: 1\n")]]) {
		fs.mkdirSync(path.join(root, "personas", id), { recursive: true });
		fs.writeFileSync(path.join(root, "personas", id, "persona.md"), text);
	}
	fs.mkdirSync(path.join(root, "personas", ".hidden"));
	fs.mkdirSync(path.join(root, "personas", "empty"));
	const l = loadAll(root);
	assert.deepEqual([...l.personas.keys()], ["good"]);
	assert.deepEqual([...l.errors.keys()].sort(), ["bad", "empty"]);
	assert.match(l.errors.get("empty")!, /reading/);
});

test("bots.session: continuous by default, or fresh", () => {
	assert.equal(parsePersona("a", doc("bots: {}\n")).session, "continuous");
	assert.equal(parsePersona("a", doc("bots:\n  session: fresh\n")).session, "fresh");
	assert.equal(parsePersona("a", doc("bots:\n  session: continuous\n")).session, "continuous");
	assert.throws(() => parsePersona("a", doc("bots:\n  session: daily\n")), /bots.session must be continuous or fresh/);
	for (const id of LIVE) assert.equal(parsePersona(id, fixture(id)).session, "continuous", id);
});

test("name: optional, trimmed, one line of 1 to 40 characters, nothing hidden", () => {
	const plain = parsePersona("chief", doc("description: C\n"));
	assert.equal(plain.name, undefined);
	assert.ok(!("name" in plain), "a persona without a name has no name key");
	assert.equal(parsePersona("chief", doc("name: null\ndescription: C\n")).name, undefined);
	assert.equal(parsePersona("chief", doc("name: Chief of Staff\ndescription: C\n")).name, "Chief of Staff");
	assert.equal(parsePersona("chief", doc('name: "  Chief  "\n')).name, "Chief");
	assert.equal(parsePersona("chief", doc(`name: ${"é".repeat(40)}\n`)).name, "é".repeat(40), "characters, not bytes");
	const cases: [string, RegExp][] = [
		[doc("name: 42\n"), /name must be text/],
		[doc('name: "   "\n'), /name is empty/],
		[doc(`name: ${"x".repeat(41)}\n`), /over 40 characters/],
		[doc('name: "Chief\\nof Staff"\n'), /one line/],
		[doc('name: "Chief\\u202eStaff"\n'), /control, bidi or zero-width/],
		[doc('name: "Chief\\u200b"\n'), /control, bidi or zero-width/],
		[doc("nam: Chief\n"), /unknown key nam: persona.md takes name, description and bots/],
	];
	for (const [text, re] of cases) assert.throws(() => parsePersona("chief", text), re, text);
});

test("bots.jobs: entries, defaults and every refusal", () => {
	const none = parsePersona("x", doc("description: X\n"));
	assert.deepEqual(none.jobs, []);
	const p = parsePersona("x", doc('bots:\n  jobs:\n    - {id: nightly, cron: "0 3 * * *", script: back.up-1_a.sh, to: persona, timeout: 15m}\n    - {id: plain, cron: "*/5 * * * *", script: a}\n'));
	assert.deepEqual(p.jobs, [
		{ id: "nightly", cron: "0 3 * * *", script: "back.up-1_a.sh", to: "persona", timeoutMs: 15 * 60_000 },
		{ id: "plain", cron: "*/5 * * * *", script: "a", to: "alex", timeoutMs: 5 * 60_000 },
	]);
	const entry = (e: string) => doc(`bots:\n  jobs:\n    - ${e}\n`);
	const CRON = 'cron: "0 3 * * *"';
	const cases: [string, RegExp][] = [
		[doc("bots:\n  jobs: x\n"), /bots.jobs must be a list/],
		[entry("x"), /each entry must be a mapping/],
		[entry(`{id: a, ${CRON}, script: s, shell: true}`), /unknown field `shell`/],
		[entry(`{${CRON}, script: s}`), /bad id/],
		[entry(`{id: a-b, ${CRON}, script: s}`), /bad id/],
		[entry(`{id: A, ${CRON}, script: s}`), /bad id/],
		[entry("{id: a, script: s}"), /has no cron/],
		[entry('{id: a, cron: "61 * * * *", script: s}'), /bad schedule/],
		[entry(`{id: a, ${CRON}}`), /bad script/],
		[entry(`{id: a, ${CRON}, script: ../s}`), /bad script/],
		[entry(`{id: a, ${CRON}, script: a/b}`), /bad script/],
		[entry(`{id: a, ${CRON}, script: ..}`), /bad script/],
		[entry(`{id: a, ${CRON}, script: "${"s".repeat(65)}"}`), /bad script/],
		[entry(`{id: a, ${CRON}, script: s, to: chief}`), /to must be persona, or left out for the owner/],
		[entry(`{id: a, ${CRON}, script: s, timeout: 16m}`), /over 15m/],
		[entry(`{id: a, ${CRON}, script: s, timeout: 10}`), /bad duration/],
		[doc(`bots:\n  jobs:\n    - {id: a, ${CRON}, script: s}\n    - {id: a, ${CRON}, script: t}\n`), /used twice/],
		[doc(`bots:\n  jobs:\n${Array.from({ length: 11 }, (_, i) => `    - {id: j${i}, ${CRON}, script: s}\n`).join("")}`), /more than 10/],
	];
	for (const [text, re] of cases) assert.throws(() => parsePersona("x", text), re, text);
	assert.throws(() => parsePersona("admin", entry(`{id: a, ${CRON}, script: s}`)), /the admin runs no jobs/);
	assert.throws(() => parsePersona("a".repeat(32), entry(`{id: ${"b".repeat(15)}, ${CRON}, script: s}`)), /too long/);
	assert.equal(parsePersona("a".repeat(32), entry(`{id: ${"b".repeat(14)}, ${CRON}, script: s}`)).jobs[0].id, "b".repeat(14));
});

test("bots.connections: checked against connections.json; an unknown connection or operation fails the load, an invalid one warns", () => {
	const api = (extra = {}) => ({ type: "api", base_url: "https://api.example.com", auth: { kind: "bearer" }, operations: { get_issue: { method: "GET", path: "/i/{n}", read: true }, create_issue: { method: "POST", path: "/i", body: true } }, ...extra });
	const connections = connectionsOf({ github: api(), n8n: { type: "mcp", url: "https://n8n.example.com/mcp" }, broken: { type: "api" } });
	const doc = (c: string) => `---\ndescription: D\nbots:\n  connections: ${c}\n---\nx\n`;
	const ok = parsePersona("dev", doc("{github: [get_issue, create_issue, get_issue]}"), { connections });
	assert.deepEqual(ok.connections, { github: ["get_issue", "create_issue"] });
	assert.deepEqual(parsePersona("dev", "---\ndescription: D\n---\nx\n").connections, {}, "none by default");
	// Without a check (a unit that builds a persona by hand) names are only shaped.
	assert.deepEqual(parsePersona("dev", doc("{whatever: [op]}")).connections, { whatever: ["op"] });
	for (const [c, re] of [
		["{nope: [x]}", /no connection nope \(github\)/],
		["{github: [nope]}", /github has no operation nope \(get_issue, create_issue\)/],
		["{n8n: [x]}", /n8n is an MCP server; list it under bots.mcp/],
		["{github: []}", /lists no operation/],
		["{Github: [get_issue]}", /bad connection name/],
		["{github: [Get-Issue]}", /bad operation name/],
		["{github: get_issue}", /must be a list/],
		["[github]", /must be a mapping/],
	] as const)
		assert.throws(() => parsePersona("dev", doc(c), { connections }), re, c);
	const w = parsePersona("dev", doc("{broken: [x]}"), { connections });
	assert.ok(w.warnings.some((x) => /broken is invalid \(/.test(x)), String(w.warnings));
	assert.ok(parsePersona("dev", doc("{github: [get_issue]}"), { connections: { ...connections, error: "x unreadable" } }).warnings.some((x) => /not checked: x unreadable/.test(x)));
	assert.throws(() => parsePersona("admin", doc("{github: [get_issue]}"), { connections }), /admin gets no connections/);
});

test("an api connection named like an mcp.json server is refused, so a rollback never routes a card to another server", async () => {
	const api = { type: "api", base_url: "https://api.example.com", operations: { x: { method: "GET", path: "/x", read: true } } };
	const house = makeHouse({ dev: "---\ndescription: D\n---\nx\n" });
	const servers = new Map([["github", { url: "https://mcp.example.com", headers: {} }]]);
	const { rt, logs } = await openRuntime(house, [], { mcp: { config: { file: "(test)", servers, skipped: [] } }, connections: { config: connectionsOf({ github: api, other: api }), secrets: memoryStore() } });
	assert.deepEqual([...rt.broker.config.connections.keys()], ["other"]);
	assert.match(rt.broker.config.invalid.get("github") ?? "", /an mcp.json server has this name/);
	assert.ok(logs.some((l) => /WARN connection github is invalid/.test(l)));
	await rt.close();
});

test("loadPersona is what the loader does with one text: a missing shell path warns, one in the house refuses", () => {
	const house = makeHouse({});
	const doc = (dir: string) => `---\ndescription: K\nbots:\n  tools: [shell]\n  shell: {write: ["${dir}"]}\n---\nx\n`;
	const gone = path.join(os.tmpdir(), "pibots-no-such-folder");
	const p = loadPersona(house.root, "kb", doc(gone));
	assert.ok(p.warnings.includes(`bots.shell.write: ${gone} does not exist; shell leaves it out`), String(p.warnings));
	assert.throws(() => loadPersona(house.root, "kb", doc(path.join(house.root, "scripts"))), /bots.shell.write: .*scripts is in the house/);
	assert.throws(() => parsePersona("kb", "---\nnope: 1\n---\nx\n"), /unknown key nope/);
	assert.throws(() => loadPersona(house.root, "kb", "---\nnope: 1\n---\nx\n"), /unknown key nope/);
});

test("loadAll with a cache: an unchanged persona.md is not parsed again; a changed, removed or shell persona is", () => {
	const gone = path.join(os.tmpdir(), "pibots-no-such-folder");
	const house = makeHouse({ a: doc("description: A\n"), b: doc("description: B\n"), kb: `---\ndescription: K\nbots:\n  tools: [shell]\n  shell: {write: ["${gone}"]}\n---\nx\n` });
	const cache: LoadCache = new Map();
	const first = loadAll(house.root, {}, undefined, cache);
	const again = loadAll(house.root, {}, undefined, cache);
	assert.equal(again.personas.get("a"), first.personas.get("a"), "the same parse");
	assert.notEqual(again.personas.get("kb"), first.personas.get("kb"), "a persona with shell paths is loaded every time");
	assert.deepEqual([...cache.keys()].sort(), ["a", "b"]);
	assert.deepEqual(again, loadAll(house.root), "the same result as without a cache");
	fs.writeFileSync(path.join(house.root, "personas", "a", "persona.md"), doc("description: A, changed\n"));
	const changed = loadAll(house.root, {}, undefined, cache);
	assert.equal(changed.personas.get("a")!.description, "A, changed");
	fs.writeFileSync(path.join(house.root, "personas", "b", "persona.md"), "---\nnope: 1\n---\nx\n");
	const broken = loadAll(house.root, {}, undefined, cache);
	assert.match(broken.errors.get("b") ?? "", /unknown key nope/);
	assert.equal(cache.has("b"), false, "a persona that does not load is not kept");
	fs.rmSync(path.join(house.root, "personas", "a"), { recursive: true });
	assert.equal(loadAll(house.root, {}, undefined, cache).personas.has("a"), false);
	assert.equal(cache.has("a"), false);
});
