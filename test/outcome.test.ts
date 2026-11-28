// The weekly scorecard: what counts as a run, what is infra, how a Not right is counted, and the verdict's boundaries.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { appendFeedback } from "../src/feedback.ts";
import { capSince, computeOutcome, isInfra, lastReviewAt, logOutcome, outcomesFile, readOutcomes, reviewNoticeDue, reviewRunOf, stampTime, verdictLine, verdictOf, worseTwice, type Outcome } from "../src/outcome.ts";
import { baseFireTime } from "../src/reflect.ts";
import { localDate, localIso, writeRecord, type RunRecord } from "../src/records.ts";
import { utcStamp } from "../src/own-schedule.ts";
import { logSkillUse } from "../src/skills.ts";
import { makeHouse, persona } from "./helpers.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-09T12:00:00");
let n = 0;

function run(house: ReturnType<typeof makeHouse>, o: { daysAgo: number; status?: RunRecord["status"]; outcome?: string | null; id?: string; persona?: string; triggers?: string[]; tokens?: boolean; minutes?: number; error?: string }): string {
	const id = o.id ?? `01RUN${String(++n).padStart(6, "0")}`;
	const started = NOW - o.daysAgo * DAY;
	const status = o.status ?? "succeeded";
	writeRecord(house.runsDir(), {
		id,
		persona: o.persona ?? "ops",
		triggers: o.triggers ?? ["message"],
		priority: "message",
		session_id: null,
		prompt_id: null,
		prompt_time: started,
		prompt_sent: true,
		location: "",
		status,
		started: localIso(started),
		deadline: localIso(started + 900_000),
		paused_since: null,
		approvals: {},
		ended: status === "running" ? null : localIso(started + (o.minutes ?? 1) * 60_000),
		duration_ms: 1000,
		consumed: [],
		outcome: o.outcome === undefined ? status : o.outcome,
		summary: null,
		tokens: o.tokens ? { cache: { read: 7, write: 0 }, input: 10, output: 5, reasoning: 0 } : null,
		error: o.error ?? null,
	});
	return id;
}
const score = (house: ReturnType<typeof makeHouse>) => computeOutcome(house, { id: "outcome_x", persona: "ops", week: "202611081900", now: NOW, held: true });

test("verdict: both weeks need 5 runs; worse needs 15 points and 2 more runs, better is the mirror", () => {
	const v = (a: [number, number], b: [number, number] | null) => verdictOf({ runs: a[0], bad_or_wrong: a[1] }, b && { runs: b[0], bad_or_wrong: b[1] });
	assert.equal(v([4, 4], [10, 0]), "too few runs to say", "4 runs this week");
	assert.equal(v([10, 8], [4, 0]), "too few runs to say", "4 runs the week before");
	assert.equal(v([10, 8], null), "too few runs to say", "no week before");
	assert.equal(v([5, 4], [5, 0]), "worse", "5 runs is enough");
	assert.equal(v([10, 2], [20, 1]), "same", "+15 points but one more run");
	assert.equal(v([15, 3], [20, 1]), "worse", "+15 points and two more runs");
	assert.equal(v([20, 1], [10, 2]), "same", "-15 points but one fewer run");
	assert.equal(v([20, 1], [15, 3]), "better", "-15 points and two fewer runs");
	assert.equal(v([20, 3], [20, 1]), "same", "two more runs but 10 points");
});

