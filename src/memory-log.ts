// The ledger of memory rewrites: one JSON line in runs/memory-changes.jsonl for each bots_rewrite_memory that changed
// memory.md, with a diff, the lines the rewrite left out (a heuristic over words, annotation only: nothing is carried
// back and no rewrite is refused) and a snapshot of the old file in personas/<id>/memory.history/.
import fs from "node:fs";
import path from "node:path";
import { cappedDiff } from "./diff.ts";
import { statConfined, writeAtomic, type House } from "./house.ts";
import { terms } from "./recall.ts";
import { chars, truncateBytes } from "./text.ts";

export const MAX_MEMORY_DIFF = 8 * 1024;
/** A snapshot is kept while it is among the newest KEEP_SNAPSHOTS or younger than KEEP_DAYS. */
export const KEEP_SNAPSHOTS = 8;
export const KEEP_DAYS = 14;
const DAY_MS = 86_400_000;
/** The dropped lines a change stores are capped by their total bytes, the lines worth keeping first. */
const MAX_DROPPED_BYTES = 12 * 1024;
const MAX_LINE = 300;
/** A line whose words are found in no single new line at least this far is dropped. */
const MATCH = 0.6;
const STOP = new Set(["the", "a", "an", "in", "on", "of", "to", "and", "or", "is", "for", "at", "with", "it"]);

/** `keep` says why the owner may want the line back: stamped in the last KEEP_DAYS, names a work/ file that exists, or an open task. */
export type DroppedLine = { text: string; keep?: "recent" | "work" | "task" };
export type MemoryChange = {
	/** Names the change, so a rerun after a crash logs it once. */
	id: string;
	at: string;
	persona: string;
	/**
	 * `archived`: bots moved lines to memory.archive.md (src/memory-archive.ts); `dropped` is then empty and `moved` lists them.
	 * `edited`: the owner changed it on the Setup page (src/memory-edit.ts); `by` is the owner's id.
	 */
	action: "rewritten" | "archived" | "edited";
	by: string;
	run?: string;
	/** Made by a weekly review. */
	review?: true;
	before_chars: number;
	after_chars: number;
	dropped: DroppedLine[];
	/** How many lines the rewrite dropped, before `dropped` was capped. */
	dropped_total?: number;
	/** The new memory is under 40% of the old. */
	shrink?: true;
	/** An `archived` change: the lines moved, and why each moved. */
	moved?: { text: string; why: "full" | "expired" }[];
	/** The old memory.md, relative to the house root; absent when there was none. */
	snapshot?: string;
	diff: string;
};

export const memoryChangesFile = (house: House) => path.join(house.runsDir(), "memory-changes.jsonl");
const historyDir = (house: House, persona: string) => path.join(house.personaDir(persona), "memory.history");
export const snapshotFile = (house: House, persona: string, id: string) => path.join(historyDir(house, persona), `${id}.md`);

