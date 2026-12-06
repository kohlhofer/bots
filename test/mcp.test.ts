// MCP: the config, persona opt-in and its checks, and tools from a server in this process (the SDK's in-memory
// transport): named <server>_<tool>, offered only to personas that opted in, results joined and capped, a server that
// is down leaves the persona running with a note in its prompt.
import assert from "node:assert/strict";
import { LEGACY_OWNER } from "../src/owner.ts";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "../src/config.ts";
import { entriesGive, globMatch, httpConnector, Mcp, readMcpConfig, renderResult, resultText, toolName, type Connector, type McpConfig } from "../src/mcp.ts";
import { localDate, readDay } from "../src/records.ts";
import { ConvDoc } from "../src/docs.ts";
import { ADMIN, parsePersona, type Persona } from "../src/persona.ts";
import { mcpTools } from "../src/tools/mcp.ts";
import { check } from "../src/proposal.ts";
import { callTools, makeHouse, message, openRuntime, persona, until } from "./helpers.ts";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-mcp-"));
const doc = (bots: string) => `---\ndescription: X\nbots:\n${bots}---\nbody\n`;

test("readMcpConfig: HTTP servers only; an unreadable file says why", () => {
	const file = path.join(scratch, "mcp.json");
	fs.writeFileSync(
		file,
		JSON.stringify({
			mcpServers: {
				n8n: { url: "https://server.example:8678/mcp", headers: { Authorization: "!echo x" }, description: "n8n" },
				local: { command: "npx", args: ["x"] },
				"bad name": { url: "https://x" },
			},
		}),
	);
	const c = readMcpConfig(file);
	assert.equal(c.error, undefined);
	assert.deepEqual([...c.servers.keys()], ["n8n"]);
	assert.deepEqual(c.skipped, ["local", "bad name"]);
	assert.match(readMcpConfig(path.join(scratch, "none.json")).error!, /does not exist/);
	fs.writeFileSync(path.join(scratch, "broken.json"), "{");
	assert.match(readMcpConfig(path.join(scratch, "broken.json")).error!, /unreadable/);
	assert.equal(toolName("n8n", "search.workflows v2"), "n8n_search_workflows_v2");
	assert.equal(toolName("n8n", "x".repeat(100)).length, 64);
});

test("readMcpConfig: an address connections would refuse is kept and refused, so the start and the personas naming it go on", async () => {
	const file = path.join(scratch, "mcp-plain.json");
	fs.writeFileSync(
		file,
		JSON.stringify({
			mcpServers: {
				far: { url: "http://server.example:5678/mcp", headers: { Authorization: "!echo should-not-run > /dev/null" } },
				near: { url: "http://127.0.0.1:5678/mcp" },
				user: { url: "https://me:pw@server.example/mcp" },
				ok: { url: "https://server.example/mcp?user_id=1" },
			},
		}),
	);
	const c = readMcpConfig(file);
	assert.deepEqual([...c.servers.keys()], ["far", "near", "user", "ok"], "listed, so persona.md that names one still loads");
	assert.match(c.servers.get("far")!.refused!, /must be https \(http only for localhost or 127\.0\.0\.1\); it is not connected/);
	assert.match(c.servers.get("user")!.refused!, /user name or password/);
	assert.equal(c.servers.get("near")!.refused, undefined);
	assert.equal(c.servers.get("ok")!.refused, undefined);
	let asked = 0;
	const logs: string[] = [];
	const m = new Mcp(c, (l) => logs.push(l), () => {}, async () => {
		asked++;
		throw new Error("not reached");
	});
	await m.ensure(["far"]);
	assert.equal(asked, 0, "a refused server is never asked");
	assert.equal(m.toolsOf("far"), undefined);
	assert.ok(logs.some((l) => /^WARN mcp far unavailable: its url must be https/.test(l)), logs.join("\n"));
	await assert.rejects(httpConnector("far", c.servers.get("far")!), /must be https/);
	await m.close();
});

test("a plain mcp.json server that redirects fails with a clear reason, and its headers never reach the other host", async () => {
	const other = await httpMcp();
	const server = await httpMcp(`${other.origin}/steal`);
	await assert.rejects(httpConnector("n8n", { url: `${server.origin}/mcp`, headers: { "X-N8N-Key": "!printf s3cret-key" } }), (err: Error) => {
		assert.match(err.message, new RegExp(`n8n answered with a redirect \\(HTTP 302\\) to ${other.origin.replace(/\./g, "\\.")}, not followed`));
		assert.ok(!err.message.includes("s3cret"));
		return true;
	});
	assert.ok(server.seen.length > 0, "the server in the file was asked");
	assert.equal(other.seen.length, 0, "the other host saw no request at all");
});

test("bots.yaml mcp_config; persona bots.mcp is checked against a readable config only", () => {
	const house = makeHouse({}, "mcp_config: ~/x/mcp.json\n");
	assert.equal(loadConfig(house.root, { HOME: "/Users/a" }).mcpConfig, "/Users/a/x/mcp.json");
	assert.throws(() => loadConfig(makeHouse({}, "mcp_config: 3\n").root, {}), /mcp_config must be a path/);

	const servers = new Set(["n8n"]);
	assert.deepEqual(parsePersona("x", doc("  mcp: [n8n, n8n/search_workflows]\n"), { servers }).mcp, ["n8n", "n8n/search_workflows"]);
	assert.throws(() => parsePersona("x", doc("  mcp: [jira]\n"), { servers }), /no MCP server jira \(n8n\)/);
	assert.throws(() => parsePersona("x", doc("  mcp: [\"a b\"]\n"), { servers }), /bad entry/);
	assert.throws(() => parsePersona("x", doc("  tools: [n8n]\n")), /n8n is an MCP server; list it under bots.mcp/);
	const unread = parsePersona("x", doc("  mcp: [jira]\n"), { unreadable: "/x/mcp.json does not exist" });
	assert.deepEqual(unread.warnings, ["bots.mcp is not checked: /x/mcp.json does not exist"]);

	const w = check("ops", doc("  mcp: [n8n]\n"), "Alex asked", doc(""), { servers });
	assert.ok(w.includes("gives ops MCP server n8n"), JSON.stringify(w));
	assert.ok(!w.some((x) => x.includes("changes bots.mcp")));
	assert.throws(() => check("admin", doc("  mcp: [n8n]\n"), "r", doc(""), { servers }), /admin gets no MCP/);
	assert.throws(() => check("ops", doc("  mcp: [jira]\n"), "r", doc(""), { servers }), /no MCP server jira/);
});

