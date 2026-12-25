// Builds: a persona with the opt-in tool `build` asks for a change to the bots' own code. The runtime (trusted code)
// runs a coding agent (`pi`, on the same local model) inside a sandbox on a fresh branch, checks the result, pushes the
// branch and opens a pull request. It never merges: the owner merges on GitHub. The agent holds no GitHub token and has no
// network but the model.
//
// A build is a file, runs/builds/<id>.json, written queued by the tool. The runtime takes one at a time, in a slot of
// the shared concurrency, through five phases recorded in the file: prepare, code, check, publish, report. A phase that
// was cut off (a restart) is never repeated blindly: prepare, code and check fail the build with a notice; publish and
// report are idempotent (the push and the pull request go by branch name, the messages by id) and run again.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as dns } from "node:dns";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatDuration, type Config } from "./config.ts";
import type { House } from "./house.ts";
import { writeAtomic } from "./fsx.ts";
import { host, type Os } from "./platform.ts";
import type { Priority } from "./queue.ts";
import { localIso, writeRecord, type RunRecord } from "./records.ts";
import type { Cmd, CmdResult, Policy, Runner } from "./sandbox.ts";
import { escapeControls, quote, truncateBytes } from "./text.ts";
import type { Part, TxMessage } from "./transcript.ts";
import { type Owner } from "./owner.ts";
import { modelEnv, sh, startModelProxy, type BoxStep, type BuildBox } from "./build-box.ts";
import type { ShellResult } from "./tools/shell.ts";
import { useOfPiEvent, type Use } from "./spend.ts";

export const MAX_TITLE = 80;
export const MAX_BRIEF = 8 * 1024;
export const PHASES = ["prepare", "code", "check", "publish", "report"] as const;
export type Phase = (typeof PHASES)[number];
export type BuildState = "queued" | "running" | "done" | "failed";
export type Check = { ok: boolean; tail: string };

export type Build = {
	id: string;
	persona: string;
	/** The run that asked. */
	run: string;
	/** What the run that asked was when it asked: who started it and whether it was trusted or had read outside text or a web page. Missing on a build from before it. */
	asked?: BuildAsked;
	title: string;
	brief: string;
	state: BuildState;
	created: string;
	priority?: Priority;
	started?: string;
	ended?: string;
	/** The phase running, or the last one begun. */
	phase?: Phase;
	phases?: Partial<Record<Phase, { started: string; ended?: string }>>;
	/** Where the coding agent and the checks run: a throwaway container when the container system was ready at the start (src/build-box.ts), else this Mac's sandbox. Kept for a resume. */
	place?: "container" | "mac";
	/** Where the branch is pushed: build_repo, else the live checkout's origin. */
	repo?: string;
	branch?: string;
	/** origin/main when the build began; the diff and the commit count are taken against it. */
	base?: string;
	/** The branch's commit that was checked and pushed. */
	head?: string;
	commits?: number;
	/** The coding agent's last message. */
	summary?: string;
	checks?: { typecheck: Check; test: Check };
	stat?: string;
	/** The pull request's URL. */
	pr?: string;
	draft?: boolean;
	/** Where the branch was pushed; the report names it when no pull request came of it. */
	pushed?: string;
	/** Paths in the diff that force a draft: the install and compile inputs, and deleted tests. */
	sensitive?: string[];
	/** Paths in the diff the checks read: a pass is the agent's own word for those. */
	checkFiles?: string[];
	timedOut?: boolean;
	error?: string;
};

export type BuildAsked = { from: string; via?: string; trusted: boolean; tainted: boolean; browsed: boolean };

/** Why the run that asked forces a draft: it was not trusted, or it read outside text or a web page. None for a trusted, clean run. */
export function askedFlags(b: Build): string[] {
	const a = b.asked;
	if (!a) return ["what started it is not on record"];
	return [a.trusted ? undefined : "it was not trusted", a.tainted ? "it read outside text" : undefined, a.browsed ? "it opened a web page" : undefined].filter((x): x is string => !!x);
}

/** The model as a build's coding agent gets it: its own models.json entry, and the environment variable its key comes in. */
export type BuildModel = {
	/** The API pi's own config names for the model: an OpenAI-compatible server's, or a hosted provider's (Anthropic). */
	api?: "openai-completions" | "anthropic-messages" | "openai-responses";
	/** The model is a sign-in (ChatGPT plan), which is not handed to a build's coding agent. */
	signIn?: boolean;
	provider: string;
	id: string;
	baseUrl: string;
	keyEnv: "BOTS_MODEL_KEY";
	/** The server takes no key: the agent's config says so and no key is passed. */
	keyless: boolean;
	reasoning: boolean;
	contextWindow: number;
	maxTokens: number;
	compat: Record<string, unknown>;
};

/** What a build runs with: the processes, and where the live checkout, pi, node and the model are. */
export type BuildDeps = {
	run: Runner;
	/** The live checkout: its origin is the default repo, and its node_modules is copied when the lock file matches. */
	live: string;
	pi: string;
	/** The node install the sandbox may read: node, npm and pi live in it. */
	nodePrefix: string;
	/** The owner's home, closed to the sandbox. */
	home: string;
	key(): string | undefined;
	/** Undefined when no model is configured: a build then fails in its first phase. */
	model: BuildModel | undefined;
	lookup(host: string): Promise<string[]>;
	/** The environment of the trusted commands (git push and gh use the owner's credentials). */
	env: Record<string, string>;
	/** A git binary that works in the sandbox (not xcrun's /usr/bin/git shim); undefined to use PATH's. */
	git?: string;
	/** The container system, for a build that runs there (src/build-box.ts); absent, every build runs in this Mac's sandbox. */
	box?: BuildBox;
};

export type BuildEnv = {
	house: House;
	config: Config;
	deps: BuildDeps;
	log(line: string): void;
	now(): number;
	/** A notice to alex, once by its id. */
	notice(text: string, id: string, about?: string): void;
	/** A message from bots to a persona, once by its id. */
	tell(who: string, text: string, id: string, kind: string): void;
	exists(persona: string): boolean;
	/** The build's run record was written (running or final). */
	recorded?(rec: RunRecord): void;
	/** One of the coding agent's model calls ended, with what it used (from pi's log): counted against the spend caps (src/spend.ts). */
	spent?(use: Use): void;
};

export const buildsDir = (house: House) => path.join(house.runsDir(), "builds");
export const logPath = (house: House, id: string) => path.join(buildsDir(house), `${id}.log`);

/** Builds read as done or failed, by file name and the file's stat: while the file is unchanged it is not read again (the sweep's, every 2 s). */
/**
 * The build a new one waits behind, the oldest open one: queued or running, and not passed over. `passedOver` is the runtime's
 * (given up on until a restart after its takes threw, or its persona paused by the owner). The build tool refuses while there is
 * one and the sweep starts it, so the two never disagree about what blocks.
 */
export function openBuild(builds: Build[], passedOver: (b: Build) => boolean): Build | undefined {
	return builds.filter((b) => (b.state === "queued" || b.state === "running") && !passedOver(b)).sort((a, b) => (a.id < b.id ? -1 : 1))[0];
}

