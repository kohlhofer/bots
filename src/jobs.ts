// Scheduled scripts that use no model: `bots.jobs` in persona.md, run straight from the schedule sweep. They take no
// queue slot and no rate count and run while oMLX is down. Personas have no shell, and this adds none: a script is a file
// in <house>/scripts/, outside work/ so no persona writes it directly, named only in persona.md, which only the owner or a
// proposal he approved writes. A persona's text reaches scripts/ only through a script card the owner approves (script-card.ts),
// under a name that cannot be a module or config file. It gets no arguments and no stdin, and it starts in scripts/: tools
// like git read config from the current directory and its parents, and nothing a persona writes unapproved lies on that
// path (see docs/scripts.md).
//
// At most once across a crash: a claim file is written with O_EXCL before the script starts, and a claim found at startup
// with no result is told to the owner and never rerun.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { House } from "./house.ts";
import { writeAtomic } from "./fsx.ts";
import { alexDue, CATCH_UP_MS, localShort, utcStamp } from "./own-schedule.ts";
import { effectiveRunsOn, isScriptName, type Job, type Persona } from "./persona.ts";
import type { ShellResult } from "./tools/shell.ts";
import { killTree } from "./sandbox.ts";
import { escapeControls, quote, truncateBytes } from "./text.ts";

export const MAX_STDOUT = 16 * 1024;
const STDERR_TAIL = 2 * 1024;
/** After SIGTERM, how long a job's tree has before SIGKILL. */
const GRACE_MS = 2000;
/** After the script exits, how long something else may hold its pipes open before they are dropped. */
const DRAIN_MS = 2000;
const FALLBACK_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

export type Result = { status: "ok" | "failed" | "timeout" | "interrupted"; ended: string; code?: number | null; signal?: string | null; stdout_bytes?: number; cut?: boolean; reaped?: boolean };
export type Claim = { id: string; persona?: string; job?: string; script?: string; due?: string; claimed_at?: string; pid?: number; result?: Result };

export const claimId = (persona: string, job: string, due: number): string => `job-${persona}-${job}-${utcStamp(due)}`;

const scriptsDir = (root: string) => path.join(root, "scripts");

/**
 * Why this script may not run, or undefined when it may. Checked at each fire and for a proposal: a regular executable
 * file, not a symlink, whose real path is where the name says, so neither the file nor scripts/ itself can point
 * somewhere a persona writes. `root` is the house's canonical path.
 */
export function scriptProblem(root: string, script: string): string | undefined {
	if (!isScriptName(script)) return "the name is not a bare file name";
	const file = path.join(scriptsDir(root), script);
	let st: fs.Stats;
	try {
		st = fs.lstatSync(file);
	} catch {
		return "it does not exist";
	}
	if (st.isSymbolicLink()) return "it is a symlink";
	if (!st.isFile()) return "it is not a regular file";
	try {
		if (fs.realpathSync(file) !== file) return "it is reached through a symlink";
		fs.accessSync(file, fs.constants.X_OK);
	} catch {
		return "it is not executable";
	}
	return undefined;
}

/** The script names in scripts/, for the admin's catalogue. */
export function listScripts(root: string): string[] {
	try {
		return fs.readdirSync(scriptsDir(root)).filter((n) => !n.startsWith(".") && isScriptName(n)).sort();
	} catch {
		return [];
	}
}

/**
 * HOME and PATH, nothing else. PATH keeps only absolute entries outside the house: an empty or relative one would let a
 * script's bare `git` run a file a persona wrote, once the script has changed into work/.
 */
export function jobEnv(root: string): { HOME: string; PATH: string } {
	const house = root.toLowerCase() + path.sep;
	const keep = (process.env.PATH ?? "").split(":").filter((e) => path.isAbsolute(e) && !`${path.resolve(e).toLowerCase()}${path.sep}`.startsWith(house));
	return { HOME: os.homedir(), PATH: keep.length ? keep.join(":") : FALLBACK_PATH };
}

const unique = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);
const cleaned = (text: string) => escapeControls(text.replace(/\r\n/g, "\n"));

