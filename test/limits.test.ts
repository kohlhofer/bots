// Run limits: the per-persona turn cap, approval results at Alex's priority, the hourly rate and its card, and the
// continue card for a run stopped at its timeout or turn cap.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { appendFeedback } from "../src/feedback.ts";
import { IndexDoc, RunDoc } from "../src/docs.ts";
import { isApprovalResult, limitJson, originLine, readLimit, readPendingLimits, writeLimit, type ContinueCard, type RateCard } from "../src/limits.ts";
import { localDate, localIso, readDay } from "../src/records.ts";
import { status } from "../src/web.ts";
import { ALEX, delivered, lastRole, makeHouse, message, openRuntime, persona, replier, sleep, until } from "./helpers.ts";
import { mod, startPage } from "./ui-dom.ts";

const recs = (root: string) => readDay(path.join(root, "runs"), localDate(Date.now()));
/** A model that calls a tool forever: only the turn cap ends its run. */
const looping: FauxResponseFactory = async () => fauxAssistantMessage([fauxToolCall("recall", { query: "x" })], { stopReason: "toolUse" });
const answers: FauxResponseFactory = async () => fauxAssistantMessage([fauxText("Done.")]);
const many = (f: FauxResponseFactory, n = 12) => Array.from({ length: n }, () => f);
const ORIGIN = { from: "chief", thread: "T", quote: "run it", card: "mcp_1", tool: "n8n/update_workflow", outcome: "done" };
const PROP = "prop_01M70M2VY824T8WTRG3D9YF46N";

/** A cron expression that fired two minutes ago: inside the startup catch-up window. */
function justNow(): string {
	const d = new Date(Date.now() - 120_000);
	return `${d.getMinutes()} ${d.getHours()} * * *`;
}

test("bots.turns caps a persona's run; the conversation is configured with it", async () => {
	const house = makeHouse({ ops: persona("Ops.", "  turns: 2\n") });
	message(house, "ops", "go");
	const { rt } = await openRuntime(house, many(looping));
	rt.start();
	await until(() => recs(house.root).some((r) => r.status !== "running"), 10_000, "the run");
	await until(() => rt.active.size === 0, 5000, "the slot");
	const agent = await (await rt.personaConversation("ops")).agent(context);
	await rt.close();
	assert.equal(recs(house.root)[0].outcome, "turn_limit");
	assert.equal(agent.maxTurns, 2);
});

test("a house default for turns applies; without one a persona keeps 40", async () => {
	const house = makeHouse({ a: persona("A."), b: persona("B.", "  turns: 7\n") }, "turns: 12\n");
	message(house, "a", "go");
	message(house, "b", "go");
	const { rt } = await openRuntime(house, many(answers));
	rt.start();
	await until(() => recs(house.root).filter((r) => r.status === "succeeded").length === 2, 10_000, "both runs");
	await until(() => rt.active.size === 0, 5000, "the slots");
	assert.equal((await (await rt.personaConversation("a")).agent(context)).maxTurns, 12);
	assert.equal((await (await rt.personaConversation("b")).agent(context)).maxTurns, 7);
	await rt.close();
});

test("upkeep and reflect keep the fixed 40 turns whatever the persona's turns", async () => {
	const house = makeHouse({ cont: persona("Cont.", "  turns: 3\n") }, `reflect_at: "${justNow()}"\n`);
	appendFeedback(house, { at: new Date().toISOString(), persona: "cont", message: "01M", thread: "T", verdict: "good", excerpt: "Fine." });
	const { rt } = await openRuntime(house, many(answers));
	rt.start();
	const of = (t: string) => recs(house.root).filter((r) => r.triggers.includes(t) && r.status !== "running");
	await until(() => of("reflect").length === 1, 10_000, "the reflection");
	await until(() => rt.active.size === 0, 5000, "the slot");
	const conv = await rt.personaConversation("cont");
	assert.equal((await conv.agent(context)).maxTurns, 40, "the weekly review");
	await rt.requestUpkeep("cont", { action: "new", why: "alex", save: true });
	await until(() => of("upkeep").length === 1, 10_000, "the upkeep");
	await until(() => rt.active.size === 0, 5000, "the slot");
	assert.equal((await conv.agent(context)).maxTurns, 40, "the save turn");
	await rt.close();
});

