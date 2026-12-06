// State fixes in the runtime, the worker sweep and the MCP approval card: a given-up run is not resurrected by recovery,
// an upkeep without a save turn has a deadline and honours its hold, a card whose answer cannot be filed is retried with
// its true outcome, a card whose approval cannot be written can be answered again, and a worker request is matched to
// its record however old it is.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { readCard, writeCard, type McpCard } from "../src/approval.ts";
import { ConvDoc } from "../src/docs.ts";
import { ulid } from "../src/house.ts";
import { localDate, localIso, readDay, writeRecord, type RunRecord } from "../src/records.ts";
import { findRecord, writeRequest } from "../src/worker.ts";
import { delivered, lastRole, makeHouse, message, openRuntime, persona, sleep, until } from "./helpers.ts";

type Ctx = Parameters<FauxResponseFactory>[0];
const recs = (root: string) => readDay(path.join(root, "runs"), localDate(Date.now()));
const textOf = (m: Ctx["messages"][number] | undefined) => (!m ? "" : typeof m.content === "string" ? m.content : (m.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join(""));
const isSummary = (ctx: Ctx) => JSON.stringify(ctx.messages).includes("context summarization assistant");

// 1. giveUp's failed record is final

test("recovery does not adopt a run whose failed record giveUp already wrote: it is marked reported and the record stays failed", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	message(house, "ops", "status please");
	let release!: () => void;
	const held = new Promise<void>((r) => (release = r));
	const { rt } = await openRuntime(house, [
		async () => fauxAssistantMessage([fauxToolCall("bots_send", { to: "alex", text: "one" })], { stopReason: "toolUse" }),
		async (_ctx, options) => {
			await Promise.race([held, new Promise((r) => options?.signal?.addEventListener("abort", r))]);
			return fauxAssistantMessage([fauxText("never")]);
		},
	]);
	rt.start();
	await until(() => delivered(house, "alex").length === 1, 10_000, "the send");
	await sleep(100);
	await rt.close();
	release();
	const [running] = recs(house.root);
	assert.equal(running.status, "running");
	// What giveUp leaves when its `reported` commit did not land: the failed record, the RunDoc still unreported.
	writeRecord(house.runsDir(), { ...running, status: "failed", error: "bots could not finish this run: disk full", outcome: "faulted", ended: localIso(Date.now()) } as RunRecord);

	const { rt: rt2, logs } = await openRuntime(house, []);
	rt2.start();
	await until(() => logs.some((l) => l.includes(`recovered ${running.id}`)), 10_000, "the recovery");
	await sleep(400);
	assert.ok(logs.some((l) => l.includes("given up before; marked reported")), logs.join("\n"));
	assert.equal(rt2.active.size, 0, "not adopted");
	assert.equal(rt2.queue.running.size, 0);
	const [rec] = recs(house.root);
	assert.equal(rec.status, "failed", "the record is not put back to running");
	assert.equal(rec.outcome, "faulted");
	await rt2.close();
	const { rt: rt3, logs: logs3 } = await openRuntime(house, []);
	rt3.start();
	await sleep(300);
	await rt3.close();
	assert.ok(!logs3.some((l) => l.includes("recovered")), "the mark landed: a third start finds nothing to recover");
});

test("recovery adopts a run whose failed, faulted record the finalizer wrote itself: only a give-up's mark keeps it from being finalized", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	message(house, "ops", "status please");
	let release!: () => void;
	const held = new Promise<void>((r) => (release = r));
	const { rt } = await openRuntime(house, [
		async () => fauxAssistantMessage([fauxToolCall("bots_send", { to: "alex", text: "one" })], { stopReason: "toolUse" }),
		async (_ctx, options) => {
			await Promise.race([held, new Promise((r) => options?.signal?.addEventListener("abort", r))]);
			return fauxAssistantMessage([fauxText("never")]);
		},
	]);
	rt.start();
	await until(() => delivered(house, "alex").length === 1, 10_000, "the send");
	await sleep(100);
	await rt.close();
	release();
	const [running] = recs(house.root);
	// What a finalizer leaves for a run that ended faulted by itself when it is killed before `reported`: settle()'s record.
	writeRecord(house.runsDir(), { ...running, status: "failed", error: "the run failed: faulted", outcome: "faulted", ended: localIso(Date.now()) } as RunRecord);

	const { rt: rt2, logs } = await openRuntime(house, [async () => fauxAssistantMessage([fauxText("done")])]);
	rt2.start();
	await until(() => logs.some((l) => l.includes(`recovered ${running.id}`)), 10_000, "the recovery");
	assert.ok(!logs.some((l) => l.includes("given up before")), logs.join("\n"));
	await until(() => rt2.active.size === 0, 10_000, "the adopted run to be finalized");
	await rt2.close();
});

// 2 and 3. An upkeep with no save turn: a deadline, then a hold that the dispatcher waits out

const SMALL_KEEP = { compaction: { enabled: true, reserveTokens: 500, keepRecentTokens: 300, backgroundTokens: 0 } } as never;