export type BuildCache = Map<string, { stamp: string; build: Build }>;

export function readBuilds(house: House, cache?: BuildCache): Build[] {
	let names: string[] = [];
	try {
		names = fs.readdirSync(buildsDir(house)).sort();
	} catch {
		return [];
	}
	const out: Build[] = [];
	const live = new Set<string>();
	for (const n of names) {
		if (n.startsWith(".") || !n.endsWith(".json")) continue;
		const file = path.join(buildsDir(house), n);
		let stamp: string | undefined;
		if (cache) {
			try {
				const st = fs.statSync(file);
				stamp = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
			} catch {}
			const hit = cache.get(n);
			if (hit && stamp !== undefined && hit.stamp === stamp) {
				live.add(n);
				out.push(hit.build);
				continue;
			}
			cache.delete(n);
		}
		try {
			const b = JSON.parse(fs.readFileSync(file, "utf8")) as Build;
			if (b && typeof b.id === "string" && `${b.id}.json` === n) {
				out.push(b);
				if (cache && stamp !== undefined && (b.state === "done" || b.state === "failed")) {
					cache.set(n, { stamp, build: b });
					live.add(n);
				}
			}
		} catch {}
	}
	if (cache) for (const n of [...cache.keys()]) if (!live.has(n)) cache.delete(n);
	return out;
}
export const readBuild = (house: House, id: string) => readBuilds(house).find((b) => b.id === id);
export const writeBuild = (house: House, b: Build) => writeAtomic(path.join(buildsDir(house), `${b.id}.json`), `${JSON.stringify(b, null, 2)}\n`);

/** Where a build works: the mirror clone (kept), the worktree and its scratch (removed after), srt's settings. */
export function places(house: House, id: string) {
	const root = path.join(house.root, "builds");
	const repo = path.join(root, "repo");
	return { root, repo, gitDir: path.join(repo, ".git"), wt: path.join(root, id), scratch: path.join(root, `${id}.tmp`), settings: path.join(root, ".srt"), box: path.join(root, `${id}.box`), modules: path.join(root, "linux-modules") };
}

/** `add-a-comment`: the title's words, a-z0-9, at most 40 characters. */
export function slug(title: string): string {
	const s = title
		.normalize("NFKD")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40)
		.replace(/-+$/, "");
	return s || "change";
}

/** A local path (or file:// URL): pushed to, but no pull request. */
export const isLocalRepo = (repo: string) => repo.startsWith("/") || repo.startsWith("file://");

/** owner/repo of a GitHub URL (https or ssh), else undefined. */
export function githubRepo(url: string): string | undefined {
	const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url);
	return m ? `${m[1]}/${m[2]}` : undefined;
}

/** One entry of `git diff --raw -z`. */
export type DiffEntry = { oldMode: string; newMode: string; status: string; path: string };

export function parseRaw(raw: string): DiffEntry[] {
	const parts = raw.split("\0");
	const out: DiffEntry[] = [];
	for (let i = 0; i + 1 < parts.length; i += 2) {
		const m = /^:(\d{6}) (\d{6}) \S+ \S+ (\S+)$/.exec(parts[i].trim());
		if (!m) break;
		out.push({ oldMode: m[1], newMode: m[2], status: m[3], path: parts[i + 1] });
	}
	return out;
}

/**
 * What a tool runs or loads by itself in a checkout, before anyone merges: agent and editor settings with hooks or servers (Claude Code,
 * Cursor, VS Code, Zed, JetBrains, dev containers), git hook folders, and direnv and mise files. Any segment of the path, case folded, since
 * this Mac's disk is case-insensitive.
 */
const RUNS_ON_CHECKOUT = new Set([".claude", ".mcp.json", ".cursor", ".vscode", ".zed", ".idea", ".devcontainer", ".githooks", ".husky", ".envrc", ".mise.toml", "mise.toml"]);

/** A path's part as a Mac's disk compares it: case and compatibility forms folded (`ſystemd` is systemd there), characters nobody sees left out. */
const fold = (s: string) => s.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").toLowerCase();

/** Why a change is refused: it touches .github/, launchd/, systemd/ or a file a tool runs on checkout, adds a symlink or a submodule, or names a path outside. */
export function forbidden(entries: DiffEntry[]): string[] {
	const out: string[] = [];
	for (const e of entries) {
		const p = e.path;
		const segs = p.split("/");
		const runs = segs.find((x) => RUNS_ON_CHECKOUT.has(fold(x)));
		if (p.startsWith("/") || segs.includes("..") || segs.some((x) => fold(x) === ".git")) out.push(`${p} (outside the repo)`);
		else if (fold(segs[0]) === ".github") out.push(`${p} (.github/ is off limits)`);
		else if (fold(segs[0]) === "launchd") out.push(`${p} (launchd/ is off limits)`);
		else if (fold(segs[0]) === "systemd") out.push(`${p} (systemd/ is off limits)`);
		else if (runs) out.push(`${p} (${runs} runs on checkout)`);
		else if (e.newMode === "120000") out.push(`${p} (a symlink)`);
		else if (e.newMode === "160000") out.push(`${p} (a submodule)`);
	}
	return out;
}

const isTest = (p: string) => p.startsWith("test/");
const SENSITIVE_FILES = new Set(["package.json", "package-lock.json", "tsconfig.json"]);

/** What forces a draft and the first-line warning: what npm and tsc trust, what the installer and the app build run, and a test taken away. */
export function sensitive(entries: DiffEntry[]): string[] {
	const out: string[] = [];
	for (const e of entries) {
		const p = fold(e.path);
		if (SENSITIVE_FILES.has(p) || p.split("/").at(-1) === ".npmrc" || p.startsWith("install/") || p === "mac/build.sh") out.push(e.path);
		else if (isTest(e.path) && e.status === "D") out.push(`${e.path} (deleted)`);
	}
	return out;
}

/** The diff's paths the checks themselves read, marked on the check lines of the pull request. */
export function checkInputs(entries: DiffEntry[]): string[] {
	return entries.map((e) => e.path).filter((p) => p === "package.json" || p === "tsconfig.json" || isTest(p) || p.startsWith("scripts/"));
}

/** What the coding agent is told before the brief. */
export function agentPrompt(b: Build, branch: string, owner: Owner): string {
	return [
		`You are changing the code of bots-pi, the runtime of ${owner.name}'s bots house, in a git worktree on the branch ${branch}. ${b.persona} asked for the change in the brief below.`,
		"",
		"How to work:",
		"- Read AGENTS.md, README.md, the docs/ file for the area (docs/README.md lists them) and docs/known-issues.md first, then the code you touch. Match its conventions: TypeScript on Node 24, tabs, comments that say why.",
		"- Make the smallest change that does what the brief asks. Nothing else.",
		"- Put tests alongside the code in test/*.test.ts (node --test), like the tests next to them.",
		"- Run `npm run typecheck && npm test` and fix what fails before you finish.",
		"- Commit with explicit paths (`git add <path>...`, never `git add -A` or `git add .`), one logical change per commit, with conventional messages (feat:, fix:, test:, docs:, refactor:). Never amend, never --no-verify.",
		"- Never touch .github/, launchd/, systemd/, .claude/, .mcp.json, editor settings (.vscode/, .cursor/, .idea/, .zed/, .devcontainer/), git hook folders or .envrc: a change there is refused.",
		"- You have no network but the model and this machine's local ports (the tests need them), no GitHub and nothing outside this worktree. Do not push: the runtime checks your commits and opens the pull request.",
		"- If the brief cannot be done, or not safely, stop without committing and say why.",
		"- End with a short summary: what you changed, in which files, how you tested it, what is left open.",
		"",
		`## Brief: ${escapeControls(b.title)}`,
		"",
		quote(b.brief),
		"",
	].join("\n");
}