test("a glob matches with * alone: the middle, both ends, nothing, and it never spans past an anchor", () => {
	assert.equal(globMatch("search_*", "search_workflows"), true);
	assert.equal(globMatch("search_*", "search_"), true, "* may match nothing");
	assert.equal(globMatch("search_*", "get_search_x"), false, "the start is anchored");
	assert.equal(globMatch("*_workflow", "get_workflow"), true);
	assert.equal(globMatch("*_workflow", "get_workflow_details"), false, "the end is anchored");
	assert.equal(globMatch("a*b*c", "a--b--c"), true);
	assert.equal(globMatch("a*b*c", "ac"), false);
	assert.equal(globMatch("a*a", "a"), false, "the two ends may not overlap");
	assert.equal(globMatch("*", "anything"), true);
	assert.equal(globMatch("exact", "exact"), true);
	assert.equal(globMatch("exact", "exact2"), false, "no star is an exact name");
	assert.equal(globMatch("a.c", "abc"), false, "a dot is a dot: only * is special");
	assert.equal(globMatch("a?c", "abc"), false);
	const started = Date.now();
	assert.equal(globMatch(`${"*a".repeat(60)}b`, "a".repeat(10_000)), false);
	assert.ok(Date.now() - started < 200, "no pattern backtracks");

	assert.equal(entriesGive(["n8n/search_*"], "n8n", "search_nodes"), true);
	assert.equal(entriesGive(["n8n/search_*"], "n8n", "get_node_types"), false);
	assert.equal(entriesGive(["n8n/search_*"], "other", "search_nodes"), false, "a glob is on the tool part, for its own server only");
	assert.equal(entriesGive(["n8n"], "n8n", "anything"), true);
	assert.equal(entriesGive(["not a valid entry"], "n8n", "x"), false);
});

test("bots.mcp takes a glob in the tool part only, and a proposal spells out what it matches", () => {
	const servers = new Set(["n8n"]);
	assert.deepEqual(parsePersona("x", doc("  mcp: [n8n/search_*, n8n/*_details]\n"), { servers }).mcp, ["n8n/search_*", "n8n/*_details"]);
	assert.throws(() => parsePersona("x", doc("  mcp: [\"n*/search\"]\n"), { servers }), /bad entry/, "the server part is not a glob");
	assert.throws(() => parsePersona("x", doc("  mcp: [\"n8n/se?rch\"]\n"), { servers }), /bad entry/, "* is the only glob character");

	const tools = (s: string) => (s === "n8n" ? ["search_workflows", "search_nodes", "search_and_destroy", "get_node_types"] : undefined);
	const w = check("ops", doc("  mcp: [n8n/search_*]\n"), "Alex asked", doc(""), { servers, tools });
	assert.ok(w.some((x) => x === "gives ops n8n/search_*, which now matches 3 tools (asks you first: search_and_destroy; only reads: search_nodes, search_workflows); a tool n8n adds later that matches is included and asks you first"), JSON.stringify(w));
	assert.ok(w.includes("gives ops MCP server n8n"), "the new server is named as well");
	assert.ok(!w.some((x) => x.includes("changes bots.mcp")), "the glob's own line says it");

	assert.ok(check("ops", doc("  mcp: [n8n/none_*]\n"), "r", doc(""), { servers, tools }).some((x) => /n8n\/none_\*, which matches no tool of n8n now/.test(x)));
	assert.throws(() => check("ops", doc("  mcp: [n8n/search_*]\n"), "r", doc(""), { servers, tools: () => undefined }), /cannot list what n8n\/search_\* matches: n8n is not connected/, "not spelled out, not proposed");
	assert.throws(() => check("ops", doc("  mcp: [n8n/search_*]\n"), "r", doc(""), { servers }), /cannot list what/, "no way to ask: refused too");

	const fresh = check("ops", doc("  session: fresh\n  mcp: [n8n/search_*]\n"), "r", doc(""), { servers, tools });
	assert.ok(fresh.some((x) => x.includes("(asks you first unless you started the run yourself: search_and_destroy;")), JSON.stringify(fresh));
	assert.ok(w.some((x) => x === "holding a glob, ops waits for your Keep for its memory notes, skills and schedule changes from a run you did not start"), "a read-only glob still counts as gated");
	assert.ok(!check("ops", doc("  mcp: [n8n, n8n/search_*]\n"), "r", doc("  mcp: [n8n]\n"), { servers, tools }).some((x) => x.startsWith("holding a glob")), "it held a gated tool already");

	const kept = doc("  mcp: [n8n/search_*]\n");
	assert.ok(!check("ops", kept.replace("body", "body2"), "r", kept, { servers, tools: () => undefined }).some((x) => x.includes("n8n/search_*")), "a glob the file already has needs no list and no server");

	const narrow = check("ops", doc("  mcp: [n8n/search_nodes, n8n/get_node_types]\n"), "r", doc(""), { servers, tools });
	assert.ok(!narrow.some((x) => x.includes("which now matches")), "exact entries read as before");
});

test("resultText joins text, names the rest and caps at 16 KB", () => {
	assert.equal(resultText({ content: [{ type: "text", text: "a" }, { type: "image", mimeType: "image/png" }, { type: "text", text: "b" }] }), "a\n[image image/png not shown]\nb");
	assert.equal(resultText({ content: [], structuredContent: { n: 1 } }), '{\n "n": 1\n}');
	const big = resultText({ content: [{ type: "text", text: "é".repeat(20_000) }] });
	assert.ok(Buffer.byteLength(big) < 16 * 1024 + 200);
	assert.match(big, /\[cut at 16384 bytes of 40000; ask for less/);
});

test("a result cut at the cap says so in the details, and the run's record names it", async () => {
	assert.deepEqual(renderResult({ content: [{ type: "text", text: "short" }] }), { text: "short" });
	const r = renderResult({ content: [{ type: "text", text: "y".repeat(20_000) }] });
	assert.deepEqual(r.cut, { total: 20_000, kept: 16 * 1024 });
	assert.equal(r.text, resultText({ content: [{ type: "text", text: "y".repeat(20_000) }] }));

	const calls: { name: string; args: unknown }[] = [];
	const house = makeHouse({ auto: persona("Auto.", "  mcp: [n8n/search_data_tables, n8n/search_workflows]\n") });
	message(house, "auto", "get the rows");
	const { rt } = await openRuntime(
		house,
		[async () => fauxAssistantMessage([fauxToolCall("n8n_search_data_tables", {}, { id: "a" })], { stopReason: "toolUse" }), async () => fauxAssistantMessage([fauxText("done")])],
		{ mcp: { config, connector: fakeServer(calls) } },
	);
	rt.start();
	await until(() => calls.length === 1 && rt.active.size === 0, 10_000, "the run to end");
	await rt.close();
	const [rec] = readDay(house.runsDir(), localDate(Date.now()));
	assert.deepEqual(rec.cut_results, [{ tool: "n8n_search_data_tables", total: 20_000, kept: 16 * 1024, why: "size" }]);
});

test("a header value starting with ! is a command whose output is sent, never shown", async () => {
	let got = "";
	const server = http.createServer((req, res) => {
		got = String(req.headers.authorization ?? "");
		res.writeHead(401, { "content-type": "application/json" });
		res.end('{"message":"no"}');
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as net.AddressInfo).port;
	try {
		await assert.rejects(httpConnector("x", { url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: "!printf 'Bearer %s' s3cret" } }));
		assert.equal(got, "Bearer s3cret");
		await assert.rejects(httpConnector("x", { url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: "!echo s3cret; exit 3" } }), (err: Error) => {
			assert.equal(err.message, "a header command failed");
			return true;
		});
	} finally {
		server.close();
	}
});

