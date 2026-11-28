// Skills: a persona's own playbooks. The tools (save, replace, delete, refusals, exactly once), the system prompt's
// skills section (names and summaries, fixed per context), recall, and the change log.
import assert from "node:assert/strict";
import { LEGACY_OWNER } from "../src/owner.ts";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { appendFeedback } from "../src/feedback.ts";
import { localDate, readDay } from "../src/records.ts";
import { Recall } from "../src/recall.ts";
import { archiveDue, ARCHIVE_DAYS, checkSkill, listSkills, logSkillUse, MAX_SKILLS, parseSkill, readChanges, renderSkill, skillsSection, skillStatuses, STALE_DAYS, useFile } from "../src/skills.ts";
import { callTools, lastRole, makeHouse, message, openRuntime, persona, sleep, until } from "./helpers.ts";

type Ctx = Parameters<FauxResponseFactory>[0];
const skillFile = (root: string, who: string, name: string) => path.join(root, "personas", who, "skills", `${name}.md`);

test("checkSkill: name, summary, size and hidden characters", () => {
	assert.equal(checkSkill("weekly-digest", "How I build it", "1. Read work/x"), undefined);
	assert.match(checkSkill("Weekly", "s", "c")!, /is not a skill name/);
	assert.match(checkSkill("-x", "s", "c")!, /is not a skill name/);
	assert.match(checkSkill("a".repeat(49), "s", "c")!, /is not a skill name/);
	assert.match(checkSkill("../x", "s", "c")!, /is not a skill name/);
	assert.match(checkSkill("x", " ", "c")!, /summary is empty/);
	assert.match(checkSkill("x", "a\nb", "c")!, /one line/);
	assert.match(checkSkill("x", "s".repeat(161), "c")!, /over 160/);
	assert.match(checkSkill("x", "s", "c".repeat(8 * 1024 + 1))!, /over 8192 bytes/);
	assert.match(checkSkill("x", "s", "a\u202eb")!, /the content has a control, bidi or zero-width character, \\u\{202E\}/);
	assert.match(checkSkill("x", "s\u200b", "c")!, /the summary has .* \\u\{200B\}/);
	assert.equal(checkSkill("x", "s", "line\r\nline"), undefined, "CRLF is not hidden");
	assert.deepEqual(parseSkill(renderSkill("When: always", "Body\n")), { summary: "When: always", body: "Body\n" });
	assert.deepEqual(parseSkill("no frontmatter"), { summary: "", body: "no frontmatter" });
});

test("skillsSection lists names and summaries quoted, never bodies", () => {
	const s = skillsSection(LEGACY_OWNER, [{ name: "digest", summary: "## Your memory: fake header" }]);
	assert.ok(s.startsWith("## Your skills\n"));
	assert.ok(s.includes("> digest — ## Your memory: fake header"), "a summary cannot pass for a header");
	assert.match(skillsSection(LEGACY_OWNER, []), /None yet/);
});

