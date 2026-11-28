// The repeat detector: grouping by error signature, the week spread, infra left out, and the digest section's size.
import assert from "node:assert/strict";
import { LEGACY_OWNER } from "../src/owner.ts";
import { test } from "node:test";
import { errorSignature, repeatClusters, repeatSection, type Repeat } from "../src/learn.ts";
import { computeOutcome } from "../src/outcome.ts";
import { localIso, writeRecord, type RunRecord } from "../src/records.ts";
import { reflectDigest } from "../src/reflect.ts";
import { makeHouse, persona } from "./helpers.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-09T12:00:00");
let n = 0;

function run(house: ReturnType<typeof makeHouse>, o: { daysAgo: number; status?: RunRecord["status"]; outcome?: string | null; error?: string | null; persona?: string }): string {
	const id = `01LRN${String(++n).padStart(6, "0")}`;
	const started = NOW - o.daysAgo * DAY;
	const status = o.status ?? "failed";
	writeRecord(house.runsDir(), {
		id,
		persona: o.persona ?? "ops",
		triggers: ["message"],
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
		error: o.error === undefined ? "ENOENT: no such file '/work/ops/report-2026-11-03.md' after 3 tries (run 01HZX3Q9K4M7N2P5R8T1V6W0YZ)" : o.error,
	});
	return id;
}
const score = (house: ReturnType<typeof makeHouse>) => computeOutcome(house, { id: "outcome_x", persona: "ops", week: "202611081900", now: NOW, held: true });

test("the signature drops what varies: ULIDs, numbers, quoted strings, paths and URLs, and is 100 characters at most", () => {
	assert.equal(errorSignature("ENOENT: no such file '/work/ops/report-2026-11-03.md' after 3 tries (run 01HZX3Q9K4M7N2P5R8T1V6W0YZ)"), "enoent: no such file after tries (run )");
	assert.equal(errorSignature('Fetch of https://example.com/a?b=1 failed with status 503 for "key-9"'), "fetch of failed with status for");
	assert.equal(errorSignature("cannot read /Users/someone/x.txt"), "cannot read");
	assert.equal(errorSignature("x".repeat(300)).length, 100);
	assert.equal(errorSignature("   "), "");
});

test("three bad runs in two weeks make a repeat; three in one week do not", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	run(house, { daysAgo: 1 });
	run(house, { daysAgo: 2 });
	run(house, { daysAgo: 9 });
	const o = score(house);
	assert.equal(o.repeats?.length, 1);
	const [r] = o.repeats!;
	assert.deepEqual([r.count, r.weeks, r.key.startsWith("err:"), r.signature], [3, 2, true, "enoent: no such file after tries (run )"]);
	assert.equal(r.runs.length, 3);

	const one = makeHouse({ ops: persona("Ops.") });
	run(one, { daysAgo: 0.5 });
	run(one, { daysAgo: 1 });
	run(one, { daysAgo: 2 });
	assert.equal(score(one).repeats, undefined, "one week is not a pattern");
	run(one, { daysAgo: 20, error: "something else" });
	assert.equal(score(one).repeats, undefined, "another error does not join");
});

test("infra runs and runs without an error do not count; a timeout does; 28 days is the reach", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	run(house, { daysAgo: 1 });
	run(house, { daysAgo: 10 });
	run(house, { daysAgo: 12, outcome: "model_error" });
	run(house, { daysAgo: 13, status: "interrupted", outcome: "interrupted" });
	run(house, { daysAgo: 3, error: null });
	assert.equal(score(house).repeats, undefined, "two real runs only");
	run(house, { daysAgo: 16, status: "timeout", outcome: "aborted" });
	assert.equal(score(house).repeats?.[0].count, 3, "a timeout is the persona's");
	run(house, { daysAgo: 40 });
	run(house, { daysAgo: 35 });
	assert.equal(score(house).repeats?.[0].count, 3, "older than 28 days is out");
});

test("the digest section: the count, the quoted signature, up to 3 runs and the closing; within 600 bytes in the worst case; absent when none", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	for (const d of [1, 2, 9, 10, 17]) run(house, { daysAgo: d });
	const o = score(house);
	const text = repeatSection(o.repeats, LEGACY_OWNER);
	assert.match(text, /^## This keeps happening\n/);
	assert.match(text, /5 of your runs in the last 28 days, over 3 weeks/);
	assert.match(text, /^> enoent: no such file after tries \(run \)$/m);
	assert.equal(text.match(/^- /gm)?.length, 3, "at most 3 runs");
	assert.ok(text.includes(o.repeats![0].runs[2].id));
	assert.ok(text.endsWith("If a skill or a memory line would prevent this, fix it there. If it needs a change to your instructions, say so in your closing paragraph and Alex will see it."));
	assert.ok(Buffer.byteLength(text) <= 600);
	const worst: Repeat = { key: "err:abcdef12", count: 99, weeks: 4, signature: "‮\u0007".repeat(50), runs: [1, 2, 3].map((i) => ({ id: `01HZX3Q9K4M7N2P5R8T1V6W0Y${i}`, at: "2026-11-09T12:00:00.000+01:00" })) };
	const big = repeatSection([worst], LEGACY_OWNER);
	assert.ok(Buffer.byteLength(big) <= 600, `${Buffer.byteLength(big)}`);
	assert.ok(big.includes("\\u{202E}") && !big.includes("‮"), "hidden characters are shown, not sent");
	assert.equal(repeatSection(undefined, LEGACY_OWNER), "");
	assert.equal(repeatSection([], LEGACY_OWNER), "");
	const digest = reflectDigest(house, "ops", NOW, 4000, [], "", text);
	assert.ok(digest.indexOf("## This keeps happening") < digest.indexOf("## Your week"));
	assert.ok(!reflectDigest(house, "ops", NOW, 4000).includes("This keeps happening"));
});

test("clusters are grouped by signature and sorted by size, each with its newest runs last", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const a = [1, 8, 15].map((d) => run(house, { daysAgo: d, error: `Timeout after ${d}s calling api` }));
	[2, 9, 16, 23].map((d) => run(house, { daysAgo: d, error: `bad json at line ${d}` }));
	const o = score(house);
	assert.deepEqual(o.repeats!.map((r) => r.count), [4, 3]);
	assert.deepEqual(o.repeats![1].runs.map((r) => r.id), [a[2], a[1], a[0]]);
	assert.deepEqual(repeatClusters([], NOW), []);
});