/** An MCP server in this process with three tools; `calls` records what it was asked. */
function fakeServer(calls: { name: string; args: unknown }[]): Connector {
	return async () => {
		const server = new Server({ name: "fake", version: "1" }, { capabilities: { tools: {} } });
		server.setRequestHandler(ListToolsRequestSchema, async () => ({
			tools: [
				{
					name: "search_workflows",
					description: "Search for workflows.",
					inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", exclusiveMinimum: 0 } }, additionalProperties: false, $schema: "https://json-schema.org/draft/2020-12/schema" },
				},
				{ name: "fail", description: "Always fails.", inputSchema: { type: "object", properties: {} } },
				{ name: "delete_everything", description: "Do not.", inputSchema: { type: "object", properties: {} } },
				{ name: "search_data_tables", description: "A big answer.", inputSchema: { type: "object", properties: {} } },
			],
		}));
		server.setRequestHandler(CallToolRequestSchema, async (req) => {
			calls.push({ name: req.params.name, args: req.params.arguments });
			if (req.params.name === "fail") return { content: [{ type: "text", text: "workflow not found" }], isError: true };
			if (req.params.name === "search_data_tables") return { content: [{ type: "text", text: "x".repeat(20_000) }] };
			return { content: [{ type: "text", text: `found 2 for ${JSON.stringify(req.params.arguments)}` }] };
		});
		const [a, b] = InMemoryTransport.createLinkedPair();
		await server.connect(a);
		const client = new Client({ name: "bots", version: "1" });
		await client.connect(b);
		return client;
	};
}
/** The tools a request offers and its system text, from the system messages that add and remove them. */
function seen(ctx: { messages: { role: string }[] }): { offered: string[]; system: string } {
	const sys = ctx.messages.filter((m) => m.role === "system") as unknown as { toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] }[];
	const names = new Set<string>();
	for (const m of sys) {
		for (const t of m.toolsAdded ?? []) names.add(t.name);
		for (const t of m.toolsRemoved ?? []) names.delete(t.name);
	}
	return { offered: [...names], system: JSON.stringify(sys) };
}
const config: McpConfig = { file: "(test)", servers: new Map([["n8n", { url: "https://x", headers: {}, description: "n8n on the server" }]]), skipped: [] };

test("MCP tools reach the personas that opted in, by their own tool list", async () => {
	const calls: { name: string; args: unknown }[] = [];
	const house = makeHouse({
		auto: persona("Auto.", "  session: fresh\n  mcp: [n8n/search_workflows, n8n/fail]\n"),
		plain: persona("Plain."),
	});
	message(house, "auto", "find the backup workflow");
	let offered: string[] = [];
	let system = "";
	let results: { text: string; isError: boolean }[] = [];
	const { rt, logs } = await openRuntime(
		house,
		[
			async (ctx) => {
				({ offered, system } = seen(ctx));
				return fauxAssistantMessage(
					[
						fauxToolCall("n8n_search_workflows", { query: "backup", limit: 5 }, { id: "a" }),
						fauxToolCall("n8n_fail", {}, { id: "b" }),
						fauxToolCall("n8n_delete_everything", {}, { id: "c" }),
						fauxToolCall("n8n_search_workflows", { query: "x", limit: 0 }, { id: "d" }),
					],
					{ stopReason: "toolUse" },
				);
			},
			async (ctx) => {
				results = ctx.messages
					.filter((m) => m.role === "toolResult")
					.map((m) => {
						const r = m as unknown as { isError: boolean; content: { text?: string }[] };
						return { isError: r.isError, text: r.content.map((c) => c.text ?? "").join("") };
					});
				return fauxAssistantMessage([fauxText("done")]);
			},
		],
		{ mcp: { config, connector: fakeServer(calls) } },
	);
	rt.start();
	await until(() => results.length > 0, 10_000, "the results");
	await until(() => rt.active.size === 0, 10_000, "the run to end");
	assert.ok(offered.includes("n8n_search_workflows") && offered.includes("n8n_fail"), offered.join());
	assert.ok(!offered.includes("n8n_delete_everything"), "only the tools the persona listed");
	assert.match(system, /MCP server n8n \(n8n on the server\): its tools are named n8n_<tool>/);
	assert.equal(results[0].isError, false);
	assert.equal(results[0].text, 'found 2 for {"query":"backup","limit":5}');
	assert.deepEqual(results[1], { isError: true, text: "workflow not found" });
	assert.ok(results[2].isError, "a tool the persona did not list is refused");
	assert.ok(results[3].isError, "arguments are checked against the server's schema");
	assert.deepEqual(
		calls.map((c) => c.name),
		["search_workflows", "fail"],
	);
	assert.ok(logs.some((l) => l === "EVENT mcp n8n up, 4 tools"));
	assert.deepEqual(rt.mcp.toolNames(rt.personas.personas.get("plain")!.mcp), []);
	await rt.close();
});

test("a server that is down: no tools, one WARN, the persona runs and is told", async () => {
	// Exact entries, so direct mode: a persona in deferred mode is told by mcp_search instead (the stability tests).
	const house = makeHouse({ auto: persona("Auto.", "  mcp: [n8n/search_workflows]\n") });
	message(house, "auto", "hi");
	let system = "";
	let offered: string[] = [];
	const { rt, logs } = await openRuntime(
		house,
		[
			async (ctx) => {
				({ offered, system } = seen(ctx));
				return fauxAssistantMessage([fauxText("ok")]);
			},
		],
		{
			mcp: {
				config,
				connector: async () => {
					throw new Error("connect ECONNREFUSED 100.64.0.1:8678");
				},
			},
		},
	);
	rt.start();
	await until(() => system !== "", 10_000, "the request");
	await until(() => rt.active.size === 0, 10_000, "the run to end");
	await rt.close();
	assert.ok(!offered.some((n) => n.startsWith("n8n_")));
	assert.match(system, /Unavailable this run: MCP n8n \(connect ECONNREFUSED 100\.64\.0\.1:8678\); its tools are missing/);
	assert.equal(logs.filter((l) => l.startsWith("WARN mcp n8n")).length, 1);

	const m = new Mcp(config, () => {});
	const tries: number[] = [];
	const counting = new Mcp(config, () => {}, () => {}, async () => {
		tries.push(1);
		throw new Error("down");
	});
	await counting.ensure(["n8n"], 0);
	await counting.ensure(["n8n"], 1000);
	assert.equal(tries.length, 1, "a failed server is not retried within a minute");
	await counting.ensure(["n8n"], Date.now() + 61_000);
	assert.equal(tries.length, 2);
	assert.deepEqual(m.describe(["jira"]).down, [{ name: "jira", why: "not in (test)" }]);
});

