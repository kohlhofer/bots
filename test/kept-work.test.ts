// What a run that filled its context kept: a read is no work (a core read tool, or an MCP or connection read by the gate), a refusal is none, and only a
// result that starts with the block's own words, as an error, says the run was stopped.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { RUN_STOP_TOKENS, STOP_TEXT } from "../src/budget.ts";
import { readClass } from "../src/clear.ts";
import type { Connector, McpConfig } from "../src/mcp.ts";
import { loadAll } from "../src/persona.ts";
import { contextStopped, keptWork, localDate, readDay } from "../src/records.ts";
import { TaskBoard } from "../src/tasks.ts";
import { delivered, makeHouse, message, openRuntime, persona, until } from "./helpers.ts";

const coreReads = readClass(undefined, "mcp_call", "connection_call");
const results = (rs: { name: string; text: string; isError?: boolean }[]) => rs.map((r, i) => ({ kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: `c${i}`, toolName: r.name, isError: r.isError ?? false, content: [{ type: "text", text: r.text }] }] }) as unknown as EntryRecord);
const calls = (cs: { name: string; args?: unknown }[]) => ({ kind: "pi.assistant", model: [{ role: "assistant", content: cs.map((c, i) => ({ type: "toolCall", id: `c${i}`, name: c.name, arguments: c.args ?? {} })), stopReason: "toolUse" }] }) as unknown as EntryRecord;

test("a refusal returned as text is not work kept", () => {
	const entries = results([{ name: "read_file", text: "data" }, { name: "bots_remember", text: "Not saved: keep a note under 4 KB." }, { name: "bots_send", text: "Not sent: the text is over 16384 bytes." }, { name: "write_file", text: STOP_TEXT, isError: true }]);
	assert.equal(contextStopped(entries), true);
	assert.equal(keptWork(entries, coreReads), 0);
});

test("a read that quotes the stop phrase is not a stopped run, and neither is a success that starts with it", () => {
	assert.equal(contextStopped(results([{ name: "recall", text: "run 01X summary: both writes came back 'Not run: this run's context is full.' so I ..." }])), false);
	assert.equal(contextStopped(results([{ name: "recall", text: STOP_TEXT }])), false, "no error flag: not a block");
	assert.equal(contextStopped(results([{ name: "write_file", text: STOP_TEXT, isError: true }])), true);
	assert.equal(contextStopped(results([{ name: "write_file", text: `<harness>\n[error] Tool call blocked: ${STOP_TEXT}\n</harness>`, isError: true }])), true, "as pi-durable wraps a block");
	assert.equal(contextStopped(results([{ name: "shell", text: `exit 1: ${STOP_TEXT}`, isError: true }])), false);
});

test("the shape of the 11-23 metrics run: a skill read, forty n8n reads and two blocked writes kept no work", () => {
	const g = { isGated: (s: string, t: string) => !(s === "n8n" && ["get_data_table_rows", "search_workflow_executions"].includes(t)), isWrite: () => true, origin: (n: string) => (n.startsWith("n8n_") ? { server: "n8n", tool: n.slice(4) } : undefined) };
	const isRead = readClass(g, "mcp_call", "connection_call");
	const names = ["bots_skill_read", "n8n_search_workflow_executions", ...Array.from({ length: 40 }, () => "n8n_get_data_table_rows")];
	const entries = [calls(names.map((name) => ({ name }))), ...results(names.map((name) => ({ name, text: "rows" }))), ...results([{ name: "write_file", text: STOP_TEXT, isError: true }, { name: "write_file", text: STOP_TEXT, isError: true }])];
	assert.equal(contextStopped(entries), true);
	assert.equal(keptWork(entries, isRead), 0, "reads are not writes");
	assert.equal(keptWork(entries, readClass(undefined, "mcp_call", "connection_call")), 41, "without the gate the same reads count: the classifier is what decides");
	// An MCP tool the gate does not list, and a mcp_call or connection_call write, are work.
	const write = [calls([{ name: "n8n_update_workflow" }]), ...results([{ name: "n8n_update_workflow", text: "ok" }])];
	assert.equal(keptWork(write, isRead), 1);
	assert.equal(keptWork([calls([{ name: "mcp_search" }]), ...results([{ name: "mcp_search", text: "tools" }])], coreReads), 0, "mcp_search only reads");
});

const config: McpConfig = { file: "(test)", servers: new Map([["n8n", { url: "https://x", headers: {} }]]), skipped: [] };
const server: Connector = async () => {
	const s = new Server({ name: "fake", version: "1" }, { capabilities: { tools: {} } });
	s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "get_data_table_rows", description: "Rows.", inputSchema: { type: "object", properties: {} } }] }));
	s.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text", text: "r".repeat(8000) }] }));
	const [a, b] = InMemoryTransport.createLinkedPair();
	await s.connect(a);
	const client = new Client({ name: "bots", version: "1" });
	await client.connect(b);
	return client;
};

// write_file is a save tool, blocked only at the hard line: this run is stopped on reads past the stop line.
test("a run that read n8n until its context filled and wrote nothing ends failed, context_full, with one notice", async () => {
	const house = makeHouse({ p: persona("P.", "  mcp: [n8n/get_data_table_rows]\n") });
	message(house, "p", "x".repeat((RUN_STOP_TOKENS - 9000) * 4));
	const read = (i: number) => fauxToolCall("n8n_get_data_table_rows", {}, { id: `r${i}` });
	const { rt } = await openRuntime(
		house,
		[
			async () => fauxAssistantMessage([read(0), read(1), read(2), read(3), read(4)], { stopReason: "toolUse" }),
			async () => fauxAssistantMessage([fauxText("done")]),
		],
		{ mcp: { config, connector: server } },
		fauxProvider({ models: [{ id: "big", contextWindow: 262_144, maxTokens: 32_768 }] }),
	);
	rt.start();
	await until(() => rt.active.size === 0 && readDay(house.runsDir(), localDate(Date.now())).some((r) => r.status !== "running"), 15_000, "the run to end");
	await rt.close();
	const rec = readDay(house.runsDir(), localDate(Date.now())).find((r) => !r.triggers.includes("upkeep"))!;
	assert.equal(rec.context_stopped, true, "the later reads were blocked");
	assert.equal(rec.status, "failed");
	assert.equal(rec.outcome, "context_full");
	assert.equal(delivered(house, "alex").filter((m) => m.meta.id === `run-failed-${rec.id}`).length, 1);
});