test("infra runs are left out: an interrupted run, the host and model outcomes, a stop; a timeout is the persona's and counts as bad", () => {
	assert.equal(isInfra({ status: "interrupted", outcome: null }), true, "an opencode-era orphan");
	for (const outcome of ["model_error", "no_model", "faulted", "restart_limit", "orphaned", "reset", "aborted"]) assert.equal(isInfra({ status: "failed", outcome }), true, outcome);
	assert.equal(isInfra({ status: "timeout", outcome: "aborted" }), false, "a timeout records outcome aborted");
	assert.equal(isInfra({ status: "failed", outcome: "turn_limit" }), false);
	const house = makeHouse({ ops: persona("Ops.") });
	for (let i = 0; i < 5; i++) run(house, { daysAgo: 1 + i / 10 });
	for (const outcome of ["model_error", "faulted", "restart_limit", "no_model"]) run(house, { daysAgo: 1, status: "failed", outcome });
	run(house, { daysAgo: 1, status: "interrupted", outcome: null });
	run(house, { daysAgo: 1, status: "interrupted", outcome: "orphaned" });
	run(house, { daysAgo: 1, status: "stopped", outcome: "aborted" });
	run(house, { daysAgo: 1, status: "failed", outcome: "turn_limit" });
	run(house, { daysAgo: 1, status: "timeout", outcome: "aborted" });
	run(house, { daysAgo: 1, status: "succeeded", triggers: ["upkeep"] });
	run(house, { daysAgo: 1, status: "succeeded", triggers: ["reflect"] });
	run(house, { daysAgo: 1, status: "running", outcome: null });
	run(house, { daysAgo: 1, persona: "chief" });
	const o = score(house);
	assert.deepEqual([o.runs, o.bad, o.wrong, o.infra, o.bad_or_wrong], [7, 2, 0, 7, 2]);
	assert.equal(o.prev, null);
	assert.equal(o.verdict, "too few runs to say");
});

test("a Not right counts against its run once, whatever the run's status; an unlinked one is one more wrong run; old lines are linked by the reply's time", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const okRun = run(house, { daysAgo: 2 });
	const badRun = run(house, { daysAgo: 2, status: "failed", outcome: "turn_limit" });
	run(house, { daysAgo: 2 });
	const fb = (message: string, extra: object) => appendFeedback(house, { at: new Date(NOW - DAY).toISOString(), persona: "ops", message, thread: "T", verdict: "wrong", excerpt: "x", ...extra });
	fb("m1", { run: okRun });
	fb("m1b", { run: okRun });
	fb("m2", { run: badRun });
	fb("m3", {});
	fb("m3", {});
	appendFeedback(house, { at: new Date(NOW - DAY).toISOString(), persona: "ops", message: "g1", thread: "T", verdict: "good", excerpt: "x", run: okRun });
	// An old line has no run: the reply's time falls inside this run.
	const live = run(house, { daysAgo: 3, minutes: 10 });
	fb("m4", { reply_at: new Date(NOW - 3 * DAY + 5 * 60_000).toISOString() });
	const o = score(house);
	assert.deepEqual([o.runs, o.bad, o.wrong, o.good, o.bad_or_wrong], [5, 1, 3, 1, 4], "4 runs + the unlinked m3 as a run; okRun and live wrong, m3 wrong, badRun bad");
	assert.ok(live);
});

test("the previous week is computed from the records, with the verdict, tokens and the skills the week's runs read", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	// This week: 15 runs, 3 failed. The week before: 20 runs, 1 failed.
	for (let i = 0; i < 15; i++) run(house, { daysAgo: 1 + (i % 5) / 10, status: i < 3 ? "failed" : "succeeded", tokens: i === 0 });
	const readers = [run(house, { daysAgo: 2, id: "01READER1" }), run(house, { daysAgo: 2, id: "01READER2", status: "failed", outcome: "turn_limit" })];
	for (let i = 0; i < 20; i++) run(house, { daysAgo: 8 + (i % 5) / 10, status: i < 1 ? "failed" : "succeeded" });
	for (const r of readers) logSkillUse(house, { at: new Date(NOW - 2 * DAY).toISOString(), persona: "ops", name: "deploy-check", run: r });
	logSkillUse(house, { at: new Date(NOW - 2 * DAY).toISOString(), persona: "ops", name: "review-only", run: readers[0], review: true });
	const o = score(house);
	assert.deepEqual([o.runs, o.bad_or_wrong, o.prev?.runs, o.prev?.bad_or_wrong], [17, 4, 20, 1]);
	assert.equal(o.verdict, "worse");
	assert.equal(Math.round((o.rate ?? 0) * 100), 24);
	assert.deepEqual(o.tokens, { input: 10, output: 5, cache_read: 7 });
	assert.deepEqual(o.skills, [{ name: "deploy-check", runs: 2, bad_or_wrong: 1 }]);
});

