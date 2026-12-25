// The weekly scorecard: one line per persona per weekly review in runs/outcomes.jsonl, from the run records and the owner's
// feedback of the 14 days before the review, with no model call. A run counts as bad when it failed or timed out
// (host and model failures are infra and are left out), and as Not right when the owner said so about the reply it wrote.
// The verdict compares this week with the one before it, and needs enough runs in both.
import path from "node:path";
import { classify } from "./failure.ts";
import { readFeedback, type FeedbackLine } from "./feedback.ts";
import type { House } from "./house.ts";
import { appendOnce, readMemoryChanges, readTailLines } from "./memory-log.ts";
import { localShort } from "./own-schedule.ts";
import { liveRun, localDate, readAround, readDay, type RunRecord } from "./records.ts";
import { repeatClusters, type Repeat } from "./learn.ts";
import { probation, probationLines, type CountedRun, type ProbationRow, type SkillRead } from "./probation.ts";
import { MAX_SINCE_BYTES, OUTCOME_DAYS, REPEAT_DAYS, VERDICT_MIN_RUNS, WORSE_POINTS, WORSE_RUNS } from "./thresholds.ts";
import { readChanges, useFile, type SkillUse } from "./skills.ts";

const DAY = 86_400_000;
const WEEK = 7 * DAY;

export type Verdict = "worse" | "better" | "same" | "too few runs to say";
export type Outcome = {
	/** outcome_<the review's fire id>: the line is written once per fire. */
	id: string;
	at: string;
	persona: string;
	/** UTC yyyymmddhhmm of the base reflect_at fire the review belongs to, the same for every persona. */
	week: string;
	/** The review was going to run (false: a quiet week). It may still have failed; the review run says. */
	held: boolean;
	/** The run id the review was started under; a rerun after a crash has another, so resolve it with reviewRunOf. */
	review_run?: string;
	from: string;
	to: string;
	/** Runs counted (infra left out), of them failed or timed out, Not right that were not already bad, and Good lines. */
	runs: number;
	bad: number;
	wrong: number;
	good: number;
	infra: number;
	/** bad + wrong: the runs that went wrong or were Not right. */
	bad_or_wrong: number;
	tokens: { input: number; output: number; cache_read: number } | null;
	/** Skill and memory change ids of this week, by the persona. */
	changes: string[];
	reverted: string[];
	prev: { runs: number; bad_or_wrong: number } | null;
	rate: number | null;
	prev_rate: number | null;
	verdict: Verdict;
	/** Skills read by this week's counted runs: how many runs read each, and how many of those went wrong. */
	skills: { name: string; runs: number; bad_or_wrong: number }[];
	/** Errors that keep coming back (learn.ts), when some do: report only. */
	repeats?: Repeat[];
	/** The persona's own recent skill changes and how the runs that read them went (probation.ts): report only. */
	probation?: ProbationRow[];
};

export const outcomesFile = (house: House) => path.join(house.runsDir(), "outcomes.jsonl");

/** The ms time in a ULID's first ten characters, NaN when it is not one. */
const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function ulidTime(id: string): number {
	if (!/^[0-9A-Za-z]{26}$/.test(id)) return NaN;
	let t = 0;
	for (const ch of id.slice(0, 10).toUpperCase()) {
		const v = ULID_ALPHABET.indexOf(ch);
		if (v < 0) return NaN;
		t = t * 32 + v;
	}
	return t;
}

/** A run of the persona that is a score: its own, not upkeep, a review, a worker or a build, and finished. */
export const scored = (r: RunRecord, persona: string) => r.persona === persona && !r.worker && !r.build && !r.triggers.includes("upkeep") && !r.triggers.includes("reflect") && r.status !== "running";

/** Not the persona's own: the host, the model or the conversation failed, or the owner stopped it (src/failure.ts). A timeout is the persona's. */
export const isInfra = (r: Pick<RunRecord, "status" | "outcome">): boolean => {
	const f = classify({ status: r.status, outcome: r.outcome });
	return f ? f.class !== "persona" : r.status === "stopped" && r.outcome !== null;
};
export const isBad = (r: Pick<RunRecord, "status">) => r.status === "failed" || r.status === "timeout";

