// Processes a build runs: git, npm, gh and the coding agent. Every one goes through a Runner, so tests swap in fakes.
// The real runner starts each in its own process group, kills the whole tree on a timeout or an abort, and keeps the
// tail of its output. A command with a sandbox policy runs under Anthropic's sandbox runtime (srt, macOS Seatbelt):
// its CLI with a settings file per command, so each phase gets its own policy and the runtime holds no sandbox state.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import path from "node:path";

/** What a sandboxed command may do. Reads are open except under denyRead; allowRead reopens paths inside it. */
export type Policy = {
	denyRead: string[];
	allowRead: string[];
	allowWrite: string[];
	/** Inside allowWrite, still refused. */
	denyWrite: string[];
	/** host:port entries; empty is no network at all. */
	allowedDomains: string[];
	/** Bind and accept on local ports (and on macOS, connect to localhost): the test suite starts servers. */
	allowLocalBinding: boolean;
	/** Mach services the command may look up, such as FSEvents for fs.watch. */
	allowMachLookup: string[];
	/** Programs the command may not run at all (srt-exec-hook.ts adds the rule srt's settings cannot express). */
	denyExec?: string[];
	/** Mach services the command may not look up, though srt allows them (the same hook adds the rule). */
	denyMach?: string[];
};

export type Cmd = {
	file: string;
	args: string[];
	cwd: string;
	/** The whole environment of the process; the runtime's own is never passed implicitly. */
	env: Record<string, string>;
	timeoutMs: number;
	sandbox?: Policy;
	/** Written to stdin, then closed. */
	stdin?: string;
	/** Each stdout line as it arrives. */
	onLine?(line: string): void;
	/** Each stderr line as it arrives. */
	onErr?(line: string): void;
	/** Each stdout chunk as it arrives, unsplit: for a caller that keeps stdout apart from stderr. */
	onStdout?(chunk: string): void;
	/** Each stderr chunk as it arrives, unsplit. */
	onStderr?(chunk: string): void;
};
/** `killedAt` is when the timer or the abort first fired (ms since the epoch), set only then: the close of the pipes can come later than the command's own end. `endedBeforeKill` is set with it: whether the process we started had already exited then (its 'exit' event, which a command cannot forge), as when a background process still held the pipes. */
export type CmdResult = { code: number | null; out: string; timedOut: boolean; aborted: boolean; killedAt?: number; endedBeforeKill?: boolean };
export type Runner = (cmd: Cmd, signal: AbortSignal) => Promise<CmdResult>;

/** The most output a result keeps: its last 64 KB, stdout and stderr interleaved. */
const KEEP = 64 * 1024;
/** After SIGTERM, how long a tree has before SIGKILL. */
const GRACE_MS = 5000;

/** srt's settings file for a policy. */
export function srtSettings(p: Policy): Record<string, unknown> {
	return {
		network: { allowedDomains: p.allowedDomains, deniedDomains: [], allowLocalBinding: p.allowLocalBinding, allowAllUnixSockets: false, allowMachLookup: p.allowMachLookup },
		filesystem: { denyRead: p.denyRead, allowRead: p.allowRead, allowWrite: p.allowWrite, denyWrite: p.denyWrite },
	};
}

/** srt's CLI, from this checkout's node_modules. */
export function srtCli(): string {
	const require = createRequire(import.meta.url);
	return path.join(path.dirname(require.resolve("@anthropic-ai/sandbox-runtime/package.json")), "dist", "cli.js");
}

/** Every descendant of `pid`, from pgrep -P (ps is setuid, which a sandbox refuses to run: the suite runs in one). */
function descendants(pid: number): number[] {
	const out: number[] = [];
	const walk = (p: number, depth: number) => {
		if (depth > 32) return;
		let kids: number[] = [];
		try {
			kids = execFileSync("/usr/bin/pgrep", ["-P", String(p)], { encoding: "utf8" })
				.split("\n")
				.map(Number)
				.filter((n) => n > 0);
		} catch {
			return;
		}
		for (const c of kids) {
			out.push(c);
			walk(c, depth + 1);
		}
	};
	walk(pid, 0);
	return out;
}

/**
 * Kills a process, its process group and every descendant (a tool the agent ran may have started its own group).
 * SIGTERM first, SIGKILL after the grace.
 */