test("the ledger appends a line once per id, also after a torn append, and reads back", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const o = { id: "outcome_a", at: new Date(NOW).toISOString(), persona: "ops", week: "202611081900", changes: [], skills: [] } as unknown as Outcome;
	assert.equal(logOutcome(house, o), true);
	assert.equal(logOutcome(house, o), false);
	fs.appendFileSync(outcomesFile(house), '{"id":"torn","pers');
	assert.equal(logOutcome(house, { ...o, id: "outcome_b" }), true);
	assert.deepEqual(readOutcomes(house).map((x) => x.id), ["outcome_a", "outcome_b"]);
	assert.ok(path.basename(outcomesFile(house)) === "outcomes.jsonl");
	for (const bad of [{ week: "20261108" }, { changes: "x" }, { skills: null }, { at: "never" }]) fs.appendFileSync(outcomesFile(house), `${JSON.stringify({ ...o, id: `outcome_bad${Object.keys(bad)[0]}`, ...bad })}\n`);
	assert.deepEqual(readOutcomes(house).map((x) => x.id), ["outcome_a", "outcome_b"], "a line the page cannot use is skipped");
});

test("the week is the UTC stamp of the base reflect_at fire, whatever the stagger", () => {
	const base = new Date(2026, 10, 8, 19, 0).getTime();
	for (const i of [0, 1, 5]) assert.equal(utcStamp(baseFireTime("0 19 * * 0", base + i * 600_000)), utcStamp(base));
	const odd = base + 33 * 600_000;
	assert.equal(utcStamp(baseFireTime("0 0 1 1 *", odd)), utcStamp(odd), "a cron with no fire in 8 days falls back to the due time");
});

const line = (o: Partial<Outcome>): Outcome => ({ id: "outcome_reflect-ops-202611010000", at: new Date(NOW).toISOString(), persona: "ops", week: "202611081900", held: true, from: "", to: "", runs: 12, bad: 3, wrong: 0, good: 0, infra: 0, bad_or_wrong: 3, tokens: null, changes: [], reverted: [], prev: { runs: 10, bad_or_wrong: 1 }, rate: 0.25, prev_rate: 0.1, verdict: "worse", skills: [], ...o });

test("since: the section is one line per week, numbers only, capped at 800 bytes in the worst case, and absent when there is nothing to say", () => {
	assert.equal(capSince([]), "");
	assert.equal(verdictLine(line({ verdict: "too few runs to say" })), "");
	const one = capSince([verdictLine(line({}))]);
	assert.match(one, /^## Since your last review\nWeek of .*: 12 runs, 3 went wrong or were Not right \(25%\); the week before 1 of 10: worse\.$/);
	const worst = Array.from({ length: 60 }, (_, i) => verdictLine(line({ runs: 99999 + i, bad_or_wrong: 99999, prev: { runs: 99999, bad_or_wrong: 88888 }, verdict: "same" })) + " é".repeat(40));
	const cap = capSince(worst);
	assert.ok(Buffer.byteLength(cap) <= 800, `${Buffer.byteLength(cap)} bytes`);
	assert.match(cap, /\(\d+ more on the Review page\)$/);
	assert.ok(cap.includes(worst.at(-1)!.slice(0, 40)), "the newest week is kept");
	assert.equal(capSince(["x".repeat(900)]), "", "a line over the cap alone is dropped, not cut");
});

test("since: starts after the persona's last review that succeeded, found through the fire it consumed; a held week whose review failed carries forward", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const at = (d: number) => new Date(NOW - d * DAY).toISOString();
	const review = (id: string, daysAgo: number, status: RunRecord["status"], consumed: string) => {
		run(house, { daysAgo, id, triggers: ["reflect"], status });
		const f = path.join(house.runsDir(), localDate(NOW - daysAgo * DAY), `${id}.json`);
		fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, "utf8")), consumed: [consumed] }));
	};
	const lines = [
		line({ id: "outcome_f1", at: at(21), week: "202610181900", review_run: "GONE1" }),
		line({ id: "outcome_f2", at: at(14), week: "202610251900", review_run: "GONE2" }),
		line({ id: "outcome_f3", at: at(7), week: "202611011900", review_run: "GONE3" }),
		line({ id: "outcome_f4", at: at(0), week: "202611081900", verdict: "worse" }),
	];
	review("R1", 21, "succeeded", "f1");
	review("R2", 14, "succeeded", "f2");
	review("R3", 7, "failed", "f3");
	assert.equal(reviewRunOf(house, lines[1])?.id, "R2", "the stored run id is gone: found by the fire");
	assert.equal(lastReviewAt(house, lines, "ops", "outcome_f4"), Date.parse(lines[1].at), "f3's review failed, so the last good one is f2's");
	assert.equal(lastReviewAt(house, lines, "ops", "outcome_f2"), Date.parse(lines[0].at));
	assert.equal(lastReviewAt(house, [lines[3]], "ops", "outcome_f4"), undefined);
});

