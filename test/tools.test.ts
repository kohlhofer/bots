// The house and file tools, called by a faux model in a real run on a scratch house.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ADMIN_TOOLS, DISPLAY_TOOLS, FILE_TOOLS, HOUSE_TOOLS, OPT_IN_GIVES, SURFACE_TOOLS } from "../src/tools/index.ts";
import { callTools, delivered, makeHouse, openRuntime, persona } from "./helpers.ts";

const cast = () =>
	makeHouse({
		example: persona("Example."),
		chief: persona("Chief."),
		admin: persona("Admin."),
		broken: "---\nnope: 1\n---\nx\n",
	});

test("bots_send: refusals, and a reply keeps the thread with hop + 1", async () => {
	const house = cast();
	const r = await callTools(house, "example", [
		["bots_send", { to: "example", text: "me" }],
		["bots_send", { to: "nobody", text: "x" }],
		["bots_send", { to: "worker:01A", text: "x" }],
		["bots_send", { to: "bots", text: "x" }],
		["bots_send", { to: "alex", text: "   " }],
		["bots_send", { to: "alex", text: "a‮b" }],
		["bots_send", { to: "alex", text: "x", thread: "../bad" }],
		["bots_send", { to: "broken", text: "hello" }],
		["bots_send", { to: "chief", text: "hi chief" }],
		["bots_send", { to: "alex", text: "hi alex" }],
	]);
	assert.equal(r[0].text, "Not sent: you cannot message yourself.");
	assert.match(r[1].text, /^Not sent: no persona named nobody\. Known: alex, (admin, chief|chief, admin)/);
	assert.equal(r[2].text, "Not sent: workers take no replies; spawn a new one.");
	assert.match(r[3].text, /is not a persona id or "alex" \(the owner\)/);
	assert.equal(r[4].text, "Not sent: the text is empty.");
	assert.equal(r[5].text, "Not sent: the text has control or bidi characters.");
	assert.equal(r[6].text, "Not sent: thread must be a message or thread id.");
	assert.match(r[7].text, /^Sent \S+ to broken .* Warning: broken has an error in persona\.md/);
	const toAlex = delivered(house, "alex").filter((m) => m.meta.from === "example");
	assert.equal(toAlex.length, 1);
	const wake = delivered(house, "example")[0];
	assert.equal(toAlex[0].meta.thread, wake.meta.id, "the reply keeps the sender's thread");
	assert.equal(toAlex[0].meta.hop, 1);
	assert.equal(delivered(house, "chief")[0].meta.hop, 1);
	assert.notEqual(delivered(house, "chief")[0].meta.thread, wake.meta.id, "a new conversation gets its own thread");
});

test("bots_ask sends a question and keeps it in memory; bots_remember appends one line", async () => {
	const house = cast();
	const r = await callTools(house, "example", [
		["bots_ask", { question: "Delete the\nold report?" }],
		["bots_remember", { note: "Alex likes\n short answers" }],
	]);
	assert.match(r[0].text, /End your turn now/);
	const q = delivered(house, "alex")[0];
	assert.equal(q.meta.kind, "question");
	const mem = fs.readFileSync(path.join(house.personaDir("example"), "memory.md"), "utf8");
	assert.match(mem, /asked Alex: Delete the old report\?\n/);
	assert.match(mem, /Z Alex likes short answers\n/);
});

test("bots_rewrite_memory replaces memory and keeps the old as memory.prev.md; a long memory needs the seen token", async () => {
	const house = cast();
	const file = path.join(house.personaDir("example"), "memory.md");
	fs.writeFileSync(file, "old notes\n");
	let r = await callTools(house, "example", [["bots_rewrite_memory", { content: "new notes" }]]);
	assert.equal(r[0].text, "Memory replaced (10 characters).");
	assert.equal(fs.readFileSync(file, "utf8"), "new notes\n");
	assert.equal(fs.readFileSync(path.join(house.personaDir("example"), "memory.prev.md"), "utf8"), "old notes\n");
	fs.writeFileSync(path.join(house.root, "bots.yaml"), "memory_chars: 20\n");
	fs.writeFileSync(file, "x".repeat(30));
	r = await callTools(house, "example", [["bots_rewrite_memory", { content: "short" }]]);
	const token = /seen: "([0-9a-f]{12})"/.exec(r[0].text)![1];
	assert.ok(r[0].text.includes("x".repeat(30)), "the whole file comes back");
	r = await callTools(house, "example", [["bots_rewrite_memory", { content: "short", seen: token }]]);
	assert.equal(r[0].text, "Memory replaced (6 characters).");
});

