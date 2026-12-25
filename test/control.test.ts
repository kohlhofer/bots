// Run control: Alex's Stop for a run going, his messages steered into it, and Retry on a persona's latest run.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { RunDoc } from "../src/docs.ts";
import { ulid } from "../src/house.ts";
import { continueCardId, readLimit } from "../src/limits.ts";
import { localDate, readDay } from "../src/records.ts";
import { writeRequest } from "../src/worker.ts";
import { delivered, makeHouse, message, openRuntime, persona, sleep, until } from "./helpers.ts";

const recs = (root: string) => readDay(path.join(root, "runs"), localDate(Date.now()));

/** A model that never answers until its request is aborted; `started` is set once it was asked. */
function hanging(): { step: FauxResponseFactory; started: () => boolean } {
	let started = false;
	return {
		started: () => started,
		step: (_ctx, options) =>
			new Promise((resolve) => {
				started = true;
				const done = () => resolve(fauxAssistantMessage([fauxText("")], { stopReason: "aborted" }));
				if (options?.signal?.aborted) return done();
				options?.signal?.addEventListener("abort", done);
			}),
	};
}

test("stop: a persona's run going ends stopped, with no card and no notice; a second stop has nothing to do", async () => {
	const house = makeHouse({ slow: persona("Slow.") });
	const id = message(house, "slow", "take your time");
	const h = hanging();
	const { rt, logs } = await openRuntime(house, [h.step], { watchdogMs: 100 });
	rt.start();
	await until(h.started, 5000, "the model to be asked");
	const run = rt.active.get("slow")!.run.runId;
	const out = await rt.stopRun(run);
	assert.equal(out.status, 202, JSON.stringify(out.body));
	await until(() => recs(house.root).some((r) => r.id === run && r.status !== "running"), 10_000, "the record");
	await until(() => rt.active.size === 0, 5000, "the slot");
	await rt.close();
	const [rec] = recs(house.root);
	assert.equal(rec.status, "stopped", JSON.stringify(rec));
	assert.equal(rec.error, "stopped by Alex");
	assert.equal(readLimit(house, continueCardId(run)), undefined, "no continue card");
	assert.deepEqual(delivered(house, "alex").filter((m) => m.meta.from === "bots"), [], "no failure notice");
	assert.equal(house.scan("slow").messages.length, 0, "its message is done");
	assert.ok(delivered(house, "slow").some((m) => m.meta.id === id));
	assert.ok(logs.some((l) => l.includes(`EVENT stop ${run}`)));
	assert.equal((await rt.stopRun(run)).status, 409, "stopped already");
	assert.equal((rt as unknown as { life: { aborted: Set<string> } }).life.aborted.size, 0, "the abort is forgotten once the run is over");
});

test("stop: a worker can be stopped; its report says so and alex gets no notice", async () => {
	const house = makeHouse({ boss: persona("Boss.", "  workers: {daily: 2}\n") });
	const id = ulid();
	writeRequest(house, { id, from: "boss", run: "R", session: "", brief: "Do it.", hop: 0, created: new Date().toISOString() });
	const h = hanging();
	const { rt } = await openRuntime(house, [h.step], { watchdogMs: 100 });
	rt.start();
	await until(h.started, 5000, "the model to be asked");
	assert.equal((await rt.stopRun(id)).status, 202);
	await until(() => rt.active.size === 0, 10_000, "the slot");
	await rt.close();
	const rec = recs(house.root).find((r) => r.id === id)!;
	assert.equal(rec.status, "stopped");
	const report = delivered(house, "boss").find((m) => m.meta.id === `worker-${id}`);
	assert.match(report?.body ?? "", /was stopped after/);
	assert.ok(!delivered(house, "alex").some((m) => m.meta.id === `run-failed-${id}`), "no failure notice");
});

