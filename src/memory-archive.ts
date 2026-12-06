// The memory archive: when memory.md grows past memory_chars, its oldest stamped notes move to memory.archive.md beside it,
// and a note past its `until YYYY-MM-DD` moves there too. A line with no stamp (the owner's hand-written lines, the core a
// persona rewrote) is pinned and never moves for size; the newest stamped note never moves. When the pinned lines alone are
// over the budget nothing moves for size and the prompt shows the tail, as it always did. Each move is a line in
// runs/memory-changes.jsonl (action `archived`, by bots). Only lines already in memory.md move: a held note is never in it.
import fs from "node:fs";
import path from "node:path";
import { cappedDiff } from "./diff.ts";
import { ulid, type House } from "./house.ts";
import { writeAtomic } from "./fsx.ts";
import { logMemoryChange, MAX_MEMORY_DIFF, type MemoryChange } from "./memory-log.ts";
import { localDate } from "./records.ts";
import { chars } from "./text.ts";

export const ARCHIVE_NAME = "memory.archive.md";
export const archiveFile = (house: House, persona: string) => path.join(house.personaDir(persona), ARCHIVE_NAME);
export const hasArchive = (house: House, persona: string): boolean => fs.existsSync(archiveFile(house, persona));

/** Why a line moved: memory was over its budget (`full`), or the line's `until` date passed (`expired`). */
export type Moved = { text: string; why: "full" | "expired" };

/** The stamp bots_remember, a kept note and bots_ask write: `- 2026-12-04T09:30:00.000Z note`. */
const STAMPED = /^\s*[-*+]\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)\s/;
const UNTIL = /\buntil (\d{4}-\d{2}-\d{2})\b/gi;

/** The time a line is stamped with, or undefined for a pinned line. */
export function stampOf(line: string): number | undefined {
	const m = STAMPED.exec(line);
	if (!m) return undefined;
	const t = Date.parse(m[1]);
	return Number.isNaN(t) ? undefined : t;
}

/** The last `until YYYY-MM-DD` a line carries. */
export function untilOf(line: string): string | undefined {
	return [...line.matchAll(UNTIL)].at(-1)?.[1];
}

/** A line whose `until` day is before `today` (local YYYY-MM-DD): it holds through its own day. */
export const isExpired = (line: string, today: string): boolean => {
	const u = untilOf(line);
	return u !== undefined && u < today;
};

export type Plan = {
	/** memory.md without the moved lines. */
	keep: string;
	/** The lines that move, in file order. */
	moved: Moved[];
	/** The pinned lines and the newest note alone are over the budget: nothing moved for size, and the prompt shows the tail. */
	over: boolean;
};

/**
 * What archiving `memory` would do with a budget of `max` characters on local day `today`: expired lines move, then the
 * oldest stamped notes (the newest never) until it fits. When it cannot fit that way, no line moves for size.
 */
export function planArchive(memory: string, max: number, today: string): Plan {
	const lines = memory.split("\n");
	// The last split is what follows the final newline ("" for a file that ends in one): never a line of its own.
	const last = lines.length - 1;
	const out = new Set<number>();
	const why = new Map<number, Moved["why"]>();
	for (let i = 0; i < lines.length; i++)
		if (lines[i].trim() && isExpired(lines[i], today)) {
			out.add(i);
			why.set(i, "expired");
		}
	const size = (i: number) => chars(lines[i]) + (i < last ? 1 : 0);
	let total = chars(memory);
	for (const i of out) total -= size(i);
	let over = false;
	if (total > max) {
		const stamped = lines
			.map((l, i) => ({ i, t: out.has(i) ? undefined : stampOf(l) }))
			.filter((x): x is { i: number; t: number } => x.t !== undefined)
			.sort((a, b) => a.t - b.t || a.i - b.i);
		const candidates = stamped.slice(0, -1);
		const room = candidates.reduce((n, c) => n + size(c.i), 0);
		if (total - room > max) over = true;
		else
			for (const c of candidates) {
				if (total <= max) break;
				out.add(c.i);
				why.set(c.i, "full");
				total -= size(c.i);
			}
	}
	if (!out.size) return { keep: memory, moved: [], over };
	const keep = lines.filter((_, i) => !out.has(i)).join("\n");
	const moved = [...out].sort((a, b) => a - b).map((i) => ({ text: lines[i], why: why.get(i)! }));
	return { keep, moved, over };
}

