// Crash tests: start the runtime on a scratch house, send two personas a message each, kill -9 the process at one
// point of the first persona's run, start it again, and check that both runs finished with exactly one reply each to
// alex and no message left behind.
//   BOTS_HOUSE=<scratch house> BOTS_PORT=7799 node test/crash.ts a|b|c1|c2|d|none [target] [other]
//   a   mid model call: 4 s into the first generation
//   b   mid tool call: bots_remember held 60 s, killed 2 s into it
//   c1  inside bots_send: after its file is written, before its result commits (held 60 s)
//   c2  after bots_send's result committed, while the model writes its last turn
//   d   after the submission committed, before its message moved to done/
//   w   a worker's held list_files killed mid-call: exactly one worker-<id> report and one worker record
//   p   inside bots_persona_propose, after the pending file is written: one card, one notice
//   t   a held check killed, restarted after the run's deadline: status timeout once, one notice
//   s   killed just after Stop committed its mark, before the abort: the run still ends stopped, no notice, no card
//   j   a job's script killed mid-run: one notice to alex, never rerun, what it left behind stopped. No model needed.
//   g   a goal: killed with the first round over and the judge not yet asked; the restart judges it once and no round runs twice.
//   q   killed during a task's dispatch, with its state written and its message not: one message, one attempt, done once.
//   k   a kill at every step of a script card's approval: answered once, the script exactly the approved bytes, the job added once. No model needed.
// It runs a real model: the scratch house's bots.yaml needs a model block (docs/model.md).
// w, p, t and j add the personas they need (researcher, admin, slow, jobber) to the scratch house.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { House, ulid } from "../src/house.ts";
import { ensureToken, tokenPath } from "../src/config.ts";
import { localDate, readDay } from "../src/records.ts";
import { readPendingScriptCards, readScriptCard, scriptCardHash, writeScriptCard, type ScriptCard } from "../src/script-card.ts";
import { sha256 } from "../src/text.ts";

const scenario = process.argv[2] ?? "none";
const target = process.argv[3] ?? "example";
const other = process.argv[4] ?? "dadjoke";
const house = new House(process.env.BOTS_HOUSE!);
// The owner of this house: alex in the live house's shape, owner in a new one.
const owner = house.owner.id;
if (house.root === fs.realpathSync(path.join(os.homedir(), "Bots"))) throw new Error("the crash driver runs on a scratch house, never ~/Bots");
const logDir = path.join(path.dirname(house.root), "logs");
fs.mkdirSync(logDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (s: string) => console.log(`${new Date().toISOString()} [driver] ${s}`);
const NOTE = `crash test ${stamp}`;

const env: Record<string, Record<string, string>> = {
	q: {},
	b: { BOTS_TEST_TOOL_DELAY: "bots_remember=60" },
	c1: { BOTS_TEST_SEND_PAUSE: "60" },
	d: { BOTS_TEST_EXIT_AFTER_SUBMIT: "1" },
};
const trigger: Record<string, { after: RegExp; wait: number }> = {
	a: { after: new RegExp(`EVENT generation ${target} attempt=1`), wait: 4000 },
	b: { after: /EVENT tool-exec bots_remember/, wait: 2000 },
	c1: { after: new RegExp(`EVENT sent \\S+ to ${owner}`), wait: 2000 },
	c2: { after: new RegExp(`EVENT tool ${target} bots_send done`), wait: 300 },
};

function start(name: string, extra: Record<string, string> = {}): { child: ChildProcess; log: string } {
	const log = path.join(logDir, `${stamp}-${scenario}-${name}.log`);
	const out = fs.openSync(log, "w");
	const child = spawn(process.execPath, ["src/cli.ts", "up"], { env: { ...process.env, ...extra }, stdio: ["ignore", out, out] });
	say(`started ${name} pid=${child.pid} log=${log}`);
	return { child, log };
}
async function waitFor(log: string, re: RegExp, timeoutMs: number): Promise<boolean> {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		if (re.test(fs.readFileSync(log, "utf8"))) return true;
		await sleep(500);
	}
	return false;
}
function from(who: string): string[] {
	const dirs = [house.inbox(owner), path.join(house.inbox(owner), "done")];
	return dirs
		.flatMap((d) => (fs.existsSync(d) ? fs.readdirSync(d).filter((n) => n.endsWith(".md")).map((n) => path.join(d, n)) : []))
		.filter((p) => fs.readFileSync(p, "utf8").includes(`from: "${who}"`));
}
const recordFor = (id: string) => readDay(house.runsDir(), localDate(Date.now())).find((r) => r.consumed.includes(id));
async function ended(id: string, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const r = recordFor(id);
		if (r && r.status !== "running") return true;
		await sleep(1000);
	}
	return false;
}