/** The body's first line: who asked, in which run, who started that run and what it was. */
export function askedLine(b: Build): string {
	const a = b.asked;
	const who = `${b.persona} asked for this build (${b.id}) in run ${b.run}`;
	if (!a) return `${who}; what started that run is not on record.`;
	const by = `${escapeControls(a.from)}${a.via ? ` (${escapeControls(a.via)})` : ""}`;
	return `${who}, started by ${by}: ${a.trusted ? "trusted" : "not trusted"}, ${a.tainted ? "read outside text" : "read nothing from outside"}, ${a.browsed ? "opened a web page" : "opened no web page"}.`;
}

/** The pull request's body: who asked and why, what the agent says, the checks, the diff's stat. */
export function prBody(b: Build): string {
	const c = b.checks;
	const warning = b.sensitive?.length ? [`Warning: this draft touches ${b.sensitive.map(escapeControls).join(", ")}. Read those paths before anything else.`, ""] : [];
	const marked = b.checkFiles?.length ? ` (agent-modified: ${b.checkFiles.map(escapeControls).join(", ")})` : "";
	const out = [askedLine(b), "", ...warning, "## Brief", "", quote(b.brief), "", "## What the coding agent says", ""];
	out.push(b.summary?.trim() ? quote(truncateBytes(b.summary.trim(), 16 * 1024)) : "(It wrote no summary.)", "");
	out.push("## Checks", "");
	if (!c) out.push("Not run.");
	else {
		out.push(`- npm run typecheck: ${c.typecheck.ok ? "pass" : "fail"}${marked}`, `- npm test: ${c.test.ok ? "pass" : "fail"}${marked}`);
		for (const [name, r] of [
			["typecheck", c.typecheck],
			["test", c.test],
		] as const)
			if (r.tail.trim()) out.push("", `The end of ${name}'s output:`, "", "```", escapeControls(r.tail.trimEnd()).replace(/```/g, "'''"), "```");
	}
	out.push("", "## Diff", "", "```", (b.stat ?? "").trimEnd(), "```", "", "Built by the bots on the local model; review before merging.", "");
	return out.join("\n");
}

const passFail = (b: Build) => (b.checks ? `typecheck ${b.checks.typecheck.ok ? "passes" : "fails"}, tests ${b.checks.test.ok ? "pass" : "fail"}` : "no checks ran");

const draftWhy = (b: Build) =>
	[
		b.checks && !(b.checks.typecheck.ok && b.checks.test.ok) ? "the checks failed" : undefined,
		b.sensitive?.length ? `it touches ${b.sensitive.map(escapeControls).join(", ")}` : undefined,
		askedFlags(b).length ? `the run that asked: ${askedFlags(b).join(", ")}` : undefined,
	]
		.filter(Boolean)
		.join(" and ");

/** The report: to the persona that asked, and as a notice to alex. */
export function reportText(b: Build, forOwner: boolean, owner: Owner): string {
	const head = `Build ${b.id} "${escapeControls(b.title)}"${forOwner ? ` for ${b.persona}` : ""}`;
	if (b.state === "failed") return `${head} failed: ${escapeControls(b.error ?? "unknown error")}.${b.pr ? ` Pull request: ${b.pr}.` : b.pushed ? ` The branch ${b.branch} (${b.head}) is pushed to ${b.pushed}; no pull request was opened.` : ""} Nothing changed in the running bots.\n`;
	const where = b.pr
		? `Pull request${b.draft ? ` (draft, ${draftWhy(b)})` : ""}: ${b.pr}`
		: `The branch ${b.branch} is pushed to ${b.pushed ?? b.repo}; no pull request was opened (the repo is not on GitHub)`;
	const tail = forOwner ? "Review it before merging." : `It is not live until ${owner.name} reviews and merges it; do not say it is.`;
	return `${head} is ready. ${where}. Checks: ${passFail(b)}. ${tail}\n`;
}

/** The run record of a build: in the runs list like a worker's, persona `build:<id>`. */
export function buildRecord(b: Build, house: string): RunRecord {
	const started = Date.parse(b.started ?? b.created);
	const ended = b.ended ? Date.parse(b.ended) : undefined;
	const status = b.state === "done" ? "succeeded" : b.state === "failed" ? (b.timedOut ? "timeout" : "failed") : "running";
	const summary = b.state === "done" ? (b.pr ? `Pull request ${b.pr} (${passFail(b)})` : `Pushed ${b.branch} (${passFail(b)})`) : null;
	return {
		id: b.id,
		persona: `build:${b.id}`,
		triggers: ["build"],
		priority: b.priority ?? "message",
		session_id: null,
		prompt_id: null,
		prompt_time: started,
		prompt_sent: true,
		location: house,
		status,
		started: localIso(started),
		deadline: localIso(started),
		paused_since: null,
		approvals: {},
		ended: ended === undefined ? null : localIso(ended),
		duration_ms: ended === undefined ? null : ended - started,
		consumed: [],
		outcome: status === "running" ? null : status,
		summary,
		tokens: null,
		error: b.state === "failed" ? (b.error ?? null) : null,
		build: { id: b.id, persona: b.persona, title: b.title, brief: b.brief, branch: b.branch ?? null, pr: b.pr ?? null, draft: !!b.draft, checks: b.checks ? b.checks.typecheck.ok && b.checks.test.ok : null, phase: b.phase ?? null },
		runtime: "pi",
	};
}

class Aborted extends Error {}
class Failed extends Error {}

/** The model's key, cut out of a text that is saved, told or logged: a key of at least 8 characters becomes [model key]. */
export function redact(text: string, key: string | undefined): string {
	return key && key.length >= 8 ? text.replaceAll(key, "[model key]") : text;
}

/** The last `max` bytes of a command's output. */
const tail = (s: string, max = 4096) => {
	const lines = s.trimEnd().split("\n").slice(-40).join("\n");
	return Buffer.byteLength(lines) <= max ? lines : lines.slice(-max);
};

/** The log's cap: pi's stream, its deltas left out. */
const LOG_BYTES = 8 * 1024 * 1024;
const SKIP_EVENTS = new Set(["message_update", "tool_execution_update"]);

/**
 * Runs (or resumes) one build to its end: phases in order, each recorded before and after, then the worktree is
 * removed. Returns early, leaving the file as it is, when `signal` aborts (the runtime is stopping).
 */
export async function runBuild(b: Build, env: BuildEnv, signal: AbortSignal): Promise<Build> {
	const { house, deps } = env;
	const at = places(house, b.id);
	const iso = () => new Date(env.now()).toISOString();
	const save = () => writeBuild(house, b);
	const record = () => {
		const rec = buildRecord(b, house.root);
		writeRecord(house.runsDir(), rec);
		env.recorded?.(rec);
	};
	const fail = (why: string) => {
		b.state = "failed";
		b.error ??= why;
		save();
	};
	const exec = async (cmd: Cmd, what: string): Promise<CmdResult> => {
		if (signal.aborted) throw new Aborted();
		const r = await deps.run(cmd, signal);
		if (r.aborted || signal.aborted) throw new Aborted();
		if (r.timedOut) throw new Failed(`${what} timed out after ${formatDuration(cmd.timeoutMs)}`);
		return r;
	};
	/** A command that must succeed; its stdout (and stderr) when it does. */
	const must = async (cmd: Cmd, what: string): Promise<string> => {
		const r = await exec(cmd, what);
		if (r.code !== 0) throw new Failed(`${what} failed (exit ${r.code}): ${escapeControls(tail(scrub(r.out), 1024))}`);
		return r.out;
	};
	/** A text with the model's key cut out, for anything saved, told or logged. */
	const scrub = (text: string) => redact(text, deps.key());
	/** What a model call of the coding agent used, from one event of its log. */
	const spent = (ev: Record<string, unknown> | undefined) => {
		const use = ev && useOfPiEvent(ev);
		if (use) env.spent?.(use);
	};
	const trusted = { ...deps.env, GIT_TERMINAL_PROMPT: "0" };
	// Trusted git never runs a hook or an fsmonitor the sandboxed agent could have planted.
	const git = (args: string[], what: string, cwd = at.root, timeoutMs = 5 * 60_000) =>
		must({ file: "git", args: ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], cwd, env: trusted, timeoutMs }, what);

	if (b.state === "queued") {
		b.state = "running";
		b.started = iso();
		save();
	}
	record();
	env.log(`EVENT build ${b.id} ${b.state}${b.phase ? ` at ${b.phase}` : ""}`);

	// ---- in a container (src/build-box.ts) ----

	/** One step in a throwaway container; a step the container did not run, or one that timed out, fails the build. */
	const step = async (st: Omit<BoxStep, "signal">, what: string): Promise<ShellResult> => {
		if (signal.aborted) throw new Aborted();
		const r = await deps.box!.step({ ...st, signal });
		if (signal.aborted) throw new Aborted();
		if (r.timed_out) throw new Failed(`${what} timed out after ${formatDuration(st.ms)}`);
		if (r.exit_code === null && r.stderr.startsWith("Not run:")) throw new Failed(`${what} did not run: ${escapeControls(r.stderr.slice(9, 600))}`);
		return r;
	};
	/** The environment of a step: a home and temp folder in the guest's tmpfs, the agent's git identity, nothing of the runtime's. */
	const boxEnv = (): Record<string, string> => ({
		// A home in the build's own folder, as on the Mac: the suite reads paths under /tmp as the scratch space they are.
		HOME: path.join(at.box, "home"),
		LANG: "C.UTF-8",
		TERM: "dumb",
		GIT_AUTHOR_NAME: "bots builder",
		GIT_AUTHOR_EMAIL: "bots-builder@localhost",
		GIT_COMMITTER_NAME: "bots builder",
		GIT_COMMITTER_EMAIL: "bots-builder@localhost",
		npm_config_update_notifier: "false",
		BOTS_BUILD: b.id,
	});
	/** A fresh standalone clone of `rev` from the mirror at `dir`, made by this Mac, with Linux node_modules from the cache (made once per lock file). */
	const boxClone = async (dir: string, rev: string) => {
		fs.rmSync(dir, { recursive: true, force: true });
		await git(["clone", "--quiet", "--no-hardlinks", "--no-checkout", at.repo, dir], "cloning for the container");
		await git(["-C", dir, "checkout", "--quiet", "--detach", rev], "checking out for the container");
		let lock: string | undefined;
		try {
			lock = fs.readFileSync(path.join(dir, "package-lock.json"), "utf8");
		} catch {}
		if (!lock) return;
		const cache = path.join(at.modules, createHash("sha256").update(lock).digest("hex").slice(0, 16));
		if (!fs.existsSync(path.join(cache, "node_modules"))) {
			// npm ci from the lock file of a commit of the mirror's origin/main, with no install scripts, reaching only the npm registry.
			const r = await step({ mounts: [{ path: at.box, rw: true }], cwd: dir, command: "npm ci --ignore-scripts --no-audit --no-fund 2>&1", env: boxEnv(), hosts: ["registry.npmjs.org"], ms: 15 * 60_000 }, "npm ci in the container");
			if (r.exit_code !== 0) throw new Failed(`npm ci in the container failed (exit ${r.exit_code}): ${escapeControls(tail(r.stdout, 1024))}`);
			const part = `${cache}.part-${process.pid}`;
			fs.rmSync(part, { recursive: true, force: true });
			fs.mkdirSync(part, { recursive: true });
			await must({ file: "/bin/cp", args: ["-cR", path.join(dir, "node_modules"), path.join(part, "node_modules")], cwd: at.root, env: trusted, timeoutMs: 10 * 60_000 }, "keeping node_modules");
			fs.rmSync(cache, { recursive: true, force: true });
			fs.renameSync(part, cache);
			return;
		}
		await must({ file: "/bin/cp", args: ["-cR", path.join(cache, "node_modules"), path.join(dir, "node_modules")], cwd: at.root, env: trusted, timeoutMs: 10 * 60_000 }, "copying node_modules");
	};
	const prepareBox = async () => {
		await git(["-C", at.repo, "branch", "--quiet", "--force", b.branch!, b.base!], "making the branch");
		fs.rmSync(at.box, { recursive: true, force: true });
		fs.mkdirSync(path.join(at.box, "home"), { recursive: true });
		await boxClone(path.join(at.box, "src"), b.base!);
		if (!deps.model) throw new Failed("no model is configured (bots.yaml model)");
	};
	const codeBox = async (m: BuildModel, key: string | undefined) => {
		const agentDir = path.join(at.box, "pi-agent");
		writeAgentDir(agentDir, m);
		fs.writeFileSync(path.join(at.box, "prompt.txt"), agentPrompt(b, b.branch!, house.owner));
		for (const f of ["pi.jsonl", "pi.err", "out.bundle"]) fs.rmSync(path.join(at.box, f), { force: true });
		// pi's own package, read-only: its CLI is a bundle that node runs (its native parts carry Linux builds).
		const cli = fs.realpathSync(deps.pi);
		const pkg = path.dirname(path.dirname(path.dirname(cli)));
		const proxy = await startModelProxy(m.baseUrl, deps.lookup);
		const log = new BuildLog(logPath(house, b.id), scrub);
		let summary: string | undefined;
		let offset = 0;
		let rest = "";
		// pi's events go to a file the container writes; this Mac reads what is new, so the transcript is live as on the Mac.
		const drain = () => {
			let fd: number | undefined;
			try {
				fd = fs.openSync(path.join(at.box, "pi.jsonl"), "r");
				const size = fs.fstatSync(fd).size;
				if (size <= offset) return;
				const buf = Buffer.alloc(Math.min(size - offset, 4 * 1024 * 1024));
				const n = fs.readSync(fd, buf, 0, buf.length, offset);
				offset += n;
				const lines = (rest + buf.subarray(0, n).toString("utf8")).split("\n");
				rest = lines.pop() ?? "";
				for (const line of lines) {
					if (!line.trim()) continue;
					const ev = log.event(line);
					const text = ev && finalText(ev);
					if (text) summary = text;
					spent(ev);
				}
			} catch {
			} finally {
				if (fd !== undefined) fs.closeSync(fd);
			}
		};
		const poll = setInterval(drain, 1000);
		let r: ShellResult;
		try {
			r = await step(
				{
					mounts: [
						{ path: at.box, rw: true },
						{ path: pkg, rw: false },
					],
					cwd: path.join(at.box, "src"),
					command: `node ${sh(cli)} ${piArgs(m.provider, m.id).map(sh).join(" ")} < ../prompt.txt > ../pi.jsonl 2> ../pi.err; s=$?; git bundle create ../out.bundle ${sh(`${b.base}..HEAD`)} >/dev/null 2>&1; exit $s`,
					env: { ...boxEnv(), ...modelEnv(), PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_TELEMETRY: "0", ...(key && !m.keyless ? { [m.keyEnv]: key } : {}) },
					hosts: [],
					upstream: proxy.address,
					ms: env.config.buildTimeoutMs,
				},
				"the coding agent",
			);
		} catch (err) {
			if (err instanceof Failed && /timed out/.test(err.message)) b.timedOut = true;
			throw err;
		} finally {
			clearInterval(poll);
			drain();
			if (rest.trim()) spent(log.event(rest));
			try {
				for (const line of fs.readFileSync(path.join(at.box, "pi.err"), "utf8").split("\n").slice(-200)) if (line.trim()) log.write({ type: "stderr", text: line });
			} catch {}
			for (const x of proxy.refused()) log.write({ type: "stderr", text: `[model proxy] refused: ${x}` });
			proxy.close();
			log.close();
		}
		b.summary = summary ? truncateBytes(scrub(summary), 32 * 1024) : undefined;
		save();
		if (r.exit_code !== 0) throw new Failed(`the coding agent exited with ${r.exit_code}: ${escapeControls(tail(scrub(`${r.stdout}\n${r.stderr}`), 1024))}`);
		// Its commits come back as a bundle, a file: fetched into the mirror with its objects checked; no git of this Mac runs where the agent wrote.
		const bundle = path.join(at.box, "out.bundle");
		if (fs.existsSync(bundle)) await git(["-c", "transfer.fsckObjects=true", "-C", at.repo, "fetch", "--quiet", "--force", "--no-tags", bundle, `HEAD:refs/heads/${b.branch}`], "taking the agent's commits");
	};
	const checkBox = async () => {
		const dir = path.join(at.box, "check");
		await boxClone(dir, b.head!);
		fs.mkdirSync(path.join(at.box, "home"), { recursive: true });
		// No network at all: the tests' servers are on the container's own loopback.
		const run = (command: string, ms: number, what: string) => step({ mounts: [{ path: at.box, rw: true }], cwd: dir, command: `${command} 2>&1`, env: boxEnv(), hosts: [], ms }, what);
		const typecheck = await run("npm run --silent typecheck", 10 * 60_000, "npm run typecheck");
		const test = await run("npm test", 20 * 60_000, "npm test");
		b.checks = { typecheck: { ok: typecheck.exit_code === 0, tail: tail(scrub(typecheck.stdout)) }, test: { ok: test.exit_code === 0, tail: tail(scrub(test.stdout)) } };
		save();
	};

	const phases: Record<Phase, () => Promise<void>> = {
		prepare: async () => {
			fs.mkdirSync(at.root, { recursive: true });
			b.repo ??= env.config.buildRepo ?? (await git(["-C", deps.live, "remote", "get-url", "origin"], "reading the live checkout's origin")).trim();
			if (!fs.existsSync(at.gitDir)) await git(["clone", "--quiet", b.repo, at.repo], "cloning the repo", at.root, 15 * 60_000);
			else {
				await git(["-C", at.repo, "remote", "set-url", "origin", b.repo], "setting the mirror's origin");
				await git(["-C", at.repo, "fetch", "--quiet", "--prune", "origin"], "fetching the repo", at.root, 15 * 60_000);
			}
			b.base = (await git(["-C", at.repo, "rev-parse", "--verify", "origin/main^{commit}"], "finding origin/main")).trim();
			b.branch = `bots/${b.id}-${slug(b.title)}`;
			b.place ??= deps.box?.ready() ? "container" : "mac";
			save();
			if (b.place === "container") return prepareBox();
			fs.rmSync(at.wt, { recursive: true, force: true });
			await git(["-C", at.repo, "worktree", "prune"], "pruning worktrees");
			await git(["-C", at.repo, "worktree", "add", "--quiet", "-B", b.branch, at.wt, b.base], "adding the worktree");
			save();
			// node_modules: a copy of the live checkout's when the lock file is the same (an APFS clone, fast), else npm ci.
			const lock = (dir: string) => {
				try {
					return fs.readFileSync(path.join(dir, "package-lock.json"), "utf8");
				} catch {
					return undefined;
				}
			};
			const same = lock(deps.live) !== undefined && lock(deps.live) === lock(at.wt) && fs.existsSync(path.join(deps.live, "node_modules"));
			const copied = same && (await exec({ file: "/bin/cp", args: ["-cR", path.join(deps.live, "node_modules"), path.join(at.wt, "node_modules")], cwd: at.wt, env: trusted, timeoutMs: 10 * 60_000 }, "copying node_modules")).code === 0;
			if (!copied) {
				fs.rmSync(path.join(at.wt, "node_modules"), { recursive: true, force: true });
				await must({ file: "npm", args: ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], cwd: at.wt, env: trusted, timeoutMs: 15 * 60_000 }, "npm ci");
			}
			for (const d of ["home", "tmp", "pi-agent", "npm", "bin"]) fs.mkdirSync(path.join(at.scratch, d), { recursive: true });
			if (deps.git) fs.symlinkSync(deps.git, path.join(at.scratch, "bin", "git"));
			if (!deps.model) throw new Failed("no model is configured (bots.yaml model)");
		},

		code: async () => {
			const m = deps.model;
			if (!m) throw new Failed("no model is configured (bots.yaml model)");
			if (m.signIn) throw new Failed("builds need a model with a key: a ChatGPT sign-in is not handed to a build's coding agent. Use an API key or a server for builds");
			const key = deps.key();
			if (!key && !m.keyless) throw new Failed("no model key (the model's key_file in ~/.config/bots is missing or empty)");
			if (b.place === "container") return codeBox(m, key);
			// Written now, not in prepare: a build resumed here after a change of model must not run pi on the old one.
			fs.mkdirSync(path.join(at.scratch, "pi-agent"), { recursive: true });
			writeAgentDir(path.join(at.scratch, "pi-agent"), m);
			const url = new URL(m.baseUrl);
			const port = url.port || (url.protocol === "https:" ? "443" : "80");
			// The model's host by name and by address: on the computer bots runs on the name resolves to one of its own addresses, which
			// srt refuses unless the address itself is listed.
			const ips = await deps.lookup(url.hostname).catch(() => [] as string[]);
			const domains = [`${url.hostname}:${port}`, ...ips.map((ip) => (ip.includes(":") ? `[${ip}]:${port}` : `${ip}:${port}`))];
			const log = new BuildLog(logPath(house, b.id), scrub);
			let summary: string | undefined;
			const r = await exec(
				{
					file: deps.pi,
					args: piArgs(m.provider, m.id),
					cwd: at.wt,
					env: { ...sandboxEnv(deps, at, b), ...(key && !m.keyless ? { [m.keyEnv]: key } : {}) },
					timeoutMs: env.config.buildTimeoutMs,
					sandbox: policy(house, b.id, deps, domains),
					stdin: agentPrompt(b, b.branch!, house.owner),
					onLine: (line) => {
						const ev = log.event(line);
						const text = ev && finalText(ev);
						if (text) summary = text;
						spent(ev);
					},
					onErr: (line) => log.write({ type: "stderr", text: line }),
				},
				"the coding agent",
			).catch((err) => {
				if (err instanceof Failed && /timed out/.test(err.message)) b.timedOut = true;
				throw err;
			});
			log.close();
			b.summary = summary ? truncateBytes(scrub(summary), 32 * 1024) : undefined;
			save();
			if (r.code !== 0) throw new Failed(`the coding agent exited with ${r.code}: ${escapeControls(tail(scrub(r.out), 1024))}`);
		},

		check: async () => {
			const ref = `refs/heads/${b.branch}`;
			const head = await git(["-C", at.repo, "rev-parse", "--verify", `${ref}^{commit}`], "finding the branch").catch(() => undefined);
			if (!head) throw new Failed(`the branch ${b.branch} is gone`);
			b.head = head.trim();
			b.commits = Number((await git(["-C", at.repo, "rev-list", "--count", `${b.base}..${b.head}`], "counting commits")).trim());
			save();
			if (!b.commits) throw new Failed(`the coding agent made no commits${b.summary ? `; it said: ${escapeControls(truncateBytes(b.summary.trim(), 600))}` : ""}`);
			const entries = parseRaw(await git(["-C", at.repo, "diff", "--raw", "--no-renames", "-z", b.base!, b.head], "listing the diff"));
			const bad = forbidden(entries);
			if (bad.length) throw new Failed(`refused: the change touches ${bad.slice(0, 10).join(", ")}`);
			b.sensitive = sensitive(entries);
			b.checkFiles = checkInputs(entries);
			b.stat = truncateBytes((await git(["-C", at.repo, "diff", "--stat", b.base!, b.head], "the diff's stat")).trimEnd(), 8 * 1024);
			save();
			if (b.place === "container") return checkBox();
			// The checks run on the commit that is pushed, in the sandbox with no network but this machine's local ports.
			const box = { cwd: at.wt, env: sandboxEnv(deps, at, b), sandbox: policy(house, b.id, deps, []) };
			await must({ ...box, file: "git", args: ["-c", "core.hooksPath=/dev/null", "reset", "--quiet", "--hard", b.head], timeoutMs: 2 * 60_000 }, "resetting the worktree");
			await must({ ...box, file: "git", args: ["clean", "-fdq"], timeoutMs: 2 * 60_000 }, "cleaning the worktree");
			const typecheck = await exec({ ...box, file: "npm", args: ["run", "--silent", "typecheck"], timeoutMs: 10 * 60_000 }, "npm run typecheck");
			const test = await exec({ ...box, file: "npm", args: ["test"], timeoutMs: 20 * 60_000 }, "npm test");
			b.checks = { typecheck: { ok: typecheck.code === 0, tail: tail(scrub(typecheck.out)) }, test: { ok: test.code === 0, tail: tail(scrub(test.out)) } };
			save();
		},

		publish: async () => {
			const repo = b.repo!;
			if (!b.branch?.startsWith("bots/") || !b.head) throw new Failed("nothing to publish");
			// The coding agent had the model's key in its environment: a branch with that key in a patch or a commit message is not pushed.
			const key = deps.key();
			// A model that needs a key whose key cannot be read now (the file is gone or rotated) cannot be scanned for: nothing is pushed.
			if (!key && !deps.model?.keyless) throw new Failed("the model's key could not be read to scan the branch, so nothing was pushed");
			if (key && key.length >= 8) {
				// What the pull request will say, too: a title or body that holds the key is not sent.
				if (b.title.includes(key) || prBody(b).includes(key)) throw new Failed("refused: the pull request would hold the model's key, so no pull request was opened (the key is not shown here)");
				let held = false;
				const r = await exec(
					{
						file: "git",
						args: ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.attributesFile=/dev/null", "-C", at.repo, "log", "-p", "-m", "--text", "--no-textconv", "--no-ext-diff", "--no-color", "--format=%an%n%ae%n%cn%n%ce%n%B", `${b.base}..${b.head}`],
						cwd: at.root,
						env: trusted,
						timeoutMs: 5 * 60_000,
						onLine: (line) => {
							if (line.includes(key)) held = true;
						},
					},
					"scanning the branch for the model's key",
				);
				if (r.code !== 0) throw new Failed("the branch could not be scanned for the model's key, so nothing was pushed");
				if (held) throw new Failed("refused: the change holds the model's key, so nothing was pushed (the key is not shown here)");
			}
			// Only bots/* is ever pushed: the checked commit, by its hash, never HEAD of a worktree the agent could move.
			await git(["-C", at.repo, "push", "--quiet", repo, `${b.head}:refs/heads/${b.branch}`], "pushing the branch", at.root, 5 * 60_000);
			// Recorded right after the push: if the pull request then fails, the report can say where the branch is.
			b.pushed = repo;
			save();
			const gh = githubRepo(repo);
			if (!gh) {
				env.log(`EVENT build ${b.id} pushed ${b.branch} to ${repo}; no pull request (${isLocalRepo(repo) ? "a local repo" : "not GitHub"})`);
				return;
			}
			const ghCmd = (args: string[], what: string) => must({ file: "gh", args, cwd: at.root, env: trusted, timeoutMs: 2 * 60_000 }, what);
			const known = (await ghCmd(["pr", "list", "--repo", gh, "--head", b.branch, "--state", "all", "--json", "url", "--jq", ".[0].url // \"\""], "looking for the pull request")).trim();
			// A build a run asked for that was not trusted, or that read outside text or a page, may carry what that text wanted: a draft too.
			b.draft = (!!b.checks && !(b.checks.typecheck.ok && b.checks.test.ok)) || !!b.sensitive?.length || askedFlags(b).length > 0;
			if (known) b.pr = known.split("\n").at(-1);
			else {
				const out = await ghCmd(
					["pr", "create", "--repo", gh, "--head", b.branch, "--base", "main", "--title", b.title, "--body", prBody(b), ...(b.draft ? ["--draft"] : [])],
					"opening the pull request",
				);
				b.pr = /https:\/\/\S+/.exec(out.trim().split("\n").at(-1) ?? "")?.[0] ?? out.trim().split("\n").at(-1);
			}
			save();
		},

		report: async () => {
			if (b.state !== "failed") b.state = "done";
			b.ended ??= iso();
			save();
			const id = `build-${b.id}`;
			if (env.exists(b.persona)) env.tell(b.persona, reportText(b, false, env.house.owner), id, "build-report");
			env.notice(reportText(b, true, env.house.owner), id, b.persona);
		},
	};

	try {
		for (const p of PHASES) {
			// After a failure, only the report is left.
			if (b.state === "failed" && p !== "report") continue;
			const ph = b.phases?.[p];
			if (ph?.ended) continue;
			if (ph?.started && p !== "publish" && p !== "report") {
				// Cut off mid-way by a restart: prepare, code and check are not repeated blindly.
				fail(`the runtime stopped during its ${p} phase, which is not repeated; ask again`);
				b.phases![p]!.ended = iso();
				save();
				continue;
			}
			b.phase = p;
			b.phases = { ...b.phases, [p]: { started: iso() } };
			save();
			env.log(`EVENT build ${b.id} ${p}`);
			try {
				await phases[p]();
			} catch (err) {
				if (err instanceof Aborted) throw err;
				const why = scrub(err instanceof Failed ? err.message : `${p}: ${(err as Error).message}`);
				env.log(`EVENT build ${b.id} failed at ${p}: ${why}`);
				fail(why);
			}
			b.phases[p]!.ended = iso();
			save();
		}
	} catch (err) {
		if (err instanceof Aborted) {
			env.log(`EVENT build ${b.id} stopped at ${b.phase}`);
			return b;
		}
		throw err;
	}
	record();
	await cleanup(b, env);
	env.log(`EVENT build-end ${b.id} ${b.state}${b.pr ? ` ${b.pr}` : ""}${b.error ? ` ${b.error}` : ""}`);
	return b;
}