test("a worker keeps the fixed 40 turns, not its parent's", async () => {
	const house = makeHouse({ r: persona("R.", "  turns: 5\n  workers: {daily: 2}\n") });
	message(house, "r", "go");
	const model: FauxResponseFactory = async (ctx) => {
		if (JSON.stringify(ctx.messages).includes("# bots worker ")) return fauxAssistantMessage([fauxText("Worker done.")]);
		if (lastRole(ctx) === "user" && JSON.stringify(ctx.messages.at(-1)).includes("go")) return fauxAssistantMessage([fauxToolCall("bots_spawn", { brief: "Do it." })], { stopReason: "toolUse" });
		return fauxAssistantMessage([fauxText("ok")]);
	};
	const { rt } = await openRuntime(house, many(model));
	rt.start();
	await until(() => recs(house.root).some((r) => r.worker && r.status !== "running"), 15_000, "the worker");
	await until(() => rt.active.size === 0, 5000, "the slots");
	const conv = await rt.harness.conversation(Object.values((await rt.harness.snapshot(IndexDoc, context))!.workers)[0], context);
	assert.equal((await conv!.agent(context)).maxTurns, 40);
	await rt.close();
});

test("what counts as an approval result: from bots, an mcp-result or a proposal's answer", () => {
	const m = (from: string, kind: string, id = "x") => ({ meta: { id, from, to: "p", thread: "t", hop: 0, created: "", kind }, body: "", path: "" });
	assert.ok(isApprovalResult(m("bots", "mcp-result", "mcp-result-mcp_1")));
	for (const a of ["approved", "rejected", "stale"]) assert.ok(isApprovalResult(m("bots", "notice", `${a}-${PROP}`)), a);
	assert.ok(!isApprovalResult(m("chief", "mcp-result")), "a persona's message is not one");
	assert.ok(!isApprovalResult(m("chief", "notice", `approved-${PROP}`)));
	assert.ok(!isApprovalResult(m("bots", "notice", "run-failed-01")), "another notice is not one");
	assert.ok(!isApprovalResult(m("bots", "notice", "approved-prop_short")));
	assert.ok(!isApprovalResult(m("bots", "message", `approved-${PROP}`)));
});

test("a card's outcome runs at Alex's priority past a full window; a look-alike is limited", async () => {
	const house = makeHouse({ ops: persona("Ops.", "  runs_per_hour: 1\n"), news: persona("News.", "  runs_per_hour: 1\n") });
	message(house, "ops", "the call ran", "bots", { kind: "mcp-result", origin: ORIGIN });
	message(house, "news", "not really", "bots", { kind: "notice" });
	const { rt, logs } = await openRuntime(house, [replier(), replier()]);
	rt.queue.noteRun("ops", Date.now());
	rt.queue.noteRun("news", Date.now());
	rt.start();
	await until(() => recs(house.root).some((r) => r.status === "succeeded"), 10_000, "the run");
	await until(() => logs.some((l) => l.includes("EVENT paused news")), 5000, "the look-alike's pause");
	await rt.close();
	const [rec, other] = recs(house.root);
	assert.equal(other, undefined, "the look-alike did not run");
	assert.equal(rec.persona, "ops");
	assert.equal(rec.priority, "alex");
	assert.deepEqual(rec.triggers, ["message"], "the trigger stays message");
	assert.equal(house.scan("news").messages.length, 1);
});

test("an approval result raises a persona's waiting entry in place", async () => {
	const house = makeHouse({ a: persona("A."), ops: persona("Ops.") });
	let release!: () => void;
	const held = new Promise<void>((r) => (release = r));
	const model: FauxResponseFactory = async (ctx) => {
		if (JSON.stringify(ctx.messages).includes("You are a.")) await held;
		return fauxAssistantMessage([fauxText("ok")]);
	};
	message(house, "a", "hold the slot");
	const { rt } = await openRuntime(house, many(model), { sweepMs: 60_000 });
	rt.start();
	await until(() => rt.active.has("a"), 5000, "a's run");
	message(house, "ops", "from a persona", "chief");
	rt.sweep();
	assert.equal(rt.queue.pending.get("ops")?.priority, "message");
	message(house, "ops", "the outcome", "bots", { kind: "mcp-result", origin: ORIGIN });
	rt.sweep();
	assert.equal(rt.queue.pending.get("ops")?.priority, "alex");
	release();
	await rt.close();
});

const BASE_CARD: ContinueCard = { id: "", kind: "continue", persona: "slow", run: "", run_started: localIso(Date.now()), stopped: "timeout", session: "continuous", conversation_id: 1, messages: [], senders: [], hop: 0, replyThreads: {}, trusted: false, summary: null, attempt: 1, asked_at: localIso(Date.now()) };

