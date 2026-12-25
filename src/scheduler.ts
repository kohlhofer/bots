// The schedule pass: on every sweep, what fell due since the last one is written into the inboxes: the owner's schedules (persona.md), each
// persona's own (schedule.json), the weekly reviews; and the scheduled scripts are started (src/jobs.ts). The files and their checks are
// src/own-schedule.ts; docs/runs.md, After a Sleep.
import type { Holds } from "./holds.ts";
import type { House } from "./house.ts";
import { SLEEP_GAP_MS } from "./clock.ts";
import { claimId, type Jobs } from "./jobs.ts";
import { parseCron, type Persona } from "./persona.ts";
import { alexDue, alexFireId, CATCH_UP_MS, due, fireId, firesIn, LATE_MAX_MS, loadOwn, noteSkipped, noticeNewSchedules, readSkipped, writeAlexFire, writeFire, setSince, type Own } from "./own-schedule.ts";
import { firedRecently, reflectDue, reflectFireId, STAGGER_MS, writeReflectFire, type Reviews } from "./reflect.ts";
import { ScheduleState, type Missed } from "./schedule-state.ts";

export type SchedulerEnv = {
	house: House;
	log: (line: string) => void;
	notice: (text: string, id: string, about?: string) => void;
	emit: (type: string, persona: string | null, run: string | null, data: unknown) => void;
	personas: () => ReadonlyMap<string, Persona>;
	/** bots.yaml's reflect_at. */
	reflectAt: string;
	holds: Holds;
	jobs: Jobs;
	reviews: Reviews;
};

/** What the state knows a schedule by: one added while bots was off is not owed the fires from before it was. */
const ownerKey = (cron: string) => `cron ${cron}`;
const jobKey = (id: string, cron: string) => `job ${id} ${cron}`;
const reviewKey = (cron: string) => `review ${cron}`;

export class Scheduler {
	/** Each persona's schedule.json as the last pass read it. */
	own = new Map<string, Own>();
	/** The end of the last pass's window. */
	private checked: number;
	/** The last pass there was, of this process or the one before it, or undefined for a first start: what fell due since is run late or counted as missed. */
	private looked: number | undefined;
	/** When the last pass was and what it knew, kept across a restart (src/schedule-state.ts). */
	private readonly state: ScheduleState;
	/** Personas whose last schedule pass failed, with the start of the window they still owe. */
	private retry = new Map<string, number>();
	private env: SchedulerEnv;

	constructor(env: SchedulerEnv, startedAt: number) {
		this.env = env;
		this.state = new ScheduleState(env.house, env.log);
		this.looked = this.state.before;
		// A start always looks ten minutes back: the file is written once a minute, and a fire already written is found by its id.
		this.checked = Math.min(this.looked ?? startedAt, startedAt - CATCH_UP_MS);
	}

	/** The fires of a persona's schedules of the last week that nothing made up for, newest first (GET /api/personas `missed_schedules`). */
	missed(persona: string, now: number): Missed[] {
		return this.state.missed(persona, now);
	}

	/** At close: when the last pass looked, so the next start owes no more than it must. */
	close(): void {
		if (this.looked !== undefined) this.state.save(this.looked, true);
	}

	/**
	 * After a sleep or a stop: the fires of one schedule since the last pass that did not run and will not. `ran`: whether the fire due then
	 * was written or claimed (the pass has been through it by now).
	 */
	private note(persona: string, what: Pick<Missed, "source" | "id" | "cron">, since: number, now: number, ran: (due: number) => boolean): void {
		const all = firesIn(parseCron(what.cron), since, now);
		const gone = all.filter((t) => !ran(t));
		if (!gone.length) return;
		const made = all.filter(ran).at(-1);
		this.state.add(persona, { ...what, count: gone.length, last: new Date(gone.at(-1)!).toISOString(), ran: made === undefined ? null : new Date(made).toISOString(), at: new Date(now).toISOString() });
	}