/** Removes the worktree and its scratch; the mirror and its branch stay. */
async function cleanup(b: Build, env: BuildEnv): Promise<void> {
	const at = places(env.house, b.id);
	if (fs.existsSync(at.gitDir)) {
		const env2 = { ...env.deps.env, GIT_TERMINAL_PROMPT: "0" };
		await env.deps.run({ file: "git", args: ["-c", "core.hooksPath=/dev/null", "-C", at.repo, "worktree", "remove", "--force", at.wt], cwd: at.root, env: env2, timeoutMs: 60_000 }, new AbortController().signal).catch(() => undefined);
	}
	fs.rmSync(at.wt, { recursive: true, force: true });
	fs.rmSync(at.scratch, { recursive: true, force: true });
	fs.rmSync(at.box, { recursive: true, force: true });
	if (fs.existsSync(at.gitDir))
		await env.deps.run({ file: "git", args: ["-C", at.repo, "worktree", "prune"], cwd: at.root, env: { ...env.deps.env }, timeoutMs: 60_000 }, new AbortController().signal).catch(() => undefined);
}

/** pi, non-interactive, one JSON event per line, nothing of the owner's (extensions, skills, MCP, context files) loaded. */
export function piArgs(provider: string, model: string): string[] {
	return [
		"-p",
		"--mode",
		"json",
		"--no-session",
		"--provider",
		provider,
		"--model",
		model,
		"--tools",
		"read,bash,edit,write",
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-mcp",
		"--no-context-files",
		"--no-approve",
		"--offline",
		"Do the task described above.",
	];
}

