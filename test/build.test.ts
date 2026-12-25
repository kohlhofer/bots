// Builds: the tool's checks and exactly-once id, the job's phases with fake pi, npm and gh over real git on local
// repos (no network, no GitHub), restarts mid-phase, and the runtime taking a build from the tool to its report.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { loadConfig } from "../src/config.ts";
import { ConvDoc } from "../src/docs.ts";
import { gate } from "../src/gate.ts";
import {
	buildRecord,
	buildTranscript,
	checkInputs,
	forbidden,
	githubRepo,
	logPath,
	openBuild,
	parseRaw,
	places,
	prBody,
	readBuild,
	readBuilds,
	realDeps,
	redact,
	runBuild,
	sensitive,
	slug,
	writeBuild,
	type Build,
	type BuildCache,
	type BuildDeps,
	type BuildModel,
	type BuildEnv,
} from "../src/build.ts";
import { LEGACY_BUDGET } from "../src/budget.ts";
import type { House } from "../src/house.ts";
import { localDate, readDay } from "../src/records.ts";
import { realRunner, type Cmd, type CmdResult, type Runner } from "../src/sandbox.ts";
import { buildTools } from "../src/tools/build.ts";
import type { BoxStep } from "../src/build-box.ts";
import { BUILD_MAC_ONLY, delivered, lastRole, makeHouse, message, openRuntime, persona, until } from "./helpers.ts";

const GH_URL = "https://github.com/example/bots-pi.git";
const PR_URL = "https://github.com/example/bots-pi/pull/7";
/** The build's model as a model block gives it (src/model.ts buildModel). */
const MODEL = (baseUrl = "https://studio.example:8443/v1"): BuildModel => ({
	provider: "house",
	id: "m",
	baseUrl,
	keyEnv: "BOTS_MODEL_KEY",
	keyless: false,
	reasoning: true,
	contextWindow: 262_144,
	maxTokens: 32_768,
	compat: { supportsDeveloperRole: false, supportsStore: false },
});
const BUILDER = persona("Builder.", "  tools: [build]\n");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

/** A bare repo with a tiny project on main, and a "live" checkout of it with node_modules. */
function repos() {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-build-")));
	const src = path.join(dir, "src");
	fs.mkdirSync(path.join(src, "src"), { recursive: true });
	fs.writeFileSync(path.join(src, "package.json"), '{"name":"x"}\n');
	fs.writeFileSync(path.join(src, "package-lock.json"), '{"lockfileVersion":3}\n');
	fs.writeFileSync(path.join(src, "src", "text.ts"), "export const HIDDEN = 1;\n");
	fs.mkdirSync(path.join(src, "test"), { recursive: true });
	fs.writeFileSync(path.join(src, "test", "a.test.ts"), "// a test\n");
	fs.writeFileSync(path.join(src, ".gitignore"), "node_modules/\n");
	git(src, "init", "-q", "-b", "main");
	git(src, "add", "package.json", "package-lock.json", "src/text.ts", "test/a.test.ts", ".gitignore");
	git(src, "commit", "-qm", "init");
	const origin = path.join(dir, "origin.git");
	git(dir, "clone", "-q", "--bare", src, origin);
	const live = path.join(dir, "live");
	git(dir, "clone", "-q", origin, live);
	fs.mkdirSync(path.join(live, "node_modules", "dep"), { recursive: true });
	fs.writeFileSync(path.join(live, "node_modules", "dep", "index.js"), "1\n");
	return { dir, origin, live };
}

type Fake = {
	calls: Cmd[];
	/** What fake pi does in the worktree; default: one commit to src/text.ts. */
	pi?: (cmd: Cmd) => Promise<CmdResult> | CmdResult;
	typecheck?: boolean;
	/** What a passing typecheck prints. */
	typecheckOut?: string;
	tests?: boolean;
	existingPr?: string;
	prFails?: boolean;
};

const ok = (out = ""): CmdResult => ({ code: 0, out, timedOut: false, aborted: false });

/** pi's JSON stream for a run that read a file and committed. */
function piEvents(cmd: Cmd, text = "Added a comment to src/text.ts; typecheck and tests pass.") {
	const ev = (v: unknown) => cmd.onLine?.(JSON.stringify(v));
	ev({ type: "session", version: 3 });
	ev({ type: "message_end", message: { role: "user", content: [{ type: "text", text: cmd.stdin ?? "" }] } });
	ev({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } });
	ev({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "src/text.ts" } }] } });
	ev({ type: "message_end", message: { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "export const HIDDEN = 1;" }], isError: false } });
	ev({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
}

/** The default fake pi: edits, commits with git as the sandbox's env would, and talks. */
function committingPi(file = "src/text.ts", content = "// HIDDEN: characters that disguise text.\nexport const HIDDEN = 1;\n") {
	return (cmd: Cmd): CmdResult => {
		fs.mkdirSync(path.dirname(path.join(cmd.cwd, file)), { recursive: true });
		fs.writeFileSync(path.join(cmd.cwd, file), content);
		execFileSync("git", ["add", file], { cwd: cmd.cwd, env: cmd.env });
		execFileSync("git", ["commit", "-qm", "docs: explain HIDDEN"], { cwd: cmd.cwd, env: cmd.env });
		piEvents(cmd);
		return ok();
	};
}

/** git runs for real (GitHub URLs point at the local bare repo); pi, npm and gh are fakes. */
function fakeRunner(f: Fake, origin: string, settings: string) {
	const real = realRunner(settings);
	return async (cmd: Cmd, signal: AbortSignal): Promise<CmdResult> => {
		f.calls.push(cmd);
		if (cmd.file === "git" || cmd.file === "/bin/cp") {
			const args = cmd.args.map((a) => (a === GH_URL ? origin : a));
			return real({ ...cmd, args, sandbox: undefined }, signal);
		}
		if (cmd.file.endsWith("/pi")) return (f.pi ?? committingPi())(cmd);
		if (cmd.file === "npm" && cmd.args[0] === "ci") return ok();
		if (cmd.file === "npm" && cmd.args.includes("typecheck")) return f.typecheck === false ? { ...ok("src/x.ts(1,1): error TS2322"), code: 2 } : ok(f.typecheckOut ?? "tsc ok");
		if (cmd.file === "npm" && cmd.args[0] === "test") return f.tests === false ? { ...ok("✖ a test failed\nℹ fail 1"), code: 1 } : ok("ℹ pass 3\nℹ fail 0");
		if (cmd.file === "gh" && cmd.args[1] === "list") return ok(f.existingPr ?? "\n");
		if (cmd.file === "gh" && cmd.args[1] === "create") return f.prFails ? { ...ok("HTTP 502"), code: 1 } : ok(`${PR_URL}\n`);
		throw new Error(`unexpected command ${cmd.file} ${cmd.args.join(" ")}`);
	};
}

function setup(f: Fake, yaml = `build_repo: ${GH_URL}\n`) {
	const r = repos();
	const house = makeHouse({ builder: BUILDER }, yaml);
	const logs: string[] = [];
	const deps: BuildDeps = {
		run: fakeRunner(f, r.origin, path.join(r.dir, "srt")),
		live: r.live,
		pi: "/fake/bin/pi",
		nodePrefix: path.dirname(path.dirname(process.execPath)),
		home: os.homedir(),
		key: () => "test-key",
		model: MODEL(),
		lookup: async () => ["100.64.0.9"],
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: os.homedir(), GIT_CONFIG_GLOBAL: "/dev/null" },
	};
	const env: BuildEnv = {
		house,
		config: loadConfig(house.root, {}),
		deps,
		log: (l) => logs.push(l),
		now: Date.now,
		notice: (text, id) => house.notice("alex", text, id),
		tell: (who, text, id, kind) => house.write({ id, from: "bots", to: who, thread: id, hop: 0, created: new Date().toISOString(), kind }, text),
		exists: (who) => fs.existsSync(house.personaDir(who)),
	};
	return { ...r, house, env, logs };
}

