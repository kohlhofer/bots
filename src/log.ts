// The process log: every line rt.log writes, with two limits on how it grows.
//
// Rotation. The launchd template sends stdout and stderr to ~/Library/Logs/bots.log, a file nothing rotates. When this process's stdout is a
// regular file it can name (the launchd path, matched by device and inode, or /proc/self/fd/1 on Linux), a file past LOG_MAX_BYTES is copied
// to `<file>.1` (the previous copy replaced) and cut to nothing in place, so launchd's descriptor stays valid. That needs the descriptor to append
// (launchd's does, and so does a shell's `>>`): one that writes at its own offset would leave a hole the size of the old file, so the first line
// after a cut is checked and rotation stops, with a WARN, when the file did not start again. A stdout that is a pipe or a socket (systemd's
// journal, a terminal) is never touched: journald rotates its own.
//
// Repeats. An ERROR or WARN line identical to one written in the last DEDUPE_MS is counted, not written; the count is written as one line when
// the window ends (the next repeat after it, or the sweep a minute later), so a failure that repeats every second costs a line per window.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Past this, the log is copied to `<file>.1` and cut: the two together stay under twice this. */
export const LOG_MAX_BYTES = 8 * 1024 * 1024;
/** How long an identical ERROR or WARN line is counted instead of written. */
export const DEDUPE_MS = 10 * 60_000;
/** How many distinct repeating lines are tracked; the oldest past it has its count written and is forgotten. */
export const DEDUPE_KEYS = 256;
/** The launchd template's log (launchd/bots.plist), relative to HOME. */
export const LAUNCHD_LOG = "Library/Logs/bots.log";

export type LogFile = { fd: number; path: string };

/** The file `fd` writes to when it is a regular file this process can name; undefined for a pipe, a socket, a terminal or a file it cannot. */
export function identifyLog(fd: number, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): LogFile | undefined {
	let st: fs.Stats;
	try {
		st = fs.fstatSync(fd);
	} catch {
		return undefined;
	}
	if (!st.isFile()) return undefined;
	const candidates: string[] = [];
	if (platform === "linux") {
		try {
			candidates.push(fs.readlinkSync(`/proc/self/fd/${fd}`));
		} catch {}
	}
	candidates.push(path.join(env.HOME ?? os.homedir(), LAUNCHD_LOG));
	for (const p of candidates) {
		try {
			const at = fs.statSync(p);
			if (at.dev === st.dev && at.ino === st.ino) return { fd, path: p };
		} catch {}
	}
	return undefined;
}

export type LogOpts = {
	write: (text: string) => void;
	now?: () => number;
	/** The file `write` lands in, rotated when it grows past `maxBytes`; none: never rotated. */
	file?: LogFile;
	maxBytes?: number;
	dedupeMs?: number;
};

type Seen = { since: number; quiet: number };

export class ProcessLog {
	private seen = new Map<string, Seen>();
	private rotating: boolean;
	private readonly now: () => number;
	private readonly maxBytes: number;
	private readonly dedupeMs: number;
	private readonly opts: LogOpts;

	constructor(opts: LogOpts) {
		this.opts = opts;
		this.now = opts.now ?? Date.now;
		this.maxBytes = opts.maxBytes ?? LOG_MAX_BYTES;
		this.dedupeMs = opts.dedupeMs ?? DEDUPE_MS;
		this.rotating = opts.file !== undefined;
	}

	/** Writes one line with its timestamp, unless it is an ERROR or WARN repeated inside its window. */
	line = (line: string): void => {
		const now = this.now();
		if (/^(ERROR|WARN)\b/.test(line)) {
			const e = this.seen.get(line);
			if (e && now - e.since < this.dedupeMs) {
				e.quiet++;
				return;
			}
			if (e?.quiet) this.emit(now, repeated(line, e.quiet, now - e.since));
			this.seen.delete(line);
			this.seen.set(line, { since: now, quiet: 0 });
			if (this.seen.size > DEDUPE_KEYS) {
				const [oldest, o] = this.seen.entries().next().value as [string, Seen];
				this.seen.delete(oldest);
				if (o.quiet) this.emit(now, repeated(oldest, o.quiet, now - o.since));
			}
		}
		this.emit(now, line);
	};

	/** Writes the count of every line whose window has ended (all of them with `all`) and forgets it; the timer calls it every minute. */
	sweep(all = false): void {
		const now = this.now();
		for (const [line, e] of this.seen) {
			if (!all && now - e.since < this.dedupeMs) continue;
			this.seen.delete(line);
			if (e.quiet) this.emit(now, repeated(line, e.quiet, now - e.since));
		}
	}

	private emit(now: number, line: string): void {
		this.opts.write(`${new Date(now).toISOString()} ${line}\n`);
		if (this.rotating) this.rotate(now);
	}

	private rotate(now: number): void {
		const f = this.opts.file as LogFile;
		try {
			if (fs.fstatSync(f.fd).size <= this.maxBytes) return;
			fs.copyFileSync(f.path, `${f.path}.1`);
			fs.ftruncateSync(f.fd, 0);
		} catch (err) {
			this.rotating = false;
			this.opts.write(`${new Date(now).toISOString()} WARN log not rotated, and not tried again until a restart: ${(err as Error).message}\n`);
			return;
		}
		const said = `${new Date(now).toISOString()} EVENT log rotated: the lines before this are in ${path.basename(f.path)}.1\n`;
		this.opts.write(said);
		try {
			// A descriptor that does not append wrote that line at the old end, past a hole: stop, or each cut makes another.
			if (fs.fstatSync(f.fd).size > this.maxBytes / 2) {
				this.rotating = false;
				this.opts.write(`${new Date(now).toISOString()} WARN log not rotated again until a restart: its stdout does not append (start it with >> or from the launchd template)\n`);
			}
		} catch {}
	}
}

function repeated(line: string, n: number, ms: number): string {
	return `${line} (repeated ${n} more time${n === 1 ? "" : "s"} in ${Math.max(1, Math.round(ms / 60_000))} min)`;
}

let shared: ProcessLog | undefined;

/** The log of this process, made once: stdout, rotated when it is a file it can name, with repeats counted. */
export function processLog(): (line: string) => void {
	if (!shared) {
		const log = new ProcessLog({ write: (t) => process.stdout.write(t), file: identifyLog(1) });
		setInterval(() => log.sweep(), 60_000).unref();
		process.once("exit", () => log.sweep(true));
		shared = log;
	}
	return shared.line;
}
