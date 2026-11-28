// A persona's record of problems and attempts (src/problems.ts, src/tools/problems.ts): the lines, the matching of a
// problem, the save tools that write it and never refuse a save over it, and exactly once across a crash.
import assert from "node:assert/strict";
import { LEGACY_OWNER } from "../src/owner.ts";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { appendFeedback, type FeedbackLine } from "../src/feedback.ts";
import { appendRecord, backByName, checkFields, cleanField, evidenceByRead, foldProblems, highestAttempt, highestProblem, MAX_FIELD, planAttempt, problemsBrief, problemsFile, problemsJson, problemsSection, quietSince, readRecord, SECTION_BYTES, type AttemptChange, type Line, type ProblemView } from "../src/problems.ts";
import type { ProbationRow } from "../src/probation.ts";
import { logSkillUse, parseSkill, readChanges, renderSkill } from "../src/skills.ts";
import { problemTools, recordAttempt } from "../src/tools/problems.ts";
import { setupJson } from "../src/web.ts";
import { callTools, makeHouse, message, openRuntime, persona, sleep, until } from "./helpers.ts";

const lines = (house: ReturnType<typeof makeHouse>) => readRecord(house, "ops");
const raw = (house: ReturnType<typeof makeHouse>) => {
	try {
		return fs.readFileSync(problemsFile(house, "ops"), "utf8");
	} catch {
		return "";
	}
};
const save = (extra: Record<string, string> = {}, content = "1. Read work/feeds\n") => ["bots_skill_save", { name: "digest", summary: "Build the digest", content, ...extra }] as [string, Record<string, string>];
const change: AttemptChange = { tool: "bots_remember", line: "x" };

test("cleanField: one line, hidden characters stripped, cut at a word boundary at 300 characters", () => {
	assert.equal(cleanField("  a \n\t b‮ c​ "), "a b c");
	assert.equal(cleanField(undefined), "");
	const long = `${"word ".repeat(80)}`;
	const cut = cleanField(long);
	assert.ok([...cut].length <= MAX_FIELD && cut.endsWith("word"), cut.slice(-20));
	assert.equal([...cleanField("x".repeat(500))].length, MAX_FIELD, "no space near: cut at the limit");
});

test("checkFields: none, all three, half given, a named problem that exists or not, the same words", () => {
	const none: ProblemView[] = [];
	const views: ProblemView[] = [
		{ id: "p1", text: "The digest left out weekend items", at: "", model: "m", attempts: [], state: "waiting", updated: "" },
		{ id: "p3", text: "Replies were long", at: "", model: "m", attempts: [], state: "waiting", updated: "" },
	];
	assert.deepEqual(checkFields(none, {}, true), { none: true });
	assert.deepEqual(checkFields(none, { problem: " ", why: "", expect: undefined }, true), { none: true });
	assert.deepEqual(checkFields(views, { problem: "new thing", why: "w", expect: "e" }, true), { ref: { text: "new thing" }, why: "w", expect: "e" });
	assert.deepEqual(checkFields(views, { problem: "p3", why: "w", expect: "e" }, true), { ref: { id: "p3" }, why: "w", expect: "e" });
	assert.deepEqual(checkFields(views, { problem: "P1: still missing weekends", why: "w", expect: "e" }, true), { ref: { id: "p1" }, why: "w", expect: "e" });
	assert.deepEqual(checkFields(views, { problem: "the digest  LEFT out weekend items", why: "w", expect: "e" }, true), { ref: { id: "p1" }, why: "w", expect: "e" });
	assert.deepEqual(checkFields(views, { problem: "p30x is a word", why: "w", expect: "e" }, true), { ref: { text: "p30x is a word" }, why: "w", expect: "e" }, "p30x is not an id");
	const half = checkFields(views, { problem: "x", why: "w" }, true);
	assert.deepEqual(half, { error: "Not recorded as a problem: give problem, why and expect together. Save the same text again with all three to record it." });
	assert.deepEqual(checkFields(views, { why: "w" }, false), { error: "Not recorded as a problem: give problem, why and expect together." });
	assert.deepEqual(checkFields(views, { problem: "p9", why: "w", expect: "e" }, true), {
		error: "Not recorded as a problem: you have no problem p9. Yours: p1, p3. Save the same text again with one of these, or the problem in words.",
	});
	assert.deepEqual(checkFields(none, { problem: "p2: x", why: "w", expect: "e" }, false), { error: "Not recorded as a problem: you have no problem p2. You have none yet." });
});

test("planAttempt: the next free ids; a new problem adds its line; an existing one counts its attempts", () => {
	const at = "2026-11-20T10:00:00.000Z";
	const first = planAttempt([], { ref: { text: "t" }, why: "w", expect: "e", change, at, run: "R1", model: "m" });
	assert.deepEqual(first.lines.map((l) => l.id), ["p1", "p1.1"]);
	assert.equal(first.isNew, true);
	const views = foldProblems(first.lines);
	const second = planAttempt(views, { ref: { id: "p1" }, why: "w", expect: "e", change, at, model: "m" });
	assert.deepEqual(second.lines.map((l) => l.id), ["p1.2"]);
	assert.equal(second.n, 2);
	const third = planAttempt(foldProblems([...first.lines, ...second.lines]), { ref: { text: "other" }, why: "w", expect: "e", change, at, model: "m" });
	assert.deepEqual(third.lines.map((l) => l.id), ["p2", "p2.1"]);
	assert.ok(!("run" in third.lines[0]), "no run, no key");
});

test("the reader skips a broken line, another v, an unknown type, and keeps the first line of an id; append skips an id already there, and p1 is not p1.1", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const good = (id: string, extra = "") => `{"v":1,"type":"problem","id":"${id}","at":"2026-11-20T10:00:00.000Z","text":"t${extra}","model":"m"}`;
	fs.writeFileSync(problemsFile(house, "ops"), [good("p1"), "{not json", `{"v":2,"type":"problem","id":"p7","at":"a","text":"t","model":"m"}`, `{"v":1,"type":"future","id":"p8","at":"a","model":"m"}`, good("p1", " again"), good("p2")].join("\n") + "\n");
	assert.deepEqual(lines(house).map((l) => [l.id, (l as { text: string }).text]), [["p1", "t"], ["p2", "t"]]);
	const wrote = appendRecord(house, "ops", [
		{ v: 1, type: "attempt", id: "p1.1", problem: "p1", at: "a", model: "m", change, why: "w", expect: "e" },
		{ v: 1, type: "problem", id: "p1", at: "a", text: "dup", model: "m" },
	]);
	assert.deepEqual(wrote.map((l) => l.id), ["p1.1"], "p1.1 is new although p1 is there; p1 is not written twice");
	assert.deepEqual(appendRecord(house, "ops", wrote), [], "the same line again writes nothing");
	assert.deepEqual(lines(house).map((l) => l.id), ["p1", "p2", "p1.1"]);
});

