// The run lifecycle after the dispatch commit: whatever throws, the run is finalized or given up, and its slot freed.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { localDate, readDay, writeRecord } from "../src/records.ts";
import { delivered, makeHouse, message, openRuntime, persona, replier, sleep, until } from "./helpers.ts";

const recs = (root: string) => readDay(path.join(root, "runs"), localDate(Date.now()));

test("a throw after the dispatch commit does not orphan the run: it still finalizes and frees its slot", async () => {
	const house = makeHouse({ a: persona("A."), b: persona("B.") });
	message(house, "a", "hi");
	let once = true;
	const { rt, logs } = await openRuntime(house, [replier(), replier(), replier(), replier()], {
		faults: {
			afterCommit: () => {
				if (once) {
					once = false;
					throw new Error("disk full");
				}
			},
		},
	});
	rt.start();
	await until(() => logs.some((l) => /run-end \S+ a succeeded/.test(l)), 10_000, "a's run to end");
	message(house, "b", "hi");
	await until(() => logs.some((l) => /run-end \S+ b succeeded/.test(l)), 10_000, "b's run");
	await rt.close();
	assert.ok(logs.some((l) => l.includes("ERROR after the commit") && l.includes("disk full")));
	assert.equal(rt.active.size, 0);
	assert.equal(rt.queue.running.size, 0);
	assert.equal(delivered(house, "alex").filter((m) => m.meta.from === "a").length, 1, "one run, one reply");
	assert.equal(recs(house.root).filter((r) => r.persona === "a" && r.status === "succeeded").length, 1);
});

test("a finalizer that keeps failing gives up after its tries: a failed record, one notice, the slot freed", async () => {
	const house = makeHouse({ a: persona("A.") });
	message(house, "a", "hi");
	let calls = 0;
	const { rt, logs } = await openRuntime(house, [replier(), replier()], {
		finalizeTries: 3,
		finalizeBackoffMs: 50,
		faults: {
			finalize: () => {
				calls++;
				throw new Error("cannot write");
			},
		},
	});
	rt.start();
	await until(() => rt.active.size === 0 && calls >= 3, 15_000, "the give-up");
	await sleep(300);
	await rt.close();
	assert.equal(calls, 3);
	const [rec] = recs(house.root);
	assert.equal(rec.status, "failed");
	assert.match(rec.error!, /could not finish this run: cannot write/);
	const notices = delivered(house, "alex").filter((m) => m.meta.from === "bots");
	assert.equal(notices.length, 1);
	assert.equal(rt.queue.running.size, 0);
	assert.equal(logs.filter((l) => l.includes("ERROR finalizing")).length, 3);
});

test("a start that throws before its commit holds the persona instead of retrying every sweep", async () => {
	const house = makeHouse({ a: persona("A.") });
	message(house, "a", "hi");
	const { rt, logs } = await openRuntime(house, [], { faults: { beforeCommit: () => { throw new Error("no conversation"); } } });
	rt.start();
	await sleep(800);
	await rt.close();
	assert.equal(logs.filter((l) => l.includes("ERROR dispatch a")).length, 1, "one ERROR line per hold");
	assert.equal(rt.queue.running.size, 0);
	assert.equal(rt.queue.isPending("a"), true, "the entry is kept for the next try");
});

test("in-memory marks do not outlive what they are about: seen ids leave with the inbox, a hold with its persona", async () => {
	const house = makeHouse({ a: persona("A."), b: persona("B.") });
	const id = message(house, "a", "hi");
	const { rt } = await openRuntime(house, [replier(), replier()], {
		faults: {
			beforeCommit: (key) => {
				if (key === "b") throw new Error("no conversation");
			},
		},
	});
	const inner = rt as unknown as { seen: Set<string>; held: Map<string, number> };
	rt.start();
	await until(() => recs(house.root).some((r) => r.status === "succeeded"), 10_000, "a's run");
	await until(() => !inner.seen.has(id), 5000, "the id to leave the seen set once the message is in done/");
	message(house, "b", "hi");
	await until(() => inner.held.has("b"), 5000, "b's start to be held");
	fs.rmSync(path.join(house.root, "personas", "b"), { recursive: true });
	await until(() => !inner.held.has("b"), 5000, "b's hold to go with b");
	await rt.close();
});

test("a start that keeps throwing keeps its entry, backs off, logs the stack once per error, and tells the owner once after 3", async () => {
	const house = makeHouse({ a: persona("A.") });
	message(house, "a", "hi");
	let skew = 0;
	let fails = 4;
	const { rt, logs } = await openRuntime(house, [replier(), replier()], {
		now: () => Date.now() + skew,
		faults: {
			beforeCommit: () => {
				if (fails-- > 0) throw new Error("no conversation");
			},
		},
	});
	rt.start();
	const errors = () => logs.filter((l) => l.includes("ERROR dispatch a"));
	await until(() => errors().length === 1, 5000, "the first failure");
	assert.match(errors()[0], /\(1 in a row\): Error: no conversation\n\s+at /, "the first carries the stack");
	assert.match(errors()[0], /holding it 60 s$/);
	// The hold doubles: 60 s, 120 s, 240 s, 480 s.
	for (const [n, past] of [[2, 61_000], [3, 61_000 + 121_000], [4, 61_000 + 121_000 + 241_000]] as const) {
		skew = past;
		await until(() => errors().length === n, 5000, `failure ${n}`);
	}
	assert.match(errors()[1], /\(2 in a row\): no conversation; holding it 120 s$/, "a repeat is one line");
	assert.match(errors()[3], /holding it 480 s$/);
	const notices = () => delivered(house, "alex").filter((m) => String(m.meta.id).startsWith("start-failed-a-"));
	assert.equal(notices().length, 1, "one notice for the streak");
	assert.match(notices()[0].body, /^a could not start 3 times in a row: no conversation\. Its messages stay in its inbox/);
	assert.equal(rt.queue.isPending("a"), true);
	skew += 481_000;
	await until(() => recs(house.root).some((r) => r.status === "succeeded"), 10_000, "the run once the start works");
	await rt.close();
	assert.equal(notices().length, 1);
});

