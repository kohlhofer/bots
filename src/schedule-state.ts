// What the schedule pass keeps across a restart, in runs/schedule-state.json: when it last looked, so a start (or a wake) knows how far back
// the schedules it owes go; which schedules it knew then, so one added while bots was off is not fired for a time before it existed; and the
// fires nobody made up for, for the page. An older release does not read the file and looks ten minutes back, as it always did.
import fs from "node:fs";
import path from "node:path";
import { writeAtomic } from "./fsx.ts";
import type { House } from "./house.ts";

/**
 * Fires of one schedule that passed while bots was off or the computer slept and were not made up for. `source`:
 * `owner` (persona.md), `own` (schedule.json), `job` (a scheduled script) or `review` (the weekly review). `id`: the entry's or
 * the job's, null for the owner's schedule and a review. `count`: how many (at most 1000 are counted), `last` the latest of them, `ran` the
 * later one that did run in their place, late, or null, and `at` when this was found.
 */
export type Missed = { source: "owner" | "own" | "job" | "review"; id: string | null; cron: string; count: number; last: string; ran: string | null; at: string };

const KEEP_MS = 7 * 86_400_000;
const KEEP_PER_PERSONA = 10;
/** How often a pass with nothing to say writes when it looked. */
const SAVE_EVERY_MS = 60_000;

type File = { at?: unknown; known?: unknown; missed?: unknown };
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export const scheduleStateFile = (house: House) => path.join(house.runsDir(), "schedule-state.json");

export class ScheduleState {
	/** The last pass of the process before this one, ms, or undefined: a first start, or an update from before the file. */
	readonly before?: number;
	/** Persona → the schedules the last pass saw, by their text (`Scheduler` makes the keys). */
	private known = new Map<string, Set<string>>();
	private list = new Map<string, Missed[]>();
	private saved = 0;
	private dirty = false;
	private house: House;
	private log: (line: string) => void;

	constructor(house: House, log: (line: string) => void) {
		this.house = house;
		this.log = log;
		const file = scheduleStateFile(house);
		let v: File;
		try {
			v = JSON.parse(fs.readFileSync(file, "utf8")) as File;
			if (!v || typeof v !== "object") throw new Error("not an object");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") log(`WARN ${file} is not read (${(err as Error).message}): this start looks ten minutes back`);
			return;
		}
		const at = typeof v.at === "string" ? Date.parse(v.at) : Number.NaN;
		if (Number.isFinite(at)) this.before = at;
		for (const [id, keys] of Object.entries(obj(v.known))) if (Array.isArray(keys)) this.known.set(id, new Set(keys.map(String)));
		for (const [id, list] of Object.entries(obj(v.missed)))
			if (Array.isArray(list)) this.list.set(id, list.filter((m): m is Missed => !!m && typeof m === "object" && typeof (m as Missed).at === "string" && typeof (m as Missed).count === "number"));
	}

	/** Whether the last pass saw this schedule of the persona. */
	knew(persona: string, key: string): boolean {
		return this.known.get(persona)?.has(key) === true;
	}

	/** The schedules this pass saw; the next start asks `knew` about them. */
	saw(now: Map<string, Set<string>>): void {
		const flat = (m: Map<string, Set<string>>) => JSON.stringify([...m].map(([k, v]) => [k, [...v]]));
		if (flat(now) !== flat(this.known)) this.dirty = true;
		this.known = now;
	}

	add(persona: string, m: Missed): void {
		this.list.set(persona, [m, ...(this.list.get(persona) ?? [])].slice(0, KEEP_PER_PERSONA));
		this.dirty = true;
		this.log(`EVENT schedule-missed ${persona} ${m.source}${m.id ? ` ${m.id}` : ""} (${m.cron}): ${m.count}, the last due ${m.last}${m.ran ? `; the one due ${m.ran} runs late` : ""}`);
	}

	/** A persona's missed fires of the last week, newest first. */
	missed(persona: string, now: number): Missed[] {
		return (this.list.get(persona) ?? []).filter((m) => Date.parse(m.at) > now - KEEP_MS);
	}

	/** Writes when the pass looked: at once after a sleep or a change, else once a minute. A failure is logged and costs only the catch-up. */
	save(now: number, force = false): void {
		if (!force && !this.dirty && now >= this.saved && now - this.saved < SAVE_EVERY_MS) return;
		const missed: Record<string, Missed[]> = {};
		for (const id of this.list.keys()) {
			const l = this.known.has(id) ? this.missed(id, now) : [];
			if (l.length) missed[id] = l;
		}
		try {
			writeAtomic(scheduleStateFile(this.house), `${JSON.stringify({ at: new Date(now).toISOString(), known: Object.fromEntries([...this.known].map(([k, v]) => [k, [...v]])), missed })}\n`);
			this.dirty = false;
		} catch (err) {
			this.log(`WARN ${scheduleStateFile(this.house)} not written: ${(err as Error).message}`);
		}
		this.saved = now;
	}
}
