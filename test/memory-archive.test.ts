// The memory archive: over memory_chars the oldest dated notes move to memory.archive.md (lines without a stamp and the
// newest note never), a line past its until date leaves the prompt and moves, each move is logged once, recall finds the
// archive, and a held note still reaches memory.md only through Keep.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ARCHIVE_NAME, archiveMemory, isExpired, memoryView, planArchive, stampOf, untilOf } from "../src/memory-archive.ts";
import { readMemoryChanges } from "../src/memory-log.ts";
import { readPendingNotes } from "../src/notes.ts";
import { memorySection } from "../src/prompt.ts";
import { Recall } from "../src/recall.ts";
import { connectionsOf } from "../src/connections.ts";
import { memoryStore } from "../src/keychain.ts";
import { setupJson } from "../src/web.ts";
import { callTools, makeHouse, openRuntime, persona } from "./helpers.ts";

const memFile = (root: string, who = "ops") => path.join(root, "personas", who, "memory.md");
const archFile = (root: string, who = "ops") => path.join(root, "personas", who, ARCHIVE_NAME);
const note = (day: number, text: string) => `- 2026-11-${String(day).padStart(2, "0")}T09:00:00.000Z ${text}`;

test("stamps and until dates are read from a line; a line holds through its until day", () => {
	assert.equal(stampOf(note(3, "x")), Date.parse("2026-11-03T09:00:00.000Z"));
	assert.equal(stampOf("- Alex likes short answers"), undefined, "a hand-written line is pinned");
	assert.equal(stampOf("- 2026-11-03 a date alone is not a stamp"), undefined);
	assert.equal(untilOf("Alex is in Berlin until 2026-12-10"), "2026-12-10");
	assert.equal(isExpired("in Berlin until 2026-12-10", "2026-12-10"), false);
	assert.equal(isExpired("in Berlin until 2026-12-10", "2026-12-11"), true);
	assert.equal(isExpired("no date here", "2030-01-01"), false);
});

test("over the budget the oldest dated notes move; pinned lines and the newest note stay", () => {
	const memory = ["# Memory", "- I am Ops, Alex's operations persona", note(1, "a".repeat(40)), note(2, "b".repeat(40)), "- pinned in the middle", note(3, "c".repeat(40)), ""].join("\n");
	const max = [...memory].length - 10;
	const plan = planArchive(memory, max, "2026-12-04");
	assert.deepEqual(plan.moved, [{ text: note(1, "a".repeat(40)), why: "full" }], "only as many as it takes, oldest first");
	assert.equal(plan.over, false);
	assert.ok(plan.keep.includes("I am Ops") && plan.keep.includes("pinned in the middle") && plan.keep.includes("c".repeat(40)));
	assert.ok([...plan.keep].length <= max);
	// A budget the pinned lines and the newest note alone are over: nothing moves for size.
	const tight = planArchive(memory, 50, "2026-12-04");
	assert.deepEqual(tight.moved, []);
	assert.equal(tight.over, true);
	// Under the budget nothing moves.
	assert.deepEqual(planArchive(memory, 10_000, "2026-12-04").moved, []);
});

test("a line past its until date moves whether or not it is stamped, and leaves the prompt at once", () => {
	const memory = ["- Alex is away until 2026-12-01", note(20, "Desk closed until 2026-12-24"), note(21, "the printer is on tray 2"), ""].join("\n");
	const plan = planArchive(memory, 10_000, "2026-12-04");
	assert.deepEqual(plan.moved, [{ text: "- Alex is away until 2026-12-01", why: "expired" }]);
	const p = memorySection(memory, 10_000, { now: new Date(2026, 11, 4, 12).getTime() });
	assert.ok(!p.includes("away until"));
	assert.ok(p.includes("Desk closed until 2026-12-24") && p.includes("tray 2"));
	assert.ok(!p.includes("earlier notes cut"));
});

test("the prompt shows what the next save leaves, says so, and falls back to the tail when pinned lines alone are over", () => {
	const now = new Date(2026, 11, 4, 12).getTime();
	const memory = ["- I am Ops", ...Array.from({ length: 30 }, (_, i) => note(1 + (i % 28), `fact number ${i}`)), ""].join("\n");
	const p = memorySection(memory, 300, { now });
	assert.ok(p.includes("> - I am Ops"), "the pinned first line stays in view");
	assert.match(p, /\[\d+ older dated notes are not shown: memory\.md is over 300 characters, and they move to memory\.archive\.md at your next save\]/);
	assert.ok(p.includes("recall searches them"));
	assert.equal(memoryView(memory, 300, now).cut, false);
	const pinned = Array.from({ length: 50 }, (_, i) => `- pinned ${i}`).join("\n");
	const q = memorySection(pinned, 100, { now });
	assert.ok(q.includes("[earlier notes cut: showing the last 100 characters of memory.md. Its lines without a date stamp alone are over that"));
	assert.ok(q.endsWith("\n> - pinned 49"));
	assert.ok(!memorySection("- small\n", 100, { now }).includes(ARCHIVE_NAME), "no archive, no line about it");
	assert.ok(memorySection("- small\n", 100, { now, archive: true }).includes(`Older notes are in ${ARCHIVE_NAME}`));
});