/** pi's own config for a build: the house's one model, its key from the environment, no packages. */
export function writeAgentDir(dir: string, model: BuildModel): void {
	fs.mkdirSync(dir, { recursive: true });
	const models = {
		providers: {
			[model.provider]: {
				baseUrl: model.baseUrl,
				api: model.api ?? "openai-completions",
				apiKey: model.keyless ? "none" : "$" + model.keyEnv,
				models: [
					{
						id: model.id,
						name: model.id,
						reasoning: model.reasoning,
						input: ["text"],
						contextWindow: model.contextWindow,
						maxTokens: model.maxTokens,
						compat: model.compat,
					},
				],
			},
		},
	};
	fs.writeFileSync(path.join(dir, "models.json"), `${JSON.stringify(models, null, 2)}\n`);
	fs.writeFileSync(path.join(dir, "settings.json"), `${JSON.stringify({ defaultProvider: model.provider, defaultModel: model.id, packages: [], quietStartup: true }, null, 2)}\n`);
}

/** The environment inside the sandbox: nothing of the runtime's; HOME and TMPDIR in the build's scratch. */
export function sandboxEnv(deps: BuildDeps, at: ReturnType<typeof places>, b: Build): Record<string, string> {
	return {
		PATH: `${path.join(at.scratch, "bin")}:${path.join(deps.nodePrefix, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin`,
		HOME: path.join(at.scratch, "home"),
		TMPDIR: path.join(at.scratch, "tmp"),
		LANG: "en_US.UTF-8",
		TERM: "dumb",
		PI_CODING_AGENT_DIR: path.join(at.scratch, "pi-agent"),
		PI_OFFLINE: "1",
		PI_TELEMETRY: "0",
		// node's fetch goes through srt's proxy only when told to; there is no DNS in the sandbox.
		NODE_USE_ENV_PROXY: "1",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_AUTHOR_NAME: "bots builder",
		GIT_AUTHOR_EMAIL: "bots-builder@localhost",
		GIT_COMMITTER_NAME: "bots builder",
		GIT_COMMITTER_EMAIL: "bots-builder@localhost",
		npm_config_cache: path.join(at.scratch, "npm"),
		npm_config_update_notifier: "false",
		BOTS_BUILD: b.id,
	};
}

