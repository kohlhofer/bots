// Schedules after a sleep or a stop (src/scheduler.ts, src/schedule-state.ts): the latest missed fire of each runs once, late, when it is at
// most a day old; what nothing made up for is counted; a scheduled script stays inside ten minutes.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { delivered, makeHouse, openRuntime, persona } from "./helpers.ts";
import { firesIn, lastFire } from "../src/own-schedule.ts";
import { parseCron } from "../src/persona.ts";
import { scheduleStateFile } from "../src/schedule-state.ts";
import type { House } from "../src/house.ts";

const at = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m).getTime();
const ids = (house: House, who: string) => delivered(house, who).map((m) => String(m.meta.id)).sort();
const ownEntry = (house: House, who: string, entries: unknown[]) => fs.writeFileSync(path.join(house.personaDir(who), "schedule.json"), JSON.stringify({ version: 1, entries }));
/** The fires go to done/, as a run that handled them leaves them. */
const handled = (house: House, who: string) => {
	for (const m of house.scan(who).messages) house.moveToDone(m);
};

test("lastFire finds the latest fire of a long window, also of a cron of every minute; firesIn is bounded", () => {
	const now = at(7, 9, 30);
	assert.equal(lastFire(parseCron("* * * * *"), now - 24 * 3_600_000, now), now);
	assert.equal(lastFire(parseCron("0 */3 * * *"), now - 24 * 3_600_000, now), at(7, 9));
	assert.equal(lastFire(parseCron("0 9 * * *"), at(7, 9), now), undefined, "the window is open at its start");
	assert.equal(firesIn(parseCron("* * * * *"), now - 24 * 3_600_000, now).length, 1000);
});

test("a sleep past the time: the owner's schedule and the persona's own fire once on waking, marked late, and never again", async () => {
	const house = makeHouse({ ops: persona("Ops.", '  schedule: ["0 9 * * *"]\n') });
	ownEntry(house, "ops", [{ id: "mine", kind: "cron", cron: "5 9 * * *", note: "Look" }]);
	let now = at(7, 8, 50);
	const { rt } = await openRuntime(house, [], { now: () => now });
	rt.sweep();
	assert.equal(ids(house, "ops").length, 0);
	now = at(7, 13, 30);
	rt.sweep();
	assert.equal(ids(house, "ops").length, 2, ids(house, "ops").join());
	const [alex, own] = [delivered(house, "ops").find((m) => String(m.meta.id).startsWith("cron-"))!, delivered(house, "ops").find((m) => m.meta.schedule === "mine")!];
	assert.match(String(alex.meta.note), /cron 0 9 \* \* \*; late: the computer was asleep/);
	assert.match(alex.body, /due .*09:00; it fired late/);
	assert.match(own.body, /It was due .*09:05 and fired late/);
	handled(house, "ops");
	now += 2000;
	rt.sweep();
	assert.equal(house.scan("ops").messages.length, 0, "once");
	assert.deepEqual(rt.missedSchedules("ops"), [], "made up for: nothing was missed");
	await rt.close();
});

test("several missed fires: only the latest runs, the others are counted; one more than a day old does not run and is counted", async () => {
	const house = makeHouse({ ops: persona("Ops.", '  schedule: ["0 */2 * * *", "0 7 1 * *"]\n') });
	let now = at(1, 6, 30);
	const { rt } = await openRuntime(house, [], { now: () => now });
	rt.sweep();
	now = at(3, 9, 10);
	rt.sweep();
	assert.deepEqual(delivered(house, "ops").map((m) => String(m.meta.note).split(";")[0]), ["alex cron 0 */2 * * *"]);
	const missed = rt.missedSchedules("ops");
	const often = missed.find((m) => m.cron === "0 */2 * * *")!;
	assert.equal(often.count, 24, JSON.stringify(often));
	assert.equal(often.ran, new Date(at(3, 8)).toISOString());
	assert.equal(often.last, new Date(at(3, 6)).toISOString());
	assert.deepEqual(missed.find((m) => m.cron === "0 7 1 * *"), { source: "owner", id: null, cron: "0 7 1 * *", count: 1, last: new Date(at(1, 7)).toISOString(), ran: null, at: new Date(now).toISOString() });
	now += 2000;
	rt.sweep();
	assert.equal(rt.missedSchedules("ops").length, 2, "found once");
	now += 8 * 86_400_000;
	assert.equal(rt.missedSchedules("ops").length, 0, "shown for a week");
	await rt.close();
});

