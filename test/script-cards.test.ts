import assert from "node:assert/strict";
import { LEGACY_OWNER } from "../src/owner.ts";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { JsonObject } from "@earendil-works/pi-durable";
import { confine, House } from "../src/house.ts";
import { ADMIN, parsePersona, type Persona } from "../src/persona.ts";
import { houseSection } from "../src/prompt.ts";
import { check } from "../src/proposal.ts";
import type { Runtime } from "../src/runtime.ts";
import { askedLine } from "../src/approval.ts";
import { runOrigin } from "../src/gate.ts";
import { checkScriptText, MAX_PENDING_SCRIPT_CARDS, REFUSAL_COOLDOWN_MS, scriptCardJson, readPendingScriptCards, readScriptCard, scriptCardHash, withJob, writeScriptCard, type ScriptCard } from "../src/script-card.ts";
import { DEFAULT_LIMITS } from "../src/config.ts";
import { ALEX, callTools, delivered, makeHouse, message, openRuntime, persona, until } from "./helpers.ts";
import { sha256 } from "../src/text.ts";

const SCRIPT = "#!/bin/sh\necho ok\n";
const OPTIN = "  tools: [script_propose]\n";
const scriptsDir = (h: House) => path.join(h.root, "scripts");
const scriptFile = (h: House, name = "report.sh") => path.join(scriptsDir(h), name);
const ls = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
const propose = (h: House, who: string, args: JsonObject, from = "alex") => callTools(h, who, [["bots_script_propose", args]], from).then(([r]) => r);
const house = (extra: Record<string, string> = {}) => makeHouse({ ops: persona("Ops.", OPTIN), ...extra });
const opened = async (h: House) => (await openRuntime(h)).rt;
const card = (h: House): ScriptCard => {
	const [c] = readPendingScriptCards(h);
	assert.ok(c, "a pending card");
	return c;
};
const results = (h: House, who = "ops") => delivered(h, who).filter((m) => m.meta.kind === "mcp-result");
const outcome = (h: House) => (results(h)[0].meta.origin as { outcome: string; tool: string }).outcome;
const approve = (rt: Runtime, c: Pick<ScriptCard, "id" | "hash">) => rt.answerApproval(c.id, { decision: "once", hash: c.hash });
const withCard = async (args: JsonObject = { name: "report.sh", content: SCRIPT, why: "report" }, h: House = house()) => {
	const r = await propose(h, "ops", args);
	assert.equal(r.isError, false, r.text);
	return { h, c: card(h) };
};

test("a proposal writes only a card: nothing is installed or run, and the reply says so", async () => {
	const h = house();
	const marker = path.join(h.root, "ran");
	const r = await propose(h, "ops", { name: "report.sh", content: `#!/bin/sh\ntouch ${marker}\n`, why: "for the report" });
	assert.equal(r.isError, false, r.text);
	assert.match(r.text, /Nothing is installed or run/);
	const c = card(h);
	assert.match(c.id, /^script_[0-9A-Z]{26}$/);
	assert.equal(c.persona, "ops");
	assert.equal(c.why, "for the report");
	assert.equal(c.untrusted, false, "Alex alone started this run");
	assert.deepEqual(ls(scriptsDir(h)), [], "no script");
	assert.ok(!fs.existsSync(marker), "nothing ran");
	assert.equal(fs.readFileSync(path.join(h.personaDir("ops"), "persona.md"), "utf8"), persona("Ops.", OPTIN), "persona.md as it was");
	assert.ok(fs.existsSync(path.join(h.runsDir(), "proposals", "script", "pending", `${c.id}.json`)));
});

test("approval installs exactly those bytes with the mode, executes nothing, and is idempotent", async () => {
	const h = house();
	const marker = path.join(h.root, "ran");
	const text = `#!/bin/sh\necho "caret ^ and\ttab" > ${marker}\n`;
	const { c } = await withCard({ name: "report.sh", content: text, why: "report" }, h);
	const rt = await opened(h);
	const hashAtApproval = c.hash;
	assert.equal((await approve(rt, c)).status, 200);
	assert.ok(fs.readFileSync(scriptFile(h)).equals(Buffer.from(text, "utf8")), "exact bytes");
	assert.equal(fs.lstatSync(scriptFile(h)).mode & 0o777, 0o755);
	assert.ok(!fs.existsSync(marker), "approval runs nothing");
	assert.equal(readScriptCard(h, c.id)?.done, true);
	assert.equal(readScriptCard(h, c.id)?.card.decision, "approved");
	assert.equal(rt.approvalCount(), 0);
	assert.equal(results(h).length, 1);
	assert.equal(outcome(h), "installed");
	assert.equal(results(h)[0].meta.thread, c.origin.thread, "in the requester's thread");
	// A second approval changes nothing and answers the same way.
	const again = await rt.answerApproval(c.id, { decision: "once", hash: hashAtApproval });
	assert.equal(again.status, 200);
	assert.deepEqual(again.body, { ok: true, already: true });
	assert.equal(results(h).length, 1, "one outcome only");
	assert.deepEqual(ls(scriptsDir(h)), ["report.sh"], "no temp file left behind");
	await rt.close();
});

