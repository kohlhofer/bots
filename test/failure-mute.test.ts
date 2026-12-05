// The failure mute (src/failure-mute.ts) and the stall guard's counting (src/stall.ts): five failed runs of a persona in an
// hour mute its unattended work until the owner unmutes it, across a restart; his own messages still run.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { emptyMute, forgetMuted, MUTE_FAILURES, muteFile, noteFailure, readMute, unmute } from "../src/failure-mute.ts";
import { localDate, localIso, readDay } from "../src/records.ts";
import { roundProgress, stalledWhy, stepStall } from "../src/stall.ts";
import { listen } from "../src/web.ts";
import { loadConfig } from "../src/config.ts";
import { delivered, makeHouse, message, openRuntime, persona, sleep, until } from "./helpers.ts";

const recs = (root: string) => readDay(path.join(root, "runs"), localDate(Date.now()));
const MIN = 60_000;

test("noteFailure: five in an hour mute, older ones fall out, a run counts once, a muted persona counts nothing", () => {
	const t0 = Date.parse("2026-12-04T10:00:00Z");
	let s = emptyMute();
	// One from 70 minutes before the fifth: out of the window by then.
	s = noteFailure(s, "ops", "r0", t0 - 70 * MIN).state;
	for (let i = 1; i < MUTE_FAILURES; i++) {
		const out = noteFailure(s, "ops", `r${i}`, t0 + i * MIN);
		assert.equal(out.muted, false);
		s = out.state;
	}
	assert.equal(noteFailure(s, "ops", "r4", t0 + 5 * MIN).muted, false, "the same run again is not a fifth");
	const out = noteFailure(s, "ops", "r5", t0 + 6 * MIN);
	assert.equal(out.muted, true);
	assert.deepEqual(out.state.muted.ops.runs, ["r1", "r2", "r3", "r4", "r5"]);
	assert.equal(out.state.failures.ops, undefined, "the count goes with the mute");
	const again = noteFailure(out.state, "ops", "r6", t0 + 7 * MIN);
	assert.equal(again.state, out.state, "nothing changes while muted");
	const un = unmute(out.state, "ops");
	assert.deepEqual(un, emptyMute());
	assert.equal(noteFailure(un, "ops", "r7", t0 + 8 * MIN).state.failures.ops.length, 1, "after the unmute the count starts over");
	assert.deepEqual(forgetMuted(out.state, (id) => id !== "ops"), emptyMute());
	assert.equal(forgetMuted(out.state, () => true), undefined);
});

test("readMute: no file and a broken file mute nothing; a broken file says why", () => {
	const house = makeHouse({});
	assert.deepEqual(readMute(house), { state: emptyMute() });
	fs.writeFileSync(muteFile(house), "{nope");
	const r = readMute(house);
	assert.deepEqual(r.state, emptyMute());
	assert.ok(r.bad);
	fs.writeFileSync(muteFile(house), JSON.stringify({ muted: { ops: { at: localIso(Date.now()), runs: ["a", 3] }, bad: { at: "never" } }, failures: { x: [{ run: "r", at: "no" }] } }));
	assert.deepEqual(Object.keys(readMute(house).state.muted), ["ops"]);
	assert.deepEqual(readMute(house).state.muted.ops.runs, ["a"]);
	assert.deepEqual(readMute(house).state.failures.x, []);
});

test("the stall guard's count: idle continuations in a row, errors by signature, and a successful call resets idle", () => {
	const result = (isError: boolean, text: string) => ({ model: [{ role: "toolResult", isError, toolName: "t", toolCallId: "c", content: [{ type: "text", text }] }] }) as never;
	const a = roundProgress([result(false, "ok"), result(true, 'Not found: "/tmp/a.txt" (id 01JABCDEFGHJKMNPQRSTVWXYZ0)')]);
	assert.equal(a.ok, 1);
	const b = roundProgress([result(true, 'Not found: "/tmp/b.txt" (id 01JABCDEFGHJKMNPQRSTVWXYZ9)')], "Not found: 'x' 12");
	assert.equal(b.ok, 0);
	assert.equal(b.errors[0], a.errors[0], "quoted strings, ids and numbers aside, the same error");
	let s = stepStall(undefined, b, false);
	assert.equal(s.idle, 0, "the first round is no continuation");
	s = stepStall(s, b, true);
	assert.equal(stalledWhy(s), undefined);
	s = stepStall(s, a, true);
	assert.equal(s.idle, 0, "a successful call resets it");
	assert.match(stalledWhy(s)!, /the same error came back in 3 rounds/);
	assert.match(stalledWhy(stepStall(stepStall(undefined, { ok: 0, errors: [] }, true), { ok: 0, errors: [] }, true))!, /2 rounds in a row/);
});