test("stop: 409 for a run that is not going, and a settled run being finalized is not aborted", async () => {
	const house = makeHouse({ a: persona("A.") });
	message(house, "a", "hello");
	let cut = false;
	const { rt, logs } = await openRuntime(house, [async () => fauxAssistantMessage([fauxText("done")])], {
		watchdogMs: 100,
		finalizeBackoffMs: 200,
		faults: {
			finalize: () => {
				if (cut) return;
				cut = true;
				throw new Error("held open");
			},
		},
	});
	rt.start();
	assert.equal((await rt.stopRun("01NOTGOING00000000000000000")).status, 409, "no such run");
	await until(() => rt.active.get("a")?.settled === true, 5000, "the settled run");
	const a = rt.active.get("a")!;
	assert.equal((await rt.stopRun(a.run.runId)).status, 409, "settled: nothing to stop");
	assert.ok(!logs.some((l) => l.includes("EVENT stop")), "nothing was aborted");
	await until(() => rt.active.size === 0, 5000, "the finalizer to go on");
	await rt.close();
	assert.equal(recs(house.root)[0].status, "succeeded");
	assert.equal((await rt.harness.snapshot(RunDoc, a.conv.id, context).catch(() => undefined))?.current?.stopped, undefined);
});

type Ctx = Parameters<FauxResponseFactory>[0];
const said = (ctx: Ctx) => JSON.stringify(ctx.messages);
const msg = (house: ReturnType<typeof makeHouse>, who: string, id: string) => house.scan(who).messages.find((m) => m.meta.id === id)!;
/** A model step that waits for `gate`, then answers with `reply`. */
const held = (gate: Promise<unknown>, reply: () => ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory => async () => {
	await gate;
	return reply();
};
const answer = (text: string): ReturnType<typeof fauxAssistantMessage> => fauxAssistantMessage([fauxText(text)]);
const deferred = () => {
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	return { gate, release };
};

test("steer: the run's senders gain the house owner's id, owner in a new house and alex in a legacy one", async () => {
	for (const legacy of [false, true]) {
		const house = makeHouse({ s: persona("S.") }, "", { legacy });
		message(house, "s", "start the job", "chief");
		const d = deferred();
		const { rt } = await openRuntime(house, [held(d.gate, () => fauxAssistantMessage([fauxToolCall("recall", { query: "x" })], { stopReason: "toolUse" })), async () => answer("did both")]);
		rt.start();
		await until(() => rt.active.has("s"), 5000, "the run");
		const a = rt.active.get("s")!;
		const id = message(house, "s", "and also this please");
		assert.equal(await rt.steer(msg(house, "s", id)), true);
		d.release();
		await until(() => rt.active.size === 0, 10_000, "the run to end");
		const doc = await rt.harness.snapshot(RunDoc, a.conv.id, context);
		assert.deepEqual(doc?.current?.senders, ["chief", house.owner.id]);
		await rt.close();
	}
});

test("steer: placed at the tool boundary, it joins the run; recorded with it, done, nothing queued, trust unchanged", async () => {
	const house = makeHouse({ s: persona("S.") });
	const first = message(house, "s", "start the job", "chief");
	const d = deferred();
	const seen: string[] = [];
	const { rt, logs } = await openRuntime(house, [
		held(d.gate, () => fauxAssistantMessage([fauxToolCall("recall", { query: "x" })], { stopReason: "toolUse" })),
		async (ctx) => {
			seen.push(said(ctx));
			return answer("did both");
		},
	]);
	rt.start();
	await until(() => rt.active.has("s"), 5000, "the run");
	const a = rt.active.get("s")!;
	assert.equal(a.run.trusted, false, "a chief run is untrusted");
	const id = message(house, "s", "and also this please");
	assert.equal(await rt.steer(msg(house, "s", id)), true);
	assert.ok(logs.some((l) => l.includes(`EVENT steered ${id}`)));
	assert.equal(rt.queue.isPending("s"), false, "nothing queued");
	d.release();
	await until(() => rt.active.size === 0, 10_000, "the run to end");
	await rt.close();
	assert.equal(seen.length, 1, "one request after the tools");
	assert.ok(seen[0].includes("and also this please"), "the model saw the steer");
	assert.equal(seen[0].match(/and also this please/g)?.length, 1, "exactly once");
	const [rec] = recs(house.root);
	assert.equal(rec.status, "succeeded", JSON.stringify(rec));
	assert.deepEqual(rec.consumed, [first, id], "recorded with the run");
	assert.equal(house.scan("s").messages.length, 0, "both done");
	const doc = await rt.harness.snapshot(RunDoc, a.conv.id, context).catch(() => undefined);
	void doc;
	assert.equal(recs(house.root).length, 1, "no second run");
});

test("steer: queued at the final answer it starts a harness run behind the first; the record covers both and Stop still reaches it", async () => {
	const house = makeHouse({ s: persona("S.") });
	const first = message(house, "s", "first");
	const d = deferred();
	const seen: string[] = [];
	const { rt } = await openRuntime(house, [
		held(d.gate, () => answer("first answer")),
		async (ctx) => {
			seen.push(said(ctx));
			return answer("steer answered");
		},
	]);
	rt.start();
	await until(() => rt.active.has("s"), 5000, "the run");
	const id = message(house, "s", "one more thing");
	assert.equal(await rt.steer(msg(house, "s", id)), true);
	d.release();
	await until(() => rt.active.size === 0, 10_000, "the chain to end");
	await rt.close();
	assert.ok(seen[0]?.includes("one more thing"), "the steer got its own generation");
	const [rec, other] = recs(house.root);
	assert.equal(other, undefined, "one record");
	assert.equal(rec.status, "succeeded");
	assert.deepEqual(rec.consumed, [first, id]);
	assert.equal(rec.summary, "steer answered", "the record ends with the steer's answer");
	assert.equal(house.scan("s").messages.length, 0);
});

test("steer: Stop withdraws a steer still queued; its message goes to the next batch, once", async () => {
	const house = makeHouse({ s: persona("S.") });
	const first = message(house, "s", "first");
	const h = hanging();
	const seen: string[] = [];
	const { rt } = await openRuntime(house, [
		h.step,
		async (ctx) => {
			seen.push(said(ctx));
			return answer("got it");
		},
	]);
	rt.start();
	await until(h.started, 5000, "the model");
	const id = message(house, "s", "wait, also this");
	assert.equal(await rt.steer(msg(house, "s", id)), true);
	assert.equal((await rt.stopRun(rt.active.get("s")!.run.runId)).status, 202);
	await until(() => recs(house.root).filter((r) => r.status !== "running").length === 2, 10_000, "the stopped run and the next");
	await until(() => rt.active.size === 0, 5000, "the slot");
	await rt.close();
	const all = recs(house.root);
	assert.equal(all[0].status, "stopped");
	assert.deepEqual(all[0].consumed, [first], "the withdrawn steer is not with the stopped run");
	assert.deepEqual(all[1].consumed, [id], "it runs in the next batch");
	assert.equal(seen.filter((c) => c.includes("wait, also this")).length, 1, "the model saw it once");
	assert.ok(seen[0].includes("Alex stopped your last run"), "told he stopped it");
	assert.ok(!seen[0].includes("still undone"), "not invited to resume it");
	assert.equal(house.scan("s").messages.length, 0);
});

test("steer: a run that fails leaves the steer queued in the harness; it is taken back and comes through once", async () => {
	const house = makeHouse({ s: persona("S.") });
	message(house, "s", "first");
	const d = deferred();
	const seen: string[] = [];
	const { rt } = await openRuntime(
		house,
		[
			held(d.gate, () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "boom" })),
			async (ctx) => {
				seen.push(said(ctx));
				return answer("ok");
			},
		],
		{ settings: { retry: { maxRetries: 0 } } as never },
	);
	rt.start();
	await until(() => rt.active.has("s"), 5000, "the run");
	const id = message(house, "s", "also please");
	assert.equal(await rt.steer(msg(house, "s", id)), true);
	d.release();
	await until(() => recs(house.root).filter((r) => r.status !== "running").length === 2, 10_000, "the failed run and the next");
	await until(() => rt.active.size === 0, 5000, "the slot");
	await rt.close();
	const all = recs(house.root);
	assert.equal(all[0].status, "failed");
	assert.ok(!all[0].consumed.includes(id), "not recorded with the failed run");
	assert.deepEqual(all[1].consumed, [id], "the next batch has it");
	assert.equal(seen.filter((c) => c.includes("also please")).length, 1, "the model saw it once");
});

