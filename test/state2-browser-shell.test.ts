// Second round of state fixes in the browser manager (src/browser.ts), the container shell (src/shell-container.ts) and the Mac shell
// (src/sandbox.ts, src/tools/shell.ts): a press that never went is not a send, a teardown that fails still frees its slot, a Stop
// during the container's start ends the wait, a stalled proxy head is counted, and a finished Mac command is not reported killed.
import assert from "node:assert/strict";
import { LEGACY_OWNER } from "../src/owner.ts";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Browsers, type BrowsersOptions } from "../src/browser.ts";
import { runShell } from "../src/tools/shell.ts";
import { fakeContainer } from "./browser-fake.ts";
import { makeHouse, until } from "./helpers.ts";
import { listed, rig as shellRig, script, spec } from "./shell-rig.ts";

const dirs: string[] = [];
const all: Browsers[] = [];
after(async () => {
	for (const b of all) await b.closeAll().catch(() => {});
	for (const d of dirs) {
		await new Promise((res) => execFile(path.join(d, "container"), ["ls"], res));
		fs.rmSync(d, { recursive: true, force: true });
	}
});

const URL1 = "https://example.com/";
const RUN = "run-1";
const PAGE = { title: "Tasca", url: URL1, text: "", links: [], ax: [] };

function rig(extra: Partial<BrowsersOptions> = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-state2-"));
	const tmp = fs.mkdtempSync("/tmp/bbt-");
	dirs.push(dir, tmp);
	fs.writeFileSync(path.join(dir, "spec.json"), JSON.stringify({ pages: { [URL1]: PAGE } }));
	const b = new Browsers({ owner: LEGACY_OWNER, log: () => {}, root: makeHouse({}).root, cli: [fakeContainer(dir)], platform: "darwin-arm64", tmp, stepMs: 400, startMs: 8000, ...extra });
	all.push(b);
	return { b, dir, tmp };
}

type Priv = {
	live: Map<string, { active: unknown; cdp: unknown }>;
	input(l: unknown, tab: unknown, method: string, params: object): Promise<void>;
	pressed(l: unknown, tab: unknown, a: object, t: object, what: string, p: object, hit: object, before: string, verb: string, sent?: { v: boolean }): Promise<unknown>;
	remove(name: string): Promise<void>;
	locks: Map<string, unknown>;
};

async function pressWith(failure: Error | undefined): Promise<boolean> {
	const { b } = rig();
	await b.open(RUN, "ops", URL1);
	const x = b as unknown as Priv;
	const l = x.live.get(RUN)!;
	x.input = async () => {
		if (failure) throw failure;
	};
	const sent = { v: false };
	await x.pressed(l, l.active, { action: "click", ref: "e1" }, { ref: "e1", objectId: "o" }, "the button", { x: 1, y: 1, pageX: 1, pageY: 1 }, { backendNodeId: 1 }, URL1, "clicked", sent).catch(() => {});
	return sent.v;
}

test("press: a first mouse event that failed with a protocol error (page or session gone) did not go; one that went, or whose connection ended, counts as dispatched", async () => {
	assert.equal(await pressWith(new Error("No session with given id")), false, "the browser has no such session: nothing reached a page");
	assert.equal(await pressWith(new Error("closed")), true, "a browser closed under the step (a Stop) may have taken the press");
	assert.equal(await pressWith(new Error("Input.dispatchMouseEvent timed out")), true, "a reply that never came is not a press that never went");
	assert.equal(await pressWith(new Error("Target crashed")), true, "any other error may have followed the press");
	assert.equal(await pressWith(new Error("the browser's connection closed")), true, "a lost connection may have taken the press: fail closed");
	assert.equal(await pressWith(undefined), true, "the press went");
});

test("a teardown that throws still frees the run's slot", async () => {
	const { b } = rig();
	await b.open(RUN, "ops", URL1);
	const x = b as unknown as Priv;
	assert.ok(x.live.has(RUN));
	x.remove = async () => {
		throw new Error("container tool gone");
	};
	await b.close(RUN);
	assert.equal(x.live.has(RUN), false, "the entry is gone");
	assert.equal(x.locks.has(RUN), false);
});

test("a Stop during the container's start ends the wait at once and removes the container", async (t) => {
	const { house, dir, boxes } = await shellRig(t);
	fs.writeFileSync(path.join(dir, "noguest"), "");
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 600);
	const t0 = Date.now();
	const r = await boxes.run(house, "kb", spec(), "echo no", 60_000, ac.signal);
	assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms; the start waits 15 s`);
	assert.deepEqual(r, { stdout: "", stderr: "", exit_code: null, timed_out: false });
	await until(() => listed(dir).filter((n) => n.startsWith("bots-shell-")).length === 0, 5000, "the container is gone");
});

test("a proxy head that never finishes is counted in the footer", async (t) => {
	const { house, dir, boxes, port } = await shellRig(t);
	const stall = script(dir, "stall.cjs", `const net = require("node:net");\nconst c = net.connect(Number(process.argv[2]), "127.0.0.1", () => c.write("CONN"));\nc.on("error", () => {});\nc.on("close", () => process.exit(0));\nsetTimeout(() => process.exit(0), 8000);\n`);
	const r = await boxes.run(house, "kb", spec(), `${stall} ${port}`, 30_000, undefined, undefined, { hosts: ["pub.test"] });
	assert.match(r.stderr, /\[container\] refused: a request head that did not finish \(no complete request head in time, 1 request\)/, r.stderr);
});

const can = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec") && !process.env.BOTS_BUILD;
const skip = !can && "no sandbox-exec, or inside a build's sandbox";
const HOLD = `node -e "require('child_process').spawn('sleep',['5'],{detached:true,stdio:['ignore','inherit','inherit']}).unref()"`;


test("a Mac command that finished while a background process held the pipes keeps its exit code when the timer fires in the gap; one cut down is still killed", { skip }, async () => {
	const house = makeHouse({});
	// Not timed from the start: on a loaded machine the command may take seconds to begin. The gap itself (a stop that lands
	// between a command's exit and its pipes closing) is checked on endedOnItsOwn, which needs no clock.
	const done = await runShell(house, "kb", undefined, `${HOLD}; exit 3`, 60_000);
	assert.equal(done.exit_code, 3, JSON.stringify(done));
	assert.equal(done.timed_out, false);
	const cut = await runShell(house, "kb", undefined, "sleep 30", 900);
	assert.equal(cut.exit_code, null, JSON.stringify(cut));
	assert.equal(cut.timed_out, true);
});
