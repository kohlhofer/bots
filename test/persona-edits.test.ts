// Admin hears of a persona.md changed outside bots (src/persona-edits.ts): once, after it settles, never for bots' own writes.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { checkPersonaEdits, editNotice, markPersonaWrite, resetMarksForTest, SETTLE_MS } from "../src/persona-edits.ts";
import { writePersona } from "../src/persona-edit.ts";
import { readPersonaForEdit } from "../src/persona-edit.ts";
import { makeHouse, persona } from "./helpers.ts";

const file = (root: string, id: string) => path.join(root, "personas", id, "persona.md");

test("the first look records the cast and tells nothing; a hand edit is told once, after it has held for a minute", () => {
	resetMarksForTest();
	const house = makeHouse({ web: persona("Web."), ops: persona("Ops.") });
	assert.deepEqual(checkPersonaEdits(house.root, 0), [], "nothing is told at the first look");
	assert.ok(fs.existsSync(path.join(house.root, "runs", "persona-seen.json")));
	fs.writeFileSync(file(house.root, "web"), persona("Web, edited."));
	assert.deepEqual(checkPersonaEdits(house.root, 1000), [], "not yet: it may still be saving");
	fs.writeFileSync(file(house.root, "web"), persona("Web, edited again."));
	assert.deepEqual(checkPersonaEdits(house.root, 2000 + SETTLE_MS - 1), [], "a second save starts the minute over");
	assert.deepEqual(checkPersonaEdits(house.root, 2000 + SETTLE_MS * 2), [{ id: "web", kind: "changed" }]);
	assert.deepEqual(checkPersonaEdits(house.root, 2000 + SETTLE_MS * 4), [], "once");
});

test("bots' own writes are marked and stay quiet; a persona made or removed by hand is told too", () => {
	resetMarksForTest();
	const house = makeHouse({ web: persona("Web.") });
	checkPersonaEdits(house.root, 0);
	const read = readPersonaForEdit(house, "web");
	assert.equal(read.kind, "ok");
	writePersona(house, "web", persona("Web, from Setup."), (read as { sha: string }).sha);
	for (const t of [1, SETTLE_MS * 2]) assert.deepEqual(checkPersonaEdits(house.root, t), [], "a Setup write is bots' own");
	markPersonaWrite(house, "web", null);
	fs.rmSync(path.join(house.root, "personas", "web"), { recursive: true });
	for (const t of [SETTLE_MS * 3, SETTLE_MS * 5]) assert.deepEqual(checkPersonaEdits(house.root, t), [], "an archive is bots' own");
	fs.mkdirSync(path.join(house.root, "personas", "new"), { recursive: true });
	fs.writeFileSync(file(house.root, "new"), persona("New."));
	checkPersonaEdits(house.root, SETTLE_MS * 6);
	assert.deepEqual(checkPersonaEdits(house.root, SETTLE_MS * 8), [{ id: "new", kind: "new" }]);
	fs.rmSync(path.join(house.root, "personas", "new"), { recursive: true });
	checkPersonaEdits(house.root, SETTLE_MS * 9);
	assert.deepEqual(checkPersonaEdits(house.root, SETTLE_MS * 11), [{ id: "new", kind: "removed" }]);
});

test("an edit made while bots was stopped is told at the next start, from the state file", () => {
	resetMarksForTest();
	const house = makeHouse({ web: persona("Web.") });
	checkPersonaEdits(house.root, 0);
	fs.writeFileSync(file(house.root, "web"), persona("Web, while stopped."));
	resetMarksForTest();
	checkPersonaEdits(house.root, 10);
	assert.deepEqual(checkPersonaEdits(house.root, 10 + SETTLE_MS), [{ id: "web", kind: "changed" }]);
	assert.match(editNotice("web", "changed"), /^personas\/web\/persona\.md was changed outside a proposal .* Read it again with bots_persona_read before you propose a change to web\.$/);
});

test("the runtime's sweep tells Admin of an edit made while it was stopped, once it has held", async () => {
	resetMarksForTest();
	const { openRuntime, delivered, until } = await import("./helpers.ts");
	const house = makeHouse({ admin: persona("Admin."), web: persona("Web.") });
	checkPersonaEdits(house.root, 0);
	fs.writeFileSync(file(house.root, "web"), persona("Web, by hand."));
	// Seen once already, long enough ago that the next look tells it.
	checkPersonaEdits(house.root, Date.now() - SETTLE_MS * 2);
	const { rt } = await openRuntime(house, [async () => (await import("@earendil-works/pi-ai")).fauxAssistantMessage([(await import("@earendil-works/pi-ai")).fauxText("noted")])]);
	rt.start();
	await until(() => delivered(house, "admin").some((m) => m.meta.kind === "notice"), 10_000, "the notice to admin");
	await until(() => rt.active.size === 0, 10_000, "admin's run to end");
	await rt.close();
	const notices = delivered(house, "admin").filter((m) => m.meta.kind === "notice");
	assert.equal(notices.length, 1);
	assert.equal(notices[0].body.trim(), editNotice("web", "changed"));
});