function queued(house: House, extra: Partial<Build> = {}): Build {
	const b: Build = { id: "01KBUILD0000000000000000AA", persona: "builder", run: "01KRUN", asked: { from: house.owner.id, trusted: true, tainted: false, browsed: false }, title: "Add a comment explaining HIDDEN", brief: "Add a one-line comment to src/text.ts explaining HIDDEN.", state: "queued", created: new Date().toISOString(), ...extra };
	writeBuild(house, b);
	return b;
}

const never = new AbortController().signal;
const ran = (f: Fake, file: string, sub?: string) => f.calls.filter((c) => c.file === file && (sub === undefined || c.args.includes(sub)));

test("slug, GitHub repos, the raw diff and what it refuses", () => {
	assert.equal(slug("Add a comment: explaining HIDDEN!"), "add-a-comment-explaining-hidden");
	assert.equal(slug("¿¿"), "change");
	assert.equal(slug("x".repeat(60)).length, 40);
	assert.equal(githubRepo(GH_URL), "example/bots-pi");
	assert.equal(githubRepo("git@github.com:example/bots-pi.git"), "example/bots-pi");
	assert.equal(githubRepo("/tmp/x.git"), undefined);
	const raw = ":100644 100644 a b M\0src/a.ts\0:000000 100644 0 c A\0.github/workflows/x.yml\0:000000 120000 0 d A\0src/link\0:100644 000000 e 0 D\0launchd/x.plist\0";
	const entries = parseRaw(raw);
	assert.deepEqual(
		entries.map((e) => e.path),
		["src/a.ts", ".github/workflows/x.yml", "src/link", "launchd/x.plist"],
	);
	assert.deepEqual(forbidden(entries), [".github/workflows/x.yml (.github/ is off limits)", "src/link (a symlink)", "launchd/x.plist (launchd/ is off limits)"]);
	assert.deepEqual(forbidden([{ oldMode: "0", newMode: "100644", status: "A", path: "src/ok.ts" }]), []);
});

test("happy path: prepare, a sandboxed agent commits, checks pass, bots/* is pushed and the pull request opens", { skip: BUILD_MAC_ONLY }, async () => {
	const f: Fake = { calls: [] };
	const { house, env, origin } = setup(f);
	const b = queued(house);
	const out = await runBuild(b, env, never);
	assert.equal(out.state, "done", out.error);
	assert.equal(out.branch, `bots/${b.id}-add-a-comment-explaining-hidden`);
	assert.equal(out.commits, 1);
	assert.equal(out.pr, PR_URL);
	assert.equal(out.draft, false);
	assert.deepEqual(readBuild(house, b.id)?.phases && Object.keys(readBuild(house, b.id)!.phases!), ["prepare", "code", "check", "publish", "report"]);

	// node_modules came from the live checkout (same lock file): no npm ci.
	assert.equal(ran(f, "npm", "ci").length, 0);
	assert.equal(ran(f, "/bin/cp").length, 1);

	// pi: in the sandbox, the key in the environment only, the model's host (by name and address) the only network.
	const pi = f.calls.find((c) => c.file.endsWith("/pi"))!;
	assert.ok(pi.sandbox);
	assert.deepEqual(pi.sandbox.allowedDomains, ["studio.example:8443", "100.64.0.9:8443"]);
	assert.ok(pi.env.BOTS_MODEL_KEY === "test-key", "pi gets the key in its environment");
	assert.ok(!("OMLX_API_KEY" in pi.env));
	assert.ok(!pi.args.join(" ").includes("test-key"));
	assert.ok(pi.args.includes("--no-extensions") && pi.args.includes("--no-session") && pi.args.includes("--mode"));
	assert.equal(pi.env.PI_CODING_AGENT_DIR, path.join(places(house, b.id).scratch, "pi-agent"));
	assert.equal(pi.env.HOME, path.join(places(house, b.id).scratch, "home"));
	assert.ok(pi.stdin?.includes("> Add a one-line comment to src/text.ts explaining HIDDEN."));
	assert.ok(pi.sandbox.denyRead.includes(house.root) && pi.sandbox.denyRead.includes("/Users"));
	assert.ok(pi.sandbox.denyWrite.includes(path.join(places(house, b.id).gitDir, "config")));
	assert.equal(env.config.buildTimeoutMs, 90 * 60_000);
	assert.equal(pi.timeoutMs, 90 * 60_000);

	// The checks ran sandboxed with no network at all.
	const checks = ran(f, "npm").filter((c) => c.args[0] !== "ci");
	assert.equal(checks.length, 2);
	for (const c of checks) assert.deepEqual(c.sandbox?.allowedDomains, []);

	// Only bots/* by the checked hash; the branch is in the "GitHub" repo.
	const push = f.calls.find((c) => c.file === "git" && c.args.includes("push"))!;
	assert.equal(push.args.at(-1), `${out.head}:refs/heads/${out.branch}`);
	assert.equal(push.args.at(-2), GH_URL);
	assert.equal(git(origin, "rev-parse", out.branch!).trim(), out.head);
	assert.equal(git(origin, "rev-parse", "main").trim(), out.base);

	// The pull request: never merged, its body says who asked, the brief, the agent's summary, checks and stat.
	const create = ran(f, "gh", "create")[0];
	assert.deepEqual(create.args.slice(0, 10), ["pr", "create", "--repo", "example/bots-pi", "--head", out.branch, "--base", "main", "--title", b.title]);
	assert.ok(!create.args.includes("--draft"));
	assert.ok(!f.calls.some((c) => c.file === "gh" && c.args.includes("merge")));
	const body = create.args[create.args.indexOf("--body") + 1];
	assert.match(body, /^builder asked for this build/);
	assert.match(body, /> Add a one-line comment to src\/text.ts explaining HIDDEN\./);
	assert.match(body, /> Added a comment to src\/text.ts; typecheck and tests pass\./);
	assert.match(body, /npm run typecheck: pass/);
	assert.match(body, /npm test: pass/);
	assert.match(body, /src\/text.ts \| 1 \+/);
	assert.match(body, /Built by the bots on the local model; review before merging\./);

	// Reported to the persona and to alex; the worktree is gone, the mirror stays.
	const report = delivered(house, "builder").find((m) => m.meta.id === `build-${b.id}`)!;
	assert.equal(report.meta.kind, "build-report");
	assert.match(report.body, new RegExp(`Pull request: ${PR_URL}`));
	assert.match(report.body, /not live until Alex reviews and merges it/);
	assert.ok(delivered(house, "alex").some((m) => m.meta.id === `build-${b.id}` && m.body.includes(PR_URL)));
	assert.ok(!fs.existsSync(places(house, b.id).wt));
	assert.ok(!fs.existsSync(places(house, b.id).scratch));
	assert.ok(fs.existsSync(places(house, b.id).gitDir));

	// The record is in the runs list as build:<id>; its transcript is the agent's, from the log (no deltas kept).
	const rec = readDay(house.runsDir(), localDate(Date.now())).find((r) => r.id === b.id)!;
	assert.equal(rec.persona, `build:${b.id}`);
	assert.equal(rec.status, "succeeded");
	assert.equal(rec.build?.pr, PR_URL);
	assert.ok(!fs.readFileSync(logPath(house, b.id), "utf8").includes("message_update"));
	const tx = buildTranscript(house, rec);
	assert.equal(tx[0].type, "user");
	assert.ok(tx.some((m) => m.type === "assistant" && m.content.some((p) => p.type === "tool" && p.name === "read" && p.state.status === "completed")));
	assert.deepEqual(tx.at(-1), { type: "idle", outcome: "succeeded" });
});