/**
 * The sandbox: reads are closed under every home, /Volumes, the house and the runtime's temp folder, then reopened
 * for the worktree, the mirror's git dir, the scratch and the node install; writes only the worktree, the git dir and
 * the scratch, never the git dir's config, hooks or redirects (the trusted side runs git there after). Network:
 * `domains` only (the model's host while coding, nothing while checking). Local ports are open: the tests start servers.
 * git is a real binary on PATH (bin/ in the scratch): /usr/bin/git is xcrun's shim, which writes a cache to the
 * user's temp folder and fails in the sandbox.
 */
export function policy(house: House, id: string, deps: BuildDeps, domains: string[]): Policy {
	const at = places(house, id);
	const wtGit = path.join(at.gitDir, "worktrees", id);
	// The runtime's own temp folder (the per-user one under /var/folders, also when launchd sets no TMPDIR).
	const t = path.resolve(os.tmpdir());
	const tmp = t === "/tmp" || t === "/private/tmp" ? undefined : t;
	return {
		denyRead: [...new Set([deps.home, "/Users", "/Volumes", house.root, ...(tmp && tmp !== "/" ? [tmp] : [])])],
		allowRead: [at.wt, at.gitDir, at.scratch, deps.nodePrefix],
		allowWrite: [at.wt, at.gitDir, at.scratch],
		denyWrite: [
			path.join(at.gitDir, "config"),
			path.join(at.gitDir, "hooks"),
			path.join(at.gitDir, "commondir"),
			path.join(at.gitDir, "info"),
			path.join(wtGit, "commondir"),
			path.join(wtGit, "gitdir"),
			path.join(wtGit, "config.worktree"),
			path.join(at.wt, ".git"),
		],
		allowedDomains: domains,
		allowLocalBinding: true,
		// fs.watch (the runtime watches personas/) needs FSEvents; pgrep and the check tool's tests need sysmond.
		allowMachLookup: ["com.apple.FSEvents", "com.apple.sysmond"],
	};
}

