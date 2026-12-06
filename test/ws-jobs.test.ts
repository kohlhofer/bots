// Background commands in a workspace (src/ws-jobs.ts) against the fake CLI: the real workspace guest runs on the host, so a job really
// runs, writes its log into the test's /ws, and its end becomes a message to the persona.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { backgroundMs, BackgroundJobs, MAX_BACKGROUND, type JobRecord } from "../src/ws-jobs.ts";
import type { WorkspaceOptions } from "../src/workspace.ts";
import { until } from "./helpers.ts";
import { spec } from "./shell-rig.ts";
import { wsRig } from "./ws-rig.ts";

async function jobsRig(t: TestContext, over: WorkspaceOptions = {}) {
	// Closed before the workspace (hooks run in the order they are registered).
	let jobs: BackgroundJobs | undefined;
	t.after(() => jobs?.close());
	const r = await wsRig(t, over);
	const told: { persona: string; text: string; id: string }[] = [];
	jobs = new BackgroundJobs({ house: r.house, workspaces: r.ws, tell: (persona, text, id) => told.push({ persona, text, id }), log: () => {}, now: Date.now });
	const records = () => fs.readdirSync(path.join(r.house.runsDir(), "ws-jobs")).map((f) => JSON.parse(fs.readFileSync(path.join(r.house.runsDir(), "ws-jobs", f), "utf8")) as JobRecord);
	return { ...r, jobs, told, records };
}

test("a background job returns at once, writes its log in the workspace, and its end is a message with the end of the log", async (t) => {
	const { jobs, told, root, records } = await jobsRig(t);
	const t0 = Date.now();
	// The command takes 4 s; a start that waited for it would take that long. The margin is wide so a loaded machine does not fail it.
	const r = await jobs.start("kb", spec(), "echo first; sleep 4; echo last; exit 2", 60_000, undefined, {});
	assert.ok(r.ok, JSON.stringify(r));
	assert.ok(Date.now() - t0 < 3000, "it did not wait for the command");
	assert.match(r.rec.id, /^j[0-9a-z]{26}$/);
	assert.equal(r.rec.log, `${root}/.jobs/${r.rec.id}.log`);
	assert.deepEqual(jobs.running("kb").map((j) => j.id), [r.rec.id]);
	await until(() => told.length === 1, 20_000, "the message");
	assert.equal(told[0].persona, "kb");
	assert.equal(told[0].id, `ws-job-${r.rec.id}`);
	assert.match(told[0].text, new RegExp(`^Your background command ${r.rec.id} ended with exit code 2 after \\d+ s: echo first`));
	assert.match(told[0].text, /The end of it:\nfirst\nlast$/);
	assert.equal(fs.readFileSync(r.rec.log, "utf8"), "first\nlast\n");
	assert.deepEqual(jobs.running("kb"), []);
	assert.deepEqual(records().map((j) => [j.state, j.exit_code]), [["done", 2]]);
});

test("a job keeps its workspace from the idle stop while it runs", async (t) => {
	const { jobs, told, ws } = await jobsRig(t, { idleMs: 200 });
	const r = await jobs.start("kb", spec(), "sleep 1; echo ok", 60_000, undefined, {});
	assert.ok(r.ok);
	await new Promise((res) => setTimeout(res, 600));
	assert.ok(ws.running("kb"), "not stopped while the job runs");
	await until(() => told.length === 1, 10_000);
	assert.match(told[0].text, /ended with exit code 0/);
	await until(() => !ws.running("kb"), 5000, "the idle stop after the job");
});

test("stop ends a job and says so; a time limit kills one; only the persona's own id stops", async (t) => {
	const { jobs, told, records } = await jobsRig(t);
	const a = await jobs.start("kb", spec(), "echo going; sleep 30", 60_000, undefined, {});
	assert.ok(a.ok);
	await until(() => fs.existsSync(a.rec.log) && fs.readFileSync(a.rec.log, "utf8").includes("going"), 5000, "its first line");
	assert.equal(jobs.stop("other", a.rec.id), false);
	assert.equal(jobs.stop("kb", "jnot-an-id"), false);
	assert.equal(jobs.stop("kb", a.rec.id), true);
	await until(() => told.length === 1, 10_000);
	assert.match(told[0].text, /was stopped, as you asked/);
	assert.match(told[0].text, /The end of it:\ngoing$/);
	const b = await jobs.start("kb", spec(), "sleep 30", 500, undefined, {});
	assert.ok(b.ok);
	await until(() => told.length === 2, 10_000);
	assert.match(told[1].text, /reached its time limit and was killed/);
	assert.deepEqual(records().map((j) => j.state).sort(), ["stopped", "timed_out"]);
});

test("past the most at once a job is refused with a sentence, and a foreground command still runs beside them", async (t) => {
	const { jobs, ws, house } = await jobsRig(t);
	for (let i = 0; i < MAX_BACKGROUND; i++) assert.ok((await jobs.start("kb", spec(), "sleep 30", 60_000, undefined, {})).ok);
	const over = await jobs.start("kb", spec(), "sleep 30", 60_000, undefined, {});
	assert.deepEqual(over, { ok: false, why: `${MAX_BACKGROUND} background commands are already running; stop one (stop_job) or wait for its message.` });
	assert.equal((await ws.run(house, "kb", spec(), "echo beside", 10_000)).stdout, "beside");
});

test("bots closing cuts its jobs off and says so; a record left running by a killed process is reported at the next start", async (t) => {
	const { jobs, told, house, ws } = await jobsRig(t);
	const a = await jobs.start("kb", spec(), "sleep 30", 60_000, undefined, {});
	assert.ok(a.ok);
	await jobs.close();
	assert.equal(told.length, 1);
	assert.match(told[0].text, /was cut off: bots was restarting/);
	assert.deepEqual(await jobs.start("kb", spec(), "true", 1000, undefined, {}), { ok: false, why: "bots is closing; start it again after the restart." });
	// A record a killed process left as running.
	const dir = path.join(house.runsDir(), "ws-jobs");
	const left: JobRecord = { id: `j${"0".repeat(26)}`, persona: "kb", command: "npm test", started: "2026-11-27T10:00:00.000Z", log: "/ws/.jobs/x.log", state: "running" };
	fs.writeFileSync(path.join(dir, `${left.id}.json`), JSON.stringify(left));
	const fresh: string[] = [];
	const next = new BackgroundJobs({ house, workspaces: ws, tell: (_p, text) => fresh.push(text), log: () => {}, now: Date.now });
	assert.equal(next.sweep(), 1);
	assert.match(fresh[0], /^Your background command j0{26} was cut off: bots stopped while it ran\. It started at 2026-11-27T10:00:00\.000Z: npm test/);
	assert.equal((JSON.parse(fs.readFileSync(path.join(dir, `${left.id}.json`), "utf8")) as JobRecord).state, "lost");
	assert.equal(next.sweep(), 0, "once");
});

test("the limit: default 4 hours, at most 24", () => {
	assert.equal(backgroundMs(undefined), 4 * 3_600_000);
	assert.equal(backgroundMs(0), 4 * 3_600_000);
	assert.equal(backgroundMs(90), 90 * 60_000);
	assert.equal(backgroundMs(10_000), 24 * 3_600_000);
});
