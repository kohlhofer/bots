// Fourth round of state fixes in the shell: the guard's notice for a container command is made for each distinct set of changed
// files (at most five a run and folder), and a Mac command is reported finished only when its wrapper process had exited before
// the kill, never because a status file says so.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { endedOnItsOwn, runShell } from "../src/tools/shell.ts";
import { makeHouse } from "./helpers.ts";
import { outside, rig, spec } from "./shell-rig.ts";

type N = { text: string; id: string };
const notices = () => {
	const all: N[] = [];
	return { all, notice: (text: string, id: string) => void all.push({ text, id }) };
};

test("a second command that changes a different watched file in the same run and folder is announced; the same change again is not", async (t) => {
	const n = notices();
	const { house, boxes } = await rig(t, { notice: n.notice });
	const out = outside(t);
	const go = (c: string) => boxes.run(house, "kb", spec({ write: [out] }), c, 30_000, undefined, undefined, { run: "r1" });
	await go(`echo 1 > '${out}/.envrc'`);
	await go(`echo 2 > '${out}/.envrc'`);
	assert.equal(n.all.length, 2, "same names: the same id, written once by the store");
	assert.equal(n.all[0].id, n.all[1].id);
	await go(`echo 1 > '${out}/.bashrc'`);
	assert.equal(n.all.length, 3);
	assert.notEqual(n.all[2].id, n.all[0].id);
	assert.match(n.all[2].text, /\.bashrc/);
	// Another run has its own.
	await boxes.run(house, "kb", spec({ write: [out] }), `echo 3 > '${out}/.envrc'`, 30_000, undefined, undefined, { run: "r2" });
	assert.notEqual(n.all[3].id, n.all[0].id);
});

test("a run that touches a new watched file on every command is announced five times, the last saying the rest are not", async (t) => {
	const n = notices();
	const { house, boxes } = await rig(t, { notice: n.notice });
	const out = outside(t);
	const files = [".envrc", ".bashrc", ".zshrc", ".profile", ".bash_profile", ".zprofile", ".zshenv"];
	for (const f of files) await boxes.run(house, "kb", spec({ write: [out] }), `echo x > '${out}/${f}'`, 30_000, undefined, undefined, { run: "r1" });
	const fresh = n.all.filter((x, i) => n.all.findIndex((y) => y.id === x.id) === i);
	assert.ok(n.all.length <= 5 && n.all.length >= 1, String(n.all.length));
	assert.equal(n.all.length, fresh.length);
	assert.equal(n.all.length, 5);
	assert.match(n.all[4].text, /Further changes in this run are not announced\.$/);
	assert.ok(n.all.slice(0, 4).every((x) => !/not announced/.test(x.text)));
});

const can = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec") && !process.env.BOTS_BUILD;
const skip = !can && "no sandbox-exec, or inside a build's sandbox";
const HOLD = `node -e "require('child_process').spawn('sleep',['5'],{detached:true,stdio:['ignore','inherit','inherit']}).unref()"`;


test("Mac: a finished command with a background process on the pipes keeps its code; one that wrote the status file and hangs, or was cut down, is killed and timed out", { skip }, async () => {
	const house = makeHouse({});
	// Not timed from the start: on a loaded machine the command may take seconds to begin. The gap itself (a stop that lands
	// between a command's exit and its pipes closing) is checked on endedOnItsOwn, which needs no clock.
	const done = await runShell(house, "kb", undefined, `${HOLD}; exit 3`, 60_000);
	assert.equal(done.exit_code, 3, JSON.stringify(done));
	assert.equal(done.timed_out, false);
	const forged = await runShell(house, "kb", undefined, `echo 0 > "$TMPDIR/../status"; sleep 30`, 900);
	assert.equal(forged.exit_code, null, JSON.stringify(forged));
	assert.equal(forged.timed_out, true);
	const cut = await runShell(house, "kb", undefined, "sleep 30", 900);
	assert.equal(cut.exit_code, null, JSON.stringify(cut));
	assert.equal(cut.timed_out, true);
});

test("a stopped command had ended on its own only when its wrapper had exited before the stop and the status holds a real exit code", () => {
	assert.equal(endedOnItsOwn({ endedBeforeKill: true }, "3"), true, "finished, then stopped while a background process held the pipes");
	assert.equal(endedOnItsOwn({ endedBeforeKill: true }, "0"), true);
	assert.equal(endedOnItsOwn({ endedBeforeKill: false }, "0"), false, "a command that wrote the status file itself and hangs");
	assert.equal(endedOnItsOwn({}, "0"), false, "a runner that says nothing about the exit");
	assert.equal(endedOnItsOwn({ endedBeforeKill: true }, ""), false, "no status file");
	assert.equal(endedOnItsOwn({ endedBeforeKill: true }, "143"), false, "the wrapper's own signal exit");
	assert.equal(endedOnItsOwn({ endedBeforeKill: true }, "1.5"), false);
});
