// The commit records across a restart (src/browser-commits.ts): a stopped form may be taken again in its own run, as in one
// process; a judged step reads the records once before the call and once after a words verdict; and a judge does not parse
// records of other runs that the repeat rule can no longer see. Scratch houses and a stub in the place of the checker.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mock, test } from "node:test";
import type { FormEntry } from "../src/browser-page.ts";
import { appendCommit, isRepeat, markNotSent, readCommits, REPEAT_MS, type Commit, type Outcome } from "../src/browser-commits.ts";
import { makeJudge, type JudgeEnv, type Judged, type StepMeta } from "../src/browser-judge.ts";
import { sentKey, type CheckStep } from "../src/browser-check.ts";
import type { House } from "../src/house.ts";
import { makeHouse, persona } from "./helpers.ts";

const NOW = Date.parse("2026-11-17T15:00:00Z");
const DAY = 24 * 60 * 60_000;

function write(house: House, to: string, id: string, from: string, text: string, created: string): void {
	const meta = { id, from, to, thread: "T1", hop: 0, created, kind: "message" } as never;
	house.write(meta, `${text}\n`);
	house.moveToDone({ meta, body: "", path: path.join(house.inbox(to), `${id}.md`) } as never);
}

const STEP = (): CheckStep => ({
	action: "click",
	site: "www.tasca.pt",
	page: "https://www.tasca.pt/reservar",
	control: { role: "button", label: "Reserve", tag: "button", type: "submit" },
	effect: "form",
	form: { method: "POST", to: "https://www.tasca.pt/bookings", into: "this page", note: "unless the page's scripts handle it instead", sends: [{ field: "Party", name: "party", type: "text", value: "2", set_by: "persona" }], hidden: ["csrf"] },
	entered: [{ site: "www.tasca.pt", field: "Party", value: "2" }],
});
const ENTRIES: FormEntry[] = [
	{ name: "party", value: "2", label: "Party", type: "text", hidden: false },
	{ name: "csrf", value: "t0k3n", label: "csrf", type: "hidden", hidden: true },
];
const META: StepMeta = { bindHash: "h", fields: ENTRIES.map((e) => ({ name: e.name, sha: `s-${e.value}`, hidden: e.hidden })), form: "post", entered: true, entries: ENTRIES };
const SENT = sentKey("POST", "https://www.tasca.pt/bookings", META.fields);
const ALLOW = JSON.stringify({ terms: [{ alex: "two", step: "2", same: true }], run: true, because: "Book a table for two at Tasca", source: "m:M5001" });
const READ = JSON.stringify({ run: true, because: "read" });
const STANDING = JSON.stringify({ terms: [{ alex: "19:00", step: "2", same: true }], run: true, because: "Every Friday book a squash court at Clube X at 19:00", source: "standing" });
const STANDING_BODY = "Every Friday book a squash court at Clube X at 19:00. Tasca runs it at www.tasca.pt.";
const refusal = (j: Judged) => (j.run ? "allowed" : j.sentence);
const commitsFile = (house: House) => path.join(house.runsDir(), "browser", "commits.jsonl");

/** Run r1, which Alex started with "Book a table for two at Tasca"; `again()` is a new judge of the same run on the same house, as a restarted process makes. */
function judgeOf(answers: string[], over: Partial<JudgeEnv> = {}) {
	const house = makeHouse({ ops: persona("Books things") });
	write(house, "ops", "M5001", "alex", "Book a table for two at Tasca tonight at 8, name Ana", new Date(NOW - 60_000).toISOString());
	const asked: string[] = [];
	const env: JudgeEnv = {
		house,
		persona: { id: "ops", body: "" },
		run: () => ({ runId: "r1", messages: ["M5001"], steers: [], trusted: true, origin: { from: "alex", hop: 0, quote: "Book a table" } }),
		check: async (ctx) => {
			asked.push(JSON.stringify(ctx));
			return { role: "assistant", content: [{ type: "text", text: answers.shift() ?? ALLOW }], stopReason: "stop" } as never;
		},
		modelReady: () => true,
		model: { id: "model-x", level: "medium" },
		now: () => NOW,
		log: () => {},
		notice: () => {},
		name: (id) => id.toUpperCase(),
		...over,
	};
	return { house, env, asked, judge: makeJudge(env), again: () => makeJudge(env) };
}