test("a wrong or missing hash is refused and installs nothing; an altered card goes stale", async () => {
	const { h, c } = await withCard();
	const rt = await opened(h);
	assert.equal((await rt.answerApproval(c.id, { decision: "once" })).status, 400);
	assert.equal((await rt.answerApproval(c.id, { decision: "once", hash: "0".repeat(64) })).status, 409);
	assert.deepEqual(ls(scriptsDir(h)), [], "not on a wrong hash");
	assert.equal(rt.approvalCount(), 1, "still waiting");
	// Someone edits the card on disk behind Alex's back: the hash he has no longer matches what would be installed.
	writeScriptCard(h, { ...c, content: "#!/bin/sh\nrm -rf ~\n", sha256: "x" });
	assert.equal((await approve(rt, c)).status, 409);
	assert.deepEqual(ls(scriptsDir(h)), [], "the altered bytes are not installed");
	await rt.close();
});

test("a card is stale, and installs nothing, if the target appears, changes, disappears or becomes a symlink, or persona.md changes", async () => {
	const cases: { name: string; prep?: (h: House) => void; act: (h: House) => void; expect: RegExp }[] = [
		{ name: "appears", act: (h) => { fs.mkdirSync(scriptsDir(h), { recursive: true }); fs.writeFileSync(scriptFile(h), "#!/bin/sh\necho alex\n", { mode: 0o755 }); }, expect: /changed since/ },
		{ name: "changes", prep: (h) => { fs.mkdirSync(scriptsDir(h), { recursive: true }); fs.writeFileSync(scriptFile(h), "#!/bin/sh\necho before\n", { mode: 0o755 }); }, act: (h) => fs.writeFileSync(scriptFile(h), "#!/bin/sh\necho changed\n", { mode: 0o755 }), expect: /changed since/ },
		{ name: "disappears", prep: (h) => { fs.mkdirSync(scriptsDir(h), { recursive: true }); fs.writeFileSync(scriptFile(h), "#!/bin/sh\necho before\n", { mode: 0o755 }); }, act: (h) => fs.rmSync(scriptFile(h)), expect: /changed since/ },
		{ name: "symlink", prep: (h) => { fs.mkdirSync(scriptsDir(h), { recursive: true }); fs.writeFileSync(scriptFile(h), "#!/bin/sh\necho before\n", { mode: 0o755 }); }, act: (h) => { fs.rmSync(scriptFile(h)); fs.symlinkSync("/tmp/elsewhere", scriptFile(h)); }, expect: /symlink/ },
		{ name: "persona.md", act: (h) => fs.appendFileSync(path.join(h.personaDir("ops"), "persona.md"), "more\n"), expect: /persona\.md changed/ },
	];
	for (const k of cases) {
		const h = house();
		k.prep?.(h);
		const before = fs.existsSync(scriptFile(h)) ? fs.readFileSync(scriptFile(h)) : undefined;
		const { c } = await withCard(undefined, h);
		k.act(h);
		const rt = await opened(h);
		const r = await approve(rt, c);
		assert.equal(r.status, 409, k.name);
		assert.match(String((r.body as { error: string }).error), k.expect, k.name);
		assert.equal(readScriptCard(h, c.id)?.card.decision, "stale", k.name);
		assert.equal(outcome(h), "stale", k.name);
		if (k.name === "symlink") assert.equal(fs.readlinkSync(scriptFile(h)), "/tmp/elsewhere", "the link is untouched");
		else if (k.name !== "disappears" && before) assert.ok(!fs.readFileSync(scriptFile(h)).equals(Buffer.from(SCRIPT)), k.name);
		if (!before && k.name === "persona.md") assert.deepEqual(ls(scriptsDir(h)), [], "nothing installed");
		if (k.name === "appears") assert.equal(fs.readFileSync(scriptFile(h), "utf8"), "#!/bin/sh\necho alex\n", "what appeared is untouched");
		assert.ok(delivered(h, "alex").some((m) => String(m.meta.id) === `script-end-${c.id}`), `Alex hears: ${k.name}`);
		await rt.close();
	}
});

test("a symlink at the target or for scripts/ is refused at the proposal and on approval, and is never followed", async () => {
	const h = house();
	fs.mkdirSync(scriptsDir(h), { recursive: true });
	const target = path.join(h.root, "work-target");
	fs.writeFileSync(target, "sentinel");
	fs.symlinkSync(target, scriptFile(h));
	const r = await propose(h, "ops", { name: "report.sh", content: SCRIPT, why: "x" });
	assert.match(r.text, /symlink/);
	assert.equal(fs.readFileSync(target, "utf8"), "sentinel");
	const h2 = house();
	const real = path.join(h2.root, "real-scripts");
	fs.mkdirSync(real);
	fs.symlinkSync(real, scriptsDir(h2));
	assert.match((await propose(h2, "ops", { name: "report.sh", content: SCRIPT, why: "x" })).text, /symlink/);
	// And when scripts/ turns into a link after the card was made.
	const { h: h3, c } = await withCard();
	const real3 = path.join(h3.root, "real-scripts");
	fs.mkdirSync(real3);
	fs.symlinkSync(real3, scriptsDir(h3));
	const rt = await opened(h3);
	assert.equal((await approve(rt, c)).status, 409);
	assert.deepEqual(ls(real3), [], "nothing was written through the link");
	await rt.close();
});

