// The house digest (plugins/digest): its config, its text, and the runtime sending it once its cron has fired, from HouseEnv.runs (API 8).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DEFAULT_AT, DEFAULT_DAILY_AT, dailyText, digestText, parseDigest, quoteLine } from "../plugins/digest/index.ts";
import { taskReport } from "../plugins/tasks/index.ts";
import type { Task } from "../plugins/tasks/board.ts";
import type { PluginPersona, PluginRunRecord } from "../src/plugin-api.ts";
import { loadPlugins } from "../src/plugin.ts";
import { pluginRuns } from "../src/records.ts";
import { callTools, delivered, makeHouse, openRuntime, persona, until } from "./helpers.ts";

const NOW = Date.parse("2026-12-06T18:00:00Z");
const p = (id: string, name = id, schedules: string[] = []): PluginPersona => ({ id, name, tools: [], broken: false, admin: false, schedules });
const r = (persona: string, daysAgo: number, o: Partial<PluginRunRecord> = {}): PluginRunRecord => ({ id: `R${persona}${daysAgo}${o.status ?? ""}`, persona, worker: false, triggers: ["message"], status: "succeeded", started: new Date(NOW - daysAgo * 86_400_000).toISOString(), outcome: null, compactions: 0, contextStopped: false, ...o });

test("digest: block turns it on with defaults; a bad field is refused by name", () => {
	assert.deepEqual(parseDigest({}, { file: "b.yaml" }), { at: DEFAULT_AT, staleDays: 7 });
	assert.deepEqual(parseDigest({ at: "0 9 * * 1", stale_days: 3 }, { file: "b.yaml" }), { at: "0 9 * * 1", staleDays: 3 });
	assert.throws(() => parseDigest({ when: "x" }, { file: "b.yaml" }), /digest\.when is not a field/);
	assert.throws(() => parseDigest({ at: "every sunday" }, { file: "b.yaml" }), /digest\.at is not a cron expression/);
	assert.throws(() => parseDigest({ stale_days: 0 }, { file: "b.yaml" }), /digest\.stale_days must be a whole number from 1 to 60/);
	assert.throws(() => parseDigest(null, { file: "b.yaml" }), /digest must be a block/);
});

test("daily is off until asked; daily_at alone does not turn it on", () => {
	assert.deepEqual(parseDigest({ daily: true }, { file: "b.yaml" }), { at: DEFAULT_AT, staleDays: 7, daily: DEFAULT_DAILY_AT });
	assert.deepEqual(parseDigest({ daily: true, daily_at: "30 8 * * 1-5" }, { file: "b.yaml" }), { at: DEFAULT_AT, staleDays: 7, daily: "30 8 * * 1-5" });
	assert.deepEqual(parseDigest({ daily: false, daily_at: "30 8 * * *" }, { file: "b.yaml" }), { at: DEFAULT_AT, staleDays: 7 });
	assert.throws(() => parseDigest({ daily: "yes" }, { file: "b.yaml" }), /digest\.daily must be true or false/);
	assert.throws(() => parseDigest({ daily: true, daily_at: "at six" }, { file: "b.yaml" }), /digest\.daily_at is not a cron expression/);
});

const DAY_START = NOW - 86_400_000;
const hr = (h: number) => NOW - h * 3_600_000;
const run = (persona: string, hoursAgo: number, o: Partial<PluginRunRecord> = {}): PluginRunRecord => ({ ...r(persona, 0, o), id: `R${persona}${hoursAgo}${o.status ?? ""}`, started: new Date(hr(hoursAgo)).toISOString(), ...o });