test("a compaction that hangs fails at the persona's timeout, holds the persona, and the dispatcher waits the hold out before the retry", async () => {
	const house = makeHouse({ cont: persona("Cont.", "  timeout: 1s\n"), other: persona("Other.") });
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	let summaries = 0;
	const step: FauxResponseFactory = async (ctx) => {
		if (isSummary(ctx)) {
			summaries++;
			await gate;
			return fauxAssistantMessage([fauxText("SUMMARY: all of it.")]);
		}
		return fauxAssistantMessage([fauxText("ok")]);
	};
	let offset = 0;
	const { rt, logs } = await openRuntime(house, Array.from({ length: 40 }, () => step), { settings: SMALL_KEEP, now: () => Date.now() + offset });
	rt.start();
	message(house, "cont", `first ${"filler ".repeat(400)}`);
	await until(() => recs(house.root).filter((r) => r.persona === "cont" && r.status !== "running").length === 1, 5000, "the first run");
	await rt.requestUpkeep("cont", { action: "compact", why: "alex", save: false });
	await until(() => summaries === 1, 5000, "the compaction to start");
	assert.ok(rt.queue.isRunning("cont"), "the slot is held while it hangs");
	// The deadline: the persona's own run timeout.
	await until(() => logs.some((l) => l.includes("ERROR upkeep cont: the upkeep took longer than 1 s")), 5000, "the deadline");
	await until(() => !rt.queue.isRunning("cont"), 2000, "the slot back");
	assert.ok(rt.queue.isPending("cont"), "upkeep is queued again");
	// Held: sweeps run every 100 ms and none starts it.
	await sleep(600);
	assert.ok(!rt.queue.isRunning("cont"), "the hold is waited out");
	assert.ok(rt.queue.isPending("cont"), "the entry waits, not dropped");
	assert.equal(logs.filter((l) => l.includes("ERROR upkeep cont")).length, 1, "no second try inside the hold");
	// Another persona is not held up by it, and the held entry does not spin the dispatcher.
	message(house, "other", "hello");
	await until(() => recs(house.root).some((r) => r.persona === "other" && r.status === "succeeded"), 5000, "the other persona's run");
	assert.ok(rt.queue.isPending("cont") && !rt.queue.isRunning("cont"));
	// The hold passes: the retry finds the compaction by its task, which now finishes.
	offset += 61_000;
	release();
	await until(async () => (await rt.harness.snapshot(ConvDoc, recs(house.root).find((r) => r.persona === "cont")!.conversation_id as never, context))?.upkeep === undefined, 8000, "the upkeep to end");
	await until(() => !rt.queue.isPending("cont") && !rt.queue.isRunning("cont"), 3000, "the queue to settle");
	assert.equal(summaries, 1, "one summarization: the retry found the task");
	await rt.close();
});

test("a start that throws holds the persona, and a later tick does not start it inside the hold", async () => {
	const house = makeHouse({ a: persona("A.") });
	message(house, "a", "hi");
	let fails = 0;
	let offset = 0;
	const { rt, logs } = await openRuntime(house, [async () => fauxAssistantMessage([fauxText("fine")])], {
		now: () => Date.now() + offset,
		faults: {
			beforeCommit: () => {
				fails++;
				throw new Error("no conversation");
			},
		},
	});
	rt.start();
	await until(() => logs.some((l) => l.includes("holding it 60 s")), 5000, "the hold");
	// Something puts the key back on the queue inside the hold (an upkeep's retry does): the dispatcher leaves it there.
	rt.queue.push("a", "message", Date.now());
	rt.kick();
	await sleep(500);
	assert.equal(fails, 1, "not started inside the hold");
	assert.ok(rt.queue.isPending("a"), "still queued, with its place");
	assert.ok(!rt.queue.isRunning("a"));
	await rt.close();
});

// 4. An MCP card whose answer cannot be filed, or whose approval cannot be written

const DESK = persona("Desk.", "  session: fresh\n  mcp: [n8n/execute_workflow]\n");
const cardsDir = (house: { runsDir(): string }) => path.join(house.runsDir(), "proposals", "mcp");

function newCard(house: { runsDir(): string }): McpCard {
	const id = `mcp_${ulid()}`;
	const card: McpCard = {
		id,
		persona: "desk",
		run: "R1",
		requested_by: ["alex"],
		server: "n8n",
		tool: "execute_workflow",
		args: { workflowId: "w" },
		key: "k",
		hash: "h",
		origin: { from: "alex", hop: 0, quote: "run it" },
		asked_at: localIso(Date.now()),
		unknown: "test",
	} as McpCard;
	writeCard(house as never, card);
	return card;
}

async function cardRuntime(house: ReturnType<typeof makeHouse>) {
	const mcp = { config: { file: "(test)", servers: new Map([["n8n", { url: "https://x", headers: {}, description: "n8n" }]]), skipped: [] } };
	const t = await openRuntime(house, [], { mcp });
	const calls: string[] = [];
	t.rt.mcp.ensure = (async () => {}) as never;
	t.rt.mcp.callDirect = (async (server: string, tool: string) => {
		calls.push(`${server}/${tool}`);
		return { text: "ran fine", isError: false };
	}) as never;
	return { ...t, calls };
}

