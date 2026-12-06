// Held saves: a skill or schedule change from a run that may not save itself waits for the owner's Keep, and only Keep makes it.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { answerSave, holdSave, MAX_HELD_SAVES, readPendingSaves, readSave, type HoldSaveReq } from "../src/held-saves.ts";
import { setKeeps } from "../src/notes.ts";
import { readScheduleFile } from "../src/own-schedule.ts";
import { readChanges, skillText } from "../src/skills.ts";
import { connectionsOf } from "../src/connections.ts";
import { memoryStore } from "../src/keychain.ts";
import { callTools as call, makeHouse, openRuntime as open, persona } from "./helpers.ts";

// A persona holding a connection write holds a gated tool: an untrusted run of it may not save itself.
const DEF = { type: "api", description: "GitHub REST", base_url: "http://127.0.0.1:1/api", auth: { kind: "bearer" }, operations: { create_issue: { method: "POST", path: "/repos/{owner}/{repo}/issues", body: true } } };
const OPTS = () => ({ connections: { config: connectionsOf({ github: DEF }), secrets: memoryStore({}) } });
const callTools = (h: Parameters<typeof call>[0], who: string, calls: Parameters<typeof call>[2], from?: string) => call(h, who, calls, from, OPTS());
const openRuntime = (h: Parameters<typeof open>[0]) => open(h, [], OPTS());
const DESK = () => makeHouse({ desk: persona("Desk.", "  session: fresh\n  connections: {github: [create_issue]}\n"), chief: persona("C.") });
const scheduleOf = (h: ReturnType<typeof makeHouse>) => readScheduleFile(path.join(h.personaDir("desk"), "schedule.json")).entries;

