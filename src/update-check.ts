// The weekly look for a newer release, only when the owner said yes (`check_updates: true` in bots.yaml, Settings, System). It is the request the
// Check button makes, GET releases/latest at api.github.com, with nothing about the house, the computer or the version that runs. What it found
// is kept in runs/update-check.json, so a restart neither asks again nor forgets, and GET /api/status carries it as `update` for the page's
// quiet notice. It never downloads or installs: the notice leads to the Update button.
import fs from "node:fs";
import path from "node:path";
import { writeAtomic } from "./fsx.ts";
import { compareTags, latestRelease, packageVersion, repoOf, TAG, type Copy, type Fetch } from "./release.ts";

const WEEK_MS = 7 * 24 * 60 * 60_000;
/** After a try that failed (offline, GitHub busy) the next is a day later. */
const RETRY_MS = 24 * 60 * 60_000;
const LOOK_MS = 60 * 60_000;
/** The first look comes a while after the start: a start has better things to do. */
const FIRST_MS = 2 * 60_000;

export type Found = { tag: string; url: string };
type State = { tried_at: number; checked_at: number | null; latest: Found | null };

export type UpdateCheckOpts = { house: string; copy: Copy; on: boolean; fetch?: Fetch; now: () => number; log: (line: string) => void; repo?: string; firstMs?: number };

export class UpdateCheck {
	private readonly o: UpdateCheckOpts;
	private state: State = { tried_at: 0, checked_at: null, latest: null };
	private timer: NodeJS.Timeout | undefined;

	constructor(o: UpdateCheckOpts) {
		this.o = o;
		if (!this.active) return;
		try {
			const s = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<State>;
			const l = s.latest;
			this.state = {
				tried_at: typeof s.tried_at === "number" ? s.tried_at : 0,
				checked_at: typeof s.checked_at === "number" ? s.checked_at : null,
				latest: l && typeof l.tag === "string" && TAG.test(l.tag) && typeof l.url === "string" ? { tag: l.tag, url: l.url } : null,
			};
		} catch {} // None yet, or not readable: the next look writes it again.
	}

	/** Only an installed copy whose owner said yes: a clone is updated with git. */
	private get active(): boolean {
		return this.o.on && this.o.copy.kind === "installed";
	}
	private get file(): string {
		return path.join(this.o.house, "runs", "update-check.json");
	}

	start(): void {
		if (!this.active || this.timer) return;
		const look = () => void this.look();
		this.timer = setTimeout(() => {
			look();
			this.timer = setInterval(look, LOOK_MS);
			this.timer.unref();
		}, this.o.firstMs ?? FIRST_MS);
		this.timer.unref();
	}

	stop(): void {
		clearInterval(this.timer);
		this.timer = undefined;
	}

	/** Asks GitHub when a week has passed since the last answer (a day since a try that failed); true when it asked. */
	async look(): Promise<boolean> {
		const now = this.o.now();
		const s = this.state;
		const failed = s.checked_at === null || s.tried_at > s.checked_at;
		// A clock set back must not silence the check for as long as it was ahead.
		if (!this.active || (s.tried_at <= now && now - s.tried_at < (failed ? RETRY_MS : WEEK_MS))) return false;
		const repo = this.o.repo ?? repoOf();
		if (!repo) return false;
		s.tried_at = now;
		try {
			const r = await latestRelease(repo, this.o.fetch);
			this.state = { tried_at: now, checked_at: now, latest: { tag: r.tag, url: r.url } };
			if (this.notice()) this.o.log(`INFO update: ${r.tag} is out`);
		} catch (err) {
			this.o.log(`INFO update: the weekly look did not work: ${(err as Error).message}`);
		}
		try {
			writeAtomic(this.file, `${JSON.stringify(this.state)}\n`);
		} catch {}
		return true;
	}

	/** The newer release the last look found, or null: what the page's notice says. */
	notice(): Found | null {
		const l = this.state.latest;
		const here = this.o.copy.kind === "installed" ? this.o.copy.tag : `v${packageVersion()}`;
		return this.active && l && compareTags(l.tag, here) > 0 ? { ...l } : null;
	}

	/** When GitHub last answered, or null. */
	checkedAt(): string | null {
		return this.active && this.state.checked_at !== null ? new Date(this.state.checked_at).toISOString() : null;
	}
}