/** The first judge takes the form on his words and the press ends with `outcome`; the id of its record. */
async function tookOnce(t: ReturnType<typeof judgeOf>, outcome: Outcome, sent = false): Promise<string> {
	const j = await t.judge.judge(STEP(), META, undefined);
	assert.ok(j.run, refusal(j));
	j.commit();
	j.settle(outcome, sent);
	return readCommits(t.house).at(-1)!.id!;
}

/** A record as the judge writes it, its time first. */
const rec = (house: House, { at, ...over }: Partial<Commit> & { at: string }) => appendCommit(house, { at, persona: "ops", run: "r1", host: "www.tasca.pt", dest: "POST https://www.tasca.pt/bookings", basis: "words", source: "m:M5001", sent: SENT, ...over });

// ---- 1. stopped, across a restart, as in one process ----

test("a new judge of the same run asks again for a form whose step was stopped, and the record still blocks a later run", async () => {
	const t = judgeOf([ALLOW, ALLOW]);
	await tookOnce(t, "stopped");
	const next = await t.again().judge(STEP(), META, undefined);
	assert.ok(next.run, refusal(next));
	assert.equal(t.asked.length, 2, "the step was put to the check again");
	assert.ok(isRepeat(readCommits(t.house), NOW, { persona: "ops", run: "r2", host: "www.tasca.pt", source: "standing" }), "a later run is still blocked by the stopped record");
	// And through the judge of a later run on persona.md's words.
	const later = judgeOf([STANDING], { house: t.house, persona: { id: "ops", body: STANDING_BODY }, run: () => ({ runId: "r2", messages: [], steers: [], trusted: false, origin: { from: "bots", via: "schedule" } }) });
	assert.match(refusal(await later.judge.judge(STEP(), META, undefined)), /done before|already/i);
});

test("a new judge of the same run: a stopped record with another outcome line that says nothing, or an end it does not know, still blocks; one also refused does not", async () => {
	for (const [extra, blocked] of [[undefined, true], ["something new", true], ["refused", false]] as const) {
		const t = judgeOf([ALLOW, ALLOW]);
		const id = await tookOnce(t, "stopped");
		markNotSent(t.house, id, extra);
		const next = await t.again().judge(STEP(), META, undefined);
		const what = String(extra ?? "no end");
		if (blocked) {
			assert.match(refusal(next), /already sent in this run/, what);
			assert.equal(t.asked.length, 1, `${what}: no call`);
		} else {
			assert.ok(next.run, `${what}: ${refusal(next)}`);
			assert.equal(t.asked.length, 2, what);
		}
	}
});

test("a new judge of the same run: a form that went, then went to a card that ended stopped, is still a form sent in this run", async () => {
	const t = judgeOf([ALLOW]);
	rec(t.house, { at: new Date(NOW - 120_000).toISOString(), id: "R1" });
	rec(t.house, { at: new Date(NOW - 60_000).toISOString(), basis: "card", source: "card:browser_X", id: "R2" });
	markNotSent(t.house, "R2", "stopped");
	const next = await t.judge.judge(STEP(), META, undefined);
	assert.match(refusal(next), /already sent in this run/);
	assert.equal(t.asked.length, 0);
});

test("readCommits: didNotGo only when every outcome line says refused, stale or stopped; neverPressed is unchanged", () => {
	for (const [lines, didNotGo, neverPressed] of [
		[["stopped"], true, undefined],
		[["refused"], true, true],
		[["stale", "stopped"], true, undefined],
		[["stopped", undefined], undefined, undefined],
		[["stopped", "done"], undefined, undefined],
		[[], undefined, undefined],
	] as const) {
		const house = makeHouse({ ops: "" });
		rec(house, { at: new Date(NOW).toISOString(), id: "R" });
		for (const l of lines) markNotSent(house, "R", l);
		const [r] = readCommits(house);
		assert.deepEqual([r.didNotGo, r.neverPressed], [didNotGo, neverPressed], JSON.stringify(lines));
	}
});

// ---- 2. how often a judged step reads the records ----

/** Runs `f` and counts the reads of commits.jsonl it makes. */
async function reads(house: House, f: () => Promise<unknown>): Promise<number> {
	const file = commitsFile(house);
	const real = fs.readFileSync;
	let n = 0;
	const m = mock.method(fs, "readFileSync", (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
		if (p === file) n++;
		return (real as (...a: unknown[]) => unknown)(p, ...rest);
	});
	try {
		await f();
	} finally {
		m.mock.restore();
	}
	return n;
}

