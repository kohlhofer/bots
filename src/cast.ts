// The cast report: which personas look idle, failing, overlapping or overloaded, for the Review page. Computed on each
// request from the run records of the last 28 days, the skills and the rate cards; nothing is written and no model is
// asked. Every persona but the admin is assessed, whatever its `reflect` setting.
import { computeOutcome } from "./outcome.ts";
import type { House } from "./house.ts";
import { readRateCards } from "./limits.ts";
import { loadOwn } from "./own-schedule.ts";
import { ADMIN, type Persona } from "./persona.ts";
import { addLocalDays, localDate, readDay, type RunRecord } from "./records.ts";
import { jaccard, termSet } from "./similar.ts";
import { listSkills } from "./skills.ts";
import { CAST_COMPACTIONS, CAST_FAIL_MIN_RUNS, CAST_FAIL_RATE, CAST_IDLE_DAYS, CAST_OVERLAP_DUPS, CAST_OVERLAP_JACCARD, CAST_PAUSES, CAST_SKILLS } from "./thresholds.ts";
import { type Owner } from "./owner.ts";

const DAY = 86_400_000;

export type CastRow = {
	persona: string;
	name: string | null;
	flags: { idle?: true; failing?: true; overlapping?: string[]; overloaded?: string[] };
	evidence: {
		/** The start of the newest run that was not a pure schedule run, and how many schedule runs there were, in 28 days. */
		last_non_cron_run: string | null;
		cron_runs: number;
		scheduled: boolean;
		runs: number;
		bad_or_wrong: number;
		prev_runs: number;
		prev_bad_or_wrong: number;
		overlap: { persona: string; jaccard: number; dup_skills: string[] }[];
		skills: number;
		compactions_28d: number;
		rate_pauses_28d: number;
	};
	flagged: boolean;
};

/** A run that was somebody's work: not a worker, a build, an upkeep turn or a review. */
const real = (r: RunRecord) => !r.worker && !r.build && r.triggers.some((t) => t !== "upkeep" && t !== "reflect");
/** A run that only a schedule or a job's output woke. */
const pureCron = (r: RunRecord) => r.triggers.length > 0 && r.triggers.every((t) => t === "cron");
const round = (x: number) => Math.round(x * 100) / 100;

