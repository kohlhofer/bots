// File primitives every module writes and reads the house through: a whole file replaced atomically, a line appended to a
// log, a folder of JSON files read, and a file that does not parse moved aside instead of silently overwritten.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { quarantineReport } from "./house-log.ts";

export type WriteOpts = {
	/** The file's mode, set exactly (umask aside). Without it a new file takes the default 0666 less the umask. */
	mode?: number;
	/** Sync the file before the rename and its folder after: for a write that must survive a power cut. */
	fsync?: boolean;
	/** Runs after the temp file is written and before it replaces the file: a throw leaves the file as it was. */
	beforeRename?: () => void;
};

/** Syncs a folder, so a rename in it is on disk. */
export function syncDir(dir: string): void {
	const fd = fs.openSync(dir, "r");
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Writes `file` through a dotted temp file of a name of its own and a rename, so a reader (and a scanner, which skips dotfiles)
 * never sees half a file and two writers never share a temp. The temp is removed when anything fails.
 */
export function writeAtomic(file: string, data: string | Buffer, opts: WriteOpts = {}): void {
	const dir = path.dirname(file);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = path.join(dir, `.${path.basename(file)}.${randomBytes(8).toString("hex")}.tmp`);
	try {
		const fd = fs.openSync(tmp, "wx", opts.mode ?? 0o666);
		try {
			fs.writeFileSync(fd, data);
			if (opts.mode !== undefined) fs.fchmodSync(fd, opts.mode);
			if (opts.fsync) fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		opts.beforeRename?.();
		fs.renameSync(tmp, file);
	} catch (err) {
		fs.rmSync(tmp, { force: true });
		throw err;
	}
	if (opts.fsync) syncDir(dir);
}

/**
 * Appends `line` and a newline to `file`, making its folder. A file that does not end in a newline (a torn append) gets one
 * first, so the new line is not glued onto the torn one and lost with it. A file that cannot be looked at is appended to as it
 * is; a failed append throws.
 */
export function appendLine(file: string, line: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	let lead = "";
	try {
		const fd = fs.openSync(file, "r");
		try {
			const size = fs.fstatSync(fd).size;
			const last = Buffer.alloc(1);
			if (size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a) lead = "\n";
		} finally {
			fs.closeSync(fd);
		}
	} catch {}
	fs.appendFileSync(file, `${lead}${line}\n`);
}

/**
 * Moves a file that does not parse to `<name>.corrupt-<time>` beside it, so the next write cannot overwrite what was there
 * and the owner can look at it, and tells the report of the house it is in (src/house-log.ts) unless `tell` is false (a caller with a notice of its own). Returns the new path, or
 * undefined when the file was already gone.
 */
export function quarantine(file: string, why: string, now = Date.now(), tell = true): string | undefined {
	const to = `${file}.corrupt-${new Date(now).toISOString().replace(/[:.]/g, "-")}`;
	try {
		fs.renameSync(file, to);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err;
	}
	if (tell)
		try {
			quarantineReport(file)?.(file, to, why);
		} catch {}
	return to;
}

/** The parsed JSON of `file`; undefined when it is missing. A file that does not parse is quarantined and reads as missing. */
export function readJson(file: string): unknown {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
	try {
		return JSON.parse(text);
	} catch (err) {
		quarantine(file, (err as Error).message);
		return undefined;
	}
}

/**
 * Every `*.json` of `dir` (dotfiles aside) in name order, as `check` takes it: undefined from `check` skips the file. A file
 * that does not parse is quarantined (src/fsx.ts quarantine). A missing folder is empty.
 */
export function readJsonDir<T>(dir: string, check: (v: unknown, name: string) => T | undefined): T[] {
	let names: string[];
	try {
		names = fs.readdirSync(dir).sort();
	} catch {
		return [];
	}
	const out: T[] = [];
	for (const n of names) {
		if (n.startsWith(".") || !n.endsWith(".json")) continue;
		const v = readJson(path.join(dir, n));
		if (v === undefined) continue;
		const t = check(v, n);
		if (t !== undefined) out.push(t);
	}
	return out;
}