/** Two runs of chief's messages, one at a time, then a third that trips the rate. */
async function tripped(extra: Parameters<typeof openRuntime>[2] = {}) {
	const house = makeHouse({ ops: persona("Ops.", "  runs_per_hour: 2\n"), chief: persona("Chief.") });
	const { rt, logs } = await openRuntime(house, many(answers, 20), extra);
	rt.start();
	for (const [i, text] of ["one", "two"].entries()) {
		message(house, "ops", text, "chief");
		await until(() => recs(house.root).filter((r) => r.persona === "ops" && r.status === "succeeded").length === i + 1, 10_000, `run ${i + 1}`);
		await until(() => !rt.queue.isRunning("ops"), 5000, "the slot");
	}
	const held = message(house, "ops", "three", "chief");
	await until(() => logs.some((l) => l.includes("EVENT paused ops")), 10_000, "the pause");
	return { house, rt, logs, held };
}
const sweeps = async (rt: Parameters<typeof status>[0]) => {
	for (let i = 0; i < 10; i++) {
		rt.kick();
		await sleep(15);
		await rt.settled();
	}
};
const notices = (house: ReturnType<typeof makeHouse>) => delivered(house, "alex").filter((m) => String(m.meta.id).startsWith("limit-"));

test("the rate: the third run of an hour waits, with one card, one notice and one log line however many sweeps; Keep going runs it and resets", async () => {
	const { house, rt, logs, held } = await tripped();
	await sweeps(rt);
	assert.equal(logs.filter((l) => l.includes("EVENT paused ops")).length, 1);
	const cards = readPendingLimits(house);
	assert.equal(cards.length, 1);
	assert.equal(cards[0].kind, "rate");
	assert.match(cards[0].id, /^limit_[0-9A-Z]{26}$/);
	const n = notices(house);
	assert.equal(n.length, 1);
	assert.equal(n[0].meta.id, `limit-ops-${localDate(Date.now())}`);
	assert.match(n[0].body, /ops started 2 runs in the last hour and is paused until \d\d:\d\d; it resumes by itself\./);
	assert.equal(recs(house.root).filter((r) => r.persona === "ops").length, 2);
	assert.ok(house.exists("ops", held) && house.scan("ops").messages.some((m) => m.meta.id === held), "the message stays in the inbox");
	assert.deepEqual(status(rt).pending, [], "nothing pending: the watcher is not held");
	assert.equal(rt.approvalCount(), 1);
	assert.equal(status(rt).approvals, 1);
	assert.equal(rt.pausedUntil("ops"), (cards[0] as RateCard).until);
	assert.deepEqual((await rt.approvals() as { kind: string; limit: string; id: string }[]).map((a) => [a.kind, a.limit, a.id]), [["limit", "rate", cards[0].id]]);
	assert.equal((await rt.answerApproval(cards[0].id, { decision: "reject" })).status, 400, "the rate card has one answer");
	assert.deepEqual(await rt.answerApproval(cards[0].id, { decision: "once" }), { status: 200, body: { ok: true } });
	await until(() => recs(house.root).filter((r) => r.persona === "ops" && r.status === "succeeded").length === 3, 10_000, "the held run");
	assert.equal(rt.pausedUntil("ops"), null);
	assert.equal(rt.queue.runsInWindow("ops", Date.now()), 1, "the window was reset, so the third run counts first");
	assert.equal(readLimit(house, cards[0].id)!.card.decision, "approved");
	assert.equal(readPendingLimits(house).length, 0);
	await rt.close();
});

test("the pause survives a restart with no second card or notice; Alex's message runs only his batch, and Run now the normal one", async () => {
	const { house, rt, held } = await tripped();
	await rt.close();
	const { rt: again, logs } = await openRuntime(house, many(answers, 8));
	again.start();
	await sweeps(again);
	assert.equal(readPendingLimits(house).length, 1, "one card");
	assert.ok(again.pausedUntil("ops"), "still paused");
	assert.equal(notices(house).length, 1, "no second notice");
	assert.equal(logs.filter((l) => l.includes("EVENT paused")).length, 0);
	const mine = message(house, "ops", "from alex");
	await until(() => recs(house.root).some((r) => r.consumed.includes(mine) && r.status === "succeeded"), 10_000, "alex's run");
	const run = recs(house.root).find((r) => r.consumed.includes(mine))!;
	assert.deepEqual(run.consumed, [mine], "only his message");
	assert.equal(run.priority, "alex");
	assert.ok(house.scan("ops").messages.some((m) => m.meta.id === held), "chief's keeps waiting");
	assert.equal(again.queue.runsInWindow("ops", Date.now()), 0, "his run is not counted");
	again.runNow("ops");
	await until(() => recs(house.root).some((r) => r.consumed.includes(held) && r.status === "succeeded"), 10_000, "Run now");
	assert.deepEqual(recs(house.root).find((r) => r.consumed.includes(held))!.triggers, ["manual"], "Run now takes the normal batch");
	await again.close();
});