test("a fix saved after a correction is recorded with its problem, why, expectation, model and change; a plain save records nothing", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const r = await callTools(house, "ops", [
		["bots_skill_save", { name: "digest", summary: "Build the digest", content: "1. Read work/feeds\n", problem: "The digest left out weekend items", why: "Step 1 skipped the weekend folder", expect: "Monday's digest has Saturday and Sunday" }],
		["bots_remember", { note: "Weekend feeds are in work/feeds/weekend", problem: "p1: still missing", why: "The folder moved", expect: "Weekend items appear" }],
		["bots_skill_save", { name: "other", summary: "Other", content: "x\n" }],
		["bots_remember", { note: "A plain note" }],
	]);
	assert.match(r[0].text, /^Saved skill digest \(created\)\. Your skills list in the system prompt shows it from the next summary or session; bots_skill_read reads it now\. Recorded as problem p1, attempt 1\.$/);
	assert.equal(r[1].text, "Saved to memory. Recorded under problem p1, attempt 2.");
	assert.match(r[2].text, /^Saved skill other \(created\)\. [^R]*now\.$/, "no suffix without fields");
	assert.equal(r[3].text, "Saved to memory.");
	const l = lines(house);
	assert.deepEqual(l.map((x) => x.id), ["p1", "p1.1", "p1.2"]);
	const [p, a1, a2] = l as [Extract<(typeof l)[0], { type: "problem" }>, Extract<(typeof l)[0], { type: "attempt" }>, Extract<(typeof l)[0], { type: "attempt" }>];
	assert.equal(p.text, "The digest left out weekend items");
	assert.ok(p.run && p.model && p.at);
	assert.deepEqual([a1.why, a1.expect, a1.model, a1.run], ["Step 1 skipped the weekend folder", "Monday's digest has Saturday and Sunday", p.model, p.run]);
	const log = readChanges(house).filter((c) => c.name === "digest");
	assert.deepEqual(a1.change, { tool: "bots_skill_save", skill: "digest", action: "created", ref: log[0].id });
	assert.deepEqual(a2.change, { tool: "bots_remember", line: "Weekend feeds are in work/feeds/weekend" });
	const skill = fs.readFileSync(path.join(house.personaDir("ops"), "skills", "digest.md"), "utf8");
	assert.equal(skill, renderSkill("Build the digest", "1. Read work/feeds\n"), "the skill file carries nothing of the record");
	assert.equal(parseSkill(skill).summary, "Build the digest");
	assert.ok(!fs.readFileSync(path.join(house.personaDir("ops"), "memory.md"), "utf8").includes("problem"));
});

test("the fields are never a reason to refuse: the save goes through, nothing is recorded, and the result says why", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const r = await callTools(house, "ops", [
		save({ problem: "something" }),
		save({ why: "w", expect: "e" }, "2. Send it\n"),
		["bots_skill_save", { name: "s3", summary: "s", content: "c\n", problem: "p9", why: "w", expect: "e" }],
		["bots_remember", { note: "half", problem: "x", expect: "e" }],
		["bots_remember", { note: "unknown", problem: "p4", why: "w", expect: "e" }],
	]);
	assert.match(r[0].text, /^Saved skill digest \(created\)\..* Not recorded as a problem: give problem, why and expect together\. Save the same text again with all three to record it\.$/);
	assert.match(r[1].text, /^Saved skill digest \(updated\)\..* Not recorded as a problem: give problem, why and expect together\. Save the same text again/);
	assert.match(r[2].text, /^Saved skill s3 \(created\)\..* Not recorded as a problem: you have no problem p9\. You have none yet\. Save the same text again with the problem in words\.$/);
	assert.equal(r[3].text, "Saved to memory. Not recorded as a problem: give problem, why and expect together.");
	assert.equal(r[4].text, "Saved to memory. Not recorded as a problem: you have no problem p4. You have none yet.");
	assert.equal(raw(house), "", "no record file");
	assert.ok(fs.existsSync(path.join(house.personaDir("ops"), "skills", "s3.md")));
	assert.match(fs.readFileSync(path.join(house.personaDir("ops"), "memory.md"), "utf8"), /half\n.*unknown\n/s);
});

test("a long field is cut at 300 characters and hidden characters are stripped, not refused", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const r = await callTools(house, "ops", [save({ problem: `${"long ".repeat(100)}end`, why: "w‮x\nnext", expect: "e".repeat(400) })]);
	assert.match(r[0].text, /Recorded as problem p1, attempt 1\.$/);
	const [p, a] = lines(house) as unknown as [{ text: string }, { why: string; expect: string }];
	assert.ok([...p.text].length <= MAX_FIELD && p.text.endsWith("long"));
	assert.equal(a.why, "wx next");
	assert.equal([...a.expect].length, MAX_FIELD);
});

test("the same problem in words or as 'p1: ...' joins p1; new words get the next id", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const f = (problem: string) => ({ problem, why: "w", expect: "e" });
	const r = await callTools(house, "ops", [
		save(f("Replies were too long"), "a\n"),
		save(f("replies were  TOO long"), "b\n"),
		save(f("p1: came back"), "c\n"),
		save(f("A different thing"), "d\n"),
		save(f("p2"), "e\n"),
	]);
	assert.deepEqual(r.map((x) => x.text.replace(/^.*(Recorded [^.]*\.)$/, "$1")), ["Recorded as problem p1, attempt 1.", "Recorded under problem p1, attempt 2.", "Recorded under problem p1, attempt 3.", "Recorded as problem p2, attempt 1.", "Recorded under problem p2, attempt 2."]);
	assert.deepEqual(foldProblems(lines(house)).map((v) => [v.id, v.attempts.length]), [["p1", 3], ["p2", 2]]);
});

test("a save of the same text records an attempt only as the re-send of a save that recorded nothing, once", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const all = { problem: "Digest missed weekends", why: "w", expect: "e" };
	let r = await callTools(house, "ops", [save({ problem: "half" }), save(all), save(all)]);
	assert.match(r[0].text, /^Saved skill digest \(created\)\..*Not recorded as a problem/);
	assert.equal(r[1].text, "Skill digest is unchanged. Recorded as problem p1, attempt 1.");
	assert.equal(r[2].text, "Skill digest is unchanged. Nothing recorded: the skill did not change.");
	const a = lines(house)[1] as unknown as { change: AttemptChange };
	assert.deepEqual(a.change, { tool: "bots_skill_save", skill: "digest", action: "unchanged", ref: readChanges(house)[0].id });
	// Another run: the text is the same as the file and this run saved nothing, so there is nothing to record.
	r = await callTools(house, "ops", [save(all), save()]);
	assert.equal(r[0].text, "Skill digest is unchanged. Nothing recorded: the skill did not change.");
	assert.equal(r[1].text, "Skill digest is unchanged.", "no fields: the old sentence, byte for byte");
	assert.equal(lines(house).length, 2);
});

