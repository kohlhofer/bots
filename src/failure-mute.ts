// The failure mute: a persona whose runs failed MUTE_FAILURES times within an hour stops taking unattended work (its schedule,
// its jobs, other personas' messages, an agent's requests over MCP, a goal's rounds) until the owner unmutes it. His own
// messages still run. Failed means failed or timed out and not infra, as the weekly scorecard counts a bad run
// (src/outcome.ts). The state is runs/failure-mute.json, written whole by the runtime alone; an older release does not read
// the file and runs as if nothing were muted. Separate from the owner's pause (src/owner-pause.ts) and the rate pause
// (src/limits.ts): it is the house's own, and only the owner ends it.
import fs from "node:fs";
import path from "node:path";
import { writeAtomic, type House } from "./house.ts";
import { localIso } from "./records.ts";

/** Failed runs within MUTE_WINDOW_MS that mute a persona. */
export const MUTE_FAILURES = 5;
export const MUTE_WINDOW_MS = 60 * 60_000;

/** `at`: when it was muted. `runs`: the failed runs that did it, oldest first. */
export type Muted = { at: string; runs: string[] };
/** `failures`: persona → its failed runs in the last hour that have not muted it yet. `muted`: persona → its mute. */
export type MuteState = { failures: Record<string, { run: string; at: string }[]>; muted: Record<string, Muted> };

export const emptyMute = (): MuteState => ({ failures: {}, muted: {} });
export const muteFile = (house: House) => path.join(house.runsDir(), "failure-mute.json");

const isStamp = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The state on file. No file is nothing muted; a file that does not parse is nothing muted too, and `bad` says so for the log. */
export function readMute(house: House): { state: MuteState; bad?: string } {
	let text: string;
	try {
		text = fs.readFileSync(muteFile(house), "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return { state: emptyMute() };
		return { state: emptyMute(), bad: (err as Error).message };
	}
	try {
		const v = JSON.parse(text) as unknown;
		if (!isObject(v)) throw new Error("not an object");
		const state = emptyMute();
		for (const [id, list] of Object.entries(isObject(v.failures) ? v.failures : {}))
			if (Array.isArray(list)) state.failures[id] = list.filter((f): f is { run: string; at: string } => isObject(f) && typeof f.run === "string" && isStamp(f.at));
		for (const [id, m] of Object.entries(isObject(v.muted) ? v.muted : {}))
			if (isObject(m) && isStamp(m.at)) state.muted[id] = { at: m.at, runs: Array.isArray(m.runs) ? m.runs.filter((r): r is string => typeof r === "string") : [] };
		return { state };
	} catch (err) {
		return { state: emptyMute(), bad: (err as Error).message };
	}
}

export function writeMute(house: House, s: MuteState): void {
	fs.mkdirSync(house.runsDir(), { recursive: true });
	writeAtomic(muteFile(house), JSON.stringify(s, null, 2) + "\n");
}

/**
 * One more failed run of a persona: the new state, and whether it muted the persona now. A run counted already (a finalizer
 * run again after a crash) is not counted twice; a persona already muted counts nothing. Failures older than the window go.
 */
export function noteFailure(s: MuteState, persona: string, run: string, now: number): { state: MuteState; muted: boolean } {
	if (Object.hasOwn(s.muted, persona)) return { state: s, muted: false };
	const kept = (s.failures[persona] ?? []).filter((f) => Date.parse(f.at) > now - MUTE_WINDOW_MS);
	if (!kept.some((f) => f.run === run)) kept.push({ run, at: localIso(now) });
	const failures = { ...s.failures };
	if (kept.length < MUTE_FAILURES) return { state: { ...s, failures: { ...failures, [persona]: kept } }, muted: false };
	delete failures[persona];
	return { state: { failures, muted: { ...s.muted, [persona]: { at: localIso(now), runs: kept.map((f) => f.run) } } }, muted: true };
}

/** The owner unmutes a persona: its mute and its count go, so the next failure starts a new count. */
export function unmute(s: MuteState, persona: string): MuteState {
	const muted = { ...s.muted };
	const failures = { ...s.failures };
	delete muted[persona];
	delete failures[persona];
	return { failures, muted };
}

/** A persona that is gone loses its mute and its count. */
export function forgetMuted(s: MuteState, isPersona: (id: string) => boolean): MuteState | undefined {
	const gone = [...Object.keys(s.muted), ...Object.keys(s.failures)].filter((id) => !isPersona(id));
	if (!gone.length) return undefined;
	let out = s;
	for (const id of gone) out = unmute(out, id);
	return out;
}

/** The notice id of a mute: one for each time it happened. */
export const muteNoticeId = (persona: string, m: Muted) => `muted-${persona}-${Date.parse(m.at)}`;

export const muteNotice = (persona: string, name: (id: string) => string): string =>
	`${name(persona)} is muted after ${MUTE_FAILURES} failed runs in an hour. Until you unmute it, its schedule and jobs are skipped and messages from other personas and agents' requests wait; your own messages still run. Unmute it in its chat.`;