test("past its time the card expires and the messages run; a later episode the same day re-arms a card without a new notice", async () => {
	// Noon today, so the hour's jump stays inside the day that recs() and the one-notice-a-day id read.
	const noon = new Date();
	noon.setHours(12, 0, 0, 0);
	let clock = noon.getTime();
	const { house, rt, logs, held } = await tripped({ now: () => clock });
	const [card] = readPendingLimits(house);
	clock += 3_600_001;
	await until(() => recs(house.root).some((r) => r.consumed.includes(held) && r.status === "succeeded"), 10_000, "the run after the pause");
	assert.equal(readLimit(house, card.id)!.card.decision, "expired");
	assert.equal(logs.filter((l) => l.includes(`EVENT pause-ended ${card.persona}`)).length, 1);
	await until(() => !rt.queue.isRunning("ops"), 5000, "the slot");
	for (const text of ["four", "five"]) {
		message(house, "ops", text, "chief");
		await sleep(150);
		await until(() => !rt.queue.isRunning("ops") && !rt.queue.isPending("ops"), 5000, "the slot");
	}
	await until(() => readPendingLimits(house).length === 1, 5000, "a second card");
	assert.notEqual(readPendingLimits(house)[0].id, card.id);
	assert.equal(notices(house).length, 1, "one notice a day per persona");
	await rt.close();
});

test("while paused an approval result runs alone at Alex's priority, and the weekly review goes on", async () => {
	const house = makeHouse({ ops: persona("Ops.") }, `reflect_at: "${justNow()}"\n`);
	const until1 = localIso(Date.now() + 3_600_000);
	const card: RateCard = { id: "limit_01M70M2VY824T8WTRG3D9YF46N", kind: "rate", persona: "ops", runs: 2, asked_at: localIso(Date.now()), until: until1 };
	writeLimit(house, card);
	const waiting = message(house, "ops", "from chief", "chief");
	const outcome = message(house, "ops", "the call ran", "bots", { kind: "mcp-result", origin: ORIGIN });
	const { rt } = await openRuntime(house, many(answers));
	rt.start();
	await until(() => recs(house.root).filter((r) => r.status === "succeeded").length === 2, 10_000, "the outcome's run and the review");
	await sweeps(rt);
	const done = recs(house.root);
	const of = done.find((r) => r.consumed.includes(outcome))!;
	assert.deepEqual(of.consumed, [outcome], "only the approval result in the batch");
	assert.equal(of.priority, "alex");
	assert.deepEqual(done.find((r) => r.triggers.includes("reflect"))!.triggers, ["reflect"]);
	assert.ok(house.scan("ops").messages.some((m) => m.meta.id === waiting), "the rest waits");
	assert.ok(rt.pausedUntil("ops"), "still paused");
	await rt.close();
});

type Ctx = Parameters<FauxResponseFactory>[0];
/** A model step that records its request, then answers. */
const capturing = (seen: Ctx[], reply = "Finished.") => (async (ctx) => (seen.push(ctx), fauxAssistantMessage([fauxText(reply)]))) as FauxResponseFactory;
/** Runs ops once with turns 1 so it stops at the cap; returns the card. */
async function stopped(session = "continuous", extra: Parameters<typeof openRuntime>[2] = {}, from = "chief", steps: FauxResponseFactory[] = []) {
	const house = makeHouse({ ops: persona("Ops.", `  session: ${session}\n  turns: 1\n`) });
	const first = message(house, "ops", "the original request", from);
	const { rt, logs } = await openRuntime(house, [looping, ...steps], extra);
	rt.start();
	await until(() => readPendingLimits(house).length === 1, 10_000, "the card");
	await until(() => !rt.queue.isRunning("ops"), 5000, "the slot");
	return { house, rt, logs, first, card: readPendingLimits(house)[0] as ContinueCard };
}
const conversationOf = (root: string, run: string) => recs(root).find((r) => r.id === run)!.conversation_id;
const lastUser = (c: Ctx) => JSON.stringify(c.messages.findLast((m) => m.role === "user"));
type ContinueView = { limit: string; stopped: string; origin_line?: string; picks_up: boolean; tool_calls: number; asks_for_gated: boolean; run_started: string };

