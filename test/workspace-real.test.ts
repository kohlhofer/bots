// A persona's workspace against Apple's real `container` tool. Opt-in, never in `npm test` by default: BOTS_TEST_CONTAINER=1 node --test test/workspace-real.test.ts
// It starts real workspace VMs of the image the browser pulled (labelled bots.workspace=1, named bots-ws-*) with a 1 GB volume
// of the test house's own, removes both at the end, and uses no network but loopback.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { test } from "node:test";
import { CLI_PATHS } from "../src/browser.ts";
import { ShellBoxes } from "../src/shell-container.ts";
import { Workspaces } from "../src/workspace.ts";
import { BackgroundJobs } from "../src/ws-jobs.ts";
import { makeHouse, persona } from "./helpers.ts";
import { spec } from "./shell-rig.ts";

const on = process.env.BOTS_TEST_CONTAINER === "1";
const skip = !on && "set BOTS_TEST_CONTAINER=1 to run workspaces against a real container";
const cli = () => CLI_PATHS.find((p) => fs.existsSync(p))!;
const ours = (): string[] => {
	const list = JSON.parse(execFileSync(cli(), ["ls", "-a", "--format", "json"], { encoding: "utf8", timeout: 20_000 })) as { configuration: { id: string } }[];
	return list.map((c) => c.configuration.id).filter((n) => n.startsWith("bots-ws-"));
};
const volumes = (): string[] => (JSON.parse(execFileSync(cli(), ["volume", "ls", "--format", "json"], { encoding: "utf8", timeout: 20_000 })) as { configuration?: { name?: string }; name?: string }[]).map((v) => v.configuration?.name ?? v.name ?? "");

test("real workspace: /ws keeps files across commands and across a stop, commands run as the owner, the root is read-only, two run at once", { skip, timeout: 300_000 }, async (t) => {
	const house = makeHouse({ kb: persona("K.", "  tools: [shell]\n  runs_on: workspace\n") });
	const boxes = new ShellBoxes({ root: house.root, log: (l) => process.env.BOTS_TEST_VERBOSE && console.log(l) });
	const ws = new Workspaces(boxes, { diskGb: 1, memoryMb: 1024, cpus: 2 });
	t.after(async () => {
		await ws.removeVolume("kb");
		await boxes.closeAll();
	});
	const before = ours();
	let t0 = Date.now();
	const a = await ws.run(house, "kb", spec(), "pwd; id -u; echo kept > /ws/f; mkdir -p ~/.local/bin; touch /usr/x 2>&1 || true; df -k /ws | tail -1", 120_000);
	console.log(`first command (volume, chown, start) took ${Date.now() - t0} ms`);
	assert.equal(a.exit_code, 0, JSON.stringify(a));
	const [cwd, uid, ro, df] = a.stdout.split("\n");
	assert.equal(cwd, "/ws");
	assert.equal(uid, String(process.getuid!()));
	assert.match(ro, /Read-only file system/);
	assert.ok(Number(df.trim().split(/\s+/)[1]) < 1.1 * 1024 * 1024, `the volume is capped: ${df}`);
	t0 = Date.now();
	const b = await ws.run(house, "kb", spec(), "cat /ws/f; echo $HOME; ls -d ~/.local/bin", 60_000);
	console.log(`second command took ${Date.now() - t0} ms`);
	assert.deepEqual(b.stdout.split("\n"), ["kept", "/ws/home", "/ws/home/.local/bin"]);
	// Two at once: each gets its own output, and they overlap.
	const [x, y] = await Promise.all([ws.run(house, "kb", spec(), "sleep 1; echo x", 60_000), ws.run(house, "kb", spec(), "sleep 1; echo y >&2; exit 4", 60_000)]);
	assert.deepEqual([x.stdout, x.exit_code, y.stderr, y.exit_code], ["x", 0, "y", 4]);
	// A timeout kills the command and the workspace goes on.
	const slow = await ws.run(house, "kb", spec(), "echo started; sleep 30", 2000);
	assert.equal(slow.timed_out, true);
	assert.equal(slow.stdout, "started");
	await new Promise((r) => setTimeout(r, 500));
	assert.equal((await ws.run(house, "kb", spec(), "ps -eo args | grep -c '^sleep 30$' || true", 60_000)).stdout, "0", "the timed-out command is gone from the VM");
	assert.equal((await ws.run(house, "kb", spec(), "echo still", 60_000)).stdout, "still");
	assert.equal(ours().length, before.length + 1, "one VM for the persona");
	await ws.stop("kb");
	assert.deepEqual(ours(), before, "the VM is gone after a stop");
	const c = await ws.run(house, "kb", spec(), "cat /ws/f", 120_000);
	assert.equal(c.stdout, "kept", "a new VM sees the same volume");
	assert.ok(volumes().includes(ws.volumeName("kb")));
	assert.equal(await ws.removeVolume("kb"), true);
	assert.ok(!volumes().includes(ws.volumeName("kb")));
	assert.deepEqual(ours(), before);
});

test("real workspace: a background dev server keeps running, is reached from this Mac through a shared port, and its end is a message", { skip, timeout: 300_000 }, async (t) => {
	const house = makeHouse({ kb: persona("K.", "  tools: [shell]\n  runs_on: workspace\n") });
	const boxes = new ShellBoxes({ root: house.root, log: (l) => process.env.BOTS_TEST_VERBOSE && console.log(l) });
	const ws = new Workspaces(boxes, { diskGb: 1, memoryMb: 1024, cpus: 2 });
	const told: string[] = [];
	const jobs = new BackgroundJobs({ house, workspaces: ws, tell: (_p, text) => told.push(text), log: () => {}, now: Date.now });
	t.after(async () => {
		await jobs.close();
		await ws.removeVolume("kb");
		await boxes.closeAll();
	});
	const server = `node -e 'require("http").createServer((q, r) => r.end("served from " + require("os").hostname())).listen(3000, "127.0.0.1", () => console.log("listening"))'`;
	const job = await jobs.start("kb", spec(), server, 120_000, undefined, {});
	assert.ok(job.ok, JSON.stringify(job));
	assert.equal((await ws.run(house, "kb", spec(), "sleep 1; curl -s http://127.0.0.1:3000/ | head -c 11", 60_000)).stdout, "served from", "reached inside");
	const hostPort = await ws.share(house, "kb", 3000);
	const texts = await Promise.all(Array.from({ length: 8 }, () => fetch(`http://127.0.0.1:${hostPort}/`).then((r) => r.text())));
	assert.ok(texts.every((x) => x.startsWith("served from ")), texts.join("|"));
	assert.equal((await ws.run(house, "kb", spec(), "ls -d /ms-playwright/chromium-* | head -1", 60_000)).stdout.startsWith("/ms-playwright/chromium-"), true, "the image has Playwright's chromium");
	assert.ok(jobs.stop("kb", job.rec.id));
	const deadline = Date.now() + 20_000;
	while (!told.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
	assert.match(told[0] ?? "", /was stopped, as you asked[\s\S]*The end of it:\nlistening$/);
});
