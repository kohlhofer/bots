// An entry the dispatcher took and did not start (its key is held) goes back where it was (src/queue.ts putBack).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Queue } from "../src/queue.ts";

const t = (s: number) => 1_800_000_000_000 + s * 1000;

test("an entry put back keeps its place ahead of one pushed after it", () => {
	const q = new Queue(10);
	q.push("a", "message", t(0));
	q.push("b", "message", t(1));
	const first = q.next(t(2))!;
	assert.equal(first.key, "a");
	q.finish("a");
	q.putBack("a", first.pending);
	assert.equal(q.next(t(3))!.key, "a");
	assert.equal(q.next(t(3))!.key, "b");
});

test("an entry put back takes in what was pushed for its key meanwhile: every trigger, the higher priority, the older time", () => {
	const q = new Queue(10);
	q.push("a", "cron", t(0));
	const first = q.next(t(1))!;
	q.finish("a");
	q.push("a", "alex", t(5));
	q.putBack("a", first.pending);
	const again = q.next(t(6))!;
	assert.equal(again.kind, "dispatch");
	assert.deepEqual([...again.pending.triggers].sort(), ["alex", "cron"]);
	assert.equal(again.pending.priority, "alex");
	assert.equal(again.pending.since, t(0));
	assert.equal(q.next(t(6)), undefined);
});