test("a run stopped at its turn cap: one card and one notice, nothing held; Continue carries on in the same conversation", async () => {
	const seen: Ctx[] = [];
	const { house, rt, card, logs } = await stopped("continuous", {}, "chief", [capturing(seen)]);
	const rec = recs(house.root)[0];
	assert.equal(rec.status, "failed");
	assert.equal(rec.outcome, "turn_limit");
	assert.equal(card.id, `limit_${rec.id}`);
	assert.equal(card.stopped, "turn_limit");
	assert.equal(card.attempt, 1);
	assert.deepEqual(rec.limit, { card: card.id, stopped: "turn_limit" });
	assert.equal(rec.tool_calls, 1);
	const notice = delivered(house, "alex").filter((m) => m.meta.id === `run-failed-${rec.id}`);
	assert.equal(notice.length, 1);
	assert.equal(notice[0].body, `ops used all 1 tool rounds and stopped. Continue or dismiss it on the Approvals page. For chief's message: the original request (run ${rec.id})\n`);
	assert.deepEqual(status(rt).pending, [], "an unanswered card holds nothing");
	assert.deepEqual(status(rt).running, []);
	const [view] = (await rt.approvals()) as ContinueView[];
	assert.equal(view.limit, "continue");
	assert.equal(view.picks_up, true);
	assert.equal(view.tool_calls, 1);
	assert.equal((await rt.answerApproval(card.id, { decision: "once" })).status, 202);
	assert.equal((await rt.answerApproval(card.id, { decision: "once" })).status, 409, "only once");
	await until(() => recs(house.root).some((r) => r.triggers.includes("continue") && r.status === "succeeded"), 10_000, "the continued run");
	await until(() => !rt.queue.isRunning("ops"), 5000, "the slot");
	const cont = recs(house.root).find((r) => r.triggers.includes("continue"))!;
	assert.equal(cont.priority, "alex");
	assert.equal(cont.continued_from, rec.id);
	assert.equal(cont.conversation_id, rec.conversation_id, "the same conversation");
	assert.equal(readLimit(house, card.id)!.card.decision, "continued");
	assert.deepEqual(recs(house.root).find((r) => r.id === rec.id)!.limit, { card: card.id, stopped: "turn_limit", decision: "continued" });
	const input = lastUser(seen[0]);
	assert.match(input, /Your last run stopped because it used all its tool rounds\. Carry on from where it stopped/);
	assert.ok(JSON.stringify(seen[0].messages).includes("the original request"), "the earlier turn is still in the conversation");
	assert.ok(!input.includes("did not finish"), "no second note about the same stop");
	assert.equal(logs.filter((l) => l.includes("EVENT continue-card")).length, 1);
	await rt.close();
});

test("a fresh persona whose stopped run is still the latest carries on without a reset", async () => {
	const seen: Ctx[] = [];
	const { house, rt, card } = await stopped("fresh", {}, "chief", [capturing(seen)]);
	await rt.answerApproval(card.id, { decision: "once" });
	await until(() => recs(house.root).some((r) => r.triggers.includes("continue") && r.status === "succeeded"), 10_000, "the continued run");
	await rt.close();
	assert.match(lastUser(seen[0]), /Carry on from where it stopped/);
	assert.ok(JSON.stringify(seen[0].messages).includes("the original request"), "no reset");
	assert.equal(recs(house.root)[1].conversation_id, recs(house.root)[0].conversation_id);
});

test("a fresh persona that has moved on starts over: reset, the original quoted with the last text, and untrusted", async () => {
	const seen: Ctx[] = [];
	const { house, rt, card, first } = await stopped("fresh", {}, "alex", [answers, capturing(seen)]);
	const later = message(house, "ops", "something else");
	await until(() => recs(house.root).some((r) => r.consumed.includes(later) && r.status === "succeeded"), 10_000, "the later run");
	await until(() => !rt.queue.isRunning("ops"), 5000, "the slot");
	const [view] = (await rt.approvals()) as ContinueView[];
	assert.equal(view.picks_up, false);
	assert.equal(view.tool_calls, 1, "the stopped run's count, from its record");
	await rt.answerApproval(card.id, { decision: "once" });
	await until(() => recs(house.root).some((r) => r.triggers.includes("continue") && r.status !== "running"), 10_000, "the restart");
	const conv = await rt.personaConversation("ops");
	const doc = await rt.harness.snapshot(RunDoc, conv.id, context);
	await rt.close();
	assert.equal(doc?.current?.trusted, false, "the first attempt may have made these calls");
	const input = lastUser(seen[0]);
	assert.ok(house.exists("ops", first));
	assert.match(input, /the original request/);
	assert.match(input, /takes up an earlier one that stopped because it used all its tool rounds/);
	assert.ok(!JSON.stringify(seen[0].messages).includes("something else"), "the later run is gone with the reset");
});

