// `bots backup [file]` and `bots restore <file> <new folder>`: the whole house in one .tar.gz, and a house made from one.
//
// Safe while bots runs: a database in runs/ is copied through SQLite's own backup, which gives one consistent state however busy the file is, and
// every other file is read whole from one open file (bots replaces its files by rename, so that is never half of one). A file that moved to
// another folder while the backup walked past is caught by a second walk. work/ is written by personas' sandboxed commands at any moment, so
// it is read the way bots itself reads it, with no link followed on any part of the path (openConfined).
//
// Left out: keys and sign-ins, which are not in the house (~/.config/bots and the Keychain); a file in it whose name says it holds a key;
// links; the builds' clone, which the next build makes again; and what only the running process means (the lock, a command's settings).
//
// An archive is not trusted on the way back: it may come from anywhere. Everything is written into a new folder beside the target, only plain
// files and folders under checked names (src/tar.ts refuses links), each made new and never over another, and the folder takes the target's
// name once all of it is good and this bots can read its data format.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { backup, DatabaseSync } from "node:sqlite";
import { createGunzip, createGzip } from "node:zlib";
import { CMD } from "./cmd-name.ts";
import { DATA_FORMAT, readFormat } from "./data-format.ts";
import { House, listConfined, openConfined } from "./house.ts";
import { packageVersion } from "./release.ts";
import { END, header, readTar, TarError, trailer, type Entry } from "./tar.ts";

const MANIFEST = "bots-backup.json";
const TOP = "house";
/** A file up to this size is read whole before its header is written, so one that grows meanwhile is still right. */
const WHOLE = 64 * 1024 * 1024;
const MAX_ENTRIES = 5_000_000;

export type BackupIo = { out: (line: string) => void; err: (line: string) => void; now?: () => Date; /** For tests: called once the first walk is done. */ walked?: () => void };

/** A name that says the file holds a key or a password. */
export const secretName = (name: string): boolean => /^(\.env(\..+)?|\.netrc|\.npmrc|\.pypirc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|p12|pfx|keychain-db))$/i.test(name) && !/\.(example|sample|template)$/i.test(name);

/** What means something only to the process that runs, or is made again. */
const passing = (rel: string): boolean => rel === "builds" || rel === "runs/.srt-shell" || rel === "runs/pi-bots.lock" || rel === "runs/pi-bots.lock.start" || /(^|\/)\.[^/]+\.tmp$/.test(rel) || path.basename(rel) === ".DS_Store";

const isSqlite = (fd: number): boolean => {
	const b = Buffer.alloc(16);
	return fs.readSync(fd, b, 0, 16, 0) === 16 && b.toString("latin1") === "SQLite format 3\0";
};

const inside = (dir: string, p: string) => p === dir || p.startsWith(dir + path.sep);
const size = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const gone = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT" || / does not exist$/.test((err as Error).message);

type Left = { secrets: string[]; links: string[]; other: string[] };

