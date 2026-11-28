// A review dropped because the reviewer lost the tasks tool is sent again when the reviewer is back, and only then.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { House } from "../src/house.ts";
import { loadAll } from "../src/persona.ts";
import { MAX_ATTEMPTS, TaskBoard } from "../src/tasks.ts";
import { delivered, makeHouse, persona } from "./helpers.ts";

const TASKER = persona("Tasker.", "  tools: [tasks]\n");
const house = () => makeHouse({ ops: TASKER, chief: TASKER, audit: TASKER, plain: persona("No tasks.") });
const boardOn = (h: House) => new TaskBoard(h, { hopLimit: 4, tasksDaily: 20 }, Date.now, () => {}, () => loadAll(h.root));
const setAudit = (h: House, on: boolean) => fs.writeFileSync(path.join(h.personaDir("audit"), "persona.md"), on ? TASKER : persona("No tasks now."));
const reviews = (h: House) => delivered(h, "audit").filter((m) => m.meta.kind === "task-review");
const notices = (h: House) => delivered(h, "alex").filter((m) => /waits for a review/.test(m.body));

function inReview(h: House, b: TaskBoard, reviewer = "audit") {
	const out = b.create({ id: "AAA", creator: "chief", depth: 1, title: "T", body: "do it", assignee: "ops", reviewer });
	assert.ok(out.ok);
	b.pass();
	assert.ok(b.complete("AAA", "ops", "r", "o", [b.read("AAA")!.message!]).ok);
	assert.equal(b.read("AAA")!.state, "review");
}

test("a reviewer who loses the tool and gets it back is sent the review again, once", () => {
	const h = house();
	const b = boardOn(h);
	inReview(h, b);
	setAudit(h, false);
	b.pass();
	assert.equal(b.read("AAA")!.message, undefined);
	assert.equal(notices(h).length, 1);
	b.pass();
	assert.equal(reviews(h).length, 1, "still away: nothing new");
	setAudit(h, true);
	b.pass();
	b.pass();
	const t = b.read("AAA")!;
	assert.equal(t.message, "task-AAA-r2");
	assert.equal(reviews(h).length, 2, "one more request, not one per sweep");
	assert.equal(t.review_lost, undefined);
	assert.ok(b.review("AAA", "audit", "approve", "ok", "x", [t.message!]).ok);
});

test("a reviewer who flaps cannot send more than MAX_ATTEMPTS requests or notices", () => {
	const h = house();
	const b = boardOn(h);
	inReview(h, b);
	for (let i = 0; i < 10; i++) {
		setAudit(h, false);
		b.pass();
		setAudit(h, true);
		b.pass();
	}
	assert.equal(reviews(h).length, MAX_ATTEMPTS);
	assert.ok(notices(h).length <= MAX_ATTEMPTS);
	assert.equal(b.read("AAA")!.state, "review");
});

test("a review that waits for Alex after its tries ran out, or after a stop, is not sent again", () => {
	const h = house();
	const b = boardOn(h);
	inReview(h, b);
	for (let i = 0; i < MAX_ATTEMPTS; i++) b.runEnded([b.read("AAA")!.message!], "succeeded");
	b.pass();
	b.pass();
	assert.equal(reviews(h).length, MAX_ATTEMPTS);
	assert.equal(b.read("AAA")!.message, undefined);

	const h2 = house();
	const b2 = boardOn(h2);
	inReview(h2, b2);
	b2.runEnded([b2.read("AAA")!.message!], "stopped");
	b2.pass();
	assert.equal(reviews(h2).length, 1, "stop is Alex's");
	assert.equal(b2.read("AAA")!.message, undefined);
});

test("a review by Alex is untouched", () => {
	const h = house();
	const b = boardOn(h);
	inReview(h, b, "alex");
	b.pass();
	assert.equal(b.read("AAA")!.message, undefined);
	assert.equal(reviews(h).length, 0);
});