test("bots_remember over the budget moves the oldest notes, tells the persona, logs the move once, and recall finds them", async () => {
	const house = makeHouse({ ops: persona("Ops.") }, "memory_chars: 400\n");
	const old = Array.from({ length: 6 }, (_, i) => note(1 + i, `old fact ${i} about the zebra printer and its trays`));
	fs.writeFileSync(memFile(house.root), ["# Memory", "- I am Ops; Alex is my owner", ...old, ""].join("\n"));
	const [r] = await callTools(house, "ops", [["bots_remember", { note: "the backup disk is called Vault" }]]);
	assert.match(r.text, /^Saved to memory\. Memory was over 400 characters, so your \d+ oldest dated notes? moved to memory\.archive\.md\. recall finds (it|them) there\.$/);
	const memory = house.memory("ops");
	assert.ok([...memory].length <= 400);
	assert.ok(memory.startsWith("# Memory\n- I am Ops; Alex is my owner\n"), "pinned lines stay, in place");
	assert.match(memory, /Vault\n$/, "the new note stays");
	const archive = fs.readFileSync(archFile(house.root), "utf8");
	assert.ok(archive.startsWith(`${old[0]}\n`), "the oldest moved first, verbatim");
	assert.ok(!memory.includes(old[0]));
	const changes = readMemoryChanges(house).filter((c) => c.action === "archived");
	assert.equal(changes.length, 1);
	assert.equal(changes[0].by, "bots");
	assert.deepEqual(changes[0].dropped, [], "archived lines are not dropped lines: recall reads them from the archive once");
	assert.ok(changes[0].moved!.every((m) => m.why === "full"));
	const recall = new Recall(house, () => Date.now() + 5000);
	const hits = recall.search("zebra", "ops", { source: "memory" }).filter((h) => h.label.includes(ARCHIVE_NAME));
	assert.equal(hits.length, 1);
	assert.equal(hits[0].label, `ops's archived memory (${ARCHIVE_NAME})`);
	assert.equal(recall.search("zebra", "other").length, 0, "another persona does not see it");
	// A second save under the budget moves nothing more and says nothing about it.
	const [r2] = await callTools(house, "ops", [["bots_remember", { note: "x" }]]);
	assert.equal(r2.text, "Saved to memory.");
	assert.equal(readMemoryChanges(house).filter((c) => c.action === "archived").length, 1);
	// The Setup page shows the archive, read-only.
	const { rt } = await openRuntime(house, []);
	assert.equal((setupJson(rt, rt.personas.personas.get("ops")!) as { memory_archive: string }).memory_archive, archive);
	await rt.close();
});

test("archiveMemory moves an expired line on an upkeep or review, and does nothing twice", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	fs.writeFileSync(memFile(house.root), "- pinned\n- Alex is away until 2026-11-30\n");
	const now = new Date(2026, 11, 4, 12).getTime();
	const c = archiveMemory(house, "ops", 16000, now);
	assert.deepEqual(c?.moved, [{ text: "- Alex is away until 2026-11-30", why: "expired" }]);
	assert.equal(house.memory("ops"), "- pinned\n");
	assert.equal(fs.readFileSync(archFile(house.root), "utf8"), "- Alex is away until 2026-11-30\n");
	assert.equal(archiveMemory(house, "ops", 16000, now), undefined);
});

test("a held note never reaches memory.md through archiving; Keep appends it and then archives the oldest", async () => {
	const DEF = { type: "api", description: "GitHub REST", base_url: "http://127.0.0.1:1/api", auth: { kind: "bearer" }, operations: { create_issue: { method: "POST", path: "/repos/{owner}/{repo}/issues", body: true } } };
	const OPTS = { connections: { config: connectionsOf({ github: DEF }), secrets: memoryStore({}) } };
	const h = makeHouse({ desk: persona("Desk.", "  session: fresh\n  connections: {github: [create_issue]}\n"), chief: persona("C.") }, "memory_chars: 300\n");
	const old = Array.from({ length: 6 }, (_, i) => note(1 + i, `old fact ${i} about the printer`));
	fs.writeFileSync(memFile(h.root, "desk"), ["- I am Desk", ...old, ""].join("\n"));
	const [r] = await callTools(h, "desk", [["bots_remember", { note: "Ana prefers mornings" }]], "chief", OPTS);
	assert.match(r.text, /^Held for Alex/);
	assert.ok(!h.memory("desk").includes("Ana"));
	assert.ok(!fs.existsSync(archFile(h.root, "desk")), "a held note moves nothing");
	const [held] = readPendingNotes(h);
	const { rt } = await openRuntime(h, [], OPTS);
	assert.equal((await rt.answerApproval(held.id, { decision: "once", hash: held.hash })).status, 200);
	await rt.close();
	const memory = h.memory("desk");
	assert.match(memory, /^- \S+ Ana prefers mornings$/m);
	assert.ok([...memory].length <= 300 && memory.startsWith("- I am Desk\n"));
	const archive = fs.readFileSync(archFile(h.root, "desk"), "utf8");
	assert.ok(archive.includes(old[0]) && !archive.includes("Ana"));
});
