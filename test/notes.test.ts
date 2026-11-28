// Held notes: a memory note a run may not write itself waits for the owner's Keep, and only Keep reaches memory.md.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readNote, readPendingNotes, MAX_HELD_NOTES } from "../src/notes.ts";
import { connectionsOf } from "../src/connections.ts";
import { memoryStore } from "../src/keychain.ts";
import { callTools as call, makeHouse, openRuntime as open, persona } from "./helpers.ts";

// A persona holding a connection write holds a gated tool: an untrusted run of it may not write memory itself.
const DEF = { type: "api", description: "GitHub REST", base_url: "http://127.0.0.1:1/api", auth: { kind: "bearer" }, operations: { create_issue: { method: "POST", path: "/repos/{owner}/{repo}/issues", body: true } } };
const OPTS = () => ({ connections: { config: connectionsOf({ github: DEF }), secrets: memoryStore({}) } });
const callTools = (h: Parameters<typeof call>[0], who: string, calls: Parameters<typeof call>[2], from?: string) => call(h, who, calls, from, OPTS());
const openRuntime = (h: Parameters<typeof open>[0], f: Parameters<typeof open>[1]) => open(h, f, OPTS());


test("a note from a run Alex did not start waits; Keep appends it once, Drop leaves memory alone, a wrong hash changes nothing", async () => {
	const h = makeHouse({ desk: persona("Desk.", "  session: fresh\n  connections: {github: [create_issue]}\n"), chief: persona("C.") });
	const r = await callTools(h, "desk", [["bots_remember", { note: "Ana prefers mornings" }], ["bots_remember", { note: "Ana prefers mornings" }], ["bots_remember", { note: "a second fact" }]], "chief");
	assert.match(r[0].text, /^Held for Alex: Alex did not start this run alone/);
	assert.ok(!h.memory("desk").includes("Ana"), "nothing reaches memory.md while it waits");
	const held = readPendingNotes(h);
	assert.deepEqual(held.map((n) => n.line), ["Ana prefers mornings", "a second fact"], "the same line is held once");
	const { rt } = await openRuntime(h, []);
	assert.equal((await rt.approvals()).filter((a) => (a as { kind: string }).kind === "note").length, 2);
	assert.equal((await rt.answerApproval(held[0].id, { decision: "once", hash: "x" })).status, 409);
	assert.ok(!h.memory("desk").includes("Ana"));
	assert.equal((await rt.answerApproval(held[0].id, { decision: "once", hash: held[0].hash })).status, 200);
	assert.match(h.memory("desk"), /^- \S+ Ana prefers mornings$/m);
	assert.equal((await rt.answerApproval(held[0].id, { decision: "once", hash: held[0].hash })).status, 404, "answered once");
	assert.equal((await rt.answerApproval(held[1].id, { decision: "reject" })).status, 200);
	assert.ok(!h.memory("desk").includes("a second fact"));
	assert.deepEqual([readNote(h, held[0].id)?.card.decision, readNote(h, held[1].id)?.card.decision], ["kept", "dropped"]);
	assert.equal(readPendingNotes(h).length, 0);
	await rt.close();
});

test("Alex's own run saves straight to memory; past the cap a note is refused with a sentence", async () => {
	const h = makeHouse({ desk: persona("Desk.", "  session: fresh\n  connections: {github: [create_issue]}\n"), chief: persona("C.") });
	assert.match((await callTools(h, "desk", [["bots_remember", { note: "from alex" }]], "alex"))[0].text, /^Saved to memory/);
	assert.match(h.memory("desk"), /from alex/);
	const many = Array.from({ length: MAX_HELD_NOTES + 1 }, (_, i): [string, Record<string, string>] => ["bots_remember", { note: `fact ${i}` }]);
	const r = await callTools(h, "desk", many, "chief");
	assert.equal(readPendingNotes(h).length, MAX_HELD_NOTES);
	assert.match(r.at(-1)!.text, new RegExp(`^Not saved: ${MAX_HELD_NOTES} of your notes already wait for Alex`));
});
