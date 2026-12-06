// What holds a persona back, as the runtime keeps it: the owner's pause (src/owner-pause.ts, runs/owner-pause.json), the failure mute
// (src/failure-mute.ts, runs/failure-mute.json), the rate pause (a pending rate card, src/limits.ts) and the spend caps' exception for
// the owner's own work. The files are the truth; this class holds what was read and is the one writer of the first two. Which messages
// a held persona still takes is src/admission.ts.
import path from "node:path";
import type { House } from "./house.ts";
import { forgetMuted, muteNotice, muteNoticeId, noteFailure, readMute, unmute, writeMute, type Muted, type MuteState } from "./failure-mute.ts";
import { ALL, pausedSince, readPause, resumedAt, writePause, type OwnerPause } from "./owner-pause.ts";
import { PAUSE_MS, rateNotice, rateNoticeId, readPendingLimits, writeLimit, type ContinueCard, type RateCard } from "./limits.ts";
import { buildId, workerId, type Pending } from "./queue.ts";
import { readRequest } from "./worker.ts";
import { readBuild } from "./build.ts";
import { localIso } from "./records.ts";
import { ulid } from "./house.ts";
import { ownersMessage } from "./admission.ts";
import type { Reached } from "./spend.ts";

export type HoldsEnv = {
	house: House;
	log: (line: string) => void;
	now: () => number;
	notice: (text: string, id: string, about?: string) => void;
	name: (id: string) => string;
	emit: (type: string, persona: string | null, run: string | null, data: unknown) => void;
	kick: () => void;
	/** The rate a persona's runs are held to (the queue's). */
	rate: (key: string) => number;
	/** The spend cap a persona's work is past now, if one is. */
	reached: (persona: string | undefined) => Reached | undefined;
};

export class Holds {
	/** The owner's pause, of personas or the whole house: changed only by pause and resume. */
	private ownerPause: OwnerPause;
	/** The failure mute: changed only by a failed run's finalizer and the owner's unmute. */
	private mute: MuteState;
	/** Personas with a pending rate card, derived on each sweep: they start no run of their own until it ends. */
	private paused = new Map<string, RateCard>();

	private env: HoldsEnv;

	constructor(env: HoldsEnv) {
		this.env = env;
		const held = readPause(env.house);
		if (held.bad) env.log(`WARN ${path.join(env.house.runsDir(), "owner-pause.json")} does not parse (${held.bad}); nothing is paused`);
		this.ownerPause = held.pause;
		const muted = readMute(env.house);
		if (muted.bad) env.log(`WARN ${path.join(env.house.runsDir(), "failure-mute.json")} does not parse (${muted.bad}); nothing is muted`);
		this.mute = muted.state;
	}

	private changed(): void {
		this.env.emit("personas.changed", null, null, {});
	}

	/** At start: a crash after a card or a mute was written and before the owner was told; the notice id makes it once. */
	retell(): void {
		for (const c of this.paused.values()) this.env.notice(rateNotice(c, this.env.name), rateNoticeId(c), c.persona);
		for (const [id, m] of Object.entries(this.mute.muted)) this.env.notice(muteNotice(id, this.env.name), muteNoticeId(id, m), id);
	}

	// ---- the rate pause (src/limits.ts) ----

	/** Which personas are paused, from the pending rate cards: the files are the truth. */
	refreshPaused(): void {
		this.paused = new Map(readPendingLimits(this.env.house).filter((c): c is RateCard => c.kind === "rate").map((c) => [c.persona, c]));
	}
	rateHeld(key: string): boolean {
		return this.paused.has(key);
	}
	rateHeldKeys(): Set<string> {
		return new Set(this.paused.keys());
	}
	/** When a persona's pause ends, or null when it is not paused. */
	pausedUntil(key: string): string | null {
		return this.paused.get(key)?.until ?? null;
	}
	/** Its rate card ended (Keep going, or its hour is over). */
	rateEnded(key: string): void {
		this.paused.delete(key);
	}

	/** A persona hit its rate: one card, one log line and at most one notice a day. Its messages stay in the inbox. */
	pauseForRate(key: string): void {
		if (this.paused.has(key)) return;
		const now = this.env.now();
		const card: RateCard = { id: `limit_${ulid(now)}`, kind: "rate", persona: key, runs: this.env.rate(key), asked_at: localIso(now), until: localIso(now + PAUSE_MS) };
		writeLimit(this.env.house, card);
		this.paused.set(key, card);
		this.env.log(`EVENT paused ${key} until ${card.until}, ${card.runs} runs in the last hour`);
		this.env.notice(rateNotice(card, this.env.name), rateNoticeId(card), key);
		this.env.emit("approval.added", key, null, { id: card.id, kind: "limit" });
		this.changed();
	}