const ULID = /\b[0-9A-Za-z]{26}\b/g;
const WORK = /\bwork\/[^\s`"'<>()[\]|,;]+/g;
const STAMP = /^(\d{4}-\d{2}-\d{2}(?:[T ][0-9:.]+Z?)?)\s*/;

/** A line without its bullet and its leading date stamp; the stamp, when there was one. */
function split(line: string): { text: string; stamp?: string } {
	const t = line.trim().replace(/^[-*+]\s+/, "");
	const m = STAMP.exec(t);
	return m ? { text: t.slice(m[0].length), stamp: m[1] } : { text: t };
}

const wordsOf = (text: string): Set<string> => new Set(terms(text).filter((w) => !STOP.has(w)));
const workPaths = (text: string): string[] => [...text.matchAll(WORK)].map((m) => m[0].replace(/[.:!?]+$/, ""));
const ulids = (text: string): string[] => [...text.matchAll(ULID)].map((m) => m[0].toUpperCase());

/**
 * The lines of `old` the rewrite left out. A line is dropped when the best single line of `next` holds under 60% of its
 * words, or when it names an open task or an existing work/ file that `next` no longer names. Each dropped line says
 * why it may matter (`keep`). Lines with no words, headings and blanks are skipped.
 */
export function droppedAll(house: House, old: string, next: string, now: number, taskOpen: (id: string) => boolean): DroppedLine[] {
	const fresh = next.split("\n").map((l) => wordsOf(split(l).text)).filter((s) => s.size);
	const newPaths = new Set(workPaths(next));
	const newTasks = new Set(ulids(next));
	const exists = (rel: string) => {
		if (rel.includes("..")) return false;
		try {
			return statConfined(house, rel) !== undefined;
		} catch {
			return false;
		}
	};
	const out: DroppedLine[] = [];
	for (const raw of old.split("\n")) {
		if (!raw.trim() || /^\s*#/.test(raw)) continue;
		const { text, stamp } = split(raw);
		const words = wordsOf(text);
		if (!words.size) continue;
		const work = workPaths(text).filter(exists);
		const tasks = [...new Set(ulids(text))].filter(taskOpen);
		let best = 0;
		for (const f of fresh) {
			let hit = 0;
			for (const w of words) if (f.has(w)) hit++;
			best = Math.max(best, hit / words.size);
		}
		const lost = work.some((p) => !newPaths.has(p)) || tasks.some((t) => !newTasks.has(t));
		if (best >= MATCH && !lost) continue;
		const at = stamp ? Date.parse(stamp) : NaN;
		const keep = tasks.length ? "task" : work.length ? "work" : now - at >= 0 && now - at < KEEP_DAYS * DAY_MS ? "recent" : undefined;
		out.push({ text: truncateBytes(raw.trim(), MAX_LINE), ...(keep ? { keep } : {}) });
	}
	return out;
}

const RANK = { task: 0, work: 1, recent: 2 } as const;

/** The lines to store: the annotated ones first (task, work, recent, then none; file order within a rank), cut at about 12 KB. */
export function capDropped(all: DroppedLine[]): DroppedLine[] {
	const sorted = all.map((d, i) => ({ d, i })).sort((a, b) => (a.d.keep ? RANK[a.d.keep] : 3) - (b.d.keep ? RANK[b.d.keep] : 3) || a.i - b.i);
	const out: DroppedLine[] = [];
	let bytes = 0;
	for (const { d } of sorted) {
		bytes += Buffer.byteLength(d.text);
		if (out.length && bytes > MAX_DROPPED_BYTES) break;
		out.push(d);
	}
	return out;
}

/** `droppedAll`, capped. */
export const droppedLines = (house: House, old: string, next: string, now: number, taskOpen: (id: string) => boolean): DroppedLine[] => capDropped(droppedAll(house, old, next, now, taskOpen));

/** The change for replacing `old` with `next`, with its snapshot path and diff; the caller writes the snapshot. */
export function memoryChange(house: House, input: { id: string; at: string; persona: string; run?: string; review: boolean; old: string; next: string; now: number; taskOpen: (id: string) => boolean }): MemoryChange {
	const before = chars(input.old);
	const after = chars(input.next);
	const all = droppedAll(house, input.old, input.next, input.now, input.taskOpen);
	return {
		id: input.id,
		at: input.at,
		persona: input.persona,
		action: "rewritten",
		by: input.persona,
		...(input.run ? { run: input.run } : {}),
		...(input.review ? { review: true as const } : {}),
		before_chars: before,
		after_chars: after,
		dropped: capDropped(all),
		dropped_total: all.length,
		...(after < 0.4 * before ? { shrink: true as const } : {}),
		...(input.old ? { snapshot: path.relative(house.root, snapshotFile(house, input.persona, input.id)) } : {}),
		diff: cappedDiff(input.old, input.next, MAX_MEMORY_DIFF),
	};
}

/** Writes the old memory under the change's id (write-once, so a rerun keeps it), then prunes the history. */
export function writeSnapshot(house: House, persona: string, id: string, old: string, now: number): void {
	const file = snapshotFile(house, persona, id);
	if (!fs.existsSync(file)) writeAtomic(file, old);
	pruneHistory(house, persona, now);
}

/** Keeps the newest KEEP_SNAPSHOTS snapshots and any younger than KEEP_DAYS, whichever keeps more. */
function pruneHistory(house: House, persona: string, now: number): void {
	const dir = historyDir(house, persona);
	let names: string[] = [];
	try {
		names = fs.readdirSync(dir).filter((n) => n.endsWith(".md") && !n.startsWith(".")).sort();
	} catch {
		return;
	}
	for (const n of names.slice(0, Math.max(0, names.length - KEEP_SNAPSHOTS))) {
		try {
			if (now - fs.statSync(path.join(dir, n)).mtimeMs >= KEEP_DAYS * DAY_MS) fs.rmSync(path.join(dir, n), { force: true });
		} catch {}
	}
}

/** The dedupe window of logMemoryChange; the feed reads further back (readMemoryChanges). */
export const TAIL_BYTES = 256 * 1024;

/**
 * The last `bytes` of the ledger from the start of a line: the window begins one byte early, so that when it begins
 * exactly at a line start the byte before it is the newline that is skipped, not the line. "" when there is no file.
 */
export function ledgerTail(file: string, bytes = TAIL_BYTES): string {
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, "r");
		const size = fs.fstatSync(fd).size;
		const start = Math.max(0, size - bytes - 1);
		const buf = Buffer.alloc(size - start);
		fs.readSync(fd, buf, 0, buf.length, start);
		const text = buf.toString("utf8");
		if (start === 0) return text;
		const nl = text.indexOf("\n");
		return nl < 0 ? "" : text.slice(nl + 1);
	} catch {
		return "";
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

const KEEPS = new Set(["recent", "work", "task"]);

/** Parses ledger lines; a line that does not parse or has no persona, id and dropped list is skipped, and malformed dropped entries are removed. */
export const parseChanges = (text: string): MemoryChange[] => {
	const out: MemoryChange[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const c = JSON.parse(line) as MemoryChange;
			if (typeof c?.persona !== "string" || typeof c.id !== "string" || !Array.isArray(c.dropped)) continue;
			c.dropped = c.dropped
				.filter((d) => d && typeof d.text === "string")
				.map((d) => (d.keep === undefined || KEEPS.has(d.keep) ? d : { text: d.text }));
			out.push(c);
		} catch {}
	}
	return out;
};

const CHUNK = 256 * 1024;

/**
 * The last `records` complete non-blank lines of a file, oldest first, reading backward in 256 KB chunks until it has
 * seen enough line starts or `bytes` bytes. A line cut by the byte window is dropped, not returned half. [] when there is no file.
 */
export function readTailLines(file: string, opts: { records?: number; bytes?: number } = {}): string[] {
	const records = opts.records ?? Infinity;
	const bytes = opts.bytes ?? TAIL_BYTES;
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, "r");
		const size = fs.fstatSync(fd).size;
		const limit = Math.min(size, bytes + 1);
		let pos = size;
		let buf = Buffer.alloc(0);
		let newlines = 0;
		while (pos > size - limit && newlines < records + 1) {
			const n = Math.min(CHUNK, pos - (size - limit));
			const chunk = Buffer.alloc(n);
			fs.readSync(fd, chunk, 0, n, pos - n);
			for (const b of chunk) if (b === 10) newlines++;
			buf = Buffer.concat([chunk, buf]);
			pos -= n;
		}
		let text = buf.toString("utf8");
		if (pos > 0) {
			const nl = text.indexOf("\n");
			text = nl < 0 ? "" : text.slice(nl + 1);
		}
		const lines = text.split("\n").filter((l) => l.trim());
		return Number.isFinite(records) ? lines.slice(-records) : lines;
	} catch {
		return [];
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

/**
 * The changes logged, oldest first: at most the last `records`, from the ledger's last `bytes`, and, when `cap` is given,
 * as many of the newest as fit in `cap` bytes of JSON. Lines that do not parse are skipped.
 */
export function readMemoryChanges(house: House, opts: { records?: number; bytes?: number; cap?: number } = {}): MemoryChange[] {
	const lines = readTailLines(memoryChangesFile(house), { records: opts.records, bytes: opts.bytes });
	const all = parseChanges(lines.join("\n"));
	if (opts.cap === undefined) return all;
	let total = 0;
	let from = all.length;
	while (from > 0) {
		total += Buffer.byteLength(JSON.stringify(all[from - 1]));
		if (total > opts.cap && from < all.length) break;
		from--;
	}
	return all.slice(from);
}

/**
 * Appends `line` (which ends in a newline) to `file`. A torn previous append has no newline, so a fresh line starts first
 * and the half line cannot swallow this record.
 */
export function appendLine(file: string, line: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	let lead = "";
	try {
		const fd = fs.openSync(file, "r");
		try {
			const size = fs.fstatSync(fd).size;
			if (size > 0) {
				const last = Buffer.alloc(1);
				fs.readSync(fd, last, 0, 1, size - 1);
				if (last[0] !== 0x0a) lead = "\n";
			}
		} finally {
			fs.closeSync(fd);
		}
	} catch {}
	fs.appendFileSync(file, lead + line);
}

/**
 * Appends `record` as a line unless a line with its `id` is in the file's last 256 KB. A torn previous append has no
 * newline, so a fresh line starts first and it cannot swallow this one. Returns whether it was written.
 */
export function appendOnce(file: string, id: string, record: { id: string }): boolean {
	const tail = ledgerTail(file);
	for (const line of tail.split("\n")) {
		if (!line.includes(id)) continue;
		try {
			if ((JSON.parse(line) as { id?: unknown })?.id === id) return false;
		} catch {}
	}
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, `${tail && !tail.endsWith("\n") ? "\n" : ""}${JSON.stringify(record)}\n`);
	return true;
}

/** Appends the change unless one with its id is in the ledger's tail. Returns whether it was written. */
export const logMemoryChange = (house: House, change: MemoryChange): boolean => appendOnce(memoryChangesFile(house), change.id, change);
