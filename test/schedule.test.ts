import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { alexDue, checkSet, due, fireId, loadOwn, noticeKey, noticeNewSchedules, utcStamp, writeFire, type Own } from "../src/own-schedule.ts";
import { writeLimit } from "../src/limits.ts";
import { localDate, localIso, readDay } from "../src/records.ts";
import { delivered, makeHouse, openRuntime, persona, until } from "./helpers.ts";

const cases = JSON.parse(fs.readFileSync(new URL("./fixtures/schedule_cases.json", import.meta.url), "utf8"));

test("schedule_cases.json: every case the plugin and the daemon agree on", () => {
	const now = new Date(cases.now);
	for (const c of cases.cases) {
		const r = checkSet(c.id, c.note, c.when, now);
		if (c.ok) {
			assert.ok("entry" in r, `${c.id}: ${JSON.stringify(r)}`);
			assert.equal(r.entry.kind, c.kind, c.id);
			if (c.note_out) assert.equal(r.entry.note, c.note_out, c.id);
		} else {
			assert.ok("error" in r, `${c.id} should fail`);
			assert.ok(r.error.includes(c.error), `${c.id}: ${r.error} lacks ${c.error}`);
		}
	}
});

const dir = (entries: unknown, raw?: string) => {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-sched-"));
	fs.writeFileSync(path.join(d, "schedule.json"), raw ?? JSON.stringify({ version: 1, entries }));
	return d;
};