test("steer: refused when the run just ended (ConversationIdle); it falls through to the queue and comes through once", async () => {
	const house = makeHouse({ s: persona("S.") });
	message(house, "s", "first");
	let cut = false;
	const seen: string[] = [];
	const { rt } = await openRuntime(
		house,
		[
			async () => answer("first done"),
			async (ctx) => {
				seen.push(said(ctx));
				return answer("second");
			},
		],
		{ finalizeBackoffMs: 300, faults: { finalize: () => { if (cut) return; cut = true; throw new Error("held open"); } } },
	);
	rt.start();
	await until(() => rt.active.get("s")?.settled === true, 5000, "the settled run");
	const a = rt.active.get("s")!;
	// Past settled, the conversation is idle: the harness refuses, not the shortcut in steer().
	a.settled = false;
	const id = message(house, "s", "too late");
	assert.equal(await rt.steer(msg(house, "s", id)), false);
	a.settled = true;
	await until(() => recs(house.root).filter((r) => r.status !== "running").length === 2, 10_000, "the next run");
	await until(() => rt.active.size === 0, 5000, "the slot");
	await rt.close();
	const all = recs(house.root);
	assert.deepEqual(all[0].consumed.includes(id), false);
	assert.deepEqual(all[1].consumed, [id]);
	assert.equal(seen.filter((c) => c.includes("too late")).length, 1);
});

