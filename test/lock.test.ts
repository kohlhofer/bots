// runs/pi-bots.lock: one runtime per house, and a stale lock (a dead pid, or a pid a reboot gave to another program) taken over.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { acquireLock, type LockHost } from "../src/runtime.ts";

const runs = () => fs.mkdtempSync(path.join(os.tmpdir(), "pibots-lock-"));
/** A host where `procs` are the live pids and their start times. */
const host = (procs: Record<number, string | undefined>): LockHost => ({ alive: (pid) => pid in procs, startOf: (pid) => procs[pid] });

test("lock: taken with our pid and start time, refused to a second runtime, released only by its owner", () => {
	const dir = runs();
	const h = host({ 100: "Mon Nov 23 10:00:00 2026", 200: "Mon Nov 23 11:00:00 2026" });
	const release = acquireLock(dir, h, 100);
	assert.equal(fs.readFileSync(path.join(dir, "pi-bots.lock"), "utf8"), "100", "a bare pid, as older code reads it");
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "pi-bots.lock.start"), "utf8")).started, "Mon Nov 23 10:00:00 2026");
	assert.throws(() => acquireLock(dir, h, 200), /another bots runtime \(pid 100, .*\) holds/);
	release();
	assert.equal(fs.existsSync(path.join(dir, "pi-bots.lock")), false);
	assert.equal(fs.existsSync(path.join(dir, "pi-bots.lock.start")), false);
	acquireLock(dir, h, 200)();
});

test("lock: a dead pid is stale and taken over", () => {
	const dir = runs();
	fs.writeFileSync(path.join(dir, "pi-bots.lock"), "100");
	acquireLock(dir, host({ 200: "t" }), 200);
	assert.equal(fs.readFileSync(path.join(dir, "pi-bots.lock"), "utf8"), "200");
});

test("lock: after a reboot a reused pid that started at another time is stale", () => {
	const dir = runs();
	acquireLock(dir, host({ 100: "Mon Nov 23 10:00:00 2026" }), 100);
	// Rebooted: pid 100 is alive again (or EPERM, another user's), started later, as another program.
	acquireLock(dir, host({ 100: "Tue Nov 24 08:00:00 2026", 300: "Tue Nov 24 08:01:00 2026" }), 300);
	assert.equal(fs.readFileSync(path.join(dir, "pi-bots.lock"), "utf8"), "300");
});

test("lock: a start time that cannot be read, or a lock from older code with no start file, counts the live pid as holding it", () => {
	const dir = runs();
	acquireLock(dir, host({ 100: "Mon Nov 23 10:00:00 2026" }), 100);
	assert.throws(() => acquireLock(dir, host({ 100: undefined, 200: "t" }), 200), /pid 100/);
	const old = runs();
	fs.writeFileSync(path.join(old, "pi-bots.lock"), "100");
	assert.throws(() => acquireLock(old, host({ 100: "whenever", 200: "t" }), 200), /pid 100/);
});

test("lock: the real host reads this process's start time", async () => {
	const { lockHost } = await import("../src/runtime.ts");
	assert.equal(lockHost.alive(process.pid), true);
	assert.match(lockHost.startOf(process.pid) ?? "", /\d{4}$/);
	assert.equal(lockHost.startOf(2 ** 22 + 12345), undefined);
});