test("bots_schedule_set and bots_schedule_remove write schedule.json", async () => {
	const house = cast();
	let r = await callTools(house, "example", [
		["bots_schedule_set", { id: "weekly", note: "Look back", when: "0 9 * * 1" }],
		["bots_schedule_set", { id: "weekly", note: "Look back again", when: "0 10 * * 1" }],
		["bots_schedule_set", { id: "x", note: "x", when: "*/5 * * * *" }],
		["bots_schedule_set", { id: "Bad", note: "x", when: "0 9 * * 1" }],
	]);
	assert.match(r[0].text, /^Set weekly: recurring, cron 0 9 \* \* 1\. /);
	assert.match(r[1].text, /\(replaced: 0 9 \* \* 1 — Look back\)/);
	assert.match(r[2].text, /^Not set: it fires 288 times a day/);
	assert.match(r[3].text, /^Not set: the id must be/);
	const file = path.join(house.personaDir("example"), "schedule.json");
	const data = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.equal(data.entries.length, 1);
	assert.equal(data.entries[0].cron, "0 10 * * 1");
	r = await callTools(house, "example", [
		["bots_schedule_remove", { id: "nope" }],
		["bots_schedule_remove", { id: "weekly" }],
	]);
	assert.equal(r[0].text, "Not removed: no schedule nope. Yours: weekly.");
	assert.equal(r[1].text, "Removed weekly.");
	assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).entries.length, 0);
});