test("steer: not into an upkeep; the message waits for the run after it", async () => {
	const house = makeHouse({ c: persona("C.") });
	const d = deferred();
	const seen: string[] = [];
	const { rt } = await openRuntime(house, [
		held(d.gate, () => answer("saved")),
		async (ctx) => {
			seen.push(said(ctx));
			return answer("hello");
		},
	]);
	rt.start();
	await rt.requestUpkeep("c", { action: "new", why: "alex", save: true });
	await until(() => rt.active.get("c")?.run.triggers.includes("upkeep") === true, 5000, "the upkeep");
	const id = message(house, "c", "are you there");
	assert.equal(await rt.steer(msg(house, "c", id)), false);
	d.release();
	await until(() => recs(house.root).some((r) => r.consumed.includes(id) && r.status === "succeeded"), 10_000, "the message's run");
	await until(() => rt.active.size === 0, 5000, "the slot");
	await rt.close();
	assert.equal(seen.filter((c) => c.includes("are you there")).length, 1);
	assert.equal(house.scan("c").messages.length, 0);
});

test("steer: across a restart the ledger still decides; the message runs once and lands with the run", async () => {
	const house = makeHouse({ s: persona("S.") });
	const first = message(house, "s", "first");
	const h = hanging();
	const { rt } = await openRuntime(house, [h.step], { watchdogMs: 60_000 });
	rt.start();
	await until(h.started, 5000, "the model");
	const id = message(house, "s", "keep going");
	assert.equal(await rt.steer(msg(house, "s", id)), true);
	await rt.close();
	// The file is still in the inbox and the RunDoc holds the steer: the restart must not batch it.
	assert.ok(house.scan("s").messages.some((m) => m.meta.id === id));
	const seen: string[] = [];
	// Its generation resumes, answers, and the steer's own run follows it at the final boundary.
	const step: FauxResponseFactory = async (ctx) => {
		seen.push(said(ctx));
		return answer("carried on");
	};
	const { rt: again } = await openRuntime(house, [step, step]);
	again.start();
	await until(() => recs(house.root).some((r) => r.status !== "running"), 10_000, "the run to end");
	await until(() => again.active.size === 0, 5000, "the slot");
	await sleep(200);
	await again.close();
	const [rec, other] = recs(house.root);
	assert.equal(other, undefined, "no second run for it");
	assert.deepEqual(rec.consumed, [first, id]);
	assert.equal(seen.filter((c) => c.includes("keep going")).length, 1, "the model saw it once");
	assert.equal(house.scan("s").messages.length, 0);
});

test("steer: two before one boundary both land, in order, in the one run", async () => {
	const house = makeHouse({ s: persona("S.") });
	const first = message(house, "s", "first");
	const d = deferred();
	const seen: string[] = [];
	const step: FauxResponseFactory = async (ctx) => {
		seen.push(said(ctx));
		return answer("ok");
	};
	const { rt } = await openRuntime(house, [held(d.gate, () => answer("first answer")), step, step]);
	rt.start();
	await until(() => rt.active.has("s"), 5000, "the run");
	const one = message(house, "s", "steer one");
	const two = message(house, "s", "steer two");
	assert.equal(await rt.steer(msg(house, "s", one)), true);
	assert.equal(await rt.steer(msg(house, "s", two)), true);
	d.release();
	await until(() => rt.active.size === 0, 10_000, "the run to end");
	await rt.close();
	const [rec, other] = recs(house.root);
	assert.equal(other, undefined, "one record");
	assert.deepEqual(rec.consumed, [first, one, two]);
	assert.equal(seen.at(-1)!.match(/steer one/g)?.length, 1);
	assert.equal(seen.at(-1)!.match(/steer two/g)?.length, 1);
	assert.equal(house.scan("s").messages.length, 0);
});