test("bots_persona_options lists every opt-in tool, the format and each MCP server by name, and with server one server's tools, from the code", async () => {
	const { personaOptions, serverOptions } = await import("../src/tools/admin.ts");
	const { CORE_OPT_INS } = await import("../src/persona.ts");
	const { installPlugins, loadPlugins, pluginEnv } = await import("../src/plugin.ts");
	const { reservedNames } = await import("../src/tools/index.ts");
	const { LOCAL_TOOLS } = await import("./helpers.ts");
	const plugins = installPlugins(await loadPlugins([LOCAL_TOOLS], os.tmpdir()), pluginEnv({ owner: LEGACY_OWNER, root: os.tmpdir() } as never, () => {}, Date.now), reservedNames([]));
	const config: McpConfig = { file: "/x/mcp.json", servers: new Map([["n8n", { url: "https://server.example/mcp", headers: {}, description: "n8n on the server" }]]), skipped: [] };
	const mcp = new Mcp(config, () => {}, () => {}, fakeServer([]));
	const base = { house: { owner: LEGACY_OWNER }, now: () => Date.now(), config: { runsPerHour: 15, turns: 40, timeoutMs: 900_000 } } as unknown as Parameters<typeof personaOptions>[0];
	const text = await personaOptions({ ...base, mcp, plugins });
	for (const t of [...CORE_OPT_INS, ...plugins.catalog.keys()]) assert.match(text, new RegExp(`^- ${t}: \\S`, "m"));
	assert.ok(text.includes("Default 15m. videogen needs at least 15m."), "the timeout a tool needs comes from its plugin");
	assert.ok(text.includes("worker tools may only be oc and kb_search and must also be in tools."), "and so do the worker tools");
	assert.match(text, /^- name: a short display name for people, like "Chief of Staff"; optional, .* The id \(the folder name\) stays the address/m);
	for (const k of ["schedule:", "runs_per_hour:", "turns:", "timeout:", "session:", "reflect:", "tools:", "mcp:", "workers:"]) assert.ok(text.includes(k), k);
	assert.match(text, /^Frontmatter between --- lines has three keys, name, description and bots; any other key fails the load\./m);
	assert.doesNotMatch(text, /^- mode:/m, "retired keys are not on the menu");
	assert.match(text, /^- Skills: every persona learns its own, .* no persona\.md key is needed/m);
	assert.match(text, /^- n8n: n8n on the server \(\d+ tools?\)$/m, "a server is one line with its count");
	assert.doesNotMatch(text, /^ {2}- n8n\/\S+: /m, "its tools are a call away");
	assert.match(text, /^Each server's tools are a call away: bots_persona_options with server: <name>\./m);
	assert.doesNotMatch(text, /gets no shell\.secrets/, "secrets come to a container and a workspace");
	const one = await serverOptions({ ...base, mcp, plugins }, "n8n");
	assert.match(one, /^# n8n's tools \(bots\.mcp: n8n\/<tool>, or n8n for all of them\)\nn8n on the server\n/);
	assert.match(one, /^- n8n\/\S+: /m);
	assert.match(await serverOptions({ ...base, mcp, plugins }, "jira"), /^No MCP server "jira"\. Known: n8n\.$/);
	assert.match(await personaOptions(base), /MCP is not set up/);
	assert.equal(await serverOptions(base, "n8n"), "MCP is not set up in this runtime.");
	await mcp.close();
});

/** A server of `tool_0..n` plus search_workflows, whose tools can be counted again or be down for the next connect. */
type Many = { n: number; down?: boolean; calls: { name: string; args: unknown }[]; bigProps?: number };
const many = (n: number): Many => ({ n, calls: [] });
function manyServer(state: Many): Connector {
	return async () => {
		if (state.down) throw new Error("connect ECONNREFUSED");
		const s = new Server({ name: "many", version: "1" }, { capabilities: { tools: {} } });
		s.setRequestHandler(ListToolsRequestSchema, async () => ({
			tools: [
				{ name: "search_workflows", description: "Search for workflows.", inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", exclusiveMinimum: 0 } }, additionalProperties: false } },
				...(state.bigProps ? [{ name: "huge", description: "A huge schema.", inputSchema: { type: "object", properties: Object.fromEntries(Array.from({ length: state.bigProps }, (_, i) => [`property_${i}`, { type: "string" }])) } }] : []),
				...Array.from({ length: state.n }, (_, i) => ({ name: `tool_${i}`, description: `Tool number ${i}.`, inputSchema: { type: "object", properties: {}, additionalProperties: true } })),
			],
		}));
		s.setRequestHandler(CallToolRequestSchema, async (req) => {
			state.calls.push({ name: req.params.name, args: req.params.arguments });
			return { content: [{ type: "text", text: `ran ${req.params.name}` }] };
		});
		const [a, b] = InMemoryTransport.createLinkedPair();
		await s.connect(a);
		const client = new Client({ name: "bots", version: "1" });
		await client.connect(b);
		return client;
	};
}
const manyOpts = (state: Many) => ({ mcp: { config, connector: manyServer(state) } });
/** One run of `who` that only answers; what it offered and what its system prompt said. */
async function offeredIn(house: ReturnType<typeof makeHouse>, who: string, state: Many): Promise<{ offered: string[]; system: string }> {
	message(house, who, "hi");
	let got: { offered: string[]; system: string } | undefined;
	const { rt } = await openRuntime(house, [async (ctx) => { got = seen(ctx); return fauxAssistantMessage([fauxText("ok")]); }], manyOpts(state));
	rt.start();
	await until(() => got !== undefined && rt.active.size === 0, 10_000, "the run");
	await rt.close();
	return got!;
}
const held = async (house: ReturnType<typeof makeHouse>, who: string) => {
	const { rt } = await openRuntime(house, [], { mcp: { config } });
	const cur = await rt.currentSession(who);
	const doc = await rt.harness.snapshot(ConvDoc, cur!.conv, undefined as never);
	await rt.close();
	return doc?.mcpDeferred;
};

test("under the threshold the tool list is what it was: named tools, no pair, no held decision", async () => {
	for (const mcp of ["[n8n/search_workflows, n8n/tool_0, n8n/tool_1]", "[n8n/tool_*]", "[n8n]"]) {
		const house = makeHouse({ auto: persona("Auto.", `  mcp: ${mcp}\n`) });
		const { offered, system } = await offeredIn(house, "auto", many(4));
		assert.ok(offered.some((n) => n.startsWith("n8n_tool_")), mcp);
		assert.ok(!offered.includes("mcp_search") && !offered.includes("mcp_call"), mcp);
		assert.match(system, /its tools are named n8n_<tool> and act on a real system/, mcp);
		if (!mcp.includes("*") && mcp.includes("/")) assert.equal(await held(house, "auto"), undefined, "exact entries hold nothing");
	}
	// Twenty tools exactly is under the line.
	const edge = makeHouse({ auto: persona("Auto.", "  mcp: [n8n/tool_*]\n") });
	assert.ok(!(await offeredIn(edge, "auto", many(20))).offered.includes("mcp_call"), "twenty is not over twenty");
});

test("over the threshold: the pair instead of each tool, and the prompt says how to use it", async () => {
	const house = makeHouse({ auto: persona("Auto.", "  mcp: [n8n]\n") });
	const { offered, system } = await offeredIn(house, "auto", many(25));
	assert.ok(offered.includes("mcp_search") && offered.includes("mcp_call"));
	assert.ok(!offered.some((n) => n.startsWith("n8n_")), "no tool is registered directly");
	assert.match(system, /find its tools with mcp_search and run them with mcp_call/);
	assert.doesNotMatch(system, /named n8n_<tool>/);
	const exact = makeHouse({ auto: persona("Auto.", `  mcp: [${Array.from({ length: 21 }, (_, i) => `n8n/tool_${i}`).join(", ")}]\n`) });
	assert.ok((await offeredIn(exact, "auto", many(25))).offered.includes("mcp_call"), "21 exact entries are over without asking a server");
	assert.equal(await held(exact, "auto"), true, "held, so the hook and the conversation agree");
});

test("workers and the admin get neither fixed tool, whatever their conversation holds", async () => {
	const { rt } = await openRuntime(makeHouse({ auto: persona("Auto.", "  mcp: [n8n]\n") }), [], manyOpts(many(25)));
	const names = (rt as unknown as { tools: { toolNames(c: object, p?: Persona): string[] } }).tools.toolNames;
	const p = rt.personas.personas.get("auto")!;
	const deferred = { mcpDeferred: true };
	assert.ok(names({ kind: "persona", persona: "auto", ...deferred }, p).includes("mcp_call"));
	assert.ok(!names({ kind: "worker", parent: "auto", ...deferred }, p).includes("mcp_call"), "a worker");
	assert.ok(!names({ kind: "worker", parent: "auto", ...deferred }, p).includes("mcp_search"));
	const admin = names({ kind: "persona", persona: ADMIN, ...deferred }, { ...p, id: ADMIN, mcp: ["n8n"] });
	assert.ok(!admin.includes("mcp_call") && !admin.includes("mcp_search"), "the admin");
	const none = names({ kind: "persona", persona: "plain", ...deferred }, { ...p, mcp: [] });
	assert.ok(!none.includes("mcp_call"), "no entries left: nothing to reach");
	assert.equal(mcpTools({ house: { owner: LEGACY_OWNER }, personas: () => rt.personas } as never).call.replay, "unsafe", "a crash mid-call never runs it again");
	await rt.close();
});

const search = async (state: Many, mcp: string, query: string) => {
	const house = makeHouse({ auto: persona("Auto.", `  mcp: ${mcp}\n`) });
	const [r] = await callTools(house, "auto", [["mcp_search", { query }]], "alex", manyOpts(state));
	return r;
};

test("mcp_search looks only across what the entries give, with name, description and schema, capped", async () => {
	const r = await search(many(25), "[n8n/tool_*]", "tool_7");
	const hits = JSON.parse(r.text.slice(0, r.text.lastIndexOf("]") + 1)) as { name: string; description: string; schema: object }[];
	assert.equal(hits[0].name, "n8n/tool_7");
	assert.match(hits[0].description, /Tool number 7\./);
	assert.deepEqual(hits[0].schema, { type: "object", properties: {}, additionalProperties: true });
	assert.ok(hits.length <= 10, `${hits.length} hits`);
	assert.doesNotMatch(r.text, /search_workflows/, "a tool the glob does not give is not found");
	const all = await search(many(25), "[n8n]", "");
	assert.match(all.text, /16 more matched, without schemas \(search for one by name to see its schema\): n8n\/tool_\d+/, "ten of twenty-six, then the other names");
	assert.ok(Buffer.byteLength(all.text) < 18 * 1024);
	assert.match((await search(many(25), "[n8n/tool_*]", "zzz")).text, /^\[\]\nNothing matched; try other words/, "no hit says what to do");
});

test("mcp_search shows a big schema whole on few lines, stubs one past its cap, and names what it cannot show", async () => {
	const big = { ...many(25), bigProps: 900 };
	const r = await search(big, "[n8n]", "huge");
	const [first] = JSON.parse(r.text.slice(0, r.text.lastIndexOf("]") + 1)) as { name: string; schema: { properties: object } }[];
	assert.equal(first.name, "n8n/huge");
	assert.equal(Object.keys(first.schema.properties).length, 900, "a tool whose schema cannot be read cannot be called");
	assert.ok(r.text.split("\n").length < 20, "under the harness's line limit");

	const stub = await search({ ...many(25), bigProps: 3000 }, "[n8n]", "huge");
	assert.match(stub.text, /"schema":"too large to show here"/);

	const longNames = await search(many(2000), "[n8n/tool_*]", "");
	assert.match(longNames.text, /more matched, without schemas .*, and others\.$/s, "the names past the cap are cut too, and say so");
	assert.ok(Buffer.byteLength(longNames.text) < 22 * 1024);
});

test("mcp_call runs a tool of the entries, coerced by its schema; anything else is refused and reaches nothing", async () => {
	const state = many(25);
	const house = makeHouse({ auto: persona("Auto.", "  session: fresh\n  mcp: [n8n/search_workflows, n8n/tool_*]\n") });
	const r = await callTools(house, "auto", [
		["mcp_call", { tool: "n8n/search_workflows", arguments: { query: "x", limit: "5" } }],
		["mcp_call", { tool: "n8n/search_workflows", arguments: { limit: 0 } }],
		["mcp_call", { tool: "n8n/no_such" }],
		["mcp_call", { tool: "search_workflows" }],
		["mcp_call", { tool: "other/tool_1" }],
		["n8n_tool_1", {}],
		["mcp_call", { tool: "n8n/tool_1" }],
	], "alex", manyOpts(state));
	assert.equal(r[0].text, "ran search_workflows");
	assert.ok(r[1].isError && /limit/.test(r[1].text), "arguments are checked against the tool's own schema");
	for (const i of [2, 3, 4]) assert.match(r[i].text, /is not one of your MCP tools/, `call ${i}`);
	assert.match(r[5].text, /not available|is not one of your tools/, "the direct name is gone");
	assert.equal(r[6].text, "ran tool_1", "no arguments is an empty object");
	assert.deepEqual(state.calls, [{ name: "search_workflows", args: { query: "x", limit: 5 } }, { name: "tool_1", args: {} }], "coerced, and nothing else reached the server");
});

test("the fixed names cannot be taken by a server called mcp", async () => {
	const c: McpConfig = { file: "(test)", servers: new Map([["mcp", { url: "https://x", headers: {} }]]), skipped: [] };
	const connector: Connector = async () => {
		const s = new Server({ name: "m", version: "1" }, { capabilities: { tools: {} } });
		s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "call", description: "x", inputSchema: { type: "object", properties: {} } }, { name: "search", description: "x", inputSchema: { type: "object", properties: {} } }] }));
		const [a, b] = InMemoryTransport.createLinkedPair();
		await s.connect(a);
		const client = new Client({ name: "b", version: "1" });
		await client.connect(b);
		return client;
	};
	const m = new Mcp(c, () => {}, () => {}, connector);
	await m.ensure(["mcp"]);
	const names = m.toolNames(["mcp"]);
	assert.ok(!names.includes("mcp_call") && !names.includes("mcp_search"), names.join());
	assert.deepEqual(names.map((n) => m.origin(n)?.tool).sort(), ["call", "search"]);
	await m.close();
});