test("a save refused at the 30 skills records nothing", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const dir = path.join(house.personaDir("ops"), "skills");
	fs.mkdirSync(dir, { recursive: true });
	for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(dir, `s${i}.md`), renderSkill(`skill ${i}`, "x"));
	const r = await callTools(house, "ops", [save({ problem: "p", why: "w", expect: "e" })]);
	assert.match(r[0].text, /^Not saved: you have 30 skills/);
	assert.equal(raw(house), "");
});

test("the record only grows: each snapshot of the file is a prefix of the next", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const snaps: string[] = [raw(house)];
	const steps: Record<string, string>[] = [{ problem: "One", why: "w", expect: "e" }, {}, { problem: "p1", why: "w2", expect: "e2" }, { problem: "Two", why: "w", expect: "e" }];
	for (const [i, extra] of steps.entries()) {
		await callTools(house, "ops", [save(extra, `v${i}\n`)]);
		snaps.push(raw(house));
	}
	await callTools(house, "ops", [["bots_skill_delete", { name: "digest" }]]);
	snaps.push(raw(house));
	for (let i = 1; i < snaps.length; i++) assert.ok(snaps[i].startsWith(snaps[i - 1]), `snapshot ${i} extends ${i - 1}`);
	assert.deepEqual(lines(house).map((l) => l.id), ["p1", "p1.1", "p1.2", "p2", "p2.1"], "a deleted skill keeps its record");
});

test("a rerun after a crash records the attempt once", async () => {
	process.env.BOTS_TEST_SKILL_PAUSE = "30";
	const house = makeHouse({ ops: persona("Ops.") });
	message(house, "ops", "save it");
	const args = { name: "routine", summary: "s", content: "steps\n", problem: "It forgot", why: "w", expect: "e" };
	const { rt } = await openRuntime(house, [async () => fauxAssistantMessage([fauxToolCall("bots_skill_save", args)], { stopReason: "toolUse" })]);
	rt.start();
	await until(() => lines(house).length === 2, 10_000, "the record");
	await sleep(50);
	await rt.close(); // as a crash: written, logged and recorded, the result never committed
	delete process.env.BOTS_TEST_SKILL_PAUSE;
	let result: string | undefined;
	const { rt: rt2 } = await openRuntime(house, [
		async (ctx) => {
			const m = ctx.messages.filter((x) => x.role === "toolResult").at(-1) as unknown as { content: { text?: string }[] };
			result = m.content.map((c) => c.text ?? "").join("");
			return fauxAssistantMessage([fauxText("done")]);
		},
	]);
	rt2.start();
	await until(() => result !== undefined, 10_000, "the rerun's result");
	await until(() => rt2.active.size === 0, 10_000, "the run to end");
	await rt2.close();
	assert.match(result!, /Recorded as problem p1, attempt 1\.$/, "the rerun reports what the first attempt recorded");
	assert.deepEqual(lines(house).map((l) => l.id), ["p1", "p1.1"], "one problem, one attempt");
	assert.equal(raw(house).trim().split("\n").length, 2, "and two lines in the file, not four");
});

test("problem.changed is emitted with the problem and the kinds of line written, and the model is the runtime's", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	message(house, "ops", "go");
	const { rt } = await openRuntime(house, [
		async () => fauxAssistantMessage([fauxToolCall("bots_remember", { note: "n", problem: "A thing", why: "w", expect: "e" })], { stopReason: "toolUse" }),
		async () => fauxAssistantMessage([fauxText("done")]),
	]);
	const events: unknown[] = [];
	rt.bus.subscribe((e) => e.type === "problem.changed" && events.push([e.persona, e.data]));
	rt.start();
	await until(() => rt.active.size === 0 && lines(house).length === 2, 10_000, "the record");
	await rt.close();
	assert.deepEqual(events, [["ops", { problem: "p1", kinds: ["problem", "attempt"] }]]);
	assert.equal((lines(house)[0] as { model: string }).model, "faux-1");
});

// ---- came back, the outcome tool and the Not right run's brief ----

const DAY = 86_400_000;
const iso = (ago: number) => new Date(Date.now() - ago).toISOString();
const attempt = (id: string, problem: string, at: string, over: Partial<{ run: string; change: AttemptChange }> = {}): Line => ({
	v: 1, type: "attempt", id, problem, at, run: over.run ?? "RUN-A", model: "m", change: over.change ?? { tool: "bots_skill_save", skill: "digest", action: "created", ref: "skill_1" }, why: "w", expect: "e",
});
const prob = (id: string, text: string, at: string): Line => ({ v: 1, type: "problem", id, at, text, run: "RUN-A", model: "m" });
const stamp = { at: "2026-11-25T10:00:00.000Z", run: "RUN-NOW", model: "m" };

test("foldProblems: an outcome is attached to its attempt, and the state is the last attempt's last outcome", () => {
	const l: Line[] = [
		prob("p1", "t", "2026-11-20T10:00:00.000Z"),
		attempt("p1.1", "p1", "2026-11-20T10:00:00.000Z"),
		{ v: 1, type: "outcome", id: "o1", problem: "p1", attempt: "p1.1", at: "2026-11-22T10:00:00.000Z", model: "m", result: "did not help", by: "ops", seen: "s" },
		{ v: 1, type: "outcome", id: "o2", problem: "p1", attempt: "nope", at: "2026-11-23T10:00:00.000Z", model: "m", result: "helped", by: "ops", seen: "s" },
	];
	let [v] = foldProblems(l);
	assert.equal(v.state, "did not help");
	assert.equal(v.attempts[0].outcomes.length, 1, "an outcome of an unknown attempt is left out");
	assert.equal(v.updated, "2026-11-22T10:00:00.000Z");
	[v] = foldProblems([...l, attempt("p1.2", "p1", "2026-11-24T10:00:00.000Z", { change: { tool: "bots_remember", line: "x" } })]);
	assert.equal(v.state, "waiting", "a new attempt is waiting again");
});

