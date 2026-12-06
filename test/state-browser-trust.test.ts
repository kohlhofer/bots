// What the checker remembers of a form that did not go (src/browser-commits.ts): the commit records' outcome lines and the repeat
// rule across runs, and the run's own memo of sent forms. A scratch house and a stub in the place of the model; no browser.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { FormEntry } from "../src/browser-page.ts";
import { BrowserCards, sendsHash } from "../src/browser-card.ts";
import { appendCommit, isRepeat, markNotSent, readCommits, type Outcome } from "../src/browser-commits.ts";
import { makeJudge, type JudgeEnv, type Judged, type StepMeta } from "../src/browser-judge.ts";
import { RunChecks, type CheckStep } from "../src/browser-check.ts";
import { makeHouse, persona, until } from "./helpers.ts";

const NOW = Date.parse("2026-11-17T15:00:00Z");
type House = ReturnType<typeof makeHouse>;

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
const ALLOW = JSON.stringify({ terms: [{ alex: "two", step: "2", same: true }], run: true, because: "Book a table for two at Tasca", source: "m:M5001" });
const NO = JSON.stringify({ terms: [], run: false, why: "he asked to be asked first" });
const STANDING = JSON.stringify({ terms: [{ alex: "19:00", step: "2", same: true }], run: true, because: "Every Friday book a squash court at Clube X at 19:00", source: "standing" });
const STANDING_BODY = "Every Friday book a squash court at Clube X at 19:00. Tasca runs it at www.tasca.pt.";
const refusal = (j: Judged) => (j.run ? "allowed" : j.sentence);

/** A judge of run r1 that Alex started with "Book a table for two at Tasca", whose checker answers from `answers` in order. */
function judgeOf(answers: string[], over: Partial<JudgeEnv> = {}) {
	const house = makeHouse({ ops: persona("Books things", "", "Every Friday book a squash court at Clube X at 19:00.") });
	write(house, "ops", "M5001", "alex", "Book a table for two at Tasca tonight at 8, name Ana", new Date(NOW - 60_000).toISOString());
	const asked: string[] = [];
	const messages = ["M5001"];
	const env: JudgeEnv = {
		house,
		persona: { id: "ops", body: "" },
		run: () => ({ runId: "r1", messages, steers: [], trusted: true, origin: { from: "alex", hop: 0, quote: "Book a table" } }),
		check: async (ctx) => {
			asked.push(JSON.stringify(ctx));
			return { role: "assistant", content: [{ type: "text", text: answers.shift() ?? NO }], stopReason: "stop" } as never;
		},
		modelReady: () => true,
		model: { id: "model-x", level: "medium" },
		now: () => NOW,
		log: () => {},
		notice: () => {},
		name: (id) => id.toUpperCase(),
		...over,
	};
	return { house, env, judge: makeJudge(env), asked, answers, messages };
}

/** The same, with cards, a clock that is now, and a wait: Alex wrote a message just now, so the run waits on a card for his answer. */
function waitingJudgeOf(answers: string[]) {
	const t = judgeOf(answers, { now: () => Date.now() });
	const cards = new BrowserCards({ house: t.house, boot: "boot-1", now: () => Date.now(), notice: () => {}, emit: () => {}, kick: () => {}, name: (id) => id.toUpperCase(), log: () => {} });
	t.env.cards = cards;
	t.env.cardWaitMs = 5000;
	write(t.house, "ops", "M5009", "alex", "Look at the booking page for me", new Date().toISOString());
	t.messages.push("M5009");
	return { ...t, cards };
}
/** Puts the step to the judge, and sends the card it waits on as he would. */
async function sentOnCard(t: ReturnType<typeof waitingJudgeOf>): Promise<Judged> {
	const p = t.judge.judge(STEP(), META, undefined);
	await until(() => t.cards.list().some((c) => c.state === "waiting"), 2000, "the card");
	const c = t.cards.list().find((x) => x.state === "waiting")!;
	assert.equal(t.cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) }).status, 202);
	return await p;
}