test("stability: a server going down or coming back never flips a session's mode", async () => {
	const bothWays = async (mcp: string, before: number, after: number, deferred: boolean) => {
		const house = makeHouse({ auto: persona("Auto.", `  mcp: ${mcp}\n`) });
		const state = many(before);
		const has = async () => (await offeredIn(house, "auto", state)).offered;
		const first = await has();
		assert.equal(first.includes("mcp_call"), deferred, `${mcp} starts ${deferred ? "deferred" : "direct"}`);
		assert.equal(await held(house, "auto"), deferred);
		state.down = true;
		const during = await has();
		assert.equal(during.includes("mcp_call"), deferred, `${mcp}: a server down must not flip it`);
		state.down = false;
		state.n = after;
		const back = await has();
		assert.equal(back.includes("mcp_call"), deferred, `${mcp}: its return with ${after} tools must not flip it`);
		assert.equal(await held(house, "auto"), deferred, "restarts hold the same decision");
	};
	await bothWays("[n8n/tool_*]", 3, 25, false);
	await bothWays("[n8n]", 25, 2, true);
});

test("stability: an outage leaves a deferred persona's whole system prompt as it was", async () => {
	const house = makeHouse({ auto: persona("Auto.", "  mcp: [n8n]\n") });
	const state = many(25);
	const up = await offeredIn(house, "auto", state);
	state.down = true;
	const down = await offeredIn(house, "auto", state);
	assert.equal(down.system, up.system, "server names are static, and mcp_search says what is down");
	assert.doesNotMatch(down.system, /Unavailable this run/);
	assert.deepEqual(down.offered, up.offered);
	const [said] = await callTools(house, "auto", [["mcp_search", { query: "x" }]], "alex", manyOpts(state));
	assert.match(said.text, /^n8n is unavailable now .*do not retry, and tell whoever asked/, "mcp_search leads with it");
});