/** The text of a pi `message_end` from the assistant, when it has any. */
function finalText(ev: Record<string, unknown>): string | undefined {
	if (ev.type !== "message_end") return undefined;
	const m = ev.message as { role?: string; content?: { type?: string; text?: string }[] } | undefined;
	if (m?.role !== "assistant" || !Array.isArray(m.content)) return undefined;
	const t = m.content
		.filter((c) => c?.type === "text")
		.map((c) => c.text ?? "")
		.join("")
		.trim();
	return t || undefined;
}

/** runs/builds/<id>.log: pi's events, one JSON per line, without the streaming deltas, cut at 8 MB. */
class BuildLog {
	private fd: number;
	private bytes: number;
	private cut = false;
	/** `scrub` cuts the model's key out of every line before it is written: the agent had the key in its environment, so an `env` dump or an echoed header can hold it. */
	private scrub: (text: string) => string;
	constructor(file: string, scrub: (text: string) => string) {
		this.scrub = scrub;
		fs.mkdirSync(path.dirname(file), { recursive: true });
		this.fd = fs.openSync(file, "a", 0o600);
		this.bytes = fs.fstatSync(this.fd).size;
	}
	/** Logs one stdout line; the parsed event, when it is JSON. */
	event(line: string): Record<string, unknown> | undefined {
		let ev: Record<string, unknown> | undefined;
		try {
			const v = JSON.parse(line);
			if (v && typeof v === "object" && !Array.isArray(v)) ev = v;
		} catch {}
		if (!ev) this.write({ type: "stdout", text: line });
		else if (!SKIP_EVENTS.has(String(ev.type))) this.append(line);
		return ev;
	}
	write(v: Record<string, unknown>): void {
		this.append(JSON.stringify(v));
	}
	private append(line: string): void {
		if (this.cut) return;
		line = this.scrub(line);
		const b = Buffer.byteLength(line) + 1;
		if (this.bytes + b > LOG_BYTES) {
			this.cut = true;
			fs.writeSync(this.fd, `${JSON.stringify({ type: "cut", text: "the log is cut at 8 MB" })}\n`);
			return;
		}
		this.bytes += b;
		fs.writeSync(this.fd, `${line}\n`);
	}
	close(): void {
		try {
			fs.closeSync(this.fd);
		} catch {}
	}
}