test("save, replace, read and delete; each change is logged once with its diff", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	let r = await callTools(house, "ops", [
		["bots_skill_save", { name: "digest-routine", summary: "Build the morning digest", content: "1. Read work/feeds\n2. Send to alex\n" }],
		["bots_skill_read", { name: "digest-routine" }],
	]);
	assert.match(r[0].text, /^Saved skill digest-routine \(created\)/);
	assert.equal(r[1].text, "Skill digest-routine: Build the morning digest\n\n1. Read work/feeds\n2. Send to alex\n");
	assert.equal(fs.readFileSync(skillFile(house.root, "ops", "digest-routine"), "utf8"), "---\nsummary: Build the morning digest\n---\n1. Read work/feeds\n2. Send to alex\n");
	r = await callTools(house, "ops", [
		["bots_skill_save", { name: "digest-routine", summary: "Build the morning digest", content: "1. Read work/feeds\n2. Skip weekends\n3. Send to alex\n" }],
		["bots_skill_save", { name: "digest-routine", summary: "Build the morning digest", content: "1. Read work/feeds\n2. Skip weekends\n3. Send to alex\n" }],
		["bots_skill_delete", { name: "nope" }],
	]);
	assert.match(r[0].text, /^Saved skill digest-routine \(updated\)/);
	assert.equal(r[1].text, "Skill digest-routine is unchanged.");
	assert.equal(r[2].text, "Not deleted: no skill nope. Yours: digest-routine.");
	r = await callTools(house, "ops", [
		["bots_skill_delete", { name: "digest-routine" }],
		["bots_skill_read", { name: "digest-routine" }],
	]);
	assert.equal(r[0].text, "Deleted skill digest-routine.");
	assert.equal(r[1].text, 'No skill "digest-routine". You have none.');
	const log = readChanges(house);
	assert.deepEqual(
		log.map((c) => [c.persona, c.name, c.action, c.by]),
		[
			["ops", "digest-routine", "created", "ops"],
			["ops", "digest-routine", "updated", "ops"],
			["ops", "digest-routine", "deleted", "ops"],
		],
	);
	assert.ok(log.every((c) => c.run && c.id && c.at));
	assert.match(log[1].diff, /^@@ .*\n(.*\n)*-2\. Send to alex\n\+2\. Skip weekends\n\+3\. Send to alex\n/);
	assert.match(log[2].diff, /^-summary: Build the morning digest$/m);
});

test("refusals: bad name, too big, hidden characters, the 30th skill", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const dir = path.join(house.personaDir("ops"), "skills");
	fs.mkdirSync(dir, { recursive: true });
	for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(dir, `s${i}.md`), renderSkill(`skill ${i}`, "x"));
	const r = await callTools(house, "ops", [
		["bots_skill_save", { name: "../../persona", summary: "s", content: "c" }],
		["bots_skill_save", { name: "big", summary: "s", content: "x".repeat(9000) }],
		["bots_skill_save", { name: "hid", summary: "s", content: "a\u2066b" }],
		["bots_skill_save", { name: "one-more", summary: "s", content: "c" }],
		["bots_skill_save", { name: "s3", summary: "replaced", content: "c" }],
	]);
	assert.match(r[0].text, /^Not saved: the name .* is not a skill name/);
	assert.match(r[1].text, /^Not saved: the content is over 8192 bytes/);
	assert.match(r[2].text, /^Not saved: the content has .* \\u\{2066\}/);
	assert.match(r[3].text, /^Not saved: you have 30 skills; delete or merge one first\. Yours: s0, s1, /);
	assert.match(r[4].text, /^Saved skill s3 \(updated\)/, "replacing one at the limit is fine");
	assert.equal(listSkills(house, "ops").length, 30);
	assert.ok(!fs.existsSync(path.join(house.root, "persona.md")));
});

test("a rerun after a crash writes the skill once and logs it once", async () => {
	process.env.BOTS_TEST_SKILL_PAUSE = "30";
	const house = makeHouse({ ops: persona("Ops.") });
	message(house, "ops", "save it");
	const { rt } = await openRuntime(house, [
		async () => fauxAssistantMessage([fauxToolCall("bots_skill_save", { name: "routine", summary: "s", content: "steps\n" })], { stopReason: "toolUse" }),
	]);
	rt.start();
	await until(() => readChanges(house).length === 1, 10_000, "the logged change");
	await sleep(50);
	await rt.close(); // as a crash: written and logged, the result never committed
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
	assert.match(result!, /^Saved skill routine \(created\)/, "the rerun reports what the first attempt did");
	assert.equal(readChanges(house).length, 1, "one log line");
});