/** The last `max` characters of memory, starting at a line boundary, and whether it was cut. */
export function memoryTail(memory: string, max: number): { tail: string; cut: boolean } {
	const cs = [...memory];
	if (cs.length <= max) return { tail: memory, cut: false };
	let tail = cs.slice(cs.length - max).join("");
	const nl = tail.indexOf("\n");
	if (nl >= 0 && nl + 1 < tail.length) tail = tail.slice(nl + 1);
	return { tail, cut: true };
}

/**
 * What the prompt shows of memory.md: without expired lines and, when it is over the budget, as the next save will leave it
 * (`waiting` older notes not shown yet); when the pinned lines alone are over, the tail (`cut`), as before archiving.
 */
export function memoryView(memory: string, max: number, now: number): { text: string; cut: boolean; waiting: number; expired: number } {
	const plan = planArchive(memory, max, localDate(now));
	const expired = plan.moved.filter((m) => m.why === "expired").length;
	if (!plan.over) return { text: plan.keep, cut: false, waiting: plan.moved.length - expired, expired };
	const { tail, cut } = memoryTail(plan.keep, max);
	return { text: tail, cut, waiting: 0, expired };
}

/** Lines of the archive file, or [] when there is none. */
export function readArchive(house: House, persona: string): string {
	try {
		return fs.readFileSync(archiveFile(house, persona), "utf8");
	} catch {
		return "";
	}
}

/** The move as planned: memoized by a tool, so a rerun after a crash moves and logs the same lines once. */
export type ArchiveStep = { id: string; at: string; moved: Moved[] };

/** Plans a move of `persona`'s memory now; undefined when nothing moves. */
export function planStep(house: House, persona: string, max: number, now: number): ArchiveStep | undefined {
	let memory = "";
	try {
		memory = fs.readFileSync(path.join(house.personaDir(persona), "memory.md"), "utf8");
	} catch {
		return undefined;
	}
	const plan = planArchive(memory, max, localDate(now));
	if (!plan.moved.length) return undefined;
	return { id: `mem_${ulid(now)}`, at: new Date(now).toISOString(), moved: plan.moved };
}

/**
 * Applies a planned move: appends to the archive each moved line not in it yet, then takes each out of memory.md (the first
 * copy still there), then logs the change once by its id. Idempotent, so a rerun of the same step does nothing twice. Returns
 * the change when one was logged now.
 */
export function applyStep(house: House, persona: string, step: ArchiveStep, extra: { run?: string } = {}): MemoryChange | undefined {
	const file = path.join(house.personaDir(persona), "memory.md");
	let old: string;
	try {
		old = fs.readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
	const archived = readArchive(house, persona);
	const have = new Set(archived.split("\n"));
	const add = step.moved.filter((m) => !have.has(m.text)).map((m) => m.text);
	if (add.length) fs.appendFileSync(archiveFile(house, persona), `${archived && !archived.endsWith("\n") ? "\n" : ""}${add.join("\n")}\n`);
	const lines = old.split("\n");
	for (const m of step.moved) {
		const at = lines.indexOf(m.text);
		if (at >= 0) lines.splice(at, 1);
	}
	const next = lines.join("\n");
	if (next !== old) writeAtomic(file, next);
	const change: MemoryChange = {
		id: step.id,
		at: step.at,
		persona,
		action: "archived",
		by: "bots",
		...(extra.run ? { run: extra.run } : {}),
		before_chars: chars(old),
		after_chars: chars(next),
		dropped: [],
		moved: step.moved,
		diff: cappedDiff(old, next, MAX_MEMORY_DIFF),
	};
	return next !== old && logMemoryChange(house, change) ? change : undefined;
}

/** Plans and applies at once, for a write outside a tool (the owner's Keep, a weekly review, the end of an upkeep). */
export function archiveMemory(house: House, persona: string, max: number, now: number, extra: { run?: string } = {}): MemoryChange | undefined {
	const step = planStep(house, persona, max, now);
	return step ? applyStep(house, persona, step, extra) : undefined;
}

/** The sentence a bots_remember result adds when lines moved. */
export function movedSentence(moved: Moved[], max: number): string {
	const full = moved.filter((m) => m.why === "full").length;
	const expired = moved.length - full;
	const parts: string[] = [];
	if (full) parts.push(`memory was over ${max} characters, so your ${full} oldest dated note${full === 1 ? "" : "s"} moved to ${ARCHIVE_NAME}`);
	if (expired) parts.push(`${expired} note${expired === 1 ? "" : "s"} past ${expired === 1 ? "its" : "their"} until date moved there${full ? " too" : ` (${ARCHIVE_NAME})`}`);
	const s = parts.join("; ");
	return `${s.charAt(0).toUpperCase()}${s.slice(1)}. recall finds ${moved.length === 1 ? "it" : "them"} there.`;
}