/** A build's transcript for the web UI: the agent's messages from the log, then the outcome. */
export function buildTranscript(house: House, rec: RunRecord): TxMessage[] {
	const out: TxMessage[] = [];
	const tools = new Map<string, Extract<Part, { type: "tool" }>>();
	let text = "";
	try {
		text = fs.readFileSync(logPath(house, rec.id), "utf8");
	} catch {}
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let ev: { type?: string; text?: string; message?: { role?: string; content?: unknown; toolCallId?: string; isError?: boolean } };
		try {
			ev = JSON.parse(line);
		} catch {
			continue;
		}
		if (ev.type === "stderr" || ev.type === "cut") {
			if (ev.text?.trim()) out.push({ type: "assistant", content: [{ type: "text", text: `[${ev.type}] ${ev.text}` }] });
			continue;
		}
		if (ev.type !== "message_end" || !ev.message) continue;
		const m = ev.message;
		const content = Array.isArray(m.content) ? (m.content as Record<string, unknown>[]) : typeof m.content === "string" ? [{ type: "text", text: m.content }] : [];
		if (m.role === "user") out.push({ type: "user", text: content.map((c) => (c.type === "text" ? String(c.text ?? "") : "")).join("") });
		else if (m.role === "assistant") {
			const parts: Part[] = [];
			for (const c of content) {
				if (c.type === "text" && String(c.text ?? "").trim()) parts.push({ type: "text", text: String(c.text) });
				else if (c.type === "thinking" && String(c.thinking ?? "").trim()) parts.push({ type: "reasoning", text: String(c.thinking) });
				else if (c.type === "toolCall") {
					const part: Extract<Part, { type: "tool" }> = { type: "tool", id: String(c.id), name: String(c.name), state: { status: "running", input: c.arguments } };
					tools.set(String(c.id), part);
					parts.push(part);
				}
			}
			if (parts.length) out.push({ type: "assistant", content: parts });
		} else if (m.role === "toolResult") {
			const part = tools.get(String(m.toolCallId));
			if (!part) continue;
			const result = content.map((c) => (c.type === "text" ? String(c.text ?? "") : `[${String(c.type)}]`)).join("");
			part.state = m.isError ? { ...part.state, status: "error", error: result } : { ...part.state, status: "completed", output: result };
		}
	}
	const b = rec.build;
	if (b && rec.status !== "running") {
		const lines = [rec.error ? `Build failed: ${rec.error}` : rec.summary ?? "Build done."];
		out.push({ type: "assistant", content: [{ type: "text", text: lines.join("\n") }] });
		out.push({ type: "idle", outcome: rec.outcome ?? rec.status });
	}
	return out;
}

/** The real dependencies: this checkout as the live one, pi and node from this node install, the oMLX key and DNS. */
export function realDeps(run: Runner, key: () => string | undefined, model: BuildModel | undefined, env: NodeJS.ProcessEnv = process.env, on: Os = host().os): BuildDeps {
	const nodePrefix = path.dirname(path.dirname(process.execPath));
	let git: string | undefined;
	// xcrun's shim is a Mac's: elsewhere PATH's git is the real one and no Apple program is run.
	if (on === "darwin")
		try {
			git = execFileSync("/usr/bin/xcrun", ["--find", "git"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
		} catch {}
	return {
		git,
		run,
		live: path.resolve(import.meta.dirname, ".."),
		pi: path.join(nodePrefix, "bin", "pi"),
		nodePrefix,
		home: env.HOME ?? "/Users",
		key,
		model,
		lookup: async (host) => (await dns.lookup(host, { all: true })).map((a) => a.address),
		env: Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string")),
	};
}
