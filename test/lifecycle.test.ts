// Timeouts, the model probe gate and transcripts, on the faux provider.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { localDate, readDay } from "../src/records.ts";
import { toTranscript } from "../src/transcript.ts";
import { delivered, makeHouse, message, openRuntime, persona, personaOfRequest, replier, sleep, until } from "./helpers.ts";

const recs = (root: string) => readDay(path.join(root, "runs"), localDate(Date.now()));
/** A model that never answers until its request is aborted. */
const hang: FauxResponseFactory = (_ctx, options) =>
	new Promise((resolve) => {
		const done = () => resolve(fauxAssistantMessage([fauxText("")], { stopReason: "aborted" }));
		if (options?.signal?.aborted) return done();
		options?.signal?.addEventListener("abort", done);
	});

test("a run past its deadline is aborted: status timeout and one notice", async () => {
	const house = makeHouse({ slow: `---\ndescription: Slow.\nbots:\n  timeout: 2s\n---\nBody.\n` });
	const id = message(house, "slow", "take your time");
	const { rt, logs } = await openRuntime(house, [hang], { watchdogMs: 100 });
	rt.start();
	await until(() => recs(house.root).some((r) => r.status !== "running"), 15_000, "the timeout");
	await sleep(300);
	await rt.close();
	const [rec] = recs(house.root);
	assert.equal(rec.status, "timeout", JSON.stringify(rec));
	assert.equal(rec.error, "timed out after 2s; aborted the run");
	assert.ok(logs.some((l) => l.includes(`EVENT timeout ${rec.id}`)));
	const notices = delivered(house, "alex").filter((m) => m.meta.from === "bots");
	assert.equal(notices.length, 1);
	assert.equal(notices[0].meta.id, `run-failed-${rec.id}`);
	assert.equal(notices[0].body, `slow timed out after 2 s. Continue or dismiss it on the Approvals page. For your message: take your time (run ${rec.id})\n`);
	void id;
	assert.equal(rt.active.size, 0);
});

test("a deadline that passed while the runtime was down is aborted at startup", async () => {
	const house = makeHouse({ slow: `---\ndescription: Slow.\nbots:\n  timeout: 2s\n---\nBody.\n` });
	message(house, "slow", "x");
	const { rt } = await openRuntime(house, [hang], { watchdogMs: 60_000 });
	rt.start();
	await until(() => rt.active.size === 1, 5000, "the run");
	await rt.close();
	await sleep(2100);
	const { rt: again } = await openRuntime(house, [], { watchdogMs: 100 });
	again.start();
	await until(() => recs(house.root)[0].status !== "running", 10_000, "the abort");
	await again.close();
	assert.equal(recs(house.root)[0].status, "timeout");
});

test("runs wait while the model probe fails and start when it answers", async () => {
	const house = makeHouse({ example: persona("Example.") });
	message(house, "example", "hi");
	let up: string | undefined = "connection refused";
	const { rt, logs } = await openRuntime(house, [replier(), replier()], { probe: async () => up });
	rt.start();
	await sleep(400);
	assert.equal(recs(house.root).length, 0, "no run while the model is down");
	assert.equal(rt.model, "connection refused");
	assert.equal(rt.queue.isPending("example"), true);
	up = undefined;
	await rt.probeNow();
	await until(() => recs(house.root).some((r) => r.status === "succeeded"), 10_000, "the run");
	await rt.close();
	assert.ok(logs.some((l) => l.includes("WARN model unreachable: connection refused; runs wait")));
	assert.ok(logs.some((l) => l.includes("EVENT model ok")));
});