test("a build a run asked for that was not trusted, read outside text or opened a page is a draft, and the body's first line says so", async () => {
	for (const [asked, why] of [
		[{ trusted: false, tainted: false, browsed: false }, "it was not trusted"],
		[{ trusted: true, tainted: true, browsed: true }, "it read outside text, it opened a web page"],
		[undefined, "what started it is not on record"],
	] as const) {
		const f: Fake = { calls: [] };
		const { house, env } = setup(f);
		const b = queued(house, asked ? { asked: { from: "other", ...asked } } : {});
		// A build from before the stamp.
		if (!asked) {
			delete b.asked;
			writeBuild(house, b);
		}
		const out = await runBuild(b, env, never);
		assert.equal(out.state, "done", out.error);
		assert.equal(out.draft, true, why);
		const create = ran(f, "gh", "create")[0];
		assert.ok(create.args.includes("--draft"), why);
		const first = create.args[create.args.indexOf("--body") + 1].split("\n")[0];
		assert.match(first, asked ? /^builder asked for this build \(\w+\) in run 01KRUN, started by other: / : /; what started that run is not on record\.$/);
		if (asked?.tainted) assert.match(first, /: trusted, read outside text, opened a web page\.$/);
		assert.ok(delivered(house, "builder")[0].body.includes(`draft, the run that asked: ${why}`), delivered(house, "builder")[0].body);
	}
});

test("failing checks open a draft pull request; no commits push nothing", async () => {
	const f: Fake = { calls: [], tests: false };
	const { house, env } = setup(f);
	const out = await runBuild(queued(house), env, never);
	assert.equal(out.state, "done");
	assert.equal(out.draft, true);
	assert.deepEqual(out.checks?.test.ok, false);
	const create = ran(f, "gh", "create")[0];
	assert.ok(create.args.includes("--draft"));
	assert.match(create.args[create.args.indexOf("--body") + 1], /npm test: fail[\s\S]*ℹ fail 1/);
	assert.match(delivered(house, "builder")[0].body, /draft, the checks failed/);

	const g: Fake = { calls: [], pi: (cmd) => (piEvents(cmd, "I could not do it: the file does not exist."), ok()) };
	const s2 = setup(g);
	const b2 = await runBuild(queued(s2.house), s2.env, never);
	assert.equal(b2.state, "failed");
	assert.match(b2.error!, /made no commits; it said: I could not do it/);
	assert.equal(g.calls.filter((c) => c.args.includes("push")).length, 0);
	assert.equal(ran(g, "gh").length, 0);
	assert.equal(ran(g, "npm").filter((c) => c.args[0] !== "ci").length, 0);
	assert.match(delivered(s2.house, "builder")[0].body, /failed: the coding agent made no commits/);
	assert.match(delivered(s2.house, "alex")[0].body, /for builder failed/);
	assert.equal(readDay(s2.house.runsDir(), localDate(Date.now()))[0].status, "failed");
});

test("the build tool stamps what the run that asked was on the build", async () => {
	const house = makeHouse({ builder: BUILDER });
	const run = { runId: "RUN2", hop: 0, priority: "message", origin: { from: house.owner.id, hop: 0, quote: "x", via: "voice" }, trusted: true, tainted: true, browsed: true };
	const id = /Requested build ([0-9A-Z]{26})/.exec(await direct(house, "builder", run).call("build", { title: "t", brief: "b" }))![1];
	assert.deepEqual(readBuild(house, id)!.asked, { from: house.owner.id, via: "voice", trusted: true, tainted: true, browsed: true });
});

test("what tools run on checkout is refused anywhere in the path, case folded; names that only look alike are not", () => {
	const e = (p: string) => ({ oldMode: "000000", newMode: "100644", status: "A", path: p });
	assert.deepEqual(
		forbidden([".claude/settings.json", ".Claude/hooks/x.sh", ".mcp.json", "web/.vscode/settings.json", ".githooks/pre-commit", ".husky/pre-commit", ".envrc", "mise.toml", ".cursor/mcp.json", ".devcontainer/devcontainer.json", ".GitHub/workflows/x.yml"].map(e)),
		[
			".claude/settings.json (.claude runs on checkout)",
			".Claude/hooks/x.sh (.Claude runs on checkout)",
			".mcp.json (.mcp.json runs on checkout)",
			"web/.vscode/settings.json (.vscode runs on checkout)",
			".githooks/pre-commit (.githooks runs on checkout)",
			".husky/pre-commit (.husky runs on checkout)",
			".envrc (.envrc runs on checkout)",
			"mise.toml (mise.toml runs on checkout)",
			".cursor/mcp.json (.cursor runs on checkout)",
			".devcontainer/devcontainer.json (.devcontainer runs on checkout)",
			".GitHub/workflows/x.yml (.github/ is off limits)",
		],
	);
	const others = ["Launchd/x.plist", "LAUNCHD/x.plist", "SystemD/bots.service", "\u017fystemd/bots.service", ".GITHUB/workflows/x.yml", ".hu\u017fky/pre-commit", ".cl\u200daude/settings.json"];
	assert.equal(forbidden(others.map(e)).length, others.length, "every folder it names, whatever the case or form");
	assert.deepEqual(sensitive(["Package.json", "Install/run.sh", "src/package.json"].map(e)), ["Package.json", "Install/run.sh"]);
	assert.deepEqual(forbidden(["src/claude.ts", "web/claude.tsx", "test/fixtures/x.claude", "src/envrc.ts"].map(e)), []);
});

test("what forces a draft and what is only named: the manifest, the lock file, .npmrc, tsconfig and deleted tests", () => {
	const e = (status: string, p: string) => ({ oldMode: "100644", newMode: status === "D" ? "000000" : "100644", status, path: p });
	assert.deepEqual(sensitive([e("M", "install/install.sh"), e("A", "install/new.sh"), e("M", "mac/build.sh"), e("M", "mac/Sources/App.swift")]), ["install/install.sh", "install/new.sh", "mac/build.sh"], "what the installer and the app build run forces a draft");
	assert.deepEqual(sensitive([e("M", "package.json"), e("M", "package-lock.json"), e("A", "sub/dir/.npmrc"), e("M", "tsconfig.json"), e("D", "test/a.test.ts")]), ["package.json", "package-lock.json", "sub/dir/.npmrc", "tsconfig.json", "test/a.test.ts (deleted)"]);
	assert.deepEqual(sensitive([e("M", "src/sandbox.ts"), e("M", "src/build.ts"), e("M", "test/a.test.ts"), e("A", "test/b.test.ts"), e("M", "sub/package.json")]), [], "src/ and changed or added tests do not force a draft");
	assert.deepEqual(checkInputs([e("M", "package.json"), e("M", "tsconfig.json"), e("A", "test/b.test.ts"), e("M", "scripts/x.sh"), e("M", "src/a.ts")]), ["package.json", "tsconfig.json", "test/b.test.ts", "scripts/x.sh"]);
});