export function killTree(pid: number, grace = GRACE_MS): void {
	const hit = (sig: NodeJS.Signals) => {
		const all = [pid, ...descendants(pid)];
		try {
			process.kill(-pid, sig);
		} catch {}
		for (const p of all)
			try {
				process.kill(p, sig);
			} catch {}
		return all;
	};
	const first = hit("SIGTERM");
	setTimeout(() => {
		hit("SIGKILL");
		for (const p of first)
			try {
				process.kill(p, "SIGKILL");
			} catch {}
	}, grace).unref();
}

/** Settings files with no marker older than this are a crash's: a live command's marker is written in the tick after its settings files, so an hour cannot be a live one's. */
const ORPHAN_MS = 60 * 60_000;

/**
 * What a killed runtime left: each `srt-<hex>.pgid` marker in `settingsDir` is one sandboxed command that never finished.
 * Its group is killed only if a process in it still carries that command's settings path (a reused pid does not), then
 * the marker and the settings file go. Settings files with no marker, older than ORPHAN_MS (a crash between writing them and
 * the spawn), go too. A marker that cannot be read is skipped. Returns the groups killed.
 */
export function reapStale(settingsDir: string, now = Date.now()): number[] {
	let names: string[] = [];
	try {
		names = fs.readdirSync(settingsDir);
	} catch {
		return [];
	}
	const killed: number[] = [];
	const marked = new Set<string>();
	for (const name of names) {
		const stem = /^(srt-[0-9a-f]+)\.pgid$/.exec(name)?.[1];
		if (!stem) continue;
		marked.add(stem);
		try {
			const marker = path.join(settingsDir, name);
			const pgid = Number(fs.readFileSync(marker, "utf8").trim());
			let ours = false;
			try {
				ours = pgid > 1 && execFileSync("/usr/bin/pgrep", ["-g", String(pgid), "-f", stem], { encoding: "utf8" }).trim() !== "";
			} catch {}
			if (ours) {
				killTree(pgid);
				killed.push(pgid);
			}
			fs.rmSync(marker, { force: true });
			fs.rmSync(path.join(settingsDir, `${stem}.json`), { force: true });
			fs.rmSync(path.join(settingsDir, `${stem}.exec.json`), { force: true });
		} catch {}
	}
	for (const name of names) {
		const stem = /^(srt-[0-9a-f]+)\.(?:exec\.)?json$/.exec(name)?.[1];
		if (!stem || marked.has(stem)) continue;
		try {
			const p = path.join(settingsDir, name);
			if (now - fs.lstatSync(p).mtimeMs >= ORPHAN_MS) fs.rmSync(p, { force: true });
		} catch {}
	}
	return killed;
}

/** Splits a stream into lines. */
function lines(fn: ((line: string) => void) | undefined) {
	let buf = "";
	return {
		push(chunk: string) {
			if (!fn) return;
			buf += chunk;
			let i: number;
			while ((i = buf.indexOf("\n")) >= 0) {
				fn(buf.slice(0, i));
				buf = buf.slice(i + 1);
			}
		},
		end() {
			if (fn && buf) fn(buf);
			buf = "";
		},
	};
}

/** What a sandboxed command says when it is refused off macOS: the exit code and the text, never a run. */
export const SANDBOX_NOT_HERE = "Not run: the sandbox bots states needs macOS for now. On this computer srt would run the command under a different sandbox, whose limits are not yet the ones bots states (see docs/known-issues.md).";
const REFUSED_CODE = 126;

/**
 * The real runner. `settingsDir` holds the srt settings files; it must be outside every sandbox's write paths, so a
 * command cannot rewrite the policy of the next. Every sandboxed command of this process passes here, so this is where
 * the refusal off macOS lives, not in a caller that could forget it: a command with a policy and a `platform` that is not
 * darwin is not started, and nothing is written. `platform` is process.platform; only a test gives another.
 */