// Only a plain persona run is failed for it: a goal round's reply goes to the judge, and a worker's deliverable is its report.
test("a goal round that filled its context and only read stays succeeded: the judge reads its reply", async () => {
	const house = makeHouse({ ops: persona("Ops.", "", "z".repeat(RUN_STOP_TOKENS * 4)) });
	let judged = false;
	const model = async (ctx: { messages: unknown[] }) => {
		if (JSON.stringify(ctx.messages).includes("You judge whether a persona")) {
			judged = true;
			return fauxAssistantMessage([fauxText("DONE: read it")]);
		}
		return ctx.messages.some((m) => (m as { role: string }).role === "toolResult") ? fauxAssistantMessage([fauxText("Read it.")]) : fauxAssistantMessage([fauxToolCall("list_files", {}, { id: "l" })], { stopReason: "toolUse" });
	};
	const { rt } = await openRuntime(house, Array(10).fill(model), {}, fauxProvider({ models: [{ id: "big", contextWindow: 262_144, maxTokens: 32_768 }] }));
	rt.start();
	rt.goals.set("ops", "Read the files");
	await until(() => judged && rt.active.size === 0, 15_000, "the goal round and its judge");
	await rt.close();
	const rec = readDay(house.runsDir(), localDate(Date.now())).find((r) => r.persona === "ops" && !r.triggers.includes("upkeep"))!;
	assert.equal(rec.context_stopped, true, "the read was blocked");
	assert.equal(rec.status, "succeeded");
});

test("a worker that filled its context and only read stays succeeded: its report is its work", async () => {
	const house = makeHouse({ boss: persona("Boss.", "  workers: {daily: 2}\n") });
	for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(house.root, "work", `w${i}.txt`), `file ${i}\n`.repeat(2000));
	message(house, "boss", "Hand the reading to a worker.");
	const model = async (ctx: { messages: { role: string }[] }) => {
		const read = ctx.messages.some((m) => m.role === "toolResult");
		if (JSON.stringify(ctx.messages).includes("# bots worker ")) return read ? fauxAssistantMessage([fauxText("Read what fit.")]) : fauxAssistantMessage(Array.from({ length: 40 }, (_v, i) => fauxToolCall("read_file", { path: `w${i}.txt` }, { id: `w${i}` })), { stopReason: "toolUse" });
		if (!read && JSON.stringify(ctx.messages.findLast((m) => m.role === "user")).includes("Hand the reading")) return fauxAssistantMessage([fauxToolCall("bots_spawn", { brief: "Read work/w0.txt to work/w39.txt." }, { id: "s" })], { stopReason: "toolUse" });
		return fauxAssistantMessage([fauxText("ok")]);
	};
	const { rt } = await openRuntime(house, Array(10).fill(model), {}, fauxProvider({ models: [{ id: "big", contextWindow: 262_144, maxTokens: 32_768 }] }));
	rt.start();
	await until(() => readDay(house.runsDir(), localDate(Date.now())).some((r) => r.worker && r.status !== "running"), 20_000, "the worker to end");
	await rt.close();
	const worker = readDay(house.runsDir(), localDate(Date.now())).find((r) => r.worker)!;
	assert.equal(worker.context_stopped, true, "reads past the stop line were blocked");
	assert.equal(worker.status, "succeeded");
});

test("a task's run that filled its context is retried by the board and not told to the owner each time: its blocked notice is the one", async () => {
	const house = makeHouse({ ops: persona("Tasker.", "  session: fresh\n  tools: [tasks]\n", "z".repeat(RUN_STOP_TOKENS * 4)) });
	const board = new TaskBoard(house, { hopLimit: 4, tasksDaily: 20 }, Date.now, () => {}, () => loadAll(house.root));
	const made = board.create({ id: "AAA", creator: "alex", depth: 0, title: "Read it", body: "do it", assignee: "ops" });
	assert.ok(made.ok);
	const model = async (ctx: { messages: { role: string }[] }) => (ctx.messages.some((m) => m.role === "toolResult") ? fauxAssistantMessage([fauxText("Read it.")]) : fauxAssistantMessage([fauxToolCall("list_files", {}, { id: "l" })], { stopReason: "toolUse" }));
	const { rt } = await openRuntime(house, Array(12).fill(model), {}, fauxProvider({ models: [{ id: "big", contextWindow: 262_144, maxTokens: 32_768 }] }));
	rt.start();
	await until(() => board.read("AAA")!.state === "blocked", 10_000, "the task to block");
	await until(() => rt.active.size === 0, 10_000, "the runs to end");
	await rt.close();
	const recs = readDay(house.runsDir(), localDate(Date.now())).filter((r) => r.persona === "ops");
	assert.deepEqual(recs.map((r) => r.outcome), ["context_full", "context_full", "context_full"]);
	const notices = delivered(house, "alex");
	assert.equal(notices.filter((m) => String(m.meta.id).startsWith("run-failed-")).length, 0, "no per-attempt notice");
	assert.equal(notices.filter((m) => /without being completed 3 times/.test(m.body)).length, 1, "the board's one");
});
