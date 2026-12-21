// What the runtime does with the tools of installed plugins: they are offered, guided, switched and checked like any opt-in tool, a persona
// that names one nothing gives still loads, and a plugin that does not load stops the start.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { loadConfig } from "../src/config.ts";
import { ConvDoc } from "../src/docs.ts";
import { connectionsOf, readConnections } from "../src/connections.ts";
import { keychainStore, memoryStore } from "../src/keychain.ts";
import { loadPlugins, pluginEnv, installPlugins } from "../src/plugin.ts";
import { check } from "../src/proposal.ts";
import { Runtime } from "../src/runtime.ts";
import { CORE_OPT_INS } from "../src/persona.ts";
import { reservedNames } from "../src/tools/index.ts";
import { shellPathProblem } from "../src/shell-box.ts";
import { listen } from "../src/web.ts";
import { callTools, delivered, fakeSecurity, LOCAL_TOOLS, makeHouse, message, openRuntime, persona, until } from "./helpers.ts";

const TOKEN = "t".repeat(64);
const FIXTURES = path.join(import.meta.dirname, "fixtures", "plugins");
const MOON = path.join(import.meta.dirname, "..", "plugins", "moon");
const fixture = (n: string) => path.join(FIXTURES, n);
const freePort = () =>
	new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});

const loads = (house: { root: string }, ...specs: string[]) => loadPlugins(specs, house.root);

/** The house section and the tools a persona and a worker of `house` are really given, by one run of `ops` that spawns a worker. */
async function seen(house: ReturnType<typeof makeHouse>, plugins: Awaited<ReturnType<typeof loadPlugins>>) {
	const out = { persona: { house: "", tools: [] as string[] }, worker: { house: "", tools: [] as string[] } };
	let spawned = false;
	const grab: FauxResponseFactory = async (ctx) => {
		const sys = ctx.messages.filter((m) => m.role === "system") as unknown as { sections?: Record<string, string>; toolsAdded?: { name: string }[] }[];
		const text = sys[0]?.sections?.house ?? "";
		const tools = sys.flatMap((m) => m.toolsAdded ?? []).map((t) => t.name);
		if (text.startsWith("You are a worker")) out.worker = { house: text, tools };
		else if (!spawned && ctx.messages.at(-1)?.role === "user") {
			spawned = true;
			out.persona = { house: text, tools };
			return fauxAssistantMessage([fauxToolCall("bots_spawn", { brief: "look" })], { stopReason: "toolUse" });
		}
		return fauxAssistantMessage([fauxText("done")]);
	};
	message(house, "ops", "hi");
	const { rt } = await openRuntime(house, [grab, grab, grab, grab, grab], { plugins });
	rt.start();
	await until(() => !!out.worker.house && rt.active.size === 0, 15_000, "the worker ran");
	await rt.close();
	return out;
}

test("a plugin's tool is offered to the persona that names it, with its guide line, and a call runs it", async () => {
	const house = makeHouse({ ops: persona("Ops.", "  session: fresh\n  tools: [moon_phase]\n") });
	const plugins = await loads(house, MOON);
	const r = await callTools(house, "ops", [["moon_phase", { date: "2000-01-06" }]], house.owner.id, { plugins });
	assert.match(r[0].text, /^2000-01-06: new moon/);
	const h2 = makeHouse({ ops: persona("Ops.", "  session: fresh\n  tools: [moon_phase]\n  workers: {daily: 1, tools: [moon_phase]}\n"), other: persona("Other.", "  session: fresh\n") });
	const s = await seen(h2, await loads(h2, MOON));
	assert.ok(s.persona.tools.includes("moon_phase"));
	assert.ok(s.persona.house.includes("- moon_phase(date?): the moon's phase on a date, worked out here."));
	// A worker holds it because its plugin says workers may, and its section lists it too.
	assert.deepEqual(s.worker.tools, ["read_file", "write_file", "edit_file", "list_files", "moon_phase"]);
	assert.ok(s.worker.house.includes("- moon_phase(date?)"));
});

test("a persona that does not name a plugin's tool is not offered it", async () => {
	const house = makeHouse({ ops: persona("Ops.", "  session: fresh\n") });
	const r = await callTools(house, "ops", [["moon_phase", { date: "2000-01-06" }]], house.owner.id, { plugins: await loads(house, MOON) });
	assert.equal(r[0].isError, true);
	assert.match(r[0].text, /not one of your tools|not available|Tool .* not found/i);
});