export function realRunner(settingsDir: string, srt = srtCli(), platform: string = process.platform): Runner {
	return (cmd, signal) =>
		new Promise((resolve) => {
			if (cmd.sandbox && platform !== "darwin") {
				cmd.onStderr?.(`${SANDBOX_NOT_HERE}\n`);
				cmd.onErr?.(SANDBOX_NOT_HERE);
				return resolve({ code: REFUSED_CODE, out: `${SANDBOX_NOT_HERE}\n`, timedOut: false, aborted: false });
			}
			let file = cmd.file;
			let args = cmd.args;
			let env = cmd.env;
			let settings: string | undefined;
			let marker: string | undefined;
			let execList: string | undefined;
			if (cmd.sandbox) {
				fs.mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
				const stem = path.join(settingsDir, `srt-${randomBytes(8).toString("hex")}`);
				settings = `${stem}.json`;
				marker = `${stem}.pgid`;
				fs.writeFileSync(settings, JSON.stringify(srtSettings(cmd.sandbox), null, 2), { mode: 0o600 });
				const hook: string[] = [];
				if (cmd.sandbox.denyExec?.length || cmd.sandbox.denyMach?.length) {
					execList = `${stem}.exec.json`;
					fs.writeFileSync(execList, JSON.stringify({ exec: cmd.sandbox.denyExec ?? [], mach: cmd.sandbox.denyMach ?? [] }), { mode: 0o600 });
					hook.push("--import", new URL("./srt-exec-hook.ts", import.meta.url).href);
				}
				file = process.execPath;
				// srt keeps a socket in its TMPDIR, whose path must be short; the command gets its own TMPDIR back through env.
				const tmp = cmd.env.TMPDIR ? ["/usr/bin/env", `TMPDIR=${cmd.env.TMPDIR}`] : [];
				args = [...hook, srt, "--settings", settings, "--", ...tmp, cmd.file, ...cmd.args];
				env = { ...cmd.env, TMPDIR: os.tmpdir() };
			}
			let out = "";
			const keep = (s: string) => {
				out += s;
				if (out.length > KEEP * 2) out = out.slice(-KEEP);
			};
			let timedOut = false;
			let aborted = false;
			let killedAt: number | undefined;
			let exited = false;
			let endedBeforeKill: boolean | undefined;
			const child = spawn(file, args, { cwd: cmd.cwd, env, detached: true, stdio: [cmd.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
			if (marker && child.pid) fs.writeFileSync(marker, String(child.pid), { mode: 0o600 });
			// A background child must not outlive its phase, nor hold the phase open through a pipe it inherited.
			child.on("exit", () => {
				exited = true;
				if (child.pid) killTree(child.pid, 0);
				// A process that left the tree and kept stdout or stderr would hold the result open: the pipes close
				// a moment after the command itself is gone.
				setTimeout(() => {
					child.stdout?.destroy();
					child.stderr?.destroy();
				}, 1000).unref();
			});
			const so = lines(cmd.onLine);
			const se = lines(cmd.onErr);
			child.stdout!.setEncoding("utf8").on("data", (c: string) => {
				keep(c);
				so.push(c);
				cmd.onStdout?.(c);
			});
			child.stderr!.setEncoding("utf8").on("data", (c: string) => {
				keep(c);
				se.push(c);
				cmd.onStderr?.(c);
			});
			if (cmd.stdin !== undefined) {
				child.stdin!.on("error", () => {});
				child.stdin!.end(cmd.stdin);
			}
			const kill = () => child.pid && killTree(child.pid);
			const timer = setTimeout(() => {
				timedOut = true;
				killedAt ??= Date.now();
				endedBeforeKill ??= exited;
				kill();
			}, cmd.timeoutMs);
			const onAbort = () => {
				aborted = true;
				killedAt ??= Date.now();
				endedBeforeKill ??= exited;
				kill();
			};
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
			let over = false;
			const done = (code: number | null, extra = "") => {
				if (over) return;
				over = true;
				clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
				so.end();
				se.end();
				if (settings) fs.rmSync(settings, { force: true });
				if (marker) fs.rmSync(marker, { force: true });
				if (execList) fs.rmSync(execList, { force: true });
				if (extra) keep(extra);
				resolve({ code, out: out.length > KEEP ? out.slice(-KEEP) : out, timedOut, aborted, ...(killedAt !== undefined ? { killedAt, endedBeforeKill } : {}) });
			};
			child.on("error", (err) => done(null, `\n${err.message}\n`));
			child.on("close", (code) => done(code));
		});
}