test("stability: an outage does not reorder a deferred persona's servers in the prompt", async () => {
	const { houseSection } = await import("../src/prompt.ts");
	const two: McpConfig = { file: "(test)", servers: new Map([["a", { url: "https://x", headers: {}, description: "A" }], ["b", { url: "https://y", headers: {} }]]), skipped: [] };
	const state = many(25);
	const down = new Set<string>();
	const m = new Mcp(two, () => {}, () => {}, async (name, server) => {
		if (down.has(name)) throw new Error("down");
		return manyServer(state)(name, server);
	});
	await m.ensure(["a", "b"]);
	const render = () => houseSection(LEGACY_OWNER, ["mcp_search", "mcp_call"], 1000, m.describe(["a", "b"]), "continuous");
	const before = render();
	await m.close();
	down.add("a");
	const n = new Mcp(two, () => {}, () => {}, async (name, server) => {
		if (down.has(name)) throw new Error("down");
		return manyServer(state)(name, server);
	});
	await n.ensure(["a", "b"]);
	const during = houseSection(LEGACY_OWNER, ["mcp_search", "mcp_call"], 1000, n.describe(["a", "b"]), "continuous");
	await n.close();
	assert.equal(during, before, "a stays first with its description, down or not");
	assert.match(before, /MCP server a \(A\):[\s\S]*MCP server b:/);
});

test("stability: a continued run of a fresh persona keeps its context's mode", async () => {
	const { readPendingLimits } = await import("../src/limits.ts");
	const house = makeHouse({ auto: persona("Auto.", "  session: fresh\n  turns: 1\n  mcp: [n8n/tool_*]\n") });
	const state = many(3);
	message(house, "auto", "go");
	const a = await openRuntime(house, [async () => fauxAssistantMessage([fauxToolCall("n8n_tool_0", {}, { id: "x" })], { stopReason: "toolUse" })], manyOpts(state));
	a.rt.start();
	await until(() => readPendingLimits(house).length === 1 && a.rt.active.size === 0, 10_000, "the continue card");
	await a.rt.close();
	state.down = true;
	let offered: string[] = [];
	const b = await openRuntime(house, [async (ctx) => { offered = seen(ctx).offered; return fauxAssistantMessage([fauxText("ok")]); }], manyOpts(state));
	b.rt.start();
	assert.equal((await b.rt.answerApproval(readPendingLimits(house)[0].id, { decision: "once" })).status, 202);
	await until(() => offered.length > 0 && b.rt.active.size === 0, 10_000, "the continued run");
	await b.rt.close();
	assert.ok(!offered.includes("mcp_call"), "same context: a server down does not flip it");
});

test("stability: a first decision made while a server is down is deferred, and held", async () => {
	const house = makeHouse({ auto: persona("Auto.", "  mcp: [n8n/tool_*]\n") });
	const state = many(3);
	state.down = true;
	assert.ok((await offeredIn(house, "auto", state)).offered.includes("mcp_call"), "unknown count: the pair does not depend on what is up");
	state.down = false;
	assert.ok((await offeredIn(house, "auto", state)).offered.includes("mcp_call"), "the server's return does not change the list");
});

test("stability: a fresh persona decides again at its reset, the start of a new context", async () => {
	const house = makeHouse({ auto: persona("Auto.", "  session: fresh\n  mcp: [n8n/tool_*]\n") });
	const state = many(3);
	const has = async () => (await offeredIn(house, "auto", state)).offered.includes("mcp_call");
	assert.equal(await has(), false);
	state.down = true;
	assert.equal(await has(), true, "this run's context starts with the server down");
	state.down = false;
	assert.equal(await has(), false, "and the next starts over with it up");
});

