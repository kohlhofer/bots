// The retired Rust daemon's queue tests, ported (the parked-slot and reload-gate cases went with opencode).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Queue, WINDOW_MS, workerId, workerKey } from "../src/queue.ts";

const t = (s: number) => 1_800_000_000_000 + s * 1000;
function dispatched(q: Queue, now = t(0)): string | undefined {
	const n = q.next(now);
	if (!n) return undefined;
	assert.equal(n.kind, "dispatch", JSON.stringify(n));
	return n.key;
}

test("alex, then message, then cron; FIFO within", () => {
	const q = new Queue(10);
	q.push("c1", "cron", t(0));
	q.push("m1", "message", t(1));
	q.push("c2", "cron", t(2));
	q.push("a1", "alex", t(3));
	q.push("m2", "message", t(4));
	q.push("r1", "manual", t(5));
	const order: string[] = [];
	for (let k; (k = dispatched(q)); ) order.push(k);
	assert.deepEqual(order, ["a1", "r1", "m1", "m2", "c1", "c2"]);
});

test("coalescing takes the higher priority and keeps its place", () => {
	const q = new Queue(10);
	q.push("a", "cron", t(0));
	q.push("b", "message", t(1));
	q.push("a", "message", t(2));
	q.push("a", "cron", t(3));
	assert.equal(q.pending.size, 2);
	const p = q.pending.get("a")!;
	assert.equal(p.priority, "message");
	assert.deepEqual(p.triggers, ["cron", "message"]);
	assert.equal(p.since, t(0));
	assert.equal(dispatched(q), "a");
});

test("concurrency one", () => {
	const q = new Queue(1);
	q.push("a", "message", t(0));
	q.push("b", "message", t(1));
	assert.equal(dispatched(q), "a");
	assert.equal(q.next(t(0)), undefined);
	q.finish("a");
	assert.equal(dispatched(q), "b");
});

test("a running persona's new trigger waits", () => {
	const q = new Queue(2);
	q.push("a", "message", t(0));
	assert.equal(dispatched(q), "a");
	q.push("a", "alex", t(1));
	q.push("b", "cron", t(2));
	assert.equal(dispatched(q), "b");
	assert.equal(q.next(t(0)), undefined);
	assert.ok(q.isPending("a"));
	q.finish("a");
	assert.equal(dispatched(q), "a");
});

test("the rate counts run starts in a sliding hour: the (limit + 1)th is limited, an aged-out start frees one", () => {
	const q = new Queue(1);
	q.setRate("a", 2);
	q.noteRun("a", t(0));
	q.noteRun("a", t(600));
	assert.equal(q.runsInWindow("a", t(601)), 2);
	q.push("a", "cron", t(601));
	const n = q.next(t(601))!;
	assert.equal(n.kind, "limited");
	assert.equal(n.key, "a");
	assert.ok(!q.isPending("a"), "the entry is gone; the sweep brings it back from the inbox");
	assert.equal(q.runsInWindow("a", t(0) + WINDOW_MS), 1, "the first start aged out exactly at the hour");
	q.push("a", "message", t(3600));
	assert.equal(q.next(t(3600))!.kind, "dispatch", "the window has room again");
});

test("a persona without a rate is never limited; a reset is a full new allowance", () => {
	const q = new Queue(1);
	for (let i = 0; i < 50; i++) q.noteRun("a", t(i));
	q.push("a", "cron", t(60));
	assert.equal(dispatched(q, t(60)), "a");
	q.finish("a");
	q.setRate("a", 1);
	q.push("a", "cron", t(61));
	assert.equal(q.next(t(61))!.kind, "limited");
	q.resetWindow("a");
	assert.equal(q.runsInWindow("a", t(61)), 0);
	q.push("a", "cron", t(62));
	assert.equal(dispatched(q, t(62)), "a");
});

test("Alex, manual, upkeep, reflect, workers and builds are never limited, full window or not", () => {
	for (const [trigger, key] of [["alex", "a"], ["manual", "a"], ["upkeep", "a"], ["reflect", "a"], ["worker", workerKey("01A")], ["build", "build:01A"]] as const) {
		const q = new Queue(2);
		q.setRate(key, 0);
		q.push(key, trigger, t(0));
		assert.equal(dispatched(q, t(0)), key, trigger);
	}
});

test("a paused persona's low-priority entry is limited whatever the window says; Alex's is not", () => {
	const q = new Queue(1);
	const paused = new Set(["a"]);
	q.push("a", "message", t(0));
	assert.equal(q.next(t(0), paused)!.kind, "limited");
	q.push("a", "cron", t(1));
	q.push("a", "alex", t(2));
	assert.equal(q.next(t(2), paused)!.kind, "dispatch");
	q.finish("a");
	q.push("a", "cron", t(3));
	assert.equal(dispatched(q, t(3)), "a", "the same entry once nothing is paused");
});

test("forgetting a persona clears its rate and runs", () => {
	const q = new Queue(1);
	q.setRate("a", 1);
	q.noteRun("a", t(0));
	q.forget("a");
	assert.equal(q.runsInWindow("a", t(1)), 0);
	assert.equal(q.rate("a"), Infinity);
});

test("workers run at the given priority, never limited, and leave personas a slot", () => {
	const q = new Queue(3);
	q.push("m", "message", t(0));
	q.push(workerKey("01A"), "worker", t(1), "cron");
	q.push(workerKey("01B"), "worker", t(2), "message");
	q.push(workerKey("01C"), "worker", t(3), "message");
	q.push("c", "cron", t(4));
	assert.equal(q.pending.get("worker:01A")!.priority, "cron");
	q.setRate("worker:01B", 0);
	assert.equal(dispatched(q), "m");
	assert.equal(dispatched(q), "worker:01B", "never limited");
	assert.equal(dispatched(q), "worker:01C");
	q.finish("m");
	assert.equal(dispatched(q), "c", "two of three slots are the most workers get");
	assert.equal(q.next(t(0)), undefined);
	q.finish("worker:01B");
	assert.equal(dispatched(q), "worker:01A");
	const one = new Queue(1);
	one.push(workerKey("01A"), "worker", t(0), "message");
	assert.equal(dispatched(one), "worker:01A", "with one slot a worker still runs");
	assert.equal(workerId("worker:01A"), "01A");
	assert.equal(workerId("coder"), undefined);
});

test("an adopted run holds a slot", () => {
	const q = new Queue(1);
	q.adopt("z");
	assert.ok(q.isRunning("z"));
	q.push("a", "alex", t(0));
	assert.equal(q.next(t(0)), undefined);
	q.finish("z");
	assert.equal(dispatched(q), "a");
});

test("a session upkeep run is never limited and goes ahead of messages", () => {
	const q = new Queue(1);
	q.setRate("ops", 1);
	q.noteRun("ops", t(0));
	q.push("chief", "message", t(0));
	q.push("ops", "message", t(1));
	q.push("ops", "upkeep", t(2));
	const n = q.next(t(3))!;
	assert.equal(n.kind, "dispatch");
	assert.equal(n.key, "ops", "an upkeep takes Alex's priority");
	assert.deepEqual(n.pending.triggers, ["message", "upkeep"]);
});
