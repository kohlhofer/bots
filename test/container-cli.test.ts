// The container CLI layer the browser, the container shell and the workspace share (src/container-cli.ts): the removal ladder,
// the reap and its time limit, and the wait for a guest. Against a small stand-in for Apple's CLI written here.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ContainerCli, waitUntil } from "../src/container-cli.ts";
import { MAC_ONLY, sleep, until } from "./helpers.ts";

const SENTENCES = { missing: "m", stopped: "s", image: "i", mac: "a", shape: "x" };

/** A CLI that logs each call and keeps containers as `c-<name>` files: `delete --force` removes one, unless `dir/stuck` is there. */
function fake(t: TestContext) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-ccli-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const bin = path.join(dir, "container");
	fs.writeFileSync(
		bin,
		`#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const dir = path.dirname(process.argv[1]);
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "argv.log"), JSON.stringify(args) + "\\n");
const stuck = fs.existsSync(path.join(dir, "stuck"));
if (args[0] === "ls") console.log(JSON.stringify(fs.readdirSync(dir).filter((f) => f.startsWith("c-")).map((f) => ({ configuration: { id: f.slice(2), labels: JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) }, status: { state: "running" } }))));
else if (args[0] === "delete" && !stuck) fs.rmSync(path.join(dir, "c-" + args[args.length - 1]), { force: true });
`,
		{ mode: 0o755 },
	);
	const logs: string[] = [];
	const cli = new ContainerCli({ what: "test", sentences: SENTENCES, image: "sha256:x", cli: [bin], platform: "darwin-arm64", stepMs: 3000, log: (l) => logs.push(l) });
	const seed = (name: string, labels: Record<string, string> = {}) => fs.writeFileSync(path.join(dir, `c-${name}`), JSON.stringify(labels));
	const calls = () => fs.readFileSync(path.join(dir, "argv.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
	return { dir, cli, logs, seed, calls };
}

test("remove deletes with --force first and stops there when the container is gone: no kill", { skip: MAC_ONLY }, async (t) => {
	const { cli, seed, calls } = fake(t);
	seed("bots-test-a");
	await cli.remove("bots-test-a");
	assert.deepEqual(calls(), [["delete", "--force", "bots-test-a"], ["ls", "-a", "--format", "json"]]);
});

test("remove of a container the CLI cannot delete: kill and delete again, then the runtime helper is killed", { skip: MAC_ONLY }, async (t) => {
	const { dir, cli, seed, calls, logs } = fake(t);
	const name = `bots-test-${process.pid}-stuck`;
	seed(name);
	fs.writeFileSync(path.join(dir, "stuck"), "");
	// What a container's runtime helper looks like to pgrep: a process whose argv carries `--uuid <name>`.
	const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", "--uuid", name], { stdio: "ignore" });
	t.after(() => helper.kill("SIGKILL"));
	const gone = new Promise((r) => helper.once("exit", r));
	await until(() => helper.pid !== undefined, 2000);
	await cli.remove(name);
	assert.deepEqual(calls(), [["delete", "--force", name], ["ls", "-a", "--format", "json"], ["kill", name], ["delete", "--force", name], ["ls", "-a", "--format", "json"]]);
	await gone;
	assert.ok(logs.includes(`EVENT test ${name} removed by killing its runtime helper`));
});

test("reap removes only ours of another boot, and leaves no timer behind", { skip: MAC_ONLY }, async (t) => {
	const { cli, seed, calls, logs } = fake(t);
	const ours = { label: "bots.test", house: "h1", boot: "now", prefix: "bots-test-" };
	seed("bots-test-old", { "bots.test": "1", "bots.house": "h1", "bots.boot": "then" });
	seed("bots-test-now", { "bots.test": "1", "bots.house": "h1", "bots.boot": "now" });
	seed("bots-test-other", { "bots.test": "1", "bots.house": "h2", "bots.boot": "then" });
	seed("bots-test-noboot", { "bots.test": "1", "bots.house": "h1" });
	seed("hermes", { "bots.test": "1", "bots.house": "h1", "bots.boot": "then" });
	const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
	const before = timers();
	assert.equal(await cli.reap(ours), 1);
	assert.equal(timers(), before, "the 10 s bound of the reap is cleared once it is done");
	assert.deepEqual(calls().filter((c) => c[0] !== "ls").map((c) => c.at(-1)), ["bots-test-old"]);
	assert.ok(logs.includes("EVENT removed 1 test containers left by the last process"));
	// Off an Apple-silicon Mac nothing is run.
	const linux = new ContainerCli({ what: "test", sentences: SENTENCES, image: "sha256:x", cli: [path.join(os.tmpdir(), "nope")], platform: "linux-x64" });
	assert.equal(await linux.reap(ours), 0);
});

test("waitUntil resolves when ready, rejects with the failure, and on its time limit stops polling", async () => {
	let ready = false;
	const ok = waitUntil(() => ready, () => undefined, 5000, () => new Error("late"));
	setTimeout(() => (ready = true), 30);
	await ok;
	await assert.rejects(waitUntil(() => false, () => new Error("failed"), 5000, () => new Error("late")), /failed/);
	let polls = 0;
	await assert.rejects(
		waitUntil(() => (polls++, false), () => undefined, 60, () => new Error("late")),
		/late/,
	);
	const after = polls;
	await sleep(100);
	assert.equal(polls, after, "no poll after the time limit");
});