/** Every run reports that it could not do the work: a failed run that is the persona's, not infra. */
const reporting: FauxResponseFactory = async (ctx) =>
	ctx.messages.at(-1)?.role === "toolResult" ? fauxAssistantMessage([fauxText("Could not.")]) : fauxAssistantMessage([fauxToolCall("bots_report_failure", { reason: "no access to the sheet" })], { stopReason: "toolUse" });

test("five failed runs in an hour mute a persona: one notice, other personas' messages wait, the owner's run, across a restart, until Unmute", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const first = await openRuntime(house, Array(200).fill(reporting));
	first.rt.start();
	for (let i = 1; i <= MUTE_FAILURES; i++) {
		message(house, "ops", `job ${i}`, "chief");
		await until(() => recs(house.root).filter((r) => r.status === "failed").length === i && !first.rt.queue.isRunning("ops"), 10_000, `failed run ${i}`);
	}
	assert.equal(recs(house.root)[0].outcome, "reported");
	await until(() => first.rt.isMuted("ops"), 2000, "the mute");
	const notices = () => delivered(house, "alex").filter((m) => String(m.meta.id).startsWith("muted-ops-"));
	assert.equal(notices().length, 1);
	assert.match(notices()[0].body, /muted after 5 failed runs in an hour/);
	assert.ok(first.logs.some((l) => /EVENT muted ops: 5 failed runs/.test(l)));
	// A persona's message waits in the inbox and holds no queue entry.
	const waiting = message(house, "ops", "one more job", "chief");
	await sleep(500);
	assert.equal(recs(house.root).length, MUTE_FAILURES, "nothing new started");
	assert.ok(house.scan("ops").messages.some((m) => m.meta.id === waiting));
	assert.equal(first.rt.queue.isPending("ops"), false);
	// The owner's own message runs, alone: the other one stays.
	const mine = message(house, "ops", "from the owner");
	await until(() => recs(house.root).length === MUTE_FAILURES + 1 && !first.rt.queue.isRunning("ops"), 10_000, "the owner's run");
	assert.deepEqual(recs(house.root).at(-1)!.consumed, [mine]);
	assert.ok(house.scan("ops").messages.some((m) => m.meta.id === waiting));
	await first.rt.close();

	// Across a restart: still muted, no second notice.
	const second = await openRuntime(house, Array(200).fill(reporting));
	assert.ok(second.rt.isMuted("ops"));
	second.rt.start();
	await sleep(500);
	assert.equal(recs(house.root).length, MUTE_FAILURES + 1);
	assert.equal(notices().length, 1);
	// Unmute over HTTP, the owner's route: the waiting message runs.
	const config = loadConfig(house.root, {});
	const web = await listen({ ...config, port: 7853, bind: "127.0.0.1" }, "t".repeat(64));
	web.attach(second.rt);
	const post = (body: unknown, token = "t".repeat(64)) => fetch("http://127.0.0.1:7853/api/unmute", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
	try {
		assert.equal((await post({ persona: "ops" }, "x".repeat(64))).status, 401);
		assert.equal((await post({})).status, 400);
		assert.equal((await post({ persona: "nobody" })).status, 404);
		const personas = (await (await fetch("http://127.0.0.1:7853/api/personas", { headers: { authorization: `Bearer ${"t".repeat(64)}` } })).json()) as { personas: { id: string; muted: unknown }[] };
		assert.ok(personas.personas.find((p) => p.id === "ops")!.muted);
		const res = await post({ persona: "ops" });
		assert.equal(res.status, 200);
		assert.equal(((await res.json()) as { was_muted: boolean }).was_muted, true);
	} finally {
		await web.close();
	}
	assert.equal(second.rt.isMuted("ops"), false);
	await until(() => recs(house.root).some((r) => r.consumed.includes(waiting)), 10_000, "the waiting message to run");
	await until(() => !second.rt.queue.isRunning("ops"), 5000, "the slot");
	assert.equal(second.rt.isMuted("ops"), false, "one more failure after the unmute starts a new count");
	await second.rt.close();
});

test("a muted persona's schedule fire is skipped, not saved up, and logged as muted", async () => {
	const d = new Date(Date.now() - 120_000);
	const house = makeHouse({ ops: persona("Ops.", `  schedule: ["${d.getMinutes()} ${d.getHours()} * * *"]\n`) });
	fs.writeFileSync(muteFile(house), JSON.stringify({ failures: {}, muted: { ops: { at: localIso(Date.now() - MIN), runs: ["a", "b", "c", "d", "e"] } } }));
	const { rt, logs } = await openRuntime(house, Array(4).fill(reporting));
	rt.start();
	await until(() => logs.some((l) => /EVENT schedule-skip ops cron-ops-\S+: muted/.test(l)), 5000, "the skip");
	await sleep(300);
	assert.equal(house.scan("ops").messages.length, 0, "nothing written to the inbox");
	assert.equal(recs(house.root).length, 0);
	await rt.close();
});