test("watch errors while the run is live never give it up: the watchdog still times it out", async () => {
	const house = makeHouse({ a: `---\ndescription: A.\nbots:\n  timeout: 2s\n---\nBody.\n` });
	message(house, "a", "hi");
	const hang: FauxResponseFactory = (_ctx, options) =>
		new Promise((resolve) => {
			const done = () => resolve(fauxAssistantMessage([fauxText("")], { stopReason: "aborted" }));
			if (options?.signal?.aborted) return done();
			options?.signal?.addEventListener("abort", done);
		});
	const { rt, logs } = await openRuntime(house, [hang, hang], { finalizeTries: 2, finalizeBackoffMs: 20, watchdogMs: 100 });
	const h = rt.harness as unknown as Record<string, unknown>;
	h.watchDoc = async () => {
		throw new Error("watchDoc broken");
	};
	const submission = (h.submission as (...a: unknown[]) => Promise<unknown>).bind(rt.harness);
	let failures = 6;
	h.submission = async (...a: unknown[]) => {
		if (failures-- > 0) throw new Error("storage hiccup");
		return submission(...a);
	};
	rt.start();
	await until(() => recs(house.root).some((r) => r.status !== "running"), 15_000, "the run to end");
	await rt.close();
	const [rec] = recs(house.root);
	assert.equal(rec.status, "timeout", `${rec.status}: ${rec.error}`);
	assert.ok(!logs.some((l) => /could not finish this run/.test(l)), "never given up while placed");
	assert.equal(rt.active.size, 0);
});

test("a give-up keeps a terminal record on disk, says it plainly and emits run.finished", async () => {
	const house = makeHouse({ a: persona("A.") });
	message(house, "a", "hi");
	const { rt } = await openRuntime(house, [replier(), replier()], {
		finalizeTries: 2,
		finalizeBackoffMs: 20,
		faults: {
			finalize: () => {
				// As if an earlier attempt wrote the final record and then failed later on.
				for (const r of recs(house.root)) if (r.status === "running") writeRecord(house.runsDir(), { ...r, status: "succeeded", summary: "kept" });
				throw new Error("cannot commit");
			},
		},
	});
	const events: string[] = [];
	rt.bus.subscribe((e) => events.push(e.type));
	rt.start();
	await until(() => rt.active.size === 0 && events.includes("run.finished"), 15_000, "the give-up");
	await rt.close();
	const [rec] = recs(house.root);
	assert.equal(rec.status, "succeeded", "the terminal record is not overwritten");
	assert.equal(rec.summary, "kept");
	const [n] = delivered(house, "alex").filter((m) => m.meta.from === "bots");
	assert.equal(n.body, `a's run could not be finished: cannot commit. It was handling a message from alex; send again or use Run now if it still needs an answer. (run ${rec.id})\n`);
	assert.doesNotMatch(n.body, /slot/);
});

test("an abort that throws is tried again on the next watchdog tick", async () => {
	const house = makeHouse({ a: `---\ndescription: A.\nbots:\n  timeout: 2s\n---\nBody.\n` });
	message(house, "a", "hi");
	const hang: FauxResponseFactory = (_ctx, options) =>
		new Promise((resolve) => {
			const done = () => resolve(fauxAssistantMessage([fauxText("")], { stopReason: "aborted" }));
			if (options?.signal?.aborted) return done();
			options?.signal?.addEventListener("abort", done);
		});
	const { rt, logs } = await openRuntime(house, [hang], { watchdogMs: 100 });
	rt.start();
	await until(() => rt.active.size === 1, 5000, "the run");
	const a = rt.active.get("a")!;
	const abort = a.conv.abort.bind(a.conv);
	let first = true;
	(a.conv as { abort: typeof abort }).abort = async (...args) => {
		if (first) {
			first = false;
			throw new Error("abort hiccup");
		}
		return abort(...args);
	};
	await until(() => recs(house.root).some((r) => r.status !== "running"), 10_000, "the timeout");
	await rt.close();
	assert.equal(recs(house.root)[0].status, "timeout");
	assert.ok(logs.some((l) => l.includes("ERROR aborting") && l.includes("abort hiccup")));
});

test("each effect after the commit stands alone: a failed record write still moves the messages and emits run.started", async () => {
	const house = makeHouse({ a: persona("A.") });
	const id = message(house, "a", "hi");
	let moved = false;
	const { rt, logs } = await openRuntime(house, [replier(), replier()], {
		faults: {
			effect: (name) => {
				if (name === "record") throw new Error("disk full");
				if (name === "events") moved = fs.existsSync(path.join(house.inbox("a"), "done", `${id}.md`));
			},
		},
	});
	const events: string[] = [];
	rt.bus.subscribe((e) => events.push(e.type));
	rt.start();
	await until(() => events.includes("run.finished"), 10_000, "the run");
	await rt.close();
	assert.ok(logs.some((l) => /ERROR after the commit .* record: disk full/.test(l)));
	assert.ok(events.includes("run.started"));
	assert.ok(moved, "the messages moved to done/ although the record write failed");
});
