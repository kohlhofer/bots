// Schedules, as files: a persona's own (personas/<id>/schedule.json, written by bots_schedule_set) and the owner's (the
// persona.md `bots.schedule`). One sweep fires both as messages from `bots`, kind `schedule`, with ids taken from the
// entry and the time it was due, so a fire is written once whatever restarts: `sched-<entry>-<UTC yyyymmddhhmm>` and
// `cron-<persona>-<UTC yyyymmddhhmm>`. A port of the retired Rust daemon's schedule and its sweep, and of the opencode plugin's checkSet.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Cron } from "croner";
import { PERSONA, type House, type Meta } from "./house.ts";
import { writeAtomic } from "./fsx.ts";
import { parseCron } from "./persona.ts";
import { chars, escapeControls, HIDDEN, pad } from "./text.ts";
import { cap } from "./owner.ts";

export const FILE = "schedule.json";
export const MAX_ENTRIES = 10;
export const NOTE_MAX = 200;
export const MAX_PER_DAY = 4;
export const MAX_PER_DAY_TOTAL = 8;
export const MAX_AHEAD_DAYS = 400;
/** A fire written this long after its time is late: the computer slept or bots was not running. */
export const LATE_AFTER_MS = 5 * 60_000;
/** A scheduled script is started this long after its time at most: it has real effects, and none is run for a time long past. Also how far a first start looks back. */
export const CATCH_UP_MS = 10 * 60_000;
/** After a sleep or a stop, a schedule's latest fire is still written, late, when it is at most this old (their ids make it safe). */
export const LATE_MAX_MS = 24 * 3_600_000;
/** What a late fire says of why. */
export const LATE_WHY = "the computer was asleep or bots was off";
/** The most fires of one schedule that are looked through. */
const MAX_LOOKED = 1000;

/** The fires of a cron in (since, now], oldest first, at most MAX_LOOKED of them. */
export function firesIn(cron: Cron, since: number, now: number): number[] {
	const out: number[] = [];
	for (let t = cron.nextRun(new Date(since))?.getTime(); t !== undefined && t <= now && out.length < MAX_LOOKED; t = cron.nextRun(new Date(t))?.getTime()) out.push(t);
	return out;
}

/** The latest fire of a cron in (since, now]: looked for close to now first, so a cron of every minute is not walked through a whole day. */
export function lastFire(cron: Cron, since: number, now: number): number | undefined {
	for (const back of [10 * 60_000, 2 * 3_600_000, Number.POSITIVE_INFINITY]) {
		const from = Math.max(since, now - back);
		const last = firesIn(cron, from, now).at(-1);
		if (last !== undefined) return last;
		if (from === since) return undefined;
	}
	return undefined;
}

export type When = { kind: "cron"; cron: string } | { kind: "once"; at: string };
export type Entry = { id: string; note: string; created?: string; updated?: string } & When;
export type Own = { entries: (Entry & { cronJob?: Cron })[]; errors: string[]; raw: string };


