// The owner's pause (src/owner-pause.ts): one persona or the whole house, held until he resumes it, across a restart; its run
// stopped by Stop's path, every message waiting, schedule fires skipped and not saved up, and only his own routes reach it.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { pauseFile, readPause } from "../src/owner-pause.ts";
import { localDate, readDay } from "../src/records.ts";
import { listen } from "../src/web.ts";
import { makeHouse, message, openRuntime, persona, replier, sleep, until } from "./helpers.ts";

const recs = (root: string) => readDay(path.join(root, "runs"), localDate(Date.now()));
const many = (f: FauxResponseFactory, n = 8) => Array.from({ length: n }, () => f);

/** A model that never answers until its request is aborted; `started` is set once it was asked. */
function hanging(): { step: FauxResponseFactory; started: () => boolean } {
	let started = false;
	return {
		started: () => started,
		step: (_ctx, options) =>
			new Promise((resolve) => {
				started = true;
				const done = () => resolve(fauxAssistantMessage([fauxText("")], { stopReason: "aborted" }));
				if (options?.signal?.aborted) return done();
				options?.signal?.addEventListener("abort", done);
			}),
	};
}

/** A cron expression that fired two minutes ago: inside the startup catch-up window. */
function justNow(): string {
	const d = new Date(Date.now() - 120_000);
	return `${d.getMinutes()} ${d.getHours()} * * *`;
}

test("pause: the run going is stopped, messages from the owner and a persona wait, across a restart, and run on resume", async () => {
	const house = makeHouse({ slow: persona("Slow."), chief: persona("Chief.") });
	message(house, "slow", "take your time");
	const h = hanging();
	const first = await openRuntime(house, [h.step], { watchdogMs: 100 });
	first.rt.start();
	await until(h.started, 5000, "the model to be asked");
	const run = first.rt.active.get("slow")!.run.runId;
	const out = await first.rt.pause("slow");
	assert.equal(out.status, 200, JSON.stringify(out.body));
	assert.deepEqual((out.body as { stopped: string[] }).stopped, [run]);
	await until(() => recs(house.root).some((r) => r.id === run && r.status === "stopped"), 10_000, "the stopped record");
	assert.ok(first.rt.ownerPausedSince("slow"));
	assert.equal(first.rt.ownerPausedSince("chief"), null, "only the one persona");
	message(house, "slow", "and this, from the owner");
	message(house, "slow", "and this, from chief", "chief");
	await sleep(400);
	assert.equal(recs(house.root).length, 1, "nothing new started");
	assert.equal(house.scan("slow").messages.length, 2, "both wait in the inbox");
	assert.equal(first.rt.queue.isPending("slow"), false, "and hold no queue entry");
	assert.ok(first.logs.some((l) => l.includes("EVENT owner-pause slow")));
	await first.rt.close();

	// A restart keeps it paused; resume runs what waited.
	const second = await openRuntime(house, many(replier()));
	assert.ok(second.rt.ownerPausedSince("slow"), "still paused after the restart");
	second.rt.start();
	await sleep(400);
	assert.equal(recs(house.root).length, 1, "still nothing new");
	assert.equal(second.rt.resume("slow").status, 200);
	await until(() => recs(house.root).some((r) => r.id !== run && r.status === "succeeded"), 10_000, "the run after the resume");
	await until(() => house.scan("slow").messages.length === 0, 5000, "the inbox to empty");
	await second.rt.close();
	assert.deepEqual(readPause(house).pause.personas, {});
});

test("pause all: every persona waits, a persona's own resume does not lift it, Resume all does; pausing twice is one pause", async () => {
	const house = makeHouse({ a: persona("A."), b: persona("B.") });
	const { rt, logs } = await openRuntime(house, many(replier()));
	await rt.pause();
	const since = rt.housePaused();
	assert.ok(since);
	await rt.pause();
	assert.equal(rt.housePaused(), since, "a second press keeps the first time");
	assert.equal(logs.filter((l) => l.includes("EVENT owner-pause all")).length, 1);
	message(house, "a", "hi a");
	message(house, "b", "hi b");
	rt.start();
	await sleep(400);
	assert.equal(recs(house.root).length, 0, "nothing starts");
	await rt.pause("a");
	rt.resume("a");
	await sleep(300);
	assert.equal(recs(house.root).length, 0, "the house's pause still holds a");
	assert.equal(rt.resume("b").body && (rt.resume("b").body as { was_paused: boolean }).was_paused, false, "b had no pause of its own");
	rt.resume();
	await until(() => recs(house.root).filter((r) => r.status === "succeeded").length === 2, 10_000, "both runs");
	await rt.close();
	assert.equal(readPause(house).pause.house, undefined);
});

