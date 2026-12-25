// Why a run failed, read once (src/failure.ts), and what follows from it: an outage holds the house instead of costing a conversation, a task's
// attempts or the persona's messages.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { classify, httpStatus, waitHint } from "../src/failure.ts";
import { isInfra } from "../src/outcome.ts";
import { localDate, readDay } from "../src/records.ts";
import { MAX_STALLS } from "../plugins/tasks/board.ts";
import { boardIn, delivered, makeHouse, message, openRuntime, persona, sleep, until } from "./helpers.ts";

const model = (detail?: string) => classify({ status: "failed", outcome: "model_error", ...(detail === undefined ? {} : { detail }) });
const recs = (root: string) => readDay(path.join(root, "runs"), localDate(Date.now()));
const LIMIT = '429 {"error":{"type":"usage_limit_reached","message":"The usage limit has been reached"}}';
const ok: FauxResponseFactory = async () => fauxAssistantMessage([fauxText("ok")]);
const bad = (why: string): FauxResponseFactory => async () => fauxAssistantMessage([], { stopReason: "error", errorMessage: why });
const NO_RETRY = { settings: { retry: { maxRetries: 0 } } as never };

test("a model's error: the server and the network are infra, a request turned down is the conversation's", () => {
	const is = (detail: string, cls: string, cause?: string) => {
		const f = model(detail)!;
		assert.deepEqual([f.class, f.cause], [cls, cause], detail);
	};
	is("401: {}", "infra", "refused");
	is("Compaction failed: 402 status code (no body)", "infra", "refused");
	is("429 rate limited", "infra", "limit");
	is(LIMIT, "infra", "usage");
	is("You have hit your ChatGPT usage limit (plus plan). Try again in ~12 min.", "infra", "usage");
	is('429 {"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}', "infra", "usage");
	is("503 Service Unavailable", "infra", "server");
	is("OpenAI API error (502): Bad gateway", "infra", "server");
	is('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', "infra", "limit");
	is("fetch failed", "infra", "network");
	is("connect ECONNREFUSED 1.2.3.4:443", "infra", "network");
	is("400: prompt is too long: 213462 tokens > 200000 maximum", "conversation");
	is("500 input is too large to process. increase the physical batch size", "conversation");
	is('413 {"error":{"type":"request_too_large"}}', "conversation");
	is("400 Bad Request", "conversation");
	is("403 Forbidden", "conversation");
	is("something nobody has seen", "conversation");
	assert.equal(model()?.class, "conversation", "no detail");
	assert.equal(httpStatus("4010"), undefined);
});

test("the other ends: a fault is the conversation's, a timeout and a used-up run the persona's, a success and a Stop nobody's", () => {
	const cls = (status: string, outcome: string) => classify({ status, outcome })?.class;
	assert.equal(cls("failed", "faulted"), "conversation");
	assert.equal(cls("interrupted", "restart_limit"), "conversation");
	assert.equal(cls("interrupted", "orphaned"), "infra");
	assert.equal(cls("timeout", "aborted"), "persona");
	assert.equal(cls("failed", "turn_limit"), "persona");
	assert.equal(cls("failed", "context_full"), "persona");
	assert.equal(cls("failed", "reported"), "persona");
	assert.equal(cls("succeeded", "succeeded"), undefined);
	assert.equal(cls("stopped", "aborted"), undefined);
	// The scorecard and the mute count what they always did.
	for (const o of ["model_error", "no_model", "faulted", "restart_limit", "orphaned", "reset", "aborted"]) assert.equal(isInfra({ status: "failed", outcome: o }), true, o);
	assert.equal(isInfra({ status: "stopped", outcome: "aborted" }), true);
	assert.equal(isInfra({ status: "timeout", outcome: "aborted" }), false);
	assert.equal(isInfra({ status: "failed", outcome: "turn_limit" }), false);
	assert.equal(isInfra({ status: "succeeded", outcome: "succeeded" }), false);
});

test("a server's own word on how long to wait is read, five hours at most", () => {
	assert.equal(waitHint("Try again in ~12 min."), 720_000);
	assert.equal(waitHint('{"resets_in_seconds": 600}'), 600_000);
	assert.equal(waitHint("retry-after: 30"), 30_000);
	assert.equal(waitHint("Please try again in 1.5s"), 1500);
	assert.equal(waitHint("Try again in 40h"), 5 * 3_600_000);
	assert.equal(waitHint("429 rate limited"), undefined);
});