test("evidenceByRead: a later reply by a run that read the skill between the attempt and the reply; never an older reply, the same run, an earlier or later read, another skill or a line with no run", () => {
	const views = foldProblems([prob("p1", "t", "2026-11-20T10:00:00.000Z"), attempt("p1.1", "p1", "2026-11-20T10:00:00.000Z")]);
	const read = (run: string, at: string, name = "digest") => ({ run, name, at: Date.parse(at) });
	const later = { message: "R1", run: "RUN-X", reply_at: "2026-11-22T10:00:00.000Z" };
	const marks = evidenceByRead(views, [later], [read("RUN-X", "2026-11-22T09:00:00.000Z")], stamp, LEGACY_OWNER);
	assert.deepEqual(marks.map((m) => [m.line.id, m.line.result, m.line.by, m.line.attempt, m.line.run]), [["late_p1.1_R1", "later not right", "bots", "p1.1", "RUN-NOW"]]);
	assert.equal(marks[0].line.seen, "Alex marked a later reply Not right; the run that wrote it had read the skill digest.");
	assert.deepEqual(evidenceByRead(views, [{ ...later, reply_at: "2026-11-19T10:00:00.000Z" }], [read("RUN-X", "2026-11-22T09:00:00.000Z")], stamp, LEGACY_OWNER), [], "a reply older than the attempt");
	assert.deepEqual(evidenceByRead(views, [{ ...later, run: "RUN-A" }], [read("RUN-A", "2026-11-22T09:00:00.000Z")], stamp, LEGACY_OWNER), [], "the run that made the attempt");
	assert.deepEqual(evidenceByRead(views, [later], [read("RUN-X", "2026-11-19T09:00:00.000Z")], stamp, LEGACY_OWNER), [], "a read before the attempt saw the old text");
	assert.deepEqual(evidenceByRead(views, [later], [read("RUN-X", "2026-11-22T11:00:00.000Z")], stamp, LEGACY_OWNER), [], "a read after the reply cannot have shaped it");
	assert.deepEqual(evidenceByRead(views, [later], [read("RUN-X", "2026-11-22T09:00:00.000Z", "other")], stamp, LEGACY_OWNER), [], "another skill");
	assert.deepEqual(evidenceByRead(views, [{ message: "R1", reply_at: later.reply_at }], [read("RUN-X", "2026-11-22T09:00:00.000Z")], stamp, LEGACY_OWNER), [], "no run on the line: it cannot be joined");
	const twice = evidenceByRead(views, [later, { ...later }], [read("RUN-X", "2026-11-22T09:00:00.000Z")], stamp, LEGACY_OWNER);
	assert.equal(new Set(twice.map((m) => m.line.id)).size, 1, "a second Not right on the same reply has the same id");
	// Only the newest attempt on the skill made before the reply; the cross-problem case: two problems in one skill, each newest attempt gets one line, no state changes.
	const l: Line[] = [
		prob("p1", "one", "2026-11-20T10:00:00.000Z"), attempt("p1.1", "p1", "2026-11-20T10:00:00.000Z"), attempt("p1.2", "p1", "2026-11-21T10:00:00.000Z"),
		prob("p2", "two", "2026-11-20T11:00:00.000Z"), attempt("p2.1", "p2", "2026-11-20T11:00:00.000Z"),
	];
	const both = evidenceByRead(foldProblems(l), [later], [read("RUN-X", "2026-11-22T09:00:00.000Z")], stamp, LEGACY_OWNER);
	assert.deepEqual(both.map((m) => m.line.attempt), ["p1.2", "p2.1"]);
	const folded = foldProblems([...l, ...both.map((m) => m.line)]);
	assert.deepEqual(folded.map((v) => v.state), ["waiting", "waiting"], "evidence changes no state");
	assert.deepEqual(folded.map((v) => v.attempts.map((a) => a.outcomes.length)), [[0, 1], [1]]);
	// By name: the newest attempt the reply is later than, made in another run.
	const two = foldProblems([prob("p1", "t", "2026-11-20T10:00:00.000Z"), attempt("p1.1", "p1", "2026-11-20T10:00:00.000Z"), attempt("p1.2", "p1", "2026-11-23T10:00:00.000Z")]);
	assert.deepEqual(backByName(two[0], [later], stamp, LEGACY_OWNER).map((m) => [m.attempt.id, m.line.id, m.line.result]), [["p1.1", "back_p1.1_R1", "came back"]], "p1.2 was made after the reply");
	assert.deepEqual(backByName(two[0], [{ ...later, reply_at: "2026-11-24T10:00:00.000Z" }], stamp, LEGACY_OWNER).map((m) => m.attempt.id), ["p1.2"]);
	assert.deepEqual(backByName(two[0], [{ ...later, reply_at: "2026-11-19T10:00:00.000Z" }], stamp, LEGACY_OWNER), []);
	assert.deepEqual(backByName(two[0], [{ ...later, reply_at: "2026-11-24T10:00:00.000Z" }], { ...stamp, run: "RUN-A" }, LEGACY_OWNER), [], "every attempt is from this run");
});