test("a skill saved in a run Alex did not start waits; Keep writes exactly the text shown, Drop leaves the skill as it was", async () => {
	const h = DESK();
	await callTools(h, "desk", [["bots_skill_save", { name: "digest", summary: "the weekly digest", content: "1. old step" }]], "alex");
	const before = skillText(h, "desk", "digest");
	const r = await callTools(h, "desk", [["bots_skill_save", { name: "digest", summary: "the weekly digest", content: "1. new step" }], ["bots_skill_save", { name: "fresh", summary: "s", content: "body" }]], "chief");
	assert.match(r[0].text, /^Held for Alex: Alex did not start this run alone, so the change to your skill digest waits on Alex's Approvals page/);
	assert.equal(skillText(h, "desk", "digest"), before, "nothing changes while it waits");
	assert.equal(skillText(h, "desk", "fresh"), undefined);
	const [upd, created] = readPendingSaves(h);
	assert.deepEqual([upd.action, created.action], ["updated", "created"]);
	const { rt } = await openRuntime(h);
	const listed = (await rt.approvals()).filter((a) => (a as { kind: string }).kind === "save") as Record<string, string>[];
	assert.equal(listed.length, 2);
	assert.match(listed[0].diff, /^-1\. old step$/m, "the card shows the change as a diff");
	assert.match(listed[0].diff, /^\+1\. new step$/m);
	assert.match(listed[0].asked, /chief/);
	assert.equal((await rt.answerApproval(upd.id, { decision: "once", hash: "x" })).status, 409);
	assert.equal((await rt.answerApproval(upd.id, { decision: "once", hash: upd.hash })).status, 200);
	assert.equal(skillText(h, "desk", "digest"), upd.after);
	assert.equal(readChanges(h).filter((c) => c.id === upd.id).length, 1, "the change is logged, as the persona's");
	assert.equal((await rt.answerApproval(upd.id, { decision: "once", hash: upd.hash })).status, 404, "answered once");
	assert.equal((await rt.answerApproval(created.id, { decision: "reject" })).status, 200);
	assert.equal(skillText(h, "desk", "fresh"), undefined);
	assert.deepEqual([readSave(h, upd.id)?.card.decision, readSave(h, created.id)?.card.decision], ["kept", "dropped"]);
	await rt.close();
});

test("a schedule change waits even with Keep its notes on; Keep sets it, a removal is held and kept the same way", async () => {
	const h = DESK();
	await callTools(h, "desk", [["bots_schedule_set", { id: "daily", note: "the morning round", when: "0 9 * * *" }]], "alex");
	setKeeps(h, "desk", true, Date.now());
	const r = await callTools(h, "desk", [["bots_schedule_set", { id: "daily", note: "the morning round", when: "0 7 * * *" }], ["bots_schedule_set", { id: "daily", note: "the morning round", when: "0 7 * * *" }], ["bots_remember", { note: "kept at once" }]], "chief");
	assert.match(r[0].text, /^Held for Alex: .* the change to your schedule daily waits/, "the standing keep covers notes, never a schedule");
	assert.match(r[1].text, /^Held for Alex/);
	assert.match(r[2].text, /^Saved to memory/);
	assert.equal((scheduleOf(h)[0] as { cron?: string }).cron, "0 9 * * *");
	const pending = readPendingSaves(h);
	assert.equal(pending.length, 1, "the same change asked twice is held once");
	const { rt } = await openRuntime(h);
	const [card] = (await rt.approvals()).filter((a) => (a as { kind: string }).kind === "save") as Record<string, string>[];
	assert.equal(card.was, "recurring, cron 0 9 * * *: the morning round");
	assert.equal(card.will, "recurring, cron 0 7 * * *: the morning round");
	assert.equal((await rt.answerApproval(pending[0].id, { decision: "once", hash: pending[0].hash })).status, 200);
	assert.equal((scheduleOf(h)[0] as { cron?: string }).cron, "0 7 * * *");
	await rt.close();
	await callTools(h, "desk", [["bots_schedule_remove", { id: "daily" }]], "chief");
	const [rm] = readPendingSaves(h);
	assert.deepEqual([rm.action, rm.after], ["removed", null]);
	assert.equal(scheduleOf(h).length, 1, "still there while it waits");
	const { rt: rt2 } = await openRuntime(h);
	assert.equal((await rt2.answerApproval(rm.id, { decision: "once", hash: rm.hash })).status, 200);
	assert.equal(scheduleOf(h).length, 0);
	await rt2.close();
});

test("a rerun holds one card and a Keep after a crash makes the change once; a skill changed since goes stale; past the cap a change is refused", async () => {
	const h = DESK();
	const env = { house: h, now: Date.now, log: () => {} };
	const memo = new Map<string, unknown>();
	const api = { memo: async (k: string, v: unknown) => (memo.has(k) ? memo.get(k) : (memo.set(k, v), v)) };
	const req: HoldSaveReq = { persona: "desk", run: undefined, what: "skill", name: "x", action: "created", before: null, after: "---\nsummary: s\n---\nbody\n", why: "untrusted" };
	await holdSave(env, api as never, {} as never, req);
	assert.match(await holdSave(env, api as never, {} as never, req), /^Held for Alex/, "the rerun is told the same");
	const [c] = readPendingSaves(h);
	assert.equal(readPendingSaves(h).length, 1);
	// The crash came after the write and before the card moved to done/: Keep finds it made and only finishes the card.
	fs.mkdirSync(path.join(h.personaDir("desk"), "skills"), { recursive: true });
	fs.writeFileSync(path.join(h.personaDir("desk"), "skills", "x.md"), c.after!);
	assert.equal(answerSave(env, c.id, "once", { hash: c.hash }).status, 200);
	assert.equal(readChanges(h).length, 0, "not made, nor logged, a second time");
	assert.equal(answerSave(env, c.id, "once", { hash: c.hash }).status, 404);
	// Two runs held changes to the same skill: once one is kept the other would undo it, so it goes stale.
	const a = { ...req, action: "updated" as const, before: c.after, after: "---\nsummary: s\n---\na\n" };
	await holdSave(env, { memo: async (_k: string, v: unknown) => v } as never, {} as never, a);
	await holdSave(env, { memo: async (_k: string, v: unknown) => v } as never, {} as never, { ...a, after: "---\nsummary: s\n---\nb\n" });
	const [ka, kb] = readPendingSaves(h);
	assert.equal(answerSave(env, ka.id, "once", { hash: ka.hash }).status, 200);
	const stale = answerSave(env, kb.id, "once", { hash: kb.hash });
	assert.equal(stale.status, 409);
	assert.match(JSON.stringify(stale.body), /changed since this was held/);
	assert.equal(skillText(h, "desk", "x"), ka.after);
	assert.equal(readSave(h, kb.id)?.card.decision, "stale");
	for (let i = 0; i < MAX_HELD_SAVES + 1; i++) {
		const out = await holdSave(env, { memo: async (_k: string, v: unknown) => v } as never, {} as never, { ...req, name: `s${i}` });
		if (i === MAX_HELD_SAVES) assert.match(out, new RegExp(`^Not saved: ${MAX_HELD_SAVES} of your skill and schedule changes already wait for Alex`));
	}
	assert.equal(readPendingSaves(h).length, MAX_HELD_SAVES);
});