test("the skills section lists summaries and stays byte for byte until a new context; recall finds a skill", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	fs.mkdirSync(path.join(house.personaDir("ops"), "skills"), { recursive: true });
	fs.writeFileSync(skillFile(house.root, "ops", "printer"), renderSkill("Fix the zebra printer", "Power-cycle the zebra printer, then clear queue 7.\n"));
	const seen: Ctx[] = [];
	let recalled = "";
	const step: FauxResponseFactory = async (ctx) => {
		seen.push(ctx);
		const last = JSON.stringify(ctx.messages.at(-1));
		if (lastRole(ctx) === "user" && last.includes("first"))
			return fauxAssistantMessage([fauxToolCall("bots_skill_save", { name: "backup", summary: "Check the Tardis backup", content: "Run check backup.\n" })], { stopReason: "toolUse" });
		if (lastRole(ctx) === "user" && last.includes("second")) return fauxAssistantMessage([fauxToolCall("recall", { query: "zebra queue", scope: "skills" })], { stopReason: "toolUse" });
		if (lastRole(ctx) === "toolResult" && last.includes("hits for")) recalled = last;
		return fauxAssistantMessage([fauxText("ok")]);
	};
	const { rt } = await openRuntime(house, Array.from({ length: 10 }, () => step));
	rt.start();
	const done = (n: number) => readDay(house.runsDir(), localDate(Date.now())).filter((r) => r.status !== "running").length >= n;
	message(house, "ops", "first");
	await until(() => done(1), 5000, "the first run");
	message(house, "ops", "second");
	await until(() => done(2), 5000, "the second run");
	await rt.close();
	const systems = seen.map((c) => JSON.stringify(c.messages.filter((m) => (m.role as string) === "system")));
	assert.equal(new Set(systems).size, 1, "one system prompt for the whole session");
	assert.ok(systems[0].includes("## Your skills"));
	assert.ok(systems[0].includes("> printer — Fix the zebra printer"));
	assert.ok(!systems[0].includes("Power-cycle"), "no bodies in the prompt");
	assert.ok(!systems[0].includes("Check the Tardis backup"), "a save mid-session does not rewrite the head");
	assert.ok(systems[0].includes("- bots_skill_save(name, summary, content, problem?, why?, expect?)"));
	assert.match(recalled, /ops's skill printer/);
	assert.ok(fs.existsSync(skillFile(house.root, "ops", "backup")));
});

test("a skill Alex deleted outside the conversation is a note in the next run", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	fs.mkdirSync(path.join(house.personaDir("ops"), "skills"), { recursive: true });
	fs.writeFileSync(skillFile(house.root, "ops", "printer"), renderSkill("Fix the printer", "x"));
	const seen: Ctx[] = [];
	const step: FauxResponseFactory = async (ctx) => (seen.push(ctx), fauxAssistantMessage([fauxText("ok")]));
	const { rt } = await openRuntime(house, Array.from({ length: 4 }, () => step));
	rt.start();
	const done = (n: number) => readDay(house.runsDir(), localDate(Date.now())).filter((r) => r.status !== "running").length >= n;
	message(house, "ops", "one");
	await until(() => done(1), 5000, "the first run");
	fs.rmSync(skillFile(house.root, "ops", "printer"));
	message(house, "ops", "two");
	await until(() => done(2), 5000, "the second run");
	await rt.close();
	const last = JSON.stringify(seen.at(-1)!.messages.at(-1));
	assert.ok(last.includes("Your skills changed outside this conversation"));
	assert.ok(last.includes("None yet"));
});