/**
 * Runs a job's script in the persona's own container: its workspace, or a throwaway container (src/workspace.ts, src/shell-container.ts).
 * `script` is the file's bytes; the runner never falls back to this Mac.
 */
export type BoxedRunner = (persona: Persona, script: Buffer, ms: number, signal: AbortSignal) => Promise<ShellResult>;

/** Where a persona's jobs run: in its container when its shell works in one, else on this Mac as before. */
export const jobPlace = (p: Persona): "workspace" | "container" | "mac" => (p.tools.includes("shell") ? effectiveRunsOn(p) : "mac");

/** The largest script sent into a container: it travels in the command line the guest reads (at most 1 MB), base64-encoded. */
export const MAX_BOXED_SCRIPT = 512 * 1024;

/**
 * The command that runs a script's bytes in a container: written to a fresh folder in the guest's /tmp, made executable and run
 * there, so a shebang works as on the Mac, with the working folder the container's own (/ws, or work/).
 */
export function boxedCommand(script: Buffer): string {
	return `d=$(mktemp -d /tmp/bots-job.XXXXXX) && printf %s '${script.toString("base64")}' | base64 -d > "$d/job" && chmod 700 "$d/job" && "$d/job"; s=$?; rm -rf "$d"; exit $s`;
}

/** A job that started: its stop kills the tree and leaves the claim without a result, for the next start to tell the owner. */
type Running = { stop(): void; done: Promise<void> };

export class Jobs {
	/** Each running job by persona/id: at most one of each. */
	readonly running = new Map<string, Running>();
	/** Why a job's script is refused, as last told to the owner, so a job every minute does not repeat it. */
	private refused = new Map<string, string>();
	private closing = false;
	private house: House;
	private log: (line: string) => void;
	private now: () => number;
	private notice: (text: string, id: string, about?: string) => void;
	/** When a script card added this job: a fire due before then is not this job's to make, also inside the catch-up window. */
	private addedAt: (persona: string, job: string) => number | undefined;
	/** Runs a job of a persona whose shell works in a container; absent, every job runs on this Mac. */
	private boxed?: BoxedRunner;
	constructor(house: House, log: (line: string) => void, now: () => number, notice: (text: string, id: string, about?: string) => void, addedAt: (persona: string, job: string) => number | undefined = () => undefined, boxed?: BoxedRunner) {
		this.addedAt = addedAt;
		if (boxed) this.boxed = boxed;
		this.house = house;
		this.log = log;
		this.now = now;
		this.notice = notice;
	}

	private claimFile(id: string): string {
		return path.join(this.house.runsDir(), "jobs", `${id}.json`);
	}

	/** Whether the fire of this claim was started here or by an earlier process. */
	claimed(id: string): boolean {
		return fs.existsSync(this.claimFile(id));
	}

	/**
	 * Fires what is due in (since, now], the latest per job, by the rules of the owner's own schedules. `paused`: the owner's pause
	 * of a persona (src/owner-pause.ts), whose fires are skipped, and when its last pause ended, which a fire is never looked for before.
	 */
	pass(personas: Iterable<Persona>, since: number, now: number, paused?: { held(id: string): boolean; resumed(id: string): number | undefined }): void {
		if (this.closing) return;
		// A script has real effects: after a sleep or a stall it stays inside the catch-up window, as it does at startup.
		const from = Math.max(since, now - CATCH_UP_MS);
		for (const p of personas) {
			const held = paused?.held(p.id) ?? false;
			const start = Math.max(from, paused?.resumed(p.id) ?? -Infinity);
			for (const job of p.jobs)
				for (const { due } of alexDue([job.cron], Math.max(start, this.addedAt(p.id, job.id) ?? -Infinity), now)) {
					if (held) {
						const id = claimId(p.id, job.id, due);
						if (!fs.existsSync(this.claimFile(id))) this.log(`EVENT job-skip ${p.id} ${job.id} ${id}: paused`);
						continue;
					}
					this.fire(p, job, due);
				}
		}
	}

