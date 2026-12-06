// Persona proposals: the check rules, the diff, and the whole round trip through the admin's tools and Alex's answer.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { connectionsOf } from "../src/connections.ts";
import { unified } from "../src/diff.ts";
import { IndexDoc } from "../src/docs.ts";
import { archiveDest, browserGrantLine, check, checkDelete, Proposals, readPending, readProposal, sendersWarning, shellGrantLine, shellGrantLines, toolGrantLines, toolRiskLines, writePending } from "../src/proposal.ts";
import type { Owner } from "../src/owner.ts";
import { parsePersona } from "../src/persona.ts";
import { shellPathProblem } from "../src/shell-box.ts";
import { callTools, delivered, localCatalog, makeHouse, openRuntime, persona } from "./helpers.ts";

const OK = "---\ndescription: Greets.\nbots:\n  schedule: []\n---\nYou greet.\n";
const OC_WARNING = "oc reads any public web page the persona chooses, on this Mac, and can send anything it knows to any public site by choosing a URL";
const OC_CONTINUOUS = (t: string) => `oc brings in text from outside (the plugin local-tools says so), which enters ${t}'s conversation as data; ${t} keeps one conversation from run to run, so that text stays in it`;
/** The core's sentence for every tool declared read: the plugin cannot take it away, and it comes before the tool's other lines. */
const READ = (tool: string, t: string) => `${tool} is declared read, so it runs in any run, unattended ones included: it may still send what ${t} knows to any site it fetches`;
const OC_FRESH = (t: string) => `oc brings in text from outside (the plugin local-tools says so), which enters ${t}'s conversation as data`;
const fixture = (n: string) => fs.readFileSync(new URL(`./fixtures/personas/${n}.md`, import.meta.url), "utf8");

test("check: refusals", () => {
	const refuse: [string, string, string | null, RegExp][] = [
		["alex", OK, null, /reserved/],
		["Bad", OK, null, /not a persona id/],
		["x", OK.replace("Greets.", "a‮b"), null, /control, bidi/],
		["x", `${OK}${"x".repeat(33 * 1024)}`, null, /over 32768 bytes/],
		["x", "---\ndescription: &a G\nbots: {}\n---\nx\n", null, /anchor or alias/],
		["x", "---\ndescription: !!str G\n---\nx\n", null, /YAML tag/],
		["x", "---\nbots:\n  <<: {budget: 3}\n---\nx\n", null, /merge key/],
		["x", "---\ndescription: G\nmodel: gpt-9\n---\nx\n", null, /would not load: unknown key model/],
		["x", "---\nbots:\n  tools: [Bash]\n---\nx\n", null, /would not load/],
		["x", OK, OK, /changes nothing/],
		["admin", "---\ndescription: A\nbots:\n  tools: [oc]\n---\nx\n", null, /admin opts into no tools/],
		["admin", "---\ndescription: A\nbots:\n  workers: {}\n---\nx\n", null, /admin gets no workers/],
	];
	for (const [t, c, b, re] of refuse) assert.throws(() => check(t, c, "because", b), re, c);
	assert.throws(() => check("x", OK, " ", null), /reason is empty/);
});

