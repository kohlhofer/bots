// A call that fails drops only the connection it used: a late failure from a replaced connection leaves the new one up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Mcp, type Connector, type McpConfig } from "../src/mcp.ts";
import { until } from "./helpers.ts";

type Fake = { listTools(): Promise<unknown>; callTool(): Promise<unknown>; close(): Promise<void>; closed: boolean };

const setup = () => {
	const cfg: McpConfig = { file: "(test)", servers: new Map([["srv", { url: "https://x.example/mcp", headers: {} }]]), skipped: [] };
	const clients: Fake[] = [];
	const calls: ((e?: Error) => void)[] = [];
	const connector: Connector = async () => {
		const c: Fake = {
			closed: false,
			listTools: async () => ({ tools: [{ name: "t", inputSchema: { type: "object", properties: {} } }] }),
			// Each call hangs until the test settles it.
			callTool: () => new Promise((resolve, reject) => calls.push((e) => (e ? reject(e) : resolve({ content: [{ type: "text", text: "ok" }] })))),
			close: async () => void (c.closed = true),
		};
		clients.push(c);
		return c as never;
	};
	return { mcp: new Mcp(cfg, () => {}, () => {}, connector), clients, calls };
};

test("a failure on the current connection drops it and reconnects", async () => {
	const { mcp, clients, calls } = setup();
	await mcp.ensure(["srv"]);
	const call = mcp.callDirect("srv", "t", {});
	await until(() => calls.length === 1);
	calls[0](new Error("socket hang up"));
	assert.match((await call).text, /did not report back/);
	await until(() => clients.length === 2 && mcp.toolNames(["srv"]).length > 0);
	assert.equal(clients[0].closed, true);
	assert.equal(clients[1].closed, false);
	await mcp.close();
});

test("a late failure from a replaced connection leaves the new one up", async () => {
	const { mcp, clients, calls } = setup();
	await mcp.ensure(["srv"]);
	const slow = mcp.callDirect("srv", "t", {});
	const fast = mcp.callDirect("srv", "t", {});
	await until(() => calls.length === 2);
	// The second call fails first: the connection drops and reconnects.
	calls[1](new Error("reset"));
	await fast;
	await until(() => clients.length === 2 && mcp.toolNames(["srv"]).length > 0);
	// The first call, still on the old client, now fails too.
	calls[0](new Error("late reset"));
	await slow;
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(clients.length, 2, "no third connection");
	assert.equal(clients[1].closed, false, "the new client stays open");
	assert.ok(mcp.toolNames(["srv"]).length > 0, "its tools stay");
	await mcp.close();
});