	private fire(p: Persona, job: Job, due: number): void {
		const persona = p.id;
		const id = claimId(persona, job.id, due);
		const file = this.claimFile(id);
		if (fs.existsSync(file)) return;
		const key = `${persona}/${job.id}`;
		if (this.running.has(key)) {
			this.log(`EVENT job-skip ${persona} ${job.id} ${id}: the last run is still going`);
			return;
		}
		const problem = scriptProblem(this.house.root, job.script);
		if (problem) {
			this.log(`WARN job ${persona} ${job.id}: not run, script ${job.script}: ${problem}`);
			if (this.refused.get(key) !== problem) {
				this.refused.set(key, problem);
				// The id is the job's, the reason's and the day's, not the slot's: the runtime writes a notice once per id, so a restart on the
				// same day does not repeat it, and a job that breaks the same way again on a later day is still heard of.
				this.notice(`Job ${job.id} of ${persona} did not run: script ${job.script}: ${problem}. It is checked again at each fire; you hear about it again only if the reason changes.`, `job-refused-${unique(`${persona}/${job.id}/${job.script}/${problem}/${new Date(this.now()).toISOString().slice(0, 10)}`)}`, persona);
			}
			return;
		}
		this.refused.delete(key);
		const claim: Claim = { id, persona, job: job.id, script: job.script, due: new Date(due).toISOString(), claimed_at: new Date(this.now()).toISOString() };
		try {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			const fd = fs.openSync(file, "wx", 0o644);
			try {
				fs.writeSync(fd, JSON.stringify(claim, null, 2));
				fs.fsyncSync(fd);
			} finally {
				fs.closeSync(fd);
			}
			// The file's name has to survive too, or a restart inside the catch-up window would run it again.
			const dir = fs.openSync(path.dirname(file), "r");
			try {
				fs.fsyncSync(dir);
			} finally {
				fs.closeSync(dir);
			}
		} catch (err) {
			// Taken already, or no way to claim it: either way it does not run.
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") this.log(`ERROR job ${id}: could not claim it: ${(err as Error).message}`);
			return;
		}
		const place = jobPlace(p);
		if (place !== "mac" && this.boxed) this.startBoxed(p, place, job, claim, file, key);
		else this.start(persona, job, claim, file, key);
	}

	/** A job of a persona whose shell works in a container: its script runs there, never on this Mac, under the same claim, timeout and report. */
	private startBoxed(p: Persona, place: "workspace" | "container", job: Job, claim: Claim, file: string, key: string): void {
		const persona = p.id;
		this.log(`EVENT job-start ${persona} ${job.id} ${claim.id} script=${job.script} in=${place}`);
		const abort = new AbortController();
		let stopped = false;
		const running: Running = { stop: () => ((stopped = true), abort.abort()), done: Promise.resolve() };
		this.running.set(key, running);
		running.done = (async () => {
			let r: ShellResult | undefined;
			let spawnError: string | undefined;
			try {
				const bytes = fs.readFileSync(path.join(scriptsDir(this.house.root), job.script));
				if (bytes.length > MAX_BOXED_SCRIPT) spawnError = `the script is over ${MAX_BOXED_SCRIPT / 1024} KB, the most that goes into a container`;
				else r = await this.boxed!(p, bytes, job.timeoutMs, abort.signal);
			} catch (err) {
				spawnError = (err as Error).message;
			} finally {
				this.running.delete(key);
			}
			if (stopped) return;
			// A command the container did not run says so in its stderr ("Not run: ..."): a failure, with that line, as a spawn error is on the Mac.
			const notRun = r && r.exit_code === null && !r.timed_out && r.stderr.startsWith("Not run:");
			try {
				this.report(persona, job, claim, file, {
					code: r?.exit_code ?? null,
					signal: null,
					timedOut: r?.timed_out ?? false,
					...(spawnError !== undefined ? { spawnError } : notRun ? { spawnError: r!.stderr.slice("Not run: ".length).split("\n")[0] } : {}),
					stdout: r?.stdout ?? "",
					total: Buffer.byteLength(r?.stdout ?? ""),
					stderr: (r?.stderr ?? "").slice(-STDERR_TAIL),
				});
			} catch (err) {
				this.log(`ERROR job ${claim.id}: ${(err as Error).message}`);
			}
		})();
	}