test("a words form step reads the records once before the call and once after it; one refused by a record of its run reads once with no call; a step that only reads reads none", async () => {
	const t = judgeOf([ALLOW]);
	rec(t.house, { at: new Date(NOW - DAY).toISOString(), run: "r0", source: "m:M0001", id: "R0", sent: "other" });
	let j: Judged | undefined;
	assert.equal(await reads(t.house, async () => (j = await t.judge.judge(STEP(), META, undefined))), 2);
	assert.ok(j!.run, refusal(j!));
	j!.commit();
	j!.settle("done", true);
	const next = t.again();
	assert.equal(await reads(t.house, async () => (j = await next.judge(STEP(), META, undefined))), 1);
	assert.match(refusal(j!), /already sent in this run/);
	assert.equal(t.asked.length, 1);
	const r = judgeOf([READ]);
	rec(r.house, { at: new Date(NOW - DAY).toISOString(), run: "r0", id: "R0" });
	assert.equal(await reads(r.house, async () => (j = await r.judge.judge({ ...STEP(), effect: "unknown", form: undefined, entered: [] }, { ...META, form: undefined, entered: false }, undefined))), 0);
	assert.ok(j!.run, refusal(j!));
});

test("the records unreadable before the call refuse a form step with no call; unreadable after it, the step is still refused", async () => {
	const t = judgeOf([ALLOW]);
	fs.mkdirSync(commitsFile(t.house), { recursive: true });
	assert.match(refusal(await t.judge.judge(STEP(), META, undefined)), /^Not done: the record of this step could not be kept/);
	assert.equal(t.asked.length, 0);
	let late!: ReturnType<typeof judgeOf>;
	late = judgeOf([], {
		check: async () => {
			fs.mkdirSync(commitsFile(late.house), { recursive: true });
			return { role: "assistant", content: [{ type: "text", text: ALLOW }], stopReason: "stop" } as never;
		},
	});
	assert.match(refusal(await late.judge.judge(STEP(), META, undefined)), /^Not done: the record of this step could not be kept/);
});

// ---- 3. old records of other runs are not parsed ----

test("readCommits with a cutoff: an old record of another run is skipped, one of this run is kept however old, and the whole read is unchanged", () => {
	const house = makeHouse({ ops: "" });
	const since = NOW - REPEAT_MS - DAY;
	rec(house, { at: new Date(NOW - 8 * DAY).toISOString(), run: "r0", id: "OLD" });
	markNotSent(house, "OLD", "refused");
	rec(house, { at: new Date(NOW - 30 * DAY).toISOString(), run: "r1", id: "MINE" });
	rec(house, { at: new Date(NOW - 2 * DAY).toISOString(), run: "r0", id: "NEW" });
	markNotSent(house, "NEW", "refused");
	// A line of another shape is parsed whatever its time.
	fs.appendFileSync(commitsFile(house), `${JSON.stringify({ at: new Date(NOW - 9 * DAY).toISOString(), persona: "ops", run: "r0", host: "www.tasca.pt", dest: "d", basis: "words", source: "s", id: "SPACED" }).replace('"at":', '"at": ')}\n`);
	const kept = readCommits(house, { since, run: "r1" });
	assert.deepEqual(kept.map((r) => r.id), ["MINE", "NEW", "SPACED"]);
	assert.equal(kept.find((r) => r.id === "NEW")!.neverPressed, true, "an outcome line is read whatever is skipped");
	assert.deepEqual(readCommits(house).map((r) => r.id), ["OLD", "MINE", "NEW", "SPACED"], "the whole read, as the cards use it, is unchanged");
});

test("a judge: a record of this run 30 days old still sends the form to a repeat card; one of an earlier run just inside 6 days still blocks", async () => {
	const t = judgeOf([ALLOW]);
	rec(t.house, { at: new Date(NOW - 30 * DAY).toISOString(), id: "R1" });
	assert.match(refusal(await t.judge.judge(STEP(), META, undefined)), /already sent in this run/);
	assert.equal(t.asked.length, 0);
	const later = judgeOf([STANDING], { persona: { id: "ops", body: STANDING_BODY }, run: () => ({ runId: "r2", messages: [], steers: [], trusted: false, origin: { from: "bots", via: "schedule" } }) });
	rec(later.house, { at: new Date(NOW - REPEAT_MS + 60_000).toISOString(), run: "r0", id: "R0" });
	assert.match(refusal(await later.judge.judge(STEP(), META, undefined)), /done before|already/i);
	assert.equal(later.asked.length, 1);
});