test("steer: a finalizer that fails after the fold still records how the steer's run ended", async () => {
	const house = makeHouse({ s: persona("S.") });
	const first = message(house, "s", "first");
	const d = deferred();
	let cuts = 0;
	const { rt } = await openRuntime(
		house,
		[held(d.gate, () => answer("first answer")), async () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "boom" })],
		{ settings: { retry: { maxRetries: 0 } } as never, finalizeBackoffMs: 50 },
	);
	// Fails once just after foldSteers, at finalize's move to done/.
	const original = rt.house.moveToDone.bind(rt.house);
	let armed = false;
	rt.house.moveToDone = (m) => {
		if (armed && !cuts++) throw new Error("disk hiccup");
		original(m);
	};
	rt.start();
	await until(() => rt.active.has("s"), 5000, "the run");
	const id = message(house, "s", "and this");
	assert.equal(await rt.steer(msg(house, "s", id)), true);
	// From here the only move left is finalize's, which comes after the fold.
	armed = true;
	d.release();
	await until(() => rt.active.size === 0, 10_000, "the run to end");
	await rt.close();
	assert.ok(cuts >= 1, "the fault fired");
	const [rec] = recs(house.root);
	assert.equal(rec.status, "failed", JSON.stringify(rec));
	assert.deepEqual(rec.consumed, [first, id]);
	assert.equal(house.scan("s").messages.length, 0);
});

test("steer: a run given up on decides its steers; a seen one is not batched again", async () => {
	const house = makeHouse({ s: persona("S.") });
	const first = message(house, "s", "first");
	const d = deferred();
	const seen: string[] = [];
	const step: FauxResponseFactory = async (ctx) => {
		seen.push(said(ctx));
		return answer("ok");
	};
	const { rt } = await openRuntime(house, [held(d.gate, () => answer("first answer")), step, step], {
		finalizeTries: 1,
		finalizeBackoffMs: 50,
		faults: { finalize: () => { throw new Error("always"); } },
	});
	rt.start();
	await until(() => rt.active.has("s"), 5000, "the run");
	const id = message(house, "s", "seen once");
	assert.equal(await rt.steer(msg(house, "s", id)), true);
	d.release();
	await until(() => rt.active.size === 0, 10_000, "the give-up");
	await sleep(400);
	await rt.close();
	const [rec, other] = recs(house.root);
	assert.equal(other, undefined, "no run for it again");
	assert.equal(rec.status, "failed");
	assert.deepEqual(rec.consumed, [first, id]);
	assert.equal(seen.filter((c) => c.includes("seen once")).length, 1);
	assert.equal(house.scan("s").messages.length, 0);
});

test("retry: a stopped run quotes its messages again, carries the trust Continue would, and the card leaves no trace on Approvals", async () => {
	const house = makeHouse({ s: persona("S.") });
	const id = message(house, "s", "the original ask");
	const h = hanging();
	const seen: string[] = [];
	const { rt } = await openRuntime(house, [
		h.step,
		async (ctx) => {
			seen.push(said(ctx));
			return answer("retried");
		},
	]);
	rt.start();
	await until(h.started, 5000, "the model");
	const run = rt.active.get("s")!.run.runId;
	assert.equal((await rt.stopRun(run)).status, 202);
	await until(() => recs(house.root).some((r) => r.id === run && r.status === "stopped") && rt.active.size === 0, 10_000, "the stop");
	assert.equal((await rt.retryRun(run)).status, 202);
	await until(() => recs(house.root).some((r) => r.continued_from === run && r.status === "succeeded"), 10_000, "the retried run");
	await until(() => rt.active.size === 0, 5000, "the slot");
	assert.equal((await rt.retryRun(run)).status, 409, "its card is finished");
	await rt.close();
	assert.equal(seen.length, 1);
	assert.ok(seen[0].includes("the original ask"), "the original message is quoted again");
	assert.ok(seen[0].includes("Alex stopped it"), "and it says why");
	const retried = recs(house.root).find((r) => r.continued_from === run)!;
	assert.equal(retried.status, "succeeded");
	assert.deepEqual(retried.consumed, []);
	assert.equal(recs(house.root).find((r) => r.id === run)?.limit?.decision, "continued");
	assert.deepEqual(readLimit(house, continueCardId(run))?.card.kind, "continue");
	assert.equal(rt.approvalCount(), 0);
});