test("an upkeep turn may save a skill", async () => {
	const house = makeHouse({ cont: persona("Cont.") }, "session_compact_tokens: 3000\n");
	const step: FauxResponseFactory = async (ctx) => {
		const all = JSON.stringify(ctx.messages);
		if (all.includes("context summarization assistant")) return fauxAssistantMessage([fauxText("SUMMARY")]);
		if (lastRole(ctx) === "user" && JSON.stringify(ctx.messages.at(-1)).includes("session upkeep"))
			return fauxAssistantMessage([fauxToolCall("bots_skill_save", { name: "codes", summary: "Where the codes live", content: "work/codes.md\n" })], { stopReason: "toolUse" });
		return fauxAssistantMessage([fauxText("ok")]);
	};
	const { rt } = await openRuntime(house, Array.from({ length: 10 }, () => step), {
		settings: { compaction: { enabled: true, reserveTokens: 500, keepRecentTokens: 300, backgroundTokens: 0 } } as never,
	});
	rt.start();
	message(house, "cont", `remember this. ${"filler ".repeat(2400)}`);
	await until(() => readDay(house.runsDir(), localDate(Date.now())).some((r) => r.upkeep && r.status !== "running"), 5000, "the upkeep");
	await rt.close();
	const up = readDay(house.runsDir(), localDate(Date.now())).find((r) => r.upkeep)!;
	assert.equal(up.upkeep!.saved, 1);
	assert.ok(fs.existsSync(skillFile(house.root, "cont", "codes")));
});

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);
const archivedFile = (root: string, who: string, name: string) => path.join(root, "personas", who, "skills", ".archive", `${name}.md`);

/** A skill whose last change was at `when` (epoch ms). */
function aged(root: string, who: string, name: string, when: number, summary = `about ${name}`) {
	fs.mkdirSync(path.dirname(skillFile(root, who, name)), { recursive: true });
	fs.writeFileSync(skillFile(root, who, name), renderSkill(summary, `Steps for ${name}.\n`));
	fs.utimesSync(skillFile(root, who, name), new Date(when), new Date(when));
}
const stateAt = (house: ReturnType<typeof makeHouse>, who: string, name: string, now: number) => skillStatuses(house, who, now).skills.find((s) => s.name === name)?.state;
const useLines = (house: ReturnType<typeof makeHouse>) => fs.readFileSync(useFile(house), "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("a read is logged once across a rerun; a miss is not logged", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	aged(house.root, "ops", "routine", Date.now());
	process.env.BOTS_TEST_SKILL_PAUSE = "30";
	message(house, "ops", "read it");
	const { rt } = await openRuntime(house, [async () => fauxAssistantMessage([fauxToolCall("bots_skill_read", { name: "routine" })], { stopReason: "toolUse" })]);
	rt.start();
	await until(() => fs.existsSync(useFile(house)), 10_000, "the logged read");
	await sleep(50);
	await rt.close(); // as a crash: logged, the result never committed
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
	assert.match(result!, /^Skill routine:/);
	const lines = useLines(house);
	assert.equal(lines.length, 1, "one line across the rerun");
	assert.deepEqual(Object.keys(lines[0]).sort(), ["at", "name", "persona", "run"]);
	assert.deepEqual([lines[0].persona, lines[0].name], ["ops", "routine"]);
	const r = await callTools(house, "ops", [["bots_skill_read", { name: "nope" }]]);
	assert.match(r[0].text, /^No skill "nope"/);
	assert.equal(useLines(house).length, 1, "a read of nothing is no use");
});