test("problemsBrief: nothing for no problem; unresolved first, newest first, what the last attempt changed; capped with a count", () => {
	assert.equal(problemsBrief([]), "");
	const l: Line[] = [
		prob("p1", "Sent long replies", "2026-11-01T10:00:00.000Z"),
		attempt("p1.1", "p1", "2026-11-01T10:00:00.000Z", { change: { tool: "bots_remember", line: "short" } }),
		{ v: 1, type: "outcome", id: "o1", problem: "p1", attempt: "p1.1", at: "2026-11-09T10:00:00.000Z", model: "m", result: "helped", by: "ops", seen: "s" },
		prob("p2", "The digest left out weekend items", "2026-11-05T10:00:00.000Z"),
		attempt("p2.1", "p2", "2026-11-05T10:00:00.000Z"),
		{ v: 1, type: "outcome", id: "o2", problem: "p2", attempt: "p2.1", at: "2026-11-12T10:00:00.000Z", model: "m", result: "came back", by: "bots", seen: "s" },
		prob("p3", "Wrong timezone", "2026-11-03T10:00:00.000Z"),
		attempt("p3.1", "p3", "2026-11-03T10:00:00.000Z", { change: { tool: "bots_skill_save", skill: "tz", action: "updated" } }),
	];
	const b = problemsBrief(foldProblems(l));
	assert.match(b, /^## Your problems\n\nWhat you recorded after earlier corrections \(your words, quoted\)\. If this correction is one of these coming back, give its id as problem\.\n\n> p2 — The digest left out weekend items \(came back; last change: skill digest, Nov 5\)\n> p3 — Wrong timezone \(waiting to see; last change: skill tz, Nov 3\)\n> p1 — Sent long replies \(helped; last change: a memory line, Nov 1\)$/);
	const many = Array.from({ length: 30 }, (_, i) => [prob(`p${i + 1}`, `${"word ".repeat(55)}${i}`, "2026-11-01T10:00:00.000Z"), attempt(`p${i + 1}.1`, `p${i + 1}`, "2026-11-01T10:00:00.000Z")]).flat();
	const cut = problemsBrief(foldProblems(many));
	assert.ok(Buffer.byteLength(cut) <= SECTION_BYTES, `${Buffer.byteLength(cut)} bytes`);
	assert.match(cut, /\n\n\[\d+ more not shown\]$/);
});

test("bots_problem_outcome records helped and did not help on the last attempt; refusals write nothing; a change made in this run is too early", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	appendRecord(house, "ops", [prob("p1", "Digest missed weekends", iso(5 * DAY)), attempt("p1.1", "p1", iso(5 * DAY)), prob("p2", "Long replies", iso(4 * DAY)), attempt("p2.1", "p2", iso(4 * DAY), { change: { tool: "bots_remember", line: "x" } })]);
	const before = raw(house);
	const out = (o: Record<string, string>): [string, Record<string, string>] => ["bots_problem_outcome", o];
	let r = await callTools(house, "ops", [out({ problem: "p9", result: "helped", seen: "x" }), out({ problem: "p1", result: "helped", seen: "  " }), out({ problem: "p1", result: "helped", seen: "Weekend items came and Alex said nothing." })]);
	assert.equal(r[0].text, "Not recorded: you have no problem p9. Yours: p1, p2.");
	assert.equal(r[1].text, "Not recorded: seen is empty; say what you saw.");
	assert.equal(r[2].text, "Recorded for p1, attempt 1: helped.");
	r = await callTools(house, "ops", [out({ problem: "P2", result: "did not help", seen: `${"long ".repeat(100)}end` })]);
	assert.equal(r[0].text, 'Recorded for p2, attempt 1: did not help. It stays open: when you know what to change, save the fix with problem: "p2".');
	const folded = foldProblems(lines(house));
	assert.deepEqual(folded.map((v) => [v.id, v.state]), [["p1", "helped"], ["p2", "did not help"]]);
	const o = folded[1].attempts[0].outcomes[0];
	assert.deepEqual([o.by, o.model], ["ops", "faux-1"]);
	assert.ok([...o.seen].length <= MAX_FIELD);
	assert.ok(raw(house).startsWith(before), "only appended");
	// This run's own change is too early to judge; the next problem's first save is.
	r = await callTools(house, "ops", [save({ problem: "p1", why: "w", expect: "e" }, "z\n"), ["bots_problem_outcome", { problem: "p1", result: "helped", seen: "x" }]]);
	assert.equal(r[1].text, "Not recorded: you made that change in this run; it is too early to tell.");
	assert.equal(foldProblems(lines(house))[0].state, "waiting");
	const none = makeHouse({ ops: persona("Ops.") });
	assert.equal((await callTools(none, "ops", [out({ problem: "p1", result: "helped", seen: "x" })]))[0].text, "Not recorded: you have no problems yet.");
	assert.equal(fs.existsSync(problemsFile(none, "ops")), false);
});

/** A Not right of Alex's on a reply: the feedback message in ops's inbox and its line in feedback.jsonl, as the web page writes them. */
function notRight(house: ReturnType<typeof makeHouse>, reply: string, replyAt: string, over: Partial<FeedbackLine> = {}): string {
	const fid = message(house, "ops", `Not right: your message ${reply}\n\n> The digest was short.`, "alex", { kind: "feedback", thread: "T1" });
	appendFeedback(house, { at: new Date().toISOString(), persona: "ops", message: reply, thread: "T1", verdict: "wrong", excerpt: "The digest was short.", feedback: fid, reply_at: replyAt, ...over });
	return fid;
}

test("a Not right on a reply written by a run that read the changed skill adds evidence to the attempt before the brief, changes no state and is not in the brief; once for two Not rights on one reply; an older reply marks nothing", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	appendRecord(house, "ops", [prob("p1", "Digest missed weekends", iso(5 * DAY)), attempt("p1.1", "p1", iso(5 * DAY))]);
	logSkillUse(house, { at: iso(DAY + 1000), persona: "ops", name: "digest", run: "RUN-X" });
	logSkillUse(house, { at: iso(6 * DAY), persona: "ops", name: "digest", run: "RUN-OLD" });
	notRight(house, "REPLY1", iso(DAY), { run: "RUN-X" });
	notRight(house, "REPLY1", iso(DAY), { run: "RUN-X" }); // a second click on the same reply
	notRight(house, "REPLY2", iso(6 * DAY), { run: "RUN-OLD" }); // written before the attempt
	const prompts: string[] = [];
	const { rt } = await openRuntime(house, [async (ctx) => (prompts.push(JSON.stringify(ctx.messages.at(-1))), fauxAssistantMessage([fauxText("ok")]))]);
	rt.start();
	await until(() => prompts.length === 1 && rt.active.size === 0, 10_000, "the run");
	await rt.close();
	const marks = lines(house).filter((l) => l.type === "outcome") as { id: string; result: string; by: string }[];
	assert.deepEqual(marks.map((m) => [m.id, m.result, m.by]), [["late_p1.1_REPLY1", "later not right", "bots"]]);
	assert.equal(prompts[0].split("## Your problems").length, 2, "one brief for three Not rights");
	assert.match(prompts[0], /p1 — Digest missed weekends \(waiting to see; last change: skill digest, /);
	assert.doesNotMatch(prompts[0], /later not right|came back|marked a later reply/, "the brief carries no evidence that could steer matching");
});

test("a fix that names the problem marks its attempt came back, once; a save with no Not right in the run marks nothing", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	appendRecord(house, "ops", [prob("p1", "Replies too long", iso(5 * DAY)), attempt("p1.1", "p1", iso(5 * DAY), { change: { tool: "bots_remember", line: "short" } })]);
	notRight(house, "REPLY1", iso(DAY)); // no run on the line: only the persona's naming can mark it
	const fix = (note: string) => fauxToolCall("bots_remember", { note, problem: "p1", why: "w", expect: "e" }, { id: note });
	const results: string[] = [];
	const { rt } = await openRuntime(house, [
		async () => fauxAssistantMessage([fix("one"), fix("two")], { stopReason: "toolUse" }),
		async (ctx) => {
			for (const m of ctx.messages.slice(ctx.messages.findLastIndex((x) => x.role === "assistant") + 1)) results.push(JSON.stringify((m as { content: unknown }).content));
			return fauxAssistantMessage([fauxText("done")]);
		},
	]);
	rt.start();
	await until(() => results.length === 2 && rt.active.size === 0, 10_000, "the run");
	await rt.close();
	assert.match(results[0], /Saved to memory\. Recorded under problem p1, attempt 2\. Attempt 1 is marked as came back\./);
	assert.match(results[1], /Recorded under problem p1, attempt 3\./);
	assert.equal(raw(house).split("\n").filter((l) => l.includes('"type":"outcome"')).length, 1, "marked once");
	const plain = makeHouse({ ops: persona("Ops.") });
	appendRecord(plain, "ops", [prob("p1", "x", iso(5 * DAY)), attempt("p1.1", "p1", iso(5 * DAY))]);
	await callTools(plain, "ops", [["bots_remember", { note: "n", problem: "p1", why: "w", expect: "e" }]]);
	assert.ok(!raw(plain).includes('"type":"outcome"'));
});