test("a run's transcript: the prompt, the tool call with its result, the answer, the end", async () => {
	const house = makeHouse({ example: persona("Example.") });
	message(house, "example", "hi");
	const { rt } = await openRuntime(house, [
		async () => fauxAssistantMessage([fauxText("Let me answer."), fauxToolCall("bots_send", { to: "alex", text: "hello" }, { id: "c1" })], { stopReason: "toolUse" }),
		async () => fauxAssistantMessage([fauxText("Answered alex.")]),
	]);
	rt.start();
	await until(() => recs(house.root).some((r) => r.status === "succeeded"), 10_000, "the run");
	const tx = (await rt.transcript(recs(house.root)[0]))!;
	await rt.close();
	assert.equal(tx[0].type, "user");
	assert.match((tx[0] as { text: string }).text, /^# bots run /);
	assert.deepEqual(tx[1], {
		type: "assistant",
		content: [
			{ type: "text", text: "Let me answer." },
			{ type: "tool", id: "c1", name: "bots_send", state: { status: "completed", input: { to: "alex", text: "hello" }, output: (tx[1] as never as { content: { state: { output: string } }[] }).content[1].state.output } },
		],
	});
	assert.match((tx[1] as never as { content: { state: { output: string } }[] }).content[1].state.output, /^Sent \S+ to alex/);
	assert.deepEqual(tx[2], { type: "assistant", content: [{ type: "text", text: "Answered alex." }] });
	assert.deepEqual(tx.at(-1), { type: "idle", outcome: "succeeded" });
	assert.equal(await rt.transcript({ ...recs(house.root)[0], conversation_id: undefined }), undefined, "an opencode-era record has none");
});

test("toTranscript marks a failed tool call", () => {
	const tx = toTranscript([
		{ id: 1, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "toolCall", id: "x", name: "read_file", arguments: { path: "a" } }], stopReason: "toolUse" }] },
		{ id: 2, conversationId: 1, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "x", toolName: "read_file", isError: true, content: [{ type: "text", text: "no such file" }] }] },
	] as never);
	assert.deepEqual(tx, [{ type: "assistant", content: [{ type: "tool", id: "x", name: "read_file", state: { status: "error", input: { path: "a" }, error: "no such file" } }] }]);
});

test("each model outage tells alex once, with why; before the first probe the status says checking", async () => {
	const house = makeHouse({ example: persona("Example.") });
	let up: string | undefined = "connection refused";
	let release!: () => void;
	const first = new Promise<void>((r) => (release = r));
	let calls = 0;
	const { rt } = await openRuntime(house, [], {
		probe: async () => {
			if (calls++ === 0) await first;
			return up;
		},
	});
	const { status } = await import("../src/web.ts");
	rt.start();
	assert.equal(status(rt).model, "checking");
	release();
	await until(() => rt.model === "connection refused", 2000, "the first probe");
	await rt.probeNow();
	const down = () => delivered(house, "alex").filter((m) => /^The model is unreachable/.test(m.body));
	assert.equal(down().length, 1, "one notice per outage, not per probe");
	assert.equal(down()[0].body, "The model is unreachable: connection refused. Runs wait until it answers again.\n");
	up = undefined;
	await rt.probeNow();
	assert.equal(delivered(house, "alex").filter((m) => m.body === "The model answers again; runs start again.\n").length, 1);
	up = "502";
	await rt.probeNow();
	await rt.close();
	assert.equal(down().length, 2, "a second outage, a second notice");
	assert.equal(status(rt).model_error, "502");
});

test("the no-model notice stays single across a restart, and adding a block then settles it, with no word of a model that answers again", async () => {
	const house = makeHouse({ example: persona("Example.") });
	const { NO_MODEL } = await import("../src/model.ts");
	const none = () => delivered(house, "alex").filter((m) => /^No model is configured/.test(m.body));
	const upNotices = () => delivered(house, "alex").filter((m) => m.body === "The model answers again; runs start again.\n");
	for (let start = 0; start < 3; start++) {
		const { rt } = await openRuntime(house, [], { modelChoice: { why: NO_MODEL }, probe: async () => NO_MODEL });
		rt.start();
		await until(() => rt.model === NO_MODEL, 5000, "the first probe");
		await rt.close();
		assert.equal(none().length, 1, `still one notice after start ${start + 1}`);
	}
	assert.equal(upNotices().length, 0);
	// The block is added and bots restarts: the model answers, and the notice that asked for one leaves the inbox.
	const { rt } = await openRuntime(house, [], { probe: async () => undefined });
	rt.start();
	await until(() => rt.model === true, 5000, "the probe");
	await rt.probeNow();
	await rt.close();
	assert.equal(upNotices().length, 0);
	assert.deepEqual(fs.readdirSync(house.inbox("alex")).filter((f) => f.startsWith("model-")), []);
	assert.equal(none().length, 1, "kept in done/");
});