test("retry: 409 for a succeeded run, a run that is not the latest, or an unknown one 404", async () => {
	const house = makeHouse({ s: persona("S.") });
	message(house, "s", "first");
	const { rt } = await openRuntime(house, [async () => answer("ok"), async () => answer("ok")]);
	rt.start();
	await until(() => recs(house.root).some((r) => r.status === "succeeded") && rt.active.size === 0, 5000, "the run");
	const ok = recs(house.root)[0];
	assert.equal((await rt.retryRun(ok.id)).status, 409);
	assert.equal((await rt.retryRun("01NOSUCHRUN0000000000000000")).status, 404);
	await rt.close();
});

/** Stops an Alex-started run of `id`, then retries it; returns the retried run's state on the RunDoc. */
async function stopThenRetry(session: string, change?: (house: ReturnType<typeof makeHouse>) => void) {
	const house = makeHouse({ p: persona("P.", `  session: ${session}\n`) });
	message(house, "p", "the ask");
	const h = hanging();
	const { rt } = await openRuntime(house, [h.step, async () => answer("again")]);
	rt.start();
	await until(h.started, 5000, "the model");
	const run = rt.active.get("p")!.run.runId;
	assert.equal(rt.active.get("p")!.run.trusted, true, "Alex alone started it");
	assert.equal((await rt.stopRun(run)).status, 202);
	await until(() => rt.active.size === 0, 10_000, "the stop");
	if (change) {
		change(house);
		await until(() => rt.personas.personas.get("p")?.session === "continuous", 5000, "the reload");
	}
	assert.equal((await rt.retryRun(run)).status, 202);
	await until(() => recs(house.root).some((r) => r.continued_from === run && r.status === "succeeded") && rt.active.size === 0, 10_000, "the retry");
	const current = (await rt.harness.snapshot(RunDoc, (await rt.personaConversation("p")).id, context))?.current;
	await rt.close();
	return current;
}

test("retry: trust is Continue's: a continuous run keeps it, a fresh restart loses it, and so does a persona that changed session since", async () => {
	assert.equal((await stopThenRetry("continuous"))?.trusted, true, "continuous keeps the run's trust");
	assert.equal((await stopThenRetry("fresh"))?.trusted, false, "a fresh restart is untrusted");
	const changed = await stopThenRetry("fresh", (house) => fs.writeFileSync(path.join(house.personaDir("p"), "persona.md"), persona("P.", "  session: continuous\n")));
	assert.equal(changed?.trusted, false, "changed since the run: as Continue's guard says");
});

test("retry: a run that was itself a retry quotes the original ask and what was steered into it", async () => {
	// Fresh: the restart resets the context, so what the model sees is only what the card quotes.
	const house = makeHouse({ s: persona("S.", "  session: fresh\n") });
	message(house, "s", "the first ask");
	const one = hanging();
	const d = deferred();
	const two = hanging();
	const seen: string[] = [];
	const { rt } = await openRuntime(house, [
		one.step,
		held(d.gate, () => fauxAssistantMessage([fauxToolCall("recall", { query: "x" })], { stopReason: "toolUse" })),
		two.step,
		async (ctx) => {
			seen.push(said(ctx));
			return answer("done");
		},
	]);
	rt.start();
	await until(one.started, 5000, "the first run");
	const run1 = rt.active.get("s")!.run.runId;
	assert.equal((await rt.stopRun(run1)).status, 202);
	await until(() => rt.active.size === 0, 10_000, "the stop");
	assert.equal((await rt.retryRun(run1)).status, 202);
	await until(() => rt.active.get("s")?.run.continues !== undefined, 5000, "the retried run");
	const run2 = rt.active.get("s")!.run.runId;
	const id = message(house, "s", "steered into the retry");
	assert.equal(await rt.steer(msg(house, "s", id)), true);
	d.release();
	await until(two.started, 5000, "the steer placed");
	assert.equal((await rt.stopRun(run2)).status, 202);
	await until(() => rt.active.size === 0, 10_000, "the second stop");
	assert.equal((await rt.retryRun(run2)).status, 202);
	await until(() => seen.length === 1 && rt.active.size === 0, 10_000, "the last run");
	await rt.close();
	assert.ok(seen[0].includes("the first ask"));
	assert.ok(seen[0].includes("steered into the retry"));
});