/** A judge of a later run, r2, scheduled, on persona.md's words, on the same house. */
const laterRun = (house: House, answers: string[], now: () => number = () => NOW) =>
	judgeOf(answers, {
		house,
		now,
		persona: { id: "ops", body: STANDING_BODY },
		run: () => ({ runId: "r2", messages: [], steers: [], trusted: false, origin: { from: "bots", via: "schedule" } }),
	});

// ---- the records: a not-sent line says whether anything was pressed ----

const record = (house: House, id: string) => appendCommit(house, { at: new Date(NOW - 3_600_000).toISOString(), persona: "ops", run: "r1", host: "www.tasca.pt", dest: "POST https://www.tasca.pt/bookings", basis: "words", source: "m:M1", id });
const who = { persona: "ops", run: "r2", host: "www.tasca.pt", source: "standing" };

test("isRepeat: a record of a step refused or stale before the press does not block a later run; a stopped one, one marked with no outcome, one with no outcome line, and one also marked stopped do", () => {
	const blocks = (mark: (house: House) => void) => {
		const house = makeHouse({ ops: "" });
		record(house, "R");
		mark(house);
		return isRepeat(readCommits(house), NOW, who) !== undefined;
	};
	assert.equal(blocks((h) => markNotSent(h, "R", "refused")), false, "refused");
	assert.equal(blocks((h) => markNotSent(h, "R", "stale")), false, "stale");
	assert.equal(blocks((h) => markNotSent(h, "R", "stopped")), true, "stopped: it was pressed, and the page's scripts may have sent something");
	assert.equal(blocks((h) => markNotSent(h, "R")), true, "a line with no outcome (an older one) counts as pressed");
	assert.equal(blocks((h) => markNotSent(h, "R", "something new")), true, "an outcome it does not know counts as pressed");
	assert.equal(blocks(() => {}), true, "no outcome line (a crash between the record and the press) is a send");
	assert.equal(blocks((h) => (markNotSent(h, "R", "refused"), markNotSent(h, "R", "stopped"))), true, "a line that says pressed wins over one that says not");
	assert.equal(blocks((h) => markNotSent(h, "other", "refused")), true, "another record's line says nothing of this one");
});

test("readCommits: every not-sent outcome still marks the record not sent, as the cards read it, and only refused and stale mark it never pressed", () => {
	for (const [outcome, neverPressed] of [["refused", true], ["stale", true], ["stopped", undefined], [undefined, undefined]] as const) {
		const house = makeHouse({ ops: "" });
		record(house, "R");
		markNotSent(house, "R", outcome);
		const [r] = readCommits(house);
		assert.deepEqual([r.notSent, r.neverPressed], [true, neverPressed], String(outcome));
	}
	const house = makeHouse({ ops: "" });
	record(house, "R");
	assert.deepEqual([readCommits(house)[0].notSent, readCommits(house)[0].neverPressed], [undefined, undefined]);
	markNotSent(house, "R", "stale");
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(house.runsDir(), "browser", "commits.jsonl"), "utf8").trim().split("\n")[1]), { outcome: "not-sent", id: "R", end: "stale" }, "the outcome is on the line");
});

// ---- across runs, through the judge ----

test("the judge: a later run on persona.md's words is not blocked by a step of an earlier run that was refused or stale, and is blocked by one that was stopped or went", async () => {
	for (const [outcome, sent, blocked] of [["refused", false, false], ["stale", false, false], ["stopped", false, true], ["done", true, true], ["failed", false, true]] as const) {
		const first = judgeOf([STANDING], { persona: { id: "ops", body: STANDING_BODY }, run: () => ({ runId: "r1", messages: [], steers: [], trusted: false, origin: { from: "bots", via: "schedule" } }) });
		const j = await first.judge.judge(STEP(), META, undefined);
		assert.ok(j.run, refusal(j));
		j.commit();
		j.settle(outcome as Outcome, sent);
		const later = await laterRun(first.house, [STANDING]).judge.judge(STEP(), META, undefined);
		if (blocked) assert.match(refusal(later), /done before|already/i, outcome);
		else assert.ok(later.run, `${outcome}: ${refusal(later)}`);
	}
});