test("a stop past the time: the next start fires it late, once; a schedule added while bots was off is not owed its earlier time", async () => {
	const house = makeHouse({ ops: persona("Ops.", '  schedule: ["0 9 * * *"]\n') });
	let now = at(7, 8, 50);
	const first = await openRuntime(house, [], { now: () => now });
	first.rt.sweep();
	await first.rt.close();
	fs.writeFileSync(path.join(house.personaDir("ops"), "persona.md"), persona("Ops.", '  schedule: ["0 9 * * *", "0 10 * * *"]\n'));
	now = at(7, 12);
	const second = await openRuntime(house, [], { now: () => now });
	second.rt.sweep();
	assert.equal(ids(house, "ops").length, 1);
	assert.match(delivered(house, "ops")[0].body, /cron 0 9 \* \* \*, due .*09:00; it fired late/);
	handled(house, "ops");
	await second.rt.close();
	now += 60_000;
	const third = await openRuntime(house, [], { now: () => now });
	third.rt.sweep();
	assert.equal(house.scan("ops").messages.length, 0, "not written again after another restart");
	await third.rt.close();
});

test("a pause over the sleep: nothing it held is made up for after the resume, nor by a restart hours later", async () => {
	const house = makeHouse({ ops: persona("Ops.", '  schedule: ["0 9 * * *"]\n') });
	let now = at(7, 8, 50);
	const one = await openRuntime(house, [], { now: () => now });
	one.rt.sweep();
	await one.rt.pause("ops");
	now = at(7, 11);
	one.rt.resume("ops");
	one.rt.sweep();
	assert.equal(house.scan("ops").messages.length, 0);
	assert.deepEqual(one.rt.missedSchedules("ops"), []);
	await one.rt.close();
	now = at(7, 15);
	const two = await openRuntime(house, [], { now: () => now });
	two.rt.sweep();
	assert.equal(house.scan("ops").messages.length, 0, "the resume's stamp outlives the ten minutes it was kept for");
	await two.rt.close();
});

test("the weekly review is made up for within a day of its time, and only once", async () => {
	const house = makeHouse({ ops: persona("Ops.") }, 'reflect_at: "0 19 * * 0"\n');
	let now = at(6, 18, 50); // a Sunday
	const { rt } = await openRuntime(house, [], { now: () => now });
	rt.sweep();
	now = at(7, 8, 15);
	rt.sweep();
	assert.deepEqual(ids(house, "ops").map((i) => i.slice(0, 11)), ["reflect-ops"]);
	assert.match(delivered(house, "ops")[0].body, /it runs late/);
	assert.deepEqual(rt.missedSchedules("ops"), []);
	handled(house, "ops");
	now += 2000;
	rt.sweep();
	assert.equal(house.scan("ops").messages.length, 0);
	now = at(15, 8); // over a day past the next Sunday
	rt.sweep();
	assert.equal(house.scan("ops").messages.length, 0);
	assert.equal(rt.missedSchedules("ops")[0]?.source, "review");
	await rt.close();
});

test("a scheduled script is not run for a time more than ten minutes ago; it is counted", async () => {
	const house = makeHouse({ ops: persona("Ops.", '  jobs:\n    - {id: tidy, cron: "0 9 * * *", script: tidy}\n') });
	fs.mkdirSync(path.join(house.root, "scripts"));
	const ran = path.join(house.root, "ran");
	fs.writeFileSync(path.join(house.root, "scripts", "tidy"), `#!/bin/sh\necho x >> '${ran}'\n`, { mode: 0o755 });
	let now = at(7, 8, 50);
	const { rt } = await openRuntime(house, [], { now: () => now });
	rt.sweep();
	assert.equal(rt.personas.personas.get("ops")?.jobs.length, 1, JSON.stringify([...rt.personas.errors]));
	now = at(7, 9, 30);
	rt.sweep();
	await Promise.all([...rt.jobs.running.values()].map((r) => r.done));
	assert.equal(fs.existsSync(ran), false);
	assert.deepEqual(rt.missedSchedules("ops").map((m) => [m.source, m.id, m.count]), [["job", "tidy", 1]]);
	await rt.close();
});

test("a state file that does not parse is no state: the start looks ten minutes back, and the file is written anew", async () => {
	const house = makeHouse({ ops: persona("Ops.", '  schedule: ["0 9 * * *"]\n') });
	fs.writeFileSync(scheduleStateFile(house), "{nope");
	const { rt, logs } = await openRuntime(house, [], { now: () => at(7, 9, 30) });
	rt.sweep();
	assert.equal(house.scan("ops").messages.length, 0);
	assert.ok(logs.some((l) => l.includes("schedule-state.json is not read")));
	assert.equal(JSON.parse(fs.readFileSync(scheduleStateFile(house), "utf8")).at, new Date(at(7, 9, 30)).toISOString());
	await rt.close();
});