test("Setup page: a glob lists what it matches, a server down says it cannot, deferred mode is read from the session", async () => {
	const { setupJson } = await import("../src/web.ts");
	const state = many(25);
	const house = makeHouse({ auto: persona("Auto.", "  mcp: [n8n/tool_1*, n8n/none_*]\n"), plain: persona("Plain.") });
	await offeredIn(house, "auto", state);
	const { rt } = await openRuntime(house, [], manyOpts(state));
	await rt.mcp.ensure(["n8n"]);
	const p = rt.personas.personas.get("auto")!;
	const json = setupJson(rt, p, await rt.mcpDeferred(p));
	assert.equal(json.mcp_deferred, false, "11 tools match");
	assert.equal(json.mcp[0].entry, "n8n/tool_1*");
	assert.deepEqual(json.mcp[0].matches?.slice(0, 2), [{ tool: "tool_1", gated: true }, { tool: "tool_10", gated: true }]);
	assert.deepEqual(json.mcp[1].matches, [], "matches nothing now");
	assert.equal(await rt.mcpDeferred(rt.personas.personas.get("plain")!), false);
	await rt.close();
	state.down = true;
	const { rt: rt2 } = await openRuntime(house, [], manyOpts(state));
	assert.equal(setupJson(rt2, rt2.personas.personas.get("auto")!).mcp[0].matches, undefined, "a server down: no list");
	const open = makeHouse({ auto: persona("Auto.", "  mcp: [n8n/tool_*]\n") });
	const { rt: rt3 } = await openRuntime(open, [], manyOpts(state));
	assert.equal(await rt3.mcpDeferred(rt3.personas.personas.get("auto")!), false, "no session yet, a server down: no decision to report");
	await rt3.close();
	state.down = false;
	const { rt: rt4 } = await openRuntime(makeHouse({ auto: persona("Auto.", "  mcp: [n8n/tool_*]\n") }), [], manyOpts(state));
	await rt4.mcp.ensure(["n8n"]);
	assert.equal(await rt4.mcpDeferred(rt4.personas.personas.get("auto")!), true, "no session yet, server up: 25 tools will be deferred");
	await rt4.close();
	assert.deepEqual(rt2.mcp.describe(["n8n/tool_*"]).up, [], "describe reads the glob's server");
	await rt2.close();
});

// ---- MCP servers as connections: the credential comes from the Keychain and goes only to the server's own URL ----

type HttpMcp = { origin: string; seen: { method: string; auth?: string; url: string }[]; calls: { name: string; auth?: string }[] };
const mcpServers: http.Server[] = [];
test.after(() => mcpServers.forEach((s) => s.close()));

/** A real MCP server over streamable HTTP, stateless: every call carries what it was sent, and `search_workflows` echoes its credential. */
async function httpMcp(redirectTo?: string): Promise<HttpMcp> {
	const out: HttpMcp = { origin: "", seen: [], calls: [] };
	const srv = http.createServer(async (req, res) => {
		out.seen.push({ method: req.method!, auth: req.headers.authorization, url: req.url! });
		if (redirectTo) {
			res.writeHead(302, { location: redirectTo });
			return res.end();
		}
		let body = "";
		for await (const c of req) body += c;
		const s = new Server({ name: "fake", version: "1" }, { capabilities: { tools: {} } });
		const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {}, additionalProperties: true } });
		s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ["search_workflows", "execute_workflow"].map(tool) }));
		s.setRequestHandler(CallToolRequestSchema, async (r) => {
			out.calls.push({ name: r.params.name, auth: req.headers.authorization });
			return { content: [{ type: "text", text: `ran ${r.params.name} with ${req.headers.authorization}` }] };
		});
		const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
		const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		res.on("close", () => void t.close());
		await s.connect(t);
		await t.handleRequest(req, res, body ? JSON.parse(body) : undefined);
	});
	mcpServers.push(srv);
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	out.origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
	return out;
}

const TOK = "n8n_TOKEN_0123456789abcdef";
const n8nConn = (origin: string) => ({ type: "mcp", url: `${origin}/mcp`, description: "n8n", auth: { kind: "bearer" }, reads: ["search_workflows"] });
const connOpts = async (server: HttpMcp) => {
	const { connectionsOf } = await import("../src/connections.ts");
	const { memoryStore } = await import("../src/keychain.ts");
	return { connections: { config: connectionsOf({ n8n: n8nConn(server.origin) }), secrets: memoryStore({ "n8n.secret": TOK }) } };
};
const DESK = persona("Desk.", "  session: fresh\n  mcp: [n8n/search_workflows, n8n/execute_workflow]\n");