test("a card whose call ran but whose answer cannot be filed is retried by the sweep with the true outcome, and the call is not made again", async () => {
	const house = makeHouse({ desk: DESK });
	const card = newCard(house);
	const { rt, logs, calls } = await cardRuntime(house);
	rt.start();
	await sleep(250);
	const done = path.join(cardsDir(house), "done");
	fs.mkdirSync(done, { recursive: true });
	fs.chmodSync(done, 0o500);
	try {
		assert.equal((await rt.answerApproval(card.id, { decision: "once", hash: card.hash, unknown: true })).status, 202);
		await until(() => logs.some((l) => l.includes(`ERROR finishing card ${card.id}`)), 5000, "the failed filing");
		assert.equal(readCard(house, card.id)?.done, false, "still pending on disk");
		assert.equal(delivered(house, "desk").filter((m) => m.meta.kind === "mcp-result").length, 0, "nothing told yet");
		await sleep(300);
	} finally {
		fs.chmodSync(done, 0o755);
	}
	await until(() => readCard(house, card.id)?.done === true, 5000, "the retry to file it");
	const told = delivered(house, "desk").filter((m) => m.meta.kind === "mcp-result");
	assert.equal(told.length, 1, "told once");
	assert.equal((told[0].meta.origin as { outcome: string }).outcome, "done", "the true outcome, not an interruption");
	assert.equal(readCard(house, card.id)?.card.decision, "approved");
	assert.deepEqual(calls, ["n8n/execute_workflow"], "the call ran once");
	assert.ok(!logs.some((l) => l.includes("the runtime stopped during the call")));
	await rt.close();
});

test("a card whose approval cannot be written is released: it can be answered again", async () => {
	const house = makeHouse({ desk: DESK });
	const card = newCard(house);
	const { rt, calls } = await cardRuntime(house);
	const pending = path.join(cardsDir(house), "pending");
	fs.chmodSync(pending, 0o500);
	try {
		const first = await rt.answerApproval(card.id, { decision: "once", hash: card.hash, unknown: true }).then(
			(r) => r.status,
			() => "threw",
		);
		assert.notEqual(first, 202, "the approval was not written");
	} finally {
		fs.chmodSync(pending, 0o755);
	}
	assert.equal(readCard(house, card.id)?.card.approved_at, undefined, "the card is as it was on disk");
	assert.equal(calls.length, 0);
	const second = await rt.answerApproval(card.id, { decision: "once", hash: card.hash, unknown: true });
	assert.equal(second.status, 202, "not stuck at already approved");
	await until(() => readCard(house, card.id)?.done === true, 5000, "the call");
	assert.deepEqual(calls, ["n8n/execute_workflow"]);
	await rt.close();
});

// 5. A worker request older than the newest days still finds its record

test("a worker request is matched to its record however old, and a request with no record is not", () => {
	const house = makeHouse({ boss: persona("Boss.") });
	const id = ulid();
	const created = new Date(Date.now() - 30 * 86_400_000);
	const rec = { id, persona: `worker:${id}`, started: localIso(created.getTime() + 60_000), worker: { parent: "boss" }, triggers: ["worker"], status: "succeeded" } as unknown as RunRecord;
	writeRecord(house.runsDir(), rec);
	// Twelve newer days, none of them holding it: the old scan of the newest 8 never reached the record.
	for (let i = 1; i <= 12; i++) fs.mkdirSync(path.join(house.runsDir(), localDate(Date.now() - i * 86_400_000)), { recursive: true });
	assert.equal(findRecord(house, id, created.toISOString())?.id, id, "found by the request's own date");
	assert.equal(findRecord(house, id), undefined, "without a date only the newest 8 days are read");
	assert.equal(findRecord(house, ulid(), created.toISOString()), undefined, "no record, no match");
	writeRequest(house, { id, from: "boss", run: "R", session: "S", brief: "b", hop: 0, created: created.toISOString() });
});

test("the sweep drops an old worker's request that has a record instead of running it again", async () => {
	const house = makeHouse({ boss: persona("Boss.", "  workers: {daily: 2}\n") });
	const id = ulid();
	const created = new Date(Date.now() - 20 * 86_400_000);
	writeRecord(house.runsDir(), { id, persona: `worker:${id}`, started: localIso(created.getTime() + 60_000), worker: { parent: "boss" }, triggers: ["worker"], status: "succeeded", consumed: [] } as unknown as RunRecord);
	for (let i = 1; i <= 12; i++) fs.mkdirSync(path.join(house.runsDir(), localDate(Date.now() - i * 86_400_000)), { recursive: true });
	writeRequest(house, { id, from: "boss", run: "R", session: "S", brief: "do it", hop: 0, created: created.toISOString() });
	const { rt } = await openRuntime(house, []);
	rt.start();
	await until(() => !fs.existsSync(path.join(house.runsDir(), "workers", `${id}.json`)), 5000, "the request to be dropped");
	await sleep(300);
	assert.ok(!recs(house.root).some((r) => r.worker), "no new run today");
	assert.equal(rt.queue.running.size, 0);
	await rt.close();
});