test("a used-up limit holds the house with one notice, keeps the conversation, and the schedule's message runs again when the model answers", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	let down = false;
	let off = 0;
	let calls = 0;
	const f: FauxResponseFactory = (...a) => (calls++, down ? bad(LIMIT)(...a) : ok(...a));
	const { rt, logs } = await openRuntime(house, Array.from({ length: 40 }, () => f), { ...NO_RETRY, probe: async () => undefined, now: () => Date.now() + off });
	rt.start();
	const ends = () => logs.filter((l) => l.includes("EVENT run-end")).length;
	message(house, "ops", "remember: heron");
	await until(() => ends() === 1 && rt.active.size === 0, 10_000, "the first run");
	const conv = (await rt.sessionsOf("ops"))[0].conv;
	down = true;
	const id = message(house, "ops", "the daily check", "bots", { kind: "schedule" });
	await until(() => ends() === 2 && rt.active.size === 0, 10_000, "the failed run");
	assert.match(String(rt.model), /usage limit is reached \(429\); bots tries it again at \d\d:\d\d$/);
	await sleep(500);
	assert.equal(calls, 2, "held: it is not asked again");
	assert.deepEqual(house.scan("ops").messages.map((m) => m.meta.id), [id], "the message waits in the inbox");
	const told = () => delivered(house, "alex").filter((m) => m.meta.kind === "notice");
	assert.equal(told().length, 1, told().map((m) => m.body).join("\n"));
	assert.match(told()[0].body, /usage limit is reached/);
	const failed = recs(house.root).find((r) => r.status === "failed")!;
	assert.equal(failed.failure, "infra");
	assert.equal(failed.retried, true);
	down = false;
	off = 31 * 60_000;
	await rt.probeNow();
	await until(() => ends() === 3 && rt.active.size === 0, 10_000, "the run again");
	const again = recs(house.root).filter((r) => r.consumed.includes(id));
	assert.deepEqual(again.map((r) => r.status).sort(), ["failed", "succeeded"]);
	assert.equal(house.scan("ops").messages.length, 0);
	const sessions = await rt.sessionsOf("ops");
	assert.deepEqual([sessions.length, sessions[0].conv], [1, conv], "the same conversation");
	assert.ok(told().some((m) => /answers again/.test(m.body)));
	await rt.close();
});

test("a passing 503 holds quietly; the same message fails a second time and is told, not tried a third", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	let off = 0;
	let calls = 0;
	const { rt, logs } = await openRuntime(house, Array.from({ length: 40 }, (): FauxResponseFactory => (...a) => (calls++, bad("503 Service Unavailable")(...a))), { ...NO_RETRY, probe: async () => undefined, now: () => Date.now() + off });
	rt.start();
	message(house, "ops", "x", "bots", { kind: "schedule" });
	const ends = () => logs.filter((l) => l.includes("EVENT run-end")).length;
	await until(() => ends() === 1 && rt.active.size === 0, 10_000, "the first failure");
	assert.equal(typeof rt.model, "string");
	assert.equal(delivered(house, "alex").length, 0, "nothing to tell yet");
	off = 61_000;
	await rt.probeNow();
	await until(() => ends() === 2 && rt.active.size === 0, 10_000, "the second");
	assert.equal(house.scan("ops").messages.length, 0);
	assert.deepEqual(delivered(house, "alex").map((m) => /run failed: the model returned an error: 503/.test(m.body)), [true]);
	off += 61_000;
	await rt.probeNow();
	assert.equal(typeof rt.model, "string", "the second hold is longer");
	await sleep(300);
	assert.equal(calls, 2);
	await rt.close();
});

test("a run that sent something, and one the owner wrote to, is not run again", async () => {
	const house = makeHouse({ ops: persona("Ops."), web: persona("Web.") });
	let off = 0;
	const { rt, logs } = await openRuntime(house, [async () => fauxAssistantMessage([fauxToolCall("bots_send", { to: "alex", text: "half" })], { stopReason: "toolUse" }), bad("fetch failed"), bad("fetch failed"), ok, ok], { ...NO_RETRY, probe: async () => undefined, now: () => Date.now() + off });
	rt.start();
	const ends = () => logs.filter((l) => l.includes("EVENT run-end")).length;
	message(house, "ops", "x", "bots", { kind: "schedule" });
	await until(() => ends() === 1 && rt.active.size === 0, 10_000, "the first");
	assert.equal(house.scan("ops").messages.length, 0);
	off = 61_000;
	await rt.probeNow();
	message(house, "web", "hello?");
	await until(() => ends() === 2 && rt.active.size === 0, 10_000, "the owner's");
	assert.equal(house.scan("web").messages.length, 0);
	assert.equal(delivered(house, "alex").filter((m) => /run failed/.test(m.body)).length, 2, "both are told");
	assert.equal(logs.filter((l) => l.includes("retry-later")).length, 0);
	await rt.close();
});

