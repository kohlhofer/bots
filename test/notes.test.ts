// Held notes: a memory note a run may not write itself waits for the owner's Keep, and only Keep reaches memory.md.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { autoKeptNotes, keepsNotes, readNote, readPendingNotes, MAX_HELD_NOTES, setKeeps, undoNote } from "../src/notes.ts";
import { setupJson } from "../src/web.ts";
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

test("Keep while the persona runs is taken at once and written when the run ends; Drop is not held up", async () => {
	const h = makeHouse({ desk: persona("Desk.", "  session: fresh\n  connections: {github: [create_issue]}\n"), chief: persona("C.") });
	await callTools(h, "desk", [["bots_remember", { note: "Ana prefers mornings" }], ["bots_remember", { note: "a second fact" }]], "chief");
	const [a, b] = readPendingNotes(h);
	const { rt } = await openRuntime(h, []);
	rt.queue.adopt("desk");
	const kept = await rt.answerApproval(a.id, { decision: "once", hash: a.hash, always: true });
	assert.deepEqual([kept.status, kept.body], [200, { ok: true, queued: true }]);
	assert.ok(!h.memory("desk").includes("Ana"), "nothing written while the run could rewrite memory");
	assert.ok(!(await rt.approvals()).some((x) => (x as { id: string }).id === a.id), "the card leaves Approvals");
	assert.equal((await rt.answerApproval(a.id, { decision: "reject" })).status, 404, "answered once");
	assert.equal((await rt.answerApproval(b.id, { decision: "reject" })).status, 200, "Drop writes nothing, so it is not held up");
	rt.sweep();
	assert.ok(!h.memory("desk").includes("Ana"), "still running: still waiting");
	rt.queue.finish("desk");
	rt.sweep();
	assert.match(h.memory("desk"), /^- \S+ Ana prefers mornings$/m);
	assert.equal(readNote(h, a.id)?.card.decision, "kept");
	assert.equal(keepsNotes(h, "desk"), true, "the from-now-on box was kept with it");
	rt.sweep();
	assert.equal(h.memory("desk").match(/Ana prefers mornings/g)?.length, 1, "written once");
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

test("a standing keep saves a scheduled run's note at once, records it for Activity, and Undo takes exactly that line out", async () => {
	const h = makeHouse({ desk: persona("Desk.", "  session: fresh\n  connections: {github: [create_issue]}\n"), chief: persona("C.") });
	assert.equal(keepsNotes(h, "desk"), false);
	setKeeps(h, "desk", true, Date.now());
	const r = await callTools(h, "desk", [["bots_remember", { note: "Ana prefers mornings" }]], "chief");
	assert.match(r[0].text, /^Saved to memory/);
	assert.match(h.memory("desk"), /^- \S+ Ana prefers mornings$/m);
	assert.equal(readPendingNotes(h).length, 0, "nothing waits");
	const [kept] = autoKeptNotes(h);
	assert.equal(kept.decision, "auto-kept");
	assert.equal(kept.why, "untrusted");
	const env = { house: h, now: Date.now, log: () => {} };
	assert.equal(undoNote(env, kept.id).status, 200);
	assert.ok(!h.memory("desk").includes("Ana"));
	assert.equal(undoNote(env, kept.id).status, 409, "once");
	assert.equal(undoNote(env, "note_nope").status, 404);
	setKeeps(h, "desk", false, Date.now());
	assert.match((await callTools(h, "desk", [["bots_remember", { note: "held again" }]], "chief"))[0].text, /^Held for Alex/);
});

test("bots_ask honours the standing keep as bots_remember does: off, the question is not kept; on, it is, with an auto-kept card to undo", async () => {
	const h = makeHouse({ desk: persona("Desk.", "  session: fresh\n  connections: {github: [create_issue]}\n"), chief: persona("C.") });
	const off = await callTools(h, "desk", [["bots_ask", { question: "Mornings or evenings for Ana?" }]], "chief");
	assert.match(off[0].text, /^Sent.* This run may not save, so the question is not kept in your memory\./);
	assert.ok(!h.memory("desk").includes("Mornings"));
	assert.equal(readPendingNotes(h).length, 0, "no note is held: the question is in front of the owner");
	setKeeps(h, "desk", true, Date.now());
	const on = await callTools(h, "desk", [["bots_ask", { question: "Weekdays or weekends for Ana?" }]], "chief");
	assert.ok(!on[0].text.includes("may not save"), on[0].text);
	assert.match(h.memory("desk"), /^- \S+ asked Alex: Weekdays or weekends for Ana\?$/m);
	const [kept] = autoKeptNotes(h);
	assert.equal(kept.line, "asked Alex: Weekdays or weekends for Ana?");
	assert.equal(undoNote({ house: h, now: Date.now, log: () => {} }, kept.id).status, 200);
	assert.ok(!h.memory("desk").includes("Weekdays"), "Undo takes the line out");
});

test("Keep with always turns the standing keep on; a note held because the run opened a web page never does", async () => {
	const h = makeHouse({ desk: persona("Desk.", "  session: fresh\n  connections: {github: [create_issue]}\n"), chief: persona("C.") });
	await callTools(h, "desk", [["bots_remember", { note: "one" }], ["bots_remember", { note: "two" }]], "chief");
	const [a, b] = readPendingNotes(h);
	// The second as if its run had opened a web page.
	const file = path.join(h.runsDir(), "proposals", "notes", "pending", `${b.id}.json`);
	fs.writeFileSync(file, JSON.stringify({ ...b, why: "browsed" }));
	const { rt } = await openRuntime(h, []);
	assert.equal((await rt.answerApproval(b.id, { decision: "once", hash: b.hash, always: true })).status, 200);
	assert.equal(keepsNotes(h, "desk"), false, "a browsed run's note keeps nothing standing");
	assert.equal((await rt.answerApproval(a.id, { decision: "once", hash: a.hash, always: true })).status, 200);
	assert.equal(keepsNotes(h, "desk"), true);
	assert.deepEqual((setupJson(rt, rt.personas.personas.get("desk")!) as { keep_notes: unknown }).keep_notes, { applies: true, on: true });
	assert.deepEqual((setupJson(rt, rt.personas.personas.get("chief")!) as { keep_notes: unknown }).keep_notes, { applies: false, on: false }, "a persona whose notes are never held gets no switch");
	await rt.close();
});