test("pause: a schedule fire is skipped and logged, not saved up, and a restart soon after the resume does not write it", async () => {
	const house = makeHouse({ ops: persona("Ops.", `  schedule: ["${justNow()}"]\n`) });
	fs.writeFileSync(pauseFile(house), JSON.stringify({ personas: { ops: new Date().toISOString() } }));
	const first = await openRuntime(house, many(replier()));
	first.rt.start();
	await until(() => first.logs.some((l) => /EVENT schedule-skip ops cron-ops-/.test(l)), 5000, "the skip");
	assert.equal(house.scan("ops").messages.length, 0, "no fire written");
	first.rt.resume("ops");
	await sleep(400);
	assert.equal(house.scan("ops").messages.length, 0, "nor after the resume");
	await first.rt.close();
	// The fire is still inside the startup catch-up window; the resume's stamp keeps the restart from writing it.
	const second = await openRuntime(house, many(replier()));
	second.rt.start();
	await sleep(400);
	await second.rt.close();
	assert.equal(house.scan("ops").messages.length, 0);
	assert.equal(recs(house.root).length, 0, "no run at all");
});

test("pause: a file that does not parse pauses nothing and says so; a paused persona that is gone loses its pause", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	fs.writeFileSync(pauseFile(house), "{not json");
	const one = await openRuntime(house, many(replier()));
	assert.ok(one.logs.some((l) => l.includes("owner-pause.json does not parse")));
	assert.equal(one.rt.ownerPausedSince("ops"), null);
	await one.rt.close();
	fs.writeFileSync(pauseFile(house), JSON.stringify({ personas: { ops: new Date().toISOString(), gone: new Date().toISOString() } }));
	const two = await openRuntime(house, many(replier()));
	two.rt.start();
	await until(() => !("gone" in readPause(house).pause.personas), 5000, "the gone persona to lose its pause");
	assert.ok(two.rt.ownerPausedSince("ops"));
	await two.rt.close();
});

test("routes: pause and resume need the token and a clear target; Run now is refused while paused", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const { rt } = await openRuntime(house, many(replier()));
	const port = await new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});
	const TOKEN = "t".repeat(32);
	const w = await listen({ ...rt.config, port }, TOKEN);
	w.attach(rt);
	const post = (route: string, body: unknown, token: string | null = TOKEN) =>
		fetch(`http://127.0.0.1:${port}${route}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) } });
	try {
		assert.equal((await post("/api/pause", { persona: "ops" }, null)).status, 401, "no token, no pause");
		assert.equal((await post("/api/pause", {})).status, 400, "an empty body pauses nothing");
		assert.equal((await post("/api/pause", { persona: "ops", all: true })).status, 400);
		assert.equal((await post("/api/pause", { persona: "nobody" })).status, 404);
		assert.equal((await post("/api/pause", { persona: "ops" })).status, 200);
		const run = await post("/api/runs", { persona: "ops" });
		assert.equal(run.status, 409);
		assert.match(((await run.json()) as { error: string }).error, /paused/);
		const list = (await (await fetch(`http://127.0.0.1:${port}/api/personas`, { headers: { authorization: `Bearer ${TOKEN}` } })).json()) as { personas: { id: string; owner_paused: string | null }[]; house_paused: string | null };
		assert.ok(list.personas.find((p) => p.id === "ops")?.owner_paused);
		assert.equal(list.house_paused, null);
		assert.equal((await post("/api/pause", { all: true })).status, 200);
		assert.ok(rt.housePaused());
		assert.equal((await post("/api/resume", { all: true })).status, 200);
		assert.equal((await post("/api/resume", { persona: "ops" })).status, 200);
		assert.equal(rt.ownerHeld("ops"), false);
	} finally {
		await w.close();
		await rt.close();
	}
});