/** The persona's records from `from` to `to` (epoch ms): one read of the local day directories those dates fall in, a day either side for linking. */
export function loadWindow(house: House, persona: string, from: number, to: number): { list: RunRecord[]; byId: Map<string, RunRecord> } {
	const list: RunRecord[] = [];
	const dates = new Set<string>();
	for (let t = from - DAY; t <= to + DAY; t += DAY / 2) dates.add(localDate(t));
	for (const d of [...dates].sort()) for (const r of readDay(house.runsDir(), d)) if (r.persona === persona) list.push(r);
	return { list, byId: new Map(list.map((r) => [r.id, r])) };
}

/** The run a feedback line is about: the one it names, else the one live when the reply was written (old lines). */
function runOfFeedback(f: FeedbackLine, window: { list: RunRecord[]; byId: Map<string, RunRecord> }): RunRecord | undefined {
	if (f.run) return window.byId.get(f.run);
	const at = f.reply_at ? Date.parse(f.reply_at) : ulidTime(f.message);
	return Number.isNaN(at) ? undefined : liveRun(window.list, f.persona, at);
}

/** The persona's skill reads, reviews aside, from the use log's last 2 MB. */
export function skillUses(house: House, persona: string): SkillRead[] {
	const out: SkillRead[] = [];
	for (const line of readTailLines(useFile(house), { bytes: 2 * 1024 * 1024 })) {
		try {
			const u = JSON.parse(line) as SkillUse;
			const at = Date.parse(u.at);
			if (u.persona !== persona || u.review || typeof u.run !== "string" || typeof u.name !== "string" || Number.isNaN(at)) continue;
			out.push({ run: u.run, name: u.name, at });
		} catch {}
	}
	return out;
}

/** Skill reads by run id: the names each run read. */
function skillReads(uses: SkillRead[]): Map<string, Set<string>> {
	const out = new Map<string, Set<string>>();
	for (const u of uses) {
		let names = out.get(u.run);
		if (!names) out.set(u.run, (names = new Set()));
		names.add(u.name);
	}
	return out;
}

/** The verdict from two weeks' numbers: each needs VERDICT_MIN_RUNS runs; then a move of WORSE_POINTS and WORSE_RUNS runs. */
export function verdictOf(now: { runs: number; bad_or_wrong: number }, prev: { runs: number; bad_or_wrong: number } | null): Verdict {
	if (!prev || now.runs < VERDICT_MIN_RUNS || prev.runs < VERDICT_MIN_RUNS) return "too few runs to say";
	const move = now.bad_or_wrong / now.runs - prev.bad_or_wrong / prev.runs;
	const runs = now.bad_or_wrong - prev.bad_or_wrong;
	if (move >= WORSE_POINTS - 1e-9 && runs >= WORSE_RUNS) return "worse";
	if (-move >= WORSE_POINTS - 1e-9 && -runs >= WORSE_RUNS) return "better";
	return "same";
}

/**
 * The persona's numbers for the 7 days to `now` and the 7 before. A Not right counts against the run it names (once,
 * whatever its status), and a Not right whose run is not among the counted ones counts as one more wrong run, in the
 * week of its run's start or else of the feedback.
 */