test("the day: per persona what waits on the owner, then what it made, with links into the page; a persona with nothing is left out", () => {
	const text = dailyText(
		[p("web", "Webmaster"), p("ops", "Ops"), p("idle"), { ...p("news", "News"), paused: true }, { ...p("scout"), capped: true, muted: true }],
		[
			run("web", 3, { summary: null }),
			run("web", 2, { summary: "## Updated the pricing page\nAnd more lines." }),
			run("web", 4, { triggers: ["upkeep"], summary: "Kept 3 notes." }),
			run("web", 5, { worker: true, summary: "A worker's report." }),
			run("web", 30, { summary: "Yesterday's work." }),
			run("ops", 1, { status: "timeout" }),
			run("build:b1", 6, { triggers: ["build"], build: { persona: "web", title: "Fix the footer", pr: "https://github.com/o/r/pull/3" } }),
		],
		[{ id: "c1", kind: "mcp", persona: "ops" }, { id: "c2", kind: "script", persona: "ops" }, { id: "n1", kind: "note", persona: "web" }],
		[{ persona: "web", text: "Finished the task \"Footer\".", href: "#/board/T1" }, { persona: "ops", text: "Asks you about the task \"Keys\".", href: "#/board/T2", needs: true }],
		DAY_START,
		NOW,
	);
	assert.equal(
		text,
		[
			"The day in the house, Dec 6.",
			"",
			"[News (news)](#/p/news)",
			"- Needs you: Paused by you: its messages and schedules wait. [Resume it in its chat](#/p/news)",
			"",
			"[Ops (ops)](#/p/ops)",
			"- Needs you: 2 cards wait for your answer. [Approvals](#/approvals)",
			`- Needs you: A run ended at its time limit. [See the run](#/runs/Rops1timeout/${run("ops", 1).started.slice(0, 10)})`,
			"- Needs you: Asks you about the task \"Keys\". [Open it](#/board/T2)",
			"",
			"[scout](#/p/scout)",
			"- Needs you: Muted after 5 failed runs in an hour: its unattended work waits. [Unmute it in its chat](#/p/scout)",
			"- Needs you: A spend cap holds its work until the cap resets. [Its limits](#/p/scout/setup)",
			"",
			"[Webmaster (web)](#/p/web)",
			"- Needs you: A note it wanted to keep waits for your Keep. [Approvals](#/approvals)",
			`- A run finished. [See the run](#/runs/Rweb3/${run("web", 3).started.slice(0, 10)})`,
			`- "Updated the pricing page" [See the run](#/runs/Rweb2/${run("web", 2).started.slice(0, 10)})`,
			"- Finished the task \"Footer\". [Open it](#/board/T1)",
			"- Opened a pull request, \"Fix the footer\": https://github.com/o/r/pull/3",
		].join("\n"),
	);
});

test("a quiet day is nothing to send; a persona's words never make a link or Markdown of bots' notice", () => {
	assert.equal(dailyText([p("web"), p("ops")], [run("web", 30), run("web", 2, { triggers: ["reflect"] })], [], [], DAY_START, NOW), undefined);
	assert.equal(quoteLine("- **Done**: see [here](#/settings) and `x`\u202e"), '"Done: see here(#/settings) and x"');
	assert.equal(quoteLine("\n\n  \n"), undefined);
	assert.equal(quoteLine("x".repeat(200))?.length, 122);
});

test("the Board's lines: tasks a persona finished since then, and the ones that wait on the owner now", () => {
	const t = (id: string, o: Partial<Task>): Task => ({ id, title: id, body: "", creator: "alex", assignee: "web", depends_on: [], state: "todo", attempts: 1, tries: 0, comments: [], result: null, created: "", updated: "", depth: 0, reviews: 0, review_sends: 0, ...o }) as Task;
	assert.deepEqual(
		taskReport([t("T1", { state: "done", finished: new Date(hr(2)).toISOString() }), t("T2", { state: "done", finished: new Date(hr(30)).toISOString() }), t("T3", { state: "blocked" }), t("T4", { state: "review", reviewer: "alex", message: "m" }), t("T5", { state: "running" })], "alex", DAY_START),
		[
			{ persona: "web", text: 'Finished the task "T1".', href: "#/board/T1" },
			{ persona: "web", text: 'Asks you about the task "T3".', href: "#/board/T3", needs: true },
			{ persona: "web", text: 'The task "T4" waits for your review.', href: "#/board/T4", needs: true },
		],
	);
});

test("the text: each persona's week, quiet ones on one line, and schedules that stopped firing", () => {
	const text = digestText(
		[p("web", "Webmaster", ["0 7 * * *"]), p("ops", "Ops", ["0 6 * * *"]), p("idle")],
		[
			r("web", 1),
			r("web", 2, { status: "failed" }),
			r("web", 3, { status: "stopped", contextStopped: true }),
			r("web", 3, { triggers: ["upkeep"], compactions: 1 }),
			r("web", 4, { worker: true }),
			r("web", 9, { triggers: ["cron"] }),
			r("ops", 2, { triggers: ["cron"] }),
			r("web", 8),
		],
		NOW,
		7,
	);
	assert.equal(
		text,
		[
			"The week in the house, Nov 29 to Dec 6.",
			"",
			"- Ops (ops): 1 run: 1 ok.",
			"- Webmaster (web): 3 runs: 1 ok, 1 failed, 1 stopped; 1 worker; summarized 1 time; context full in 1 run.",
			"- No runs: idle.",
			"",
			"Schedules that have not fired in 7 days:",
			"- Webmaster (web): 0 7 * * *",
		].join("\n"),
	);
});