async function* archive(house: House, scratch: string, left: Left, io: BackupIo, count: { files: number }): AsyncGenerator<Buffer> {
	const seen = new Set<string>();
	const work = (rel: string) => rel === "work" || rel.startsWith("work/");
	const list = (rel: string): fs.Dirent[] => {
		// `work` itself is the pinned folder every path in it is walked from; one that is a link is not followed.
		const names = rel !== "work" && work(rel) ? listConfined(house, rel) : fs.readdirSync(path.join(house.root, rel), { withFileTypes: true });
		return names.sort((a, b) => (a.name < b.name ? -1 : 1));
	};
	const open = (rel: string): { fd: number; st: fs.Stats } => {
		if (work(rel)) return openConfined(house, rel);
		const fd = fs.openSync(path.join(house.root, rel), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		return { fd, st: fs.fstatSync(fd) };
	};

	const mark = readFormat(house.root);
	const manifest = Buffer.from(`${JSON.stringify({ bots_backup: 1, made_at: (io.now?.() ?? new Date()).toISOString(), by: `v${packageVersion()}`, format: mark?.format ?? 1 }, null, 2)}\n`);
	yield header({ path: MANIFEST, dir: false, mode: 0o600, mtime: Date.now() / 1000, size: manifest.length });
	yield manifest;
	yield trailer(manifest.length);

	async function* file(rel: string): AsyncGenerator<Buffer> {
		let got: { fd: number; st: fs.Stats };
		try {
			got = open(rel);
		} catch (err) {
			if (gone(err)) return; // Moved since the folder was listed: the second walk finds where to.
			if ((err as NodeJS.ErrnoException).code === "ELOOP" || /symlink/.test((err as Error).message)) return void left.links.push(rel);
			throw err;
		}
		let { fd, st } = got;
		try {
			if (!st.isFile()) return void left.other.push(rel);
			if (rel.startsWith("runs/") && isSqlite(fd)) {
				const copy = path.join(scratch, "copy.sqlite");
				fs.rmSync(copy, { force: true });
				const db = new DatabaseSync(path.join(house.root, rel), { readOnly: true, timeout: 30_000 });
				try {
					// Every page in one step: a copy in several starts over at each write bots makes meanwhile.
					await backup(db, copy, { rate: 0x7fffffff });
				} finally {
					db.close();
				}
				fs.closeSync(fd);
				fd = fs.openSync(copy, "r");
				st = Object.assign(fs.fstatSync(fd), { mode: st.mode, mtimeMs: st.mtimeMs });
			}
			const entry: Entry = { path: `${TOP}/${rel}`, dir: false, mode: st.mode, mtime: st.mtimeMs / 1000, size: st.size };
			count.files++;
			if (st.size <= WHOLE) {
				const bytes = fs.readFileSync(fd);
				yield header({ ...entry, size: bytes.length });
				yield bytes;
				yield trailer(bytes.length);
				return;
			}
			yield header(entry);
			let at = 0;
			while (at < st.size) {
				const b = Buffer.allocUnsafe(Math.min(1024 * 1024, st.size - at));
				const n = fs.readSync(fd, b, 0, b.length, at);
				if (!n) throw new Error(`${rel} got shorter while it was read. Run ${CMD} backup again.`);
				at += n;
				yield b.subarray(0, n);
			}
			yield trailer(st.size);
		} finally {
			fs.closeSync(fd);
		}
	}

	async function* folder(rel: string): AsyncGenerator<Buffer> {
		let names: fs.Dirent[];
		try {
			names = list(rel);
		} catch (err) {
			if (gone(err) && rel) return;
			throw err;
		}
		if (!seen.has(`${rel}/`)) {
			seen.add(`${rel}/`);
			yield header({ path: rel ? `${TOP}/${rel}` : TOP, dir: true, mode: 0o755, mtime: Date.now() / 1000, size: 0 });
		}
		for (const d of names) {
			const at = rel ? `${rel}/${d.name}` : d.name;
			if (d.isDirectory()) {
				if (!passing(at)) yield* folder(at);
				continue;
			}
			if (seen.has(at) || passing(at)) continue;
			seen.add(at);
			// A database's own side files belong to the copy SQLite makes, not beside it.
			if (at.startsWith("runs/") && /\.sqlite-(wal|shm|journal)$/.test(at)) continue;
			if (d.isSymbolicLink()) left.links.push(at);
			else if (!d.isFile()) left.other.push(at);
			else if (secretName(d.name)) left.secrets.push(at);
			else yield* file(at);
		}
	}
	yield* folder("");
	io.walked?.();
	yield* folder("");
	yield END;
}

const named = (list: string[]) => `${list.slice(0, 5).join(", ")}${list.length > 5 ? ` and ${list.length - 5} more` : ""}`;

export async function backupCommand(houseDir: string, args: string[], io: BackupIo): Promise<number> {
	if (args.length > 1 || args[0]?.startsWith("-")) return io.err(`usage: ${CMD} backup [file]`), 64;
	if (!fs.existsSync(path.join(houseDir, "bots.yaml"))) return io.err(`There is no house at ${houseDir}. BOTS_HOUSE names another.`), 1;
	const house = new House(houseDir);
	const at = io.now?.() ?? new Date();
	const two = (n: number) => String(n).padStart(2, "0");
	const to = path.resolve(args[0] ?? `bots-backup-${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}.tar.gz`);
	const dir = path.dirname(to);
	if (!fs.existsSync(dir)) return io.err(`There is no folder ${dir}.`), 1;
	if (fs.existsSync(to)) return io.err(`${to} is there already. Name another file.`), 1;
	if (inside(house.root, fs.realpathSync(dir))) return io.err("A backup cannot be kept inside the house it is of. Name a file elsewhere."), 1;
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "bots-backup-"));
	const part = path.join(dir, `.${path.basename(to)}.${randomBytes(4).toString("hex")}.part`);
	const left: Left = { secrets: [], links: [], other: [] };
	const count = { files: 0 };
	try {
		const fd = fs.openSync(part, "wx", 0o600);
		fs.fchmodSync(fd, 0o600);
		await pipeline(Readable.from(archive(house, scratch, left, io, count), { objectMode: false }), createGzip({ level: 6 }), fs.createWriteStream(part, { fd, flush: true }));
		fs.linkSync(part, to); // Never over a file made meanwhile, which a rename would replace.
	} catch (err) {
		io.err(`The backup was not made: ${(err as Error).message}`);
		return 1;
	} finally {
		fs.rmSync(part, { force: true });
		fs.rmSync(scratch, { recursive: true, force: true });
	}
	io.out(`${to}`);
	io.out(`${count.files} files, ${size(fs.statSync(to).size)}. Only you can read it. It holds every conversation and memory in plain form, so keep it somewhere private.`);
	io.out("Not in it: your keys and sign-ins (~/.config/bots, and your connections' secrets), and what personas keep in a workspace of their own.");
	if (left.secrets.length) io.out(`Left out because the name says it holds a key: ${named(left.secrets)}`);
	if (left.links.length) io.out(`Left out because it is a link: ${named(left.links)}`);
	if (left.other.length) io.out(`Left out because it is not a plain file: ${named(left.other)}`);
	return 0;
}