/** RFC 3339 in local time with its offset, to the second: 2026-11-07T09:00:00+01:00 (bots.js localIso). */
export function localSeconds(d: Date): string {
	const off = -d.getTimezoneOffset();
	const a = Math.abs(off);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${off < 0 ? "-" : "+"}${pad(Math.trunc(a / 60))}:${pad(a % 60)}`;
}

/** `Sat 2026-11-07 09:00`, local. */
export function localShort(ms: number): string {
	const d = new Date(ms);
	const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()];
	return `${day} ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** yyyymmddhhmm in UTC: the time part of a fire's id. */
export function utcStamp(ms: number): string {
	const d = new Date(ms);
	return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
}

function cronField(field: string, lo: number, hi: number): Set<number> | null {
	const out = new Set<number>();
	for (const part of field.split(",")) {
		const [range, step, extra] = part.split("/");
		if (extra !== undefined || (step !== undefined && !/^\d+$/.test(step))) return null;
		const by = step === undefined ? 1 : Number(step);
		let m: RegExpMatchArray | null;
		let from: number;
		let to: number;
		if (range === "*") [from, to] = [lo, hi];
		else if ((m = range.match(/^(\d+)$/))) [from, to] = [Number(m[1]), step === undefined ? Number(m[1]) : hi];
		else if ((m = range.match(/^(\d+)-(\d+)$/))) [from, to] = [Number(m[1]), Number(m[2])];
		else return null;
		if (by < 1 || from < lo || to > hi || from > to) return null;
		for (let v = from; v <= to; v += by) out.add(v);
	}
	return out;
}

const CRON_FIELDS: [string, number, number][] = [
	["minute", 0, 59],
	["hour", 0, 23],
	["day", 1, 31],
	["month", 1, 12],
	["weekday", 0, 7],
];

/** A five-field cron expression of numbers, *, `,`, `-` and `/`, and how many times a day it fires at most. */
export function checkCron(expr: string): { cron: string; fires: number } | { error: string } {
	const fields = expr.trim().split(/\s+/);
	if (fields.length !== 5) return { error: "a recurring when needs 5 fields: minute hour day month weekday" };
	if (!fields.every((f) => /^[0-9*,/-]+$/.test(f))) return { error: "use numbers, *, ',', '-' and '/' only in a recurring when" };
	const sets: Set<number>[] = [];
	for (const [i, [name, lo, hi]] of CRON_FIELDS.entries()) {
		const set = cronField(fields[i], lo, hi);
		if (!set) return { error: `not a valid cron expression: the ${name} field must be ${lo} to ${hi}` };
		sets.push(set);
	}
	const fires = sets[0].size * sets[1].size;
	if (fires > MAX_PER_DAY) return { error: `it fires ${fires} times a day; a recurring entry fires at most ${MAX_PER_DAY} times a day` };
	return { cron: fields.join(" "), fires };
}

/** `when` as a cron entry or a one-time entry, told apart by shape. */
export function parseWhen(raw: string, now: Date): (When & { fires: number }) | { error: string } {
	const when = String(raw ?? "").trim();
	if (!when) return { error: "when is empty" };
	if (!/^\d{4}-/.test(when)) {
		const c = checkCron(when);
		return "error" in c ? c : { kind: "cron", cron: c.cron, fires: c.fires };
	}
	let at: Date | undefined;
	let m: RegExpMatchArray | null;
	if ((m = when.match(/^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)$/))) {
		const [y, mo, d, h, mi] = m.slice(1).map(Number);
		const t = new Date(y, mo - 1, d, h, mi);
		// A date that rolled over (month 13) or a local time a clock change skips is not a time.
		if (t.getFullYear() === y && t.getMonth() === mo - 1 && t.getDate() === d && t.getHours() === h && t.getMinutes() === mi) at = t;
	} else if (/^\d{4}-\d\d-\d\d[Tt ]\d\d:\d\d:\d\d(\.\d+)?([Zz]|[+-]\d\d:\d\d)$/.test(when) && !Number.isNaN(Date.parse(when))) {
		at = new Date(Date.parse(when));
	}
	if (!at) return { error: "when must be a cron expression like 0 9 * * 1 or a time like 2026-11-07 09:00" };
	if (at.getTime() < now.getTime() + 60_000) return { error: "a one-time when must be at least a minute from now" };
	if (at.getTime() > now.getTime() + MAX_AHEAD_DAYS * 86_400_000) return { error: `a one-time when must be within ${MAX_AHEAD_DAYS} days` };
	return { kind: "once", at: localSeconds(at), fires: 0 };
}

/** The note as one line: newlines and the spaces around them become one space. */
export function cleanNote(note: string): { note: string } | { error: string } {
	if (HIDDEN.test(note)) return { error: "the note has control or bidi characters" };
	const line = note
		.split("\n")
		.map((s) => s.trim())
		.filter(Boolean)
		.join(" ");
	if (!line) return { error: "the note is empty" };
	if (chars(line) > NOTE_MAX) return { error: `the note is over ${NOTE_MAX} characters` };
	return { note: line };
}

const ID_ERROR = "the id must be 1 to 32 of a-z, 0-9, _ and -, starting with a letter or digit";

/** Every check bots_schedule_set makes on one entry. */
export function checkSet(id: string, note: string, when: string, now = new Date()): { entry: Entry; fires: number } | { error: string } {
	if (!PERSONA.test(String(id ?? ""))) return { error: ID_ERROR };
	const n = cleanNote(String(note ?? ""));
	if ("error" in n) return n;
	const w = parseWhen(when, now);
	if ("error" in w) return w;
	const { fires, ...rest } = w;
	return { entry: { id, ...rest, note: n.note } as Entry, fires };
}

