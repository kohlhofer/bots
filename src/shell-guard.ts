// What a container command's writable folders hold that the Mac's tools obey, watched and reported, never changed. The Mac's sandbox
// (src/shell-box.ts) refuses writes to a list of dotfiles and git paths in every listed write folder; the container tool cannot mount a
// single file read-only, and the host must not act on what an untrusted guest left on disk (a link, a swapped folder), so the host
// only looks: before the command and after its container is gone it reads a fixed list of paths at the root of each listed write
// folder (not work/, which the Mac sandbox does not guard either) and says which differ. No directory is listed, nothing is
// followed, written, restored or deleted. Protected folders that exist are mounted read-only instead (`containerMounts`), which the
// VM enforces.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { GIT_OBEYED, OBEYED } from "./shell-box.ts";
import { escapeControls } from "./text.ts";
import { type Owner } from "./owner.ts";

/** Files over this are recorded by size, time and inode only. */
export const MAX_BYTES = 1024 * 1024;
/** The names a notice lists, and the longest one. */
export const MAX_NAMES = 5;
const MAX_NAME = 100;

/** Folders in the Mac's lists: shown read-only when they exist, and watched only for appearing or being replaced. */
export const PROTECTED_DIRS = [".vscode", ".idea", ".claude/commands", ".claude/agents"];
const GIT_DIRS = ["hooks", "modules", "worktrees"];
/** The files of the Mac's lists that sit directly at a folder's root, and in its `.git`. */
export const WATCHED: string[] = [...OBEYED.filter((n) => !PROTECTED_DIRS.includes(n)), ...GIT_OBEYED.filter((n) => !GIT_DIRS.includes(n)).map((n) => `.git/${n}`), ...PROTECTED_DIRS, ...GIT_DIRS.map((g) => `.git/${g}`)];

type Rec = { kind: "absent" | "notplain" | "link" | "dir" | "other" } | { kind: "file"; size: number; mtime: number; ino: number; sha?: string };
export type Folder = { dir: string; work: boolean };
export type Guard = { folders: { dir: string; before: Map<string, Rec> }[] };
export type Changed = { dir: string; names: string[] };

const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/** Whether every component from `dir` down to the parent of `rel` is a real folder, by lstat alone: "yes", "no" (a link or a file), or "gone". */
export function chain(dir: string, rel: string[]): "yes" | "no" | "gone" {
	let p = dir;
	for (let i = -1; i < rel.length - 1; i++) {
		if (i >= 0) p = path.join(p, rel[i]);
		try {
			if (!fs.lstatSync(p).isDirectory()) return "no";
		} catch (err) {
			return (err as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : "no";
		}
	}
	return "yes";
}

/** What is at `dir/rel` now, without following anything. */
function record(dir: string, rel: string): Rec {
	const parts = rel.split("/");
	const c = chain(dir, parts);
	if (c !== "yes") return { kind: c === "gone" ? "absent" : "notplain" };
	const p = path.join(dir, ...parts);
	let st: fs.Stats;
	try {
		st = fs.lstatSync(p);
	} catch (err) {
		return { kind: (err as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "notplain" };
	}
	if (st.isSymbolicLink()) return { kind: "link" };
	if (st.isDirectory()) return { kind: "dir" };
	if (!st.isFile()) return { kind: "other" };
	const rec: Rec = { kind: "file", size: st.size, mtime: st.mtimeMs, ino: st.ino };
	if (st.size <= MAX_BYTES) {
		try {
			const fd = fs.openSync(p, fs.constants.O_RDONLY | NO_FOLLOW | fs.constants.O_NONBLOCK);
			try {
				const fst = fs.fstatSync(fd);
				if (fst.isFile() && fst.size <= MAX_BYTES) rec.sha = createHash("sha256").update(fs.readFileSync(fd)).digest("hex");
			} finally {
				fs.closeSync(fd);
			}
		} catch {}
	}
	return rec;
}

function scan(dir: string): Map<string, Rec> {
	const out = new Map<string, Rec>();
	for (const rel of WATCHED) out.set(rel, record(dir, rel));
	return out;
}

/** The writable folders a command gets, except work/: what each holds of the watched paths now. */
export function snapshot(folders: Folder[]): Guard {
	const seen = new Set<string>();
	const own = folders.filter((f) => !f.work && !seen.has(f.dir) && seen.add(f.dir));
	return { folders: own.map((f) => ({ dir: f.dir, before: scan(f.dir) })) };
}

const same = (a: Rec, b: Rec) => {
	if (a.kind !== b.kind) return false;
	// A folder is the same folder while it stays one: its contents are the VM's business (read-only) or not watched.
	if (a.kind !== "file" || b.kind !== "file") return true;
	return a.size === b.size && a.mtime === b.mtime && a.ino === b.ino && a.sha === b.sha;
};

/** After the container is gone: every watched path that changed, appeared, disappeared or became a link, by folder. Changes nothing. */
export function compare(g: Guard): Changed[] {
	const out: Changed[] = [];
	for (const f of g.folders) {
		const after = scan(f.dir);
		const names = [...f.before].filter(([rel, b]) => !(b.kind === "notplain" && after.get(rel)!.kind === "notplain") && !same(b, after.get(rel)!)).map(([rel]) => rel);
		if (names.length) out.push({ dir: f.dir, names });
	}
	return out;
}

/** One stderr line for each changed path, for the persona. */
export const lines = (changed: Changed[], owner: Owner): string[] => changed.flatMap((c) => c.names.map((n) => `[sandbox] ${escapeControls(path.join(c.dir, n))} was changed by this command. Your Mac's tools obey that file; ${owner.name} has been told.`));

const cut = (s: string) => (s.length > MAX_NAME ? `${s.slice(0, MAX_NAME)}...` : s);

/** The notice to the owner for one folder. */
export function noticeText(bot: string, c: Changed): string {
	const n = c.names.length;
	const shown = c.names.slice(0, MAX_NAMES).map((x) => cut(escapeControls(x)));
	const more = n > MAX_NAMES ? ` and ${n - MAX_NAMES} more` : "";
	return `${cut(escapeControls(bot))}'s shell changed ${n} ${n === 1 ? "file" : "files"} your Mac's tools obey in ${cut(escapeControls(c.dir))}: ${shown.join(", ")}${more}. Look before you run git or an editor there.`;
}
