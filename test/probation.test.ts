// Probation: advisory watch lines for a skill the persona changed itself, never a revert.
import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFeedback } from "../src/feedback.ts";
import { computeOutcome, sinceSection, type Outcome } from "../src/outcome.ts";
import { probationLines, type ProbationRow } from "../src/probation.ts";
import { localIso, writeRecord, type RunRecord } from "../src/records.ts";
import { logChange, logSkillUse, type SkillChange } from "../src/skills.ts";
import { makeHouse, persona } from "./helpers.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-09T12:00:00");
let n = 0;
type H = ReturnType<typeof makeHouse>;

function run(house: H, o: { daysAgo: number; status?: RunRecord["status"]; outcome?: string | null; triggers?: string[]; skill?: string; review?: boolean }): string {
	const id = `01PRB${String(++n).padStart(6, "0")}`;
	const started = NOW - o.daysAgo * DAY;
	const status = o.status ?? "succeeded";
	writeRecord(house.runsDir(), {
		id,
		persona: "ops",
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
		ended: localIso(started + 60_000),
		duration_ms: 1000,
		consumed: [],
		outcome: o.outcome === undefined ? status : o.outcome,
		summary: null,
		tokens: null,
		error: status === "failed" ? `boom ${n}` : null,
	});
	if (o.skill) logSkillUse(house, { at: new Date(started + 60_000).toISOString(), persona: "ops", name: o.skill, run: id, ...(o.review ? { review: true as const } : {}) });
	return id;
}
const change = (house: H, o: { daysAgo: number; by?: string; action?: SkillChange["action"]; name?: string; id?: string }) =>
	logChange(house, { id: o.id ?? `skill_c${++n}`, at: new Date(NOW - o.daysAgo * DAY).toISOString(), persona: "ops", name: o.name ?? "triage", action: o.action ?? "updated", by: o.by ?? "ops", diff: "" });
const score = (house: H) => computeOutcome(house, { id: "outcome_x", persona: "ops", week: "202611081900", now: NOW, held: true });
const watch = (o: Outcome) => (o.probation ?? []).filter((r) => r.watch);

/** 12 ordinary runs before the change, 1 of them bad. */
function baseline(house: H, bad = 1) {
	for (let i = 0; i < 12; i++) run(house, { daysAgo: 20 + (i % 6), status: i < bad ? "failed" : "succeeded" });
}

test("a skill the persona changed goes on watch at 5 reading runs over 2 days that went wrong at 2/3 or more, against a calm baseline", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	baseline(house);
	change(house, { daysAgo: 8, id: "skill_mine" });
	for (const [d, s] of [[7, "failed"], [6, "failed"], [5, "failed"], [4, "failed"], [3, "succeeded"]] as const) run(house, { daysAgo: d, status: s, skill: "triage" });
	const o = score(house);
	assert.equal(o.probation?.length, 1);
	const [r] = o.probation!;
	assert.deepEqual([r.name, r.change, r.n, r.bad_or_wrong, r.days, r.other_n, r.other_bad_or_wrong, r.watch], ["triage", "skill_mine", 5, 4, 5, 12, 1, true]);
	assert.equal(r.updated, new Date(NOW - 8 * DAY).toISOString());
	const lines = probationLines(o.probation);
	assert.deepEqual(lines, ["On watch: triage (updated Nov 1): 4 of 5 runs that read it went wrong or were Not right, against 1 of 12 other runs."]);
});

test("not on watch: 4 runs, one day, a rate under 2/3, a baseline above 1/3 or too small to say", () => {
	const mk = (f: (h: H) => void) => {
		const h = makeHouse({ ops: persona("Ops.") });
		f(h);
		return watch(score(h)).length;
	};
	const reads = (h: H, statuses: RunRecord["status"][], spread = true) => statuses.forEach((s, i) => run(h, { daysAgo: spread ? 7 - i : 3, status: s, skill: "triage" }));
	assert.equal(mk((h) => { baseline(h); change(h, { daysAgo: 8 }); reads(h, ["failed", "failed", "failed", "failed"]); }), 0, "4 runs");
	assert.equal(mk((h) => { baseline(h); change(h, { daysAgo: 8 }); reads(h, ["failed", "failed", "failed", "failed", "failed"], false); }), 0, "one local day");
	assert.equal(mk((h) => { baseline(h); change(h, { daysAgo: 8 }); reads(h, ["failed", "failed", "succeeded", "succeeded", "failed"]); }), 0, "3 of 5 is under 2/3");
	assert.equal(mk((h) => { baseline(h, 6); change(h, { daysAgo: 8 }); reads(h, ["failed", "failed", "failed", "failed", "failed"]); }), 0, "the persona fails half the time anyway");
	assert.equal(mk((h) => { change(h, { daysAgo: 8 }); reads(h, ["failed", "failed", "failed", "failed", "failed"]); }), 0, "no other runs to compare with");
	assert.equal(mk((h) => { baseline(h); change(h, { daysAgo: 8 }); reads(h, ["failed", "failed", "failed", "failed", "failed", "succeeded"]); }), 1, "5 of 6 is on watch");
	assert.equal(mk((h) => { baseline(h); change(h, { daysAgo: 8 }); reads(h, ["failed", "failed", "succeeded", "failed", "failed"]); }), 1, "4 of 5 is on watch");
});