	// ---- the owner's pause (src/owner-pause.ts) ----

	/** Paused by the owner, the persona itself or the whole house: its workers, builds and schedules wait with it. */
	personaPaused(id: string): boolean {
		return !!this.ownerPause.house || Object.hasOwn(this.ownerPause.personas, id);
	}

	/**
	 * Whether the owner's pause holds a queue key: anything while the whole house is paused, else a persona he paused, its
	 * workers and its builds. A held key starts nothing; what woke it stays in its files (inbox, requests, builds, cards).
	 */
	ownerHeld(key: string): boolean {
		if (this.ownerPause.house) return true;
		const held = this.ownerPause.personas;
		if (!Object.keys(held).length) return false;
		const wid = workerId(key);
		if (wid !== undefined) {
			const parent = readRequest(this.env.house, wid)?.from;
			return parent !== undefined && Object.hasOwn(held, parent);
		}
		const bid = buildId(key);
		if (bid !== undefined) {
			const persona = readBuild(this.env.house, bid)?.persona;
			return persona !== undefined && Object.hasOwn(held, persona);
		}
		return Object.hasOwn(held, key);
	}

	/** The owner's own pause of a persona, as a time, or null; the house's is `housePaused`. */
	ownerPausedSince(id: string): string | null {
		return Object.hasOwn(this.ownerPause.personas, id) ? this.ownerPause.personas[id] : null;
	}
	housePaused(): string | null {
		return this.ownerPause.house ?? null;
	}
	/** When the owner's pause of a persona (or the house) began, for the schedule pass; undefined when it is not paused. */
	pausedSince(id: string): string | undefined {
		return pausedSince(this.ownerPause, id);
	}
	/** When the owner last resumed a persona (or the house), ms; what fell inside the pause is skipped, not saved up. */
	resumedAt(id: string): number | undefined {
		return resumedAt(this.ownerPause, id);
	}
	/** Held from its schedules: paused by the owner, or muted. */
	scheduleHeld(id: string): boolean {
		return this.pausedSince(id) !== undefined || this.isMuted(id);
	}

	/** The pause is written first, so a crash leaves it paused. Returns when it began. */
	pause(persona?: string): string | undefined {
		const now = this.env.now();
		const at = localIso(now);
		const p = this.ownerPause;
		const already = persona === undefined ? !!p.house : Object.hasOwn(p.personas, persona);
		if (!already) {
			const next: OwnerPause = persona === undefined ? { ...p, house: at } : { ...p, personas: { ...p.personas, [persona]: at } };
			writePause(this.env.house, next, now);
			this.ownerPause = next;
			this.env.log(`EVENT owner-pause ${persona ?? "all"}`);
			this.changed();
		}
		return persona === undefined ? this.ownerPause.house : this.ownerPause.personas[persona];
	}

	/** The owner resumes a persona, or the whole house: what waited in the files starts as usual from the next sweep. */
	resume(persona?: string): { status: number; body: unknown } {
		const p = this.ownerPause;
		const was = persona === undefined ? p.house : Object.hasOwn(p.personas, persona) ? p.personas[persona] : undefined;
		if (was === undefined) return { status: 200, body: { ok: true, resumed: persona ?? "all", was_paused: false } };
		const now = this.env.now();
		const personas = { ...p.personas };
		if (persona !== undefined) delete personas[persona];
		const next: OwnerPause = { personas, resumed: { ...p.resumed, [persona ?? ALL]: localIso(now) }, ...(persona !== undefined && p.house ? { house: p.house } : {}) };
		writePause(this.env.house, next, now);
		this.ownerPause = next;
		this.env.log(`EVENT owner-resume ${persona ?? "all"}`);
		this.changed();
		this.env.kick();
		return { status: 200, body: { ok: true, resumed: persona ?? "all", was_paused: true } };
	}

