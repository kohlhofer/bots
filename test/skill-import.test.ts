// `skill import`: an agentskills.io SKILL.md becomes a persona's skill. From a file and a directory, every refusal, the
// change log, the CLI's exit codes, and the note a running runtime gives the next run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, type FauxResponseFactory } from "@earendil-works/pi-ai";
import type { House } from "../src/house.ts";
import { localDate, readDay } from "../src/records.ts";
import { importSkill } from "../src/skill-import.ts";
import { listSkills, readChanges, renderSkill } from "../src/skills.ts";
import { makeHouse, message, openRuntime, persona, until } from "./helpers.ts";

type Ctx = Parameters<FauxResponseFactory>[0];
const repo = path.join(import.meta.dirname, "..");
const skillMd = (name = "pdf-tools", description = "Work with PDFs", body = "# PDFs\n\n1. Extract the text\n") => `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "pibots-import-"));
/** A skill directory with these files (path relative to it, text). */
function skillDir(files: Record<string, string>): string {
	const dir = path.join(scratch(), "pdf-tools");
	for (const [rel, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), text);
	}
	return dir;
}
const skillPath = (text: string) => path.join(skillDir({ "SKILL.md": text }), "SKILL.md");
const ops = () => makeHouse({ ops: persona("Ops.") });
const stored = (house: House, name: string, who = "ops") => fs.readFileSync(path.join(house.personaDir(who), "skills", `${name}.md`), "utf8");
function fill(house: House, n: number): void {
	const dir = path.join(house.personaDir("ops"), "skills");
	fs.mkdirSync(dir, { recursive: true });
	for (let i = 0; i < n; i++) fs.writeFileSync(path.join(dir, `s${i}.md`), renderSkill(`skill ${i}`, "x"));
}
const cli = (house: House, ...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", "skill", ...args], { cwd: repo, env: { ...process.env, BOTS_HOUSE: house.root }, encoding: "utf8" });

test("import from a SKILL.md: name and description map, logged as created by alex with a diff", () => {
	const house = ops();
	const r = importSkill(house, "ops", skillPath(skillMd()));
	assert.deepEqual(r, { persona: "ops", name: "pdf-tools", dropped: [], silent: false, action: "created" });
	assert.equal(stored(house, "pdf-tools"), "---\nsummary: Work with PDFs\n---\n# PDFs\n\n1. Extract the text\n");
	const log = readChanges(house);
	assert.deepEqual(
		log.map((c) => [c.persona, c.name, c.action, c.by, c.run]),
		[["ops", "pdf-tools", "created", "alex", undefined]],
	);
	assert.match(log[0].diff, /^\+summary: Work with PDFs$/m);
	assert.match(log[0].diff, /^\+1\. Extract the text$/m);
	assert.ok(log[0].id && log[0].at);
});

test("import from a directory; flags override; other fields drop; CRLF and folded descriptions are fine", () => {
	const house = ops();
	const dir = skillDir({ "SKILL.md": "---\r\nname: pdf-tools\r\ndescription: >\r\n  Works with\r\n  PDFs.\r\nlicense: MIT\r\nallowed-tools: Bash(git:*) Read\r\n---\r\n\r\nBody\r\n" });
	const r = importSkill(house, "ops", dir);
	assert.deepEqual(r.dropped, ["license", "allowed-tools"]);
	assert.equal(stored(house, "pdf-tools"), "---\nsummary: Works with PDFs.\n---\nBody\n");
	assert.equal(importSkill(house, "ops", dir, { name: "other", summary: "Mine" }).name, "other");
	assert.equal(stored(house, "other"), "---\nsummary: Mine\n---\nBody\n");
});

test("flags stand in for fields the frontmatter lacks", () => {
	const house = ops();
	importSkill(house, "ops", skillPath("---\nlicense: MIT\n---\nBody\n"), { name: "bare", summary: "Mine" });
	assert.equal(stored(house, "bare"), "---\nsummary: Mine\n---\nBody\n");
});

test("each refusal says why and changes nothing", () => {
	const big = "x".repeat(8 * 1024 + 1);
	const bad = path.join(scratch(), "SKILL.md");
	fs.writeFileSync(bad, Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0x0a]));
	const notNamed = path.join(scratch(), "notes.md");
	fs.writeFileSync(notNamed, skillMd());
	const linked = path.join(scratch(), "pdf-tools");
	fs.mkdirSync(linked);
	fs.symlinkSync(skillPath(skillMd()), path.join(linked, "SKILL.md"));
	const beside = skillDir({ "SKILL.md": skillMd(), "scripts/run.py": "print(1)\n" });
	const cases: [string, string, RegExp][] = [
		["over 8 KB", skillPath(skillMd("pdf-tools", "Work with PDFs", big)), /over 8192 bytes/],
		["bidi in the body", skillPath(skillMd("pdf-tools", "Work with PDFs", "a\u202eb\n")), /control, bidi or zero-width character, \\u\{202E\}/],
		["zero-width in a field that is dropped", skillPath(`---\nname: x\ndescription: y\nlicense: a\u200bb\n---\nBody\n`), /\\u\{200B\}/],
		["a byte order mark", skillPath(`\ufeff${skillMd()}`), /\\u\{FEFF\}/],
		["an escaped bidi in the description", skillPath('---\nname: x\ndescription: "a\\u202eb"\n---\nBody\n'), /the summary has a control, bidi/],
		["bundled scripts", skillDir({ "SKILL.md": skillMd(), "scripts/run.py": "print(1)\n" }), /holds more than SKILL\.md \(scripts\)/],
		["bundled references", skillDir({ "SKILL.md": skillMd(), "references/a.md": "x\n" }), /holds more than SKILL\.md \(references\)/],
		["assets", skillDir({ "SKILL.md": skillMd(), "assets/a.png": "x" }), /holds more than SKILL\.md \(assets\)/],
		["a stray file", skillDir({ "SKILL.md": skillMd(), ".DS_Store": "x" }), /holds more than SKILL\.md \(\.DS_Store\)/],
		["SKILL.md given by path, bundled folder beside it", path.join(beside, "SKILL.md"), /sits beside scripts/],
		["a directory without one", skillDir({ "README.md": "x\n" }), /has no SKILL\.md/],
		["another file name", notNamed, /is not a SKILL\.md or a directory/],
		["a symlinked SKILL.md", linked, /is not a regular file/],
		["nothing there", "/nonexistent/skill", /nothing at/],
		["not UTF-8", bad, /is not UTF-8 text/],
		["no frontmatter", skillPath("# Just text\n"), /no frontmatter/],
		["no name", skillPath("---\ndescription: y\n---\nBody\n"), /has no name; pass --name/],
		["no description", skillPath("---\nname: x\n---\nBody\n"), /has no description; pass --summary/],
		["a long description points at --summary", skillPath(skillMd("pdf-tools", "d".repeat(161))), /summary is over 160 characters; pass --summary/],
		["a long name points at --name", skillPath(skillMd("n".repeat(49))), /is not a skill name.*; pass --name/],
		["an empty body", skillPath(skillMd("pdf-tools", "y", "")), /the content is empty/],
	];
	for (const [what, source, why] of cases) {
		const house = ops();
		assert.throws(() => importSkill(house, "ops", source), why, what);
		assert.deepEqual(listSkills(house, "ops"), [], what);
		assert.deepEqual(readChanges(house), [], what);
	}
});

test("refused personas: unknown, reserved, a path and the admin", () => {
	const house = makeHouse({ ops: persona("Ops."), admin: persona("Admin.") });
	const source = skillPath(skillMd());
	assert.throws(() => importSkill(house, "ghost", source), /no persona "ghost"/);
	assert.throws(() => importSkill(house, "alex", source), /no persona "alex"/);
	assert.throws(() => importSkill(house, "../ops", source), /no persona/);
	assert.throws(() => importSkill(house, "admin", source), /admin persona takes no imported skills/);
	assert.deepEqual(readChanges(house), []);
});

test("an existing skill needs --replace; --replace logs an update with its diff; the same text logs nothing", () => {
	const house = ops();
	importSkill(house, "ops", skillPath(skillMd()));
	const next = skillPath(skillMd("pdf-tools", "Work with PDFs", "# PDFs\n\n1. Extract the tables\n"));
	assert.throws(() => importSkill(house, "ops", next), /already has a skill pdf-tools; pass --replace/);
	assert.match(stored(house, "pdf-tools"), /Extract the text/);
	const r = importSkill(house, "ops", next, { replace: true });
	assert.equal(r.action, "updated");
	assert.equal(r.silent, true, "the summary did not change");
	assert.match(stored(house, "pdf-tools"), /Extract the tables/);
	assert.equal(importSkill(house, "ops", next, { replace: true }).action, "unchanged");
	const log = readChanges(house);
	assert.deepEqual(
		log.map((c) => [c.action, c.by]),
		[
			["created", "alex"],
			["updated", "alex"],
		],
	);
	assert.notEqual(log[0].id, log[1].id);
	assert.match(log[1].diff, /^-1\. Extract the text\n\+1\. Extract the tables$/m);
	assert.equal(importSkill(house, "ops", skillPath(skillMd("pdf-tools", "New summary")), { replace: true }).silent, false);
});

test("the 30-skill cap refuses a new skill and still lets one be replaced", () => {
	const house = ops();
	fill(house, 30);
	assert.throws(() => importSkill(house, "ops", skillPath(skillMd())), /ops has 30 skills/);
	assert.equal(importSkill(house, "ops", skillPath(skillMd("s3", "New")), { replace: true }).action, "updated");
	assert.equal(listSkills(house, "ops").length, 30);
});

test("the CLI: works with no runtime; a refusal is one line and exit 1; bad usage is exit 2", () => {
	const house = ops();
	const dir = skillDir({ "SKILL.md": `---\nname: pdf-tools\ndescription: y\nallowed-tools: Read\n---\nBody\n` });
	let r = cli(house, "import", "ops", dir, "--name", "from-cli", "--summary", "Mine");
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout, "Imported skill from-cli into ops (created). Not carried over: allowed-tools.\n");
	assert.equal(stored(house, "from-cli"), "---\nsummary: Mine\n---\nBody\n");
	assert.equal(readChanges(house)[0].by, "alex");
	r = cli(house, "import", "ops", dir, "--name", "from-cli");
	assert.equal(r.status, 1);
	assert.equal(r.stderr, "Not imported: ops already has a skill from-cli; pass --replace to overwrite it\n");
	assert.equal(r.stdout, "");
	r = cli(house, "import", "ops", dir, "--name", "from-cli", "--replace");
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /\(updated\)/);
	const multi = path.join(scratch(), "SKILL.md");
	fs.writeFileSync(multi, "---\nname: [unclosed\ndescription: y\n---\nBody\n");
	r = cli(house, "import", "ops", multi);
	assert.equal(r.status, 1);
	assert.equal(r.stderr.trimEnd().split("\n").length, 1, "a YAML error is cut to one line");
	r = cli(house, "import", "ops", "/nonexistent/a\nb");
	assert.equal(r.status, 1);
	assert.equal(r.stderr, "Not imported: nothing at /nonexistent/a\\nb\n", "a newline in a path stays on the line, escaped once");
	for (const args of [["import", "ops"], ["export", "ops", dir], ["import", "ops", dir, "--nope"], ["import", "ops", dir, "more"]]) {
		r = cli(house, ...args);
		assert.equal(r.status, 2, args.join(" "));
		assert.match(r.stderr, /^usage: node src\/cli\.ts skill import/);
	}
});

test("a running runtime: the next run's input notes an imported skill, but not a change to the body alone", async () => {
	const house = ops();
	const seen: Ctx[] = [];
	const step: FauxResponseFactory = async (ctx) => (seen.push(ctx), fauxAssistantMessage([fauxText("ok")]));
	const { rt } = await openRuntime(house, Array.from({ length: 6 }, () => step));
	rt.start();
	const done = (n: number) => readDay(house.runsDir(), localDate(Date.now())).filter((r) => r.status !== "running").length >= n;
	const noted = () => JSON.stringify(seen.at(-1)!.messages.at(-1)).includes("Your skills changed outside this conversation");
	message(house, "ops", "one");
	await until(() => done(1), 5000, "the first run");

	assert.equal(cli(house, "import", "ops", skillPath(skillMd())).status, 0);
	message(house, "ops", "two");
	await until(() => done(2), 5000, "the second run");
	assert.ok(noted(), "a new skill is noted");
	assert.ok(JSON.stringify(seen.at(-1)!.messages.at(-1)).includes("pdf-tools — Work with PDFs"));

	const body = cli(house, "import", "ops", skillPath(skillMd("pdf-tools", "Work with PDFs", "Other\n")), "--replace");
	assert.match(body.stdout, /Only the body changed, so the next run gets no note/);
	message(house, "ops", "three");
	await until(() => done(3), 5000, "the third run");
	assert.ok(!noted(), "the note lists names and summaries only, so a body-only change is not noted");

	assert.equal(cli(house, "import", "ops", skillPath(skillMd("pdf-tools", "New summary", "Other\n")), "--replace").status, 0);
	message(house, "ops", "four");
	await until(() => done(4), 5000, "the fourth run");
	assert.ok(noted(), "a changed summary is noted");
	await rt.close();
});