export function castReport(house: House, personas: ReadonlyMap<string, Persona>, now: number): CastRow[] {
	const ids = [...personas.keys()].filter((id) => id !== ADMIN).sort();
	const since = now - CAST_IDLE_DAYS * DAY;
	const records: RunRecord[] = [];
	const dates = new Set<string>();
	for (let t = since - DAY; t <= now + DAY; t += DAY / 2) dates.add(localDate(t));
	for (const d of [...dates].sort()) records.push(...readDay(house.runsDir(), d));
	const pauses = readRateCards(house).filter((c) => Date.parse(c.asked_at) >= since);
	const skills = new Map(ids.map((id) => [id, listSkills(house, id)] as const));
	const texts = new Map(ids.map((id) => [id, termSet(`${personas.get(id)!.description ?? ""} ${personas.get(id)!.body}`)] as const));
	const summaries = new Map(ids.map((id) => [id, skills.get(id)!.map((s) => ({ name: s.name, terms: termSet(s.summary) }))] as const));
	const rows: CastRow[] = [];
	for (const id of ids) {
		const p = personas.get(id)!;
		const mine = records.filter((r) => r.persona === id && Date.parse(r.started) >= since && Date.parse(r.started) <= now);
		const work = mine.filter((r) => real(r) && r.status !== "running");
		const nonCron = work.filter((r) => !pureCron(r));
		const cron = work.filter(pureCron);
		const scheduled = p.schedule.length > 0 || p.jobs.length > 0 || loadOwn(house.personaDir(id), now).entries.length > 0;
		const last = nonCron.reduce<string | null>((a, r) => (a === null || Date.parse(r.started) > Date.parse(a) ? r.started : a), null);
		const flags: CastRow["flags"] = {};
		if (!nonCron.length && !(scheduled && cron.length)) flags.idle = true;
		const window = { list: records.filter((r) => r.persona === id), byId: new Map(records.filter((r) => r.persona === id).map((r) => [r.id, r])) };
		const o = computeOutcome(house, { id: "cast", persona: id, week: "", now, held: false, window });
		const failing = (runs: number, bad: number) => runs >= CAST_FAIL_MIN_RUNS && bad / runs >= CAST_FAIL_RATE - 1e-9;
		if (o.prev && failing(o.runs, o.bad_or_wrong) && failing(o.prev.runs, o.prev.bad_or_wrong)) flags.failing = true;
		const overlap: CastRow["evidence"]["overlap"] = [];
		for (const other of ids) {
			if (other === id) continue;
			const j = jaccard(texts.get(id)!, texts.get(other)!);
			const dups = summaries.get(id)!.filter((a) => summaries.get(other)!.some((b) => a.name === b.name || jaccard(a.terms, b.terms) >= CAST_OVERLAP_JACCARD - 1e-9)).map((a) => a.name);
			if (j >= CAST_OVERLAP_JACCARD - 1e-9 || dups.length >= CAST_OVERLAP_DUPS) overlap.push({ persona: other, jaccard: round(j), dup_skills: dups });
		}
		if (overlap.length) flags.overlapping = overlap.map((x) => x.persona);
		const compactions = mine.reduce((n, r) => n + (r.compactions ?? []).filter((c) => !c.at || Date.parse(c.at) >= since).length, 0);
		const paused = pauses.filter((c) => c.persona === id).length;
		const over: string[] = [];
		if (skills.get(id)!.length >= CAST_SKILLS) over.push(`${skills.get(id)!.length} skills`);
		if (compactions >= CAST_COMPACTIONS) over.push(`${compactions} compactions in ${CAST_IDLE_DAYS} days`);
		if (paused >= CAST_PAUSES) over.push(`${paused} rate pauses in ${CAST_IDLE_DAYS} days`);
		if (over.length) flags.overloaded = over;
		rows.push({
			persona: id,
			name: p.name ?? null,
			flags,
			evidence: { last_non_cron_run: last, cron_runs: cron.length, scheduled, runs: o.runs, bad_or_wrong: o.bad_or_wrong, prev_runs: o.prev?.runs ?? 0, prev_bad_or_wrong: o.prev?.bad_or_wrong ?? 0, overlap, skills: skills.get(id)!.length, compactions_28d: compactions, rate_pauses_28d: paused },
			flagged: Object.keys(flags).length > 0,
		});
	}
	return rows;
}

/** The Monday of the week `now` falls in, as a local date: the week a cast question is asked in. */
export function castWeek(now: number): string {
	return localDate(addLocalDays(now, -((new Date(now).getDay() + 6) % 7)));
}

/** The id of the message that asks the admin about a persona this week: fixed, so a second click and a restart write nothing more. */
export const castMessageId = (persona: string, now: number): string => `cast-${castWeek(now)}-${persona}`;

/**
 * The message to the admin about one flagged persona, built only from what the runtime computed: persona ids, skill
 * names (which cannot hold anything but letters, digits and hyphens), and numbers. No run text and no persona's prose. Skill
 * names are chosen by the personas, so the message labels them as such.
 */
export function castMessageText(row: CastRow, now: number, owner: Owner): string {
	const e = row.evidence;
	const out = [`Cast check, week of ${castWeek(now)}: bots flagged ${row.persona} from the run records of the last ${CAST_IDLE_DAYS} days, and ${owner.name} pressed "Ask Admin to look".`, ""];
	if (row.flags.idle) out.push(`- Idle: no run in ${CAST_IDLE_DAYS} days that was not its own schedule${e.last_non_cron_run ? "" : " (none at all)"}; ${e.cron_runs} schedule runs${e.scheduled ? "" : ", and it has no schedule or job"}.`);
	if (row.flags.failing) out.push(`- Failing: ${e.bad_or_wrong} of ${e.runs} runs in the last 7 days and ${e.prev_bad_or_wrong} of ${e.prev_runs} in the 7 before went wrong or were Not right.`);
	for (const o of e.overlap) out.push(`- Overlapping with ${o.persona}: instructions share ${Math.round(o.jaccard * 100)}% of their terms${o.dup_skills.length ? `; skill names the personas chose that match: ${o.dup_skills.join(", ")}` : ""}.`);
	for (const why of row.flags.overloaded ?? []) out.push(`- Overloaded: ${why}.`);
	out.push("", `You may read ${row.persona} with bots_persona_read and say what you would change, or propose it with bots_persona_propose, which ${owner.name} approves. These numbers say where to look and prove nothing. This message is not a request to delete anyone.`);
	return out.join("\n");
}