/** A stored entry: as checkSet, except that a one-time entry may lie in the past (it fired). */
function validate(raw: Record<string, unknown>, now: number): { entry: Entry & { cronJob?: Cron }; fires: number } | { error: string } {
	for (const k of Object.keys(raw)) if (!["id", "kind", "cron", "at", "note", "created", "updated"].includes(k)) return { error: `unknown field \`${k}\`` };
	if (typeof raw.id !== "string" || !PERSONA.test(raw.id)) return { error: ID_ERROR };
	if (typeof raw.note !== "string") return { error: "missing field `note`" };
	const n = cleanNote(raw.note);
	if ("error" in n) return n;
	for (const f of ["created", "updated"] as const)
		if (raw[f] !== undefined && (typeof raw[f] !== "string" || Number.isNaN(Date.parse(raw[f] as string)))) return { error: `${f} is not an RFC 3339 time` };
	const base = { id: raw.id, note: n.note, created: raw.created as string | undefined, updated: raw.updated as string | undefined };
	if (raw.kind === "cron" && typeof raw.cron === "string" && raw.at === undefined) {
		const c = checkCron(raw.cron);
		if ("error" in c) return c;
		return { entry: { ...base, kind: "cron", cron: raw.cron, cronJob: parseCron(c.cron) }, fires: c.fires };
	}
	if (raw.kind === "once" && typeof raw.at === "string" && raw.cron === undefined) {
		const at = Date.parse(raw.at);
		if (Number.isNaN(at)) return { error: "at is not an RFC 3339 time" };
		if (at > now + MAX_AHEAD_DAYS * 86_400_000) return { error: `a one-time when must be within ${MAX_AHEAD_DAYS} days` };
		return { entry: { ...base, kind: "once", at: raw.at }, fires: 0 };
	}
	return { error: "kind must be cron with a cron field, or once with an at field" };
}

/** Reads `<dir>/schedule.json`. A missing file is an empty schedule; one that does not parse fires nothing and says why. */
export function loadOwn(dir: string, now: number): Own {
	const own: Own = { entries: [], errors: [], raw: "" };
	try {
		own.raw = fs.readFileSync(path.join(dir, FILE), "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") own.errors.push(`${FILE}: ${(err as Error).message}`);
		return own;
	}
	let file: { version?: unknown; entries?: unknown };
	try {
		file = JSON.parse(own.raw);
	} catch (err) {
		own.errors.push(`${FILE}: ${(err as Error).message}`);
		return own;
	}
	if (file?.version !== 1) {
		own.errors.push(`${FILE}: version ${JSON.stringify(file?.version)} is not 1`);
		return own;
	}
	const list = Array.isArray(file.entries) ? file.entries : [];
	let total = 0;
	for (const [i, value] of list.entries()) {
		const id = escapeControls(typeof value?.id === "string" ? value.id : "?");
		if (i >= MAX_ENTRIES) {
			own.errors.push(`${id}: more than ${MAX_ENTRIES} entries; ignored`);
			continue;
		}
		if (own.entries.some((e) => e.id === value?.id)) {
			own.errors.push(`${id}: the id is used twice`);
			continue;
		}
		const v = value && typeof value === "object" ? validate(value, now) : { error: "not an entry" };
		if ("error" in v) own.errors.push(`${id}: ${v.error}`);
		else if (total + v.fires > MAX_PER_DAY_TOTAL) own.errors.push(`${id}: with it the recurring entries fire more than ${MAX_PER_DAY_TOTAL} times a day`);
		else {
			total += v.fires;
			own.entries.push(v.entry);
		}
	}
	return own;
}

/** How an entry reads in the prompt and in a fire: `one-time, due Sat 2026-11-07 09:00` or `recurring, cron 0 9 * * 1`. */
export const describe = (e: Entry): string => (e.kind === "once" ? `one-time, due ${localShort(Date.parse(e.at))}` : `recurring, cron ${e.cron}`);

/** `Your note from 2026-11-05:`, dated when the persona last wrote the entry. */
export function noteLabel(written: string | undefined): string {
	if (!written || Number.isNaN(Date.parse(written))) return "Your note:";
	return `Your note from ${localShort(Date.parse(written)).slice(4, 14)}:`;
}

/** What the owner was told about: sha256 of the when and the note as serde writes them, first 16 hex digits. */
export function noticeKey(e: Entry): string {
	const when = e.kind === "cron" ? { kind: "cron", cron: e.cron } : { kind: "once", at: e.at };
	return createHash("sha256").update(JSON.stringify([when, e.note])).digest("hex").slice(0, 16);
}