// ---- the weekly digest's section and the Setup page's record ----

const row = (change: string, over: Partial<ProbationRow> = {}): ProbationRow => ({ name: "digest", change, updated: "2026-11-12T10:00:00.000Z", n: 7, bad_or_wrong: 3, days: 3, other_n: 20, other_bad_or_wrong: 2, ...over });
const NOW = Date.parse("2026-11-29T12:00:00.000Z");

test("problemsSection: none; a waiting skill attempt with probation's wording; a memory attempt with its date only; came back; quiet after 28 days; resolved ones last; a cap with a count", () => {
	assert.match(problemsSection([], [], NOW, LEGACY_OWNER), /^## Your problems\n\nWhat you recorded after Alex's corrections and what has happened since; the words are yours, quoted\. bots_problem_outcome records what you saw\.\n\nNone recorded yet\.$/);
	const l: Line[] = [
		prob("p1", "The digest left out weekend items", "2026-11-20T10:00:00.000Z"),
		attempt("p1.1", "p1", "2026-11-20T10:00:00.000Z", { change: { tool: "bots_skill_save", skill: "digest", action: "updated", ref: "skill_9" } }),
		prob("p2", "Replies were too long", "2026-11-21T10:00:00.000Z"),
		attempt("p2.1", "p2", "2026-11-21T10:00:00.000Z", { change: { tool: "bots_remember", line: "short" } }),
		prob("p3", "Wrong timezone", "2026-10-01T10:00:00.000Z"),
		attempt("p3.1", "p3", "2026-10-01T10:00:00.000Z", { change: { tool: "bots_skill_save", skill: "tz", action: "created", ref: "skill_3" } }),
		prob("p4", "Sent twice", "2026-11-10T10:00:00.000Z"),
		attempt("p4.1", "p4", "2026-11-10T10:00:00.000Z"),
		{ v: 1, type: "outcome", id: "b1", problem: "p4", attempt: "p4.1", at: "2026-11-15T10:00:00.000Z", model: "m", result: "came back", by: "bots", seen: "s" },
		prob("p5", "Old thing", "2026-11-01T10:00:00.000Z"),
		attempt("p5.1", "p5", "2026-11-01T10:00:00.000Z"),
		{ v: 1, type: "outcome", id: "o5", problem: "p5", attempt: "p5.1", at: "2026-11-09T10:00:00.000Z", model: "m", result: "helped", by: "ops", seen: "s" },
	];
	const s = problemsSection(foldProblems(l), [row("skill_9"), row("skill_other")], NOW, LEGACY_OWNER);
	assert.ok(s.includes("- p1, waiting to see: attempt 1 of 1, Nov 20: changed skill digest.\n  > The digest left out weekend items\n  You expected:\n  > e\n  Since then: digest (updated Nov 12): 3 of 7 runs that read it went wrong or were Not right, against 2 of 20 other runs."), s);
	assert.match(s, /- p2, waiting to see: attempt 1 of 1, Nov 21: added a memory line\.\n  > Replies were too long\n  You expected:\n  > e\n(?!  Since|  Came)/, "a memory attempt has no evidence line");
	assert.ok(s.includes("- p4, came back: attempt 1 of 1, Nov 10: saved new skill digest.\n  > Sent twice\n  You expected:\n  > e\n  Came back: your fix for a later Not right named this problem (Nov 15)."), s);
	const withLate = problemsSection(foldProblems([...l, { v: 1, type: "outcome", id: "late1", problem: "p2", attempt: "p2.1", at: "2026-11-23T10:00:00.000Z", model: "m", result: "later not right", by: "bots", seen: "s" }]), [], NOW, LEGACY_OWNER);
	assert.ok(withLate.includes("  You expected:\n  > e\n  Since then: Alex marked a later reply Not right (Nov 23); that run had read this skill. It may be about something else; see Alex's note above."), withLate);
	assert.ok(withLate.includes("- p2, waiting to see:"), "the state is unchanged by evidence");
	assert.ok(s.includes("- p3, no sign of it since Oct 1: attempt 1 of 1, Oct 1: saved new skill tz."), "28 days with no outcome");
	assert.ok(s.indexOf("- p5, helped (Nov 9):") > s.indexOf("- p3,"), "resolved last");
	assert.ok(s.includes("- p5, helped (Nov 9):\n  > Old thing"));
	const many = Array.from({ length: 30 }, (_, i) => [prob(`p${i + 1}`, `${"word ".repeat(40)}${i}`, "2026-11-20T10:00:00.000Z"), attempt(`p${i + 1}.1`, `p${i + 1}`, "2026-11-20T10:00:00.000Z")]).flat();
	const cut = problemsSection(foldProblems(many), [], NOW, LEGACY_OWNER);
	assert.ok(Buffer.byteLength(cut) <= SECTION_BYTES, `${Buffer.byteLength(cut)} bytes`);
	assert.match(cut, /\n\n\[\d+ more not shown\]$/);
});

test("quietSince is a display state computed at read time: only a waiting problem, 28 days after its last attempt", () => {
	const v = foldProblems([prob("p1", "t", "2026-10-01T10:00:00.000Z"), attempt("p1.1", "p1", "2026-10-01T10:00:00.000Z")])[0];
	assert.equal(quietSince(v, NOW), "2026-10-01T10:00:00.000Z");
	assert.equal(quietSince(v, Date.parse("2026-10-20T10:00:00.000Z")), undefined);
	assert.equal(quietSince({ ...v, state: "came back" }, NOW), undefined);
});

test("evidence on an earlier attempt, dated after the last attempt, is a sign too: waiting, not quiet, and the digest shows it", () => {
	const d0 = "2026-10-01T10:00:00.000Z";
	const d1 = "2026-10-02T10:00:00.000Z";
	const ev = { ...lateLine("2026-10-03T10:00:00.000Z") } as Line;
	const l: Line[] = [prob("p1", "Sent twice", d0), attempt("p1.1", "p1", d0), attempt("p1.2", "p1", d1, { change: { tool: "bots_remember", line: "l" } }), ev];
	const v = foldProblems(l)[0];
	assert.equal(v.state, "waiting");
	assert.equal(quietSince(v, NOW), undefined, "an outcome dated after the last attempt, on any attempt");
	assert.equal(problemsJson([v], NOW)[0].quiet, null);
	const s = problemsSection([v], [], NOW, LEGACY_OWNER);
	assert.ok(s.includes("- p1, waiting to see:") && !s.includes("no sign of it"), s);
	assert.ok(s.includes("  Since then: Alex marked a later reply Not right (Oct 3); that run had read this skill. It may be about something else; see Alex's note above."), s);
	// Evidence older than the last attempt does not count: the memory attempt came after it.
	const older = foldProblems([...l.slice(0, 3), { ...ev, at: "2026-10-01T20:00:00.000Z" } as Line])[0];
	assert.equal(quietSince(older, NOW), d1);
	assert.ok(!problemsSection([older], [], NOW, LEGACY_OWNER).includes("Since then"), "and is not shown");
});

test("problemsJson: newest first, states, hidden characters shown escaped", () => {
	const l: Line[] = [
		prob("p1", "old‮text", "2026-11-01T10:00:00.000Z"),
		attempt("p1.1", "p1", "2026-11-01T10:00:00.000Z"),
		prob("p2", "new", "2026-11-20T10:00:00.000Z"),
		attempt("p2.1", "p2", "2026-11-20T10:00:00.000Z", { change: { tool: "bots_remember", line: "a​b" } }),
		{ v: 1, type: "outcome", id: "o", problem: "p2", attempt: "p2.1", at: "2026-11-22T10:00:00.000Z", model: "m", result: "helped", by: "ops", seen: "ok" },
	];
	const j = problemsJson(foldProblems(l), NOW);
	assert.deepEqual(j.map((x) => [x.id, x.state, x.quiet]), [["p2", "helped", null], ["p1", "waiting", "2026-11-01T10:00:00.000Z"]]);
	assert.equal(j[1].text, "old\\u{202E}text");
	assert.deepEqual(j[0].attempts[0].change, { tool: "bots_remember", line: "a\\u{200B}b" });
	assert.deepEqual(j[0].attempts[0].outcomes.map((o) => [o.result, o.by, o.seen]), [["helped", "ops", "ok"]]);
});

// ---- a torn or skipped line, an odd line, a problem with no attempt, an unwritable record ----

const full = (id: string, extra = "") => `{"v":1,"type":"problem","id":"${id}","at":"2026-11-20T10:00:00.000Z","text":"t${extra}","model":"m"}`;
const attemptLine = (id: string, problem: string) => JSON.stringify({ v: 1, type: "attempt", id, problem, at: "2026-11-20T10:00:00.000Z", model: "m", change, why: "w", expect: "e" });

test("a torn tail with no newline holding the next id does not block it: the new problem is written on a fresh line, takes a number past the fragment, and the result says so", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	fs.mkdirSync(house.personaDir("ops"), { recursive: true });
	fs.writeFileSync(problemsFile(house, "ops"), `${full("p1")}\n${attemptLine("p1.1", "p1")}\n${full("p2").slice(0, 50)}`);
	assert.equal(highestProblem(house, "ops"), 2, "the fragment holds p2");
	const r = await callTools(house, "ops", [
		["bots_remember", { note: "n1", problem: "A new thing", why: "w", expect: "e" }],
		["bots_remember", { note: "n2", problem: "Another thing", why: "w", expect: "e" }],
	]);
	assert.equal(r[0].text, "Saved to memory. Recorded as problem p3, attempt 1.");
	assert.equal(r[1].text, "Saved to memory. Recorded as problem p4, attempt 1.", "the next id is free too");
	assert.deepEqual(foldProblems(lines(house)).map((v) => [v.id, v.text, v.attempts.length]), [["p1", "t", 1], ["p3", "A new thing", 1], ["p4", "Another thing", 1]]);
	assert.ok(raw(house).includes(`\n{"v":1,"type":"problem","id":"p3"`), "the new line starts on its own line");
	assert.deepEqual(appendRecord(house, "ops", [{ v: 1, type: "problem", id: "p2", at: "a", text: "late", model: "m" }]).map((l) => l.id), ["p2"], "a fragment dedupes nothing");
});