test("two requests turned down in a row still start the conversation over; an outage between them does not count, nor reset the count", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	let off = 0;
	const { rt, logs } = await openRuntime(house, [ok, bad("400 Bad Request"), bad("429 slow down"), bad("400 Bad Request"), ok], { ...NO_RETRY, probe: async () => undefined, now: () => Date.now() + off });
	rt.start();
	const ends = () => logs.filter((l) => l.includes("EVENT run-end")).length;
	for (const [i, text] of ["one", "two", "three", "four"].entries()) {
		message(house, "ops", text);
		await until(() => ends() === i + 1 && rt.active.size === 0, 10_000, text);
		if (i === 2) assert.equal(logs.filter((l) => l.includes("session-restart")).length, 0);
		off += 61_000;
		await rt.probeNow();
	}
	assert.equal(logs.filter((l) => l.includes("session-restart")).length, 1);
	await rt.close();
});

test("a server error that keeps coming back in one conversation while others are answered starts that conversation over", async () => {
	const house = makeHouse({ ops: persona("Ops."), web: persona("Web.") });
	let off = 0;
	const { rt, logs } = await openRuntime(house, [bad("500 oops"), ok, bad("500 oops"), ok, bad("500 oops"), ok], { ...NO_RETRY, probe: async () => undefined, now: () => Date.now() + off });
	rt.start();
	const ends = () => logs.filter((l) => l.includes("EVENT run-end")).length;
	for (const [i, who] of ["ops", "web", "ops", "web", "ops"].entries()) {
		message(house, who, "x");
		await until(() => ends() === i + 1 && rt.active.size === 0, 10_000, `run ${i}`);
		off += 61_000;
		await rt.probeNow();
	}
	assert.equal(logs.filter((l) => l.includes("session-restart ops")).length, 1, logs.filter((l) => /run-end|session/.test(l)).join("\n"));
	await rt.close();
});

test("a task whose runs the server fails keeps its attempts, and goes on when the model answers", async () => {
	const house = makeHouse({ ops: persona("Ops.", "  tools: [tasks]\n") });
	let down = true;
	let off = 0;
	const f: FauxResponseFactory = (...a) => (down ? bad("429 rate limited")(...a) : ok(...a));
	const { rt, logs } = await openRuntime(house, Array.from({ length: 60 }, () => f), { ...NO_RETRY, probe: async () => undefined, now: () => Date.now() + off });
	rt.start();
	const b = boardIn(rt)!;
	assert.ok(b.create({ id: "01TASK", creator: "alex", depth: 0, title: "Do it", body: "x", assignee: "ops" } as never).ok);
	const ends = () => logs.filter((l) => l.includes("EVENT run-end")).length;
	for (let i = 1; i <= 5; i++) {
		await until(() => ends() === i && rt.active.size === 0, 10_000, `failure ${i}`);
		off += 31 * 60_000;
		await rt.probeNow();
	}
	await until(() => ends() === 6 && rt.active.size === 0, 10_000, "failure 6");
	const t = b.read("01TASK")!;
	assert.notEqual(t.state, "blocked", JSON.stringify(t.block));
	assert.ok(t.tries <= 1, String(t.tries));
	assert.ok((t.stalls ?? 0) >= 5 && MAX_STALLS > 5);
	assert.equal(delivered(house, "alex").filter((m) => /run failed/.test(m.body)).length, 0, "the outage's notice is the one");
	down = false;
	await rt.close();
});

test("a crash after the messages went back: the next start finalizes again and the message still runs, once", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const id = message(house, "ops", "x", "bots", { kind: "schedule" });
	// The finalizer puts the message back and dies before `reported`, as a kill between the two would.
	const one = await openRuntime(house, [bad("fetch failed")], { ...NO_RETRY, probe: async () => undefined, finalizeBackoffMs: 60_000 });
	const houses = (one.rt as unknown as { houses: { runEnded: () => void } }).houses;
	houses.runEnded = () => {
		throw new Error("killed here");
	};
	one.rt.start();
	await until(() => one.logs.some((l) => l.includes("killed here")), 10_000, "the kill");
	assert.ok(fs.existsSync(path.join(house.inbox("ops"), `${id}.md`)));
	await one.rt.close();
	let off = 0;
	const two = await openRuntime(house, [ok, ok], { ...NO_RETRY, probe: async () => undefined, now: () => Date.now() + off });
	two.rt.start();
	await until(() => two.logs.filter((l) => l.includes("EVENT run-end")).length === 1, 15_000, "the finalizer again");
	off = 61_000;
	await two.rt.probeNow();
	await until(() => two.logs.filter((l) => l.includes("EVENT run-end")).length === 2, 15_000, "the finalizer, then the run");
	await until(() => house.scan("ops").messages.length === 0, 5000, "the inbox to empty");
	await sleep(300);
	await two.rt.close();
	const mine = recs(house.root).filter((r) => r.consumed.includes(id));
	assert.deepEqual(mine.map((r) => r.status).sort(), ["failed", "succeeded"], two.logs.join("\n"));
});
