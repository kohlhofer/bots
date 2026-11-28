// Probation, report only: a skill the persona itself wrote or changed in the last 28 days is compared with how the
// persona's runs go. Nothing is reverted or kept back; a skill is put on watch when the runs that read it after the
// change went wrong or were Not right far more often than the persona's other runs. It compares with the persona's
// other runs, which is not proof that the skill is the cause. No model call; pure functions over what the caller read.
import { localDate } from "./records.ts";
import type { SkillChange } from "./skills.ts";
import { BASELINE_MAX, PROBATION_BAD, PROBATION_BASELINE_MIN, PROBATION_DAYS, PROBATION_MAX_LINES, PROBATION_MIN_DAYS, PROBATION_MIN_RUNS } from "./thresholds.ts";

const DAY = 86_400_000;

export type ProbationRow = {
	name: string;
	/** The skill change this is about. */
	change: string;
	/** When the persona made it (ISO). */
	updated: string;
	/** Runs that read the skill after it, unique, not reviews, not infra. */
	n: number;
	bad_or_wrong: number;
	/** Local days those runs fall on. */
	days: number;
	/** The persona's other counted runs of the window, and how many of them went wrong or were Not right. */
	other_n: number;
	other_bad_or_wrong: number;
	/** Set when the rule fires: advice to look, nothing more. */
	watch?: true;
};

/** A counted run: finished, the persona's own, not infra. `bad`: it failed, timed out or was Not right. */
export type CountedRun = { started: number; bad: boolean };
export type SkillRead = { run: string; name: string; at: number };

/**
 * One row per skill whose latest change was made by the persona itself (created or updated; not the owner, an import, bots
 * or a deletion) less than PROBATION_DAYS ago and that has been read since. `runs` is every counted run of the window.
 * A watch needs PROBATION_MIN_RUNS after-runs on at least PROBATION_MIN_DAYS local days with a rate of PROBATION_BAD or
 * worse, while at least PROBATION_BASELINE_MIN other runs went wrong at BASELINE_MAX or less. Rows on watch first.
 */
export function probation(input: { persona: string; changes: SkillChange[]; reads: SkillRead[]; runs: Map<string, CountedRun>; now: number }): ProbationRow[] {
	const { persona, now } = input;
	const latest = new Map<string, SkillChange>();
	for (const c of input.changes) {
		const at = Date.parse(c.at);
		if (c.persona !== persona || Number.isNaN(at)) continue;
		const seen = latest.get(c.name);
		if (!seen || at >= Date.parse(seen.at)) latest.set(c.name, c);
	}
	const rows: ProbationRow[] = [];
	for (const c of latest.values()) {
		const at = Date.parse(c.at);
		if (c.by !== persona || (c.action !== "created" && c.action !== "updated") || now - at >= PROBATION_DAYS * DAY || at > now) continue;
		const after = new Set<string>();
		for (const u of input.reads) if (u.name === c.name && u.at > at && u.at <= now && u.run !== c.run && input.runs.has(u.run)) after.add(u.run);
		if (!after.size) continue;
		let bad = 0;
		const days = new Set<string>();
		for (const id of after) {
			const r = input.runs.get(id)!;
			if (r.bad) bad++;
			days.add(localDate(r.started));
		}
		let otherN = 0;
		let otherBad = 0;
		for (const [id, r] of input.runs) {
			if (after.has(id)) continue;
			otherN++;
			if (r.bad) otherBad++;
		}
		const row: ProbationRow = { name: c.name, change: c.id, updated: c.at, n: after.size, bad_or_wrong: bad, days: days.size, other_n: otherN, other_bad_or_wrong: otherBad };
		if (row.n >= PROBATION_MIN_RUNS && row.days >= PROBATION_MIN_DAYS && bad / row.n >= PROBATION_BAD - 1e-9 && otherN >= PROBATION_BASELINE_MIN && otherBad / otherN <= BASELINE_MAX + 1e-9) row.watch = true;
		rows.push(row);
	}
	return rows.sort((a, b) => Number(!!b.watch) - Number(!!a.watch) || b.n - a.n || (a.name < b.name ? -1 : 1)).slice(0, 10);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const shortDate = (iso: string) => {
	const d = new Date(iso);
	return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
};

/** What the digest says of one skill's row: the skill, when it changed and how the runs that read it since went, against the persona's other runs. */
export const probationText = (r: ProbationRow): string => `${r.name} (updated ${shortDate(r.updated)}): ${r.bad_or_wrong} of ${r.n} runs that read it went wrong or were Not right, against ${r.other_bad_or_wrong} of ${r.other_n} other runs.`;

/** The digest lines for the skills on watch, at most PROBATION_MAX_LINES: skill names and numbers only. */
export function probationLines(rows: ProbationRow[] | undefined): string[] {
	return (rows ?? [])
		.filter((r) => r.watch)
		.slice(0, PROBATION_MAX_LINES)
		.map((r) => `On watch: ${probationText(r)}`);
}