test("pause: a persona's job fires are skipped and logged, its script not run; the house's pause skips every persona's; the plugin env says paused", async () => {
	const house = makeHouse({ ops: persona("Ops.", `  jobs:\n    - {id: tick, cron: "${justNow()}", script: tick.sh}\n`), b: persona("B.") });
	fs.mkdirSync(path.join(house.root, "scripts"), { recursive: true });
	const script = path.join(house.root, "scripts", "tick.sh");
	fs.writeFileSync(script, `#!/bin/sh\necho ran > ${path.join(house.root, "ran.txt")}\n`, { mode: 0o755 });
	fs.writeFileSync(pauseFile(house), JSON.stringify({ house: new Date().toISOString(), personas: {} }));
	const { rt, logs } = await openRuntime(house, many(replier()));
	rt.start();
	await until(() => logs.some((l) => /EVENT job-skip ops tick job-ops-tick-\d+: paused/.test(l)), 5000, "the job's skip");
	await sleep(300);
	assert.equal(fs.existsSync(path.join(house.root, "ran.txt")), false, "the script did not run");
	assert.equal(fs.existsSync(path.join(house.root, "runs", "jobs")) && fs.readdirSync(path.join(house.root, "runs", "jobs")).length > 0, false, "no claim written");
	const side = (rt as unknown as { houses: { side: { personas(): { id: string; paused?: boolean }[] } } }).houses.side;
	assert.deepEqual(side.personas().map((p) => [p.id, p.paused]).sort(), [["b", true], ["ops", true]], "a plugin's personas() says paused");
	rt.resume();
	await sleep(300);
	assert.equal(fs.existsSync(path.join(house.root, "ran.txt")), false, "not saved up for the resume");
	assert.deepEqual(side.personas().map((p) => p.paused), [false, false]);
	await rt.close();
});

test("pause: a start already past the check when the owner pauses is stopped once its commit lands", async () => {
	const house = makeHouse({ slow: persona("Slow.") });
	message(house, "slow", "take your time");
	const h = hanging();
	let rt!: Awaited<ReturnType<typeof openRuntime>>["rt"];
	let paused = false;
	const opened = await openRuntime(house, [h.step], {
		watchdogMs: 100,
		faults: {
			// Between the dispatcher's ownerHeld check and the commit: the owner presses Pause and nothing is in `active` yet.
			beforeCommit: () => {
				if (paused) return;
				paused = true;
				void rt.pause("slow");
			},
		},
	});
	rt = opened.rt;
	rt.start();
	await until(() => recs(house.root).some((r) => r.status === "stopped"), 10_000, "the start to be stopped");
	assert.equal(rt.active.size, 0);
	assert.ok(rt.ownerPausedSince("slow"));
	await rt.close();
});

test("pause: a one-time schedule entry due while paused is skipped for good, logged once, and does not fire after the resume or a restart", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const at = new Date(Date.now() - 60_000).toISOString();
	fs.writeFileSync(path.join(house.personaDir("ops"), "schedule.json"), JSON.stringify({ version: 1, entries: [{ id: "once", kind: "once", at, note: "Check the thing" }] }));
	fs.writeFileSync(pauseFile(house), JSON.stringify({ personas: { ops: new Date().toISOString() } }));
	const first = await openRuntime(house, many(replier()), { sweepMs: 50 });
	first.rt.start();
	await until(() => first.logs.some((l) => /EVENT schedule-skip ops sched-once-/.test(l)), 5000, "the skip");
	await sleep(400);
	assert.equal(first.logs.filter((l) => /EVENT schedule-skip ops sched-once-/.test(l)).length, 1, "logged once, not every pass");
	first.rt.resume("ops");
	await sleep(400);
	assert.equal(house.scan("ops").messages.length, 0, "no fire after the resume");
	await first.rt.close();
	// Long after: the resume's catch-up stamp is gone, and the entry is still due.
	const second = await openRuntime(house, many(replier()), { now: () => Date.now() + 3_600_000 });
	second.rt.start();
	await sleep(400);
	await second.rt.close();
	assert.equal(house.scan("ops").messages.length, 0, "nor after a restart");
	assert.equal(recs(house.root).length, 0, "no run at all");
});

test("pause: a one-time entry the persona moves to a new time after the skip fires then", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const file = path.join(house.personaDir("ops"), "schedule.json");
	// Fire ids are stamped to the minute: the skipped time is five minutes back, so the new one is always another fire.
	fs.writeFileSync(file, JSON.stringify({ version: 1, entries: [{ id: "once", kind: "once", at: new Date(Date.now() - 300_000).toISOString(), note: "Check" }] }));
	fs.writeFileSync(pauseFile(house), JSON.stringify({ personas: { ops: new Date().toISOString() } }));
	const { rt, logs } = await openRuntime(house, many(replier()), { sweepMs: 50 });
	rt.start();
	await until(() => logs.some((l) => /EVENT schedule-skip ops sched-once-/.test(l)), 5000, "the skip");
	rt.resume("ops");
	fs.writeFileSync(file, JSON.stringify({ version: 1, entries: [{ id: "once", kind: "once", at: new Date(Date.now() - 1000).toISOString(), note: "Check" }] }));
	await until(() => logs.some((l) => /EVENT schedule-fire ops sched-once-/.test(l)), 5000, "the new time's fire");
	await rt.close();
});
