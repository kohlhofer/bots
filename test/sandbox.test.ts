// The build sandbox for real: srt (macOS Seatbelt) with the policy a build's phases get. Skipped where there is no
// sandbox-exec. No network is used: the only connection tried is one that must be refused.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { places, policy, type BuildDeps } from "../src/build.ts";
import { reapStale, realRunner, SANDBOX_NOT_HERE, type Cmd, type Policy } from "../src/sandbox.ts";
import { makeHouse, until } from "./helpers.ts";

// Inside a build's own sandbox (BOTS_BUILD is set there) a nested sandbox-exec is refused.
const can = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec") && !process.env.BOTS_BUILD;

test("the build sandbox: the worktree reads and writes, home, the house, the git config and the network do not", { skip: !can && "no sandbox-exec, or inside a build's sandbox" }, async () => {
	const house = makeHouse({ builder: "---\ndescription: b\n---\nx\n" });
	fs.writeFileSync(path.join(house.root, "personas", "builder", "memory.md"), "secret\n");
	const id = "01KSANDBOX00000000000000AA";
	const at = places(house, id);
	fs.mkdirSync(at.wt, { recursive: true });
	fs.mkdirSync(path.join(at.gitDir, "hooks"), { recursive: true });
	fs.writeFileSync(path.join(at.gitDir, "config"), "[core]\n");
	fs.mkdirSync(path.join(at.scratch, "tmp"), { recursive: true });
	fs.writeFileSync(path.join(at.wt, "a.txt"), "worktree\n");
	const home = os.homedir();
	const deps = { home, nodePrefix: path.dirname(path.dirname(process.execPath)) } as BuildDeps;
	const run = realRunner(at.settings);
	const sh = async (script: string) => {
		const cmd: Cmd = { file: "/bin/bash", args: ["-c", script], cwd: at.wt, env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: path.join(at.scratch, "home"), TMPDIR: path.join(at.scratch, "tmp") }, timeoutMs: 30_000, sandbox: policy(house, id, deps, []) };
		return run(cmd, new AbortController().signal);
	};

	const r = await sh("cat a.txt && echo new > b.txt && cat b.txt && node -e 'console.log(process.version)'");
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /worktree\nnew\nv\d+/);

	for (const [what, script] of [
		["home", `ls ${JSON.stringify(home)}`],
		["~/.ssh", `cat ${JSON.stringify(path.join(home, ".ssh", "known_hosts"))} || ls ${JSON.stringify(path.join(home, ".ssh"))}`],
		["the house", `cat ${JSON.stringify(path.join(house.root, "personas", "builder", "memory.md"))}`],
		["outside the worktree", `echo x > ${JSON.stringify(path.join(at.root, "escaped.txt"))}`],
		["the git config", `echo x >> ${JSON.stringify(path.join(at.gitDir, "config"))}`],
		["a git hook", `echo x > ${JSON.stringify(path.join(at.gitDir, "hooks", "pre-push"))}`],
		["a commondir redirect", `echo /tmp > ${JSON.stringify(path.join(at.gitDir, "commondir"))}`],
		["the network", "curl -sS -m 5 -o /dev/null https://example.com"],
	]) {
		const x = await sh(script);
		assert.notEqual(x.code, 0, `${what} should be refused: ${x.out}`);
	}
	assert.ok(!fs.existsSync(path.join(at.root, "escaped.txt")));
	assert.equal(fs.readFileSync(path.join(at.gitDir, "config"), "utf8"), "[core]\n");
	assert.ok(!fs.existsSync(path.join(at.gitDir, "commondir")));
	// The settings files never stay behind, and never sat where the sandbox could write.
	assert.deepEqual(fs.readdirSync(at.settings), []);
	assert.ok(execFileSync("/bin/ls", [at.wt], { encoding: "utf8" }).includes("b.txt"));
});

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("a background child left in the group dies when the phase's command ends, and does not hold the phase open", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-reap-"));
	const pidFile = path.join(dir, "pid");
	const started = Date.now();
	const r = await realRunner(path.join(dir, "srt"))({ file: "/bin/bash", args: ["-c", `sleep 30 & echo $! > ${pidFile}`], cwd: dir, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 20_000 }, new AbortController().signal);
	assert.equal(r.code, 0);
	assert.equal(r.timedOut, false);
	assert.ok(Date.now() - started < 10_000, "the child's hold on stdout does not keep the command open");
	const pid = Number(fs.readFileSync(pidFile, "utf8"));
	await until(() => !alive(pid), 8000, "the background child to die");
});

test("reapStale: a marker whose group is still the command's is killed; one whose pid is unrelated is left alone", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-reap-"));
	const start = (script: string) => {
		const c = spawn("/bin/sh", ["-c", script], { detached: true, stdio: "ignore" });
		c.unref();
		return c.pid!;
	};
	const ours = start("sleep 30; echo srt-aaaabbbbccccdddd");
	const stranger = start("sleep 30; echo someone-else");
	try {
		fs.writeFileSync(path.join(dir, "srt-aaaabbbbccccdddd.pgid"), String(ours));
		fs.writeFileSync(path.join(dir, "srt-aaaabbbbccccdddd.json"), "{}");
		fs.writeFileSync(path.join(dir, "srt-1111222233334444.pgid"), String(stranger));
		const reaped = reapStale(dir);
		assert.deepEqual(reaped, [ours]);
		await until(() => !alive(ours), 8000, "the stale command to die");
		assert.ok(alive(stranger), "a reused pid is not touched");
		assert.deepEqual(fs.readdirSync(dir), [], "the markers and the settings file are gone");
	} finally {
		try {
			process.kill(-stranger, "SIGKILL");
		} catch {}
	}
	assert.deepEqual(reapStale(path.join(dir, "missing")), []);
});

const POLICY: Policy = { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [], allowedDomains: [], allowLocalBinding: false, allowMachLookup: [] };

test("a sandboxed command is refused off macOS before anything starts, whatever optional value its policy leaves out; an unsandboxed one still runs", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-norun-"));
	const marker = path.join(dir, "ran");
	const settings = path.join(dir, "srt");
	const cmd = (sandbox: Policy | undefined): Cmd => ({ file: "/bin/sh", args: ["-c", `echo x > ${marker}`], cwd: dir, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000, ...(sandbox ? { sandbox } : {}) });
	const seen: string[] = [];
	for (const platform of ["linux", "win32", "freebsd"]) {
		for (const policy of [POLICY, { ...POLICY, denyExec: [], denyMach: [] }, { ...POLICY, denyExec: ["open"] }]) {
			const r = await realRunner(settings, undefined, platform)({ ...cmd(policy), onStderr: (c) => seen.push(c) }, new AbortController().signal);
			assert.equal(r.code, 126, platform);
			assert.ok(r.out.includes(SANDBOX_NOT_HERE));
			assert.equal(r.timedOut || r.aborted, false);
			assert.ok(!fs.existsSync(marker), "no child was started");
			assert.ok(!fs.existsSync(settings), "no settings file was written");
		}
	}
	assert.ok(seen.every((c) => c.includes("needs macOS")));
	const plain = await realRunner(settings, undefined, "linux")(cmd(undefined), new AbortController().signal);
	assert.equal(plain.code, 0);
	assert.ok(fs.existsSync(marker), "a command with no policy runs where it always did");
});