test("a worker is offered a plugin's tool only when the plugin lets workers have it: a plugin that does not still loads the persona, with a warning", async () => {
	const house = makeHouse({ ops: persona("Ops.", "  session: fresh\n  tools: [undeclared_tool, moon_phase]\n  workers: {daily: 1, tools: [undeclared_tool, moon_phase]}\n") });
	const plugins = await loads(house, MOON, fixture("undeclared"));
	const s = await seen(house, plugins);
	assert.ok(s.persona.tools.includes("undeclared_tool"));
	assert.deepEqual(s.worker.tools, ["read_file", "write_file", "edit_file", "list_files", "moon_phase"]);
	const { rt } = await openRuntime(house, [], { plugins });
	try {
		assert.ok(rt.personas.personas.get("ops")!.warnings.includes("bots.workers.tools: undeclared_tool is not a tool its plugin lets workers have, so workers are not offered it"));
	} finally {
		await rt.close();
	}
});

test("a core tool that is not oc or kb_search stays refused for workers, with the plugin tools workers may have in the message", async () => {
	const house = makeHouse({ ops: persona("Ops.", "  tools: [shell, moon_phase]\n  workers: {tools: [shell]}\n") });
	const { rt, logs } = await openRuntime(house, [], { plugins: await loads(house, LOCAL_TOOLS, MOON) });
	try {
		assert.equal(rt.personas.personas.has("ops"), false);
		assert.match(rt.personas.errors.get("ops")!, /bots\.workers\.tools: shell is not a worker tool \(oc, kb_search, moon_phase\)/);
		assert.ok(logs.some((l) => /ops/.test(l)));
	} finally {
		await rt.close();
	}
});

test("a plugin that does not load, or is refused, stops the start with why, and the others are not started", async () => {
	const house = makeHouse({});
	await assert.rejects(openRuntime(house, [], { plugins: await loads(house, MOON, fixture("throws")) }), /^ConfigError: the plugin named in bots\.yaml did not load: .*throws: boom$/);
	await assert.rejects(openRuntime(house, [], { plugins: await loads(house, fixture("badkey")) }), /badkey.*not effects/);
	await assert.rejects(openRuntime(house, [], { plugins: await loads(house, path.join(os.tmpdir(), "pibots-no-such-plugin")) }), /not found/);
	// Through Runtime.open's own loading: the key in bots.yaml names a folder that is not there.
	const named = makeHouse({}, `plugins:\n  - ${path.join(os.tmpdir(), "pibots-no-such-plugin")}\n`);
	await assert.rejects(openRuntime(named), /not found/);
});

test("a plugin's tool that takes an MCP server's prefix is left out alone, and a connection that is an MCP server counts as one", async () => {
	const house = makeHouse({});
	const mcp = { config: { file: "(test)", servers: new Map([["moon", { url: "https://x.example.com/mcp", headers: {} }]]), skipped: [] } };
	const { rt, logs } = await openRuntime(house, [], { plugins: await loads(house, MOON, fixture("reader")), mcp, connections: { config: connectionsOf({ reader: { type: "mcp", url: "https://y.example.com/mcp", auth: { kind: "bearer" }, reads: [] } }), secrets: memoryStore() } });
	try {
		assert.deepEqual([...rt.plugins.catalog.keys()], []);
		assert.ok(logs.some((l) => /WARN plugin moon: its tool moon_phase is not installed/.test(l)));
		assert.ok(logs.some((l) => /WARN plugin reader: its tool reader_tool is not installed/.test(l)));
		assert.equal(delivered(house, house.owner.id).filter((m) => /not installed/.test(m.body)).length, 2);
	} finally {
		await rt.close();
	}
});

test("a persona that names a tool no plugin gives still loads, with a warning and one notice for the owner per start text, and it is not offered", async () => {
	const house = makeHouse({ ops: persona("Ops.", "  session: fresh\n  tools: [moon_phase, gone_tool]\n") }, "plugins: []\n");
	const plugins = await loads(house, MOON);
	const first = await openRuntime(house, [], { plugins });
	try {
		assert.ok(first.rt.personas.personas.get("ops")!.warnings.includes("bots.tools: gone_tool is not installed: no plugin in bots.yaml gives it, so it is not offered"));
		const held = (first.rt as unknown as { tools: { toolNames(c: object, p: unknown): string[] } }).tools.toolNames({ kind: "persona", persona: "ops" }, first.rt.personas.personas.get("ops"));
		assert.ok(held.includes("moon_phase") && !held.includes("gone_tool"));
	} finally {
		await first.rt.close();
	}
	const again = await openRuntime(house, [], { plugins });
	await again.rt.close();
	assert.equal(delivered(house, house.owner.id).filter((m) => /gone_tool/.test(m.body)).length, 1, "the same notice twice is one");
});