/** The next fire after `now`: undefined for a one-time entry whose time has passed. */
export function nextFire(e: Own["entries"][number], now: number): number | undefined {
	if (e.kind === "once") {
		const at = Date.parse(e.at);
		return at > now ? at : undefined;
	}
	return e.cronJob?.nextRun(new Date(now))?.getTime();
}

export type Fire = { id: string; note: string; what: string; due: number; once: boolean; late: boolean; written?: string };

export const fireId = (f: Pick<Fire, "id" | "due">) => `sched-${f.id}-${utcStamp(f.due)}`;

/** Where the fires of a recurring entry begin: not before it was last set. */
export const setSince = (e: Pick<Entry, "created" | "updated">, since: number): number => Math.max(Date.parse(e.updated ?? e.created ?? "") || -Infinity, since);

/**
 * What is due at `now`: every one-time entry whose time has come, at any age (the caller skips the ones already
 * written), and the latest fire of each recurring entry in (since, now] that is also after the entry was last set.
 */
export function due(own: Own, since: number, now: number): Fire[] {
	const out: Fire[] = [];
	for (const e of own.entries) {
		let at: number | undefined;
		if (e.kind === "once") {
			const t = Date.parse(e.at);
			if (t <= now) at = t;
		} else if (e.cronJob) {
			at = lastFire(e.cronJob, setSince(e, since), now);
		}
		if (at !== undefined)
			out.push({ id: e.id, note: e.note, what: describe(e), due: at, once: e.kind === "once", late: now - at > LATE_AFTER_MS, written: e.updated ?? e.created });
	}
	return out;
}

/**
 * runs/schedule-skipped.json: persona → the ids of one-time fires skipped while it was paused or muted. A one-time entry is due at any
 * age, so without this it would fire after the resume (skipped means not saved up). An older release does not read the file.
 */
export const skippedFile = (runsDir: string) => path.join(runsDir, "schedule-skipped.json");

/** The skipped one-time fires on file; no file, or one that does not parse, is none. */
export function readSkipped(runsDir: string): Record<string, string[]> {
	try {
		const v = JSON.parse(fs.readFileSync(skippedFile(runsDir), "utf8")) as unknown;
		if (!v || typeof v !== "object" || Array.isArray(v)) return {};
		return Object.fromEntries(Object.entries(v).map(([k, ids]) => [k, Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : []]));
	} catch {
		return {};
	}
}

/** Notes a skipped one-time fire. `current`: the persona's one-time fire ids still on its schedule; the others are dropped. */
export function noteSkipped(runsDir: string, persona: string, id: string, current: string[]): void {
	const all = readSkipped(runsDir);
	all[persona] = [...new Set([...(all[persona] ?? []), id])].filter((x) => current.includes(x));
	fs.mkdirSync(runsDir, { recursive: true });
	writeAtomic(skippedFile(runsDir), JSON.stringify(all, null, 2) + "\n");
}

/** The fire as a message in the persona's inbox (the Rust daemon's schedule fire). */
export function writeFire(house: House, persona: string, fire: Fire): Meta {
	const id = fireId(fire);
	const late = fire.late ? `late: ${LATE_WHY}` : undefined;
	const meta: Meta = { id, from: "bots", to: persona, thread: id, hop: 0, created: new Date().toISOString(), kind: "schedule", ...(late ? { note: late } : {}), schedule: fire.id };
	// The note is the persona's own words, so it is quoted under a label, not said by bots.
	let body = `Your schedule ${fire.id} fired (${fire.what}).`;
	if (late) body += ` It was due ${localShort(fire.due)} and fired late: ${LATE_WHY}.`;
	body += ` ${noteLabel(fire.written)}\n\n> ${fire.note}\n`;
	house.write(meta, body);
	return meta;
}

/** The owner's cron from persona.md: for each expression, its latest fire in (since, now]. */
export function alexDue(exprs: string[], since: number, now: number): { expr: string; due: number }[] {
	const out: { expr: string; due: number }[] = [];
	for (const expr of exprs) {
		const last = lastFire(parseCron(expr), since, now);
		if (last !== undefined) out.push({ expr, due: last });
	}
	return out.sort((a, b) => a.due - b.due);
}

export const alexFireId = (persona: string, due: number) => `cron-${persona}-${utcStamp(due)}`;

