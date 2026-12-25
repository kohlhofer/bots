// A computer that sleeps past a run's deadline: the run did nothing meanwhile, so it gets its time back; a run is given up on only once its
// abort went out; and one given up on runs no further tool (src/runtime.ts watch1, src/clock.ts).
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { SleepClock } from "../src/clock.ts";
import { localDate, readDay } from "../src/records.ts";
import { RunDoc } from "../src/docs.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { delivered, makeHouse, message, openRuntime, persona, sleep, until } from "./helpers.ts";

const recs = (root: string) => readDay(path.join(root, "runs"), localDate(Date.now()));
const say = (text: string): FauxResponseFactory => async () => fauxAssistantMessage([fauxText(text)]);
const send = (text: string) => fauxAssistantMessage([fauxToolCall("bots_send", { to: "alex", text })], { stopReason: "toolUse" });

test("the clock tells a sleep from a late tick", () => {
	const c = new SleepClock(30_000);
	assert.equal(c.tick(1000), 0, "the first tick has nothing before it");
	assert.equal(c.tick(21_000), 0, "a busy computer");
	assert.equal(c.tick(3_621_000), 3_600_000);
	assert.equal(c.tick(3_622_000), 0);
	assert.equal(c.tick(1000), 0, "a clock set back");
});

test("a run the computer slept through goes on and does its work; its deadline moved by the sleep", async () => {
	const house = makeHouse({ ops: `---\ndescription: Ops.\nbots:\n  timeout: 10m\n---\nBody.\n` });
	let off = 0;
	let asked = false;
	const { rt, logs } = await openRuntime(house, [async () => ((asked = true), await sleep(1200), send("done after the sleep")), say("done")], { now: () => Date.now() + off, watchdogMs: 50 });
	rt.start();
	message(house, "ops", "long job");
	await until(() => asked && rt.active.size === 1, 5000, "the run");
	const a = rt.active.get("ops")!;
	const was = a.run.deadline;
	await sleep(200);
	off = 2 * 3_600_000;
	await until(() => a.run.deadline > was, 3000, "the deadline to move");
	assert.ok(Math.abs(a.run.deadline - was - off) < 5000, String(a.run.deadline - was));
	await until(async () => (await rt.harness.snapshot(RunDoc, a.conv.id, BACKGROUND_CONTEXT))?.current?.deadline === a.run.deadline, 3000, "the RunDoc to say so too");
	await until(() => rt.active.size === 0, 10_000, "the run's end");
	await rt.close();
	assert.equal(recs(house.root)[0]?.status ?? "succeeded", "succeeded", logs.join("\n"));
	assert.ok(delivered(house, "alex").some((m) => m.body.includes("done after the sleep")));
	assert.ok(logs.some((l) => /EVENT woke after 72\d\d s asleep/.test(l)));
	assert.ok(!logs.some((l) => l.includes("EVENT timeout")));
});

test("a run far past its deadline is aborted, not given up on unaborted; the grace starts at the abort", async () => {
	const house = makeHouse({ ops: `---\ndescription: Ops.\nbots:\n  timeout: 10m\n---\nBody.\n` });
	let off = 0;
	let aborted = false;
	const { rt, logs } = await openRuntime(
		house,
		[
			(_ctx, o) =>
				new Promise((resolve) =>
					o?.signal?.addEventListener("abort", () => {
						aborted = true;
						resolve(fauxAssistantMessage([fauxText("")], { stopReason: "aborted" }));
					}),
				),
		],
		// The clock's jump is no sleep here: the watchdog itself was held up past the deadline and its grace.
		{ now: () => Date.now() + off, watchdogMs: 50, sleepGapMs: Infinity },
	);
	rt.start();
	message(house, "ops", "long job");
	await until(() => rt.active.size === 1, 5000, "the run");
	await sleep(200);
	off = 3_600_000;
	await until(() => rt.active.size === 0, 10_000, "the end");
	await rt.close();
	assert.equal(aborted, true, "the abort went out");
	assert.ok(logs.some((l) => l.includes("EVENT timeout")));
	assert.ok(!logs.some((l) => l.includes("gave up on it")));
});

test("a run given up on runs no further tool", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	let answer!: () => void;
	const held = new Promise<void>((r) => (answer = r));
	let asked = false;
	const { rt } = await openRuntime(house, [async () => ((asked = true), await held, send("sent after bots gave up")), say("done")], { watchdogMs: 60_000 });
	rt.start();
	message(house, "ops", "x");
	await until(() => asked, 5000, "the run");
	const a = rt.active.get("ops")!;
	// Given up on while the harness goes on, as an abort that was lost would leave it.
	(rt as unknown as { life: { abandon(k: string, a: unknown, why: string): void } }).life.abandon("ops", a, "timedOut");
	answer();
	await a.conv.waitForIdle(BACKGROUND_CONTEXT);
	await rt.close();
	assert.ok(!delivered(house, "alex").some((m) => m.body.includes("sent after bots gave up")), "nothing was sent");
});