test("a continuous persona that has moved on is never reset: approving an old card keeps its session", async () => {
	const seen: Ctx[] = [];
	const { house, rt, card } = await stopped("continuous", {}, "chief", [answers, capturing(seen)]);
	const later = message(house, "ops", "something else");
	await until(() => recs(house.root).some((r) => r.consumed.includes(later) && r.status === "succeeded"), 10_000, "the later run");
	await until(() => !rt.queue.isRunning("ops"), 5000, "the slot");
	await rt.answerApproval(card.id, { decision: "once" });
	await until(() => recs(house.root).some((r) => r.triggers.includes("continue") && r.status !== "running"), 10_000, "the restart");
	await rt.close();
	assert.match(lastUser(seen[0]), /takes up an earlier one that stopped/);
	assert.match(lastUser(seen[0]), /the original request/);
	assert.ok(JSON.stringify(seen[0].messages).includes("something else"), "the session is intact");
	assert.equal(recs(house.root).at(-1)!.conversation_id, conversationOf(house.root, card.run));
});

test("a persona-started run's card and notice say whose message it was, by display name", async () => {
	const house = makeHouse({ ops: persona("Ops.", "  turns: 1\n"), chief: `---\nname: Chief of Staff\ndescription: C.\nbots:\n  budget: 20\n---\nBody.\n` });
	message(house, "ops", "pull last week's runs\nand write them up", "chief");
	const { rt } = await openRuntime(house, [looping]);
	rt.start();
	await until(() => readPendingLimits(house).length === 1, 10_000, "the card");
	await until(() => !rt.queue.isRunning("ops"), 5000, "the slot");
	const rec = recs(house.root)[0];
	const [view] = (await rt.approvals()) as ContinueView[];
	assert.equal(view.origin_line, "For Chief of Staff's message: pull last week's runs");
	assert.equal(delivered(house, "alex").find((m) => m.meta.id === `run-failed-${rec.id}`)!.body, `ops used all 1 tool rounds and stopped. Continue or dismiss it on the Approvals page. For Chief of Staff's message: pull last week's runs (run ${rec.id})\n`);
	await rt.close();
});

test("a scheduled run's card and notice say it ran on its schedule", async () => {
	const house = makeHouse({ ops: persona("Ops.", '  turns: 1\n  schedule: ["* * * * *"]\n') });
	const { rt } = await openRuntime(house, [looping]);
	rt.start();
	await until(() => readPendingLimits(house).length === 1, 10_000, "the card");
	await until(() => !rt.queue.isRunning("ops"), 5000, "the slot");
	const rec = recs(house.root)[0];
	const [view] = (await rt.approvals()) as ContinueView[];
	assert.equal(view.origin_line, "On its schedule");
	assert.equal(delivered(house, "alex").find((m) => m.meta.id === `run-failed-${rec.id}`)!.body, `ops used all 1 tool rounds and stopped. Continue or dismiss it on the Approvals page. On its schedule (run ${rec.id})\n`);
	await rt.close();
});

test("the origin line: each kind of start, one short line, hidden characters escaped, and none when nothing is known", () => {
	const name = (id: string) => (id === "alex" ? "you" : id === "chief" ? "Chief of Staff" : id);
	const line = (o: Omit<NonNullable<ContinueCard["origin"]>, "hop">) => originLine({ hop: 0, ...o }, name, "alex");
	assert.equal(line({ from: "alex", quote: "first\nsecond" }), "For your message: first");
	assert.equal(line({ from: "chief", quote: "" }), "For Chief of Staff's message");
	assert.equal(line({ from: "alex", quote: "Alex started this run by hand.", via: "hand" }), "From Run now");
	assert.equal(line({ from: "bots", quote: "No message started this run.", via: "schedule" }), "On its schedule");
	assert.equal(line({ from: "bots", quote: "No message started this run.", via: "none" }), undefined);
	assert.equal(line({ from: "alex", quote: "alex:\n> a\n\nchief:\n> b", senders: ["alex", "chief"] }), "For messages from you and Chief of Staff");
	assert.equal(line({ from: "chief", quote: "alex:\n> a", inherited: true }), "For Chief of Staff's earlier request");
	assert.equal(line({ from: "bots", quote: "No message started this run.", inherited: true }), undefined);
	assert.equal(line({ from: "bots", quote: "Your proposal was approved.\nmore" }), "From a bots notice: Your proposal was approved.");
	assert.equal(line({ from: "chief", quote: "look\u202ehere" }), "For Chief of Staff's message: look\\u{202E}here");
	assert.equal(line({ from: "alex", quote: "x".repeat(200) }), `For your message: ${"x".repeat(120)}…`);
	assert.equal(originLine(undefined, name, "alex"), undefined);
	assert.equal(JSON.stringify(limitJson({ kind: "continue", id: "limit_R", persona: "ops" } as ContinueCard, name, "alex")).includes("origin_line"), false);
});

