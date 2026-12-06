// A deleted persona's state in runs/ goes with it: one made again under the same id inherits no grant, card, held change, standing keep or open surface.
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
import { readGrants } from "../src/grants.ts";
import { readPendingSaves, readSave } from "../src/held-saves.ts";
import type { Connector, McpConfig } from "../src/mcp.ts";
import { keepsNotes, readNote, readPendingNotes, setKeeps } from "../src/notes.ts";
import { effectiveState, listSurfaces } from "../src/surface.ts";
import { callTools, makeHouse, openRuntime, persona, until } from "./helpers.ts";

const config: McpConfig = { file: "(test)", servers: new Map([["composio-gmail", { url: "https://x", headers: {} }]]), skipped: [] };
function server(calls: unknown[]): Connector {
	return async () => {
		const s = new Server({ name: "fake", version: "1" }, { capabilities: { tools: {} } });
		s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "GMAIL_BATCH_MODIFY_MESSAGES", description: "x", inputSchema: { type: "object", properties: {}, additionalProperties: true } }] }));
		s.setRequestHandler(CallToolRequestSchema, async (req) => {
			calls.push(req.params.arguments);
			return { content: [{ type: "text", text: "ok" }] };
		});
		const [a, b] = InMemoryTransport.createLinkedPair();
		await s.connect(a);
		const c = new Client({ name: "bots", version: "1" });
		await c.connect(b);
		return c;
	};
}
const DESK = persona("Desk.", "  session: fresh\n  mcp: [composio-gmail/GMAIL_BATCH_MODIFY_MESSAGES]\n");
const CALL = (label: string): [string, JsonObject] => ["composio-gmail_GMAIL_BATCH_MODIFY_MESSAGES", { messageIds: ["m1"], addLabelIds: [label] }];

test("a persona deleted and made again under the same id starts with no grant, card, held change, standing keep or open surface", async () => {
	const calls: unknown[] = [];
	const opts = { mcp: { config, connector: server(calls) } };
	const h = makeHouse({ desk: DESK, chief: persona("C.") });
	// A grant for the label Label_1, made on a card.
	await callTools(h, "desk", [CALL("Label_1")], "chief", opts);
	const [first] = readPendingCards(h);
	const { rt } = await openRuntime(h, [], opts);
	assert.equal((await rt.answerApproval(first.id, { decision: "once", hash: first.hash, always: { keys: ["addLabelIds"] } })).status, 202);
	await until(() => readCard(h, first.id)?.done === true, 5000, "the card to finish");
	await rt.close();
	assert.equal(readGrants(h).length, 1);
	// A run chief started: a card for another label, a held note, a held skill and a question shown to the owner.
	await callTools(h, "desk", [CALL("Label_2"), ["bots_remember", { note: "Ana prefers mornings" }], ["bots_skill_save", { name: "triage", summary: "s", content: "c" }], ["bots_ui_choice", { question: "Which day?", options: ["Tue", "Wed"] }]], "chief", opts);
	const [card] = readPendingCards(h);
	const [note] = readPendingNotes(h);
	const [save] = readPendingSaves(h);
	assert.ok(card && note && save, "a card, a held note and a held save wait");
	setKeeps(h, "desk", true, Date.now());
	const [surface] = listSurfaces(h, "desk");
	assert.equal(effectiveState(h, surface, Date.now()), "open");

	const { rt: rt2 } = await openRuntime(h, [], opts);
	assert.equal((await rt2.deletePersona("desk", "desk")).status, 200);
	await rt2.close();
	assert.deepEqual(readGrants(h), [], "the grant went with the persona");
	assert.deepEqual([readCard(h, card.id)?.done, readCard(h, card.id)?.card.decision], [true, "stale"]);
	assert.equal(readNote(h, note.id)?.card.decision, "stale");
	assert.equal(readSave(h, save.id)?.card.decision, "stale");
	assert.equal(keepsNotes(h, "desk"), false);

	// Made again under the same id, with the same persona.md.
	fs.mkdirSync(h.personaDir("desk"), { recursive: true });
	fs.writeFileSync(path.join(h.personaDir("desk"), "persona.md"), DESK);
	assert.equal(effectiveState(h, listSurfaces(h, "desk")[0], Date.now()), "expired", "the old question is not open for the new persona");
	const { rt: rt3 } = await openRuntime(h, [], opts);
	assert.equal((await rt3.answerApproval(save.id, { decision: "once", hash: save.hash })).status, 404, "the old skill is not kept into the new persona");
	assert.equal((await rt3.answerApproval(card.id, { decision: "once", hash: card.hash })).status, 404);
	await rt3.close();
	assert.equal(fs.existsSync(path.join(h.personaDir("desk"), "skills", "triage.md")), false);
	// The call the old grant covered asks on a card again.
	const before = calls.length;
	await callTools(h, "desk", [CALL("Label_1")], "chief", opts);
	assert.equal(calls.length, before, "nothing ran on the old grant");
	assert.equal(readPendingCards(h).length, 1);
});