/** The owner's schedule fired: a message from bots, kind schedule. */
export function writeAlexFire(house: House, persona: string, expr: string, dueAt: number, now: number): Meta {
	const id = alexFireId(persona, dueAt);
	const late = now - dueAt > LATE_AFTER_MS;
	const meta: Meta = { id, from: "bots", to: persona, thread: id, hop: 0, created: new Date(now).toISOString(), kind: "schedule", note: `${house.owner.id} cron ${expr}${late ? `; late: ${LATE_WHY}` : ""}` };
	house.write(meta, `${cap(house.owner.name)}'s schedule fired (cron ${expr}, due ${localShort(dueAt)}${late ? `; it fired late: ${LATE_WHY}` : ""}). It is ${house.owner.name}'s standing order in your persona.md: do what it says for a scheduled run.\n`);
	return meta;
}

/** A persona's schedule.json: `{version: 1, entries}`, or no entries when there is no file. Throws on a file that is not that shape. */
export function readScheduleFile(file: string): { version: 1; entries: Entry[] } {
	if (!fs.existsSync(file)) return { version: 1, entries: [] };
	const data = JSON.parse(fs.readFileSync(file, "utf8"));
	if (data?.version !== 1 || !Array.isArray(data.entries)) throw new Error("it is not version 1 with an entries list");
	return data;
}

export function writeScheduleFile(file: string, entries: Entry[]): void {
	writeAtomic(file, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
}

type Told = Record<string, Record<string, string>>;

/**
 * Records that the owner knows of this entry as it is now (or that it is gone), so the sweep's notice does not tell him again: the entry's
 * receipt in its chat already did, or he put it back himself with Undo.
 */
export function markNoticed(runsDir: string, persona: string, entry: string, e: Entry | undefined): void {
	const file = path.join(runsDir, "schedules_noticed.json");
	let told: Record<string, unknown> = {};
	try {
		told = JSON.parse(fs.readFileSync(file, "utf8")) ?? {};
	} catch {}
	const mine = told[persona];
	// A persona still in the old list form is left to the sweep, which moves it to the new one.
	if (Array.isArray(mine)) return;
	const next: Record<string, string> = { ...((mine && typeof mine === "object" ? mine : {}) as Record<string, string>) };
	if (e) next[entry] = noticeKey(e);
	else delete next[entry];
	writeAtomic(file, JSON.stringify({ ...told, [persona]: next }));
}

/** Tells the owner once about each schedule a persona set itself or changed (runs/schedules_noticed.json). */
export function noticeNewSchedules(runsDir: string, all: Map<string, Own>, notice: (text: string, id: string, about?: string) => void): void {
	const file = path.join(runsDir, "schedules_noticed.json");
	let read: Record<string, unknown> = {};
	try {
		read = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {}
	const told: Told = {};
	const migrated: Record<string, Set<string>> = {};
	let changed = false;
	for (const [id, t] of Object.entries(read ?? {})) {
		if (Array.isArray(t)) {
			told[id] = {};
			migrated[id] = new Set(t.map(String));
			changed = true;
		} else if (t && typeof t === "object") told[id] = t as Record<string, string>;
	}
	for (const [id, own] of all) {
		const before = told[id] ?? {};
		const next: Record<string, string> = own.errors.length ? { ...before } : {};
		for (const e of own.entries) {
			const key = noticeKey(e);
			const note = escapeControls(e.note);
			const nid = `told-${createHash("sha256").update(`${id}|${e.id}|${key}`).digest("hex").slice(0, 16)}`;
			if (before[e.id] === key) {
				// told already
			} else if (before[e.id] !== undefined) notice(`${id} changed its schedule ${e.id} (${describe(e)}): "${note}".`, nid, id);
			else if (!migrated[id]?.has(e.id)) notice(`${id} set itself a schedule, ${e.id} (${describe(e)}): "${note}".`, nid, id);
			next[e.id] = key;
		}
		if (JSON.stringify(told[id]) !== JSON.stringify(next)) {
			told[id] = next;
			changed = true;
		}
	}
	if (changed) writeAtomic(file, JSON.stringify(told));
}

/** Forgets what the owner was told about a removed persona's schedules, so a new persona by that id starts afresh. */
export function forgetNoticed(runsDir: string, persona: string): void {
	const file = path.join(runsDir, "schedules_noticed.json");
	try {
		const told = JSON.parse(fs.readFileSync(file, "utf8"));
		if (told && persona in told) {
			delete told[persona];
			writeAtomic(file, JSON.stringify(told));
		}
	} catch {}
}
