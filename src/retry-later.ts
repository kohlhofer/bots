// A run nobody waits on (a schedule's, a teammate's message, a weekly review) that failed on the model's server or the network and had done
// nothing that stays: its messages go back to the inbox, once, and the queue starts them when the model answers again. runs/retried.json says
// which messages went back and from which run, so a finalizer that runs again puts back the same ones, the next run does not take them for
// handled, and a second failure ends there. An older release does not read the file: it moves such a message to done/ as handled.
import fs from "node:fs";
import path from "node:path";
import { writeAtomic } from "./fsx.ts";
import type { House } from "./house.ts";

type Entry = { run: string; at: string };
const KEEP_MS = 7 * 86_400_000;

export class RetryLater {
	private house: House;
	private log: (line: string) => void;
	private entries: Record<string, Entry> | undefined;

	constructor(house: House, log: (line: string) => void) {
		this.house = house;
		this.log = log;
	}

	private file(): string {
		return path.join(this.house.runsDir(), "retried.json");
	}

	private all(): Record<string, Entry> {
		if (this.entries) return this.entries;
		try {
			const v = JSON.parse(fs.readFileSync(this.file(), "utf8")) as Record<string, Entry>;
			this.entries = Object.fromEntries(Object.entries(v ?? {}).filter(([, e]) => typeof e?.run === "string" && typeof e.at === "string"));
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.log(`WARN ${this.file()} is not read: ${(err as Error).message}`);
			this.entries = {};
		}
		return this.entries;
	}

	/** Whether this run's message went back to the inbox for another run: it is not handled. */
	wentBack(run: string | undefined, message: string): boolean {
		return run !== undefined && this.all()[message]?.run === run;
	}

	/**
	 * Puts the messages of a run back into its persona's inbox: true when every one goes, false when none does (one was tried again already).
	 * Written before the files move, so a crash between leaves a finalizer that does the same again.
	 */
	putBack(persona: string, run: string, messages: readonly string[], now: number): boolean {
		const all = this.all();
		if (!messages.length || messages.some((m) => all[m] !== undefined && all[m].run !== run)) return false;
		const kept = Object.fromEntries(Object.entries(all).filter(([, e]) => Date.parse(e.at) > now - KEEP_MS));
		for (const m of messages) kept[m] ??= { run, at: new Date(now).toISOString() };
		writeAtomic(this.file(), `${JSON.stringify(kept, null, 2)}\n`);
		this.entries = kept;
		for (const m of messages) this.house.moveBack(persona, m);
		return true;
	}
}