	/** A persona that is gone loses its pause, so one made again under the same id is not born paused. */
	forgetPause(): void {
		const p = this.ownerPause;
		const gone = Object.keys(p.personas).filter((id) => !this.env.house.isPersona(id));
		if (!gone.length) return;
		const personas = Object.fromEntries(Object.entries(p.personas).filter(([id]) => !gone.includes(id)));
		const next = { ...p, personas };
		try {
			writePause(this.env.house, next, this.env.now());
			this.ownerPause = next;
		} catch (err) {
			this.env.log(`WARN forgetting the pause of ${gone.join(", ")}: ${(err as Error).message}`);
		}
	}

	// ---- the failure mute (src/failure-mute.ts) ----

	isMuted(id: string): boolean {
		return Object.hasOwn(this.mute.muted, id);
	}
	/** A persona's mute as the page shows it, or null. */
	mutedView(id: string): Muted | null {
		return Object.hasOwn(this.mute.muted, id) ? this.mute.muted[id] : null;
	}

	/** A persona's own run failed: counted, and at MUTE_FAILURES in an hour the persona is muted, the file first, then one notice. */
	noteFailed(key: string, run: string, now: number): void {
		try {
			const out = noteFailure(this.mute, key, run, now);
			if (out.state === this.mute) return;
			writeMute(this.env.house, out.state);
			this.mute = out.state;
			if (!out.muted) return;
			const m = this.mute.muted[key];
			this.env.log(`EVENT muted ${key}: ${m.runs.length} failed runs in an hour (${m.runs.join(", ")})`);
			this.env.notice(muteNotice(key, this.env.name), muteNoticeId(key, m), key);
			this.changed();
		} catch (err) {
			this.env.log(`ERROR counting the failure of ${run} toward ${key}'s mute: ${(err as Error).message}`);
		}
	}

	/** The owner unmutes a persona: what waited in its inbox starts from the next sweep. Owner routes only. */
	unmute(id: string): { status: number; body: unknown } {
		if (!this.isMuted(id)) return { status: 200, body: { ok: true, unmuted: id, was_muted: false } };
		const next = unmute(this.mute, id);
		writeMute(this.env.house, next);
		this.mute = next;
		this.env.log(`EVENT unmuted ${id}`);
		this.changed();
		this.env.kick();
		return { status: 200, body: { ok: true, unmuted: id, was_muted: true } };
	}

	forgetMute(): void {
		const next = forgetMuted(this.mute, (id) => this.env.house.isPersona(id));
		if (!next) return;
		try {
			writeMute(this.env.house, next);
			this.mute = next;
		} catch (err) {
			this.env.log(`WARN forgetting a mute: ${(err as Error).message}`);
		}
	}

	// ---- the spend caps' exception (src/spend.ts) ----

	/**
	 * Whether the entry is the owner's own work, which a reached cap never holds: a message the owner sent, Run now, a feedback, a goal set,
	 * an upkeep's save turn, a Continue the owner pressed, a worker or build an owner's run asked for, or a message batch with an answer of
	 * the owner's in it (a card's outcome, a surface, a spoken request). A request an agent passed on over MCP is not the owner's.
	 */
	ownersOwn(key: string, entry: Pending): boolean {
		const t = entry.triggers;
		if (t.includes("alex") || t.includes("manual") || t.includes("upkeep")) return true;
		if (workerId(key) !== undefined || buildId(key) !== undefined) return entry.priority === "alex";
		if (t.includes("continue") && entry.priority === "alex") {
			const card = readPendingLimits(this.env.house).find((c): c is ContinueCard => c.kind === "continue" && c.persona === key && !!c.approved_at);
			if (!card?.goal) return true;
		}
		if (entry.priority !== "alex") return false;
		const owner = this.env.house.owner.id;
		return this.env.house.scan(key).messages.some((m) => ownersMessage(m, owner));
	}

	/** The persona whose caps a queue key's work counts against: the persona, a worker's parent, a build's asker. */
	spendPersona(key: string): string | undefined {
		const w = workerId(key);
		if (w !== undefined) return readRequest(this.env.house, w)?.from;
		const b = buildId(key);
		if (b !== undefined) return readBuild(this.env.house, b)?.persona;
		return key;
	}

	/** The cap that holds this entry back, when one is reached and the work is not the owner's own. */
	spendHold(key: string, entry: Pending): Reached | undefined {
		const r = this.env.reached(this.spendPersona(key));
		if (!r || this.ownersOwn(key, entry)) return undefined;
		return r;
	}
}