test("with no model configured the house starts and runs wait, with one notice of its own", async () => {
	const house = makeHouse({ example: persona("Example.") });
	message(house, "example", "hi");
	const { NO_MODEL } = await import("../src/model.ts");
	const { status } = await import("../src/web.ts");
	const { rt, logs } = await openRuntime(house, [replier()], { modelChoice: { why: NO_MODEL }, probe: async () => NO_MODEL });
	rt.start();
	await until(() => rt.model === NO_MODEL, 5000, "the first probe");
	await sleep(300);
	assert.equal(recs(house.root).length, 0, "no run");
	assert.equal(rt.queue.isPending("example"), true, "the message waits");
	const st = status(rt);
	assert.equal(st.model, "unreachable");
	assert.equal(st.model_configured, false);
	assert.equal(st.model_error, NO_MODEL);
	assert.equal(rt.modelView, null);
	const none = () => delivered(house, "alex").filter((m) => /^No model is configured/.test(m.body));
	assert.equal(none().length, 1);
	assert.equal(none()[0].body, "No model is configured yet, so runs wait and nothing is lost. Choose one in Settings, Model, then Apply and restart.\n");
	assert.equal(delivered(house, "alex").filter((m) => /^The model is unreachable/.test(m.body)).length, 0, "not the outage notice");
	await rt.probeNow();
	assert.equal(none().length, 1, "still one after another probe");
	assert.ok(logs.some((l) => l.includes(`WARN ${NO_MODEL}; runs wait`)));
	await rt.close();
});

test("probeNow never runs two probes at once: calls while one is in flight share one more after it", async () => {
	const house = makeHouse({ example: persona("Example.") });
	let inFlight = 0;
	let most = 0;
	let calls = 0;
	let gate: (() => void) | undefined;
	let up: string | undefined = "connection refused";
	const { rt } = await openRuntime(house, [], {
		probe: async () => {
			calls++;
			inFlight++;
			most = Math.max(most, inFlight);
			await new Promise<void>((r) => (gate = r));
			inFlight--;
			return up;
		},
	});
	const first = rt.probeNow();
	await until(() => gate !== undefined, 2000, "the first probe");
	const more = [rt.probeNow(), rt.probeNow(), rt.probeNow()];
	assert.equal(more[0], more[1], "one follow-up, shared");
	up = undefined;
	const open = gate!;
	gate = undefined;
	open();
	await first;
	await until(() => gate !== undefined, 2000, "the follow-up probe");
	gate!();
	await Promise.all(more);
	assert.equal(calls, 2);
	assert.equal(most, 1);
	assert.equal(rt.model, true, "the follow-up saw what changed meanwhile");
	await rt.close();
});

/** A model that ignores its AbortSignal, as a tool that does not answer an abort: it answers only when released. */
function deaf(): { step: FauxResponseFactory; started: () => boolean; release: () => void } {
	let started = false;
	let release = () => {};
	return {
		started: () => started,
		release: () => release(),
		step: () =>
			new Promise((resolve) => {
				started = true;
				release = () => resolve(fauxAssistantMessage([fauxText("late")]));
			}),
	};
}

test("a run that ignores its abort is given up on after the grace: failed record, one notice, the slot freed for others", async () => {
	const house = makeHouse({ slow: `---\ndescription: Slow.\nbots:\n  timeout: 10m\n---\nBody.\n`, other: persona("Other.") });
	message(house, "slow", "take your time");
	let skew = 0;
	const d = deaf();
	const answered: string[] = [];
	const { rt, logs } = await openRuntime(
		house,
		[
			d.step,
			async (ctx) => {
				answered.push(personaOfRequest(ctx));
				return fauxAssistantMessage([fauxText("ok")]);
			},
		],
		{ watchdogMs: 50, now: () => Date.now() + skew, abortGraceMs: 120_000, sleepGapMs: Infinity },
	);
	rt.start();
	await until(d.started, 5000, "the model to be asked");
	const run = rt.active.get("slow")!.run.runId;
	message(house, "other", "hi");
	skew = 11 * 60_000;
	await until(() => logs.some((l) => l.includes(`EVENT timeout ${run}`)), 5000, "the abort");
	await sleep(200);
	assert.ok(rt.active.has("slow"), "still held inside the grace");
	assert.equal(answered.length, 0, "the other persona waits at concurrency 1");
	skew = 14 * 60_000;
	await until(() => !rt.active.has("slow"), 5000, "the give-up");
	await until(() => answered.includes("other"), 10_000, "the other persona's run");
	const rec = recs(house.root).find((r) => r.id === run)!;
	assert.equal(rec.status, "failed");
	assert.equal(rec.outcome, "faulted");
	assert.match(rec.error ?? "", /timed out after 600 s and did not end \d+ s after that/);
	const notices = delivered(house, "alex").filter((m) => m.meta.id === `run-failed-${run}`);
	assert.equal(notices.length, 1);
	assert.match(notices[0].body, /^slow's run did not end after it timed out: a tool in it does not answer\. bots gave up on it/);
	// The late answer changes nothing: the record stays the given-up one.
	d.release();
	await sleep(300);
	await rt.close();
	assert.equal(recs(house.root).find((r) => r.id === run)!.status, "failed");
	assert.equal(delivered(house, "alex").filter((m) => m.meta.id === `run-failed-${run}`).length, 1);
});