function ensurePersona(id: string, text: string): void {
	const dir = house.personaDir(id);
	fs.mkdirSync(path.join(dir, "inbox"), { recursive: true });
	fs.writeFileSync(path.join(dir, "persona.md"), text);
	if (!fs.existsSync(path.join(dir, "memory.md"))) fs.writeFileSync(path.join(dir, "memory.md"), "# Memory\n");
}
const inboxFiles = (who: string) =>
	[house.inbox(who), path.join(house.inbox(who), "done")].flatMap((d) => (fs.existsSync(d) ? fs.readdirSync(d).filter((n) => n.endsWith(".md")) : []));
const sendTo = (to: string, text: string) => {
	const id = ulid();
	house.write({ id, from: owner, to, thread: id, hop: 0, created: new Date().toISOString(), kind: "message" }, `${text}\n`);
	return id;
};
async function killAt(proc: { child: ChildProcess; log: string }, re: RegExp, wait: number): Promise<void> {
	if (!(await waitFor(proc.log, re, 300_000))) throw new Error(`never saw ${re}`);
	await sleep(wait);
	proc.child.kill("SIGKILL");
	say(`kill -9 pid=${proc.child.pid}`);
	await sleep(1000);
}
async function stop(proc: { child: ChildProcess }): Promise<void> {
	proc.child.kill("SIGTERM");
	await new Promise((r) => proc.child.once("exit", r));
}
const today = () => readDay(house.runsDir(), localDate(Date.now()));
async function until(ok: () => boolean, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (ok()) return true;
		await sleep(1000);
	}
	return false;
}
function finish(pass: boolean, line: string): never {
	say(`${scenario}: ${line}`);
	say(pass ? "PASS" : "FAIL");
	process.exit(pass ? 0 : 1);
}

if (scenario === "w") {
	ensurePersona("researcher", "---\ndescription: Researcher with a worker.\nbots:\n  budget: 50\n  timeout: 10m\n  workers: {daily: 20}\n---\nYou hand reading to a worker with bots_spawn when asked, then end your turn. When a worker report comes back, send " + owner + " one line saying it arrived.\n");
	const before = new Set(inboxFiles("researcher").filter((n) => n.startsWith("worker-")));
	sendTo("researcher", "Crash test: call bots_spawn once with the brief \"Call list_files once on work/, then report the names you saw in one line.\" and end your turn.");
	const first = start("first", { BOTS_TEST_TOOL_DELAY: "list_files=60" });
	await killAt(first, /EVENT tool worker:\S+ list_files running/, 2000);
	const second = start("second");
	const reported = () => inboxFiles("researcher").filter((n) => n.startsWith("worker-") && !before.has(n));
	const ok = await until(() => reported().length > 0 && !fs.readdirSync(path.join(house.runsDir(), "workers")).some((n) => n.endsWith(".json")), 900_000);
	await sleep(5000);
	await stop(second);
	const wid = reported()[0]?.slice(7, -3);
	const recs = today().filter((r) => r.id === wid);
	finish(ok && reported().length === 1 && recs.length === 1 && recs[0].status === "succeeded", `reports=${reported().length} worker records=${recs.length} status=${recs[0]?.status}`);
}

