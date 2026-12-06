// Undo on a call a grant let through: the opposite Gmail label change, made once as the owner, through the use's own server.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { JsonObject } from "@earendil-works/pi-durable";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { readCard, readPendingCards } from "../src/approval.ts";
import { recentUses } from "../src/grants.ts";
import type { Connector, McpConfig } from "../src/mcp.ts";
import { inverseOf, readUndone } from "../src/undo.ts";
import { localDate, localIso } from "../src/records.ts";
import { callTools, makeHouse, openRuntime, persona, until } from "./helpers.ts";

const config: McpConfig = { file: "(test)", servers: new Map([["composio-gmail", { url: "https://x", headers: {} }]]), skipped: [] };
function server(calls: { name: string; args: unknown }[], fail = false): Connector {
	return async () => {
		const s = new Server({ name: "fake", version: "1" }, { capabilities: { tools: {} } });
		s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "GMAIL_BATCH_MODIFY_MESSAGES", description: "x", inputSchema: { type: "object", properties: {}, additionalProperties: true } }] }));
		s.setRequestHandler(CallToolRequestSchema, async (req) => {
			calls.push({ name: req.params.name, args: req.params.arguments });
			return fail ? { content: [{ type: "text", text: "quota" }], isError: true } : { content: [{ type: "text", text: "ok" }] };
		});
		const [a, b] = InMemoryTransport.createLinkedPair();
		await s.connect(a);
		const c = new Client({ name: "bots", version: "1" });
		await c.connect(b);
		return c;
	};
}
const DESK = persona("Desk.", "  session: fresh\n  mcp: [composio-gmail/GMAIL_BATCH_MODIFY_MESSAGES]\n");
const CALL = (ids: string[]): [string, JsonObject] => ["composio-gmail_GMAIL_BATCH_MODIFY_MESSAGES", { messageIds: ids, addLabelIds: ["Label_40"], removeLabelIds: ["UNREAD", "INBOX"] }];

test("inverseOf: a label change swaps what it added and removed; nothing for another tool, cut arguments or no ids", () => {
	const u = { at: "", grant: "g", persona: "p", run: "", server: "s", tool: "GMAIL_BATCH_MODIFY_MESSAGES" };
	assert.deepEqual(inverseOf({ ...u, args: '{"addLabelIds":["A"],"messageIds":["m"]}' }), { tool: "GMAIL_BATCH_MODIFY_MESSAGES", args: { messageIds: ["m"], addLabelIds: [], removeLabelIds: ["A"] } });
	assert.equal(inverseOf({ ...u, args: '{"addLabelIds":["A"],"messageIds":[]}' }), undefined);
	assert.equal(inverseOf({ ...u, args: '{"messageIds":["m"]}' }), undefined, "a change of nothing");
	assert.equal(inverseOf({ ...u, args: '{"addLabelIds":["A"],"messageIds":["m"]...' }), undefined, "cut at 1 KB");
	assert.equal(inverseOf({ ...u, tool: "GMAIL_SEND_EMAIL", args: "{}" }), undefined);
});