// The page reads the approvals again on a run event, so an open continue card does not keep a stale promise: web/app/controller.test.tsx, "refreshes".

test("Dismiss ends the card, marks the record and starts no run", async () => {
	const { house, rt, card, logs } = await stopped();
	assert.deepEqual(await rt.answerApproval(card.id, { decision: "reject" }), { status: 200, body: { ok: true } });
	await sleep(200);
	assert.equal(readLimit(house, card.id)!.card.decision, "dismissed");
	assert.equal(readPendingLimits(house).length, 0);
	assert.deepEqual(recs(house.root)[0].limit, { card: card.id, stopped: "turn_limit", decision: "dismissed" });
	assert.equal(recs(house.root).length, 1, "no run");
	assert.equal(logs.filter((l) => l.includes("EVENT submitted")).length, 1);
	assert.equal((await rt.answerApproval(card.id, { decision: "once" })).status, 404);
	await rt.close();
});

test("an approved card left unstarted by a crash runs on the next start", async () => {
	const { house, rt, card } = await stopped();
	card.approved_at = localIso(Date.now());
	writeLimit(house, card);
	await rt.close();
	const { rt: again } = await openRuntime(house, [answers]);
	again.start();
	await until(() => recs(house.root).some((r) => r.triggers.includes("continue") && r.status === "succeeded"), 10_000, "the continued run");
	await until(() => readPendingLimits(house).length === 0, 5000, "the card to finish");
	await again.close();
	assert.equal(readLimit(house, card.id)!.card.decision, "continued");
});

test("a run past its timeout offers a card; five waiting is the most", async () => {
	const hang: FauxResponseFactory = (_ctx, options) =>
		new Promise((resolve) => {
			const done = () => resolve(fauxAssistantMessage([fauxText("")], { stopReason: "aborted" }));
			if (options?.signal?.aborted) return done();
			options?.signal?.addEventListener("abort", done);
		});
	const house = makeHouse({ slow: persona("Slow.", "  timeout: 1s\n") });
	message(house, "slow", "take your time", "chief");
	for (let i = 0; i < 4; i++) writeLimit(house, { ...BASE_CARD, id: `limit_${String(i).padStart(26, "0")}`, run: `old${i}` });
	const { rt } = await openRuntime(house, [hang, hang], { watchdogMs: 50 });
	rt.start();
	await until(() => readPendingLimits(house).filter((c) => c.kind === "continue").length === 5, 10_000, "the fifth card");
	await until(() => !rt.queue.isRunning("slow"), 5000, "the slot");
	const card = readLimit(house, `limit_${recs(house.root)[0].id}`)!.card as ContinueCard;
	assert.equal(card.stopped, "timeout");
	assert.equal(recs(house.root)[0].status, "timeout");
	// A sixth stopped run finds the cap: no card, and the ordinary notice.
	message(house, "slow", "again", "chief");
	await until(() => recs(house.root).filter((r) => r.status === "timeout").length === 2, 10_000, "the second timeout");
	await until(() => !rt.queue.isRunning("slow"), 5000, "the slot");
	assert.equal(readPendingLimits(house).filter((c) => c.kind === "continue").length, 5);
	const second = recs(house.root).at(-1)!;
	assert.equal(second.limit, undefined);
	assert.match(delivered(house, "alex").find((m) => m.meta.id === `run-failed-${second.id}`)!.body, /send again or use Run now/);
	await rt.close();
});

test("a run that fails for another reason gets the ordinary notice and no card", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	message(house, "ops", "go", "chief");
	const { rt } = await openRuntime(house, [async () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "boom" })], { settings: { retry: { maxRetries: 0 } } });
	rt.start();
	await until(() => recs(house.root).some((r) => r.status === "failed"), 10_000, "the failure");
	await until(() => rt.active.size === 0, 5000, "the slot");
	await rt.close();
	const [rec] = recs(house.root);
	assert.equal(rec.outcome, "model_error");
	assert.equal(rec.limit, undefined);
	assert.equal(readPendingLimits(house).length, 0);
	assert.match(delivered(house, "alex").find((m) => m.meta.id === `run-failed-${rec.id}`)!.body, /send again or use Run now/);
});

