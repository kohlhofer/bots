// The container shell's small rules: one retry when the guest never speaks, and what a timeout returns.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { calls } from "./shell-fake.ts";
import { listed, rig, spec, values } from "./shell-rig.ts";

const runs = (dir: string) => calls(dir).filter((a) => a[0] === "run");

test("a guest that dies before its first byte is retried once in a new container; a second failure is not retried", async (t) => {
	const { house, dir, boxes } = await rig(t);
	fs.writeFileSync(path.join(dir, "failonce"), "");
	const r = await boxes.run(house, "kb", spec(), "echo second", 30_000);
	assert.equal(r.exit_code, 0, JSON.stringify(r));
	assert.equal(r.stdout, "second");
	const first = runs(dir);
	assert.equal(first.length, 2);
	const names = first.map((a) => values(a, "--name")[0]);
	assert.notEqual(names[0], names[1], "a new name");
	assert.deepEqual(listed(dir).filter((n) => n.startsWith("bots-shell-")), []);
	// Failing every time: two starts, not three.
	fs.writeFileSync(path.join(dir, "runexit"), "1");
	const bad = await boxes.run(house, "kb", spec(), "echo never", 30_000);
	assert.equal(bad.exit_code, null);
	assert.match(bad.stderr, /^Not run: /);
	assert.equal(runs(dir).length - first.length, 2, "at most one retry");
});

test("a guest that never connects is retried once, and then the command is not run", async (t) => {
	const { house, dir, boxes } = await rig(t, { startMs: 700, firstByteMs: 300 });
	fs.writeFileSync(path.join(dir, "noguest"), "");
	const r = await boxes.run(house, "kb", spec(), "echo never", 30_000);
	assert.equal(r.exit_code, null);
	assert.match(r.stderr, /^Not run: /);
	assert.equal(runs(dir).length, 2);
});

test("a timeout returns what the command had printed, capped, with timed_out", async (t) => {
	const { house, boxes } = await rig(t);
	const r = await boxes.run(house, "kb", spec(), "echo out; echo err >&2; sleep 30", 2000);
	assert.equal(r.timed_out, true);
	assert.equal(r.exit_code, null);
	assert.equal(r.stdout, "out");
	assert.equal(r.stderr, "err");
});