if (scenario === "p") {
	const admin = fs.readFileSync(new URL("./fixtures/personas/admin.migrated.md", import.meta.url), "utf8");
	ensurePersona("admin", admin);
	const target = `crash${Date.now().toString(36)}`;
	const content = `---\ndescription: Crash test persona.\nbots:\n  budget: 5\n---\nYou answer briefly.\n`;
	fs.writeFileSync(path.join(path.dirname(house.root), `${target}.md`), content);
	sendTo("admin", `Crash test: propose a new persona ${target} with exactly this persona.md (bots_persona_propose, reason "crash test"), then end your turn:\n\n${content}`);
	const first = start("first", { BOTS_TEST_PROPOSE_PAUSE: "60" });
	await killAt(first, /EVENT proposed prop_\S+ write/, 2000);
	const second = start("second");
	const pendingFor = () =>
		fs.existsSync(path.join(house.runsDir(), "proposals", "pending"))
			? fs.readdirSync(path.join(house.runsDir(), "proposals", "pending")).filter((n) => fs.readFileSync(path.join(house.runsDir(), "proposals", "pending", n), "utf8").includes(`"target": "${target}"`))
			: [];
	const ok = await until(() => today().some((r) => r.persona === "admin" && r.status !== "running" && r.consumed.length > 0) && pendingFor().length > 0, 900_000);
	await sleep(3000);
	await stop(second);
	const cards = pendingFor();
	const notices = inboxFiles(owner).filter((n) => cards.some((c) => n === `prop-${c.slice(0, -5)}.md`));
	finish(ok && cards.length === 1 && notices.length === 1, `cards=${cards.length} notices=${notices.length}`);
}

if (scenario === "t") {
	ensurePersona("slow", "---\ndescription: Slow checker.\nbots:\n  budget: 50\n  timeout: 20s\n  tools: [check]\n---\nWhen asked, run the check tool as told and answer " + owner + " in one line.\n");
	const id = sendTo("slow", `Crash test: call check with what uptime once, then send ${owner} one line with the load.`);
	const first = start("first", { BOTS_TEST_TOOL_DELAY: "check=120" });
	await killAt(first, /EVENT tool-exec check/, 2000);
	const rec = () => today().find((r) => r.consumed.includes(id));
	const wait = Date.parse(rec()!.deadline) - Date.now() + 2000;
	say(`waiting ${Math.max(0, Math.round(wait / 1000))} s for the deadline to pass while down`);
	await sleep(Math.max(0, wait));
	const second = start("second", { BOTS_TEST_TOOL_DELAY: "check=120" });
	const ok = await until(() => rec()?.status !== "running", 120_000);
	await sleep(3000);
	await stop(second);
	const notices = inboxFiles(owner).filter((n) => n === `run-failed-${rec()!.id}.md`);
	finish(ok && rec()!.status === "timeout" && notices.length === 1, `status=${rec()!.status} error=${rec()!.error} notices=${notices.length}`);
}

