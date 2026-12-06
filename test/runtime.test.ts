// The vertical slice on the faux provider: every persona on its own conversation, the queue as the only gate, and a
// restart mid-run that continues without a second submission.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { IndexDoc } from "../src/docs.ts";
import { readDay, localDate } from "../src/records.ts";
import { delivered, lastRole, makeHouse, message, openRuntime, persona, personaOfRequest, replier, sleep, until } from "./helpers.ts";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";

const records = (root: string) => readDay(path.join(root, "runs"), localDate(Date.now()));

test("a message runs end to end: one reply, a succeeded record, the message in done/", async () => {
	const house = makeHouse({ ops: persona("Ops."), chief: persona("Chief.") });
	const id = message(house, "ops", "How is the server?");
	const { rt, faux } = await openRuntime(house, [replier(), replier()]);
	rt.start();
	await until(() => records(house.root).some((r) => r.status !== "running"), 10_000, "the run to end");
	await rt.close();
	const replies = delivered(house, "alex");
	assert.equal(replies.length, 1);
	assert.equal(replies[0].meta.from, "ops");
	assert.equal(replies[0].meta.thread, id, "the reply keeps the thread");
	assert.equal(replies[0].meta.hop, 1);
	const [rec] = records(house.root);
	assert.equal(rec.status, "succeeded");
	assert.equal(rec.persona, "ops");
	assert.deepEqual(rec.consumed, [id]);
	assert.deepEqual(rec.triggers, ["alex"]);
	assert.equal(rec.priority, "alex");
	assert.equal(rec.summary, "ops answered alex.");
	assert.equal(rec.runtime, "pi");
	assert.ok(fs.existsSync(path.join(house.inbox("ops"), "done", `${id}.md`)));
	assert.equal(faux.getPendingResponseCount(), 0);
});

test("a run asks for the house's default thinking level", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	message(house, "ops", "Say hi");
	let reasoning: unknown;
	const { rt } = await openRuntime(house, [
		async (_ctx, options) => {
			reasoning = options?.reasoning;
			return fauxAssistantMessage([fauxText("hi")]);
		},
	]);
	rt.start();
	await until(() => records(house.root).some((r) => r.status !== "running"), 10_000, "the run to end");
	await rt.close();
	assert.equal(reasoning, "xhigh");
});

async function concurrency(n: number, limit: number) {
	const ids = Array.from({ length: n }, (_, i) => `p${i}`);
	const house = makeHouse(Object.fromEntries(ids.map((p) => [p, persona(p)])), `concurrency: ${limit}\n`);
	for (const p of ids) message(house, p, "hello");
	const track = { inFlight: 0, max: 0 };
	const faux = fauxProvider();
	const { rt } = await openRuntime(house, Array.from({ length: 2 * n }, () => replier(300, track)), {}, faux);
	let maxActive = 0;
	const probe = setInterval(() => (maxActive = Math.max(maxActive, rt.active.size)), 5);
	rt.start();
	await until(() => records(house.root).filter((r) => r.status === "succeeded").length === n, 20_000, "every run");
	clearInterval(probe);
	await rt.close();
	assert.equal(track.max, limit, `at most ${limit} runs in flight, and the slots are used`);
	assert.ok(maxActive <= limit);
	assert.equal(new Set(delivered(house, "alex").map((m) => m.meta.from)).size, n, "every persona answered");
	const idx = await (async () => {
		const { rt: again } = await openRuntime(house);
		const v = await again.harness.snapshot(IndexDoc, context);
		await again.close();
		return v!;
	})();
	assert.equal(new Set(ids.map((p) => idx.personas[p][0].conv)).size, n, "one conversation per persona");
}

test("two personas at concurrency 1 run one at a time", () => concurrency(2, 1));
test("three personas at concurrency 2 never run more than two at once", () => concurrency(3, 2));