test("a worker's run past its timeout makes no card", async () => {
	const hang: FauxResponseFactory = (_ctx, options) =>
		new Promise((resolve) => {
			const done = () => resolve(fauxAssistantMessage([fauxText("")], { stopReason: "aborted" }));
			if (options?.signal?.aborted) return done();
			options?.signal?.addEventListener("abort", done);
		});
	const house = makeHouse({ r: persona("R.", "  timeout: 1s\n  workers: {daily: 2}\n") });
	message(house, "r", "go");
	const model: FauxResponseFactory = async (ctx, options, ...rest) => {
		if (JSON.stringify(ctx.messages).includes("# bots worker ")) return hang(ctx, options, ...rest);
		if (lastRole(ctx) === "user" && JSON.stringify(ctx.messages.at(-1)).includes("go")) return fauxAssistantMessage([fauxToolCall("bots_spawn", { brief: "Do it." })], { stopReason: "toolUse" });
		return fauxAssistantMessage([fauxText("ok")]);
	};
	const { rt } = await openRuntime(house, many(model), { watchdogMs: 50 });
	rt.start();
	await until(() => recs(house.root).some((r) => r.worker && r.status === "timeout"), 10_000, "the worker's timeout");
	await until(() => rt.active.size === 0, 5000, "the slots");
	assert.equal(readPendingLimits(house).length, 0);
	await rt.close();
});

test("the stall guard on a Continue chain: the third stop with no successful tool call says stalled, and Continue still works", async () => {
	const failing: FauxResponseFactory = async () => fauxAssistantMessage([fauxToolCall("no_such_tool", {})], { stopReason: "toolUse" });
	const house = makeHouse({ ops: persona("Ops.", "  turns: 1\n") });
	message(house, "ops", "the original request", "chief");
	const { rt } = await openRuntime(house, many(failing, 20));
	rt.start();
	const cards: ContinueCard[] = [];
	for (let i = 1; i <= 3; i++) {
		await until(() => readPendingLimits(house).length === 1 && !rt.queue.isRunning("ops"), 10_000, `card ${i}`);
		const card = readPendingLimits(house)[0] as ContinueCard;
		cards.push(card);
		assert.equal(card.attempt, i);
		if (i < 3) assert.equal((await rt.answerApproval(card.id, { decision: "once" })).status, 202);
		await until(() => i === 3 || readLimit(house, card.id)?.done === true, 10_000, `card ${i} answered`);
	}
	assert.equal(cards[0].stalled, undefined, "the first run is no continuation");
	assert.equal(cards[1].stalled, undefined, "one idle continuation is not a stall");
	assert.equal(cards[1].stall?.idle, 1);
	assert.match(cards[2].stalled!, /2 rounds in a row made no successful tool call/);
	const view = ((await rt.approvals()) as { id: string; stalled?: string | null }[]).find((a) => a.id === cards[2].id)!;
	assert.equal(view.stalled, cards[2].stalled);
	// The owner can still press Continue: the guard only says so.
	assert.equal((await rt.answerApproval(cards[2].id, { decision: "once" })).status, 202);
	await until(() => readLimit(house, cards[2].id)?.done === true && !rt.queue.isRunning("ops"), 10_000, "the third continue");
	await rt.close();
});

test("a pending card that does not parse is moved aside and the owner told once, not dropped in silence", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const pending = path.join(house.runsDir(), "proposals", "limit", "pending");
	fs.mkdirSync(pending, { recursive: true });
	fs.writeFileSync(path.join(pending, "limit_r1.json"), '{"kind":"continue",');
	const { rt } = await openRuntime(house, many(answers));
	rt.start();
	await until(() => fs.readdirSync(house.inbox(house.owner.id)).some((n) => n.startsWith("corrupt-")), 5000, "the notice");
	const names = fs.readdirSync(pending);
	assert.ok(!names.includes("limit_r1.json") && names.some((n) => n.startsWith("limit_r1.json.corrupt-")), "kept beside under a new name");
	assert.deepEqual(readPendingLimits(house), []);
	const notice = fs.readdirSync(house.inbox(house.owner.id)).filter((n) => n.startsWith("corrupt-"));
	assert.equal(notice.length, 1);
	assert.match(fs.readFileSync(path.join(house.inbox(house.owner.id), notice[0]), "utf8"), /runs\/proposals\/limit\/pending\/limit_r1\.json did not parse/);
	await rt.close();
	assert.equal(readLimit(house, "missing"), undefined, "a missing card is none");
});