/** Why `p` cannot be an entry's path, or undefined. Names are taken as they are: nothing is cleaned up into something allowed. */
function badPath(p: string): string | undefined {
	if (p.length > 4000 || p.includes("\0")) return "has a path no bots backup has";
	if (p.startsWith("/") || p.split("/").some((x) => x === "" || x === "." || x === "..")) return "has a path that leads out of the folder";
	return undefined;
}

export async function restoreCommand(args: string[], io: BackupIo): Promise<number> {
	if (args.length !== 2 || args.some((a) => a.startsWith("-"))) return io.err(`usage: ${CMD} restore <file> <new folder>`), 64;
	const from = path.resolve(args[0]);
	const to = path.resolve(args[1]);
	if (!fs.statSync(from, { throwIfNoEntry: false })?.isFile()) return io.err(`There is no file ${from}.`), 1;
	const there = fs.lstatSync(to, { throwIfNoEntry: false });
	if (there && (!there.isDirectory() || fs.readdirSync(to).length)) return io.err(`${to} is not an empty folder. Nothing was changed. Name a new one; to replace a house, stop bots and move the old one aside first.`), 1;
	const parent = path.dirname(to);
	if (!fs.existsSync(parent)) return io.err(`There is no folder ${parent}.`), 1;
	const tmp = fs.mkdtempSync(path.join(parent, `.${path.basename(to)}.restoring-`));
	const root = path.join(tmp, TOP);
	let files = 0;
	try {
		const disk = fs.statfsSync(parent);
		let room = disk.bavail * disk.bsize - 200e6;
		let entries = 0;
		let begun = false;
		const gunzip = createGunzip();
		const read = pipeline(fs.createReadStream(from), gunzip, async (stream: AsyncIterable<Buffer>) => {
			await readTar(stream, async (e, bytes) => {
				if (++entries > MAX_ENTRIES) throw new TarError("it holds too many files");
				if (!begun) {
					if (e.path !== MANIFEST || e.dir || e.size > 10_000) throw new TarError("bots backup did not make it");
					const parts: Buffer[] = [];
					for await (const b of bytes) parts.push(b);
					const m = JSON.parse(Buffer.concat(parts).toString("utf8")) as { bots_backup?: unknown; by?: unknown; format?: unknown } | null;
					if (!m || m.bots_backup !== 1 || !Number.isInteger(m.format)) throw new TarError("bots backup did not make it, or a much newer one did");
					if ((m.format as number) > DATA_FORMAT) throw new TarError(`a newer bots made it (${String(m.by).slice(0, 40)}, data format ${m.format}; this one reads up to ${DATA_FORMAT}). Update bots, then restore it`);
					begun = true;
					return;
				}
				const why = badPath(e.path);
				if (why || (e.path !== TOP && !e.path.startsWith(`${TOP}/`))) throw new TarError(`${JSON.stringify(e.path.slice(0, 200))} ${why ?? "is outside the house"}`);
				const file = path.join(tmp, e.path);
				if (e.dir) {
					fs.mkdirSync(file, { recursive: true });
					return;
				}
				room -= e.size;
				if (room < 0) throw new Error("there is not enough room on this disk");
				fs.mkdirSync(path.dirname(file), { recursive: true });
				// "wx": every file is new, so two entries that are one name here (Note.md and note.md on a Mac) are refused, not merged.
				const fd = fs.openSync(file, "wx", 0o600);
				try {
					for await (const b of bytes) for (let at = 0; at < b.length; ) at += fs.writeSync(fd, b, at);
					fs.fchmodSync(fd, (e.mode & 0o755) | 0o600);
					fs.futimesSync(fd, e.mtime, e.mtime);
				} finally {
					fs.closeSync(fd);
				}
				files++;
			});
		});
		await read;
		if (!fs.existsSync(path.join(root, "bots.yaml"))) throw new TarError("there is no bots.yaml in it");
		const mark = readFormat(root);
		if (mark && mark.format > DATA_FORMAT) throw new TarError(`a newer bots made it (data format ${mark.format}; this one reads up to ${DATA_FORMAT}). Update bots, then restore it`);
		if (there) fs.rmdirSync(to); // Refuses when something was put in it meanwhile.
		fs.renameSync(root, to);
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		const why = e.code === "EEXIST" ? "two files in it have the same name on this disk" : e.code?.startsWith("Z_") ? "it is damaged, or not a .tar.gz file" : e.message;
		io.err(`Nothing was restored: ${why}.`);
		return 1;
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
	io.out(`${files} files restored to ${to}`);
	io.out("Its plugins and scripts run as you, so start it only when you know where the backup comes from. Never run it and the house it was made from at the same time: both would do the same work.");
	io.out(`To try it here: BOTS_HOUSE=${JSON.stringify(to)} BOTS_PORT=7790 ${CMD} up. Keys, sign-ins and connections' secrets are not in a backup: on another computer, enter them again in Settings and Apps.`);
	return 0;
}