test("Undo makes the opposite call once through the same server, and a second press is refused", async () => {
	const calls: { name: string; args: unknown }[] = [];
	const opts = { mcp: { config, connector: server(calls) } };
	const h = makeHouse({ desk: DESK, chief: persona("C.") });
	await callTools(h, "desk", [CALL(["m1"])], "chief", opts);
	const [card] = readPendingCards(h);
	const { rt } = await openRuntime(h, [], opts);
	assert.equal((await rt.answerApproval(card.id, { decision: "once", hash: card.hash, always: { keys: [], deny: { addLabelIds: ["TRASH"] } } })).status, 202);
	await until(() => readCard(h, card.id)?.done === true, 5000, "the card to finish");
	await rt.close();
	await callTools(h, "desk", [CALL(["m2", "m3"])], "chief", opts);
	assert.equal(calls.length, 2, "the card's call and the granted one");
	const [use] = recentUses(h, Date.now());
	assert.match(use.id ?? "", /^use_[0-9A-Z]{26}$/);
	assert.equal(use.ran, "went", "the call's outcome is kept once its result is in");
	const { rt: rt2 } = await openRuntime(h, [], opts);
	assert.equal((await rt2.undoUse("use_nope")).status, 400);
	const out = await rt2.undoUse(use.id!);
	assert.equal(out.status, 200, JSON.stringify(out.body));
	assert.deepEqual(calls.at(-1), { name: "GMAIL_BATCH_MODIFY_MESSAGES", args: { messageIds: ["m2", "m3"], addLabelIds: ["UNREAD", "INBOX"], removeLabelIds: ["Label_40"] } });
	assert.equal(readUndone(h, Date.now()).get(use.id!)?.ok, true);
	assert.equal((await rt2.undoUse(use.id!)).status, 409);
	assert.equal(calls.length, 3, "once");
	await rt2.close();
	assert.equal(fs.existsSync(path.join(h.runsDir(), "grants")), false, "no use or undo file is written: the decision log holds both");
	const log = fs.readFileSync(path.join(h.runsDir(), "decisions", `${localDate(Date.now()).slice(0, 7)}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	const allowed = log.find((d) => d.kind === "allowed" && d.use === use.id);
	assert.deepEqual(allowed.inverse, { tool: "GMAIL_BATCH_MODIFY_MESSAGES", args: { messageIds: ["m2", "m3"], addLabelIds: ["UNREAD", "INBOX"], removeLabelIds: ["Label_40"] } }, "the one value the log keeps: what Undo calls");
	assert.deepEqual(log.filter((d) => d.kind === "undo").map((d) => d.outcome), ["making the call that takes it back", "it went through"]);
});

test("a use and an undo from before the switch are still read from the older files: Activity lists it, and Undo refuses it, as its outcome was never kept", async () => {
	const calls: { name: string; args: unknown }[] = [];
	const opts = { mcp: { config, connector: server(calls) } };
	const h = makeHouse({ desk: DESK });
	const now = Date.now();
	const dir = path.join(h.runsDir(), "grants");
	fs.mkdirSync(dir, { recursive: true });
	const old = (id: string, ms: number) => ({ id, at: localIso(ms), grant: "grant_01KB0000000000000000000000", persona: "desk", run: "R", server: "composio-gmail", tool: "GMAIL_BATCH_MODIFY_MESSAGES", args: '{"addLabelIds":["A"],"messageIds":["m9"]}' });
	const a = "use_01KB0000000000000000000001";
	const b = "use_01KB0000000000000000000002";
	fs.writeFileSync(path.join(dir, `${localDate(now - 60_000)}.jsonl`), `${JSON.stringify(old(a, now - 60_000))}\n${JSON.stringify(old(b, now - 30_000))}\n`);
	fs.writeFileSync(path.join(dir, "undone.jsonl"), `${JSON.stringify({ at: localIso(now - 10_000), use: b, ok: true })}\n`);
	assert.deepEqual(recentUses(h, now).map((u) => u.id), [b, a]);
	assert.equal(recentUses(h, now)[1].ran, undefined);
	const { rt } = await openRuntime(h, [], opts);
	assert.equal((await rt.undoUse(b)).status, 409, "undone before the switch");
	const out = await rt.undoUse(a);
	assert.equal(out.status, 409);
	assert.match((out.body as { error: string }).error, /was not recorded/);
	assert.equal(calls.length, 0, "nothing is called for a use not known to have gone through");
	await rt.close();
	assert.equal(fs.readFileSync(path.join(dir, "undone.jsonl"), "utf8").trim().split("\n").length, 1, "the older file is not written");
});

test("a granted call that failed has no Undo, and a use with no recorded outcome is refused", async () => {
	const calls: { name: string; args: unknown }[] = [];
	const h = makeHouse({ desk: DESK, chief: persona("C.") });
	const ok = { mcp: { config, connector: server(calls) } };
	await callTools(h, "desk", [CALL(["m1"])], "chief", ok);
	const [card] = readPendingCards(h);
	const { rt } = await openRuntime(h, [], ok);
	await rt.answerApproval(card.id, { decision: "once", hash: card.hash, always: { keys: [] } });
	await until(() => readCard(h, card.id)?.done === true, 5000, "the card to finish");
	await rt.close();
	// The server refuses the granted call: the use is written before it runs, and its outcome after.
	await callTools(h, "desk", [CALL(["m2"])], "chief", { mcp: { config, connector: server(calls, true) } });
	const [use] = recentUses(h, Date.now());
	assert.equal(use.ran, "failed");
	const before = calls.length;
	const { rt: rt2 } = await openRuntime(h, [], ok);
	const out = await rt2.undoUse(use.id!);
	assert.equal(out.status, 409);
	assert.match((out.body as { error: string }).error, /did not go through/);
	// A use whose outcome line is missing (bots stopped during the call): an allowed line alone.
	const file = path.join(h.runsDir(), "decisions", `${localDate(Date.now()).slice(0, 7)}.jsonl`);
	const allowed = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((d) => d.use === use.id && d.kind === "allowed");
	const lone = "use_01KB0000000000000000000009";
	fs.appendFileSync(file, `${JSON.stringify({ ...allowed, use: lone, at: localIso(Date.now()) })}\n`);
	assert.equal((await rt2.undoUse(lone)).status, 409);
	assert.equal(calls.length, before, "no inverse call was made");
	await rt2.close();
});

test("an undo the server refuses is not tried again and says it may not have gone through", async () => {
	const calls: { name: string; args: unknown }[] = [];
	const h = makeHouse({ desk: DESK, chief: persona("C.") });
	const ok = { mcp: { config, connector: server(calls) } };
	await callTools(h, "desk", [CALL(["m1"])], "chief", ok);
	const [card] = readPendingCards(h);
	const { rt } = await openRuntime(h, [], ok);
	await rt.answerApproval(card.id, { decision: "once", hash: card.hash, always: { keys: [] } });
	await until(() => readCard(h, card.id)?.done === true, 5000, "the card to finish");
	await rt.close();
	await callTools(h, "desk", [CALL(["m2"])], "chief", ok);
	const [use] = recentUses(h, Date.now());
	const { rt: rt2 } = await openRuntime(h, [], { mcp: { config, connector: server(calls, true) } });
	assert.equal((await rt2.undoUse(use.id!)).status, 502);
	assert.equal(readUndone(h, Date.now()).get(use.id!)?.ok, false);
	assert.equal((await rt2.undoUse(use.id!)).status, 409);
	await rt2.close();
});