test("Alex's message goes before another persona's at concurrency 1", async () => {
	const house = makeHouse({ a: persona("A."), b: persona("B."), c: persona("C.") });
	const order: string[] = [];
	const step = async (ctx: Parameters<ReturnType<typeof replier>>[0]) => {
		if (lastRole(ctx) === "user") order.push(personaOfRequest(ctx));
		return fauxAssistantMessage([fauxText("ok")]);
	};
	message(house, "b", "from chief", "chief");
	message(house, "c", "from alex");
	message(house, "a", "from chief", "chief");
	const { rt } = await openRuntime(house, [step, step, step]);
	rt.start();
	await until(() => records(house.root).filter((r) => r.status !== "running").length === 3);
	await rt.close();
	assert.equal(order[0], "c");
	assert.deepEqual(order.slice(1), ["a", "b"], "then FIFO by queue order (sweep order)");
});

test("a restart mid-run continues the run without a second submission", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const id = message(house, "ops", "status please");
	let release!: () => void;
	const held = new Promise<void>((r) => (release = r));
	let firstCall = 0;
	const first = fauxProvider();
	// The first process gets the tool call, then hangs in the second request until it is closed.
	const { rt } = await openRuntime(
		house,
		[
			async () => {
				firstCall++;
				return fauxAssistantMessage([fauxToolCall("bots_send", { to: "alex", text: "one" })], { stopReason: "toolUse" });
			},
			async (_ctx, options) => {
				await Promise.race([held, new Promise((r) => options?.signal?.addEventListener("abort", r))]);
				return fauxAssistantMessage([fauxText("never")]);
			},
		],
		{},
		first,
	);
	rt.start();
	await until(() => delivered(house, "alex").length === 1, 10_000, "the send");
	await sleep(100);
	await rt.close();
	release();
	assert.equal(records(house.root)[0].status, "running");

	const second = fauxProvider();
	const { rt: rt2, logs } = await openRuntime(house, [async () => fauxAssistantMessage([fauxText("done after restart")])], {}, second);
	rt2.start();
	await until(() => records(house.root)[0].status !== "running", 10_000, "the run to end after the restart");
	await rt2.close();
	const [rec] = records(house.root);
	assert.equal(rec.status, "succeeded", JSON.stringify(rec));
	assert.equal(rec.summary, "done after restart");
	assert.equal(records(house.root).length, 1, "one record, one run");
	assert.equal(delivered(house, "alex").length, 1, "the send is not repeated");
	assert.equal(firstCall, 1);
	assert.equal(second.getPendingResponseCount(), 0);
	assert.ok(logs.some((l) => l.includes(`recovered ${rec.id}`)));
	assert.ok(fs.existsSync(path.join(house.inbox("ops"), "done", `${id}.md`)));
});

test("deliver writes the message, queues it when asked, and tells the pages once: the sweep does not announce it again", async () => {
	const house = makeHouse({ ops: persona("Ops."), chief: persona("Chief.") });
	const { rt } = await openRuntime(house);
	const told: string[] = [];
	rt.bus.subscribe((e) => {
		if (e.type === "message.created") told.push((e.data as { id: string }).id);
	});
	const meta = (id: string, to: string) => ({ id, from: "bots", to, thread: id, hop: 0, created: new Date().toISOString(), kind: "notice" as const });
	rt.deliver(meta("01DELIVERQUEUED0000000000A", "ops"), "queued\n", { trigger: "message" });
	rt.deliver(meta("01DELIVERFILED00000000000B", "chief"), "filed\n");
	assert.deepEqual(delivered(house, "ops").map((m) => m.meta.id), ["01DELIVERQUEUED0000000000A"]);
	assert.deepEqual(delivered(house, "chief").map((m) => m.meta.id), ["01DELIVERFILED00000000000B"]);
	assert.ok(rt.queue.isPending("ops") || rt.queue.isRunning("ops"), "a trigger queues it");
	rt.sweep();
	assert.deepEqual(told, ["01DELIVERQUEUED0000000000A", "01DELIVERFILED00000000000B"], "each told once");
	await rt.close();
});