test("a skipped line of another v that holds the next id does not block it", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	fs.mkdirSync(house.personaDir("ops"), { recursive: true });
	fs.writeFileSync(problemsFile(house, "ops"), `${full("p1")}\n${attemptLine("p1.1", "p1")}\n{"v":2,"type":"problem","id":"p2","at":"a","text":"t","model":"m"}\n{"v":2,"type":"attempt","id":"p1.2","problem":"p1"}\n`);
	const r = await callTools(house, "ops", [
		["bots_remember", { note: "n1", problem: "A new thing", why: "w", expect: "e" }],
		["bots_remember", { note: "n2", problem: "p1", why: "w", expect: "e" }],
	]);
	assert.equal(r[0].text, "Saved to memory. Recorded as problem p3, attempt 1.");
	assert.equal(r[1].text, "Saved to memory. Recorded under problem p1, attempt 2.", "a skipped line holding p1.2 does not block the attempt, which takes p1.3");
	assert.deepEqual(foldProblems(lines(house)).map((v) => [v.id, v.attempts.map((a) => a.id)]), [["p1", ["p1.1", "p1.3"]], ["p3", ["p3.1"]]]);
});

test("a parseable attempt with an odd change is skipped, so the Setup page still answers; a problem with no attempt is dropped from the views, the brief and the digest section", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const at = "2026-11-20T10:00:00.000Z";
	appendRecord(house, "ops", [{ v: 1, type: "problem", id: "p1", at, text: "good", model: "m" }, { v: 1, type: "attempt", id: "p1.1", problem: "p1", at, model: "m", change, why: "w", expect: "e" }]);
	fs.appendFileSync(problemsFile(house, "ops"), [
		JSON.stringify({ v: 1, type: "attempt", id: "p1.2", problem: "p1", at, model: "m", why: "w", expect: "e", change: {} }),
		JSON.stringify({ v: 1, type: "attempt", id: "p1.3", problem: "p1", at, model: "m", why: "w", expect: "e", change: { tool: "bots_skill_save", skill: "s", action: "deleted" } }),
		JSON.stringify({ v: 1, type: "attempt", id: "p1.4", problem: "p1", at, model: "m", why: "w", expect: "e", change: { tool: "bots_remember" } }),
		full("p2", " bare"),
	].join("\n") + "\n");
	const views = foldProblems(lines(house));
	assert.deepEqual(views.map((v) => [v.id, v.attempts.length]), [["p1", 1]], "the odd attempts are skipped and p2 has no attempt");
	assert.ok(problemsBrief(views).includes("p1 — good"));
	assert.ok(problemsSection(views, [], Date.parse(at), LEGACY_OWNER).includes("- p1,"));
	assert.equal(problemsBrief(foldProblems(lines(house).filter((l) => l.type === "problem" && l.id === "p2"))), "", "a lone problem line shows nothing");
	const { rt } = await openRuntime(house, []);
	assert.deepEqual(setupJson(rt, rt.personas.personas.get("ops")!).problems.map((x) => x.id), ["p1"]);
	await rt.close();
});