test("a name nothing gives that is edited into persona.md while bots runs gets the owner one notice at the reload, worded for a typo as well as for a missing plugin", async () => {
	const house = makeHouse({ ops: persona("Ops.", "  session: fresh\n  tools: [moon_phase]\n") }, "plugins: []\n");
	const { rt } = await openRuntime(house, [], { plugins: await loads(house, MOON) });
	try {
		assert.equal(delivered(house, house.owner.id).filter((m) => /moon_fase/.test(m.body)).length, 0);
		fs.writeFileSync(path.join(house.personaDir("ops"), "persona.md"), persona("Ops.", "  session: fresh\n  tools: [moon_phase, moon_fase]\n"));
		rt.sweep();
		rt.sweep();
		const told = delivered(house, house.owner.id).filter((m) => /moon_fase/.test(m.body));
		assert.equal(told.length, 1, "once, not once a sweep");
		assert.match(told[0].body, /names moon_fase in its tools\. There is no tool of that name, so it is not offered: check the spelling, or add its plugin to bots\.yaml/);
	} finally {
		await rt.close();
	}
});

test("the reserved names cover every tool the core registers", async () => {
	const house = makeHouse({ ops: persona("Ops.", "  tools: [moon_phase]\n") });
	const { rt } = await openRuntime(house, [], { plugins: await loads(house, MOON) });
	try {
		const core = (rt as unknown as { tools: { coreNames: string[] } }).tools.coreNames;
		assert.ok(core.length > 30, String(core.length));
		const reserved = reservedNames([]);
		for (const n of core) assert.ok(reserved.names.has(n) || reserved.prefixes.some((p) => n.startsWith(p)), `${n} is a core tool a plugin could take`);
		assert.ok(!core.includes("moon_phase"));
	} finally {
		await rt.close();
	}
});