test("a changed package.json opens a draft whose first line warns; the report says why; npm ci never runs install scripts", async () => {
	const f: Fake = { calls: [], pi: committingPi("package.json", '{"name":"x","scripts":{"test":"true"}}\n') };
	const { house, env } = setup(f);
	const out = await runBuild(queued(house), env, never);
	assert.equal(out.state, "done", out.error);
	assert.equal(out.draft, true);
	assert.deepEqual(out.sensitive, ["package.json"]);
	assert.deepEqual(out.checkFiles, ["package.json"]);
	const create = ran(f, "gh", "create")[0];
	assert.ok(create.args.includes("--draft"));
	const body = create.args[create.args.indexOf("--body") + 1];
	assert.match(body.split("\n")[0], /^builder asked for this build \(\w+\) in run 01KRUN, started by \w+: trusted, read nothing from outside, opened no web page\.$/);
	assert.match(body.split("\n")[2], /^Warning: this draft touches package\.json\b/);
	assert.match(body, /npm run typecheck: pass \(agent-modified: package\.json\)/);
	assert.match(body, /npm test: pass \(agent-modified: package\.json\)/);
	assert.match(delivered(house, "builder")[0].body, /draft, it touches package\.json/);

	const g: Fake = { calls: [], pi: committingPi("package-lock.json", '{"lockfileVersion":3,"x":1}\n') };
	const s2 = setup(g);
	fs.writeFileSync(path.join(s2.live, "package-lock.json"), "different\n");
	await runBuild(queued(s2.house), s2.env, never);
	assert.deepEqual(ran(g, "npm", "ci")[0].args, ["ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
});

test("added or modified tests are named on the check line without forcing a draft; a deleted test is a draft", async () => {
	for (const [file, content] of [
		["test/b.test.ts", "// new\n"],
		["test/a.test.ts", "// changed\n"],
	] as const) {
		const f: Fake = { calls: [], pi: committingPi(file, content) };
		const { house, env } = setup(f);
		const out = await runBuild(queued(house), env, never);
		assert.equal(out.draft, false, file);
		assert.deepEqual(out.sensitive, [], file);
		assert.deepEqual(out.checkFiles, [file]);
		const create = ran(f, "gh", "create")[0];
		assert.ok(!create.args.includes("--draft"), file);
		const body = create.args[create.args.indexOf("--body") + 1];
		assert.match(body, /^builder asked for this build/);
		assert.ok(body.includes(`npm test: pass (agent-modified: ${file})`), body);
	}

	const f: Fake = {
		calls: [],
		pi: (cmd) => {
			execFileSync("git", ["rm", "-q", "test/a.test.ts"], { cwd: cmd.cwd, env: cmd.env });
			execFileSync("git", ["commit", "-qm", "test: drop"], { cwd: cmd.cwd, env: cmd.env });
			piEvents(cmd);
			return ok();
		},
	};
	const { house, env } = setup(f);
	const out = await runBuild(queued(house), env, never);
	assert.equal(out.draft, true);
	assert.deepEqual(out.sensitive, ["test/a.test.ts (deleted)"]);
	assert.ok(ran(f, "gh", "create")[0].args.includes("--draft"));
});

test("a pull request that cannot be opened: the report names the branch that was pushed and its hash", async () => {
	const f: Fake = { calls: [], prFails: true };
	const { house, env, origin } = setup(f);
	const out = await runBuild(queued(house), env, never);
	assert.equal(out.state, "failed");
	assert.match(out.error!, /opening the pull request failed/);
	assert.equal(out.pushed, GH_URL);
	assert.equal(git(origin, "rev-parse", out.branch!).trim(), out.head);
	const report = delivered(house, "builder")[0].body;
	assert.ok(report.includes(`The branch ${out.branch} (${out.head}) is pushed to ${GH_URL}`), report);
	assert.ok(delivered(house, "alex")[0].body.includes(out.head!));

	const g: Fake = { calls: [], pi: (cmd) => (piEvents(cmd, "no"), ok()) };
	const s2 = setup(g);
	await runBuild(queued(s2.house), s2.env, never);
	assert.doesNotMatch(delivered(s2.house, "builder")[0].body, /is pushed to/, "nothing was pushed");
});

test("a change to .github/ or launchd/ is refused before any check or push", async () => {
	const f: Fake = { calls: [], pi: committingPi(".github/workflows/x.yml", "on: push\n") };
	const { house, env } = setup(f);
	const out = await runBuild(queued(house), env, never);
	assert.equal(out.state, "failed");
	assert.match(out.error!, /refused: the change touches \.github\/workflows\/x\.yml/);
	assert.equal(f.calls.filter((c) => c.args.includes("push")).length, 0);
	assert.equal(ran(f, "npm").filter((c) => c.args[0] !== "ci").length, 0);
});

test("a timed-out agent fails the build; the real runner kills the whole process tree", async () => {
	const f: Fake = { calls: [], pi: () => ({ code: null, out: "", timedOut: true, aborted: false }) };
	const { house, env } = setup(f, `build_repo: ${GH_URL}\nbuild_timeout: 2m\n`);
	const out = await runBuild(queued(house), env, never);
	assert.equal(out.state, "failed");
	assert.equal(out.timedOut, true);
	assert.match(out.error!, /the coding agent timed out after 2m/);
	assert.equal(readDay(house.runsDir(), localDate(Date.now()))[0].status, "timeout");

	// A child that starts its own process group, and a grandchild: both gone after the timeout.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-kill-"));
	const pids = path.join(dir, "pids");
	const run = realRunner(path.join(dir, "srt"));
	const started = Date.now();
	const r = await run(
		{ file: "/bin/bash", args: ["-c", `sleep 30 & echo $! >> ${pids}; perl -e 'setpgrp; exec "sleep", "30"' & echo $! >> ${pids}; wait`], cwd: dir, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 300 },
		never,
	);
	assert.equal(r.timedOut, true);
	assert.ok(Date.now() - started < 10_000);
	await until(() => fs.readFileSync(pids, "utf8").trim().split("\n").every((p) => {
		try {
			process.kill(Number(p), 0);
			return false;
		} catch {
			return true;
		}
	}), 8000, "the children to die");
});

test("restart mid-phase: code is failed with a notice, never repeated; publish runs again and finds its pull request", async () => {
	const f: Fake = { calls: [] };
	const { house, env } = setup(f);
	const t = new Date().toISOString();
	const b = queued(house, { state: "running", started: t, phase: "code", phases: { prepare: { started: t, ended: t }, code: { started: t } }, branch: "bots/x-y" });
	const out = await runBuild(b, env, never);
	assert.equal(out.state, "failed");
	assert.match(out.error!, /the runtime stopped during its code phase, which is not repeated/);
	assert.equal(f.calls.filter((c) => c.file.endsWith("/pi")).length, 0);
	assert.match(delivered(house, "alex")[0].body, /stopped during its code phase/);
	assert.match(delivered(house, "builder")[0].body, /stopped during its code phase/);

	// A build stopped while publishing: the push is repeated (same hash, same branch) and the existing PR is found.
	const g: Fake = { calls: [], existingPr: `${PR_URL}\n` };
	const s = setup(g);
	const first = await runBuild(queued(s.house), s.env, never);
	assert.equal(first.state, "done");
	const again: Build = { ...first, state: "running", phase: "publish", pr: undefined, phases: { ...first.phases, publish: { started: t }, report: undefined } };
	delete again.phases!.report;
	writeBuild(s.house, again);
	g.calls.length = 0;
	const out2 = await runBuild(again, s.env, never);
	assert.equal(out2.state, "done");
	assert.equal(out2.pr, PR_URL);
	assert.equal(g.calls.filter((c) => c.args.includes("push")).length, 1);
	assert.equal(ran(g, "gh", "create").length, 0);
	assert.equal(delivered(s.house, "builder").length, 1);
});

test("an abort (the runtime stopping) leaves the phase begun and sends nothing", async () => {
	const ac = new AbortController();
	const f: Fake = {
		calls: [],
		pi: () => {
			ac.abort();
			return { code: null, out: "", timedOut: false, aborted: true };
		},
	};
	const { house, env } = setup(f);
	const out = await runBuild(queued(house), env, ac.signal);
	assert.equal(out.state, "running");
	const saved = readBuild(house, out.id)!;
	assert.equal(saved.phase, "code");
	assert.ok(saved.phases?.code?.started && !saved.phases.code.ended);
	assert.equal(delivered(house, "builder").length, 0);
	assert.equal(delivered(house, "alex").length, 0);
});

test("a local repo is pushed to, with no pull request", async () => {
	const f: Fake = { calls: [] };
	const r = repos();
	const { house, env } = setup(f, `build_repo: ${r.origin}\n`);
	const out = await runBuild(queued(house), env, never);
	assert.equal(out.state, "done", out.error);
	assert.equal(out.pushed, r.origin);
	assert.equal(ran(f, "gh").length, 0);
	assert.equal(git(r.origin, "rev-parse", out.branch!).trim(), out.head);
	assert.match(delivered(house, "builder")[0].body, /no pull request was opened/);
	assert.equal(buildRecord(out, house.root).summary?.startsWith("Pushed bots/"), true);
});

test("the pull request body without checks or summary", () => {
	const body = prBody({ id: "X", persona: "p", run: "r", title: "t", brief: "do it", state: "done", created: "" });
	assert.match(body, /\(It wrote no summary\.\)/);
	assert.match(body, /## Checks\n\nNot run\./);
});

/** The tools called directly, with a fake durable api: the memo holds across a rerun, as it does after a crash. */
function direct(house: House, who = "builder", run: Record<string, unknown> = { runId: "RUN1", hop: 0, priority: "alex" }, buildPassedOver?: (b: Build) => boolean) {
	const config = loadConfig(house.root, {});
	const personas = () => ({ personas: new Map([["builder", { tools: ["build"] }], ["other", { tools: [] }]]) as never, errors: new Map() });
	const tools = buildTools({ house, config, personas, log: () => {}, now: Date.now, model: "faux-1", recall: undefined as never, openWork: () => false, gate: gate(), budget: LEGACY_BUDGET, contextOf: undefined as never, ...(buildPassedOver ? { buildPassedOver } : {}) });
	const store = new Map<string, unknown>();
	const api = {
		conversationId: 1,
		snapshot: async (doc: unknown) => (doc === ConvDoc ? { kind: "persona", persona: who } : { current: run }),
		memo: async (name: string, ...rest: unknown[]) => {
			if (rest.length === 2 && !store.has(name)) store.set(name, rest[0]);
			return store.get(name);
		},
	};
	const call = async (name: "build" | "status", args: Record<string, unknown>, fresh = true) => {
		if (fresh) store.clear();
		const r = (await (tools[name].execute as (a: unknown, b: unknown, c: unknown) => Promise<{ output: { text: string }[] }>)(args, api, {})).output[0].text;
		return r;
	};
	return { call, config };
}

test("build: the checks, one at a time house-wide, the daily cap and an exactly-once id", async () => {
	const house = makeHouse({ builder: BUILDER, other: persona("Other.") });
	const { call } = direct(house);
	const brief = "Add a comment.";
	assert.match(await call("build", { title: "", brief }), /Not requested: the title is empty/);
	assert.match(await call("build", { title: "x".repeat(81), brief }), /over 80 characters/);
	assert.match(await call("build", { title: "two\nlines", brief }), /one line/);
	assert.match(await call("build", { title: "ok", brief: "a‮b" }), /control, bidi or zero-width/);
	assert.match(await call("build", { title: "ok", brief: "x".repeat(8 * 1024 + 1) }), /over 8192 bytes/);
	assert.match(await call("build", { title: "ok", brief: " " }), /the brief is empty/);
	assert.match(await direct(house, "other").call("build", { title: "ok", brief }), /you do not have the build tool/);

	// Exactly once: the same call replayed (the memo kept) finds its file and writes no second one.
	const first = await call("build", { title: "Add a comment", brief });
	const id = /Requested build ([0-9A-Z]{26})/.exec(first)![1];
	assert.match(first, /the pull request link comes back as a message/);
	assert.equal(await call("build", { title: "Add a comment", brief }, false), first);
	assert.equal(fs.readdirSync(path.join(house.runsDir(), "builds")).length, 1);
	const b = readBuild(house, id)!;
	assert.deepEqual([b.persona, b.run, b.state, b.title, b.priority], ["builder", "RUN1", "queued", "Add a comment", "message"]);
	assert.deepEqual(b.asked, { from: "bots", trusted: false, tainted: false, browsed: false }, "a run with no origin is stamped as one nobody started and not trusted");

	// One at a time house-wide.
	assert.match(await call("build", { title: "another", brief }), new RegExp(`build ${id} for builder is still queued; one build at a time`));

	// The daily cap (3 by default), counting done and failed builds of today.
	writeBuild(house, { ...b, state: "done" });
	writeBuild(house, { ...b, id: "01KOTHER000000000000000001", state: "failed" });
	writeBuild(house, { ...b, id: "01KOTHER000000000000000002", state: "failed" });
	assert.match(await call("build", { title: "fourth", brief }), /the house used all 3 of today's builds/);

	// build_status: the persona's own builds only.
	const st = await call("status", {});
	assert.match(st, new RegExp(`${id} "Add a comment": done`));
	assert.match(st, /failed, unknown error/);
	assert.match(await call("status", { id }), /Not live until Alex merges it/);
	assert.match(await direct(house, "other").call("status", { id }), /No build .* of yours/);
});

test("build: an open build the sweep passes over (given up on, or its persona paused) does not refuse a new one; the oldest other open one does", async () => {
	const house = makeHouse({ builder: BUILDER, other: persona("Other.") });
	const now = new Date().toISOString();
	const stuck: Build = { id: "01KSTUCK000000000000000001", persona: "builder", run: "R0", title: "stuck", brief: "b", state: "running", created: now, started: now };
	writeBuild(house, stuck);
	const passed = new Set([stuck.id]);
	const { call } = direct(house, "builder", undefined, (b) => passed.has(b.id));
	const brief = "Add a comment.";
	const first = await call("build", { title: "Add a comment", brief });
	const id = /Requested build ([0-9A-Z]{26})/.exec(first)![1];
	assert.match(await call("build", { title: "another", brief }), new RegExp(`build ${id} for builder is still queued`), "the new one blocks");
	passed.delete(stuck.id);
	assert.match(await call("build", { title: "another", brief }), new RegExp(`build ${stuck.id} for builder is still running`), "the oldest open one first");
	// The sweep's pick is the same function.
	assert.equal(openBuild(readBuilds(house), (b) => b.id === stuck.id)?.id, id);
	assert.equal(openBuild(readBuilds(house), () => true), undefined);
});

test("the runtime: the tool queues it, the build takes a slot, the report wakes the persona; build is opt-in", async () => {
	const r = repos();
	const house = makeHouse({ builder: BUILDER, plain: persona("Plain.") }, `build_repo: ${r.origin}\n`);
	const f: Fake = { calls: [] };
	let report = "";
	const model: FauxResponseFactory = async (ctx) => {
		const last = JSON.stringify(ctx.messages.findLast((m) => m.role === "user"));
		if (lastRole(ctx) === "user" && last.includes("build-report")) {
			report = last;
			return fauxAssistantMessage([fauxText("told")]);
		}
		if (lastRole(ctx) === "user" && last.includes("please build")) return fauxAssistantMessage([fauxToolCall("build", { title: "Explain HIDDEN", brief: "Add a comment to src/text.ts." }, { id: "b1" })], { stopReason: "toolUse" });
		if (lastRole(ctx) === "user" && last.includes("try build")) return fauxAssistantMessage([fauxToolCall("build", { title: "x", brief: "y" }, { id: "b2" })], { stopReason: "toolUse" });
		return fauxAssistantMessage([fauxText("ok")]);
	};
	message(house, "builder", "please build");
	message(house, "plain", "try build");
	const { rt } = await openRuntime(house, Array.from({ length: 8 }, () => model), {
		build: { run: fakeRunner(f, r.origin, path.join(r.dir, "srt")), live: r.live, pi: "/fake/bin/pi", key: () => "k", lookup: async () => [], model: MODEL("https://h:8443/v1") },
	});
	rt.start();
	await until(() => report !== "", 20_000, "the build report to wake the builder");
	await until(() => rt.active.size === 0 && rt.builds.size === 0, 10_000, "everything to end");
	await rt.close();
	const recs = readDay(house.runsDir(), localDate(Date.now()));
	const build = recs.find((x) => x.build)!;
	assert.equal(build.persona, `build:${build.id}`);
	assert.equal(build.status, "succeeded");
	assert.match(report, /is ready\. The branch bots\//);
	assert.equal(readBuild(house, build.id)?.state, "done");
	// The persona without the tool was never offered it.
	const plainRun = recs.find((x) => x.persona === "plain")!;
	assert.equal(plainRun.status, "succeeded");
	assert.equal(fs.readdirSync(path.join(house.runsDir(), "builds")).filter((n) => n.endsWith(".json")).length, 1);
});

test("a queued build does not start once its persona has lost build; the next one does, and a refused one is told to the owner", async () => {
	const r = repos();
	const house = makeHouse({ builder: BUILDER, lost: persona("Lost.") }, `build_repo: ${r.origin}\n`);
	// The older build is the one whose persona no longer has the tool.
	queued(house, { id: "01KBUILD0000000000000000AA", persona: "lost", title: "Lost it" });
	queued(house, { id: "01KBUILD0000000000000000BB" });
	const f: Fake = { calls: [] };
	const { rt } = await openRuntime(house, [], {
		build: { run: fakeRunner(f, r.origin, path.join(r.dir, "srt")), live: r.live, pi: "/fake/bin/pi", key: () => "k", lookup: async () => [], model: MODEL("https://h:8443/v1") },
	});
	rt.start();
	await until(() => readBuild(house, "01KBUILD0000000000000000BB")?.state === "done", 20_000, "the builder's build to finish");
	await rt.close();
	const lost = readBuild(house, "01KBUILD0000000000000000AA")!;
	assert.equal(lost.state, "failed");
	assert.equal(lost.error, "lost no longer has the build tool, so the build did not start");
	const notes = delivered(house, "alex").map((m) => m.body);
	assert.ok(notes.some((n) => /Build 01KBUILD0000000000000000AA "Lost it" for lost failed: lost no longer has the build tool, so the build did not start\. Nothing changed in the running bots\./.test(n)), notes.join("\n"));
	assert.equal(delivered(house, "lost").length, 0, "a persona without the tool is not written to about it");
	assert.equal(f.calls.filter((c) => c.file.endsWith("/pi")).length, 1, "pi ran once, for the build that was allowed");
	assert.ok(readDay(house.runsDir(), localDate(Date.now())).some((x) => x.build && x.persona === "build:01KBUILD0000000000000000AA" && x.status === "failed"));
});

test("startBuild checks again: a build taken for the slot while its persona lost build fails, and a running one is left alone", async () => {
	const house = makeHouse({ lost: persona("Lost.") });
	queued(house, { id: "01KBUILD0000000000000000CC", persona: "lost" });
	const t = new Date().toISOString();
	queued(house, { id: "01KBUILD0000000000000000DD", persona: "lost", state: "running", started: t, phase: "code", phases: { prepare: { started: t, ended: t }, code: { started: t } } });
	const f: Fake = { calls: [] };
	const r = repos();
	const { rt } = await openRuntime(house, [], { build: { run: fakeRunner(f, r.origin, path.join(r.dir, "srt")), live: r.live, pi: "/fake/bin/pi", key: () => "k", lookup: async () => [], model: MODEL("https://h:8443/v1") } });
	const start = (rt as unknown as { startBuild(id: string, key: string): void }).startBuild.bind(rt);
	start("01KBUILD0000000000000000CC", "build:01KBUILD0000000000000000CC");
	assert.equal(readBuild(house, "01KBUILD0000000000000000CC")?.state, "failed");
	assert.match(delivered(house, "alex")[0].body, /lost no longer has the build tool/);
	// One a restart cut off is already running: it resumes (and here fails its phase as before), not refused for the tool.
	start("01KBUILD0000000000000000DD", "build:01KBUILD0000000000000000DD");
	await until(() => rt.builds.size === 0, 10_000, "the resumed build to end");
	assert.match(readBuild(house, "01KBUILD0000000000000000DD")!.error!, /the runtime stopped during its code phase/);
	await rt.close();
});

test("the sweep refuses a queued build before the queue sees it: for a persona without build, or one that is gone; one that only fails to load is left alone", async () => {
	const house = makeHouse({ lost: persona("Lost."), broken: "---\nnope: 1\n---\nx\n" });
	queued(house, { id: "01KBUILD0000000000000000EE", persona: "lost" });
	const { rt } = await openRuntime(house, [], {});
	const pushed: string[] = [];
	const push = rt.queue.push.bind(rt.queue);
	rt.queue.push = ((key: string, ...rest: unknown[]) => (pushed.push(key), (push as (...a: unknown[]) => unknown)(key, ...rest))) as typeof rt.queue.push;
	const started: string[] = [];
	rt.bus.subscribe((e) => {
		if (e.type === "run.started") started.push(String(e.run ?? ""));
	});
	rt.sweep();
	assert.equal(readBuild(house, "01KBUILD0000000000000000EE")?.state, "failed", "refused by the sweep");
	assert.ok(!pushed.some((k) => k.includes("01KBUILD0000000000000000EE")), `the queue never saw it: ${pushed}`);
	assert.deepEqual(started, [], "no run started for it");
	// A persona that is gone altogether is refused the same way.
	queued(house, { id: "01KBUILD0000000000000000FF", persona: "ghost" });
	rt.sweep();
	assert.equal(readBuild(house, "01KBUILD0000000000000000FF")?.state, "failed");
	assert.equal(readBuild(house, "01KBUILD0000000000000000FF")!.error, "ghost no longer exists, so the build did not start");
	assert.ok(!pushed.some((k) => k.includes("01KBUILD0000000000000000FF")));
	// A persona whose persona.md fails to load is still there: its build is not read as a withdrawn tool.
	const refuse = (rt as unknown as { refuseBuild(b: object): boolean }).refuseBuild.bind(rt);
	const b = queued(house, { id: "01KBUILD0000000000000000GG", persona: "broken" });
	assert.equal(refuse(b), false);
	assert.equal(readBuild(house, "01KBUILD0000000000000000GG")?.state, "queued");
	await rt.close();
});

// A build never pushes the model key: the coding agent had it in its environment, so its patches and commit messages are scanned first.
const pushes = (f: Fake) => f.calls.filter((c) => c.file === "git" && c.args.includes("push"));

test("a key in a patch, in a commit message or in a commit a later one removed stops the build before the push, and the key is shown nowhere", async () => {
	const messageOnly = (cmd: Cmd): CmdResult => {
		fs.writeFileSync(path.join(cmd.cwd, "src", "text.ts"), "export const HIDDEN = 2;\n");
		execFileSync("git", ["add", "src/text.ts"], { cwd: cmd.cwd, env: cmd.env });
		execFileSync("git", ["commit", "-qm", "docs: the key is test-key"], { cwd: cmd.cwd, env: cmd.env });
		piEvents(cmd);
		return ok();
	};
	const removedLater = (cmd: Cmd): CmdResult => {
		for (const [content, msg] of [["export const HIDDEN = 'test-key';\n", "add"], ["export const HIDDEN = 3;\n", "remove"]]) {
			fs.writeFileSync(path.join(cmd.cwd, "src", "text.ts"), content);
			execFileSync("git", ["add", "src/text.ts"], { cwd: cmd.cwd, env: cmd.env });
			execFileSync("git", ["commit", "-qm", msg], { cwd: cmd.cwd, env: cmd.env });
		}
		piEvents(cmd);
		return ok();
	};
	for (const pi of [committingPi("src/text.ts", "export const HIDDEN = 'test-key';\n"), messageOnly, removedLater]) {
		const f: Fake = { calls: [], pi };
		const { house, env, origin, logs } = setup(f);
		const b = queued(house);
		const out = await runBuild(b, env, never);
		assert.equal(out.state, "failed");
		assert.match(out.error!, /^refused: the change holds the model's key, so nothing was pushed/);
		assert.equal(pushes(f).length, 0, "no push");
		assert.equal(ran(f, "gh").length, 0, "no pull request");
		assert.throws(() => git(origin, "rev-parse", "--verify", `refs/heads/${out.branch}`), "the branch is not in the remote");
		const everything = [out.error, ...logs, JSON.stringify(readBuild(house, b.id)), ...delivered(house, "alex").map((m) => m.body), ...delivered(house, "builder").map((m) => m.body)].join("\n");
		assert.ok(!everything.includes("test-key"), "the key is in no notice, log or record");
	}
});

test("a branch without the key is pushed, whatever the key, and a key under 8 characters is not scanned for", async () => {
	for (const key of ["test-key", "short", undefined]) {
		const f: Fake = { calls: [], pi: committingPi("src/text.ts", "// nothing secret here\nexport const HIDDEN = 1;\n") };
		const { house, env } = setup(f);
		env.deps.key = () => key;
		env.deps.model = { ...MODEL(), keyless: key === undefined };
		const out = await runBuild(queued(house), env, never);
		assert.equal(out.state, "done", out.error);
		assert.equal(pushes(f).length, 1);
	}
	const f: Fake = { calls: [], pi: committingPi("src/text.ts", "export const HIDDEN = 'abc';\n") };
	const { house, env } = setup(f);
	env.deps.key = () => "abc";
	assert.equal((await runBuild(queued(house), env, never)).state, "done", "a key under 8 characters is not scanned for");
});

test("a configured model: its provider, its key in BOTS_MODEL_KEY and not the argv; keyless: apiKey none and no key at all", async () => {
	const configured = (over: Partial<BuildModel>): BuildModel => ({ ...MODEL(), ...over });
	for (const keyless of [false, true]) {
		const f: Fake = { calls: [] };
		const { house, env } = setup(f);
		env.deps.model = configured({ keyless, reasoning: false, contextWindow: 65_536, maxTokens: 8_192, compat: { supportsDeveloperRole: false, supportsStore: false } });
		env.deps.key = () => (keyless ? undefined : "test-key");
		const b = queued(house);
		let models = "";
		let settings = "";
		const run = env.deps.run;
		env.deps.run = async (cmd, signal) => {
			if (cmd.file.endsWith("/pi")) {
				models = fs.readFileSync(path.join(cmd.env.PI_CODING_AGENT_DIR, "models.json"), "utf8");
				settings = fs.readFileSync(path.join(cmd.env.PI_CODING_AGENT_DIR, "settings.json"), "utf8");
			}
			return run(cmd, signal);
		};
		const out = await runBuild(b, env, never);
		assert.equal(out.state, "done", out.error);
		const pi = f.calls.find((c) => c.file.endsWith("/pi"))!;
		assert.deepEqual(pi.args.slice(4, 8), ["--provider", "house", "--model", "m"]);
		assert.ok(!pi.args.join(" ").includes("test-key"));
		assert.ok(!("OMLX_API_KEY" in pi.env), "the other name is never set");
		const parsed = JSON.parse(models);
		assert.equal(parsed.providers.house.apiKey, keyless ? "none" : "$BOTS_MODEL_KEY");
		assert.equal(parsed.providers.house.models[0].reasoning, false);
		assert.equal(parsed.providers.house.models[0].contextWindow, 65_536);
		assert.equal(JSON.parse(settings).defaultProvider, "house");
		if (keyless) assert.ok(!("BOTS_MODEL_KEY" in pi.env), "no key, none passed");
		else assert.equal(pi.env.BOTS_MODEL_KEY, "test-key");
	}
});

test("with no model configured a build fails in its first phase, naming nothing else", async () => {
	const f: Fake = { calls: [] };
	const { house, env } = setup(f);
	env.deps.model = undefined;
	const out = await runBuild(queued(house), env, never);
	assert.equal(out.state, "failed");
	assert.match(out.error!, /no model is configured \(bots\.yaml model\)/);
	assert.equal(f.calls.filter((c) => c.file.endsWith("/pi")).length, 0, "the agent never ran");
});

test("a keyed model with no key fails with the model's own words", async () => {
	const f: Fake = { calls: [] };
	const { house, env } = setup(f);
	env.deps.model = MODEL();
	env.deps.key = () => undefined;
	const out = await runBuild(queued(house), env, never);
	assert.match(out.error!, /no model key \(the model's key_file in ~\/\.config\/bots is missing or empty\)/);
});

// The key never leaves a build as text: not in the agent's summary, a failure tail, a check tail, a pull request, or a branch scan that could not look.
const KEY = "test-key";
const holdsKey = (house: House, out: Build, logs: string[]) =>
	[out.error, out.summary, JSON.stringify(readBuild(house, out.id)), ...logs, ...delivered(house, "alex").map((m) => m.body), ...delivered(house, "builder").map((m) => m.body)].join("\n").includes(KEY);

test("redact: a key of 8 or more characters becomes [model key], everywhere in the text; a shorter or missing key leaves it", () => {
	assert.equal(redact(`a ${KEY} b ${KEY}`, KEY), "a [model key] b [model key]");
	assert.equal(redact("a abc b", "abc"), "a abc b");
	assert.equal(redact("a abc b", undefined), "a abc b");
});

test("a coding agent that prints the key and fails: the key is in no error, log, notice or record, even cut at the tail's edge", async () => {
	for (const out of [`env: BOTS_MODEL_KEY=${KEY}\nit failed`, KEY + "B".repeat(1020)]) {
		const f: Fake = { calls: [], pi: () => ({ ...ok(out), code: 1 }) };
		const { house, env, logs } = setup(f);
		const done = await runBuild(queued(house), env, never);
		assert.equal(done.state, "failed");
		assert.match(done.error!, /^the coding agent exited with 1: /);
		assert.match(done.error!, /\[model key\]|key\]B/, "the key is cut out before the tail is cut");
		assert.ok(!done.error!.includes("-keyB") && !holdsKey(house, done, logs), "no key, whole or cut");
	}
});

test("a coding agent whose summary holds the key: the summary is saved and sent to the pull request without it", async () => {
	const f: Fake = { calls: [], pi: (cmd) => { committingPi()(cmd); piEvents(cmd, `Done. I read ${KEY} from the environment.`); return ok(); }, typecheckOut: `tsc used ${KEY}` };
	const { house, env, logs } = setup(f);
	const out = await runBuild(queued(house), env, never);
	assert.equal(out.state, "done", out.error);
	assert.match(out.summary!, /I read \[model key\] from the environment/);
	assert.match(out.checks!.typecheck.tail, /tsc used \[model key\]/);
	const create = ran(f, "gh", "create")[0];
	assert.ok(!create.args.join("\n").includes(KEY), "the pull request body has no key");
	assert.match(create.args.join("\n"), /\[model key\]/);
	assert.ok(!holdsKey(house, out, logs));
});

test("a pull request whose title holds the key is refused before the push", async () => {
	const f: Fake = { calls: [] };
	const { house, env } = setup(f);
	const out = await runBuild(queued(house, { title: `Use ${KEY} here` }), env, never);
	assert.equal(out.state, "failed");
	assert.match(out.error!, /^refused: the pull request would hold the model's key/);
	assert.ok(!out.error!.includes(KEY));
	assert.equal(pushes(f).length, 0);
	assert.equal(ran(f, "gh").length, 0);
});

test("the scan fails closed: a model that needs a key whose key cannot be read at publish pushes nothing", async () => {
	const f: Fake = { calls: [] };
	const { house, env } = setup(f);
	let gone = false;
	env.deps.key = () => (gone ? undefined : KEY);
	const run = env.deps.run;
	env.deps.run = async (cmd, signal) => {
		const r = await run(cmd, signal);
		if (cmd.file.endsWith("/pi")) gone = true;
		return r;
	};
	const out = await runBuild(queued(house), env, never);
	assert.equal(out.state, "failed");
	assert.match(out.error!, /^the model's key could not be read to scan the branch, so nothing was pushed/);
	assert.equal(pushes(f).length, 0);
});

test("the scan's git ignores the owner's attributes file, textconv and external diff drivers", async () => {
	const f: Fake = { calls: [] };
	const { house, env } = setup(f);
	assert.equal((await runBuild(queued(house), env, never)).state, "done");
	const scan = f.calls.find((c) => c.file === "git" && c.args.includes("log") && c.args.includes("-p"))!;
	for (const flag of ["core.attributesFile=/dev/null", "--no-textconv", "--no-ext-diff"]) assert.ok(scan.args.includes(flag), flag);
});

test("pi's agent dir is written when the code phase starts, from the model as it is then", async () => {
	const f: Fake = { calls: [] };
	const { house, env } = setup(f);
	const b = queued(house);
	Object.defineProperty(env.deps, "model", { get: () => ({ ...MODEL(), id: b.phase === "prepare" ? "stale" : "fresh" }) });
	let models = "";
	const run = env.deps.run;
	env.deps.run = async (cmd, signal) => {
		if (cmd.file.endsWith("/pi")) models = fs.readFileSync(path.join(cmd.env.PI_CODING_AGENT_DIR, "models.json"), "utf8");
		return run(cmd, signal);
	};
	assert.equal((await runBuild(b, env, never)).state, "done");
	assert.equal(JSON.parse(models).providers.house.models[0].id, "fresh");
});

test("a change to systemd/ is refused as launchd/ is, and the build agent is told so; a Mac's other refusals are as they were", async () => {
	assert.deepEqual(forbidden(parseRaw(":000000 100644 0 c A\0systemd/bots.service\0:000000 100644 0 d A\0systemd\0:000000 100644 0 e A\0src/systemd/x.ts\0")), ["systemd/bots.service (systemd/ is off limits)", "systemd (systemd/ is off limits)"]);
	const f: Fake = { calls: [], pi: committingPi("systemd/bots.service", "[Service]\n") };
	const { house, env } = setup(f);
	const out = await runBuild(queued(house), env, never);
	assert.equal(out.state, "failed");
	assert.match(out.error!, /refused: the change touches systemd\/bots\.service/);
	assert.equal(f.calls.filter((c) => c.args.includes("push")).length, 0);
});

test("realDeps asks xcrun for git on a Mac only, and the real runner is not involved", () => {
	const never: Runner = async () => {
		throw new Error("not run");
	};
	assert.equal(realDeps(never, () => undefined, undefined, {}, "linux").git, undefined);
	assert.equal(realDeps(never, () => undefined, undefined, {}, "other").git, undefined);
});

test("the build log, which keeps pi's raw events and stderr, never holds the model key", async () => {
	const leaking = (cmd: Cmd): CmdResult => {
		const r = committingPi()(cmd);
		cmd.onLine?.(JSON.stringify({ type: "message_end", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "BOTS_MODEL_KEY=test-key" }], isError: false } }));
		cmd.onLine?.("plain stdout holding test-key");
		cmd.onErr?.("stderr holding test-key");
		return r;
	};
	const { house, env } = setup({ calls: [], pi: leaking });
	const b = queued(house);
	await runBuild(b, env, never);
	const log = fs.readFileSync(logPath(house, b.id), "utf8");
	assert.ok(log.includes("BOTS_MODEL_KEY=[model key]") && log.includes("stderr holding [model key]"), "the lines are there, with the key cut out");
	assert.ok(!log.includes("test-key"), "the key is not in the build log");
});

test("readBuilds with a cache: a done or failed build is not read again while its file is unchanged", () => {
	const house = makeHouse({});
	const base = { persona: "builder", run: "R", title: "t", brief: "b", created: new Date().toISOString(), priority: "message" as const };
	writeBuild(house, { ...base, id: "01KDONE0000000000000000001", state: "done" });
	writeBuild(house, { ...base, id: "01KQUEUED00000000000000001", state: "queued" });
	const cache: BuildCache = new Map();
	const first = readBuilds(house, cache);
	assert.deepEqual([...cache.keys()], ["01KDONE0000000000000000001.json"], "only the finished one is kept");
	const again = readBuilds(house, cache);
	assert.equal(again[0], first[0], "not read again");
	assert.notEqual(again[1], first[1], "a queued build is read every time");
	assert.deepEqual(again, readBuilds(house), "the same result as without a cache");
	// Rewritten (a longer file, so its stat differs): read again.
	writeBuild(house, { ...base, id: "01KDONE0000000000000000001", state: "running", title: "t, again" });
	assert.equal(readBuilds(house, cache)[0].state, "running");
	assert.equal(cache.size, 0);
	fs.rmSync(path.join(house.runsDir(), "builds", "01KDONE0000000000000000001.json"));
	assert.equal(readBuilds(house, cache).length, 1);
});

test("in a container: a standalone clone with Linux node_modules from the cache, pi behind the model proxy, its commits taken as a bundle, the checks with no network, then the push", { skip: BUILD_MAC_ONLY }, async () => {
	const f: Fake = { calls: [] };
	const { house, env, origin } = setup(f);
	// A fake pi package: node runs its "bundle", which commits and prints pi's events, as the real one would in the container.
	const pkg = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-pipkg-"));
	const cli = path.join(pkg, "dist", "bundle", "cli.js");
	fs.mkdirSync(path.dirname(cli), { recursive: true });
	fs.writeFileSync(
		cli,
		`const fs = require("fs"); const cp = require("child_process");
		const prompt = fs.readFileSync(0, "utf8");
		fs.writeFileSync("src/text.ts", "// HIDDEN: characters that disguise text.\\nexport const HIDDEN = 1;\\n");
		cp.execFileSync("git", ["add", "src/text.ts"]); cp.execFileSync("git", ["commit", "-qm", "docs: explain HIDDEN"]);
		console.log(JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: prompt.slice(0, 40) }] } }));
		console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Explained HIDDEN; " + process.env.HTTPS_PROXY + " " + process.env.PI_OFFLINE } ] } }));`,
	);
	env.deps.pi = cli;
	const steps: BoxStep[] = [];
	env.deps.box = {
		ready: () => true,
		step: async (st) => {
			steps.push(st);
			if (st.command.startsWith("npm ci")) {
				fs.mkdirSync(path.join(st.cwd, "node_modules", "linux-dep"), { recursive: true });
				return { stdout: "added 1 package", stderr: "", exit_code: 0, timed_out: false };
			}
			if (st.command.includes("typecheck")) return { stdout: "tsc ok", stderr: "", exit_code: 0, timed_out: false };
			if (st.command.startsWith("npm test")) return { stdout: "ℹ pass 3\nℹ fail 0", stderr: "", exit_code: 0, timed_out: false };
			// The coding agent's step runs for real on this Mac, in its folder, with exactly the environment the container would get.
			const r = spawnSync("/bin/sh", ["-c", st.command], { cwd: st.cwd, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", ...st.env }, encoding: "utf8" });
			return { stdout: r.stdout, stderr: r.stderr, exit_code: r.status, timed_out: false };
		},
	};
	const b = await runBuild(queued(house), env, never);
	assert.equal(b.state, "done", b.error);
	assert.equal(b.place, "container");
	assert.equal(b.commits, 1);
	assert.match(b.summary ?? "", /^Explained HIDDEN; http:\/\/127\.0\.0\.1:3129 1$/, "pi's traffic goes to the guest's connection leg");
	const [ci, code, typecheck, test] = steps;
	assert.deepEqual([ci.hosts, code.hosts, typecheck.hosts, test.hosts], [["registry.npmjs.org"], [], [], []], "npm ci reaches the registry; the agent only its model proxy; the checks nothing");
	assert.match(code.upstream ?? "", /^127\.0\.0\.1:\d+$/);
	assert.equal(code.env.BOTS_MODEL_KEY, "test-key");
	assert.deepEqual(code.mounts.map((m) => m.rw), [true, false], "its folder, and pi's package read-only");
	assert.equal(code.mounts[1].path, pkg.startsWith("/private") ? pkg : fs.realpathSync(pkg));
	assert.ok(!typecheck.env.BOTS_MODEL_KEY && !test.env.BOTS_MODEL_KEY, "no key in the checks");
	// The check's clone took node_modules from the cache: one npm ci in all.
	assert.equal(steps.filter((s) => s.command.startsWith("npm ci")).length, 1);
	assert.ok(fs.existsSync(path.join(places(house, b.id).modules)), "the Linux node_modules are kept");
	assert.ok(!fs.existsSync(places(house, b.id).box), "the build's folder is removed");
	// The branch went out with the agent's commit, by hash.
	assert.equal(git(origin, "log", "-1", "--format=%s", b.branch!).trim(), "docs: explain HIDDEN");
	// No git of this Mac ran in the folder the agent wrote, after it wrote there.
	const src = path.join(places(house, b.id).box, "src");
	const afterPi = f.calls.findIndex((c) => c.file === "git" && c.args.includes("fetch") && c.args.some((a) => a.endsWith("out.bundle")));
	assert.ok(afterPi > 0, "the commits came as a bundle");
	assert.ok(!f.calls.slice(afterPi).some((c) => c.cwd.startsWith(src) || c.args.some((a) => a.startsWith(src))), "nothing ran in src/ after the agent");
	fs.rmSync(pkg, { recursive: true, force: true });
});

test("a build taken while the container system is not ready runs in this Mac's sandbox, and says so", async () => {
	const f: Fake = { calls: [] };
	const { house, env } = setup(f);
	env.deps.box = { ready: () => false, step: async () => assert.fail("no container step") };
	const b = await runBuild(queued(house), env, never);
	assert.equal(b.place, "mac");
	assert.equal(b.state, "done", b.error);
});