test("a record that cannot be written never fails the save: the result is the plain one with a line, and the memory line is written once", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	fs.mkdirSync(problemsFile(house, "ops"), { recursive: true });
	const r = await callTools(house, "ops", [
		["bots_remember", { note: "Weekend feeds moved", problem: "A thing", why: "w", expect: "e" }],
		save({ problem: "A thing", why: "w", expect: "e" }),
	]);
	assert.equal(r[0].text, "Saved to memory. Not recorded as a problem: the record could not be written.");
	assert.ok(r[1].isError === false && /^Saved skill digest \(created\)\. Your skills list .* now\. Not recorded as a problem: the record could not be written\.$/.test(r[1].text), r[1].text);
	assert.equal(h(house).split("Weekend feeds moved").length, 2, "the memory line is there once");
	assert.ok(readChanges(house).some((c) => c.name === "digest" && c.action === "created"), "the skill is saved");
});
const h = (house: ReturnType<typeof makeHouse>) => house.memory("ops");

test("bots_problem_outcome refuses a worker's conversation and writes nothing", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const api = { conversationId: "w", snapshot: async () => ({ kind: "worker", worker: "w", parent: "ops" }) };
	const { outcome } = problemTools({ house } as never);
	const out = (await (outcome as unknown as { execute: (a: object, api: object, c: object) => Promise<{ output: { text: string }[] }> }).execute({ problem: "p1", result: "helped", seen: "x" }, api, {})).output[0].text;
	assert.equal(out, "Not recorded: workers have no problems.");
	assert.equal(raw(house), "");
});

test("a skipped attempt line followed by a later valid one does not make the next attempt's id a duplicate: it takes a free id, keeps its words, and says the position among readable attempts", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	fs.mkdirSync(house.personaDir("ops"), { recursive: true });
	fs.writeFileSync(problemsFile(house, "ops"), `${full("p1")}\n${attemptLine("p1.1", "p1")}\n{"v":2,"type":"attempt","id":"p1.2","problem":"p1"}\n${attemptLine("p1.3", "p1")}\n`);
	const r = await callTools(house, "ops", [["bots_remember", { note: "n1", problem: "p1", why: "the new why", expect: "the new expect" }]]);
	assert.equal(r[0].text, "Saved to memory. Recorded under problem p1, attempt 3.", "the third readable attempt, though its id is p1.4");
	const a = foldProblems(lines(house))[0].attempts;
	assert.deepEqual(a.map((x) => [x.id, x.n]), [["p1.1", 1], ["p1.3", 2], ["p1.4", 3]]);
	assert.equal(a[2].why, "the new why", "the persona's words are in the record");
	// The lost-line check: a plan whose attempt id holds another line is not recorded.
	const mine = planAttempt(foldProblems(lines(house)), { ref: { id: "p1" }, why: "w", expect: "e", change, at: "2026-11-21T10:00:00.000Z", model: "m", floor: 1, attemptFloor: 4 });
	assert.deepEqual(mine.lines.map((l) => l.id), ["p1.5"]);
});

const lateLine = (at: string): Line => ({ v: 1, type: "outcome", id: `late_${at}`, problem: "p1", attempt: "p1.1", at, model: "m", result: "later not right", by: "bots", seen: "s" });

test("an old attempt with only a later-not-right line is waiting, not quiet: in the digest, problemsJson and the Setup summary; and the evidence line does not move updated", () => {
	const old = "2026-10-01T10:00:00.000Z";
	const v = foldProblems([prob("p1", "Sent twice", old), attempt("p1.1", "p1", old), lateLine("2026-11-25T10:00:00.000Z")])[0];
	assert.equal(v.state, "waiting");
	assert.equal(quietSince(v, NOW), undefined, "evidence is a sign");
	assert.equal(v.updated, old, "evidence is not an update");
	const s = problemsSection([v], [], NOW, LEGACY_OWNER);
	assert.ok(s.includes("- p1, waiting to see:") && !s.includes("no sign of it"), s);
	assert.ok(s.includes("  Since then: Alex marked a later reply Not right (Nov 25); that run had read this skill. It may be about something else; see Alex's note above."), s);
	assert.equal(problemsJson([v], NOW)[0].quiet, null);
	const helped = foldProblems([prob("p1", "t", old), attempt("p1.1", "p1", old), { v: 1, type: "outcome", id: "o", problem: "p1", attempt: "p1.1", at: "2026-11-02T10:00:00.000Z", model: "m", result: "came back", by: "bots", seen: "s" }, lateLine("2026-11-26T10:00:00.000Z")])[0];
	assert.equal(helped.updated, "2026-11-02T10:00:00.000Z", "a came back moves updated, evidence does not");
});

test("a resolved problem's line is dated by its last outcome that is not evidence", () => {
	const old = "2026-10-01T10:00:00.000Z";
	const helped = { v: 1, type: "outcome", id: "o", problem: "p1", attempt: "p1.1", at: "2026-11-02T10:00:00.000Z", model: "m", result: "helped", by: "ops", seen: "ok" } as Line;
	const s = problemsSection(foldProblems([prob("p1", "t", old), attempt("p1.1", "p1", old), helped, lateLine("2026-11-26T10:00:00.000Z")]), [], NOW, LEGACY_OWNER);
	assert.ok(s.includes("- p1, helped (Nov 2):"), s);
});

test("the raw id readers accept whitespace around the colon", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	fs.mkdirSync(house.personaDir("ops"), { recursive: true });
	fs.writeFileSync(problemsFile(house, "ops"), `${full("p1")}\n{"v": 2, "type": "attempt", "id": "p1.2", "problem": "p3"}\n`);
	assert.equal(highestAttempt(house, "ops", "p1"), 2);
	assert.equal(highestProblem(house, "ops"), 3, "a problem with spaces around the colon");
});

test("the save's content check compares the whole line: a conflicting line with the planned id, time and run but other words is not recorded", async () => {
	const at = "2026-11-10T10:00:00.000Z";
	const house = makeHouse({ ops: persona("Ops.") });
	appendRecord(house, "ops", [prob("p1", "t", at), attempt("p1.1", "p1", at, { change })]);
	const env = { house, now: () => Date.parse("2026-11-18T10:00:00.000Z"), model: "m", log: () => {} } as unknown as Parameters<typeof recordAttempt>[0];
	// Another writer puts a different p1.2, same time and run, in between the plan and the append.
	const api = { memo: async (_k: string, v: { lines: Line[] }) => (appendRecord(house, "ops", [{ ...v.lines[0], why: "SOMEONE ELSE" } as Line]), v) } as unknown as Parameters<typeof recordAttempt>[1];
	const out = await recordAttempt(env, api, {} as never, "ops", { run: { runId: "r1", messages: [] } } as never, { problem: "p1", why: "MINE", expect: "e" }, change, false);
	assert.equal(out, "Not recorded as a problem: the record could not be written.");
	assert.ok(raw(house).includes("SOMEONE ELSE") && !raw(house).includes("MINE"), "the other line stays, ours is not claimed");
});