test("HouseEnv.runs reads the records of runs started from a time on", async () => {
	const house = makeHouse({ web: persona("Web.") });
	const before = Date.now() - 1000;
	await callTools(house, "web", [["list_files", {}]]);
	const runs = pluginRuns(house.runsDir(), before, Date.now());
	assert.equal(runs.length, 1);
	assert.deepEqual({ ...runs[0], id: "", started: "" }, { id: "", persona: "web", worker: false, triggers: ["alex"], status: "succeeded", started: "", outcome: "succeeded", compactions: 0, contextStopped: false, summary: "done", browsed: false });
	assert.deepEqual(pluginRuns(house.runsDir(), Date.now() + 1000, Date.now()), [], "none from a later time");
});

test("the runtime sends the digest to the owner once its cron has fired since the last one, and notes the time on a first start", async () => {
	// A schedule that cannot fire while the test runs (only on Feb 29): a daily one fired at the runtime's start in the minutes after its time.
	const house = makeHouse({ web: persona("Web.", "  schedule: [\"0 7 29 2 *\"]\n") }, "digest: {at: \"* * * * *\"}\n");
	const dir = path.join(house.runsDir(), "digest");
	const start = async () => {
		const { rt } = await openRuntime(house, [], { plugins: await loadPlugins([path.join(import.meta.dirname, "..", "plugins", "digest")], house.root) });
		rt.start();
		return rt;
	};
	let rt = await start();
	await until(() => fs.existsSync(path.join(dir, "state.json")), 10_000, "the first sweep");
	await rt.close();
	assert.equal(delivered(house, house.owner.id).filter((m) => String(m.meta.id).startsWith("digest-")).length, 0, "a first start sends nothing");
	fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ last: Date.now() - 10 * 60_000 }));
	rt = await start();
	await until(() => delivered(house, house.owner.id).some((m) => String(m.meta.id).startsWith("digest-")), 10_000, "the digest");
	await rt.close();
	const sent = delivered(house, house.owner.id).filter((m) => String(m.meta.id).startsWith("digest-"));
	assert.equal(sent.length, 1);
	assert.equal(sent[0].meta.kind, "notice");
	assert.match(sent[0].body, /^The week in the house, /);
	assert.match(sent[0].body, /Schedules that have not fired in 7 days:\n- web: 0 7 29 2 \*/);
});

test("the daily notice: a first start notes the time, a quiet day sends nothing, a day with work sends once even when sent again after a restart", async () => {
	const house = makeHouse({ web: persona("Web.") }, 'digest: {daily: true, daily_at: "* * * * *"}\n');
	const dir = path.join(house.runsDir(), "digest");
	const state = () => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")) as { last: number; daily?: number };
	const daily = () => delivered(house, house.owner.id).filter((m) => String(m.meta.id).startsWith("digest-day-"));
	const once = async (until_: () => boolean, what: string) => {
		const { rt } = await openRuntime(house, [], { plugins: await loadPlugins([path.join(import.meta.dirname, "..", "plugins", "digest")], house.root) });
		rt.start();
		try {
			await until(until_, 10_000, what);
		} finally {
			await rt.close();
		}
	};
	await once(() => fs.existsSync(path.join(dir, "state.json")), "the first sweep");
	assert.equal(typeof state().daily, "number", "the first start notes the daily time");

	// Due, and nothing happened since: quiet, so nothing is sent and the time moves on.
	const quietFrom = Date.now() - 10 * 60_000;
	fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ last: Date.now(), daily: quietFrom }));
	await once(() => state().daily !== quietFrom, "the quiet day");
	assert.equal(daily().length, 0, "a quiet day sends nothing");

	// A run, and a note held for the owner's Keep: the day's notice names both.
	const from = Date.now() - 10 * 60_000;
	await callTools(house, "web", [["list_files", {}]]);
	const notes = path.join(house.runsDir(), "proposals", "notes", "pending");
	fs.mkdirSync(notes, { recursive: true });
	fs.writeFileSync(path.join(notes, "N1.json"), JSON.stringify({ id: "N1", persona: "web", run: "", line: "a note", why: "browsed", origin: { from: "bots", hop: 0, quote: "x" }, hash: "h", asked_at: new Date().toISOString() }));
	fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ last: Date.now(), daily: from }));
	await once(() => daily().length === 1, "the day's notice");
	const [sent] = daily();
	assert.equal(sent.meta.kind, "notice");
	assert.match(sent.body, /^The day in the house, /);
	assert.match(sent.body, /\[web\]\(#\/p\/web\)\n- Needs you: A note it wanted to keep waits for your Keep\. \[Approvals\]\(#\/approvals\)\n- "done" \[See the run\]\(#\/runs\/[0-9A-Z]+\/\d{4}-\d{2}-\d{2}\)/);

	// A crash between the send and the state write: the same day's notice is not sent twice.
	fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ last: Date.now(), daily: from }));
	await once(() => state().daily !== from, "the sweep after the restart");
	assert.equal(daily().length, 1, "sent once");
});