test("file tools: work/ only, work/workers/ read-only for personas, edits exact", async () => {
	const house = cast();
	fs.mkdirSync(path.join(house.root, "work", "workers", "01A"), { recursive: true });
	fs.writeFileSync(path.join(house.root, "work", "workers", "01A", "report.md"), "report\n");
	const r = await callTools(house, "example", [
		["write_file", { path: "notes/a.md", content: "one two one" }],
		["read_file", { path: "work/notes/a.md" }],
		["edit_file", { path: "notes/a.md", old: "one", new: "1" }],
		["edit_file", { path: "notes/a.md", old: "two", new: "2" }],
		["read_file", { path: "notes/a.md" }],
		["write_file", { path: "workers/01A/report.md", content: "forged" }],
		["write_file", { path: "Workers/01A/x.md", content: "forged" }],
		["read_file", { path: "workers/01A/report.md" }],
		["read_file", { path: "../personas/example/memory.md" }],
		["write_file", { path: "/etc/x", content: "x" }],
		["list_files", {}],
		["list_files", { path: "notes" }],
		["write_file", { path: "x.md", content: "a\u0007b" }],
		["write_file", { path: "worker\u017f/01A/forged.md", content: "x" }],
		["write_file", { path: "x.md", content: "a\u200bb" }],
	]);
	assert.equal(r[0].text, "Wrote work/notes/a.md (11 bytes).");
	assert.equal(r[1].text, "one two one");
	assert.match(r[2].text, /occurs 2 times/);
	assert.equal(r[3].text, "Edited work/notes/a.md.");
	assert.equal(r[4].text, "one 2 one");
	for (const i of [5, 6]) assert.ok(r[i].isError && /work\/workers\/ is the workers' own/.test(r[i].text), r[i].text);
	assert.equal(r[7].text, "report\n");
	assert.ok(r[8].isError && /outside work/.test(r[8].text));
	assert.ok(r[9].isError);
	assert.equal(r[10].text, "work/:\nnotes/\nworkers/");
	assert.equal(r[11].text, "work/notes:\na.md");
	assert.ok(r[12].isError && /control/.test(r[12].text));
	assert.ok(r[13].isError && r[13].text.includes("the first name in the path must be plain ASCII"), r[13].text);
	assert.ok(!fs.existsSync(path.join(house.root, "work", "workers", "01A", "forged.md")));
	assert.ok(r[14].isError && r[14].text.includes("\\u{200B}"), `zero-width characters too, named: ${r[14].text}`);
	assert.equal(fs.readFileSync(path.join(house.root, "work", "workers", "01A", "report.md"), "utf8"), "report\n");
});

test("read_file and edit_file refuse a FIFO in work/ at once instead of blocking the runtime", async () => {
	const house = cast();
	fs.mkdirSync(path.join(house.root, "work"), { recursive: true });
	// A FIFO with no writer: an open without O_NONBLOCK never returns, and the runtime has one thread.
	execFileSync("/usr/bin/mkfifo", [path.join(house.root, "work", "pipe")]);
	fs.writeFileSync(path.join(house.root, "work", "plain.md"), "plain\n");
	const r = await callTools(house, "example", [
		["read_file", { path: "pipe" }],
		["edit_file", { path: "pipe", old: "a", new: "b" }],
		["read_file", { path: "plain.md" }],
	]);
	assert.ok(r[0].isError && /work\/pipe is not a file/.test(r[0].text), r[0].text);
	assert.match(r[1].text, /^Not edited: work\/pipe is not a file/);
	assert.equal(r[2].text, "plain\n", "a regular file still reads");
});

test("read_file: a file over what one call returns comes in parts whose cut lines chain back to the whole file; a small one reads whole", async () => {
	const house = cast();
	// Past 256 KB (the most one read takes) and with a two-byte character across the 50 KB bound of one call's result.
	const big = Array.from({ length: 300 }, (_, i) => `${String(i).padStart(4, "0")} ${"é".repeat(400)}${"a".repeat(200)}\n`).join("");
	fs.writeFileSync(path.join(house.root, "work", "big.txt"), big);
	fs.writeFileSync(path.join(house.root, "work", "small.txt"), "small\n");
	let from: number | undefined;
	let got = "";
	for (let i = 0; i < 20; i++) {
		// A house each: one conversation that read every part would be compacted partway.
		const h = cast();
		fs.copyFileSync(path.join(house.root, "work", "big.txt"), path.join(h.root, "work", "big.txt"));
		const [r] = await callTools(h, "example", [["read_file", from === undefined ? { path: "big.txt" } : { path: "big.txt", from }]]);
		assert.ok(Buffer.byteLength(r.text) <= 50 * 1024, `part ${i} is within one call's bound`);
		const m = r.text.match(/\n\[cut: [^\]]*call read_file with the same path and from: (\d+)\]$/);
		got += m ? r.text.slice(0, m.index) : r.text;
		if (!m) break;
		from = Number(m[1]);
	}
	assert.equal(got, big, "the parts put together are the file");
	const r = await callTools(house, "example", [
		["read_file", { path: "small.txt" }],
		["read_file", { path: "small.txt", from: 2 }],
		["read_file", { path: "small.txt", from: 99 }],
	]);
	assert.equal(r[0].text, "small\n");
	assert.equal(r[1].text, "all\n");
	assert.equal(r[2].text, "(work/small.txt has 6 bytes; nothing from byte 99.)");
});

test("keepResult writes work/results/<who>/ and prunes files there older than a week", async () => {
	const { keepResult, KEEP_DAYS } = await import("../src/kept-results.ts");
	const house = cast();
	const now = Date.now();
	const old = keepResult(house, "example", "01RUN", "call/1", "old", now)!;
	assert.equal(old, "results/example/01RUN-call-1.txt", "unsafe characters become -");
	const stale = (now - (KEEP_DAYS + 1) * 86_400_000) / 1000;
	fs.utimesSync(path.join(house.root, "work", old), stale, stale);
	const fresh = keepResult(house, "example", "01RUN", "call2", "new", now)!;
	assert.equal(fs.readFileSync(path.join(house.root, "work", fresh), "utf8"), "new");
	assert.ok(!fs.existsSync(path.join(house.root, "work", old)), "the week-old one is gone");
});