	private start(persona: string, job: Job, claim: Claim, file: string, key: string): void {
		const label = `${persona} ${job.id} ${claim.id}`;
		this.log(`EVENT job-start ${label} script=${job.script}`);
		const head: Buffer[] = [];
		let kept = 0;
		let total = 0;
		let tail: Buffer = Buffer.alloc(0);
		let timedOut = false;
		let stopped = false;
		let spawnError: string | undefined;
		// In the map before anything can finish, so a spawn that fails at once cannot leave an entry behind.
		const running: Running = { stop: () => {}, done: Promise.resolve() };
		this.running.set(key, running);
		running.done = new Promise<void>((resolve) => {
			let over = false;
			let timer: NodeJS.Timeout | undefined;
			const finish = (code: number | null, signal: NodeJS.Signals | null) => {
				if (over) return;
				over = true;
				clearTimeout(timer);
				this.running.delete(key);
				try {
					// The runtime closing killed it: the claim keeps no result, so the next start tells the owner it may not have finished.
					if (!stopped) this.report(persona, job, claim, file, { code, signal, timedOut, spawnError, stdout: Buffer.concat(head).toString("utf8"), total, stderr: tail.toString("utf8") });
				} catch (err) {
					this.log(`ERROR job ${claim.id}: ${(err as Error).message}`);
				}
				resolve();
			};
			let child: ReturnType<typeof spawn>;
			try {
				// spawn, not execFile: execFile either buffers everything or kills the script at maxBuffer. No shell either way.
				child = spawn(path.join(scriptsDir(this.house.root), job.script), [], { cwd: scriptsDir(this.house.root), env: jobEnv(this.house.root), detached: true, stdio: ["ignore", "pipe", "pipe"], shell: false });
			} catch (err) {
				spawnError = (err as Error).message;
				finish(null, null);
				return;
			}
			// First, and before any use of stdio: at EMFILE node returns from spawn with neither, and reports it here on the next tick.
			child.on("error", (err) => {
				spawnError = err.message;
				if (!child.pid) finish(null, null);
			});
			// A script's own background child must not outlive it, nor hold the job open through a pipe it inherited.
			const dropPipes = (ms: number) =>
				setTimeout(() => {
					child.stdout?.destroy();
					child.stderr?.destroy();
				}, ms).unref();
			const kill = () => {
				if (child.pid) killTree(child.pid, GRACE_MS);
				dropPipes(GRACE_MS + 500);
			};
			running.stop = () => {
				stopped = true;
				kill();
			};
			timer = setTimeout(() => {
				timedOut = true;
				this.log(`EVENT job-timeout ${label}`);
				kill();
			}, job.timeoutMs).unref();
			if (child.pid) {
				claim.pid = child.pid;
				try {
					writeAtomic(file, JSON.stringify(claim, null, 2));
				} catch {}
			}
			child.stdout?.on("data", (d: Buffer) => {
				total += d.length;
				if (kept < MAX_STDOUT) {
					const part = d.subarray(0, MAX_STDOUT - kept);
					head.push(part);
					kept += part.length;
				}
			});
			child.stderr?.on("data", (d: Buffer) => {
				tail = Buffer.concat([tail, d]).subarray(-STDERR_TAIL);
			});
			child.on("exit", () => {
				if (child.pid) killTree(child.pid, 0);
				dropPipes(DRAIN_MS);
			});
			child.on("close", finish);
		});
	}