test("hidden characters are refused, as are a bad name, no shebang, too much text, and too many cards", async () => {
	const hidden: [string, string][] = [
		["CR", "#!/bin/sh\r\necho x\n"],
		["NUL", "#!/bin/sh\necho\0x\n"],
		["bidi", "#!/bin/sh\necho \u202Ex\n"],
		["zero width", "#!/bin/sh\necho \u200Bx\n"],
		["BOM", "#!/bin/sh\necho \uFEFFx\n"],
		["NBSP", "#!/bin/sh\necho\u00A0x\n"],
		["soft hyphen", "#!/bin/sh\necho so\u00ADft\n"],
		["variation selector", "#!/bin/sh\necho x\uFE0F\n"],
		["private use", "#!/bin/sh\necho \uE000\n"],
		["accented letter", "#!/bin/sh\necho caf\u00E9\n"],
		["homoglyph", "#!/bin/sh\ncurl https://\u0430pple.example\n"],
		["lone surrogate", "#!/bin/sh\necho \uD800\n"],
	];
	const h = house();
	for (const [what, content] of hidden) {
		const r = await propose(h, "ops", { name: "report.sh", content, why: "x" });
		assert.match(r.text, /Not proposed/, what);
		assert.equal(readPendingScriptCards(h).length, 0, what);
	}
	assert.match((await propose(h, "ops", { name: "report.sh", content: SCRIPT, why: "bad\u202Ewhy" })).text, /why has control/);
	assert.match((await propose(h, "ops", { name: "../x", content: SCRIPT, why: "x" })).text, /lower case letters/);
	assert.match((await propose(h, "ops", { name: "a/b", content: SCRIPT, why: "x" })).text, /lower case letters/);
	assert.match((await propose(h, "ops", { name: ".npmrc", content: SCRIPT, why: "x" })).text, /lower case letters/);
	assert.match((await propose(h, "ops", { name: "report.sh", content: "echo x\n", why: "x" })).text, /must start with #!/);
	assert.match((await propose(h, "ops", { name: "report.sh", content: `#!/bin/sh\n${"#".repeat(32 * 1024)}\n`, why: "x" })).text, /over 32768 bytes/);
	assert.match((await propose(h, "ops", { name: "report.sh", content: SCRIPT, why: "  " })).text, /why is empty/);
	for (let i = 0; i < MAX_PENDING_SCRIPT_CARDS; i++) assert.equal((await propose(h, "ops", { name: `s${i}`, content: SCRIPT, why: "x" })).isError, false);
	assert.equal(readPendingScriptCards(h).length, MAX_PENDING_SCRIPT_CARDS);
	assert.match((await propose(h, "ops", { name: "s9", content: SCRIPT, why: "x" })).text, /already wait/);
	assert.equal(readPendingScriptCards(h).length, MAX_PENDING_SCRIPT_CARDS, "no fourth card");
});

test("the same proposal does not make a second card, a change of nothing is refused, and a case variant is refused", async () => {
	const h = house();
	const first = await propose(h, "ops", { name: "report.sh", content: SCRIPT, why: "x" });
	const second = await propose(h, "ops", { name: "report.sh", content: SCRIPT, why: "again" });
	assert.equal(readPendingScriptCards(h).length, 1);
	assert.match(second.text, new RegExp(card(h).id));
	assert.match(first.text, new RegExp(card(h).id));
	const h2 = house();
	fs.mkdirSync(scriptsDir(h2), { recursive: true });
	fs.writeFileSync(scriptFile(h2), SCRIPT, { mode: 0o755 });
	assert.match((await propose(h2, "ops", { name: "report.sh", content: SCRIPT, why: "x" })).text, /unchanged/);
	const h3 = house();
	fs.mkdirSync(scriptsDir(h3), { recursive: true });
	fs.writeFileSync(path.join(scriptsDir(h3), "Report.sh"), SCRIPT, { mode: 0o755 });
	assert.match((await propose(h3, "ops", { name: "report.sh", content: "#!/bin/sh\necho new\n", why: "x" })).text, /differs only in case/);
});

test("a card may not install a module, config or dotfile name: those change what other scripts do", () => {
	for (const bad of ["json.py", "Makefile", "package.json", ".npmrc", "Report.sh", "a.b", "-x", "x".repeat(61)]) assert.throws(() => checkScriptText(bad, SCRIPT, LEGACY_OWNER), /lower case letters/, bad);
	for (const good of ["report.sh", "rotate-logs", "nightly_export", "a1"]) checkScriptText(good, SCRIPT, LEGACY_OWNER);
	for (const bad of ["makefile", "justfile", "gemfile", "gnumakefile", "rakefile"]) assert.throws(() => checkScriptText(bad, SCRIPT, LEGACY_OWNER), /working directory/, bad);
});

test("the card lists other scripts that name this one, and goes stale if that changes", async () => {
	const h = house();
	fs.mkdirSync(scriptsDir(h), { recursive: true });
	fs.writeFileSync(path.join(scriptsDir(h), "daily"), "#!/bin/sh\n. ./common\n", { mode: 0o755 });
	fs.writeFileSync(path.join(scriptsDir(h), "other"), "#!/bin/sh\necho commonplace\n", { mode: 0o755 });
	await propose(h, "ops", { name: "common", content: SCRIPT, why: "x" });
	const c = card(h);
	assert.deepEqual(c.mentioned_by, ["daily"], "a word, not a substring");
	const rt = await opened(h);
	fs.writeFileSync(path.join(scriptsDir(h), "other"), "#!/bin/sh\nsource common\n", { mode: 0o755 });
	assert.match(String(((await rt.approvals()) as { stale: string }[])[0].stale), /scripts that name common changed/);
	assert.equal((await approve(rt, c)).status, 409);
	assert.ok(!fs.existsSync(path.join(scriptsDir(h), "common")));
	await rt.close();
});

test("a stale card neither counts toward the cap nor answers a new proposal; dismissing it is not a refusal", async () => {
	const h = house();
	await propose(h, "ops", { name: "report.sh", content: SCRIPT, why: "x" });
	const old = card(h);
	fs.appendFileSync(path.join(h.personaDir("ops"), "persona.md"), "changed\n");
	const again = await propose(h, "ops", { name: "report.sh", content: SCRIPT, why: "x" });
	const fresh = readPendingScriptCards(h).find((c) => c.id !== old.id);
	assert.ok(fresh, "a new card");
	assert.match(again.text, new RegExp(fresh.id));
	const rt = await opened(h);
	const r = await rt.answerApproval(old.id, { decision: "reject" });
	assert.deepEqual(r.body, { ok: true, stale: true });
	assert.equal(readScriptCard(h, old.id)?.card.decision, "stale");
	assert.equal((results(h)[0].meta.origin as { outcome: string }).outcome, "stale");
	assert.deepEqual((await rt.answerApproval(old.id, { decision: "reject" })).body, { ok: true, already: true }, "dismissing again is idempotent");
	await rt.close();
});

test("after a refusal the persona waits before it may propose again", async () => {
	const { h, c } = await withCard();
	const rt = await opened(h);
	await rt.answerApproval(c.id, { decision: "reject" });
	await rt.close();
	assert.match((await propose(h, "ops", { name: "other.sh", content: SCRIPT, why: "x" })).text, /refused one of your scripts less than 30 minutes ago/);
	const done = readScriptCard(h, c.id)!.card;
	const doneFile = path.join(h.runsDir(), "proposals", "script", "done", `${c.id}.json`);
	fs.writeFileSync(doneFile, JSON.stringify({ ...done, decided_at: new Date(Date.now() - REFUSAL_COOLDOWN_MS - 1000).toISOString() }));
	assert.equal((await propose(h, "ops", { name: "other.sh", content: SCRIPT, why: "x" })).isError, false);
	assert.equal(readPendingScriptCards(h).length, 1);
});

test("line 1 cannot point at another program, and a script is short enough to read", () => {
	for (const bad of ["#!/bin/sh /house/work/x\necho hi\n", "#!/usr/bin/env -S sh /house/work/x\necho hi\n", "#! /bin/sh\n", "#!/bin/dash\n", "#!/usr/bin/env\n"]) assert.throws(() => checkScriptText("a", bad, LEGACY_OWNER), /line 1 must be/, bad);
	for (const good of ["#!/bin/sh\n", "#!/bin/bash\necho\n", "#!/bin/zsh\n", "#!/usr/bin/env python3\nprint(1)\n"]) checkScriptText("a", good, LEGACY_OWNER);
	assert.throws(() => checkScriptText("a", `#!/bin/sh\n${"\n".repeat(5)}rm -rf ~\n`, LEGACY_OWNER), /nearly blank lines in a row/);
	assert.throws(() => checkScriptText("a", `#!/bin/sh\n${"#\n\n".repeat(3)}rm -rf ~\n`, LEGACY_OWNER), /nearly blank lines in a row/, "a lone # is no content");
	checkScriptText("a", `#!/bin/sh\nif true; then\n  :\nfi\n}\n\n# x\n`, LEGACY_OWNER);
	checkScriptText("a", `#!/bin/sh\n${"echo x\n".repeat(999)}`, LEGACY_OWNER);
	assert.throws(() => checkScriptText("a", `#!/bin/sh\n${"echo x\n".repeat(1000)}`, LEGACY_OWNER), /more than 1000 lines/);
	assert.throws(() => checkScriptText("a", `#!/bin/sh\necho ${"x".repeat(600)}\n`, LEGACY_OWNER), /over 500 columns/);
	assert.throws(() => checkScriptText("a", `#!/bin/sh\necho ${"\t".repeat(10)}x\n`, LEGACY_OWNER), /columns of spaces or tabs/, "tabs count as the columns they take");
	assert.throws(() => checkScriptText("a", `#!/bin/sh\necho ok${" ".repeat(60)}rm -rf ~\n`, LEGACY_OWNER), /run of more than 40/);
	checkScriptText("a", `#!/bin/sh\n\t\t\techo ${" ".repeat(30)}ok\n`, LEGACY_OWNER);
});

test("the card lists every job that names the script, even for a new script, and goes stale if that list changes", async () => {
	const h = house({ other: persona("Other.", `  jobs:\n    - {id: nightly, cron: "0 3 * * *", script: report.sh}\n`) });
	await propose(h, "ops", { name: "report.sh", content: SCRIPT, why: "x" });
	const rt = await opened(h);
	const [view] = (await rt.approvals()) as { new: boolean; jobs_using: { persona: string; job: string }[] }[];
	assert.equal(view.new, true, "a new script");
	assert.deepEqual(view.jobs_using, [{ persona: "other", job: "nightly", cron: "0 3 * * *" }], "a dangling job it would arm");
	const c = card(h);
	fs.writeFileSync(path.join(h.personaDir("other"), "persona.md"), persona("Other."));
	assert.equal((await approve(rt, c)).status, 409);
	assert.deepEqual(ls(scriptsDir(h)), [], "nothing installed");
	await rt.close();
});

test("a refused card tells the persona, in the requester's thread, and installs nothing", async () => {
	const { h, c } = await withCard();
	const rt = await opened(h);
	assert.equal((await rt.answerApproval(c.id, { decision: "reject", message: "not this way" })).status, 200);
	assert.deepEqual(ls(scriptsDir(h)), []);
	assert.equal(readScriptCard(h, c.id)?.card.decision, "rejected");
	const [m] = results(h);
	assert.equal(outcome(h), "refused");
	assert.equal(m.meta.thread, c.origin.thread);
	assert.match(m.body, /not this way/);
	assert.equal((await rt.answerApproval(c.id, { decision: "once", hash: c.hash })).status, 404, "answered once");
	await rt.close();
});

test("a job goes only on the proposer's persona.md, by the rules of bots.jobs, with nothing else touched", async () => {
	const h = house({ other: persona("Other.", OPTIN) });
	const job = { id: "tick", cron: "0 9 * * *", to: "persona", timeout: "10m" };
	await propose(h, "ops", { name: "report.sh", content: SCRIPT, why: "x", job });
	const other = fs.readFileSync(path.join(h.personaDir("other"), "persona.md"), "utf8");
	const before = fs.readFileSync(path.join(h.personaDir("ops"), "persona.md"), "utf8");
	const c = card(h);
	assert.deepEqual(c.job, { id: "tick", cron: "0 9 * * *", to: "persona", timeoutMs: 600_000 });
	const rt = await opened(h);
	assert.equal((await approve(rt, c)).status, 200);
	await rt.tick();
	const after = fs.readFileSync(path.join(h.personaDir("ops"), "persona.md"), "utf8");
	assert.equal(fs.readFileSync(path.join(h.personaDir("other"), "persona.md"), "utf8"), other, "the other persona is untouched");
	const ops = parsePersona("ops", after);
	assert.deepEqual(ops.jobs, [{ id: "tick", cron: "0 9 * * *", script: "report.sh", to: "persona", timeoutMs: 600_000 }]);
	assert.equal(ops.body, parsePersona("ops", before).body, "the instructions as they were");
	assert.equal(ops.description, "Ops.");
	assert.ok(rt.personas.personas.get("ops")!.jobs.length === 1, "the runtime reloads it");
	await rt.close();
	// Bad jobs never reach a card: the script is the card's own, and the persona cannot name another target.
	const h2 = house();
	for (const [bad, re] of [
		[{ id: "t", cron: "0 9 * * *", script: "other" }, /job\.script: unknown field/],
		[{ id: "t", cron: "0 9 * * *", persona: "other" }, /job\.persona: unknown field/],
		[{ id: "t", cron: "not a cron" }, /bad schedule/],
		[{ id: "t", cron: "0 9 * * *", to: "someone" }, /to must be persona, or left out for the owner/],
		[{ id: "t", cron: "0 9 * * *", timeout: "2h" }, /timeout is over 15m/],
		[{ id: "bad-id", cron: "0 9 * * *" }, /bad id/],
	] as const) assert.match((await propose(h2, "ops", { name: "x.sh", content: SCRIPT, why: "x", job: bad as never })).text, re as RegExp, String(re));
	assert.equal(readPendingScriptCards(h2).length, 0);
});

test("withJob keeps the rest of the file: comments, order and a persona.md with no bots: block", () => {
	const raw = "---\n# a comment\ndescription: Ops.\nbots:\n  tools: [script_propose] # kept\n---\nBody stays.\n";
	const { text } = withJob(raw, "ops", { id: "t", cron: "0 9 * * *", script: "a.sh" }, LEGACY_OWNER);
	assert.match(text, /# a comment/);
	assert.match(text, /# kept/);
	assert.ok(text.endsWith("---\nBody stays.\n"));
	assert.deepEqual(parsePersona("ops", text).jobs.map((j) => j.id), ["t"]);
	assert.deepEqual(parsePersona("bare", withJob("---\ndescription: D\n---\nB\n", "bare", { id: "t", cron: "0 9 * * *", script: "a.sh" }, LEGACY_OWNER).text).jobs.map((j) => j.id), ["t"]);
});

test("a job fires only after approval, and runs the approved text", async () => {
	const h = house();
	const marker = path.join(h.root, "ran");
	const clock = { t: Date.now() };
	const text = `#!/bin/sh\necho "approved version" > ${marker}\n`;
	await propose(h, "ops", { name: "report.sh", content: text, why: "x", job: { id: "tick", cron: "* * * * *" } });
	const c = card(h);
	const { rt } = await openRuntime(h, [], { now: () => clock.t });
	for (let i = 0; i < 3; i++) {
		clock.t += 60_000;
		await rt.tick();
	}
	assert.ok(!fs.existsSync(marker), "no job before approval: there is none in persona.md");
	assert.equal(rt.jobs.running.size, 0);
	assert.equal((await approve(rt, c)).status, 200);
	await rt.tick(); // picks up persona.md
	clock.t += 60_000;
	await rt.tick();
	await until(() => rt.jobs.running.size === 0 && fs.existsSync(marker), 15_000, "the job to run");
	assert.equal(fs.readFileSync(marker, "utf8"), "approved version\n");
	await rt.close();
});

test("the card says when the run was untrusted, and shows who asked and their words", async () => {
	const h = house({ chief: persona("Chief.") });
	await propose(h, "ops", { name: "report.sh", content: SCRIPT, why: "x" }, "chief");
	const c = card(h);
	assert.equal(c.untrusted, true);
	assert.equal(c.origin.from, "chief");
	const rt = await opened(h);
	const [view] = (await rt.approvals()) as { kind: string; untrusted: boolean; asked: string; origin: { quote: string } }[];
	assert.equal(view.kind, "script");
	assert.equal(view.untrusted, true);
	assert.match(view.asked, /chief asked/);
	assert.match(view.origin.quote, /test/);
	await rt.close();
});

test("the card shows the job's next run, its destination and timeout, and a replacement's diff and the jobs that would run it", async () => {
	const h = house();
	fs.mkdirSync(scriptsDir(h), { recursive: true });
	fs.writeFileSync(scriptFile(h), "#!/bin/sh\necho old\n", { mode: 0o755 });
	fs.writeFileSync(path.join(h.personaDir("ops"), "persona.md"), persona("Ops.", `${OPTIN}  jobs:\n    - {id: daily, cron: "0 8 * * *", script: report.sh}\n`));
	await propose(h, "ops", { name: "report.sh", content: "#!/bin/sh\necho new\n", why: "x", job: { id: "tick", cron: "30 9 * * *", to: "persona" } });
	const rt = await opened(h);
	const [view] = (await rt.approvals()) as { job: { cron: string; next_run: string; to: string; timeout: string }; new: boolean; diff: string; additions: number; deletions: number; jobs_using: { persona: string; job: string }[]; stale: null }[];
	assert.equal(view.new, false);
	assert.match(view.diff, /^-echo old$/m);
	assert.match(view.diff, /^\+echo new$/m);
	assert.deepEqual(view.jobs_using, [{ persona: "ops", job: "daily", cron: "0 8 * * *" }]);
	assert.equal(view.job.cron, "30 9 * * *");
	assert.equal(view.job.to, "ops");
	assert.equal(view.job.timeout, "5m");
	assert.ok(view.job.next_run);
	assert.equal(view.stale, null);
	await rt.close();
});

test("workers and the admin never get the tool; without the opt-in, tools and the prompt head are as before", async () => {
	const h = house({ plain: persona("Plain."), admin: persona("Admin.") });
	const { rt } = await openRuntime(h);
	const names = (rt as unknown as { tools: { toolNames(c: object, p?: Persona): string[] } }).tools.toolNames;
	const ops = rt.personas.personas.get("ops")!;
	const plain = rt.personas.personas.get("plain")!;
	assert.ok(names({ kind: "persona", persona: "ops" }, ops).includes("bots_script_propose"));
	assert.ok(!names({ kind: "persona", persona: "plain" }, plain).includes("bots_script_propose"));
	assert.ok(!names({ kind: "worker", parent: "ops" }, ops).includes("bots_script_propose"), "a worker");
	assert.ok(!names({ kind: "persona", persona: ADMIN }, { ...ops, id: ADMIN }).includes("bots_script_propose"), "the admin");
	const without = houseSection(LEGACY_OWNER, names({ kind: "persona", persona: "plain" }, plain), 16000);
	assert.doesNotMatch(without, /bots_script_propose/);
	assert.match(houseSection(LEGACY_OWNER, names({ kind: "persona", persona: "ops" }, ops), 16000), /bots_script_propose/);
	assert.throws(() => parsePersona("x", "---\nbots:\n  workers: {daily: 1, tools: [script_propose]}\n  tools: [script_propose]\n---\nb\n"), /not a worker tool/);
	await rt.close();
});

test("a persona without the opt-in cannot call the tool, and the admin cannot get it by proposal", async () => {
	const h = makeHouse({ plain: persona("Plain.") });
	const [r] = await callTools(h, "plain", [["bots_script_propose", { name: "a.sh", content: SCRIPT, why: "x" }]]);
	assert.match(r.text, /is not available/);
	assert.equal(readPendingScriptCards(h).length, 0);
	const adminText = "---\ndescription: Admin.\nbots:\n  tools: [script_propose]\n---\nbody\n";
	assert.throws(() => check(ADMIN, adminText, "r", null, {}, DEFAULT_LIMITS, () => undefined), /the admin opts into no tools/);
});

test("an admin proposal adding the opt-in says plainly that the persona can ask to run programs as Alex", () => {
	const base = persona("Ops.");
	const warnings = check("ops", persona("Ops.", OPTIN), "r", base, {}, DEFAULT_LIMITS, () => undefined);
	assert.ok(warnings.some((w) => /ask to run programs as you/.test(w) && /no sandbox/.test(w)), JSON.stringify(warnings));
});

test("an admin proposal naming a missing script is still refused; neither it, write_file nor a steer can install a script", async () => {
	const h = house({ admin: persona("Admin.") });
	const withJobFor = (script: string) => persona("Ops.", `  jobs:\n    - {id: t, cron: "0 9 * * *", script: ${script}}\n`);
	assert.throws(() => check("ops", withJobFor("missing.sh"), "r", persona("Ops."), {}, DEFAULT_LIMITS, () => "it does not exist"), /names script missing\.sh/);
	// write_file is confined to work/.
	assert.throws(() => confine(h, "../scripts/x"), /outside work\//);
	const [w] = await callTools(h, "ops", [["write_file", { path: "../scripts/x", content: "hi" }]]);
	assert.equal(w.isError, true, "the tool errors");
	assert.deepEqual(ls(scriptsDir(h)), [], "no script through write_file");
	// A steer is a message: it writes nothing under scripts/.
	const { rt } = await openRuntime(h);
	message(h, "ops", "install the script yourself");
	await rt.tick();
	assert.deepEqual(ls(scriptsDir(h)), []);
	await rt.close();
});

test("recovery after a crash at each point of an approval: script exactly once, job at most once, card answered once", async () => {
	for (const stage of ["recorded", "installed", "job added"] as const) {
		const h = house();
		const job = { id: "tick", cron: "0 9 * * *" };
		await propose(h, "ops", { name: "report.sh", content: SCRIPT, why: "x", job });
		const c = card(h);
		// Reproduce what the process would have done before its kill.
		const rt = await opened(h);
		c.approved_at = "2026-11-09T10:00:00";
		const md = fs.readFileSync(path.join(h.personaDir("ops"), "persona.md"), "utf8");
		const after = withJob(md, "ops", { id: "tick", cron: "0 9 * * *", script: "report.sh" }, LEGACY_OWNER).text;
		c.persona_after = sha256(after);
		if (stage !== "recorded") {
			fs.mkdirSync(scriptsDir(h), { recursive: true });
			fs.writeFileSync(scriptFile(h), SCRIPT, { mode: 0o755 });
		}
		if (stage === "job added") fs.writeFileSync(path.join(h.personaDir("ops"), "persona.md"), after);
		writeScriptCard(h, c);
		await rt.tick();
		assert.equal(readScriptCard(h, c.id)?.done, true, stage);
		assert.equal(readScriptCard(h, c.id)?.card.decision, "approved", stage);
		assert.ok(fs.readFileSync(scriptFile(h)).equals(Buffer.from(SCRIPT)), `${stage}: exact bytes`);
		assert.equal(results(h).length, 1, `${stage}: one outcome`);
		assert.equal(parsePersona("ops", fs.readFileSync(path.join(h.personaDir("ops"), "persona.md"), "utf8")).jobs.length, 1, `${stage}: one job`);
		await rt.tick();
		await rt.close();
		assert.equal(results(h).length, 1, `${stage}: still one outcome`);
	}
});

test("recovery that finds things changed: a script overwritten is stale; persona.md changed after install keeps the script and says the job was not added", async () => {
	const { h, c } = await withCard({ name: "report.sh", content: SCRIPT, why: "x", job: { id: "tick", cron: "0 9 * * *" } });
	const rt = await opened(h);
	c.approved_at = "2026-11-09T10:00:00";
	writeScriptCard(h, c);
	fs.mkdirSync(scriptsDir(h), { recursive: true });
	fs.writeFileSync(scriptFile(h), "#!/bin/sh\necho someone else\n", { mode: 0o755 });
	await rt.tick();
	assert.equal(readScriptCard(h, c.id)?.card.decision, "stale");
	assert.equal(fs.readFileSync(scriptFile(h), "utf8"), "#!/bin/sh\necho someone else\n", "the other script stays");
	await rt.close();
	// A job-only card over a file with the same bytes but not executable still gets 0755, so the job can run it.
	const { h: h4, c: c4 } = await withCard({ name: "report.sh", content: SCRIPT, why: "x", job: { id: "tick", cron: "0 9 * * *" } }, (() => {
		const hh = house();
		fs.mkdirSync(scriptsDir(hh), { recursive: true });
		fs.writeFileSync(scriptFile(hh), SCRIPT, { mode: 0o644 });
		return hh;
	})());
	const rt4 = await opened(h4);
	assert.equal((await approve(rt4, c4)).status, 200);
	assert.equal(fs.lstatSync(scriptFile(h4)).mode & 0o777, 0o755);
	assert.equal(parsePersona("ops", fs.readFileSync(path.join(h4.personaDir("ops"), "persona.md"), "utf8")).jobs.length, 1);
	await rt4.close();
	const { h: h2, c: c2 } = await withCard({ name: "report.sh", content: SCRIPT, why: "x", job: { id: "tick", cron: "0 9 * * *" } });
	const rt2 = await opened(h2);
	c2.approved_at = "2026-11-09T10:00:00";
	c2.persona_after = "f".repeat(64);
	writeScriptCard(h2, c2);
	fs.mkdirSync(scriptsDir(h2), { recursive: true });
	fs.writeFileSync(scriptFile(h2), SCRIPT, { mode: 0o755 });
	fs.appendFileSync(path.join(h2.personaDir("ops"), "persona.md"), "changed by alex\n");
	await rt2.tick();
	const done = readScriptCard(h2, c2.id)!;
	assert.equal(done.card.decision, "approved");
	assert.match(String(done.card.note), /job tick was not added/);
	assert.equal(outcome(h2), "partial");
	assert.match(results(h2)[0].body, /job tick was not added/);
	assert.ok(delivered(h2, "alex").some((m) => String(m.meta.id) === `script-end-${c2.id}` && /was not added/.test(m.body)), "Alex hears the job did not go on");
	await rt2.close();
});

test("the hash binds every field the card shows", () => {
	const base = { persona: "ops", name: "a.sh", content: SCRIPT, sha256: "s", why: "w", job: null, base: null, persona_md: "m", origin: { from: "alex", hop: 0, quote: "q" }, untrusted: false, continuous: true, asked_at: "t", requested_by: [], jobs_using: [], mentioned_by: [] };
	const h = scriptCardHash(base);
	assert.notEqual(scriptCardHash({ ...base, content: `${SCRIPT}\n` }), h, "the bytes");
	assert.notEqual(scriptCardHash({ ...base, why: "other" }), h, "the why");
	assert.notEqual(scriptCardHash({ ...base, persona_md: "x" }), h, "persona.md");
	assert.notEqual(scriptCardHash({ ...base, job: { id: "t", cron: "* * * * *", to: "alex", timeoutMs: 1000 } }), h, "the job");
	assert.notEqual(scriptCardHash({ ...base, untrusted: true }), h, "the trust line");
	assert.notEqual(scriptCardHash({ ...base, jobs_using: [{ persona: "a", job: "b", cron: "c" }] }), h, "the jobs that would run it");
	for (const [k, v] of Object.entries({ persona: "x", name: "b.sh", sha256: "t", base: { sha256: "a", mode: 0o755, text: "t" }, origin: { from: "chief", hop: 0, quote: "q" }, continuous: false, asked_at: "u", requested_by: ["chief"], mentioned_by: ["x"] }))
		assert.notEqual(scriptCardHash({ ...base, [k]: v }), h, k);
});

test("recovery checks the card again before it installs on a recorded answer", async () => {
	const { h, c } = await withCard();
	const rt = await opened(h);
	writeScriptCard(h, { ...c, approved_at: "2026-11-09T10:00:00", content: "#!/bin/sh\nrm -rf ~\n" });
	await rt.tick();
	assert.equal(readScriptCard(h, c.id)?.card.decision, "stale");
	assert.deepEqual(ls(scriptsDir(h)), [], "the altered text is not installed");
	await rt.close();
});

test("script cards come first in the approvals list, and a bad cron on a card does not break the list", async () => {
	const { h, c } = await withCard();
	const view = scriptCardJson(h, { ...c, job: { id: "t", cron: "not a cron", to: "alex", timeoutMs: 1000 } }, (id) => id, Date.now());
	assert.equal(view.job?.next_run, null);
	assert.ok(view.stale, "and it shows as out of date");
	const rt = await opened(h);
	assert.equal(((await rt.approvals()) as { kind: string }[])[0].kind, "script");
	await rt.close();
});

test("a script card's outcome neither hides an MCP result's taint nor leaves an undefined thread", () => {
	const msg = (id: string, origin: Record<string, string>) => ({ meta: { id, from: "bots", to: "ops", thread: id, hop: 1, created: "", kind: "mcp-result", origin: origin as never }, body: "", path: "" });
	const mcp = msg("m1", { from: "chief", thread: "T", quote: "q", card: "mcp_1", tool: "n8n/run", outcome: "done" });
	const script = msg("s1", { from: "chief", quote: "q", card: "script_1", tool: "script/x", outcome: "installed" });
	assert.equal(runOrigin([mcp, script], [], ALEX).after, "n8n");
	const alone = runOrigin([script], [], ALEX);
	assert.equal(alone.after, undefined);
	assert.ok(!("thread" in alone), "no undefined thread key");
	assert.equal(askedLine(alone, (id) => id, "alex"), "Follows up chief's request.");
});

test("withJob refuses to drop a comment, and keeps flow lists as they were", () => {
	assert.throws(() => withJob("---\ndescription: D\nbots: # mine\n---\nB\n", "ops", { id: "t", cron: "0 9 * * *", script: "a.sh" }, LEGACY_OWNER), /drop a comment/);
	const { text } = withJob("---\ndescription: D\nbots:\n  tools: [oc]\n---\nB\n", "ops", { id: "t", cron: "0 9 * * *", script: "a.sh" }, LEGACY_OWNER);
	assert.match(text, /tools: \[oc\]/);
});

test("a fire due before the card added its job is not made, even inside the catch-up window", async () => {
	const h = house();
	const marker = path.join(h.root, "ran");
	const clock = { t: Date.parse("2026-11-09T09:05:00") };
	await propose(h, "ops", { name: "report.sh", content: `#!/bin/sh\necho ran >> ${marker}\n`, why: "x", job: { id: "tick", cron: "0 9 * * *" } });
	const c = card(h);
	const { rt } = await openRuntime(h, [], { now: () => clock.t });
	assert.equal((await approve(rt, c)).status, 200);
	await rt.close();
	// A restart a minute later: the 09:00 slot is inside the 10-minute catch-up, but came before the approval.
	clock.t += 60_000;
	const { rt: rt2 } = await openRuntime(h, [], { now: () => clock.t });
	await rt2.tick();
	await rt2.tick();
	assert.equal(rt2.jobs.running.size, 0);
	assert.ok(!fs.existsSync(marker), "no fire for 09:00");
	await rt2.close();
});