	/**
	 * Writes the schedule fires due since the last pass into the inboxes: each persona's own (schedule.json) and the owner's
	 * (persona.md). A fire whose id is in the inbox or done/ is not written again, and a recurring schedule with an
	 * unhandled fire waits for it to be handled. After a sleep or a stop the window reaches back to the last pass, a day at most, and
	 * the latest fire of each schedule in it is written once, late; the ones before it are only counted (`missed`). A schedule the last
	 * pass did not know (added while bots was off) reaches CATCH_UP_MS back, and so does a scheduled script.
	 */
	pass(now: number): void {
		// The window moves on for everyone but a persona whose own pass failed: that one keeps its start (its fires are
		// de-duplicated by id, so a retry is safe), never further back than a startup reaches. The others, the jobs and the
		// reviews must not see a slot twice: a slot they skipped on purpose left no record to stop a second look.
		const base = Math.max(this.checked, now - LATE_MAX_MS);
		const slept = this.looked !== undefined && now - this.looked > SLEEP_GAP_MS ? this.looked : undefined;
		const known = new Map<string, Set<string>>();
		// A schedule the last pass did not know: at a start, one that was added while bots was off (or an update from before the file).
		const from = (id: string, key: string, since: number) => (this.state.knew(id, key) ? since : Math.max(since, now - CATCH_UP_MS));
		for (const id of this.retry.keys()) if (!this.env.personas().has(id)) this.retry.delete(id);
		const all = new Map<string, Own>();
		for (const [id, p] of this.env.personas()) {
			// Never back past the end of an owner's pause: what fell inside it was skipped, and a restart must not write it now.
			const since = Math.max(this.retry.get(id) ?? base, now - LATE_MAX_MS, this.env.holds.resumedAt(id) ?? -Infinity);
			const held = this.env.holds.scheduleHeld(id);
			const heldWhy = this.env.holds.isMuted(id) && this.env.holds.pausedSince(id) === undefined ? "muted" : "paused";
			known.set(id, new Set([...p.schedule.map(ownerKey), ...p.jobs.map((j) => jobKey(j.id, j.cron)), ...(p.reflect === "weekly" ? [reviewKey(this.env.reflectAt)] : [])]));
			// One persona's failure must not drop the others' fires.
			try {
				const own = loadOwn(this.env.house.personaDir(id), now);
				const fires = due(own, since, now);
				const alex = p.schedule.flatMap((expr) => alexDue([expr], from(id, ownerKey(expr), since), now)).sort((a, b) => a.due - b.due);
				const waiting = new Set<string>();
				let alexWaiting = false;
				if (alex.length || fires.some((f) => !f.once))
					for (const m of this.env.house.scan(id).messages) {
						if (m.meta.schedule) waiting.add(m.meta.schedule);
						if (m.meta.id.startsWith(`cron-${id}-`)) alexWaiting = true;
					}
				const skipped = fires.some((f) => f.once) ? new Set(readSkipped(this.env.house.runsDir())[id] ?? []) : new Set<string>();
				for (const f of fires) {
					if (this.env.house.exists(id, fireId(f)) || (!f.once && waiting.has(f.id)) || (f.once && skipped.has(fireId(f)))) continue;
					// Paused by the owner: the fire is skipped, not saved up for the resume. A one-time entry stays due, so its skip is kept.
					if (held) {
						if (f.once) {
							noteSkipped(this.env.house.runsDir(), id, fireId(f), fires.filter((x) => x.once).map(fireId));
							skipped.add(fireId(f));
						}
						this.env.log(`EVENT schedule-skip ${id} ${fireId(f)}: ${heldWhy}`);
						continue;
					}
					const m = writeFire(this.env.house, id, f);
					this.env.log(`EVENT schedule-fire ${id} ${m.id}`);
				}
				if (!alexWaiting)
					for (const a of alex) {
						if (this.env.house.exists(id, alexFireId(id, a.due))) continue;
						if (held) {
							this.env.log(`EVENT schedule-skip ${id} ${alexFireId(id, a.due)}: ${heldWhy}`);
							continue;
						}
						const m = writeAlexFire(this.env.house, id, a.expr, a.due, now);
						this.env.log(`EVENT cron-fire ${id} ${m.id}`);
					}
				all.set(id, own);
				this.retry.delete(id);
				if (slept !== undefined && !held) {
					const back = Math.max(slept, this.env.holds.resumedAt(id) ?? -Infinity);
					for (const cron of new Set(p.schedule)) if (this.state.knew(id, ownerKey(cron))) this.note(id, { source: "owner", id: null, cron }, back, now, (t) => this.env.house.exists(id, alexFireId(id, t)));
					for (const e of own.entries) if (e.kind === "cron") this.note(id, { source: "own", id: e.id, cron: e.cron }, setSince(e, back), now, (t) => this.env.house.exists(id, fireId({ id: e.id, due: t })));
				}
			} catch (err) {
				this.retry.set(id, since);
				// Its schedule as last read stays, so the page does not see it vanish and come back.
				const old = this.own.get(id);
				if (old) all.set(id, old);
				this.env.log(`ERROR schedule ${id}: ${(err as Error).message}`);
			}
		}
		const since = base;
		// Before the jobs and the reviews: if one of them throws, its slot is lost, not looked at again (a slot skipped on purpose left no record to stop a second look).
		this.checked = now;
		this.looked = now;
		// A paused persona's jobs are skipped like its schedule fires (docs/runs.md, Pause).
		this.env.jobs.pass(this.env.personas().values(), since, now, { held: (id) => this.env.holds.scheduleHeld(id), resumed: (id) => this.env.holds.resumedAt(id) });
		if (slept !== undefined)
			for (const p of this.env.personas().values()) {
				if (this.env.holds.scheduleHeld(p.id)) continue;
				const back = Math.max(slept, this.env.holds.resumedAt(p.id) ?? -Infinity);
				for (const j of p.jobs) if (this.state.knew(p.id, jobKey(j.id, j.cron))) this.note(p.id, { source: "job", id: j.id, cron: j.cron }, back, now, (t) => this.env.jobs.claimed(claimId(p.id, j.id, t)));
			}
		// The weekly reviews: reflect_at, then each persona 10 minutes after the one before (id order). Outside the rate.
		const reviews = reviewKey(this.env.reflectAt);
		const weekly = [...this.env.personas().values()].filter((p) => p.reflect === "weekly").map((p) => p.id);
		for (const r of reflectDue(this.env.reflectAt, weekly, since, now)) {
			if (r.due <= from(r.persona, reviews, since)) continue;
			if (this.env.house.exists(r.persona, reflectFireId(r.persona, r.due)) || firedRecently(this.env.house, r.persona, now)) continue;
			if (this.env.holds.scheduleHeld(r.persona) || (this.env.holds.resumedAt(r.persona) ?? -Infinity) >= r.due) {
				this.env.log(`EVENT schedule-skip ${r.persona} ${reflectFireId(r.persona, r.due)}: ${this.env.holds.isMuted(r.persona) ? "muted" : "paused"}`);
				continue;
			}
			const m = writeReflectFire(this.env.house, r.persona, r.due, now);
			this.env.log(`EVENT reflect-fire ${r.persona} ${m.id}`);
		}
		noticeNewSchedules(this.env.house.runsDir(), all, (text, nid, about) => this.env.notice(text, nid, about));
		for (const [id, own] of all) {
			const old = this.own.get(id);
			if (!old || old.raw !== own.raw || old.errors.join("\n") !== own.errors.join("\n")) this.env.emit("schedule.changed", id, null, {});
		}
		this.own = all;
		if (slept !== undefined)
			for (const [i, id] of weekly.sort().entries()) {
				if (this.env.holds.scheduleHeld(id) || !this.state.knew(id, reviews)) continue;
				// The review's own time is reflect_at and ten minutes for each persona before it; a moved one is found by firedRecently.
				const off = i * STAGGER_MS;
				const back = Math.max(slept, this.env.holds.resumedAt(id) ?? -Infinity);
				this.note(id, { source: "review", id: null, cron: this.env.reflectAt }, back - off, now - off, (t) => this.env.house.exists(id, reflectFireId(id, t + off)) || firedRecently(this.env.house, id, t + off + LATE_MAX_MS));
			}
		this.state.saw(known);
		this.state.save(now, slept !== undefined);
		this.env.reviews.backstop(now);
	}
}