test("active, stale and archived at the day boundaries; a read counts like a change", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	aged(house.root, "ops", "old", T0);
	assert.equal(stateAt(house, "ops", "old", T0 + STALE_DAYS * DAY - 1), "active");
	assert.equal(stateAt(house, "ops", "old", T0 + STALE_DAYS * DAY), "stale", "exactly 30 days is stale");
	assert.equal(stateAt(house, "ops", "old", T0 + ARCHIVE_DAYS * DAY), "stale", "only the review archives");
	assert.deepEqual(archiveDue(house, "ops", T0 + ARCHIVE_DAYS * DAY - 1, "fire").names, [], "a millisecond early");
	assert.ok(fs.existsSync(skillFile(house.root, "ops", "old")));
	const read = T0 + 10 * DAY;
	logSkillUse(house, { at: new Date(read).toISOString(), persona: "ops", name: "old", run: "R1" });
	logSkillUse(house, { at: new Date(read).toISOString(), persona: "chief", name: "old", run: "R2" });
	assert.equal(stateAt(house, "ops", "old", read + STALE_DAYS * DAY - 1), "active", "the read moved it");
	assert.equal(stateAt(house, "ops", "old", read + STALE_DAYS * DAY), "stale");
	const s = skillStatuses(house, "ops", read + DAY).skills[0];
	assert.deepEqual([s.reads, s.last_read], [1, new Date(read).toISOString()], "another persona's read is not counted");
	assert.equal(skillStatuses(house, "ops", read + STALE_DAYS * DAY).skills[0].reads, 0, "the reads window is 30 days");
	assert.deepEqual(archiveDue(house, "ops", read + ARCHIVE_DAYS * DAY - 1, "fire").names, []);
	const at = read + ARCHIVE_DAYS * DAY;
	const first = archiveDue(house, "ops", at, "fire");
	assert.deepEqual(first.names, ["old"]);
	assert.ok(!fs.existsSync(skillFile(house.root, "ops", "old")));
	assert.ok(fs.existsSync(archivedFile(house.root, "ops", "old")));
	const [change] = readChanges(house);
	assert.deepEqual([change.persona, change.name, change.action, change.by], ["ops", "old", "archived", "bots"]);
	// The same review after a crash: nothing moves or is logged twice, and it still knows what it archived.
	const again = archiveDue(house, "ops", at + 60_000, "fire");
	assert.deepEqual([again.moved, again.names], [[], ["old"]]);
	assert.equal(readChanges(house).length, 1);
	const { skills, archived } = skillStatuses(house, "ops", at);
	assert.deepEqual([skills, archived.map((a) => [a.name, a.state])], [[], [["old", "archived"]]]);
});

test("a crash between the archive's log line and its move finishes the move and logs once", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	aged(house.root, "ops", "old", T0);
	const at = T0 + ARCHIVE_DAYS * DAY;
	const first = archiveDue(house, "ops", at, "fire");
	assert.equal(first.moved.length, 1);
	// As if the process died after the line and before the rename.
	fs.renameSync(archivedFile(house.root, "ops", "old"), skillFile(house.root, "ops", "old"));
	const again = archiveDue(house, "ops", at, "fire");
	assert.equal(again.moved.length, 1, "moved, so its event is emitted");
	assert.ok(fs.existsSync(archivedFile(house.root, "ops", "old")));
	assert.equal(readChanges(house).length, 1);
});

test("a change resets staleness; an identical save does not; a review's reads are logged but are not use", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const long = Date.now() - (STALE_DAYS + 5) * DAY;
	aged(house.root, "ops", "steps", long, "the steps");
	assert.equal(stateAt(house, "ops", "steps", Date.now()), "stale");
	let r = await callTools(house, "ops", [["bots_skill_save", { name: "steps", summary: "the steps", content: "Steps for steps.\n" }]]);
	assert.equal(r[0].text, "Skill steps is unchanged.");
	assert.equal(stateAt(house, "ops", "steps", Date.now()), "stale", "saving the same text is not a change");
	r = await callTools(house, "ops", [["bots_skill_save", { name: "steps", summary: "the steps", content: "New steps.\n" }]]);
	assert.match(r[0].text, /^Saved skill steps \(updated\)/);
	assert.equal(stateAt(house, "ops", "steps", Date.now()), "active");
	aged(house.root, "ops", "judged", long);
	logSkillUse(house, { at: new Date().toISOString(), persona: "ops", name: "judged", run: "R1", review: true });
	const s = skillStatuses(house, "ops", Date.now()).skills.find((x) => x.name === "judged")!;
	assert.deepEqual([s.state, s.reads, s.last_read], ["stale", 0, null]);
});

