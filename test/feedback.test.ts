// Alex's feedback on a persona's reply: Good is a log line and no run; Not right sends the persona a feedback message
// in the reply's thread, framed in its prompt, and is logged too.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { readFeedback } from "../src/feedback.ts";
import { ulid } from "../src/house.ts";
import { buildPrompt } from "../src/prompt.ts";
import { localDate, localIso, readDay, writeRecord, type RunRecord } from "../src/records.ts";
import { listen } from "../src/web.ts";
import { ALEX, delivered, makeHouse, openRuntime, persona, sleep, until } from "./helpers.ts";

const TOKEN = "f".repeat(64);
type Ctx = Parameters<FauxResponseFactory>[0];

async function setup(steps: FauxResponseFactory[] = []) {
	const house = makeHouse({ ops: persona("Ops."), chief: persona("Chief.") });
	// A reply from ops to alex, already read by nobody, in thread T1.
	const reply = ulid();
	house.write({ id: reply, from: "ops", to: "alex", thread: "T1", hop: 1, created: new Date().toISOString(), kind: "message" }, `The disk has 12 GB free. ${"More detail. ".repeat(60)}\n`);
	const fromChief = ulid();
	house.write({ id: fromChief, from: "chief", to: "alex", thread: fromChief, hop: 1, created: new Date().toISOString(), kind: "message" }, "hi\n");
	const { rt } = await openRuntime(house, steps);
	const port = await new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});
	const web = await listen({ ...rt.config, port }, TOKEN);
	web.attach(rt);
	rt.start();
	const call = (route: string, body?: unknown, token: string | null = TOKEN) =>
		fetch(`http://127.0.0.1:${port}${route}`, {
			method: body === undefined ? "GET" : "POST",
			headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	const close = async () => {
		await web.close();
		await rt.close();
	};
	return { house, rt, call, close, reply, fromChief };
}

test("Good: a log line, no run, once per reply; refusals", async () => {
	const { house, rt, call, close, reply, fromChief } = await setup();
	try {
		assert.equal((await call("/api/feedback", { persona: "ops", message: reply, verdict: "good" }, null)).status, 401);
		assert.equal((await call("/api/feedback", { persona: "ops", message: reply, verdict: "meh" })).status, 400);
		assert.equal((await call("/api/feedback", { persona: "ops", message: "nope", verdict: "good" })).status, 404);
		assert.equal((await call("/api/feedback", { persona: "ops", message: fromChief, verdict: "good" })).status, 404, "not a reply of ops");
		assert.equal((await call("/api/feedback", { persona: "ghost", message: reply, verdict: "good" })).status, 404);
		const r = await call("/api/feedback", { persona: "ops", message: reply, verdict: "good" });
		assert.equal(r.status, 201);
		assert.equal((await call("/api/feedback", { persona: "ops", message: reply, verdict: "good" })).status, 200, "a second Good changes nothing");
		const lines = readFeedback(house);
		assert.equal(lines.length, 1);
		assert.equal(lines[0].verdict, "good");
		assert.equal(lines[0].persona, "ops");
		assert.equal(lines[0].message, reply);
		assert.match(lines[0].excerpt, /^The disk has 12 GB free\./);
		const listed = (await (await call("/api/feedback?persona=ops")).json()) as { feedback: { message: string; verdict: string }[] };
		assert.deepEqual(
			listed.feedback.map((f) => [f.message, f.verdict]),
			[[reply, "good"]],
		);
		await sleep(300);
		assert.ok(!rt.queue.isPending("ops") && !rt.queue.isRunning("ops"), "no run");
		assert.equal(readDay(house.runsDir(), localDate(Date.now())).length, 0);
		assert.equal(delivered(house, "ops").length, 0);
	} finally {
		await close();
	}
});

test("Not right: a feedback message in the reply's thread wakes the persona, framed; logged with the note", async () => {
	const seen: Ctx[] = [];
	const step: FauxResponseFactory = async (ctx) => (seen.push(ctx), fauxAssistantMessage([fauxText("Sorry; fixed.")]));
	const { house, call, close, reply } = await setup([step, step]);
	try {
		const r = await call("/api/feedback", { persona: "ops", message: reply, verdict: "wrong", note: "Give the number for every disk." });
		assert.equal(r.status, 201);
		const fb = delivered(house, "ops");
		assert.equal(fb.length, 1);
		assert.equal(fb[0].meta.kind, "feedback");
		assert.equal(fb[0].meta.from, "alex");
		assert.equal(fb[0].meta.thread, "T1");
		assert.match(fb[0].body, /The disk has 12 GB free\./);
		assert.match(fb[0].body, /Give the number for every disk\./);
		assert.ok(fb[0].body.length < 1200, "only the start of the reply is quoted");
		await until(() => readDay(house.runsDir(), localDate(Date.now())).some((x) => x.status === "succeeded"), 5000, "the run");
		const input = JSON.stringify(seen[0].messages.at(-1));
		assert.match(input, /### From alex \(feedback\)/);
		assert.match(input, /Alex says your earlier message was not right/);
		assert.match(input, /save a skill \(bots_skill_save\) or a memory line \(bots_remember\)/);
		assert.match(input, /> > The disk has 12 GB free/);
		const lines = readFeedback(house);
		assert.equal(lines.length, 1);
		assert.equal(lines[0].verdict, "wrong");
		assert.equal(lines[0].note, "Give the number for every disk.");
		assert.equal(lines[0].feedback, fb[0].meta.id);
		const run = readDay(house.runsDir(), localDate(Date.now()))[0];
		assert.deepEqual(run.triggers, ["alex"]);
		assert.ok(!fs.existsSync(path.join(house.inbox("ops"), `${fb[0].meta.id}.md`)), "handled");
		const empty = await call("/api/feedback", { persona: "ops", message: reply, verdict: "wrong" });
		assert.equal(empty.status, 201, "a note is optional");
		assert.match(delivered(house, "ops").find((m) => m.meta.id !== fb[0].meta.id)!.body, /Alex gave no note/);
	} finally {
		await close();
	}
});

test("the prompt frames a feedback message; others are not framed", () => {
	const base = { runId: "R", owner: ALEX, persona: "ops", now: Date.now(), waiting: 0, triggers: ["alex" as const] };
	const msg = (kind: string) => ({ meta: { id: "M", from: "alex", to: "ops", thread: "T", hop: 0, created: "x", kind }, body: "body", path: "" });
	assert.match(buildPrompt({ ...base, messages: [msg("feedback")] }), /You woke for: Alex's feedback on an earlier message/);
	assert.match(buildPrompt({ ...base, messages: [msg("feedback")] }), /Alex says your earlier message was not right/);
	assert.doesNotMatch(buildPrompt({ ...base, messages: [msg("message")] }), /not right/);
	assert.match(buildPrompt({ ...base, messages: [msg("feedback")] }), /save a skill \(bots_skill_save\) or a memory line \(bots_remember\)/);
	assert.match(buildPrompt({ ...base, messages: [msg("feedback")] }), /give problem \(what went wrong, in one line\), why \(why the change should fix it\) and expect \(what should go differently from now on\)\./);
	// The record shows once after the messages, only in a run that handles a Not right and may save.
	const brief = "## Your problems\n\n> p1 — x";
	const two = buildPrompt({ ...base, problems: brief, messages: [msg("feedback"), msg("feedback")] });
	assert.equal(two.split("## Your problems").length, 2, "once for two Not rights");
	assert.ok(two.indexOf("## Your problems") > two.lastIndexOf("### From alex"), "after every message");
	assert.doesNotMatch(buildPrompt({ ...base, problems: brief, messages: [msg("message")] }), /Your problems/, "not for another message");
	assert.doesNotMatch(buildPrompt({ ...base, problems: brief, noSave: true, messages: [msg("feedback")] }), /Your problems/, "not for a persona that cannot save");
	const gated = buildPrompt({ ...base, noSave: true, messages: [msg("feedback")] });
	assert.match(gated, /Alex says your earlier message was not right/);
	assert.doesNotMatch(gated, /bots_skill_save|bots_remember/, "a persona holding a gated tool cannot save it");
});

test("a feedback line names the run that wrote the reply and the reply's time, when one was live", async () => {
	const { house, call, close, reply } = await setup();
	try {
		const created = Date.parse(parseCreated(house, reply));
		const rec = (id: string, o: object) => ({ id, persona: "ops", triggers: ["alex"], status: "running", started: localIso(created - 60_000), ended: null, consumed: [], ...o }) as unknown as RunRecord;
		writeRecord(house.runsDir(), rec("01RUNLIVE", {}));
		writeRecord(house.runsDir(), rec("01RUNSTALE", { status: "failed", started: localIso(created - 30_000) }));
		const good = await call("/api/feedback", { persona: "ops", message: reply, verdict: "good" });
		assert.equal(good.status, 201);
		const [line] = readFeedback(house);
		assert.equal(line.run, "01RUNLIVE", "the stale failed record with no end is not the run");
		assert.equal(line.reply_at, new Date(created).toISOString());
	} finally {
		await close();
	}
});

test("a feedback line has no run when none was live", async () => {
	const { house, call, close, reply } = await setup();
	try {
		await call("/api/feedback", { persona: "ops", message: reply, verdict: "good" });
		const [line] = readFeedback(house);
		assert.equal(line.run, undefined);
		assert.ok(line.reply_at);
	} finally {
		await close();
	}
});

const parseCreated = (house: { inbox(p: string): string }, id: string): string => {
	const text = fs.readFileSync(path.join(house.inbox("alex"), `${id}.md`), "utf8");
	return /^created: (.+)$/m.exec(text)![1].replace(/^"|"$/g, "");
};