test("the judge: a card press of an earlier run that was refused does not block a later run on persona.md's words; one that went does", async () => {
	for (const [outcome, sent, blocked] of [["refused", false, false], ["done", true, true]] as const) {
		const t = waitingJudgeOf([NO]);
		const j = await sentOnCard(t);
		assert.ok(j.run, refusal(j));
		j.commit();
		assert.equal(readCommits(t.house)[0].basis, "card");
		j.settle(outcome as Outcome, sent);
		const later = await laterRun(t.house, [STANDING], () => Date.now()).judge.judge(STEP(), META, undefined);
		if (blocked) assert.ok(!later.run, outcome);
		else assert.ok(later.run, `${outcome}: ${refusal(later)}`);
	}
});

// ---- within a run: the memo of sent forms agrees with the record ----

test("the judge: a form taken on words whose press was refused or stale may be taken again in the same run; one that went or failed is not sent again", async () => {
	for (const [outcome, sent, again] of [["refused", false, true], ["stale", false, true], ["stopped", false, true], ["done", true, false], ["failed", false, false], ["moved", false, false]] as const) {
		const t = judgeOf([ALLOW, ALLOW]);
		const j = await t.judge.judge(STEP(), META, undefined);
		assert.ok(j.run, refusal(j));
		j.commit();
		j.settle(outcome as Outcome, sent);
		const next = await t.judge.judge(STEP(), META, undefined);
		if (again) {
			assert.ok(next.run, `${outcome}: ${refusal(next)}`);
			assert.equal(t.asked.length, 2, `${outcome}: the step was put to the check again`);
		} else {
			assert.match(refusal(next), /already sent in this run/, outcome);
			assert.equal(t.asked.length, 1, `${outcome}: no call, the form went`);
		}
	}
});

test("the judge: a form sent on a card while the run waited, whose press was refused, is asked again in the same run; one that went is not", async () => {
	for (const [outcome, sent, again] of [["refused", false, true], ["done", true, false]] as const) {
		const t = waitingJudgeOf([NO, NO]);
		const j = await sentOnCard(t);
		assert.ok(j.run, refusal(j));
		j.commit();
		j.settle(outcome as Outcome, sent);
		t.env.cardWaitMs = 0;
		const next = await t.judge.judge(STEP(), META, undefined);
		assert.ok(!next.run);
		assert.equal(t.asked.length, again ? 2 : 1, outcome);
		if (!again) assert.equal(t.cards.list().at(-1)!.reason, "repeat");
	}
});

test("the judge: a form that went on words, then went to a card that ended stale or stopped, is still a form sent in this run", async () => {
	for (const outcome of ["stale", "stopped"] as const) {
		const t = waitingJudgeOf([ALLOW, ALLOW]);
		const first = await t.judge.judge(STEP(), META, undefined);
		assert.ok(first.run, refusal(first));
		first.commit();
		first.settle("done", true);
		// The same form again: a repeat card, and he sends it while the run waits.
		const j = await sentOnCard(t);
		assert.ok(j.run, refusal(j));
		assert.equal(t.cards.list().find((c) => c.state === "live")?.reason, "repeat");
		// A stale page is settled before the commit; a stopped form after it.
		if (outcome === "stopped") j.commit();
		j.settle(outcome, false);
		t.env.cardWaitMs = 0;
		const next = await t.judge.judge(STEP(), META, undefined);
		assert.ok(!next.run, `${outcome}: ${refusal(next)}`);
		assert.equal(t.asked.length, 1, `${outcome}: the first send is not forgotten with the press that did not go`);
		assert.equal(t.cards.list().at(-1)!.reason, "repeat");
	}
});

test("RunChecks.forget: with what the memo held before, it is put back; without, the form is forgotten", () => {
	const c = new RunChecks();
	c.took("k", "r", "m:M1", 1);
	c.forget("k");
	assert.equal(c.sentBefore("k"), undefined);
	const was = { rev: "r", by: "m:M1", ms: 1 };
	c.took("k", "r", "card:x", 2);
	c.forget("k", was);
	assert.deepEqual(c.sentBefore("k"), was);
});
