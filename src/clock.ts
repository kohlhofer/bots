// The one clock-jump detector: a computer that slept (or a process that was stopped) stops every timer, and on waking the wall clock is far
// past the last tick. The deadlines of runs (src/runtime.ts watch1) and the schedule pass (src/scheduler.ts) both ask here, so neither takes
// a night asleep for a run that hung or for a schedule that ran. Timers cannot be asked: on a Mac they count the sleep too.

/** A gap between two ticks this long is a sleep: the watchdog ticks every second and the sweep every two. */
export const SLEEP_GAP_MS = 30_000;

/** How long was lost between two ticks of a loop that ticks every second or two: 0 unless the gap is a sleep's. */
export const lost = (last: number, now: number, gapMs = SLEEP_GAP_MS): number => (now - last > gapMs ? now - last : 0);

export class SleepClock {
	private last?: number;
	private gapMs: number;
	constructor(gapMs = SLEEP_GAP_MS) {
		this.gapMs = gapMs;
	}
	/** Called on each tick of one loop: the ms the computer slept since the last one, 0 for none. */
	tick(now: number): number {
		const ms = this.last === undefined ? 0 : lost(this.last, now, this.gapMs);
		this.last = now;
		return ms;
	}
}
