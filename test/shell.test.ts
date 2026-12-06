// shell in its sandbox for real: srt (macOS Seatbelt) with the policy each command gets from bots.shell. Skipped where
// there is no sandbox-exec. No network is used: the only connections tried are ones the proxy must refuse, and one to
// a git server the test runs on this machine.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Broker } from "../src/broker.ts";
import { ConnectionProxy } from "../src/connection-proxy.ts";
import { connectionsOf } from "../src/connections.ts";
import { memoryStore } from "../src/keychain.ts";
import { loadAll, parsePersona, type McpCheck } from "../src/persona.ts";
import { CHECKOUT, parseShell, shellBox, shellPathProblem, type ShellSpec } from "../src/shell-box.ts";
import { runShell, timeoutMs } from "../src/tools/shell.ts";
import { check } from "../src/proposal.ts";
import { callTools, makeHouse, openRuntime, persona, scanForSecrets, shellScratches, until } from "./helpers.ts";

// Inside a build's own sandbox (BOTS_BUILD is set there) a nested sandbox-exec is refused.
const can = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec") && !process.env.BOTS_BUILD;
const skip = !can && "no sandbox-exec, or inside a build's sandbox";
const home = os.homedir();
const real = (p: string) => fs.realpathSync.native(p);
/** A folder outside the house a persona may be given. */
const outside = () => real(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-shell-out-")));

test("bots.shell: its shape is checked when persona.md loads", () => {
	const doc = (shell: string, tools = "[shell]") => `---\ndescription: K\nbots:\n  tools: ${tools}\n  shell: ${shell}\n---\nx\n`;
	const ok = parsePersona("kb", doc('{write: ["~/knowledge/a_kb", /opt/x], hosts: [GitHub.com, "127.0.0.1:8199", "*.example.com"], env: [KB_TOKEN]}'));
	assert.deepEqual(ok.shell, { write: ["~/knowledge/a_kb", "/opt/x"], read: [], hosts: ["github.com", "127.0.0.1:8199", "*.example.com"], env: ["KB_TOKEN"], secrets: [], connections: [] });
	assert.equal(parsePersona("kb", "---\nbots:\n  tools: [shell]\n---\nx\n").shell, undefined, "no key: the default box");
	for (const [shell, re, tools] of [
		['{write: ["/tmp/a\\nb"]}', /control, bidi or zero-width/, "[oc]"],
		["[/tmp]", /must be a mapping/, "[oc]"],
		["[/tmp]", /must be a mapping/],
		["{reads: [/tmp]}", /unknown field `reads`/],
		["{write: /tmp}", /must be a list/],
		["{write: [work/x]}", /must be absolute or start with ~\//],
		['{write: ["/tmp/a\\nb"]}', /control, bidi or zero-width/],
		["{read: [work/x]}", /bots.shell.read: .* must be absolute/],
		["{write: [~bob/x]}", /must be absolute or start with ~\//],
		['{write: ["/tmp/*"]}', /glob character/],
		["{hosts: [https://github.com]}", /bad host/],
		['{hosts: ["*"]}', /bad host/],
		["{hosts: [github.com:99999]}", /bad host/],
		["{hosts: [127.0.0.1]}", /needs a port/],
		["{hosts: [localhost]}", /needs a port/],
		["{env: [OMLX_API_KEY]}", /never passed/],
		["{env: [BOTS_HOUSE]}", /never passed/],
		["{env: [HOME]}", /never passed/],
		["{env: [lower]}", /bad name/],
		["{secrets: [OMLX_API_KEY]}", /never passed/],
		["{secrets: [BOTS_X]}", /never passed/],
		["{secrets: [lower]}", /bots.shell.secrets: bad name/],
		["{env: [KB_TOKEN], secrets: [KB_TOKEN]}", /in both env and secrets/],
		["{connections: [Bad Name]}", /bad connection name/],
		["{connections: knowledge-git}", /must be a list/],
	] as const)
		assert.throws(() => parsePersona("kb", doc(shell, tools ?? "[shell]")), re, shell);
});

test("bots.shell.write: every refused place, as written, through .. and through a symlink", () => {
	const house = makeHouse({ kb: persona("K.", "  tools: [shell]\n") });
	for (const d of ["scripts", "personas/kb"]) fs.mkdirSync(path.join(house.root, d), { recursive: true });
	const out = outside();
	fs.symlinkSync(path.join(house.root, "scripts"), path.join(out, "to-scripts"));
	fs.symlinkSync(house.root, path.join(out, "to-house"));
	const refused: [string, RegExp][] = [
		[house.root, /is in the house/],
		[path.join(house.root, "personas"), /is in the house/],
		[path.join(house.root, "personas", "kb"), /is in the house/],
		[path.join(house.root, "runs"), /is in the house/],
		[path.join(house.root, "scripts"), /is in the house/],
		[path.join(house.root, "work"), /is in the house/],
		[path.dirname(house.root), /holds the house/],
		[`${out}/../${path.basename(house.root)}/scripts`, /is in the house/],
		[path.join(out, "to-scripts"), /is in the house/],
		[path.join(out, "to-house", "work"), /is in the house/],
		[CHECKOUT, /is in the bots code/],
		[path.join(CHECKOUT, "src"), /is in the bots code/],
		[path.dirname(CHECKOUT), /holds the bots code|whole home folder/], // A build's scratch home sits under the build folder, so the home refusal comes first there.
		[path.join(home, ".config", "bots"), /is in ~\/.config\/bots/],
		["~/.config", /holds ~\/.config\/bots/],
		["~/.ssh", /is in ~\/.ssh/],
		["~/Library/Keychains", /is in ~\/Library\/Keychains/],
		["~/Library/LaunchAgents", /is in ~\/Library\/LaunchAgents/],
		// Where the code runs from ~/Library (bots-deploy stages it under Application Support), that refusal comes first.
		["~/Library", /holds ~\/Library\/Keychains|holds the bots code/],
		["~/.cache/uv", /hidden folder of the home folder/],
		["~/.claude", /hidden folder of the home folder/],
		[home, /whole home folder/],
		["/", /whole home folder/],
		[path.join(out, "missing"), /does not exist/],
	];
	for (const [p, re] of refused) assert.match(shellPathProblem(house.root, p) ?? "allowed", re, p);
	assert.equal(shellPathProblem(house.root, out), undefined);
	// At load: a refused path fails the persona, a missing one is a warning.
	const kb = (w: string) => fs.writeFileSync(path.join(house.root, "personas", "kb", "persona.md"), `---\ndescription: K\nbots:\n  tools: [shell]\n  shell: {write: ["${w}"]}\n---\nx\n`);
	kb(path.join(out, "to-scripts"));
	assert.match(loadAll(house.root).errors.get("kb") ?? "", /bots.shell.write: .*to-scripts is in the house/);
	kb(path.join(out, "gone"));
	const loaded = loadAll(house.root).personas.get("kb");
	assert.ok(loaded?.warnings.some((w) => /gone does not exist; shell leaves it out/.test(w)), String(loaded?.warnings));
});

/** The kb persona's sandbox: one listed folder and one listed env name. */
function kbHouse() {
	const out = outside();
	const spec: ShellSpec = { write: [out], read: [], hosts: [], env: ["PIBOTS_SHELL_TEST"], secrets: [], connections: [] };
	const house = makeHouse({ kb: persona("K.", `  tools: [shell]\n  shell: {write: ["${out}"], env: [PIBOTS_SHELL_TEST]}\n`), other: persona("O.") });
	fs.writeFileSync(path.join(house.root, "personas", "other", "memory.md"), "other's secret\n");
	fs.writeFileSync(path.join(house.root, "personas", "kb", "memory.md"), "kb's own\n");
	fs.mkdirSync(path.join(house.root, "scripts"));
	fs.writeFileSync(path.join(house.root, "runs", "secret.json"), "{}\n");
	return { house, out, spec };
}

test("the shell sandbox: cwd is work/, writes go to work/ and the listed folder only, with a clear denial elsewhere", { skip }, async () => {
	const { house, out } = kbHouse();
	const other = outside();
	const r = await callTools(house, "kb", [
		["shell", { command: "pwd && echo a > a.txt && echo b > " + JSON.stringify(path.join(out, "b.txt")) + " && cat a.txt " + JSON.stringify(path.join(out, "b.txt")) }],
		["shell", { command: `echo x > ${JSON.stringify(path.join(other, "x"))}` }],
		["shell", { command: `echo x > ${JSON.stringify(path.join(house.root, "scripts", "x"))}` }],
		["shell", { command: `echo x > ${JSON.stringify(path.join(house.root, "personas", "kb", "persona.md"))}` }],
		["shell", { command: `echo x > ${JSON.stringify(`${out}/../${path.basename(other)}/y`)}` }],
	]);
	const ok = JSON.parse(r[0].text);
	assert.equal(ok.exit_code, 0, ok.stderr);
	assert.equal(ok.stdout, `${real(path.join(house.root, "work"))}\na\nb`);
	assert.equal(fs.readFileSync(path.join(house.root, "work", "a.txt"), "utf8"), "a\n");
	for (const x of r.slice(1)) {
		const j = JSON.parse(x.text);
		assert.notEqual(j.exit_code, 0, x.text);
		assert.match(j.stderr, /Operation not permitted/);
		assert.match(j.stderr, /\[sandbox\] This shell writes only work\/, .*pibots-shell-out-[^;]*; it reads those, git's config and everything outside \/Users and the temp folders; it reaches no network\./);
		assert.match(j.stderr, /ask alex \(bots_ask\) to add it to bots.shell/);
	}
	assert.deepEqual(fs.readdirSync(other), []);
	assert.ok(!fs.existsSync(path.join(house.root, "scripts", "x")));
	const e = await callTools(house, "other", [["shell", { command: "echo no" }]]);
	assert.ok(e[0].isError, e[0].text);
	assert.match(e[0].text, /not (available|one of your tools)/);
	assert.doesNotMatch(e[0].text, /exit_code/, "the command was not run");
});

test("the shell sandbox: the environment is HOME, PATH, TMPDIR and the listed names; secrets and the rest of the house are unreadable", { skip }, async () => {
	const { house, spec } = kbHouse();
	process.env.OMLX_API_KEY = "omlx-test-key";
	process.env.BOTS_TEST_SECRET = "bots-secret";
	process.env.PIBOTS_SHELL_TEST = "listed";
	process.env.PIBOTS_UNLISTED = "unlisted";
	try {
		const env = await runShell(house, "kb", spec, "env", 30_000);
		const names = env.stdout.split("\n").map((l) => l.split("=")[0]);
		assert.ok(!env.stdout.includes("omlx-test-key") && !names.includes("OMLX_API_KEY"), "the shell sees the model key");
		assert.ok(!names.some((n) => n.startsWith("BOTS_")), `BOTS_ variables in the shell: ${names.filter((n) => n.startsWith("BOTS_")).join(", ")}`);
		assert.ok(!names.includes("PIBOTS_UNLISTED"));
		assert.ok(/^PIBOTS_SHELL_TEST=listed$/m.test(env.stdout), "the listed variable is passed on");
		assert.ok(new RegExp(`^HOME=${home}$`, "m").test(env.stdout), "HOME is the shell's own");
		const tmp = /^TMPDIR=(.*)$/m.exec(env.stdout)?.[1] ?? "";
		assert.ok(tmp && !tmp.startsWith(house.root) && !fs.existsSync(tmp), `a scratch of its own, removed after: ${tmp}`);
		const tmpWrite = await runShell(house, "kb", spec, 'echo t > "$TMPDIR/t" && cat "$TMPDIR/t"', 30_000);
		assert.equal(tmpWrite.stdout, "t", tmpWrite.stderr);
		const own = await runShell(house, "kb", spec, `cat ${JSON.stringify(path.join(house.root, "personas", "kb", "memory.md"))}`, 30_000);
		assert.equal(own.stdout, "kb's own");
		for (const p of [path.join(house.root, "personas", "other", "memory.md"), path.join(house.root, "runs", "secret.json"), path.join(home, ".config", "bots", "omlx_key"), path.join(home, ".ssh", "known_hosts")]) {
			const x = await runShell(house, "kb", spec, `cat ${JSON.stringify(p)} || ls ${JSON.stringify(path.dirname(p))}`, 30_000);
			assert.notEqual(x.exit_code, 0, `${p}: ${x.stdout}`);
			assert.equal(x.stdout, "");
		}
		for (const dir of ["/private/tmp", path.dirname(real(process.env.BOTS_TEST_SYSTEM_TMP ?? os.tmpdir()))]) {
			const x = await runShell(house, "kb", spec, `ls ${JSON.stringify(dir)}`, 30_000);
			assert.notEqual(x.exit_code, 0, `${dir} holds other programs' scratch: ${x.stdout.slice(0, 200)}`);
		}
		const git = await runShell(house, "kb", spec, "git --version", 30_000);
		assert.match(git.stdout, /^git version /, git.stderr);
	} finally {
		delete process.env.OMLX_API_KEY;
		delete process.env.BOTS_TEST_SECRET;
		delete process.env.PIBOTS_SHELL_TEST;
		delete process.env.PIBOTS_UNLISTED;
	}
});

test("the shell sandbox: an unlisted host is refused by the proxy, and the denial says what is reachable", { skip }, async () => {
	const { house, out } = kbHouse();
	const spec: ShellSpec = { write: [out], read: [], hosts: ["example.invalid"], env: [], secrets: [], connections: [] };
	const r = await runShell(house, "kb", spec, "curl -sS -m 10 -o /dev/null https://example.com/", 30_000);
	assert.notEqual(r.exit_code, 0);
	assert.match(r.stderr, /403/);
	assert.match(r.stderr, /\[sandbox\] .* it reaches example.invalid\./);
	const none = await runShell(house, "kb", undefined, "curl -sS -m 10 -o /dev/null https://example.com/", 30_000);
	assert.notEqual(none.exit_code, 0);
	assert.match(none.stderr, /reaches no network/);
});

test("the shell sandbox: no escape through a symlink, a swapped listed folder, or what git and other tools obey later", { skip }, async () => {
	const { house, out, spec } = kbHouse();
	fs.symlinkSync(path.join(house.root, "personas", "other"), path.join(out, "link"));
	fs.mkdirSync(path.join(out, "repo", ".git", "hooks"), { recursive: true });
	fs.writeFileSync(path.join(out, "repo", ".git", "config"), "[core]\n");
	const tries = [
		`echo x > ${JSON.stringify(path.join(out, "link", "memory.md"))}`,
		`ln ${JSON.stringify(path.join(house.root, "personas", "other", "memory.md"))} ${JSON.stringify(path.join(out, "hard"))}`,
		`mkdir -p ${JSON.stringify(path.join(out, "repo", "deep"))} && echo 'gitdir: /tmp/x' > ${JSON.stringify(path.join(out, "repo", "deep", ".git"))}`,
		`echo /tmp > ${JSON.stringify(path.join(out, "repo", ".git", "commondir"))}`,
		`mkdir -p ${JSON.stringify(path.join(out, "sub"))} && echo 'gitdir: /tmp/x' > ${JSON.stringify(path.join(out, "sub", ".git"))}`,
		`echo x >> ${JSON.stringify(path.join(out, "repo", ".git", "config"))}`,
		`echo x > ${JSON.stringify(path.join(out, "repo", ".git", "hooks", "post-checkout"))}`,
		`mkdir -p ${JSON.stringify(path.join(out, ".claude"))} && echo '{}' > ${JSON.stringify(path.join(out, ".claude", "settings.json"))}`,
		`echo x > ${JSON.stringify(path.join(out, ".zshrc"))}`,
		`mkdir -p .git && echo x > .git/config`,
	];
	for (const t of tries) {
		const r = await runShell(house, "kb", spec, t, 30_000);
		assert.notEqual(r.exit_code, 0, `${t}: ${r.stderr}`);
		assert.match(r.stderr, /Operation not permitted/, t);
	}
	assert.equal(fs.readFileSync(path.join(house.root, "personas", "other", "memory.md"), "utf8"), "other's secret\n");
	assert.equal(fs.readFileSync(path.join(out, "repo", ".git", "config"), "utf8"), "[core]\n");
	assert.ok(!fs.existsSync(path.join(out, "sub", ".git")));
	// A listed folder replaced by a symlink into the house since the load: left out of the next command, and said so.
	const swapped = outside();
	const sw: ShellSpec = { write: [swapped], read: [], hosts: [], env: [], secrets: [], connections: [] };
	fs.rmSync(swapped, { recursive: true });
	fs.symlinkSync(path.join(house.root, "scripts"), swapped);
	const r = await runShell(house, "kb", sw, `echo x > ${JSON.stringify(path.join(swapped, "evil"))}`, 30_000);
	assert.notEqual(r.exit_code, 0);
	assert.match(r.stderr, /\[sandbox\] Left out of this command: write .* \(is in the house/);
	assert.ok(!fs.existsSync(path.join(house.root, "scripts", "evil")));
});

test("the shell sandbox: a listed clone pulls from a local origin and commits, but its .git's config, hooks and redirects stay closed", { skip }, async () => {
	const { house } = kbHouse();
	const root = outside();
	const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
	const origin = path.join(root, "origin.git");
	git(root, "init", "-q", "--bare", "-b", "main", origin);
	const seed = path.join(root, "seed");
	git(root, "clone", "-q", origin, seed);
	fs.writeFileSync(path.join(seed, "a.md"), "one\n");
	git(seed, "add", "a.md");
	git(seed, "commit", "-qm", "one");
	git(seed, "push", "-q", "origin", "HEAD:main");
	const clone = path.join(root, "clone");
	git(root, "clone", "-q", origin, clone);
	fs.writeFileSync(path.join(seed, "b.md"), "two\n");
	git(seed, "add", "b.md");
	git(seed, "commit", "-qm", "two");
	git(seed, "push", "-q", "origin", "HEAD:main");
	const spec: ShellSpec = { write: [clone], read: [origin], hosts: [], env: [], secrets: [], connections: [] };
	const r = await runShell(house, "kb", spec, `git -C ${JSON.stringify(clone)} pull -q --ff-only && cat ${JSON.stringify(path.join(clone, "b.md"))} && echo three > ${JSON.stringify(path.join(clone, "c.md"))} && git -C ${JSON.stringify(clone)} add c.md && git -C ${JSON.stringify(clone)} -c user.name=k -c user.email=k@k commit -qm three && git -C ${JSON.stringify(clone)} log --format=%s -1`, 60_000);
	assert.equal(r.exit_code, 0, r.stderr);
	assert.equal(r.stdout, "two\nthree");
	assert.doesNotMatch(r.stderr, /xcrun_db|cache file/, "the real git, not xcrun's shim, which writes to the closed temp folder");
	for (const t of [
		`echo x >> ${JSON.stringify(path.join(clone, ".git", "config"))}`,
		`echo x > ${JSON.stringify(path.join(clone, ".git", "hooks", "pre-commit"))}`,
		`echo ../elsewhere > ${JSON.stringify(path.join(clone, ".git", "commondir"))}`,
		`mkdir -p ${JSON.stringify(path.join(clone, "sub"))} && echo 'gitdir: /tmp/x' > ${JSON.stringify(path.join(clone, "sub", ".git"))}`,
		`echo x > ${JSON.stringify(path.join(origin, "HEAD"))}`,
	]) {
		const x = await runShell(house, "kb", spec, t, 30_000);
		assert.notEqual(x.exit_code, 0, `${t}: ${x.stderr}`);
		assert.match(x.stderr, /Operation not permitted/, t);
	}
	assert.ok(!fs.existsSync(path.join(clone, ".git", "commondir")));
	assert.ok(!fs.existsSync(path.join(clone, "sub", ".git")));
});

test("the shell sandbox: the home folder is closed to reads but for what bots.shell lists; a read path is not written", { skip }, async () => {
	const { house } = kbHouse();
	const ref = outside();
	fs.writeFileSync(path.join(ref, "notes.md"), "reference\n");
	const closed = await runShell(house, "kb", undefined, `cat ${JSON.stringify(path.join(ref, "notes.md"))}`, 30_000);
	assert.notEqual(closed.exit_code, 0, "an unlisted folder outside work/ is not read");
	assert.match(closed.stderr, /\[sandbox\] This shell writes only work\/; it reads those, git's config/);
	assert.match((await runShell(house, "kb", { write: [], read: [ref], hosts: [], env: [], secrets: [], connections: [] }, "cat /nope/x || ls ~/.ssh", 30_000)).stderr, new RegExp(`it reads those, ${ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, git's config`), "the note names the read paths");
	const spec: ShellSpec = { write: [], read: [ref], hosts: [], env: [], secrets: [], connections: [] };
	const open = await runShell(house, "kb", spec, `cat ${JSON.stringify(path.join(ref, "notes.md"))}`, 30_000);
	assert.equal(open.stdout, "reference", open.stderr);
	const write = await runShell(house, "kb", spec, `echo x > ${JSON.stringify(path.join(ref, "notes.md"))}`, 30_000);
	assert.notEqual(write.exit_code, 0);
	assert.equal(fs.readFileSync(path.join(ref, "notes.md"), "utf8"), "reference\n");
	const listing = await runShell(house, "kb", undefined, `ls ${JSON.stringify(home)}`, 30_000);
	assert.notEqual(listing.exit_code, 0, "the home folder itself is closed");
});

test("shell: exit codes are the command's own, a signal included; a missing work/ is made; a git without a credential says so", { skip }, async () => {
	const { house } = kbHouse();
	const run = (c: string, spec?: ShellSpec) => runShell(house, "kb", spec, c, 30_000);
	assert.equal((await run("exit 7")).exit_code, 7);
	assert.equal((await run("kill -TERM $$")).exit_code, 143, "srt reports a SIGTERM death as 0");
	assert.equal((await run("kill -KILL $$")).exit_code, 137);
	assert.equal((await run("true")).exit_code, 0);
	// The command can leave anything at the status file; a FIFO there must not block the runtime.
	const t0 = Date.now();
	const fifo = await run('S="$TMPDIR/../status"; rm -f "$S"; mkfifo "$S"; (cat "$S" >/dev/null &); exit 3');
	assert.ok(Date.now() - t0 < 15_000, "came back");
	assert.equal(fifo.timed_out, false);
	const zero = await run('S="$TMPDIR/../status"; rm -f "$S"; ln -s /dev/zero "$S"; exit 4');
	assert.equal(zero.timed_out, false, "a link at the status file is not followed");
	fs.rmSync(path.join(house.root, "work"), { recursive: true });
	const made = await run("pwd");
	assert.equal(made.exit_code, 0, made.stderr);
	assert.ok(fs.existsSync(path.join(house.root, "work")));
	const git = await run("GIT_TERMINAL_PROMPT=0 git ls-remote https://example.invalid/x 2>&1; echo 'fatal: could not read Username for 'https://github.com': terminal prompts disabled' >&2; exit 128");
	assert.match(git.stderr, /\[sandbox\] git over https has no credential in this shell/);
	// A listed path whose real path has a glob character is refused: the deny patterns are built from it.
	const odd = path.join(outside(), "notes[1]");
	fs.mkdirSync(odd);
	const link = path.join(outside(), "link");
	fs.symlinkSync(odd, link);
	assert.equal(shellPathProblem(house.root, link), "leads to a path with a glob character");
});

test("shell: the per-command timeout is capped at 30 minutes and killed with the whole process group", { skip }, async () => {
	assert.equal(timeoutMs(undefined), 600_000);
	assert.equal(timeoutMs(1), 60_000);
	assert.equal(timeoutMs(30), 1_800_000);
	assert.equal(timeoutMs(45), 1_800_000, "above the cap is clamped");
	assert.equal(timeoutMs(0), 600_000);
	assert.equal(timeoutMs(Number.NaN), 600_000);
	const { house } = kbHouse();
	// A backgrounded sleep is in the command's process group too: the timeout kills it, and nothing leaks.
	const t0 = Date.now();
	const r = await runShell(house, "kb", undefined, "sleep 401 & wait; sleep 402", 1500);
	assert.ok(Date.now() - t0 < 10_000, "the timeout, not the command, ended it");
	assert.equal(r.timed_out, true);
	assert.equal(r.exit_code, null);
	await new Promise((x) => setTimeout(x, 500));
	const alive = await runShell(house, "kb", undefined, "pgrep -f 'sleep 40[12]' || true", 10_000);
	assert.equal(alive.stdout, "", "the killed group left no sleep behind");
	assert.deepEqual(fs.readdirSync(path.join(house.root, "runs", ".srt-shell")), [], "no settings file stays behind");
	assert.ok(parseShell(undefined) === undefined);
});

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("the shell sandbox: no way out to launchd or apps: launchctl kickstart, bootstrap, load and submit, open, osascript", { skip }, async () => {
	const { house } = kbHouse();
	for (const c of [
		"/bin/launchctl kickstart gui/$(id -u)/com.pibots.no-such-agent",
		"/bin/launchctl bootstrap gui/$(id -u) /dev/null",
		"/bin/launchctl load /dev/null",
		"/bin/launchctl submit -l com.pibots.x -- /usr/bin/true",
		"launchctl list",
		"/usr/bin/open -a Finder",
		"/usr/bin/osascript -e 'return 1'",
		'cat /bin/launchctl > "$TMPDIR/lc"',
		'ln -s /bin/launchctl "$TMPDIR/lc" && "$TMPDIR/lc" list',
	]) {
		const r = await runShell(house, "kb", undefined, c, 30_000);
		assert.notEqual(r.exit_code, 0, `${c}: ${r.stdout}`);
		assert.match(r.stderr, /Operation not permitted|not found/, c);
	}
	assert.equal((await runShell(house, "kb", undefined, "git --version >/dev/null && python3 -c 'print(1)'", 30_000)).stdout, "1", "other programs still run");
});

test("the shell sandbox: a process that forks, calls setsid and forks again dies with its command, and at a timeout", { skip }, async () => {
	const { house } = kbHouse();
	const daemon = (file: string) =>
		`python3 -c 'import os,time\nif os.fork()==0:\n    os.setsid()\n    if os.fork()==0:\n        open("${file}","w").write(str(os.getpid())); time.sleep(60)\n    os._exit(0)\nos.wait()' && sleep 0.5`;
	const work = path.join(house.root, "work");
	const r = await runShell(house, "kb", undefined, `${daemon(path.join(work, "pid1"))}; exit 3`, 30_000);
	assert.equal(r.exit_code, 3, r.stderr);
	assert.doesNotMatch(r.stderr, /killed by signal/);
	const pid1 = Number(fs.readFileSync(path.join(work, "pid1"), "utf8"));
	await until(() => !alive(pid1), 5000, "the double-forked process to die with its command");
	const t = await runShell(house, "kb", undefined, `${daemon(path.join(work, "pid2"))}; sleep 30`, 3000);
	assert.equal(t.timed_out, true);
	const pid2 = Number(fs.readFileSync(path.join(work, "pid2"), "utf8"));
	await until(() => !alive(pid2), 8000, "the double-forked process to die at the timeout");
	// One that kills the outer shell first escapes the reap (docs/shell.md); it must not hold the result open.
	const t0 = Date.now();
	const esc = await runShell(house, "kb", undefined, `python3 -c 'import os,time\nif os.fork()==0:\n    os.setsid()\n    if os.fork()==0:\n        time.sleep(29.7)\n    os._exit(0)\nos.wait()'; kill -KILL $PPID`, 30_000);
	assert.ok(Date.now() - t0 < 10_000, `came back while the survivor holds stdout (${Date.now() - t0} ms)`);
	assert.equal(esc.timed_out, false);
	try {
		execFileSync("/usr/bin/pkill", ["-f", "time.sleep\\(29.7\\)"]);
	} catch {}
});

test("the shell sandbox: a secret from its own 0600 file reaches the command as its env name, masked in the output", { skip }, async () => {
	const { house } = kbHouse();
	const dir = outside();
	process.env.BOTS_TEST_SECRETS_DIR = dir;
	try {
		const spec: ShellSpec = { write: [], read: [], hosts: [], env: [], secrets: ["KB_TOKEN"], connections: [] };
		const missing = await runShell(house, "kb", spec, 'echo "${KB_TOKEN:-unset}"', 30_000);
		assert.equal(missing.stdout, "unset");
		assert.match(missing.stderr, new RegExp(`\\[sandbox\\] The secret KB_TOKEN is not set: .*${path.basename(dir)}/KB_TOKEN does not exist; Alex must create .*KB_TOKEN holding the value alone, mode 600`));
		fs.writeFileSync(path.join(dir, "KB_TOKEN"), "fake-token-0123456789\n", { mode: 0o644 });
		assert.match((await runShell(house, "kb", spec, "true", 30_000)).stderr, /readable by others \(chmod 600/);
		fs.chmodSync(path.join(dir, "KB_TOKEN"), 0o600);
		const ok = await runShell(house, "kb", spec, 'test "$KB_TOKEN" = fake-token-0123456789 && echo "got $KB_TOKEN" && echo "$KB_TOKEN" >&2', 30_000);
		assert.equal(ok.exit_code, 0, ok.stderr);
		assert.equal(ok.stdout, "got [secret KB_TOKEN]", "never the value in the result");
		assert.equal(ok.stderr, "[secret KB_TOKEN]");
		// Never in the environment of srt's own process, which runs outside the sandbox where others could read it.
		const running = runShell(house, "kb", spec, "sleep 3", 30_000);
		let srtPid = 0;
		await until(() => {
			try {
				srtPid = Number(execFileSync("/usr/bin/pgrep", ["-f", path.join(house.root, "runs", ".srt-shell")], { encoding: "utf8" }).split("\n")[0]);
			} catch {}
			return srtPid > 0;
		}, 5000, "srt to start");
		const srtEnv = execFileSync("/bin/ps", ["-wwE", "-o", "command=", "-p", String(srtPid)], { encoding: "utf8" });
		assert.ok(/PATH=/.test(srtEnv), "ps shows the environment");
		assert.ok(!srtEnv.includes("fake-token-0123456789"), "the secret is in srt's own environment");
		assert.equal((await running).exit_code, 0);
		execFileSync("/bin/chmod", ["+a", "everyone allow read", path.join(dir, "KB_TOKEN")]);
		assert.match((await runShell(house, "kb", spec, "true", 30_000)).stderr, /KB_TOKEN has an ACL/);
		execFileSync("/bin/chmod", ["-N", path.join(dir, "KB_TOKEN")]);
		fs.renameSync(path.join(dir, "KB_TOKEN"), path.join(dir, "real"));
		fs.symlinkSync(path.join(dir, "real"), path.join(dir, "KB_TOKEN"));
		assert.match((await runShell(house, "kb", spec, "true", 30_000)).stderr, /KB_TOKEN is a symlink/);
		// The sandbox itself never reads the secrets folder.
		fs.rmSync(path.join(dir, "KB_TOKEN"));
		fs.renameSync(path.join(dir, "real"), path.join(dir, "KB_TOKEN"));
		assert.notEqual((await runShell(house, "kb", { ...spec, secrets: [] }, `cat ${JSON.stringify(path.join(dir, "KB_TOKEN"))}`, 30_000)).exit_code, 0);
	} finally {
		delete process.env.BOTS_TEST_SECRETS_DIR;
	}
});

/** A git smart-HTTP server over a bare repository that wants Basic auth with `token`, through git-http-backend. */
async function gitServer(root: string, token: string) {
	const gitExec = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
	const want = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
	const server = http.createServer((req, res) => {
		if (req.headers.authorization !== want) {
			res.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' }).end();
			return;
		}
		const url = new URL(req.url ?? "/", "http://x");
		const cgi = spawn(path.join(gitExec, "git-http-backend"), [], {
			env: { GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "x-access-token", PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method ?? "GET", CONTENT_TYPE: req.headers["content-type"] ?? "", PATH: process.env.PATH ?? "" },
		});
		req.pipe(cgi.stdin);
		const chunks: Buffer[] = [];
		cgi.stdout.on("data", (c: Buffer) => chunks.push(c));
		cgi.on("close", () => {
			const out = Buffer.concat(chunks);
			const end = out.indexOf("\r\n\r\n");
			const head = out.subarray(0, end).toString().split("\r\n");
			const headers: Record<string, string> = {};
			let status = 200;
			for (const h of head) {
				const [k, ...v] = h.split(": ");
				if (k.toLowerCase() === "status") status = Number(v.join(": ").split(" ")[0]);
				else headers[k] = v.join(": ");
			}
			res.writeHead(status, headers).end(out.subarray(end + 4));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { server, port: (server.address() as { port: number }).port };
}

test("git push over https with a token in a secret: a credential helper in the clone's own config, no keychain", { skip }, async () => {
	const { house } = kbHouse();
	const root = outside();
	const secrets = outside();
	const token = "github_pat_fake_0123456789abcdef";
	fs.writeFileSync(path.join(secrets, "KNOWLEDGE_GITHUB_TOKEN"), `${token}\n`, { mode: 0o600 });
	const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
	git(root, "init", "-q", "--bare", "-b", "main", path.join(root, "kb.git"));
	const { server, port } = await gitServer(root, token);
	process.env.BOTS_TEST_SECRETS_DIR = secrets;
	try {
		const clone = path.join(root, "clone");
		git(root, "init", "-q", "-b", "main", clone);
		fs.writeFileSync(path.join(clone, "a.md"), "one\n");
		git(clone, "add", "a.md");
		git(clone, "commit", "-qm", "one");
		const url = `http://127.0.0.1:${port}/kb.git`;
		git(clone, "remote", "add", "origin", url);
		// What Alex sets once in the persona's clone: no other helper (the keychain's is closed anyway), then the secret.
		const key = `credential.http://127.0.0.1:${port}.helper`;
		git(clone, "config", "credential.helper", "");
		git(clone, "config", key, '!f() { test "$1" = get && printf "username=x-access-token\\npassword=%s\\n" "$KNOWLEDGE_GITHUB_TOKEN"; }; f');
		const spec: ShellSpec = { write: [clone], read: [], hosts: [`127.0.0.1:${port}`], env: [], secrets: ["KNOWLEDGE_GITHUB_TOKEN"], connections: [] };
		const push = await runShell(house, "kb", spec, `GIT_TERMINAL_PROMPT=0 git -C ${JSON.stringify(clone)} push -q origin main 2>&1`, 60_000);
		assert.equal(push.exit_code, 0, `${push.stdout}\n${push.stderr}`);
		assert.doesNotMatch(`${push.stdout}\n${push.stderr}`, /failed to store|keychain/i, "the keychain helper is not asked");
		assert.equal(git(root, "--git-dir", path.join(root, "kb.git"), "log", "--format=%s", "main").trim(), "one");
		fs.rmSync(path.join(secrets, "KNOWLEDGE_GITHUB_TOKEN"));
		const without = await runShell(house, "kb", spec, `GIT_TERMINAL_PROMPT=0 git -C ${JSON.stringify(clone)} push -q origin main:other`, 60_000);
		assert.notEqual(without.exit_code, 0, "no secret, no push");
		assert.match(without.stderr, /Authentication failed/);
		assert.match(without.stderr, /\[sandbox\] The secret KNOWLEDGE_GITHUB_TOKEN is not set: .*KNOWLEDGE_GITHUB_TOKEN does not exist/);
	} finally {
		delete process.env.BOTS_TEST_SECRETS_DIR;
		server.close();
	}
});


// ---- connections: a shell reaches a connection through the loopback proxy, with a capability for one command ----

const connDef = (origin: string, shell: unknown = true) => ({
	type: "api",
	base_url: `${origin}/kb.git`,
	auth: { kind: "basic", username: "x-access-token" },
	operations: { ping: { method: "GET", path: "/ping", read: true } },
	shell,
});

test("bots.shell.connections: a connection must be one Alex opened to a shell; the proposal says what it reaches", () => {
	const connections = connectionsOf({ open: connDef("http://127.0.0.1:1"), closed: { ...connDef("http://127.0.0.1:1"), shell: undefined }, mcp: { type: "mcp", url: "https://x.example/mcp" } });
	const doc = (c: string) => `---\ndescription: K\nbots:\n  tools: [shell]\n  shell: {connections: ${c}}\n---\nx\n`;
	assert.deepEqual(parsePersona("kb", doc("[open]"), { connections }).shell?.connections, ["open"]);
	for (const [c, re] of [
		["[closed]", /closed is not open to a shell: only the owner adds `shell` to its definition/],
		["[mcp]", /mcp is not open to a shell/],
		["[nope]", /no connection nope \(open\)/],
	] as const)
		assert.throws(() => parsePersona("kb", doc(c), { connections }), re, c);
	const w = check("kb", doc("[open]"), "r", null, { connections }, undefined, undefined, () => undefined);
	assert.ok(w.some((x) => /gives kb's shell the connection open: every command it runs can send GET \/info\/refs, POST \/git-upload-pack, POST \/git-receive-pack under http:\/\/127\.0\.0\.1:1\/kb\.git with your credentials, while it runs, with no card/.test(x)), String(w));
});

test("a shell's connection: a git push through the proxy with the clone's remote as written and no credential in it; env, argv and output never hold the capability or the token", { skip }, async () => {
	const { house } = kbHouse();
	const root = outside();
	const token = "github_pat_fake_0123456789abcdef";
	const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
	git(root, "init", "-q", "--bare", "-b", "main", path.join(root, "kb.git"));
	const { server, port } = await gitServer(root, token);
	const origin = `http://127.0.0.1:${port}`;
	const broker = new Broker({ ownerId: "alex", ownerName: "Alex", config: connectionsOf({ kb: connDef(origin) }), store: memoryStore({ "kb.secret": token }), audit: () => {} });
	const proxy = new ConnectionProxy(broker);
	const link = { broker, proxy, run: "r1" };
	try {
		const clone = path.join(root, "clone");
		git(root, "init", "-q", "-b", "main", clone);
		fs.writeFileSync(path.join(clone, "a.md"), "one\n");
		git(clone, "add", "a.md");
		git(clone, "commit", "-qm", "one");
		git(clone, "remote", "add", "origin", `${origin}/kb.git`);
		// Neither a credential helper in the clone nor the git server's own host in the shell's hosts: only the proxy is reached.
		const spec: ShellSpec = { write: [clone], read: [], hosts: [], env: [], secrets: [], connections: ["kb"] };
		const run = (cmd: string, s: ShellSpec = spec) => runShell(house, "kb", s, cmd, 60_000, undefined, link);
		const direct = await runShell(house, "kb", { ...spec, connections: [] }, `GIT_TERMINAL_PROMPT=0 git -C ${JSON.stringify(clone)} ls-remote origin 2>&1`, 60_000, undefined, link);
		assert.notEqual(direct.exit_code, 0, "without the connection the git server is out of reach");
		const push = await run(`GIT_TERMINAL_PROMPT=0 git -C ${JSON.stringify(clone)} push -q origin main 2>&1`);
		assert.equal(push.exit_code, 0, `${push.stdout}\n${push.stderr}`);
		assert.equal(git(root, "--git-dir", path.join(root, "kb.git"), "log", "--format=%s", "main").trim(), "one");
		const config = fs.readFileSync(path.join(clone, ".git", "config"), "utf8");
		assert.doesNotMatch(config, /credential|insteadOf|bots/i, "the clone holds no credential and no redirect");
		assert.ok(config.includes(`url = ${origin}/kb.git`), "its remote is as written");
		// What the command sees: paths in the environment, the capability only in files, git asking for it through the helper.
		const look = await run(
			`T=$(cat "$CONNECTIONS_TOKEN_FILE"); echo "in env: $(env | grep -F -c "$T")"; stat -f %Lp "$CONNECTIONS_TOKEN_FILE" "$CONNECTIONS_CURLRC" "$CONNECTIONS_NETRC"; printf 'protocol=http\nhost=%s\n\n' "\${CONNECTIONS_URL#http://}" | git credential fill`,
		);
		assert.equal(look.exit_code, 0, look.stderr);
		assert.match(look.stdout, /^in env: 0\n600\n600\n600\n/);
		assert.match(look.stdout, /username=bots\npassword=\[secret connections\]/, "git is given the capability, and the output masks it");
		assert.ok(!look.stdout.includes(token) && !look.stderr.includes(token));
		for (const how of [`-K "$CONNECTIONS_CURLRC"`, `--netrc-file "$CONNECTIONS_NETRC"`]) {
			const curl = await run(`curl -sS ${how} -o /dev/null -w '%{http_code}' "$CONNECTIONS_URL/kb/info/refs?service=git-upload-pack"`);
			assert.equal(curl.stdout, "200", `${how}: ${curl.stderr}`);
		}
		const other = await run(`curl -sS -K "$CONNECTIONS_CURLRC" -o /dev/null -w '%{http_code}' "$CONNECTIONS_URL/kb/refs/heads"`);
		assert.equal(other.stdout, "403", "only git's smart-HTTP paths are open under shell: true");
		// A persona with no grant cannot reach the proxy's port at all.
		const host = await proxy.start();
		const blocked = await runShell(house, "kb", { ...spec, connections: [] }, `curl -sS -m 5 http://${host}/kb/info/refs`, 30_000, undefined, link);
		assert.match(blocked.stdout, /Connection blocked by network allowlist/);
		// The capability is in no process's argv or environment while the command runs, and is dead once it ends.
		// Long enough that a loaded machine still sees it running; the wait below ends as soon as ps shows it.
		const running = run("sleep 8");
		let cap = "";
		let everything = "";
		await until(() => {
			for (const d of fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("bots-shell-")))
				try {
					cap = fs.readFileSync(path.join(os.tmpdir(), d, "connections-token"), "utf8");
				} catch {}
			if (cap.length !== 64) return false;
			everything = execFileSync("/bin/ps", ["-wwE", "-ax", "-o", "command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
			return /CONNECTIONS_CURLRC=/.test(everything);
		}, 30_000, "the command running with its capability, as ps shows it");
		assert.ok(!everything.includes(cap), "the capability is in no argv or environment of any process");
		assert.ok(!everything.includes(token));
		assert.equal((await running).exit_code, 0);
		const after = await new Promise<number>((resolve) => http.get(`http://${host}/kb/info/refs`, { headers: { authorization: `Basic ${Buffer.from(`bots:${cap}`).toString("base64")}` } }, (r) => (r.resume(), resolve(r.statusCode!))));
		assert.equal(after, 401, "revoked when its command ended");
		assert.deepEqual(scanForSecrets([house.root, ...shellScratches()], [token, cap]), []);
	} finally {
		await proxy.close();
		server.close();
	}
});

test("a missing credential of a shell connection is said in the output and the command still runs", { skip }, async () => {
	const { house } = kbHouse();
	const broker = new Broker({ ownerId: "alex", ownerName: "Alex", config: connectionsOf({ kb: connDef("http://127.0.0.1:1") }), store: memoryStore(), audit: () => {} });
	const proxy = new ConnectionProxy(broker);
	try {
		const spec: ShellSpec = { write: [], read: [], hosts: [], env: [], secrets: [], connections: ["kb"] };
		const r = await runShell(house, "kb", spec, 'echo "url=${CONNECTIONS_URL:-none}"', 30_000, undefined, { broker, proxy });
		assert.equal(r.stdout, "url=none");
		assert.match(r.stderr, /\[sandbox\] The connection kb is not usable: kb has no secret: Alex must run `node src\/cli.ts connection set kb`\./);
	} finally {
		await proxy.close();
	}
});

test("the shell cannot reach the Keychain: /usr/bin/security does not run, and the keychain daemon's Mach services cannot be looked up while others can", { skip }, async () => {
	const { house } = kbHouse();
	const spec: ShellSpec = { write: [], read: [], hosts: [], env: [], secrets: [], connections: [] };
	const sec = await runShell(house, "kb", spec, "/usr/bin/security find-generic-password -s bots-connection 2>&1; echo exit=$?", 30_000);
	assert.match(sec.stdout, /Operation not permitted|not permitted/i);
	assert.doesNotMatch(sec.stdout, /exit=0|could not be found/);
	const py = [
		"import ctypes, ctypes.util",
		'l = ctypes.CDLL(ctypes.util.find_library("System"))',
		"l.bootstrap_look_up.argtypes = [ctypes.c_uint, ctypes.c_char_p, ctypes.POINTER(ctypes.c_uint)]",
		"bp = ctypes.c_uint.in_dll(l, 'bootstrap_port').value",
		"p = ctypes.c_uint(0)",
		'for n in ("com.apple.SecurityServer", "com.apple.securityd.xpc", "com.apple.logd"): print(n, "ok" if l.bootstrap_look_up(bp, n.encode(), ctypes.byref(p)) == 0 else "denied")',
	].join("\n");
	const r = await runShell(house, "kb", spec, `python3 - <<'PYEOF'\n${py}\nPYEOF`, 30_000);
	assert.equal(r.exit_code, 0, r.stderr);
	assert.equal(r.stdout, "com.apple.SecurityServer denied\ncom.apple.securityd.xpc denied\ncom.apple.logd ok", "srt allows both; the hook denies them, and an allowed service still resolves");
});

test("the Keychain is closed to a sandboxed client that is not `security`, also with its files readable (opt-in: BOTS_TEST_REAL_KEYCHAIN=1, uses a throwaway item and the real login keychain)", { skip: !can || process.env.BOTS_TEST_REAL_KEYCHAIN !== "1" }, async () => {
	const { keychainStore, SECURITY } = await import("../src/keychain.ts");
	const { realRunner } = await import("../src/sandbox.ts");
	const { shellBox } = await import("../src/shell-box.ts");
	const { house } = kbHouse();
	const store = keychainStore({ bin: SECURITY });
	const name = `real-test-${process.pid}`;
	const scratch = real(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-kc-")));
	try {
		await store.set(name, "secret", "fake-keychain-value");
		const py = [
			"import ctypes, ctypes.util",
			'cf = ctypes.CDLL(ctypes.util.find_library("CoreFoundation")); sec = ctypes.CDLL(ctypes.util.find_library("Security"))',
			"cf.CFStringCreateWithCString.restype = ctypes.c_void_p; cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]",
			"cf.CFDictionaryCreateMutable.restype = ctypes.c_void_p; cf.CFDictionaryCreateMutable.argtypes = [ctypes.c_void_p, ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p]",
			"cf.CFDictionarySetValue.argtypes = [ctypes.c_void_p] * 3",
			"S = lambda s: cf.CFStringCreateWithCString(None, s.encode(), 0x08000100)",
			"sym = lambda lib, n: ctypes.c_void_p.in_dll(lib, n).value",
			'd = cf.CFDictionaryCreateMutable(None, 0, ctypes.addressof(ctypes.c_void_p.in_dll(cf, "kCFTypeDictionaryKeyCallBacks")), ctypes.addressof(ctypes.c_void_p.in_dll(cf, "kCFTypeDictionaryValueCallBacks")))',
			'for k, v in (("kSecClass", sym(sec, "kSecClassGenericPassword")), ("kSecAttrService", S("bots-connection")), ("kSecAttrAccount", S("' + name + '.secret")), ("kSecReturnData", sym(cf, "kCFBooleanTrue")), ("kSecMatchLimit", sym(sec, "kSecMatchLimitOne"))): cf.CFDictionarySetValue(d, sym(sec, k), v)',
			"res = ctypes.c_void_p(); sec.SecItemCopyMatching.argtypes = [ctypes.c_void_p, ctypes.c_void_p]",
			'print("status", sec.SecItemCopyMatching(d, ctypes.byref(res)))',
		].join("\n");
		fs.writeFileSync(path.join(scratch, "kc.py"), py);
		const box = shellBox(house.root, "kb", undefined, scratch);
		// The policy a shell gets, with the one thing that kept the client out by itself reopened: the Keychain files.
		const policy = { ...box.policy, allowRead: [...box.policy.allowRead, path.join(home, "Library", "Keychains"), path.join(home, "Library", "Preferences")] };
		let out = "";
		const t0 = Date.now();
		const r = await realRunner(path.join(house.runsDir(), ".srt-kc"))(
			{ file: "/usr/bin/env", args: ["-u", "NO_PROXY", "python3", path.join(scratch, "kc.py")], cwd: path.join(house.root, "work"), env: { HOME: home, PATH: "/opt/homebrew/bin:/usr/bin:/bin", TMPDIR: scratch }, timeoutMs: 8000, sandbox: policy, onStdout: (c) => (out += c), onStderr: (c) => (out += c) },
			new AbortController().signal,
		);
		assert.equal(r.timedOut, false, "a prompt waiting on the screen is not a denial");
		assert.ok(Date.now() - t0 < 6000);
		assert.match(out, /status (-50|-25300|-25291|-25293)\b/, out);
		assert.doesNotMatch(out, /status 0\b/);
	} finally {
		await store.delete(name, "secret");
		fs.rmSync(scratch, { recursive: true, force: true });
	}
});

test("a shell reads git's settings files and never ~/.config/git itself, which holds git's credential store", () => {
	const house = makeHouse({});
	const home = os.homedir();
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-git-"));
	const box = shellBox(house.root, "kb", undefined, scratch);
	fs.rmSync(scratch, { recursive: true, force: true });
	for (const f of [".gitconfig", ".gitconfig.local", ".config/git/config", ".config/git/ignore", ".config/git/attributes"]) assert.ok(box.policy.allowRead.includes(path.join(home, f)), f);
	assert.ok(!box.policy.allowRead.includes(path.join(home, ".config", "git")));
	assert.ok(!box.policy.allowRead.some((p) => p === path.join(home, ".config") || p.endsWith("credentials")), box.policy.allowRead.join("\n"));
	assert.ok(box.policy.denyRead.includes(home), "the rest of the home folder stays closed");
});

test("bots.shell stays in persona.md when shell is off: kept with a warning, and no effect", async () => {
	const doc = (tools: string) => `---\ndescription: K\nbots:\n  tools: ${tools}\n  shell: {write: [/tmp], secrets: [KB_TOKEN], connections: [kg]}\n---\nx\n`;
	const off = parsePersona("kb", doc("[oc]"));
	assert.ok(!off.tools.includes("shell"));
	assert.equal(off.shell, undefined, "the block is not the persona's shell while the tool is off");
	assert.ok(off.warnings.includes("shell settings are kept for when shell is on again"), String(off.warnings));
	const on = parsePersona("kb", doc("[oc, shell]"));
	assert.deepEqual(on.shell, { write: ["/tmp"], read: [], hosts: [], env: [], secrets: ["KB_TOKEN"], connections: ["kg"] });
	assert.deepEqual(on.warnings, []);
	// A connection the block names is not checked while it is off, and holds nothing.
	const cfg = { connections: new Map(), invalid: new Map() } as unknown as McpCheck["connections"];
	assert.equal(parsePersona("kb", doc("[oc]"), { connections: cfg }).shell, undefined);
	assert.throws(() => parsePersona("kb", doc("[oc, shell]"), { connections: cfg }), /bots.shell.connections: no connection kg/);
	// Nothing reaches the tool, the policy or the proxy: the persona has no shell tool and the shell block is not handed on.
	const house = makeHouse({ kb: doc("[oc]") });
	const { rt } = await openRuntime(house, []);
	assert.deepEqual(rt.connectionHolders("kg"), [], "a kept block holds no connection");
	assert.ok(rt.personas.personas.get("kb")!.warnings.length === 1);
	await rt.close();
	const r = await callTools(makeHouse({ kb: doc("[oc]") }), "kb", [["shell", { command: "echo no" }]]);
	assert.match(r[0].text, /Tool shell is not available/);
});