test("a faulted or model_error run is infra: it never reaches the repeat clusters, however often it recurs", () => {
	const wrong = makeHouse({ ops: persona("Ops.") });
	for (const daysAgo of [1, 2, 9, 10]) run(wrong, { daysAgo, status: "failed", outcome: "faulted", error: "the host fell over" });
	for (const daysAgo of [1, 2, 9, 10]) run(wrong, { daysAgo, status: "failed", outcome: "model_error", error: "the model fell over" });
	const infra = score(wrong);
	assert.equal(infra.repeats, undefined, "host and model failures are not the persona's repeat");
	assert.equal(infra.infra, 4, "this week's four of the eight are counted as infra");
	const own = makeHouse({ ops: persona("Ops.") });
	for (const daysAgo of [1, 2, 9, 10]) run(own, { daysAgo, status: "failed", outcome: "failed", error: "the tool kept failing" });
	assert.equal(score(own).repeats?.length, 1, "the same shape of runs with a persona failure does form a cluster");
});

test("worseTwice: the week before counts from 6 days to 8 days back, no more", () => {
	const week = "202611081900";
	const at = stampTime(week);
	const prior = (ms: number) => line({ id: "outcome_p", week: utcStampOf(at - ms), verdict: "worse" });
	const utcStampOf = (ms: number) => new Date(ms).toISOString().replace(/[-:T]/g, "").slice(0, 12);
	const now = line({ week, verdict: "worse" });
	const rows = (before: number) => worseTwice([prior(before), now], week).length;
	assert.equal(rows(6 * DAY), 1, "6 days");
	assert.equal(rows(7 * DAY), 1, "7 days");
	assert.equal(rows(8 * DAY), 1, "8 days");
	assert.equal(rows(8 * DAY + 60_000), 0, "8 days and a minute");
	assert.equal(rows(6 * DAY - 60_000), 0, "6 days less a minute");
	assert.equal(worseTwice([line({ week: utcStampOf(at - 7 * DAY), verdict: "same" }), now], week).length, 0, "the week before was not worse");
});

test("reviewNoticeDue: waits for every weekly persona's line; the last persona in id order or a day past the week sends anyway", () => {
	const week = "202611081900";
	const at = stampTime(week);
	const due = (have: string[], finishing: string, now = at + 3600_000) => reviewNoticeDue({ weekly: ["c", "a", "b"], have: new Set(have), finishing, week, now });
	assert.equal(due(["a"], "a"), false, "b and c have no line yet");
	assert.equal(due(["a", "b"], "b"), false);
	assert.equal(due(["a", "b", "c"], "a"), true, "the set is complete");
	assert.equal(due(["a"], "c"), true, "backstop: the last weekly persona in id order finishing");
	assert.equal(due(["a"], "a", at + DAY), true, "backstop: a day past the base stamp");
	assert.equal(due(["a"], "a", at + DAY - 60_000), false);
	assert.equal(reviewNoticeDue({ weekly: [], have: new Set(), finishing: "x", week, now: at }), true, "no weekly persona to wait for");
});