export function computeOutcome(house: House, input: { id: string; persona: string; week: string; now: number; held: boolean; reviewRun?: string; window?: ReturnType<typeof loadWindow> }): Outcome {
	const { persona, now } = input;
	const from = now - OUTCOME_DAYS * DAY;
	// 28 days, for the repeat detector; the weeks below still count only the last 14.
	const window = input.window ?? loadWindow(house, persona, now - REPEAT_DAYS * DAY, now);
	const bucket = (t: number) => (t > now ? -1 : t >= now - WEEK ? 0 : t >= from ? 1 : -1);
	const runs = [0, 0];
	const bad = [0, 0];
	const wrong = [0, 0];
	const good = [0, 0];
	const infra = [0, 0];
	const tokens = { input: 0, output: 0, cache_read: 0 };
	let anyTokens = false;
	const counted = new Map<string, { bad: boolean; bucket: number }>();
	const badRuns: RunRecord[] = [];
	const all = new Map<string, CountedRun>();
	for (const r of window.list) {
		if (!scored(r, persona)) continue;
		if (!isInfra(r) && isBad(r)) badRuns.push(r);
		if (!isInfra(r)) all.set(r.id, { started: Date.parse(r.started), bad: isBad(r) });
		const b = bucket(Date.parse(r.started));
		if (b < 0) continue;
		if (isInfra(r)) {
			infra[b]++;
			continue;
		}
		runs[b]++;
		const isbad = isBad(r);
		if (isbad) bad[b]++;
		counted.set(r.id, { bad: isbad, bucket: b });
		if (b === 0 && r.tokens) {
			anyTokens = true;
			tokens.input += r.tokens.input;
			tokens.output += r.tokens.output;
			tokens.cache_read += r.tokens.cache.read;
		}
	}
	const wrongRuns = new Set<string>();
	const wrongMessages = new Set<string>();
	const goodMessages = new Set<string>();
	for (const f of readFeedback(house, persona, from)) {
		const rec = runOfFeedback(f, window);
		const at = rec ? Date.parse(rec.started) : Date.parse(f.at);
		const b = bucket(at);
		if (b < 0) continue;
		if (f.verdict === "good") {
			if (!goodMessages.has(f.message)) good[b]++;
			goodMessages.add(f.message);
			continue;
		}
		const c = rec ? counted.get(rec.id) : undefined;
		if (c) {
			if (wrongRuns.has(rec!.id)) continue;
			wrongRuns.add(rec!.id);
			if (!c.bad) wrong[c.bucket]++;
		} else {
			if (wrongMessages.has(f.message)) continue;
			wrongMessages.add(f.message);
			runs[b]++;
			wrong[b]++;
		}
	}
	const bw = [bad[0] + wrong[0], bad[1] + wrong[1]];
	const prev = runs[1] > 0 ? { runs: runs[1], bad_or_wrong: bw[1] } : null;
	const uses = skillUses(house, persona);
	const reads = skillReads(uses);
	const perSkill = new Map<string, { runs: number; bad_or_wrong: number }>();
	for (const [id, c] of counted) {
		if (c.bucket !== 0) continue;
		for (const name of reads.get(id) ?? []) {
			const s = perSkill.get(name) ?? { runs: 0, bad_or_wrong: 0 };
			s.runs++;
			if (c.bad || wrongRuns.has(id)) s.bad_or_wrong++;
			perSkill.set(name, s);
		}
	}
	const weekStart = now - WEEK;
	const inWeek = (iso: string) => {
		const t = Date.parse(iso);
		return t >= weekStart && t <= now;
	};
	const changes = [
		...readChanges(house).filter((c) => c.persona === persona && c.by === persona && inWeek(c.at)).map((c) => c.id),
		...readMemoryChanges(house, { records: 500, bytes: 2 * 1024 * 1024 }).filter((c) => c.persona === persona && c.by === persona && inWeek(c.at)).map((c) => c.id),
	].slice(0, 50);
	const repeats = repeatClusters(badRuns, now);
	// Not right on a run of the 28 days, for probation (the weeks above count 14).
	for (const f of readFeedback(house, persona, now - REPEAT_DAYS * DAY)) {
		const rec = f.verdict === "wrong" ? runOfFeedback(f, window) : undefined;
		const c = rec ? all.get(rec.id) : undefined;
		if (c) c.bad = true;
	}
	const watching = probation({ persona, changes: readChanges(house), reads: uses, runs: all, now });
	return {
		id: input.id,
		at: new Date(now).toISOString(),
		persona,
		week: input.week,
		held: input.held,
		...(input.held && input.reviewRun ? { review_run: input.reviewRun } : {}),
		from: new Date(weekStart).toISOString(),
		to: new Date(now).toISOString(),
		runs: runs[0],
		bad: bad[0],
		wrong: wrong[0],
		good: good[0],
		infra: infra[0],
		bad_or_wrong: bw[0],
		tokens: anyTokens ? tokens : null,
		changes,
		reverted: [],
		prev,
		rate: runs[0] ? bw[0] / runs[0] : null,
		prev_rate: prev ? prev.bad_or_wrong / prev.runs : null,
		verdict: verdictOf({ runs: runs[0], bad_or_wrong: bw[0] }, prev),
		skills: [...perSkill.entries()]
			.map(([name, s]) => ({ name, ...s }))
			.sort((a, b) => b.runs - a.runs || (a.name < b.name ? -1 : 1))
			.slice(0, 30),
		...(repeats.length ? { repeats } : {}),
		...(watching.length ? { probation: watching } : {}),
	};
}