	/** Delivery comes before the result: a crash between them repeats nothing, and at worst says "may not have finished". */
	private report(persona: string, job: Job, claim: Claim, file: string, r: { code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; spawnError?: string; stdout: string; total: number; stderr: string }): void {
		const failed = r.timedOut || r.spawnError !== undefined || r.code !== 0;
		// Capped after escaping: a control character becomes eight bytes, and the cap is what the reader gets.
		const clean = cleaned(r.stdout);
		const capped = truncateBytes(clean, MAX_STDOUT);
		const cut = r.total > MAX_STDOUT || capped !== clean;
		const status: Result["status"] = r.timedOut ? "timeout" : failed ? "failed" : "ok";
		if (failed) {
			const how = r.timedOut ? "it ran past its timeout and was killed" : r.spawnError !== undefined ? `it could not start: ${r.spawnError}` : r.signal ? `it was killed by ${r.signal}` : `it exited ${r.code}`;
			const stderr = r.stderr.trim() ? `\n\nThe last of its stderr:\n\n${quote(r.stderr.trim())}` : "";
			this.notice(`Job ${job.id} of ${persona} (script ${job.script}) failed: ${cleaned(how)}.${stderr}`, claim.id, persona);
		} else if (r.stdout.trim()) {
			const body = capped + (cut ? `\n[output cut at ${MAX_STDOUT} of ${r.total} bytes]` : "");
			if (job.to === "persona" && this.house.isPersona(persona)) {
				if (!this.house.exists(persona, claim.id))
					this.house.write({ id: claim.id, from: "bots", to: persona, thread: claim.id, hop: 0, created: new Date(this.now()).toISOString(), kind: "job", note: `script ${job.script}` }, body);
			} else this.notice(`Job ${job.id} of ${persona} (script ${job.script}):\n\n${quote(body)}`, claim.id, persona);
		}
		this.log(`EVENT job-done ${persona} ${job.id} ${claim.id} ${status} stdout=${r.total}`);
		claim.result = { status, ended: new Date(this.now()).toISOString(), code: r.code, signal: r.signal, stdout_bytes: r.total, cut };
		writeAtomic(file, JSON.stringify(claim, null, 2));
	}

	/**
	 * A claim with no result means the last process went down with the job running (a crash, or a close that killed it):
	 * one notice, and it is marked so it is never told or run again. Its process group is stopped first, if a process in
	 * it still names the script (a reused pid does not).
	 */
	recover(): void {
		const dir = path.join(this.house.runsDir(), "jobs");
		let names: string[] = [];
		try {
			names = fs.readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) {
			if (!/^job-.*\.json$/.test(name)) continue;
			const file = path.join(dir, name);
			let claim: Claim;
			try {
				claim = JSON.parse(fs.readFileSync(file, "utf8"));
			} catch {
				claim = { id: name.slice(0, -5) };
			}
			if (claim.result) continue;
			const script = claim.script ? path.join(scriptsDir(this.house.root), claim.script) : undefined;
			let reaped = false;
			if (claim.pid && claim.pid > 1 && script) {
				try {
					reaped = execFileSync("/usr/bin/pgrep", ["-g", String(claim.pid), "-f", script.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")], { encoding: "utf8" }).trim() !== "";
				} catch {}
				if (reaped) killTree(claim.pid, GRACE_MS);
			}
			const what = claim.job ? `Job ${claim.job} of ${claim.persona} (script ${claim.script}, due ${claim.due ? localShort(Date.parse(claim.due)) : "unknown"})` : `A job (${claim.id})`;
			this.notice(`${what} was running when the runtime went down. It may not have finished, and it will not be run again.${reaped ? " What was left of it was stopped at this start." : ""}`, `job-lost-${unique(claim.id)}`, claim.persona || undefined);
			claim.result = { status: "interrupted", ended: new Date(this.now()).toISOString(), reaped };
			try {
				writeAtomic(file, JSON.stringify(claim, null, 2));
			} catch (err) {
				this.log(`ERROR job ${claim.id}: ${(err as Error).message}`);
			}
			this.log(`EVENT job-lost ${claim.id}${reaped ? " reaped" : ""}`);
		}
	}

	/** Kills every running job's tree and waits for them; each claim stays without a result (see recover). */
	async close(): Promise<void> {
		this.closing = true;
		for (const r of this.running.values()) r.stop();
		await Promise.all([...this.running.values()].map((r) => r.done));
	}
}