test("only the persona's own latest change counts: not Alex, an import, bots or a deletion, and not one over 28 days old", () => {
	const watched = (c: Parameters<typeof change>[1]) => {
		const h = makeHouse({ ops: persona("Ops.") });
		baseline(h);
		change(h, c);
		for (let i = 0; i < 5; i++) run(h, { daysAgo: 7 - i, status: "failed", skill: "triage" });
		return score(h).probation?.length ?? 0;
	};
	assert.equal(watched({ daysAgo: 8 }), 1, "its own update");
	assert.equal(watched({ daysAgo: 8, action: "created" }), 1, "its own new skill");
	assert.equal(watched({ daysAgo: 8, by: "alex" }), 0, "Alex's change, an import included");
	assert.equal(watched({ daysAgo: 8, by: "bots", action: "restored" }), 0);
	assert.equal(watched({ daysAgo: 8, action: "deleted" }), 0);
	assert.equal(watched({ daysAgo: 8, action: "archived", by: "bots" }), 0);
	assert.equal(watched({ daysAgo: 29 }), 0, "past probation");
	const h = makeHouse({ ops: persona("Ops.") });
	baseline(h);
	change(h, { daysAgo: 9 });
	change(h, { daysAgo: 8, by: "alex" });
	for (let i = 0; i < 5; i++) run(h, { daysAgo: 7 - i, status: "failed", skill: "triage" });
	assert.equal(score(h).probation, undefined, "Alex changed it after the persona: the latest change is his");
});

test("a review's reads, infra runs, runs from before the change are not counted; Not right counts", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	baseline(house);
	change(house, { daysAgo: 8 });
	run(house, { daysAgo: 12, status: "failed", skill: "triage" });
	for (let i = 0; i < 4; i++) run(house, { daysAgo: 7 - i, status: "failed", skill: "triage" });
	run(house, { daysAgo: 3, status: "failed", skill: "triage", review: true });
	run(house, { daysAgo: 3, status: "failed", outcome: "model_error", skill: "triage" });
	run(house, { daysAgo: 2, status: "interrupted", outcome: "interrupted", skill: "triage" });
	run(house, { daysAgo: 2, status: "failed", skill: "triage", triggers: ["reflect"] });
	let o = score(house);
	assert.deepEqual([o.probation![0].n, o.probation![0].watch], [4, undefined], "four real after-runs");
	const ok = [1, 1, 0.5, 0.4].map((d) => run(house, { daysAgo: d, status: "succeeded", skill: "triage" }));
	assert.deepEqual([score(house).probation![0].n, score(house).probation![0].bad_or_wrong, score(house).probation![0].watch], [8, 4, undefined], "4 of 8");
	for (const [i, id] of ok.slice(0, 2).entries()) appendFeedback(house, { id: `f${i}`, at: new Date(NOW - DAY / 3).toISOString(), persona: "ops", message: `m${i}`, verdict: "wrong", excerpt: "x", run: id } as never);
	o = score(house);
	assert.deepEqual([o.probation![0].n, o.probation![0].bad_or_wrong, o.probation![0].watch], [8, 6, true], "a Not right on a run that read it counts");
});

test("the digest: up to 3 lines, within 800 bytes with the weeks' lines in the worst case, none when nothing is on watch", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const row = (name: string): ProbationRow => ({ name, change: "c", updated: new Date(NOW).toISOString(), n: 100, bad_or_wrong: 99, days: 9, other_n: 1000, other_bad_or_wrong: 100, watch: true });
	const rows = ["a".repeat(48), "b".repeat(48), "c".repeat(48), "d".repeat(48)].map(row);
	assert.equal(probationLines(rows).length, 3);
	assert.deepEqual(probationLines([{ ...rows[0], watch: undefined }]), []);
	assert.deepEqual(probationLines(undefined), []);
	const current = { ...score(house), id: "outcome_now", verdict: "worse", prev: { runs: 100, bad_or_wrong: 1 }, runs: 100, bad_or_wrong: 99, probation: rows } as Outcome;
	const text = sinceSection(house, "ops", NOW, current);
	assert.ok(Buffer.byteLength(text) <= 800, `${Buffer.byteLength(text)}`);
	assert.equal(text.match(/On watch:/g)?.length, 3);
	assert.equal(sinceSection(house, "ops", NOW, { ...current, probation: undefined, verdict: "too few runs to say" } as Outcome), "", "no lines, no section");
});