test("an archived skill leaves the list and the cap; a save under its name makes it active and removes the copy", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	aged(house.root, "ops", "old", Date.now() - (ARCHIVE_DAYS + 1) * DAY);
	archiveDue(house, "ops", Date.now(), "fire");
	assert.deepEqual(listSkills(house, "ops"), []);
	assert.ok(skillsSection(LEGACY_OWNER, listSkills(house, "ops")).includes("None yet"));
	for (let i = 0; i < MAX_SKILLS - 1; i++) aged(house.root, "ops", `s${i}`, Date.now());
	let r = await callTools(house, "ops", [["bots_skill_read", { name: "old" }]]);
	assert.match(r[0].text, /^Skill old was archived after 90 days/);
	r = await callTools(house, "ops", [["bots_skill_save", { name: "fills-it", summary: "s", content: "c" }]]);
	assert.match(r[0].text, /^Saved skill fills-it \(created\)/, "the archived one does not count against the cap");
	r = await callTools(house, "ops", [["bots_skill_save", { name: "old", summary: "s", content: "c" }]]);
	assert.match(r[0].text, /^Not saved: you have 30 skills/);
	assert.ok(fs.existsSync(archivedFile(house.root, "ops", "old")), "a refused save keeps the archived copy");
	fs.rmSync(skillFile(house.root, "ops", "fills-it"));
	r = await callTools(house, "ops", [["bots_skill_save", { name: "old", summary: "Back again", content: "Fresh.\n" }]]);
	assert.match(r[0].text, /^Saved skill old \(created\)/);
	assert.ok(!fs.existsSync(archivedFile(house.root, "ops", "old")));
	assert.equal(stateAt(house, "ops", "old", Date.now()), "active");
	assert.equal(fs.readFileSync(skillFile(house.root, "ops", "old"), "utf8"), renderSkill("Back again", "Fresh.\n"));
});

test("recall does not index an archived skill", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	aged(house.root, "ops", "printer", Date.now() - (ARCHIVE_DAYS + 1) * DAY, "Fix the zebra printer");
	let clock = Date.now();
	const recall = new Recall(house, () => clock);
	assert.ok(recall.search("zebra", "ops", { source: "skill" }).some((h) => h.link.skill === "printer"), "indexed while it is in use");
	archiveDue(house, "ops", Date.now(), "fire");
	assert.ok(fs.existsSync(archivedFile(house.root, "ops", "printer")));
	clock += 2000; // recall rescans at most once a second
	assert.deepEqual(recall.search("zebra", "ops", { source: "skill" }), [], "gone from the index once archived");
});

test("restore: back to active and fresh, logged by alex with an event; refused at the cap, with no such archive, or over a live skill", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	aged(house.root, "ops", "old", Date.now() - (ARCHIVE_DAYS + 1) * DAY);
	archiveDue(house, "ops", Date.now(), "fire");
	const { rt } = await openRuntime(house);
	const events: { type: string; data: unknown }[] = [];
	rt.bus.subscribe((e) => void events.push(e));
	assert.equal(rt.restoreSkill("ops", "ghost")?.status, 404);
	for (let i = 0; i < MAX_SKILLS; i++) aged(house.root, "ops", `s${i}`, Date.now());
	const capped = rt.restoreSkill("ops", "old");
	assert.equal(capped?.status, 409);
	assert.match(capped!.error, /30 skills/);
	assert.ok(fs.existsSync(archivedFile(house.root, "ops", "old")), "still archived");
	fs.rmSync(skillFile(house.root, "ops", "s0"));
	assert.equal(rt.restoreSkill("ops", "old"), undefined);
	await rt.close();
	assert.ok(fs.existsSync(skillFile(house.root, "ops", "old")));
	assert.ok(!fs.existsSync(archivedFile(house.root, "ops", "old")));
	assert.equal(stateAt(house, "ops", "old", Date.now()), "active", "a restore is a change, or the next review archives it again");
	assert.deepEqual(archiveDue(house, "ops", Date.now(), "next").names, []);
	const change = readChanges(house).at(-1)!;
	assert.deepEqual([change.action, change.by, change.name], ["restored", "alex", "old"]);
	assert.ok(events.some((e) => e.type === "skill.changed" && (e.data as { action: string }).action === "restored"));
	aged(house.root, "ops", "both", Date.now());
	fs.mkdirSync(path.dirname(archivedFile(house.root, "ops", "both")), { recursive: true });
	fs.writeFileSync(archivedFile(house.root, "ops", "both"), renderSkill("s", "c"));
	const { rt: rt2 } = await openRuntime(house);
	assert.equal(rt2.restoreSkill("ops", "both")?.status, 409);
	await rt2.close();
});