test("a plugin whose index file is a link out of its folder puts the folder the link leads to among the places no shell reads or writes", async () => {
	const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-plugin-link-")));
	fs.mkdirSync(path.join(base, "plug"));
	fs.mkdirSync(path.join(base, "target"));
	fs.writeFileSync(path.join(base, "target", "real.js"), "export default { name: 'linked', tools: () => [] };");
	fs.symlinkSync(path.join(base, "target", "real.js"), path.join(base, "plug", "index.js"));
	const house = makeHouse({});
	const { rt } = await openRuntime(house, [], { plugins: await loads(house, path.join(base, "plug")) });
	try {
		assert.match(shellPathProblem(house.root, path.join(base, "target")) ?? "", /plugin's folder/);
		assert.match(shellPathProblem(house.root, path.join(base, "plug")) ?? "", /plugin's folder/);
	} finally {
		await rt.close();
	}
	assert.equal(shellPathProblem(house.root, path.join(base, "target")), undefined, "closing the runtime clears them");
});

// --- the closed list of core tool names

test("a persona.md that names a core tool that is not an opt-in does not load, and a name nothing gives still loads and is not offered", async () => {
	const named = (tools: string, extra = "") => persona("Ops.", `  session: fresh\n  tools: [${tools}]\n${extra}`);
	const house = makeHouse({
		a: named("mcp_call"),
		b: named("connection_call"),
		c: named("bots_persona_propose"),
		d: named("bots_persona_read"),
		e: named("bots_spawn"),
		f: named("task_create"),
		g: named("moon_phase, bots_send", "  workers: {daily: 1, tools: [moon_phase]}\n"),
		h: named("moon_phase", "  workers: {daily: 1, tools: [bots_send]}\n"),
		i: named("moon_phase, bots_send", "  workers: {daily: 1, tools: [bots_send]}\n"),
		j: named("moon_phase, gone_tool"),
		k: named("bots_recall"),
	}, "plugins: []\n");
	const { rt } = await openRuntime(house, [], { plugins: await loads(house, MOON) });
	try {
		for (const id of ["a", "b", "c", "d", "e", "g"]) assert.equal(rt.personas.personas.has(id), false, id);
		// task_create is the tasks plugin's now, not the core's: with that plugin not loaded it is a name nothing gives.
		assert.ok(rt.personas.personas.get("f")!.warnings.includes("bots.tools: task_create is not installed: no plugin in bots.yaml gives it, so it is not offered"));
		assert.match(rt.personas.errors.get("a")!, /^bots\.tools: mcp_call is not a tool a persona can name \(shell, build, script_propose, browser, moon_phase\)/);
		assert.match(rt.personas.errors.get("d")!, /bots\.tools: bots_persona_read is not a tool a persona can name/);
		assert.match(rt.personas.errors.get("h")!, /^bots\.workers\.tools: bots_send is not a worker tool \(moon_phase\)/);
		assert.match(rt.personas.errors.get("i")!, /bots\.tools: bots_send is not a tool a persona can name/);
		assert.equal(rt.personas.personas.has("k"), false, "a bots_ name no core tool has is a typo of one, not a missing plugin");
		assert.match(rt.personas.errors.get("k")!, /bots\.tools: bots_recall is not a tool a persona can name/);
		assert.equal(rt.personas.personas.has("j"), true);
		assert.ok(rt.personas.personas.get("j")!.warnings.includes("bots.tools: gone_tool is not installed: no plugin in bots.yaml gives it, so it is not offered"));
	} finally {
		await rt.close();
	}
});

test("toolNames offers a persona only a core opt-in or a plugin's tool of the names it holds, and a worker only a tool its plugin lets workers have, whatever persona.md says", async () => {
	const house = makeHouse({ ops: persona("Ops.", "  session: fresh\n  tools: [moon_phase]\n") });
	const { rt } = await openRuntime(house, [], { plugins: await loads(house, MOON, fixture("undeclared")) });
	try {
		const tools = (rt as unknown as { tools: { toolNames(c: object, p: unknown): string[] } }).tools;
		const ops = rt.personas.personas.get("ops")!;
		// A Persona that did not come through the loader: the names a hand edit would give it.
		const forged = { ...ops, tools: ["mcp_call", "connection_call", "bots_persona_read", "bots_persona_propose", "bots_spawn", "task_create", "build_status", "gone_tool", "moon_phase", "undeclared_tool"], workers: { daily: 1, tools: ["mcp_call", "bots_send", "shell", "moon_phase", "undeclared_tool", "gone_tool"] } };
		const held = tools.toolNames({ kind: "persona", persona: "ops" }, forged);
		for (const n of ["mcp_call", "connection_call", "bots_persona_read", "bots_persona_propose", "task_create", "build_status", "gone_tool"]) assert.ok(!held.includes(n), n);
		assert.ok(held.includes("moon_phase") && held.includes("undeclared_tool"));
		assert.deepEqual(tools.toolNames({ kind: "worker", worker: "w", parent: "ops" }, forged), ["read_file", "write_file", "edit_file", "list_files", "moon_phase"]);
	} finally {
		await rt.close();
	}
});

test("bots_persona_read refuses a caller that is not the admin, whatever offered it", async () => {
	const house = makeHouse({ ops: persona("Ops."), admin: persona("Admin.") });
	const { rt } = await openRuntime(house, [], { plugins: await loads(house, MOON) });
	try {
		const tools = (rt as unknown as { tools: { toolsFor(c: object, p: unknown): { name: string; execute(a: object, api: unknown, ctx: unknown): Promise<{ output: { text: string }[] }> }[] } }).tools;
		const read = tools.toolsFor({ kind: "persona", persona: "admin" }, rt.personas.personas.get("admin")).find((t) => t.name === "bots_persona_read")!;
		const as = (conv: object) => ({ conversationId: "c", snapshot: async (doc: unknown) => (doc === ConvDoc ? conv : undefined) });
		const refused = await read.execute({ persona: "admin" }, as({ kind: "persona", persona: "ops" }), {});
		assert.match(refused.output[0].text, /^Not available: only the admin reads other personas' files\.$/);
		const worker = await read.execute({}, as({ kind: "worker", worker: "w", parent: "ops" }), {});
		assert.match(worker.output[0].text, /^Not available/);
		const ok = await read.execute({ persona: "ops" }, as({ kind: "persona", persona: "admin" }), {});
		assert.match(ok.output[0].text, /^personas\/ops\/persona\.md:/);
	} finally {
		await rt.close();
	}
});

// --- the Setup page

const TEXT = (house: ReturnType<typeof makeHouse>, id: string) => fs.readFileSync(path.join(house.personaDir(id), "persona.md"), "utf8");

async function setup(personas: Record<string, string>, specs: string[]) {
	const house = makeHouse(personas, "plugins: []\n");
	const { rt } = await openRuntime(house, [], { plugins: await loads(house, ...specs) });
	const port = await freePort();
	const web = await listen({ ...rt.config, port }, TOKEN);
	web.attach(rt);
	rt.start();
	const call = (route: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${route}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } });
	const post = (id: string, body: unknown) => call(`/api/personas/${id}/tools`, { method: "POST", body: JSON.stringify(body) });
	type Row = { tool: string; label: string; line: string; on: boolean; can: boolean; why?: string; warnings: string[]; notes: string[]; confirm: boolean; missing?: boolean; unavailable?: string; plugin?: { name: string; effect: string; taints: boolean } };
	const setupOf = async (id: string) => ((await (await call(`/api/personas/${id}/setup`)).json()) as { tools: { hash: string; rows: Row[]; always: string[] } }).tools;
	return { house, rt, call, post, setupOf, close: async () => (await rt.close(), await web.close()) };
}

test("Setup: a plugin's tools follow the core's, each with its label, line and what its plugin declares, and a tool nothing gives is a row that can only be turned off", async () => {
	const s = await setup({ ops: persona("Ops.", "  session: fresh\n  tools: [moon_phase, gone_tool]\n") }, [LOCAL_TOOLS, MOON, fixture("reader")]);
	try {
		const t = await s.setupOf("ops");
		assert.deepEqual(t.rows.map((r) => r.tool), [...CORE_OPT_INS, "oc", "kb_search", "vox", "check", "imagegen", "videogen", "moon_phase", "reader_tool", "gone_tool"]);
		const moon = t.rows.find((r) => r.tool === "moon_phase")!;
		assert.deepEqual([moon.label, moon.line, moon.on, moon.can, moon.plugin], ["Moon", "Says the moon's phase on a date", true, true, { name: "moon", effect: "read", taints: false }]);
		const gone = t.rows.find((r) => r.tool === "gone_tool")!;
		assert.deepEqual([gone.label, gone.on, gone.can, gone.missing, gone.line], ["gone_tool", true, true, true, "No plugin in bots.yaml gives it, so it is not offered"]);
		assert.ok(t.always.includes("bots_send") && !t.always.includes("moon_phase"));
		// Turning it off removes only that name; turning a name nothing gives on is refused.
		const off = await s.post("ops", { tool: "gone_tool", on: false, hash: t.hash });
		assert.equal(off.status, 200, JSON.stringify(await off.json()));
		assert.match(TEXT(s.house, "ops"), /tools: \[moon_phase\]/);
		const on = await s.post("ops", { tool: "gone_tool", on: true, hash: (await s.setupOf("ops")).hash });
		assert.equal(on.status, 400);
		assert.match(((await on.json()) as { error: string }).error, /gone_tool is not a tool this page turns on and off/);
	} finally {
		await s.close();
	}
});

test("Setup: turning a plugin's tool on says what its plugin warns and what the core says of its declarations, and a timeout it needs", async () => {
	const s = await setup({ ops: persona("Ops.", "  session: fresh\n  timeout: 5m\n") }, [fixture("reader")]);
	try {
		const t = await s.setupOf("ops");
		const row = t.rows.find((r) => r.tool === "reader_tool")!;
		assert.equal(row.on, false);
		assert.deepEqual(row.warnings, ["reader_tool brings in text from outside (the plugin reader says so), which enters ops's conversation as data", "reader_tool reads a feed on this Mac."]);
		assert.deepEqual(row.notes, ["reader_tool needs runs of at least 20m; ops's runs have 5m. Ask Admin to raise its timeout."]);
		assert.equal(row.confirm, true);
		const refused = await s.post("ops", { tool: "reader_tool", on: true, hash: t.hash });
		assert.equal(refused.status, 409);
		const done = await s.post("ops", { tool: "reader_tool", on: true, hash: t.hash, confirm: true });
		assert.equal(done.status, 200);
		assert.match(TEXT(s.house, "ops"), /tools: \[reader_tool\]/);
	} finally {
		await s.close();
	}
});

test("Setup: a plugin tool whose program is missing cannot be turned on, with its plugin's reason; one that is on still can be turned off", async () => {
	const s = await setup({ ops: persona("Ops.", "  tools: [bad_check]\n") }, [fixture("unavailable")]);
	try {
		const t = await s.setupOf("ops");
		const gone = t.rows.find((r) => r.tool === "gone_prog")!;
		assert.deepEqual([gone.can, gone.why], [false, "Gone needs the gone program, which is not installed on this Mac."]);
		const bad = t.rows.find((r) => r.tool === "bad_check")!;
		assert.deepEqual([bad.on, bad.can], [true, true]);
	} finally {
		await s.close();
	}
});

test("Setup: a tool that acts outside the house cannot be turned on for a persona that keeps one conversation from run to run, and can for a fresh one; a read can for both", async () => {
	const s = await setup({ ops: persona("Ops."), fresh: persona("Fresh.", "  session: fresh\n") }, [fixture("writer"), MOON]);
	try {
		const rows = async (id: string) => (await s.setupOf(id)).rows;
		const w = (await rows("ops")).find((r) => r.tool === "writer_tool")!;
		assert.deepEqual([w.on, w.can], [false, false]);
		assert.equal(w.why, "It keeps one conversation from run to run, and writer_tool acts outside the house, which only a run of a fresh persona may do, so it would never run. Ask Admin to make it start each run fresh first.");
		assert.equal((await rows("ops")).find((r) => r.tool === "moon_phase")!.can, true);
		assert.equal((await rows("fresh")).find((r) => r.tool === "writer_tool")!.can, true);
	} finally {
		await s.close();
	}
});

test("Setup: a write tool already on for a persona that keeps one conversation (a hand edit) shows the same sentence as its unavailable note", async () => {
	const s = await setup({ ops: persona("Ops.", "  tools: [writer_tool]\n") }, [fixture("writer")]);
	try {
		const w = (await s.setupOf("ops")).rows.find((r) => r.tool === "writer_tool")!;
		assert.equal(w.on, true);
		assert.equal(w.unavailable, "It keeps one conversation from run to run, and writer_tool acts outside the house, which only a run of a fresh persona may do, so it would never run.");
	} finally {
		await s.close();
	}
});

test("a tool whose plugin says it cannot run is refused when called, with the reason and without running; Setup shows the reason on a row that is on; a check that answers anything but a reason counts as failed", async () => {
	const house = makeHouse({ ops: persona("Ops.", "  session: fresh\n  tools: [gone_prog, bad_check, avail_say, moon_phase]\n") }, "plugins: []\n");
	const plugins = await loads(house, fixture("unavailable"), fixture("avail-true"), MOON);
	const r = await callTools(house, "ops", [["gone_prog", { note: "x" }], ["bad_check", { note: "x" }], ["avail_say", { note: "x" }], ["moon_phase", { date: "2000-01-06" }]], house.owner.id, { plugins });
	assert.equal(r[0].isError, true);
	assert.match(r[0].text, /gone_prog cannot run now: Gone needs the gone program, which is not installed on this Mac\. Do not retry/);
	assert.doesNotMatch(r[0].text, /says x/);
	assert.match(r[1].text, /bad_check cannot run now: its check failed: oops/);
	assert.match(r[2].text, /avail_say cannot run now: its check failed: available\(\) must return a reason or undefined/);
	assert.match(r[3].text, /new moon/, "a tool that is here still runs");
	const s = await setup({ ops: persona("Ops.", "  session: fresh\n  tools: [gone_prog, bad_check, moon_phase]\n") }, [fixture("unavailable"), MOON]);
	try {
		const rows = (await s.setupOf("ops")).rows;
		assert.equal(rows.find((x) => x.tool === "gone_prog")!.unavailable, "Gone needs the gone program, which is not installed on this Mac.");
		assert.equal(rows.find((x) => x.tool === "bad_check")!.unavailable, "its check failed: oops");
		assert.ok(rows.find((x) => x.tool === "gone_prog")!.can, "on and unavailable: off is still offered");
		assert.ok(!("unavailable" in rows.find((x) => x.tool === "moon_phase")!));
	} finally {
		await s.close();
	}
});

test("Setup: a tool a plugin's helpers use cannot be turned off until Admin takes it from them", async () => {
	const s = await setup({ ops: persona("Ops.", "  session: fresh\n  tools: [moon_phase]\n  workers: {daily: 1, tools: [moon_phase]}\n") }, [MOON]);
	try {
		const row = (await s.setupOf("ops")).rows.find((r) => r.tool === "moon_phase")!;
		assert.deepEqual([row.can, row.why], [false, "Its helpers use it. Ask Admin to take it from its helpers first."]);
	} finally {
		await s.close();
	}
});

test("the Activity feed names a plugin tool's change by its plugin's label", async () => {
	const s = await setup({ ops: persona("Ops.", "  session: fresh\n") }, [LOCAL_TOOLS, MOON]);
	try {
		const t = await s.setupOf("ops");
		assert.equal((await s.post("ops", { tool: "moon_phase", on: true, hash: t.hash })).status, 200);
		assert.equal(s.rt.toolLabel("moon_phase"), "Moon");
		assert.equal(s.rt.toolLabel("oc"), "Web reading");
		assert.equal(s.rt.toolLabel("gone"), "gone");
		const feed = (await (await s.call("/api/feed")).json()) as { items?: { kind: string; label?: string; tool?: string }[] };
		const item = feed.items?.find((i) => i.kind === "tools");
		if (item) assert.equal(item.label, "Moon");
	} finally {
		await s.close();
	}
});

// --- Admin's proposals and catalogue

test("Admin's proposals may keep a tool nothing gives but not add one, and say what a plugin's tool warns", async () => {
	const house = makeHouse({});
	const catalog = installPlugins(await loads(house, LOCAL_TOOLS, MOON, fixture("reader")), pluginEnv(house, () => {}, Date.now), reservedNames([])).catalog;
	const mcpCheck = { catalog };
	const base = "---\ndescription: Ops.\nbots:\n  session: fresh\n  tools: [gone_tool]\n---\nYou.\n";
	// Keeping it while changing something else passes; adding another is refused, workers included.
	assert.ok(check("ops", base.replace("You.", "You, kindly."), "r", base, mcpCheck).some((w) => /gone_tool is not installed/.test(w)));
	assert.throws(() => check("ops", base.replace("[gone_tool]", "[gone_tool, other_gone]"), "r", base, mcpCheck), /other_gone is not a tool here: no plugin gives it \(shell, build, script_propose, browser, oc, kb_search/);
	const held = base.replace("[gone_tool]", "[gone_tool, nope]");
	assert.throws(() => check("ops", held.replace("tools: [gone_tool, nope]", "tools: [gone_tool, nope]\n  workers: {tools: [nope]}"), "r", held, mcpCheck), /bots\.workers\.tools: nope is not a tool here/);
	const added = check("ops", base.replace("[gone_tool]", "[gone_tool, moon_phase, reader_tool]"), "r", base, mcpCheck);
	assert.ok(added.includes("adds tools: moon_phase, reader_tool"));
	assert.ok(added.includes("reader_tool brings in text from outside (the plugin reader says so), which enters ops's conversation as data"));
	assert.ok(added.includes("reader_tool reads a feed on this Mac."));
	assert.deepEqual(added.filter((w) => /^moon_phase/.test(w)), ["moon_phase is declared read, so it runs in any run, unattended ones included: it may still send what ops knows to any site it fetches"], "a tool that brings in nothing and warns nothing says only what every read says");
});

test("Admin's proposals may add a worker tool only when its plugin lets workers have it", async () => {
	const house = makeHouse({});
	const catalog = installPlugins(await loads(house, LOCAL_TOOLS, MOON), pluginEnv(house, () => {}, Date.now), reservedNames([])).catalog;
	const base = "---\ndescription: Ops.\nbots:\n  session: fresh\n  tools: [oc, vox, moon_phase]\n---\nYou.\n";
	const withWorkers = (tools: string) => base.replace("---\nYou.", `  workers: {tools: [${tools}]}\n---\nYou.`);
	assert.throws(() => check("ops", withWorkers("vox"), "r", base, { catalog }), /bots\.workers\.tools: vox is a tool its plugin does not let workers have/);
	assert.ok(check("ops", withWorkers("oc, moon_phase"), "r", base, { catalog }).includes("gives ops workers"));
	// One a persona already has may stay.
	assert.doesNotThrow(() => check("ops", withWorkers("vox").replace("You.", "You, kindly."), "r", withWorkers("vox"), { catalog }));
});

test("Admin's catalogue lists a plugin's tools with their guide lines and what they need", async () => {
	const house = makeHouse({ admin: persona("Admin.") });
	const r = await callTools(house, "admin", [["bots_persona_options", {}]], house.owner.id, { plugins: await loads(house, LOCAL_TOOLS, MOON, fixture("reader")) });
	const out = r[0].text;
	assert.ok(out.includes("- moon_phase: moon_phase(date?): the moon's phase on a date, worked out here."));
	assert.ok(out.includes("reader_tool needs at least 20m."));
	assert.match(out, /worker tools may only be oc and kb_search and moon_phase and reader_tool and must also be in tools/);
});

// --- the Apps page

test("the Apps page refuses a new app named like the front of an installed plugin's tool", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-plugin-apps-"));
	const file = path.join(dir, "connections.json");
	fs.writeFileSync(file, JSON.stringify({ connections: {} }), { mode: 0o600 });
	const house = makeHouse({});
	const { rt } = await openRuntime(house, [], { plugins: await loads(house, MOON), connections: { config: readConnections(file), secrets: keychainStore({ bin: fakeSecurity(dir), timeoutMs: 500 }), file } });
	const port = await freePort();
	const web = await listen({ ...rt.config, port }, TOKEN);
	web.attach(rt);
	try {
		const add = async (name: string) => {
			const version = ((await (await fetch(`http://127.0.0.1:${port}/api/connections`, { headers: { authorization: `Bearer ${TOKEN}` } })).json()) as { version: string }).version;
			const res = await fetch(`http://127.0.0.1:${port}/api/connections`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ name, version, definition: { type: "mcp", url: "https://mcp.example.com/mcp", auth: { kind: "bearer" }, reads: [] } }) });
			return { status: res.status, body: (await res.json()) as { error?: string } };
		};
		const refused = await add("moon");
		assert.equal(refused.status, 409);
		assert.match(refused.body.error!, /A plugin has a tool called moon_phase, and an app called moon would take that name/);
		assert.equal((await add("mars")).status, 201);
	} finally {
		await web.close();
		await rt.close();
	}
});

