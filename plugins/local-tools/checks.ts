// `check(what, arg?)`: the read-only checks of the computer bots runs on, for ops, each one fixed program with fixed or validated arguments
// through execFile, 20 s at most, killed with the run. There is no shell: this is the only way a persona runs anything.
import { execFile } from "node:child_process";
import fs from "node:fs";
import nodeOs from "node:os";
import path from "node:path";
import { defineTool } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { PluginEnv } from "../../src/plugin-api.ts";

type Os = PluginEnv["host"]["os"];

export const CHECKS = ["disk", "uptime", "memory", "os", "power", "backup", "tailscale", "processes", "launchd"] as const;
type What = (typeof CHECKS)[number];
const POWER = ["batt", "ps", "therm", "sched", "assertions"];
const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const LABEL = /^[A-Za-z0-9._-]{1,128}$/;
// The app's binary acts as the CLI only when started through the wrapper the app installs; called directly from a
// process without a terminal it tries to start the GUI and fails (CLIError 3).
const TAILSCALE = ["/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"].find((p) => fs.existsSync(p)) ?? "/usr/local/bin/tailscale";

/** What a check is: a program and its arguments, text read in this process (Linux), or why it is refused. */
type Check = { file: string; args: string[]; lines?: number } | { text: () => string | Promise<string> } | { error: string };

/** Where a Linux program is looked for, in order: the standard places and NixOS's. Nothing is looked for by a bare name. */
const LINUX_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/run/current-system/sw/bin"];

/** What a Linux check reads: the files and the clock, replaceable so a test sees a fixed computer. */
export type LinuxHost = { exists(p: string): boolean; read(p: string): string; uptime(): number; loadavg(): number[]; procRoot?: string };
const REAL: LinuxHost = { exists: fs.existsSync, read: (p) => fs.readFileSync(p, "utf8"), uptime: nodeOs.uptime, loadavg: nodeOs.loadavg };

/** The first existing `name` in LINUX_DIRS (and `extra`), or undefined. */
const find = (name: string, h: LinuxHost, extra: string[] = []) => [...LINUX_DIRS, ...extra].map((d) => path.join(d, name)).find((p) => h.exists(p));

/** `up 3 days, 4:05, load average: 0.10, 0.20, 0.30`, from the clock and the load, as uptime(1) says it. */
function uptimeLine(h: LinuxHost): string {
	const sec = Math.floor(h.uptime());
	const days = Math.floor(sec / 86400);
	const hh = Math.floor((sec % 86400) / 3600);
	const mm = Math.floor((sec % 3600) / 60);
	const up = `${days ? `${days} day${days === 1 ? "" : "s"}, ` : ""}${hh}:${String(mm).padStart(2, "0")}`;
	return `up ${up}, load average: ${h.loadavg().map((n) => n.toFixed(2)).join(", ")}`;
}

/** How long the /proc scan may take: a process stuck in uninterruptible sleep can hold a read of its own cmdline for good, and the scan must not hold the run. */
const SCAN_MS = 5000;

/** `read`, or `undefined` if it has not answered by `until` (the read itself cannot be cancelled; it is left to finish on its own). */
const within = async <T>(read: Promise<T>, until: number): Promise<T | undefined> => {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), Math.max(0, until - Date.now()))));
	try {
		return await Promise.race([read.catch(() => undefined), late]);
	} finally {
		clearTimeout(timer);
	}
};

/**
 * The processes of `root` (/proc) whose executable or argv0 has the basename `name`, as `pid name` lines like pgrep -l. pgrep matches only the 15 characters of comm,
 * which Node 24 sets to MainThread, so a Linux process is found by what it runs instead. The scan is asynchronous, so the one event loop every persona shares is not
 * blocked, and it stops at a deadline: `cmdline` is read only when `exe` does not say the name, as it takes the target's lock.
 */
async function processLines(name: string, root: string): Promise<string> {
	const found: string[] = [];
	const until = Date.now() + SCAN_MS;
	const pids = (await fs.promises.readdir(root)).filter((d) => /^[0-9]+$/.test(d)).sort((a, b) => Number(a) - Number(b));
	let stopped = false;
	for (const pid of pids) {
		if (Date.now() >= until) {
			stopped = true;
			break;
		}
		// Not ours to read (EACCES), a kernel thread, or gone since the listing: argv0 may still say.
		const link = await within(fs.promises.readlink(path.join(root, pid, "exe")), until);
		if (link !== undefined && path.basename(link.replace(/ \(deleted\)$/, "")) === name) {
			found.push(`${pid} ${name}`);
			continue;
		}
		const cmd = await within(fs.promises.readFile(path.join(root, pid, "cmdline"), "utf8"), until);
		if (cmd !== undefined && path.basename(cmd.split("\0")[0]) === name) found.push(`${pid} ${name}`);
	}
	const lines = found.slice(0, 200).join("\n");
	return stopped ? `${lines}${lines ? "\n" : ""}(stopped after ${SCAN_MS / 1000} seconds: the list may be incomplete)` : lines;
}

/** The lines of /proc/meminfo a person reads: totals and what is free, as the kernel wrote them. */
const MEM_KEYS = ["MemTotal", "MemFree", "MemAvailable", "Buffers", "Cached", "SwapTotal", "SwapFree"];