/** The ms time of a UTC yyyymmddhhmm stamp, NaN when it is not one. */
export function stampTime(stamp: string): number {
	const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(stamp);
	return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])) : NaN;
}

/** The due time in a reflect fire's id, `reflect-<persona>-<stamp>`; NaN when it is not one. */
export function fireDueOf(fireId: string): number {
	const m = /-(\d{12})$/.exec(fireId);
	return m ? stampTime(m[1]) : NaN;
}

/** The lines of the ledger, oldest first, from its last `records` lines or 2 MB. Lines that do not fit the shape (including a week that is not a stamp, or no changes or skills list) are skipped. */
export function readOutcomes(house: House, opts: { records?: number; bytes?: number } = {}): Outcome[] {
	const out: Outcome[] = [];
	for (const line of readTailLines(outcomesFile(house), { records: opts.records, bytes: opts.bytes ?? 2 * 1024 * 1024 })) {
		try {
			const o = JSON.parse(line) as Outcome;
			// A line the page and the endpoint can use: a week stamp that parses, a real time, and the lists they walk.
			if (typeof o?.id === "string" && typeof o.persona === "string" && typeof o.week === "string" && /^\d{12}$/.test(o.week) && !Number.isNaN(stampTime(o.week)) && typeof o.at === "string" && !Number.isNaN(Date.parse(o.at)) && Array.isArray(o.changes) && Array.isArray(o.skills)) out.push(o);
		} catch {}
	}
	return out;
}

/** Appends the line once per id. Returns whether it was written. */
export const logOutcome = (house: House, o: Outcome): boolean => appendOnce(outcomesFile(house), o.id, o);

/** The fire a line belongs to. */
export const fireOf = (o: Pick<Outcome, "id">) => o.id.replace(/^outcome_/, "");

/** The review run of a held line among `runs`: the run the line names, else the persona's reflect run that consumed the line's fire. */
export function reviewRunIn(runs: RunRecord[], o: Outcome): RunRecord | undefined {
	if (!o.held) return undefined;
	const mine = runs.filter((r) => r.persona === o.persona && r.triggers.includes("reflect"));
	return mine.find((r) => r.id === o.review_run) ?? mine.find((r) => r.consumed.includes(fireOf(o)));
}

/**
 * The review run of a held line, read from the records of the day around it (a crash between the line and the run
 * changes the run's id, so the fire it consumed is the fallback). Undefined when no record exists.
 */
export const reviewRunOf = (house: House, o: Outcome): RunRecord | undefined => (o.held ? reviewRunIn(readAround(house.runsDir(), Date.parse(o.at), 1), o) : undefined);

/** When the persona's last review that succeeded began: the `at` of its newest held line (before `beforeId`) whose review run succeeded; undefined when none. */
export function lastReviewAt(house: House, lines: Outcome[], persona: string, beforeId: string): number | undefined {
	for (const o of lines.filter((l) => l.persona === persona && l.id !== beforeId).reverse())
		if (o.held && reviewRunOf(house, o)?.status === "succeeded") return Date.parse(o.at);
	return undefined;
}

const pct = (n: number, d: number) => `${Math.round((100 * n) / d)}%`;

