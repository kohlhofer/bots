// The owner's pause: one persona, or the whole house, held from the page or `bots pause` until he resumes it. Unlike the
// rate pause (src/limits.ts, a card that ends by itself), nothing starts while it holds, not even his own messages: they
// wait in the inbox. The state is runs/owner-pause.json, written only through the runtime's owner routes; an older release
// does not read the file and runs as if nothing were paused.
import fs from "node:fs";
import path from "node:path";
import type { House } from "./house.ts";
import { writeAtomic } from "./fsx.ts";
import { CATCH_UP_MS } from "./own-schedule.ts";

/** The key the whole house's pause is kept under in `resumed`; persona ids cannot hold a `*`. */
export const ALL = "*";

/**
 * `house`: when the owner paused every persona, absent when he did not. `personas`: persona id → when he paused it.
 * `resumed`: id (or ALL) → when its pause ended, kept for the startup catch-up window only, so a schedule fire skipped
 * while paused is not written by a restart soon after.
 */
export type OwnerPause = { house?: string; personas: Record<string, string>; resumed: Record<string, string> };

export const emptyPause = (): OwnerPause => ({ personas: {}, resumed: {} });

export const pauseFile = (house: House) => path.join(house.runsDir(), "owner-pause.json");

const isStamp = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
const stamps = (v: unknown): Record<string, string> => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([, s]) => isStamp(s))) : {});

/** The pause on file. No file is no pause; a file that does not parse is no pause too, and `bad` says so for the log. */
export function readPause(house: House): { pause: OwnerPause; bad?: string } {
	let text: string;
	try {
		text = fs.readFileSync(pauseFile(house), "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return { pause: emptyPause() };
		return { pause: emptyPause(), bad: (err as Error).message };
	}
	try {
		const v = JSON.parse(text) as Record<string, unknown>;
		if (!v || typeof v !== "object") throw new Error("not an object");
		return { pause: { ...(isStamp(v.house) ? { house: v.house } : {}), personas: stamps(v.personas), resumed: stamps(v.resumed) } };
	} catch (err) {
		return { pause: emptyPause(), bad: (err as Error).message };
	}
}

/** Writes it whole; a `resumed` stamp past the catch-up window is dropped, since nothing reads it any more. */
export function writePause(house: House, p: OwnerPause, now: number): void {
	const resumed = Object.fromEntries(Object.entries(p.resumed).filter(([, at]) => Date.parse(at) > now - CATCH_UP_MS));
	fs.mkdirSync(house.runsDir(), { recursive: true });
	writeAtomic(pauseFile(house), JSON.stringify({ ...(p.house ? { house: p.house } : {}), personas: p.personas, resumed }, null, 2) + "\n");
}

/** Since when a persona is held by the owner: its own pause or the house's, the earlier; undefined when neither holds. */
export function pausedSince(p: OwnerPause, id: string): string | undefined {
	const own = Object.hasOwn(p.personas, id) ? p.personas[id] : undefined;
	if (!own) return p.house;
	if (!p.house) return own;
	return Date.parse(own) <= Date.parse(p.house) ? own : p.house;
}

/** When a persona's last pause (its own or the house's) ended, as ms, or undefined: a schedule pass never looks back past it. */
export function resumedAt(p: OwnerPause, id: string): number | undefined {
	const at = [Object.hasOwn(p.resumed, id) ? p.resumed[id] : undefined, p.resumed[ALL]].filter(isStamp).map(Date.parse);
	return at.length ? Math.max(...at) : undefined;
}