/** The program and arguments for a check on this computer, or why the argument is refused. `os` is the computer (a Mac unless the runtime says otherwise). */
export function command(what: What, arg: string | undefined, os: Os = "darwin", linux: LinuxHost = REAL): Check {
	const a = arg?.trim() || undefined;
	const none = (file: string, args: string[], lines?: number): Check => (a ? { error: `check ${what} takes no argument` } : { file, args, lines });
	if (os !== "darwin") {
		if (os !== "linux" || what === "power" || what === "backup" || what === "launchd") return { error: `check ${what} needs macOS; this computer runs ${os === "linux" ? "Linux" : "something else"}` };
		// The argument rules are the Mac's: `none` for a check with no argument, the checks' own for processes (its args hold the name).
		const prog = (name: string, args: string[], lines?: number, extra: string[] = []): Check => {
			const file = find(name, linux, extra);
			if (!file) return { error: `check ${what} needs ${name}, which was not found on this computer` };
			return what === "processes" ? { file, args, lines } : none(file, args, lines);
		};
		switch (what) {
			case "disk":
				return prog("df", ["-h", "/"]);
			case "uptime":
				return a ? { error: "check uptime takes no argument" } : { text: () => uptimeLine(linux) };
			case "memory":
				return a
					? { error: "check memory takes no argument" }
					: {
							text: () =>
								linux
									.read("/proc/meminfo")
									.split("\n")
									.filter((l) => MEM_KEYS.includes(l.split(":")[0]))
									.join("\n"),
						};
			case "os":
				return a
					? { error: "check os takes no argument" }
					: {
							text: () => {
								// os-release(5): /etc first, then /usr/lib.
								for (const f of ["/etc/os-release", "/usr/lib/os-release"]) {
									try {
										return linux.read(f).trim();
									} catch {
										// Try the next place.
									}
								}
								throw new Error("neither /etc/os-release nor /usr/lib/os-release can be read on this computer");
							},
						};
			case "tailscale":
				return prog("tailscale", ["status"], 15, ["/usr/local/bin"]);
			case "processes":
				if (!a || !NAME.test(a)) return { error: "check processes needs a process name: letters, digits, ., _ and -, at most 64" };
				return { text: async () => (await processLines(a, linux.procRoot ?? "/proc")) || `no process matches ${a}` };
		}
	}
	switch (what) {
		case "disk":
			return none("/bin/df", ["-h", "/"]);
		case "uptime":
			return none("/usr/bin/uptime", []);
		case "memory":
			return none("/usr/bin/vm_stat", []);
		case "os":
			return none("/usr/bin/sw_vers", []);
		case "backup":
			return none("/usr/bin/tmutil", ["latestbackup"]);
		case "tailscale":
			return none(TAILSCALE, ["status"], 15);
		case "power":
			if (a && !POWER.includes(a)) return { error: `check power takes one of ${POWER.join(", ")}, or nothing` };
			return { file: "/usr/bin/pmset", args: ["-g", ...(a ? [a] : [])] };
		case "processes":
			if (!a || !NAME.test(a)) return { error: "check processes needs a process name: letters, digits, ., _ and -, at most 64" };
			return { file: "/usr/bin/pgrep", args: ["-l", "--", a] };
		case "launchd":
			if (a && !LABEL.test(a)) return { error: "check launchd takes a label: letters, digits, ., _ and -, at most 128" };
			return { file: "/bin/launchctl", args: ["list", ...(a ? [a] : [])], lines: 200 };
	}
}

/** The tool's own text for this computer: what it checks, in the words of its programs. A Mac's is what it always was. */
export const description = (os: Os): string =>
	os === "linux"
		? "A read-only check of the computer bots runs on: disk (df -h /), uptime (load), memory (/proc/meminfo), os (/etc/os-release), tailscale (status), processes (arg a process name; matches the name of the program a process runs, not its arguments, so node is found by node). power, backup and launchd need macOS."
		: "A read-only check of the computer bots runs on: disk (df -h /), uptime (load), memory (vm_stat), os (sw_vers), power (pmset -g, arg one of batt, ps, therm, sched, assertions), backup (tmutil latestbackup), tailscale (status), processes (arg a process name; matches process names, not command lines), launchd (launchctl list, arg an optional label).";

export function run(file: string, args: string[], signal: AbortSignal | undefined, timeout = 20_000): Promise<{ out: string; code: number | null }> {
	return new Promise((resolve) => {
		execFile(file, args, { timeout, maxBuffer: 256 * 1024, signal, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } }, (err, stdout, stderr) => {
			const out = `${stdout}${stderr}`.trim();
			const code = err ? (typeof (err as NodeJS.ErrnoException).code === "number" ? ((err as unknown as { code: number }).code) : null) : 0;
			resolve({ out: err && !out ? `failed: ${err.message}` : out, code });
		});
	});
}

export function checkTool(env: PluginEnv) {
	const { text } = env;
	const os = env.host?.os ?? "darwin";
	return defineTool({
		name: "check",
		description: description(os),
		parameters: obj({
			what: oneOf(CHECKS, { description: "Which check." }),
			arg: opt(str({ description: "For power, processes and launchd only." })),
		}),
		replay: "safe",
		execute: async ({ what, arg }, _api, context) => {
			const c = command(what, arg, os);
			if ("error" in c) return { ...text(`Not run: ${c.error}.`), isError: true };
			env.log(`EVENT check ${what}${arg ? ` ${arg}` : ""}`);
			if ("text" in c) {
				try {
					return text((await c.text()) || "(no output)");
				} catch (err) {
					return { ...text(`failed: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message ?? "could not read"}`), isError: true };
				}
			}
			const { out, code } = await run(c.file, c.args, context.abortSignal);
			let shown = out || "(no output)";
			if (c.lines) shown = shown.split("\n").slice(0, c.lines).join("\n");
			if (what === "processes" && code === 1) shown = `no process matches ${arg}`;
			return text(shown);
		},
	});
}