test("check: warnings name what changes", async () => {
	const catalog = await localCatalog();
	assert.deepEqual(check("greeter", OK, "new", null), ["creates a new persona, greeter"]);
	const more = OK.replace("schedule: []", 'schedule: ["0 9 * * *"]\n  tools: [oc, vox]\n  workers: {daily: 2}').replace("Greets.", "Greets warmly.");
	assert.deepEqual(check("greeter", more, "r", OK, { catalog }), ["changes bots.schedule", "adds tools: oc, vox", READ("oc", "greeter"), OC_CONTINUOUS("greeter"), OC_WARNING, READ("vox", "greeter"), "vox speaks on your speaker", "gives greeter workers"]);
	const ops = check("ops", fixture("ops.migrated"), "migrate", fixture("ops"), { catalog });
	assert.ok(ops.includes("adds tools: check"));
	assert.ok(ops.includes("keys this runtime ignores: mode, permission"), `retired keys it keeps are named once: ${ops}`);
	const dropped = check("ops", fixture("ops.migrated").replace(/^mode: primary\n/m, "").replace(/^permission:\n(  .*\n)+/m, ""), "drop", fixture("ops.migrated"));
	assert.ok(!dropped.some((w) => /mode|permission/.test(w)), `dropping them is silent: ${dropped}`);
	const opened = check("ops", fixture("ops.migrated").replace('"*": deny', '"*": allow'), "open", fixture("ops.migrated"));
	assert.ok(!opened.some((w) => /changes permission/.test(w)), `the runtime reads no permission to change: ${opened}`);
	assert.throws(() => check("greeter", OK.replace("bots:", "permission:\n  shell: deny\nbots:"), "r", OK), /would not load: unknown key permission/, "retired keys are not added anew");
	assert.throws(() => check("greeter", OK.replace("bots:", "mode: primary\nbots:"), "new", null), /would not load: unknown key mode/);
	assert.throws(() => check("greeter", OK.replace("schedule: []", "schedule: []\n  mode: x"), "r", OK), /would not load: unknown key bots.mode/);
	assert.throws(() => check("greeter", OK.replace("schedule: []", "schedule: []\n  budget: 5"), "r", OK), /would not load: unknown key bots.budget/, "a proposal may not add budget");
	const carrying = OK.replace("schedule: []", "schedule: []\n  budget: 5");
	assert.deepEqual(check("greeter", carrying.replace("Greets.", "Greets warmly."), "r", carrying), ["bots: keys this runtime ignores: budget"], "a file that has it may keep it");
	const named = OK.replace("description:", "name: Greeter\ndescription:");
	assert.deepEqual(check("greeter", named, "r", OK), [], "a name is display text, like the description");
	assert.deepEqual(check("greeter", named.replace("Greeter", "The Greeter"), "r", named), []);
	assert.deepEqual(check("greeter", OK, "r", named), []);
	assert.throws(() => check("greeter", OK.replace("description:", `name: ${"x".repeat(41)}\ndescription:`), "r", OK), /would not load: name is over 40/);
	assert.equal(sendersWarning(["alex", "news"], "alex"), "asked for by news, not by you");
	assert.equal(sendersWarning(["alex"], "alex"), undefined);
});

test("check: raising a run limit is named with both values, on effective values", () => {
	const doc = (bots: string) => `---\ndescription: D\nbots:\n${bots}---\nx\n`;
	const base = doc("  turns: 40\n");
	assert.deepEqual(check("ops", doc("  turns: 100\n"), "r", base), ["raises bots.turns from 40 to 100"], "no generic changes bots.turns beside it");
	assert.deepEqual(check("ops", doc("  turns: 10\n"), "r", base), ["changes bots.turns"], "lowering is an ordinary change");
	assert.deepEqual(check("ops", doc("  timeout: 1h\n"), "r", doc("  timeout: 15m\n")), ["raises bots.timeout from 15m to 1h"]);
	assert.deepEqual(check("ops", doc("  runs_per_hour: 30\n"), "r", doc("  runs_per_hour: 15\n")), ["raises bots.runs_per_hour from 15 to 30"]);
	assert.deepEqual(check("ops", doc("  schedule: []\n"), "r", doc("  schedule: []\n  turns: 10\n")), ["raises bots.turns from 10 to 40"], "taking the key away falls back to a higher default");
	assert.deepEqual(check("ops", doc("  schedule: []\n  turns: 40\n"), "r", doc("  schedule: []\n")), ["changes bots.turns"], "writing out the default raises nothing");
	assert.deepEqual(check("nu", doc("  turns: 100\n"), "new", null), ["creates a new persona, nu", "raises bots.turns from 40 to 100"], "a new persona is compared with the house default");
	const house = { runsPerHour: 30, turns: 100, timeoutMs: 3_600_000 };
	assert.deepEqual(check("nu", doc("  turns: 100\n"), "new", null, {}, house), ["creates a new persona, nu"], "the house default here is 100");
	assert.deepEqual(check("ops", doc("  schedule: []\n  turns: 200\n"), "r", doc("  schedule: []\n"), {}, house), ["raises bots.turns from 100 to 200"]);
});

test("check: an added MCP entry that can change things is named, per tool or for the whole server", () => {
	const doc = (mcp: string) => `---\ndescription: D\nbots:\n  mcp: ${mcp}\n---\nx\n`;
	const base = doc("[n8n/search_workflows]");
	assert.deepEqual(check("ops", doc("[n8n/search_workflows, n8n/execute_workflow]"), "r", base), ["gives ops n8n/execute_workflow, which needs your approval unless you start a fresh-session run"]);
	assert.deepEqual(check("ops", doc("[n8n]"), "r", base), ["gives ops all of n8n, including tools that change or run things"]);
	assert.deepEqual(check("ops", doc("[n8n/search_workflows, n8n/get_workflow_details]"), "r", base), ["changes bots.mcp"], "another read is an ordinary change");
	assert.deepEqual(check("ops", doc("[n8n/get_workflow_details]"), "r", doc("[n8n/get_workflow_details, n8n/execute_workflow]")), ["changes bots.mcp"], "taking a tool away gives nothing");
	const fromNone = check("ops", doc("[n8n/execute_workflow]"), "r", `---\ndescription: D\n---\nx\n`);
	assert.ok(fromNone.includes("gives ops MCP server n8n"), `${fromNone}`);
	assert.ok(fromNone.includes("gives ops n8n/execute_workflow, which needs your approval unless you start a fresh-session run"), `${fromNone}`);
});