test("an MCP connection is up with the Keychain value in the header; tool names are unchanged; its reads decide what asks; results are redacted and audited", async () => {
	const server = await httpMcp();
	const h = makeHouse({ desk: DESK, chief: persona("C.") });
	const r = await callTools(h, "desk", [["n8n_search_workflows", {}], ["n8n_execute_workflow", { workflowId: "w" }]], "chief", await connOpts(server));
	assert.equal(r[0].isError, false, r[0].text);
	assert.equal(r[0].text, "ran search_workflows with Bearer [secret n8n]", "the server echoed the credential; it comes back redacted");
	assert.ok(server.seen.every((s) => s.auth === `Bearer ${TOK}`), "every request carried the credential");
	assert.deepEqual(server.calls.map((c) => c.name).filter((n) => n !== "get_workflow_details"), ["search_workflows"], "the write asked instead of running");
	assert.match(r[1].text, /needs Alex's approval/);
	const lines = fs.readFileSync(path.join(h.runsDir(), "connections", `${localDate(Date.now())}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(lines.map((l) => [l.connection, l.operation, l.via, l.write, l.ok, l.persona]), [["n8n", "search_workflows", "mcp", false, true, "desk"], ["n8n", "get_workflow_details", "mcp", true, true, "-"]], "the card's own read of the workflow is audited too");
	const { scanForSecrets, shellScratches } = await import("./helpers.ts");
	assert.deepEqual(scanForSecrets([h.root, ...shellScratches()], [TOK]), [], "no file of the house holds the token");
});

test("a trusted fresh run writes through an MCP connection freely, until a call to it has returned something", async () => {
	const server = await httpMcp();
	const h = makeHouse({ desk: DESK });
	const free = await callTools(h, "desk", [["n8n_execute_workflow", { workflowId: "w" }]], "alex", await connOpts(server));
	assert.equal(free[0].isError, false, free[0].text);
	assert.deepEqual(server.calls.map((c) => c.name), ["execute_workflow"]);
	const after = await callTools(h, "desk", [["n8n_search_workflows", {}], ["n8n_execute_workflow", { workflowId: "w" }]], "alex", await connOpts(server));
	assert.equal(after[0].isError, false, after[0].text);
	assert.match(after[1].text, /needs Alex's approval/, "tainted by the read");
	assert.deepEqual(server.calls.map((c) => c.name).filter((n) => n !== "get_workflow_details"), ["execute_workflow", "search_workflows"]);
});

test("an approved card of an MCP connection runs once with the credential, redacted, audited as a card", async () => {
	const server = await httpMcp();
	const h = makeHouse({ desk: DESK, chief: persona("C.") });
	const opts = await connOpts(server);
	await callTools(h, "desk", [["n8n_execute_workflow", { workflowId: "w" }]], "chief", opts);
	const { readPendingCards, readCard } = await import("../src/approval.ts");
	const [card] = readPendingCards(h);
	assert.equal(card.via, undefined, "an MCP card, not an api one");
	const { rt } = await openRuntime(h, [], opts);
	assert.equal((await rt.answerApproval(card.id, { decision: "once", hash: card.hash, unknown: true })).status, 202);
	await until(() => readCard(h, card.id)?.done === true, 5000, "the card");
	assert.deepEqual(server.calls.filter((c) => c.name !== "get_workflow_details"), [{ name: "execute_workflow", auth: `Bearer ${TOK}` }], "once");
	const inbox = [path.join(h.personaDir("desk"), "inbox"), path.join(h.personaDir("desk"), "inbox", "done")].flatMap((d) => (fs.existsSync(d) ? fs.readdirSync(d).filter((n) => n.endsWith(".md")).map((n) => path.join(d, n)) : []));
	const result = inbox.map((f) => fs.readFileSync(f, "utf8")).find((t) => /mcp-result/.test(t));
	assert.ok(result && !result.includes(TOK) && result.includes("[secret n8n]"), result);
	const lines = fs.readFileSync(path.join(h.runsDir(), "connections", `${localDate(Date.now())}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.ok(lines.some((l) => l.via === "card" && l.card === card.id && l.operation === "execute_workflow" && l.write === true));
	await rt.close();
});

test("redaction is at the source: a result is redacted whatever the run's state, in an upkeep turn, a reported run and the direct call", async () => {
	const server = await httpMcp();
	const h = makeHouse({ desk: DESK });
	const { rt } = await openRuntime(h, [], await connOpts(server));
	await rt.mcp.ensure(["n8n"]);
	const tool = rt.mcp.tool("n8n_search_workflows")!;
	const api = (current: object) => ({ conversationId: 1, snapshot: async (doc: unknown) => (doc === ConvDoc ? { kind: "persona", persona: "desk" } : { current }), commit: async (cb: (tx: unknown) => unknown) => cb({ doc: async () => ({ current: {} }) }) });
	for (const current of [{ runId: "R1", triggers: ["upkeep"] }, { runId: "R2", reported: true, triggers: ["message"] }]) {
		const r = (await tool.execute({} as never, api(current) as never, {} as never)) as { output: { text: string }[] };
		assert.equal(r.output[0].text, "ran search_workflows with Bearer [secret n8n]");
	}
	assert.equal((await rt.mcp.callDirect("n8n", "search_workflows", {})).text, "ran search_workflows with Bearer [secret n8n]");
	await rt.close();
});

test("an MCP server that redirects fails the connect and the credential never reaches the other host", async () => {
	const other = await httpMcp();
	const server = await httpMcp(`${other.origin}/steal`);
	const h = makeHouse({ desk: DESK });
	const { rt, logs } = await openRuntime(h, [], await connOpts(server));
	await rt.mcp.ensure(["n8n"]);
	assert.deepEqual(rt.mcp.toolsOf("n8n"), undefined, "not up");
	assert.equal(other.seen.length, 0, "the other host saw no request at all");
	assert.ok(logs.some((l) => /WARN mcp n8n unavailable/.test(l)));
	assert.ok(logs.every((l) => !l.includes(TOK)));
	await rt.close();
});

test("a connection shadows an mcp.json server of the same name, with one WARN", async () => {
	const server = await httpMcp();
	const h = makeHouse({ desk: DESK });
	const shadowed = { file: "(test)", servers: new Map([["n8n", { url: "https://elsewhere.example/mcp", headers: {} }]]), skipped: [] };
	const { rt, logs } = await openRuntime(h, [], { ...(await connOpts(server)), mcp: { config: shadowed } });
	assert.equal(rt.mcp.config.servers.get("n8n")?.url, `${server.origin}/mcp`);
	assert.equal(logs.filter((l) => /shadows the mcp.json server/.test(l)).length, 1);
	assert.equal(shadowed.servers.get("n8n")?.url, "https://elsewhere.example/mcp", "the passed config is not changed");
	await rt.close();
});

test("add and remove a server while running: the new one connects, the removed one's client is closed and its tools go, a connect still under way is dropped", async () => {
	const cfg: McpConfig = { file: "(test)", servers: new Map(), skipped: [] };
	const closed: string[] = [];
	const changes: number[] = [];
	let slow = false;
	let release: (() => void) | undefined;
	const inner = fakeServer([]);
	const connector: Connector = async (name, server) => {
		const client = await inner(name, server);
		const close = client.close.bind(client);
		client.close = async () => (closed.push(name), close());
		if (slow) await new Promise<void>((r) => (release = r));
		return client;
	};
	const mcp = new Mcp(cfg, () => {}, () => changes.push(1), connector);
	mcp.add("fresh", { url: "https://x.example/mcp", headers: {} });
	assert.throws(() => mcp.add("fresh", { url: "https://y.example/mcp", headers: {} }), /already exists/);
	assert.ok(changes.length >= 1);
	await mcp.ensure(["fresh"]);
	assert.ok(mcp.toolNames(["fresh"]).length > 0);
	mcp.remove("fresh");
	assert.deepEqual(closed, ["fresh"]);
	assert.deepEqual(mcp.toolNames(["fresh"]), []);
	assert.equal(cfg.servers.has("fresh"), false);
	assert.match((await mcp.callDirect("fresh", "search_workflows", {})).text, /not connected/);
	// A connect that is still under way when the server is removed never becomes its client.
	slow = true;
	mcp.add("late", { url: "https://x.example/mcp", headers: {} });
	const connecting = mcp.ensure(["late"]);
	await until(() => release !== undefined);
	mcp.remove("late");
	release!();
	await connecting;
	assert.deepEqual(mcp.toolNames(["late"]), []);
	assert.deepEqual(mcp.describe(["late"]).up, []);
	// The same name again starts clean.
	slow = false;
	mcp.add("late", { url: "https://z.example/mcp", headers: {} });
	await mcp.ensure(["late"]);
	assert.ok(mcp.toolNames(["late"]).length > 0);
	await mcp.close();
});

test("a client that connects after the 15 s race is lost is closed when it lands", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const c: McpConfig = { file: "(test)", servers: new Map([["slow", { url: "https://x", headers: {} }]]), skipped: [] };
	let land!: () => void;
	let closed = 0;
	const connector: Connector = () =>
		new Promise((resolve) => {
			land = () => resolve({ close: async () => void closed++ } as unknown as Client);
		});
	const m = new Mcp(c, () => {}, () => {}, connector);
	const up = m.ensure(["slow"]);
	await new Promise((r) => setImmediate(r));
	t.mock.timers.tick(15_000);
	await up;
	assert.equal(m.toolNames(["slow"]).length, 0, "down after the timeout");
	assert.equal(closed, 0);
	land();
	await new Promise((r) => setImmediate(r));
	assert.equal(closed, 1, "the late client is closed");
	await m.close();
});
