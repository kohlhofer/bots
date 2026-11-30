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
import { REGISTRY_HOSTS } from "../src/workspace-settings.ts";
import { toolsFetcher } from "../src/ws-tools.ts";
import { boxedCommand } from "../src/jobs.ts";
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

// Uses the public internet (github.com once for the installers, PyPI and conda-forge), so it needs BOTS_TEST_NETWORK=1 as well.
const net = on && process.env.BOTS_TEST_NETWORK === "1";
test("real workspace: uv and pixi are on PATH, read-only; a venv with a PyPI package and a conda-forge tool install into /ws and stay; a narrowed command still reaches the registries", { skip: !net && "set BOTS_TEST_CONTAINER=1 BOTS_TEST_NETWORK=1 to install from the registries in a real workspace", timeout: 600_000 }, async (t) => {
	const house = makeHouse({ kb: persona("K.", "  tools: [shell]\n  runs_on: workspace\n") });
	const lines: string[] = [];
	const boxes = new ShellBoxes({ root: house.root, log: (l) => (lines.push(l), process.env.BOTS_TEST_VERBOSE && console.log(l)) });
	const ws = new Workspaces(boxes, { diskGb: 4, memoryMb: 2048, cpus: 2, tools: toolsFetcher(), registryHosts: REGISTRY_HOSTS });
	t.after(async () => {
		await ws.removeVolume("kb");
		await boxes.closeAll();
	});
	const a = await ws.run(house, "kb", spec(), "uv --version; pixi --version; touch /opt/bots/bin/x 2>&1 | grep -c 'Read-only'", 300_000);
	assert.equal(a.exit_code, 0, JSON.stringify(a));
	assert.match(a.stdout, /^uv 0\.13\.10 .*\npixi 0\.85\.0\n1$/);
	const b = await ws.run(house, "kb", spec(), "uv venv -q .venv && uv pip install -q --python .venv/bin/python requests && .venv/bin/python -c 'import requests; print(requests.__name__)'", 600_000);
	assert.equal(b.stdout.split("\n").at(-1), "requests", JSON.stringify(b));
	const c = await ws.run(house, "kb", spec(), "pixi global install jq >/dev/null 2>&1; jq --version", 600_000);
	assert.match(c.stdout, /^jq-1\./, JSON.stringify(c));
	await ws.stop("kb");
	// A tainted run's command: only its own hosts (none) and the registries.
	const d = await ws.run(house, "kb", spec(), "jq -n 1 && .venv/bin/python -c 'import requests' && rm -rf ~/.cache/uv && uv pip install -q --python .venv/bin/python idna --reinstall && pixi global install yq >/dev/null 2>&1; yq --version; curl -s -o /dev/null -w '%{http_code}' https://example.com || true", 600_000, undefined, undefined, { hosts: [] });
	assert.match(d.stdout, /^1\n[\s\S]*yq/, JSON.stringify(d));
	assert.match(d.stderr, /refused: example\.com:443/, "a site that is not a registry is refused");
});

test("real workspace: a secret is in the command's environment, not in a later command's, and masked in what comes back", { skip, timeout: 300_000 }, async (t) => {
	const house = makeHouse({ kb: persona("K.", "  tools: [shell]\n  runs_on: workspace\n") });
	const secrets = fs.mkdtempSync(`${house.root}-sec-`);
	fs.writeFileSync(`${secrets}/KB_TOKEN`, "tok-1234567890", { mode: 0o600 });
	process.env.BOTS_TEST_SECRETS_DIR = secrets;
	const boxes = new ShellBoxes({ root: house.root, log: (l) => process.env.BOTS_TEST_VERBOSE && console.log(l) });
	const ws = new Workspaces(boxes, { diskGb: 1, memoryMb: 1024, cpus: 2 });
	t.after(async () => {
		delete process.env.BOTS_TEST_SECRETS_DIR;
		fs.rmSync(secrets, { recursive: true, force: true });
		await ws.removeVolume("kb");
		await boxes.closeAll();
	});
	const a = await ws.run(house, "kb", spec({ secrets: ["KB_TOKEN"] }), 'echo "$KB_TOKEN"; printf %s "$KB_TOKEN" | sha256sum | cut -c1-12', 120_000);
	assert.equal(a.exit_code, 0, JSON.stringify(a));
	assert.deepEqual(a.stdout.split("\n"), ["[secret KB_TOKEN]", "832efed99d60"], "the value itself reached the command");
	const b = await ws.run(house, "kb", spec(), 'echo "${KB_TOKEN:-none}"', 60_000);
	assert.equal(b.stdout, "none");
});

test("real workspace: a job's script runs from its bytes with its shebang, in /ws, and leaves nothing in /tmp", { skip, timeout: 300_000 }, async (t) => {
	const house = makeHouse({ kb: persona("K.", "  tools: [shell]\n  runs_on: workspace\n") });
	const boxes = new ShellBoxes({ root: house.root, log: () => {} });
	const ws = new Workspaces(boxes, { diskGb: 1, memoryMb: 1024, cpus: 2 });
	t.after(async () => {
		await ws.removeVolume("kb");
		await boxes.closeAll();
	});
	const script = Buffer.from("#!/usr/bin/env python3\nimport os, sys\nprint(os.getcwd(), os.environ['HOME'])\nsys.exit(3)\n");
	const r = await ws.run(house, "kb", spec(), boxedCommand(script), 120_000);
	assert.deepEqual([r.stdout, r.exit_code], ["/ws /ws/home", 3], JSON.stringify(r));
	assert.equal((await ws.run(house, "kb", spec(), "ls /tmp | grep -c bots-job || true", 60_000)).stdout, "0");
});