test("load: good entries fire, bad ones say why, a past one-time entry still loads", () => {
	const now = Date.parse("2026-11-06T12:00:00Z");
	const own = loadOwn(
		dir([
			{ id: "weekly", kind: "cron", cron: "0 9 * * 1", note: "Look back" },
			{ id: "past", kind: "once", at: "2026-11-01T09:00:00Z", note: "Old" },
			{ id: "bad", kind: "cron", cron: "*/5 * * * *", note: "x" },
			{ id: "weekly", kind: "cron", cron: "0 8 * * 1", note: "again" },
			{ id: "odd", kind: "cron", cron: "0 9 * * 1", note: "x", extra: 1 },
		]),
		now,
	);
	assert.deepEqual(own.entries.map((e) => e.id), ["weekly", "past"]);
	assert.equal(own.errors.length, 3);
	assert.match(own.errors.join("\n"), /bad: it fires 288 times/);
	assert.match(own.errors.join("\n"), /weekly: the id is used twice/);
	assert.match(own.errors.join("\n"), /odd: unknown field `extra`/);
	assert.match(loadOwn(dir(null, "{"), now).errors[0], /schedule.json/);
	assert.deepEqual(loadOwn(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-sched-")), now), { entries: [], errors: [], raw: "" });
});

test("due: a recurring fire in (since, now], a one-time fire at any age and late, fire ids in UTC", () => {
	const own = loadOwn(
		dir([
			{ id: "hourly", kind: "cron", cron: "0 9,10,11,12 * * *", note: "x" },
			{ id: "once", kind: "once", at: "2026-11-01T09:00:00Z", note: "Old" },
			{ id: "later", kind: "once", at: "2026-12-01T09:00:00Z", note: "Not yet" },
		]),
		Date.now(),
	);
	const at = new Date(2026, 10, 6, 10, 0, 30).getTime();
	const fires = due(own, at - 60_000, at);
	assert.deepEqual(fires.map((f) => f.id).sort(), ["hourly", "once"]);
	const h = fires.find((f) => f.id === "hourly")!;
	assert.equal(h.due, new Date(2026, 10, 6, 10, 0).getTime());
	assert.equal(h.late, false);
	assert.equal(fires.find((f) => f.id === "once")!.late, true);
	assert.equal(fireId(h), `sched-hourly-${utcStamp(h.due)}`);
	assert.equal(due(own, at, at + 1000).filter((f) => !f.once).length, 0, "no recurring fire in a window without one");
});

test("Alex's cron: the latest fire in the window per expression", () => {
	const now = new Date(2026, 10, 7, 14, 3).getTime();
	assert.deepEqual(alexDue(["0 */2 * * *"], now - 10 * 60_000, now), [{ expr: "0 */2 * * *", due: new Date(2026, 10, 7, 14, 0).getTime() }]);
	assert.deepEqual(alexDue(["0 */2 * * *"], now - 60_000, now), []);
	assert.equal(alexDue(["* * * * *"], now - 10 * 60_000, now)[0].due, new Date(2026, 10, 7, 14, 3).getTime());
});

test("notice keys match the daemon's, so a switch tells Alex nothing new", () => {
	const note = "Tidy memory: rewrite memory.md with bots_rewrite_memory, keep what still matters, drop what is done or stale.";
	assert.equal(noticeKey({ id: "tidy-memory", kind: "cron", cron: "40 19 * * 0", note }), "11260fdd27a20c42");
	const runs = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-told-"));
	const told: string[] = [];
	const own = (cron: string): Own => ({ entries: [{ id: "tidy-memory", kind: "cron", cron, note }], errors: [], raw: "" });
	fs.writeFileSync(path.join(runs, "schedules_noticed.json"), JSON.stringify({ admin: { "tidy-memory": "11260fdd27a20c42" } }));
	noticeNewSchedules(runs, new Map([["admin", own("40 19 * * 0")]]), (t) => told.push(t));
	assert.equal(told.length, 0);
	noticeNewSchedules(runs, new Map([["admin", own("50 19 * * 0")]]), (t) => told.push(t));
	noticeNewSchedules(runs, new Map([["admin", own("50 19 * * 0")]]), (t) => told.push(t));
	assert.equal(told.length, 1);
	assert.match(told[0], /admin changed its schedule tidy-memory \(recurring, cron 50 19 \* \* 0\)/);
});

const ok = () => fauxAssistantMessage([fauxText("done")]);
const recs = (root: string) => readDay(path.join(root, "runs"), localDate(Date.now()));

test("Alex's cron fires through the inbox: one message, one cron run, nothing for Alex", async () => {
	const house = makeHouse({ ops: persona("Ops.", '  schedule: ["* * * * *"]\n') });
	const { rt, logs } = await openRuntime(house, [ok, ok]);
	rt.start();
	await until(() => recs(house.root).some((r) => r.status === "succeeded"), 10_000, "the cron run");
	await rt.close();
	const fired = delivered(house, "ops").filter((m) => String(m.meta.id).startsWith("cron-ops-"));
	assert.ok(fired.length >= 1);
	assert.equal(fired[0].meta.kind, "schedule");
	const rec = recs(house.root)[0];
	assert.deepEqual(rec.triggers, ["cron"]);
	assert.equal(rec.priority, "cron");
	assert.equal(delivered(house, "alex").length, 0);
	assert.ok(logs.some((l) => l.includes("cron-fire ops")));
});

test("Alex's cron while paused: one fire waits in the inbox, no run and no more fires", async () => {
	const house = makeHouse({ ops: `---\ndescription: Ops.\nbots:\n  schedule: ["* * * * *"]\n---\nBody.\n` });
	writeLimit(house, { id: "limit_01M70M2VY824T8WTRG3D9YF46N", kind: "rate", persona: "ops", runs: 1, asked_at: localIso(Date.now()), until: localIso(Date.now() + 3_600_000) });
	const { rt } = await openRuntime(house, []);
	rt.start();
	await until(() => house.scan("ops").messages.length > 0, 5000, "the fire");
	await new Promise((r) => setTimeout(r, 400));
	await rt.close();
	assert.equal(house.scan("ops").messages.length, 1);
	assert.equal(recs(house.root).length, 0);
});

test("an own one-time schedule fires late at any age, once, and Alex is told it was set once", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	fs.writeFileSync(
		path.join(house.personaDir("ops"), "schedule.json"),
		JSON.stringify({ version: 1, entries: [{ id: "check-backup", kind: "once", at: "2026-11-01T09:00:00Z", note: "Check the backup", created: "2026-10-31T09:00:00Z" }] }),
	);
	let prompt = "";
	const { rt } = await openRuntime(house, [
		async (ctx) => {
			prompt = JSON.stringify(ctx.messages.at(-1));
			return ok();
		},
	]);
	rt.start();
	await until(() => recs(house.root).some((r) => r.status === "succeeded"), 10_000, "the schedule run");
	await rt.close();
	const fire = delivered(house, "ops").find((m) => m.meta.schedule === "check-backup")!;
	assert.equal(fire.meta.id, `sched-check-backup-202611010900`);
	assert.equal(fire.meta.note, "late: the computer was asleep or bots was off");
	assert.match(fire.body, /Your note from 2026-10-3\d:\n\n> Check the backup/);
	assert.match(prompt, /Your schedule check-backup fired/);
	const told = delivered(house, "alex").filter((m) => /set itself a schedule/.test(m.body));
	assert.equal(told.length, 1);
	const { rt: again } = await openRuntime(house, []);
	again.start();
	await new Promise((r) => setTimeout(r, 300));
	await again.close();
	assert.equal(delivered(house, "ops").filter((m) => m.meta.schedule === "check-backup").length, 1, "the fire is not written again");
	assert.equal(delivered(house, "alex").filter((m) => /set itself a schedule/.test(m.body)).length, 1, "told once");
});

test("a persona that only fails to load keeps what Alex was told about its schedules", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	fs.writeFileSync(path.join(house.personaDir("ops"), "schedule.json"), JSON.stringify({ version: 1, entries: [{ id: "weekly", kind: "cron", cron: "0 9 * * 1", note: "Look back" }] }));
	const { rt } = await openRuntime(house, []);
	await rt.tick();
	const told = () => JSON.parse(fs.readFileSync(path.join(house.runsDir(), "schedules_noticed.json"), "utf8"));
	assert.ok(told().ops?.weekly);
	fs.writeFileSync(path.join(house.personaDir("ops"), "persona.md"), "---\nnope: 1\n---\nx\n");
	await rt.tick();
	assert.ok(told().ops?.weekly, "a load error is not a removal");
	fs.rmSync(house.personaDir("ops"), { recursive: true });
	await rt.tick();
	await rt.close();
	assert.equal(told().ops, undefined, "a removed directory is forgotten");
});

test("a schedule fire a run already handled, left in the inbox by a move that failed, starts no empty run; it goes to done/", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const fire = { id: "check", note: "Check", what: "one-time", due: Date.now() - 60_000, once: true, late: false };
	writeFire(house, "ops", fire);
	const { rt, logs } = await openRuntime(house, [ok, ok, ok], { sweepMs: 50 });
	rt.start();
	await until(() => recs(house.root).some((r) => r.status === "succeeded"), 10_000, "the schedule run");
	await rt.settled();
	// The same fire back in the inbox: what a move to done/ that failed after the commit and again at the finalizer leaves.
	writeFire(house, "ops", fire);
	await until(() => house.scan("ops").messages.length === 0, 5000, "the handled fire to go to done/");
	await new Promise((r) => setTimeout(r, 400));
	await rt.close();
	assert.equal(recs(house.root).length, 1, logs.filter((l) => l.includes("submitted")).join("\n"));
});