test("a delete needs every message of the run to be Alex's", () => {
	const h = house();
	assert.throws(() => checkDelete(h, "example", "r", ["alex", "chief"]), /Alex's own request/);
	assert.throws(() => checkDelete(h, "example", "r", []), /Alex's own request/);
	assert.throws(() => checkDelete(h, "example", "r", ["bots"]), /Alex's own request/);
	assert.deepEqual(checkDelete(h, "example", "r", ["alex", "bots"]), ["chief's persona.md still names example"], "a bots notice in the batch does not count against Alex");
	assert.deepEqual(checkDelete(h, "example", "r", ["alex"]), ["chief's persona.md still names example"]);
});

test("the diff has three lines of context and counts", () => {
	const old = Array.from({ length: 10 }, (_, i) => `line ${i + 1}\n`).join("");
	const d = unified(old, old.replace("line 5\n", "line five\n"));
	assert.equal(d.text, "@@ -2,7 +2,7 @@\n line 2\n line 3\n line 4\n-line 5\n+line five\n line 6\n line 7\n line 8\n");
	assert.deepEqual([d.additions, d.deletions], [1, 1]);
	assert.equal(unified("", "a\nb\n").text, "@@ -0,0 +1,2 @@\n+a\n+b\n");
});

const house = () =>
	makeHouse({ admin: persona("Admin."), example: persona("Example."), chief: persona("Chief.", "", "Ask example when needed.").replace("---\n", '---\nname: "Chief of Staff"\n') });

test("propose, see the card, approve with its hash: the file is written, the admin told", async () => {
	const h = house();
	const content = OK.replace("Greets.", "Greets everyone.");
	const r = await callTools(h, "admin", [
		["bots_persona_read", {}],
		["bots_persona_read", { persona: "example" }],
		["bots_persona_propose", { persona: "example", content, reason: "friendlier" }],
	]);
	assert.match(r[0].text, /^The cast \(id — name — description; a persona without a name has none\):\n- admin — Admin\.\n- chief — Chief of Staff — Chief\.\n- example — Example\./);
	assert.match(r[0].text, /address a persona by its id, also in bots_send/);
	assert.match(r[1].text, /^personas\/example\/persona\.md:\n\n---/);
	const id = /Proposed (prop_[0-9A-Z]{26}): change personas\/example\/persona\.md/.exec(r[2].text)![1];
	const [p] = readPending(h);
	assert.equal(p.id, id);
	assert.deepEqual(p.requested_by, ["alex"]);
	assert.ok(delivered(h, "alex").some((m) => m.meta.id === `prop-${id}` && /admin proposes to change personas\/example\/persona\.md \(requested by alex\): friendlier\./.test(m.body)));

	const { rt } = await openRuntime(h, []);
	const cards = (await rt.approvals()) as { id: string; hash: string; diff: string; additions: number }[];
	assert.equal(cards.length, 1);
	assert.match(cards[0].diff, /^-description: Example\.\n\+description: Greets everyone\./m);
	assert.equal((await rt.answerApproval(id, { decision: "once" })).status, 400);
	assert.equal((await rt.answerApproval(id, { decision: "once", hash: "0".repeat(64) })).status, 409);
	assert.equal((await rt.answerApproval(id, { decision: "maybe" })).status, 400);
	assert.deepEqual(await rt.answerApproval(id, { decision: "once", hash: cards[0].hash }), { status: 200, body: { ok: true } });
	assert.equal(fs.readFileSync(path.join(h.personaDir("example"), "persona.md"), "utf8"), content);
	assert.equal(readProposal(h, id)?.done, true);
	assert.equal(readProposal(h, id)?.p.decision, "approved");
	assert.ok(delivered(h, "admin").some((m) => /Alex approved your proposal/.test(m.body)));
	assert.equal((await rt.answerApproval(id, { decision: "once", hash: cards[0].hash })).status, 404);
	await rt.close();
});

test("a stale proposal is refused with what to do; a reject tells the admin why; a refused proposal says why", async () => {
	const h = house();
	const r = await callTools(h, "admin", [
		["bots_persona_propose", { persona: "example", content: OK, reason: "one" }],
		["bots_persona_propose", { persona: "chief", content: OK, reason: "two" }],
		["bots_persona_propose", { persona: "example", content: "no frontmatter", reason: "x" }],
	]);
	assert.match(r[2].text, /^Not proposed: the content must start with a --- frontmatter line/);
	const [a, b] = readPending(h);
	fs.appendFileSync(path.join(h.personaDir(a.target), "persona.md"), "edited by hand\n");
	const { rt } = await openRuntime(h, []);
	const stale = await rt.answerApproval(a.id, { decision: "once", hash: a.hash });
	assert.equal(stale.status, 409);
	assert.deepEqual(stale.body, { error: `${a.target} changed since admin proposed this; ask admin to propose again` });
	assert.equal(readProposal(h, a.id)?.p.decision, "stale");
	assert.deepEqual(await rt.answerApproval(b.id, { decision: "reject", message: "not now." }), { status: 200, body: { ok: true } });
	const told = delivered(h, "admin").map((m) => m.body);
	assert.ok(told.some((t) => t.startsWith(`Your proposal ${a.id} was not applied`)));
	assert.ok(told.some((t) => t.startsWith(`Alex rejected your proposal ${b.id} for personas/${b.target}/persona.md: not now.`)));
	assert.equal(rt.approvalCount(), 0);
	await rt.close();
});

test("file state alone never counts as Alex's answer; an approved answer cut short is finished", async () => {
	const h = house();
	await callTools(h, "admin", [["bots_persona_propose", { persona: "example", content: OK, reason: "r" }]]);
	await callTools(h, "admin", [["bots_persona_delete", { persona: "chief", reason: "r" }]]);
	const [w, d] = readPending(h).sort((a, b) => (a.action < b.action ? 1 : -1));
	fs.writeFileSync(path.join(h.personaDir("example"), "persona.md"), OK);
	fs.rmSync(path.join(h.personaDir("chief"), "persona.md"));
	const { rt } = await openRuntime(h, []);
	await rt.tick();
	assert.equal(rt.approvalCount(), 2, "a hand edit or a hand removal is not an approval");
	const gone = await rt.answerApproval(d.id, { decision: "once", hash: d.hash });
	assert.equal(gone.status, 409, "a delete whose persona.md is gone is stale");
	// Alex approved the write and the process died before the file was written: the next sweep writes it.
	fs.writeFileSync(path.join(h.personaDir("example"), "persona.md"), w.base!);
	writePending(h, { ...w, approved_at: "2026-11-07T12:00:00.000-05:00" });
	await rt.tick();
	await rt.close();
	assert.equal(fs.readFileSync(path.join(h.personaDir("example"), "persona.md"), "utf8"), OK);
	assert.equal(readProposal(h, w.id)?.p.decision, "approved");
});

test("done/ is authoritative: a pending card left beside its answer is dropped", async () => {
	const h = house();
	await callTools(h, "admin", [["bots_persona_propose", { persona: "example", content: OK, reason: "r" }]]);
	const [p] = readPending(h);
	const { rt } = await openRuntime(h, []);
	assert.equal((await rt.answerApproval(p.id, { decision: "reject" })).status, 200);
	writePending(h, p); // a crash between writing done/ and removing pending/
	assert.equal(readPending(h).length, 0);
	assert.equal(readProposal(h, p.id)?.done, true);
	assert.equal((await rt.answerApproval(p.id, { decision: "once", hash: p.hash })).status, 404);
	assert.ok(!fs.existsSync(path.join(h.runsDir(), "proposals", "pending", `${p.id}.json`)));
	await rt.close();
});

test("a delete needs Alex in the run; approved, the directory goes to the archive and the conversation is archived", async () => {
	const h = house();
	let r = await callTools(h, "admin", [["bots_persona_delete", { persona: "example", reason: "unused" }]], "chief");
	assert.match(r[0].text, /^Not proposed: a delete needs Alex's own request in this run/);
	r = await callTools(h, "admin", [
		["bots_persona_delete", { persona: "admin", reason: "x" }],
		["bots_persona_delete", { persona: "example", reason: "unused" }],
	]);
	assert.match(r[0].text, /the admin cannot be deleted/);
	const [p] = readPending(h);
	assert.equal(p.action, "delete");
	assert.deepEqual(p.warnings, ["chief's persona.md still names example"]);
	const { rt } = await openRuntime(h, [async () => (await import("@earendil-works/pi-ai")).fauxAssistantMessage("ok")]);
	await rt.personaConversation("example");
	const card = (await (await rt.approvals()) as { loses: { memory_lines: number; inbox_waiting: number } }[])[0];
	assert.equal(card.loses.memory_lines, 1);
	const out = await rt.answerApproval(p.id, { decision: "once", hash: p.hash });
	assert.equal(out.status, 200);
	const archived = (out.body as { archived_to: string }).archived_to;
	assert.match(archived, /^archive\/personas\/example-\d{8}-\d{6}$/);
	assert.ok(fs.existsSync(path.join(h.root, archived, "persona.md")));
	assert.ok(!fs.existsSync(h.personaDir("example")));
	const idx = await rt.harness.snapshot(IndexDoc, context);
	assert.equal(idx!.personas.example.at(-1)!.archived, true);
	assert.ok(delivered(h, "admin").some((m) => /example is deleted and its directory is in archive\/personas\/example-.* chief's persona\.md still names example/.test(m.body)));
	await rt.close();
	fs.mkdirSync(path.join(h.root, "archive", "personas", "zz-20261107-120000"), { recursive: true });
	assert.match(archiveDest(h, "zz", new Date(2026, 10, 7, 12, 0, 0).getTime()), /zz-20261107-120000-2$/);
});

test("a Cancel pressed while an approved delete is being carried out is refused, and the card ends once, approved", async () => {
	const h = house();
	await callTools(h, "admin", [["bots_persona_delete", { persona: "example", reason: "unused" }]]);
	const [p] = readPending(h);
	// The archive moves the folder at once, then waits (the conversation's archive is an await) until the test lets it go.
	let release!: () => void;
	const held = new Promise<void>((r) => (release = r));
	const told: string[] = [];
	const proposals = new Proposals({
		house: h,
		now: Date.now,
		log: () => {},
		name: (id) => id,
		notice: () => {},
		tell: (_who, text) => void told.push(text),
		emit: () => {},
		kick: () => {},
		running: () => false,
		archive: async (id) => {
			const dest = archiveDest(h, id, Date.now());
			fs.mkdirSync(path.dirname(dest), { recursive: true });
			fs.renameSync(h.personaDir(id), dest);
			await held;
			return path.relative(h.root, dest);
		},
	});
	const approving = proposals.answer(p.id, "once", { hash: p.hash });
	await new Promise((r) => setTimeout(r, 10));
	const cancel = await proposals.answer(p.id, "reject", {});
	assert.equal(cancel.status, 409);
	assert.match((cancel.body as { error: string }).error, /example is being deleted now/);
	await proposals.reconcile(); // the tick meanwhile: the delete in flight is left to its own answer
	release();
	assert.equal((await approving).status, 200);
	assert.equal(readProposal(h, p.id)?.p.decision, "approved");
	assert.equal(told.length, 1, "the admin is told once");
	assert.match(told[0], /example is deleted/);
	assert.equal((await proposals.answer(p.id, "reject", {})).status, 404, "after the delete, the card is answered");
});

test("a delete approved while its persona runs waits for that run to end", async () => {
	const h = house();
	await callTools(h, "admin", [["bots_persona_delete", { persona: "example", reason: "unused" }]]);
	const [p] = readPending(h);
	const { rt } = await openRuntime(h, []);
	rt.queue.adopt("example");
	const out = await rt.answerApproval(p.id, { decision: "once", hash: p.hash });
	assert.equal(out.status, 202);
	assert.ok(fs.existsSync(h.personaDir("example")), "not yet");
	assert.equal((await (await rt.approvals()) as { approved: boolean }[])[0].approved, true);
	rt.queue.finish("example");
	await rt.tick();
	assert.ok(!fs.existsSync(h.personaDir("example")), "deleted once the run ended");
	assert.equal(readProposal(h, p.id)?.p.decision, "approved");
	await rt.close();
});

test("a delete deferred while its persona ran goes stale if persona.md changed meanwhile", async () => {
	const h = house();
	await callTools(h, "admin", [["bots_persona_delete", { persona: "example", reason: "unused" }]]);
	const [p] = readPending(h);
	const { rt } = await openRuntime(h, []);
	rt.queue.adopt("example");
	assert.equal((await rt.answerApproval(p.id, { decision: "once", hash: p.hash })).status, 202);
	fs.appendFileSync(path.join(h.personaDir("example"), "persona.md"), "changed while it ran\n");
	rt.queue.finish("example");
	await rt.tick();
	await rt.close();
	assert.ok(fs.existsSync(h.personaDir("example")), "not deleted");
	assert.equal(readProposal(h, p.id)?.p.decision, "stale");
});

test("a proposal that grants shell or changes bots.shell spells out the paths, hosts and env, as Alex", () => {
	const house = makeHouse({});
	const out = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-shell-out-")));
	const base = "---\ndescription: K\nbots:\n  tools: [oc]\n---\nx\n";
	const granted = base.replace("tools: [oc]", "tools: [oc, shell]");
	const problem = (p: string) => shellPathProblem(house.root, p);
	assert.ok(check("kb", granted, "r", base, {}, undefined, undefined, problem).includes("shell runs commands as you, Alex, inside these limits: writes work/ only; reads in your home folder only those folders, its own folder and your git settings; reaches no network; gets no environment variables besides HOME, PATH and TMPDIR. What it writes in those folders runs later outside the sandbox if you or a launch agent runs it from there, and any shell can start your existing launch agents with launchctl kickstart"));
	const widened = granted.replace("shell]", `shell]\n  shell: {write: ["${out}"], read: ["${out}"], hosts: [github.com, "127.0.0.1:8199"], env: [KB_TOKEN]}`);
	const w = check("kb", widened, "r", granted, {}, undefined, undefined, problem);
	assert.ok(w.includes(`shell runs commands as you, Alex, inside these limits: writes work/ and ${out}; reads in your home folder only those folders, ${out}, its own folder and your git settings; reaches github.com, 127.0.0.1:8199 (a service on this Mac or its network); gets the environment variables KB_TOKEN besides HOME, PATH and TMPDIR. What it writes in those folders runs later outside the sandbox if you or a launch agent runs it from there, and any shell can start your existing launch agents with launchctl kickstart`), String(w));
	assert.ok(!w.some((x) => /changes bots.shell/.test(x)), "said once, in full");
	assert.throws(() => check("kb", widened.replace(out, path.join(house.root, "scripts")), "r", granted, {}, undefined, undefined, problem), /bots.shell.write: .*scripts is in the house/);
	assert.throws(() => check("kb", widened, "r", granted), /bots.shell.write: .* cannot be checked here/, "no disk to look at is a refusal");
	assert.deepEqual(check("kb", widened.replace("description: K", "description: KB"), "r", widened, {}, undefined, undefined, problem), [], "an unchanged block says nothing");
	const secret = widened.replace("env: [KB_TOKEN]", "env: [KB_TOKEN], secrets: [KNOWLEDGE_GITHUB_TOKEN]");
	assert.ok(check("kb", secret, "r", widened, {}, undefined, undefined, problem).includes("gives kb's shell the secret KNOWLEDGE_GITHUB_TOKEN (the file ~/.config/bots/secrets/KNOWLEDGE_GITHUB_TOKEN): every command it runs can read it and send it to a listed host"));
	assert.ok(!check("kb", secret.replace("description: K", "description: KB"), "r", secret, {}, undefined, undefined, problem).some((w) => /secret/.test(w)), "a kept secret is not announced again");
	const gone = path.join(out, "gone");
	fs.mkdirSync(gone);
	const withGone = widened.replace(`write: ["${out}"]`, `write: ["${out}", "${gone}"]`);
	fs.rmSync(gone, { recursive: true });
	assert.doesNotThrow(() => check("kb", withGone.replace("description: K", "description: KB"), "r", withGone, {}, undefined, undefined, problem), "a folder gone since blocks no other edit");
	assert.throws(() => check("kb", withGone, "r", widened, {}, undefined, undefined, problem), /gone does not exist/, "but is never added anew");
	const refusedBase = widened.replace(out, path.join(house.root, "runs"));
	assert.throws(() => check("kb", refusedBase.replace("description: K", "description: KB"), "r", refusedBase, {}, undefined, undefined, problem), /bots.shell.write: .*runs is in the house/, "a block that would not load is checked again, changed or not");
});

test("a proposal that grants connection operations lists each as a read or a write; the admin gets none", () => {
	const connections = connectionsOf({
		github: { type: "api", base_url: "https://api.github.com", description: "GitHub REST", operations: { get_issue: { method: "GET", path: "/i/{n}", read: true }, create_issue: { method: "POST", path: "/i", body: true } } },
	});
	const doc = (c: string) => `---\ndescription: Dev.\nbots:\n  connections: ${c}\n---\nYou code.\n`;
	const base = "---\ndescription: Dev.\n---\nYou code.\n";
	const w = check("dev", doc("{github: [get_issue, create_issue]}"), "r", base, { connections });
	assert.deepEqual(w, [
		"gives dev the connection github (GitHub REST): reads get_issue; writes create_issue, which need your approval unless you start a fresh-session run. The credential stays with the house",
		"holding a write grant, dev waits for your Keep for its memory notes, skills and schedule changes from a run you did not start",
	]);
	// Only what is new is named, and an unchanged grant adds no line.
	const more = check("dev", doc("{github: [get_issue, create_issue]}"), "r", doc("{github: [get_issue]}"), { connections });
	assert.deepEqual(
		more,
		["gives dev the connection github (GitHub REST): writes create_issue, which need your approval unless you start a fresh-session run. The credential stays with the house", "holding a write grant, dev waits for your Keep for its memory notes, skills and schedule changes from a run you did not start"],
		"a read-only grant before did not hold a gated tool: this is the first write",
	);
	assert.deepEqual(check("dev", doc("{github: [get_issue]}").replace("You code.", "You code well."), "r", doc("{github: [get_issue]}"), { connections }), []);
	assert.throws(() => check("dev", doc("{github: [nope]}"), "r", base, { connections }), /github has no operation nope/);
	assert.throws(() => check("admin", doc("{github: [get_issue]}"), "r", null, { connections }), /admin gets no connections/);
});

test("the card's shell sentence names the house's owner, and says only you when the owner is not named", () => {
	const base = "---\ndescription: K\nbots:\n  session: fresh\n  tools: [oc]\n---\nx\n";
	const next = base.replace("tools: [oc]", "tools: [oc, shell]");
	const sentence = (owner?: Owner) => check("kb", next, "r", base, {}, undefined, undefined, () => undefined, owner).find((x) => x.startsWith("shell runs commands as you"))!;
	assert.match(sentence(), /^shell runs commands as you, Alex, inside these limits/, "a legacy house, as before");
	assert.match(sentence({ id: "owner", name: "Sam", named: true, why: "new" }), /^shell runs commands as you, Sam, inside these limits/);
	assert.match(sentence({ id: "owner", name: "the owner", named: false, why: "new" }), /^shell runs commands as you inside these limits/);
});

test("the card's tool sentences are the shared helpers' sentences, and the owner word is a parameter", async () => {
	const catalog = await localCatalog();
	const base = "---\ndescription: K\nbots:\n  session: fresh\n  tools: [oc]\n---\nx\n";
	const next = base.replace("tools: [oc]", "tools: [oc, vox, script_propose, shell, browser]");
	const w = check("kb", next, "r", base, { catalog }, undefined, undefined, () => undefined);
	const before = parsePersona("kb", base);
	const parsed = parsePersona("kb", next);
	const tools = toolGrantLines("kb", before, parsed, catalog);
	assert.equal(tools.length, 4);
	assert.ok(tools[0].startsWith("adds tools: "));
	assert.ok(tools.includes(READ("vox", "kb")));
	assert.ok(tools.includes("vox speaks on your speaker") && tools.some((x) => /^kb can then ask to run programs as you, with no sandbox/.test(x)));
	const shell = shellGrantLine(parsed.shell, "Alex");
	assert.ok(shell.startsWith("shell runs commands as you, Alex, inside these limits"));
	const browser = browserGrantLine("kb", parsed, true, catalog);
	assert.ok(browser.startsWith("browser opens public https pages for kb") && browser.endsWith("oc still reads from outside, from this Mac."));
	assert.ok(browser.includes("It needs `node src/cli.ts browser setup` once on this Mac"), "the card still sends the owner to the command");
	assert.ok(!browserGrantLine("kb", parsed, false).includes("node src/cli.ts"), "the Setup page, which gates the browser itself, does not");
	for (const line of [...tools, shell, browser]) assert.equal(w.filter((x) => x === line).length, 1, line);
	assert.ok(shellGrantLine(parsed.shell, "Sam").startsWith("shell runs commands as you, Sam, inside"));
	assert.deepEqual(toolGrantLines("kb", parsed, parsed, catalog), [], "nothing added, nothing said");
});

test("the card says what oc and build allow, once, when they are added", async () => {
	const catalog = await localCatalog();
	const base = "---\ndescription: K\nbots:\n  tools: [kb_search]\n---\nx\n";
	const add = (tool: string, session = "") => base.replace("bots:\n  tools: [kb_search]", `bots:\n${session}  tools: [kb_search, ${tool}]`);
	const oc = check("kb", add("oc"), "r", base, { catalog });
	assert.deepEqual(oc, ["adds tools: oc", READ("oc", "kb"), OC_CONTINUOUS("kb"), OC_WARNING]);
	const fresh = check("kb", add("oc", "  session: fresh\n"), "r", base.replace("bots:\n", "bots:\n  session: fresh\n"), { catalog });
	assert.deepEqual(fresh, ["adds tools: oc", READ("oc", "kb"), OC_FRESH("kb"), OC_WARNING]);
	const build = check("kb", add("build"), "r", base, { catalog });
	assert.deepEqual(build, ["adds tools: build", "kb can then ask for changes to the bots' own code: each build pushes a branch with your git credentials and, for a GitHub repo, opens a pull request. Nothing merges without you"]);
	assert.deepEqual(check("kb", add("oc").replace("kb_search, oc", "kb_search, oc, build"), "r", add("oc"), { catalog }), ["adds tools: build", build[1]], "said when it is added, not on every later edit");
});

test("turning shell back on shows the full shell sentence again, secrets and connections included", () => {
	const block = "  shell: {secrets: [KB_TOKEN], connections: [kg]}\n";
	const doc = (tools: string) => `---\ndescription: K\nbots:\n  tools: ${tools}\n${block}---\nx\n`;
	const off = doc("[oc]");
	const on = doc("[oc, shell]");
	assert.ok(parsePersona("kb", off).warnings.includes("shell settings are kept for when shell is on again"));
	const w = check("kb", on, "r", off, {}, undefined, undefined, () => undefined);
	const parsed = parsePersona("kb", on);
	assert.ok(w.includes(shellGrantLine(parsed.shell, "Alex")), String(w));
	assert.ok(w.includes("gives kb's shell the secret KB_TOKEN (the file ~/.config/bots/secrets/KB_TOKEN): every command it runs can read it and send it to a listed host"), String(w));
	assert.ok(w.some((x) => x.startsWith("gives kb's shell the connection kg: every command it runs can send requests under kg with your credentials")), String(w));
	// Shell already on: the same block says nothing again.
	const still = check("kb", on.replace("description: K", "description: K2"), "r", on, {}, undefined, undefined, () => undefined);
	assert.ok(!still.some((x) => /shell/.test(x)), String(still));
	// Shell going off while the block stays: the card has nothing to say about the inert block but the loader's warning.
	assert.deepEqual(check("kb", off, "r", on), ["changes bots.tools", "shell settings are kept for when shell is on again"]);
});

test("the shell's lines and the tools' risk lines are shared helpers: the card repeats them in order, and the owner word is a parameter", async () => {
	const doc = (tools: string) => `---\ndescription: K\nbots:\n  tools: ${tools}\n  shell: {secrets: [KB_TOKEN], connections: [kg], hosts: [github.com]}\n---\nx\n`;
	const off = parsePersona("kb", doc("[oc]"));
	const on = parsePersona("kb", doc("[oc, shell]"));
	const lines = shellGrantLines("kb", off, on, {}, "Alex");
	assert.equal(lines.length, 3);
	assert.equal(lines[0], shellGrantLine(on.shell, "Alex"));
	assert.ok(lines[1].startsWith("gives kb's shell the secret KB_TOKEN") && lines[2].startsWith("gives kb's shell the connection kg"));
	const w = check("kb", doc("[oc, shell]"), "r", doc("[oc]"), {}, undefined, undefined, () => undefined);
	assert.deepEqual(w.slice(w.indexOf(lines[0])), lines, "the card carries them in this order, last");
	assert.ok(shellGrantLines("kb", off, on, {}, "")[0].startsWith("shell runs commands as you inside these limits"));
	assert.deepEqual(shellGrantLines("kb", on, on, {}, "Alex"), [], "a shell that already had them says nothing");
	assert.deepEqual(shellGrantLines("kb", on, off, {}, "Alex"), [], "shell going off says nothing about its block");
	// The risk lines are the list's lines without its first.
	const fresh = parsePersona("kb", "---\ndescription: K\nbots:\n  tools: [oc, vox]\n---\nx\n");
	const catalog = await localCatalog();
	assert.deepEqual(toolGrantLines("kb", undefined, fresh, catalog), ["adds tools: oc, vox", ...toolRiskLines("kb", undefined, fresh, catalog, true)]);
});

test("a card that sets shell settings while shell is off says they wait for shell; an unchanged block gets the plain warning; changing session restates nothing about oc", () => {
	const doc = (tools: string, block = "  shell: {hosts: [github.com]}\n", session = "") => `---\ndescription: K\nbots:\n${session}  tools: ${tools}\n${block}---\nx\n`;
	const KEPT = "shell settings are kept for when shell is on again";
	const SETS = "sets shell settings that take effect only when shell is on; turning shell on lists them in full";
	const off = doc("[oc]");
	assert.deepEqual(check("kb", doc("[oc]", "  shell: {hosts: [github.com, example.com]}\n"), "r", off), [SETS], "a changed block");
	assert.deepEqual(check("kb", doc("[oc]"), "r", doc("[oc]", "")), [SETS], "a new block");
	assert.deepEqual(check("kb", doc("[oc]").replace("description: K", "description: K2"), "r", off), [KEPT], "an unchanged block, whatever else changes");
	assert.deepEqual(check("kb", doc("[oc]", "  shell: {hosts: [github.com]}\n", "  session: fresh\n"), "r", off), ["changes bots.session", KEPT], "session says nothing about oc, which it already held");
});

test("the admin gets no shell settings either, kept or not", () => {
	const admin = (block: string) => `---\ndescription: A\nbots:\n  schedule: []\n${block}---\nx\n`;
	assert.throws(() => check("admin", admin("  shell: {hosts: [github.com]}\n"), "r", null), /the admin gets no shell settings/);
	assert.ok(check("admin", admin(""), "r", null));
});