// --- deploy 2: the default is gone

/** Runtime.open as bots does it for a house: the plugins come from bots.yaml's plugins: key alone. */
async function openFromYaml(house: ReturnType<typeof makeHouse>) {
	const models = createModels();
	const faux = fauxProvider();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	return Runtime.open({
		config: loadConfig(house.root, {}),
		models,
		model: { provider: model.provider, modelId: model.id },
		log: () => {},
		mcp: { config: { file: "(test)", servers: new Map(), skipped: [] } },
		connections: { config: { file: "(test)", connections: new Map(), invalid: new Map() }, secrets: memoryStore() },
		browser: { cli: [] },
		container: { cli: [] },
	});
}

test("a house whose bots.yaml has no plugins: key and whose personas name tools no plugin gives does not start, and the message names them and the key", async () => {
	const house = makeHouse({ news: persona("News.", "  session: fresh\n  tools: [oc, kb_search]\n"), scout: persona("Scout.", "  session: fresh\n  tools: [browser, check]\n"), quiet: persona("Quiet.") });
	await assert.rejects(openFromYaml(house), (err: Error) => {
		assert.match(err.message, /^bots\.yaml has no plugins: key, and news names oc, kb_search and scout names check, which nothing gives: check the spelling, or add plugins: with the folders that give them \(docs\/plugins\.md\)/);
		assert.doesNotMatch(err.message, /quiet/);
		return true;
	});
	// A bare `plugins:` is a key with nothing under it, and says so; a typo of a core opt-in reads as a typo.
	const bare = makeHouse({ typo: persona("Typo.", "  session: fresh\n  tools: [shel]\n") }, "plugins:\n");
	await assert.rejects(openFromYaml(bare), (err: Error) => {
		assert.match(err.message, /^bots\.yaml's plugins: key is empty, and typo names shel, which nothing gives: check the spelling, or add plugins:/);
		return true;
	});
});

test("a house with no plugins: key whose personas name only core tools starts; so does one with plugins: [] and a persona that names oc, which loads with a warning, is not offered it, and shows a row that can only be turned off", async () => {
	const core = makeHouse({ ops: persona("Ops.", "  session: fresh\n  tools: [browser, shell]\n") });
	const first = await openFromYaml(core);
	await first.close();
	const house = makeHouse({ news: persona("News.", "  session: fresh\n  tools: [oc, kb_search]\n") }, "plugins: []\n");
	const rt = await openFromYaml(house);
	try {
		assert.deepEqual([...rt.plugins.catalog.keys()], []);
		assert.deepEqual(rt.personas.personas.get("news")!.warnings.filter((w) => /not installed/.test(w)), [
			"bots.tools: oc is not installed: no plugin in bots.yaml gives it, so it is not offered",
			"bots.tools: kb_search is not installed: no plugin in bots.yaml gives it, so it is not offered",
		]);
		const setup = (await rt.toolsSetup(rt.personas.personas.get("news")!)) as { rows: { tool: string; missing?: boolean; on: boolean }[] };
		assert.deepEqual(setup.rows.filter((r) => r.missing).map((r) => [r.tool, r.on]), [["oc", true], ["kb_search", true]]);
		assert.deepEqual(setup.rows.map((r) => r.tool).slice(0, 4), ["shell", "build", "script_propose", "browser"]);
	} finally {
		await rt.close();
	}
});

test("a plugin-managed opt-in follows its grant, stays out of helpers and fails closed", async () => {
	const house = makeHouse({ ops: persona("Ops.", "  session: fresh\n  workers: {daily: 1, tools: []}\n") });
	const [load] = await loads(house, MOON);
	const plugins = [{ ...load, plugin: { ...load.plugin!, api: 18, optIns: [{
		name: "sky", label: "Sky", guide: "Sky.", line: "See the sky.", tools: ["moon_phase"],
		granted: () => true,
	}] } }];
	const result = await seen(house, plugins);
	assert.ok(result.persona.tools.includes("moon_phase"));
	assert.ok(!result.worker.tools.includes("moon_phase"));
	plugins[0].plugin.optIns[0].granted = () => { throw new Error("offline"); };
	const [denied] = await callTools(house, "ops", [["moon_phase", {}]], house.owner.id, { plugins });
	assert.ok(denied.isError);
});