test("the admin reads but does not write files; a call outside a conversation's tools is refused", async () => {
	const house = cast();
	const r = await callTools(house, "admin", [
		["list_files", {}],
		["write_file", { path: "x.md", content: "x" }],
		["oc", { args: "hn top" }],
	]);
	assert.ok(!r[0].isError);
	assert.ok(r[1].isError, r[1].text);
	assert.ok(r[2].isError, r[2].text);
	assert.ok(!fs.existsSync(path.join(house.root, "work", "x.md")));
});

test("toolNames: the lists are named, and the order every persona's prompt head depends on is unchanged", async () => {
	const house = makeHouse({
		full: persona("Full.", "  session: fresh\n  tools: [oc, kb_search, vox, check, shell, imagegen, videogen, build, tasks, script_propose, browser]\n  workers: {daily: 1, tools: [oc]}\n"),
		admin: persona("Admin."),
	});
	const { rt } = await openRuntime(house, []);
	const tools = (rt as unknown as { tools: { toolNames(c: object, p: unknown): string[] } }).tools;
	const p = (id: string) => rt.personas.personas.get(id);
	// Written from the output before the lists were named.
	const HOUSE = ["bots_send", "bots_remember", "bots_ask", "bots_rewrite_memory", "bots_schedule_set", "bots_schedule_remove", "recall", "bots_skill_save", "bots_skill_read", "bots_skill_delete", "bots_about_propose", "bots_problem_outcome", "bots_report_failure", "bots_docs"];
	assert.deepEqual([...HOUSE_TOOLS], HOUSE);
	const SURFACE = ["bots_ui_choice", "bots_ui_form"];
	assert.deepEqual([...SURFACE_TOOLS], ["bots_ui_choice", "bots_ui_form"]);
	// bots_show came after the two surface tools, so every name before it kept its place.
	assert.deepEqual([...DISPLAY_TOOLS], ["bots_show"]);
	assert.deepEqual([...FILE_TOOLS], ["read_file", "write_file", "edit_file", "list_files"]);
	assert.deepEqual([...ADMIN_TOOLS], ["bots_persona_read", "bots_persona_options", "bots_persona_propose", "bots_persona_delete", "bots_app_propose", "bots_git_propose", "bots_settings_read", "bots_settings_propose"]);
	assert.deepEqual(OPT_IN_GIVES.build, ["build_status"]);
	assert.deepEqual(OPT_IN_GIVES.script_propose, ["bots_script_propose"]);
	assert.deepEqual(tools.toolNames({ kind: "persona", persona: "full" }, p("full")), [
		...HOUSE,
		...SURFACE,
		"bots_show",
		"read_file", "write_file", "edit_file", "list_files", "bots_spawn",
		"oc", "kb_search", "vox", "check", "shell", "imagegen", "videogen", "build", "browser",
		"build_status", "task_create", "task_complete", "task_wait", "task_block", "task_comment", "task_review", "task_reopen", "task_list", "bots_script_propose",
	]);
	assert.deepEqual(tools.toolNames({ kind: "persona", persona: "admin" }, p("admin")), [...HOUSE, ...SURFACE, "bots_show", "bots_persona_read", "bots_persona_options", "bots_persona_propose", "bots_persona_delete", "bots_app_propose", "bots_git_propose", "bots_settings_read", "bots_settings_propose", "read_file", "list_files"]);
	assert.deepEqual(tools.toolNames({ kind: "worker", worker: "w", parent: "full" }, p("full")), ["read_file", "write_file", "edit_file", "list_files", "oc"]);
	await rt.close();
});