test("steer: a chained run's transcript goes on past the first answer and shows the steer", async () => {
	const house = makeHouse({ s: persona("S.") });
	message(house, "s", "first");
	const d = deferred();
	const { rt } = await openRuntime(house, [held(d.gate, () => answer("first answer")), async () => answer("steer answered")]);
	rt.start();
	await until(() => rt.active.has("s"), 5000, "the run");
	const id = message(house, "s", "one more thing");
	assert.equal(await rt.steer(msg(house, "s", id)), true);
	d.release();
	await until(() => rt.active.size === 0, 10_000, "the chain");
	const tx = JSON.stringify(await rt.transcript(recs(house.root)[0]));
	await rt.close();
	assert.ok(tx.includes("one more thing"), "the steer is there");
	assert.ok(tx.includes("steer answered"), "and its answer");
});

test("stop: a run that ignores its abort says it is being stopped, and a second Stop later gives up on it and frees the slot", async () => {
	const house = makeHouse({ slow: persona("Slow.") });
	message(house, "slow", "take your time");
	let started = false;
	let release = () => {};
	const deaf: FauxResponseFactory = () =>
		new Promise((resolve) => {
			started = true;
			release = () => resolve(fauxAssistantMessage([fauxText("late")]));
		});
	let skew = 0;
	const { rt } = await openRuntime(house, [deaf], { watchdogMs: 50, stopWaitMs: 50, now: () => Date.now() + skew });
	rt.start();
	await until(() => started, 5000, "the model to be asked");
	const run = rt.active.get("slow")!.run.runId;
	assert.equal((await rt.stopRun(run)).status, 202);
	const again = await rt.stopRun(run);
	assert.equal(again.status, 409);
	assert.deepEqual(again.body, { error: "this run is already being stopped" });
	skew = 11_000;
	const out = await rt.stopRun(run);
	assert.equal(out.status, 202, JSON.stringify(out.body));
	assert.deepEqual(out.body, { ok: true, stopping: false, abandoned: true });
	assert.equal(rt.active.size, 0);
	assert.equal(rt.queue.running.size, 0, "the slot is free");
	// The harness waits for the deaf call to close; a restart is what ends it in production.
	release();
	await rt.close();
	const rec = recs(house.root).find((r) => r.id === run)!;
	assert.equal(rec.status, "failed");
	assert.match(rec.error ?? "", /^it was stopped and did not end/);
	assert.equal(rec.given_up, true, "marked, so recovery does not adopt it");
	assert.equal(delivered(house, "alex").filter((m) => m.meta.id === `run-failed-${run}`).length, 1);
});

test("stop: an abort that throws leaves the run to a second Stop, which aborts it, and the watchdog does not give up on it", async () => {
	const house = makeHouse({ slow: persona("Slow.") });
	message(house, "slow", "take your time");
	const h = hanging();
	let skew = 0;
	const { rt } = await openRuntime(house, [h.step], { watchdogMs: 50, stopWaitMs: 50, abortGraceMs: 1000, now: () => Date.now() + skew });
	rt.start();
	await until(h.started, 5000, "the model to be asked");
	const a = rt.active.get("slow")!;
	const run = a.run.runId;
	const abort = a.conv.abort.bind(a.conv);
	a.conv.abort = async () => {
		throw new Error("abort failed");
	};
	const out = await rt.stopRun(run);
	assert.equal(out.status, 500, JSON.stringify(out.body));
	assert.equal(a.abortedAt, undefined, "a thrown abort takes its mark back");
	// Past the second Stop's wait and the watchdog's grace: neither gives up on a run that was never aborted.
	skew = 11_000;
	await sleep(200);
	assert.equal(rt.active.get("slow"), a, "not abandoned by the watchdog");
	a.conv.abort = abort;
	const again = await rt.stopRun(run);
	assert.equal(again.status, 202, JSON.stringify(again.body));
	assert.deepEqual(again.body, { ok: true, stopping: true }, "aborted, not abandoned");
	await until(() => rt.active.size === 0, 10_000, "the stop");
	await rt.close();
	const rec = recs(house.root).find((r) => r.id === run)!;
	assert.equal(rec.status, "stopped");
});