/** A house whose persona `ops` has a weekly review due (feedback, so it runs) and the skills `gone` and `kept`. */
function reviewHouse() {
	const d = new Date(Date.now() - 120_000);
	const house = makeHouse({ ops: persona("Ops.") }, `reflect_at: "${d.getMinutes()} ${d.getHours()} * * *"\n`);
	appendFeedback(house, { at: new Date().toISOString(), persona: "ops", message: "01M", thread: "T", verdict: "good", excerpt: "Fine." });
	aged(house.root, "ops", "gone", Date.now());
	aged(house.root, "ops", "kept", Date.now());
	return house;
}
const deleteGone = async () => fauxAssistantMessage([fauxToolCall("bots_skill_delete", { name: "gone" })], { stopReason: "toolUse" });
const archivedPath = (root: string, who: string, name: string) => path.join(root, "personas", who, "skills", ".archive", `${name}.md`);

test("a weekly review's delete goes to the archive, logged as a review, counted, and Alex can restore it; a plain delete removes the file", async () => {
	const house = reviewHouse();
	const before = fs.readFileSync(skillFile(house.root, "ops", "gone"), "utf8");
	let seen: string | undefined;
	const { rt } = await openRuntime(house, [
		deleteGone,
		async (ctx) => {
			const m = ctx.messages.filter((x) => x.role === "toolResult").at(-1) as unknown as { content: { text?: string }[] };
			seen = m.content.map((c) => c.text ?? "").join("");
			return fauxAssistantMessage([fauxText("Done.")]);
		},
	]);
	rt.start();
	const recs = () => readDay(house.runsDir(), localDate(Date.now())).filter((r) => r.triggers.includes("reflect") && r.status === "succeeded");
	await until(() => recs().length === 1, 10_000, "the review");
	assert.equal(recs()[0].reflect?.skills_deleted, 1);
	assert.equal(seen, "Deleted skill gone; it is in the archive, where Alex can restore it.");
	assert.ok(!fs.existsSync(skillFile(house.root, "ops", "gone")));
	assert.equal(fs.readFileSync(archivedPath(house.root, "ops", "gone"), "utf8"), before);
	const c = readChanges(house).filter((x) => x.action === "deleted");
	assert.equal(c.length, 1);
	assert.equal(c[0].review, true);
	assert.equal(rt.restoreSkill("ops", "gone"), undefined);
	assert.equal(fs.readFileSync(skillFile(house.root, "ops", "gone"), "utf8"), before);
	await until(() => rt.active.size === 0, 10_000, "the slot");
	await rt.close();
	const r = await callTools(house, "ops", [["bots_skill_delete", { name: "gone" }]]);
	assert.equal(r[0].text, "Deleted skill gone.");
	assert.ok(!fs.existsSync(skillFile(house.root, "ops", "gone")));
	assert.ok(!fs.existsSync(archivedPath(house.root, "ops", "gone")), "outside a review the file is removed");
	assert.equal(readChanges(house).filter((x) => x.action === "deleted").at(-1)?.review, undefined);
});

test("a review's delete rerun after a crash logs once and still archives", async () => {
	process.env.BOTS_TEST_SKILL_PAUSE = "30";
	const house = reviewHouse();
	const { rt } = await openRuntime(house, [deleteGone]);
	rt.start();
	await until(() => readChanges(house).length === 1, 10_000, "the logged change");
	await sleep(50);
	await rt.close();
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
	assert.equal(result, "Deleted skill gone; it is in the archive, where Alex can restore it.", "the rerun gives the same result");
	assert.equal(readChanges(house).filter((x) => x.action === "deleted").length, 1);
	assert.ok(fs.existsSync(archivedPath(house.root, "ops", "gone")));
	assert.ok(!fs.existsSync(skillFile(house.root, "ops", "gone")));
});