/** One line of the scorecard for the digest: numbers only. Empty for a week with too few runs to say anything. */
export function verdictLine(o: Outcome): string {
	if (o.verdict === "too few runs to say" || !o.prev) return "";
	return `Week of ${localShort(stampTime(o.week) || Date.parse(o.at))}: ${o.runs} runs, ${o.bad_or_wrong} went wrong or were Not right (${pct(o.bad_or_wrong, o.runs)}); the week before ${o.prev.bad_or_wrong} of ${o.prev.runs}: ${o.verdict}.`;
}

/**
 * The digest's "Since your last review" section: the verdict line of each of the persona's weeks since its last
 * review that succeeded (default: the last 7 days), oldest first, at most `max` bytes. Empty when there is nothing to say.
 */
export function sinceSection(house: House, persona: string, now: number, current: Outcome, max = MAX_SINCE_BYTES): string {
	const lines = readOutcomes(house, { records: 400 });
	const since = lastReviewAt(house, lines, persona, current.id) ?? now - WEEK;
	const mine = lines.filter((l) => l.persona === persona && Date.parse(l.at) > since && l.id !== current.id);
	const out: string[] = [];
	for (const o of [...mine, current]) {
		const l = verdictLine(o);
		if (l) out.push(l);
	}
	// The skills on watch come last, so a full section drops the older weeks first.
	out.push(...probationLines(current.probation));
	return capSince(out, max);
}

/** "## Since your last review" and the newest of the lines that fit `max` bytes (the older ones counted), oldest first; "" when there are none. */
export function capSince(lines: string[], max = MAX_SINCE_BYTES): string {
	const head = "## Since your last review\n";
	const build = (kept: string[]) => `${head}${kept.join("\n")}${kept.length < lines.length ? `\n(${lines.length - kept.length} more on the Review page)` : ""}`;
	let kept: string[] = [];
	for (let i = lines.length - 1; i >= 0; i--) {
		const next = [lines[i], ...kept];
		if (Buffer.byteLength(build(next)) > max) break;
		kept = next;
	}
	return kept.length ? build(kept) : "";
}

/**
 * Two weeks running worse: the persona's line for `week` says worse and so does its line of the week before.
 * `lines` is every line read; returns the pairs, with the numbers for the notice.
 */
export function worseTwice(lines: Outcome[], week: string): { persona: string; now: Outcome; before: Outcome }[] {
	const out: { persona: string; now: Outcome; before: Outcome }[] = [];
	const at = stampTime(week);
	for (const o of lines) {
		if (o.week !== week || o.verdict !== "worse") continue;
		const before = lines.filter((l) => l.persona === o.persona && l.week !== week && l.verdict === "worse").find((l) => {
			const d = at - stampTime(l.week);
			return d >= 6 * DAY && d <= 8 * DAY;
		});
		if (before) out.push({ persona: o.persona, now: o, before });
	}
	return out;
}

/**
 * Whether the week's notice may be sent now: every weekly persona has its line, or (backstop, so a persona whose fire never
 * comes cannot hold it back) the persona finishing is the last weekly persona in id order, or 24 hours have passed since
 * the week's base stamp.
 */
export function reviewNoticeDue(input: { weekly: string[]; have: Set<string>; finishing: string; week: string; now: number }): boolean {
	const ids = [...input.weekly].sort();
	if (ids.every((id) => input.have.has(id))) return true;
	if (ids.length > 0 && ids[ids.length - 1] === input.finishing) return true;
	return input.now - stampTime(input.week) >= DAY;
}

/**
 * The text of the one review notice of a week, for every persona that went worse two weeks running (the runtime sends it
 * once every weekly persona has its line, or by its backstop). Numbers and names only.
 */
export function reviewNoticeText(week: string, rows: ReturnType<typeof worseTwice>, name: (persona: string) => string): string {
	const parts = rows.map((r) => `${name(r.persona)} (${r.now.bad_or_wrong} of ${r.now.runs} went wrong or were Not right, ${r.before.bad_or_wrong} of ${r.before.runs} the week before)`);
	return `Weekly review, week of ${localShort(stampTime(week))}: ${parts.join("; ")} ${rows.length === 1 ? "has" : "have"} gone worse two weeks running. See Review.`;
}