if (scenario === "s") {
	const id = sendTo(target, `Crash test: count slowly to twenty, one number per line, then send ${owner} one line.`);
	const first = start("first", { BOTS_TEST_EXIT_AFTER_STOP: "1" });
	if (!(await waitFor(first.log, new RegExp(`EVENT generation ${target} attempt=1`), 300_000))) throw new Error("the run never started");
	await sleep(1500);
	const run = recordFor(id)!.id;
	say(`stopping ${run}`);
	// The stop's commit lands, then the process kills itself before aborting: this fetch dies with it.
	await fetch(`http://127.0.0.1:${process.env.BOTS_PORT}/api/runs/${run}/stop`, { method: "POST", headers: { authorization: `Bearer ${ensureToken(tokenPath())}` } }).catch(() => {});
	await new Promise((r) => first.child.once("exit", r));
	say("first process died after marking the stop");
	const second = start("second");
	const ok = await until(() => recordFor(id)?.status !== "running", 300_000);
	await sleep(3000);
	await stop(second);
	const rec = recordFor(id)!;
	const notices = inboxFiles(owner).filter((n) => n === `run-failed-${rec.id}.md`);
	const cards = fs.existsSync(path.join(house.runsDir(), "proposals", "limit", "pending")) ? fs.readdirSync(path.join(house.runsDir(), "proposals", "limit", "pending")).filter((n) => n === `limit_${rec.id}.json`) : [];
	finish(ok && rec.status === "stopped" && notices.length === 0 && cards.length === 0 && house.scan(target).messages.length === 0, `status=${rec.status} error=${rec.error} notices=${notices.length} cards=${cards.length}`);
}
if (scenario === "k") {
	const token = ensureToken(tokenPath());
	const port = process.env.BOTS_PORT;
	const scripts = path.join(house.root, "scripts");
	const results: string[] = [];
	let ok = true;
	for (const point of ["approved", "installed", "job", "told"]) {
		const persona = "scripter";
		const md = `---\ndescription: Crash scripts.\nbots:\n  tools: [script_propose]\n---\nNothing to do.\n`;
		ensurePersona(persona, md);
		fs.rmSync(scripts, { recursive: true, force: true });
		const content = `#!/bin/sh\necho approved ${stamp} ${point}\n`;
		const id = `script_${ulid()}`;
		const card: ScriptCard = {
			id, persona, run: "run", name: "crash-script", content, sha256: sha256(content), hash: "", why: "crash test", job: { id: "crashjob", cron: "0 3 * * *", to: "alex", timeoutMs: 300000 }, base: null, persona_md: sha256(md), origin: { from: owner, hop: 0, quote: "go" }, untrusted: false, continuous: false, asked_at: "2026-11-09T10:00:00", requested_by: [owner], jobs_using: [], mentioned_by: [],
		};
		card.hash = scriptCardHash(card);
		writeScriptCard(house, card);
		const first = start(`first-${point}`, { BOTS_TEST_SCRIPT_EXIT: point });
		if (!(await waitFor(first.log, /EVENT up /, 60_000))) throw new Error("never came up");
		const res = await fetch(`http://127.0.0.1:${port}/api/approvals/${id}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ decision: "once", hash: card.hash }) }).catch((err) => ({ status: 0, err }));
		say(`approve at ${point}: ${(res as { status: number }).status} (0 expected: killed mid-request)`);
		await new Promise((r) => first.child.once("exit", r));
		say(`first exited at ${point}`);
		const second = start(`second-${point}`);
		const done = await until(() => readScriptCard(house, id)?.done === true, 60_000);
		await sleep(2500); // a sweep or two more, so a double apply would show
		// The approval is idempotent over HTTP too.
		const again = await fetch(`http://127.0.0.1:${port}/api/approvals/${id}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ decision: "once", hash: card.hash }) });
		await stop(second);
		const file = path.join(scripts, "crash-script");
		const finalCard = readScriptCard(house, id);
		const bytes = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
		const mode = bytes ? fs.lstatSync(file).mode & 0o777 : 0;
		const jobs = (fs.readFileSync(path.join(house.personaDir(persona), "persona.md"), "utf8").match(/id: crashjob/g) ?? []).length;
		const told = inboxFiles(persona).filter((n) => n === `script-result-${id}.md`).length;
		const pendingLeft = readPendingScriptCards(house).filter((c) => c.id === id).length;
		const good = done && finalCard?.card.decision === "approved" && bytes?.equals(Buffer.from(content, "utf8")) === true && mode === 0o755 && jobs === 1 && told === 1 && pendingLeft === 0 && again.status === 200;
		results.push(`${point}: decision=${finalCard?.card.decision} bytes=${bytes?.equals(Buffer.from(content, "utf8"))} mode=${mode.toString(8)} jobs=${jobs} told=${told} pending=${pendingLeft} redo=${again.status}`);
		ok = ok && good;
	}
	finish(ok, results.join(" | "));
}

if (scenario === "j") {
	const scripts = path.join(house.root, "scripts");
	fs.mkdirSync(scripts, { recursive: true });
	const marker = path.join(path.dirname(house.root), `job-marker-${stamp}`);
	const script = path.join(scripts, "crash-job");
	// Started, then long enough to outlast the driver's wait unless the restart stops it.
	fs.writeFileSync(script, `#!/bin/sh\necho start >> ${marker}\nsleep 25\necho finished >> ${marker}\n`, { mode: 0o755 });
	// The next minute at least 10 s away, so the fire comes after the first start; once a day, so only this slot is due.
	const due = new Date(Math.floor((Date.now() + 70_000) / 60_000) * 60_000);
	ensurePersona("jobber", `---\ndescription: Crash job.\nbots:\n  jobs:\n    - {id: crash, cron: "${due.getMinutes()} ${due.getHours()} * * *", script: crash-job}\n---\nNothing to do.\n`);
	const first = start("first");
	await killAt(first, /EVENT job-start jobber crash/, 1000);
	const second = start("second");
	const lost = () => inboxFiles(owner).filter((n) => n.startsWith("job-lost-"));
	const ok = await until(() => lost().length > 0, 30_000);
	await sleep(30_000); // Past the script's own sleep: an orphan left running would have written "finished" by now.
	await stop(second);
	const lines = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim().split("\n") : [];
	const claims = fs.readdirSync(path.join(house.runsDir(), "jobs")).filter((n) => n.startsWith("job-jobber-crash-")).map((n) => JSON.parse(fs.readFileSync(path.join(house.runsDir(), "jobs", n), "utf8")));
	finish(ok && lost().length === 1 && lines.length === 1 && lines[0] === "start" && claims.length === 1 && claims[0].result?.status === "interrupted" && claims[0].result?.reaped === true, `notices=${lost().length} marker=${JSON.stringify(lines)} claims=${claims.length} result=${JSON.stringify(claims[0]?.result)}`);
}

if (scenario === "g") {
	ensurePersona("goalie", "---\ndescription: Goal persona.\nbots:\n  timeout: 5m\n---\nDo what your goal asks in as few steps as you can. Answer " + owner + " with bots_send in one line, then end your turn.\n");
	const first = start("first", { BOTS_TEST_EXIT_BEFORE_JUDGE: "1" });
	if (!(await waitFor(first.log, /EVENT listening/, 120_000))) throw new Error("the first process did not come up");
	const died = new Promise<void>((r) => first.child.once("exit", () => r()));
	const res = await fetch(`http://127.0.0.1:${process.env.BOTS_PORT}/api/personas/goalie/goal`, { method: "POST", headers: { authorization: `Bearer ${ensureToken(tokenPath())}`, "content-type": "application/json" }, body: JSON.stringify({ text: `Send ${owner} one short line saying the goal test is finished, then end your turn.`, max_rounds: 3 }) });
	if (!res.ok) throw new Error(`POST goal: ${res.status} ${await res.text()}`);
	say("goal set; waiting for the process to die at the judge");
	await died;
	const read = () => JSON.parse(fs.readFileSync(path.join(house.runsDir(), "goals", "goalie.json"), "utf8"));
	const atKill = read();
	say(`killed at round=${atKill.round} phase=${atKill.phase}`);
	const second = start("second");
	const ok = await until(() => ["done", "exhausted", "failed"].includes(read().state), 900_000);
	await sleep(4000);
	await stop(second);
	const g = read();
	const rounds = today().filter((r) => r.goal?.id === g.id).map((r) => r.goal!.round);
	const notices = inboxFiles(owner).filter((n) => n === `goal-end-${g.id}.md`);
	const judged = fs.readFileSync(second.log, "utf8").split("\n").filter((l) => l.includes(`EVENT goal-judged goalie ${g.id} round=1 `)).length;
	finish(ok && atKill.phase === "judge" && atKill.round === 1 && g.state !== "failed" && new Set(rounds).size === rounds.length && notices.length === 1 && judged === 1, `state=${g.state} rounds=${JSON.stringify(rounds)} notices=${notices.length} judged-round-1=${judged} reason=${g.reason}`);
}
if (scenario === "q") {
	const tasker = `---\ndescription: Task crash test.\nbots:\n  budget: 50\n  tools: [tasks]\n---\nWhen a task reaches you, do what it says, then call task_complete with the result and end your turn.\n`;
	ensurePersona(target, tasker);
	const id = ulid();
	const created = new Date().toISOString();
	fs.mkdirSync(path.join(house.runsDir(), "tasks"), { recursive: true });
	fs.writeFileSync(
		path.join(house.runsDir(), "tasks", `${id}.json`),
		JSON.stringify({ id, title: `crash test ${stamp}`, body: "Reply in one line: call task_complete with the result 'ok', then end your turn.", creator: owner, assignee: target, depends_on: [], state: "ready", attempts: 0, tries: 0, comments: [], result: null, created, updated: created, depth: 0, reviews: 0, review_sends: 0, outbox: [], ops: [] }, null, 2),
	);
	const msgId = `task-${id}-1`;
	const taskFile = () => JSON.parse(fs.readFileSync(path.join(house.runsDir(), "tasks", `${id}.json`), "utf8"));
	const firstProc = start("first", { BOTS_TEST_EXIT_AFTER_TASK_WRITE: "1" });
	await new Promise((r) => firstProc.child.once("exit", r));
	const afterKill = taskFile();
	say(`first process died in the dispatch: state=${afterKill.state} attempts=${afterKill.attempts} outbox=${afterKill.outbox.length} message=${house.exists(target, msgId)}`);
	const second = start("second");
	const delivered1 = await until(() => house.exists(target, msgId), 30_000);
	const finished = await until(() => taskFile().state === "done", 900_000);
	await stop(second);
	const t = taskFile();
	const msgs = inboxFiles(target).filter((n) => n === `${msgId}.md`).length;
	const runs = readDay(house.runsDir(), localDate(Date.now())).filter((r) => r.consumed.includes(msgId));
	finish(afterKill.state === "running" && afterKill.outbox.length === 1 && delivered1 && finished && msgs === 1 && t.attempts === 1 && t.state === "done" && runs.length === 1, `state=${t.state} attempts=${t.attempts} messages=${msgs} runs=${runs.length} result=${JSON.stringify(t.result)}`);
}

const before = { target: new Set(from(target)), other: new Set(from(other)) };
const send = (to: string, text: string) => {
	const id = ulid();
	house.write({ id, from: owner, to, thread: id, hop: 0, created: new Date().toISOString(), kind: "message" }, `${text}\n`);
	return id;
};
const text =
	scenario === "none"
		? `Say hello to ${owner} in one line.`
		: `Crash test: call bots_remember once with the note "${NOTE}", then send ${owner} one line saying done. Do not do anything else.`;
const id = send(target, text);
const id2 = send(other, `Crash test: send ${owner} one short line, then end your turn.`);
say(`sent ${id} to ${target}: ${text}`);
say(`sent ${id2} to ${other}`);

let first = start("first", env[scenario] ?? {});
if (scenario === "d") {
	await new Promise((r) => first.child.once("exit", r));
	say(`first process died after submitting; messages still in inboxes: ${house.scan(target).messages.length + house.scan(other).messages.length}`);
	first = start("second");
} else if (trigger[scenario]) {
	const t = trigger[scenario];
	if (!(await waitFor(first.log, t.after, 300_000))) throw new Error(`never saw ${t.after}`);
	await sleep(t.wait);
	first.child.kill("SIGKILL");
	say(`kill -9 pid=${first.child.pid}`);
	await sleep(1000);
	say(`after the kill: replies from ${target} ${from(target).filter((p) => !before.target.has(p)).length}, inbox ${house.scan(target).messages.length}`);
	first = start("second");
}
const ok1 = await ended(id, 900_000);
const ok2 = await ended(id2, 900_000);
first.child.kill("SIGTERM");
await new Promise((r) => first.child.once("exit", r));
const replies = from(target).filter((p) => !before.target.has(p));
const replies2 = from(other).filter((p) => !before.other.has(p));
const memLines = fs.readFileSync(path.join(house.personaDir(target), "memory.md"), "utf8").split("\n").filter((l) => l.includes(NOTE)).length;
const r1 = recordFor(id);
const r2 = recordFor(id2);
const pass =
	ok1 &&
	ok2 &&
	replies.length === 1 &&
	replies2.length === 1 &&
	house.scan(target).messages.length === 0 &&
	house.scan(other).messages.length === 0 &&
	r1?.status === "succeeded" &&
	r2?.status === "succeeded" &&
	memLines <= 1 &&
	(scenario === "none" || memLines === 1);
say(
	`${scenario}: ${target} ${r1?.status} replies=${replies.length} memory-lines=${memLines}; ${other} ${r2?.status} replies=${replies2.length}; inboxes ${house.scan(target).messages.length}/${house.scan(other).messages.length}`,
);
for (const r of [...replies, ...replies2]) console.log(`--- ${r}\n${fs.readFileSync(r, "utf8")}`);
say(pass ? "PASS" : "FAIL");
process.exit(pass ? 0 : 1);
