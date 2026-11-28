// A persona's record of what the owner corrected and what it changed for it: personas/<id>/problems.jsonl, one JSON line per
// event, appended by the runtime only and never rewritten. A problem (p1, p2, ...) has attempts (p3.1, p3.2, ...): a skill
// or memory change with why it was made and what the persona expected. The persona cannot write its own folder, so the
// record can only grow. A reader skips a line it cannot parse, of another `v` or of an unknown type, and keeps the first
// line of an id. No model call: pure functions over lines, and the file I/O around them.
import fs from "node:fs";
import path from "node:path";
import { readFeedback, type FeedbackLine } from "./feedback.ts";
import type { House } from "./house.ts";
import { cap as upper, type Owner } from "./owner.ts";
import { skillUses } from "./outcome.ts";
import { probationText, shortDate, type ProbationRow, type SkillRead } from "./probation.ts";
import { escapeControls, HIDDEN, quote } from "./text.ts";

/** One limit for the persona's words: problem, why, expect (and an outcome's seen). */
export const MAX_FIELD = 300;
/** One cap for each section of the persona's input that shows the record. */
export const SECTION_BYTES = 2048;

/** What an attempt changed. */
export type AttemptChange =
	| { tool: "bots_skill_save"; skill: string; action: "created" | "updated" | "unchanged"; ref?: string }
	| { tool: "bots_remember"; line: string };

export type ProblemLine = { v: 1; type: "problem"; id: string; at: string; text: string; run?: string; model: string };
export type AttemptLine = { v: 1; type: "attempt"; id: string; problem: string; at: string; run?: string; model: string; change: AttemptChange; why: string; expect: string };
/** What happened after an attempt: the persona's own verdict (`helped`, `did not help`), or bots' fact that the problem `came back` (by: "bots"). */
export type Result = "helped" | "did not help" | "came back";
/** A `Result`, or `later not right` (by: "bots"): evidence only, a Not right on a later reply by a run that had read the skill. It never changes a state. */
export type OutcomeResult = Result | "later not right";
export type OutcomeLine = { v: 1; type: "outcome"; id: string; problem: string; attempt: string; at: string; run?: string; model: string; result: OutcomeResult; by: string; seen: string };
export type Line = ProblemLine | AttemptLine | OutcomeLine;

export type OutcomeView = { at: string; result: OutcomeResult; by: string; seen: string; model: string };
export type AttemptView = { id: string; n: number; at: string; run?: string; model: string; change: AttemptChange; why: string; expect: string; outcomes: OutcomeView[] };
/** `state` is the last attempt's last state-changing outcome (not `later not right`), else waiting; `updated` the time of the newest line that is not evidence. */
export type State = "waiting" | Result;
export type ProblemView = { id: string; text: string; at: string; model: string; attempts: AttemptView[]; state: State; updated: string };

export const problemsFile = (house: House, persona: string) => path.join(house.personaDir(persona), "problems.jsonl");

const isString = (x: unknown): x is string => typeof x === "string";
const RESULTS: OutcomeResult[] = ["helped", "did not help", "came back", "later not right"];
const CREATED = ["created", "updated", "unchanged"];

/** An attempt's change, only in the two shapes the tools write; anything else is not a change this record understands. */
const isChange = (c: unknown): c is AttemptChange => {
	const x = c as Record<string, unknown> | null;
	if (typeof x !== "object" || x === null) return false;
	if (x.tool === "bots_remember") return isString(x.line);
	return x.tool === "bots_skill_save" && isString(x.skill) && CREATED.includes(x.action as string) && (x.ref === undefined || isString(x.ref));
};

/** One line of the file as a record line, or undefined when it does not parse, carries another `v`, an unknown type or a shape the reader does not know. */
function parseLine(raw: string): Line | undefined {
	try {
		const l = JSON.parse(raw) as Record<string, unknown>;
		if (l?.v !== 1 || !isString(l.id) || !isString(l.at) || !isString(l.model)) return undefined;
		if (l.type === "problem" && isString(l.text)) return l as unknown as ProblemLine;
		if (l.type === "attempt" && isString(l.problem) && isString(l.why) && isString(l.expect) && isChange(l.change)) return l as unknown as AttemptLine;
		if (l.type === "outcome" && isString(l.problem) && isString(l.attempt) && isString(l.seen) && isString(l.by) && RESULTS.includes(l.result as OutcomeResult)) return l as unknown as OutcomeLine;
	} catch {}
	return undefined;
}

const readText = (house: House, persona: string): string => {
	try {
		return fs.readFileSync(problemsFile(house, persona), "utf8");
	} catch {
		return "";
	}
};

/** The record's lines in file order. Lines that do not parse, carry another `v`, an unknown type or an odd shape are skipped, and the first line of an id wins. */
export function readRecord(house: House, persona: string): Line[] {
	const seen = new Set<string>();
	const out: Line[] = [];
	for (const raw of readText(house, persona).split("\n")) {
		const l = raw.trim() ? parseLine(raw) : undefined;
		if (!l || seen.has(l.id)) continue;
		seen.add(l.id);
		out.push(l);
	}
	return out;
}

/** The highest p<n> the raw file mentions as an id or a problem anywhere, parsed or not, so a new problem never takes a number a torn or skipped line holds. */
export function highestProblem(house: House, persona: string): number {
	let top = 0;
	for (const m of readText(house, persona).matchAll(/"(?:id|problem)"\s*:\s*"p(\d+)(?:\.\d+)?"/g)) top = Math.max(top, Number(m[1]));
	return top;
}

/** The highest k the raw file mentions as an attempt id `<problem>.<k>`, parsed or not, so a new attempt never takes a number a skipped line holds. */
export function highestAttempt(house: House, persona: string, problem: string): number {
	let top = 0;
	for (const m of readText(house, persona).matchAll(/"id"\s*:\s*"([^"\\]+)\.(\d+)"/g)) if (m[1] === problem) top = Math.max(top, Number(m[2]));
	return top;
}

/**
 * Appends the lines whose id no valid line of the file holds yet, one write, and returns the ones it wrote. A torn
 * fragment or a skipped line dedupes nothing. A file that does not end in a newline (a torn append) gets one first, so
 * the fragment cannot swallow the new line.
 */
export function appendRecord(house: House, persona: string, lines: Line[]): Line[] {
	const file = problemsFile(house, persona);
	const old = readText(house, persona);
	const have = new Set<string>();
	for (const raw of old.split("\n")) {
		const l = raw.trim() ? parseLine(raw) : undefined;
		if (l) have.add(l.id);
	}
	const fresh = lines.filter((l) => !have.has(l.id));
	if (!fresh.length) return [];
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, `${old && !old.endsWith("\n") ? "\n" : ""}${fresh.map((l) => `${JSON.stringify(l)}\n`).join("")}`);
	return fresh;
}

/** The problems with their attempts and outcomes in file order, oldest problem first. An outcome of an unknown attempt is left out, and so is a problem with no attempt. */
export function foldProblems(lines: Line[]): ProblemView[] {
	const by = new Map<string, ProblemView>();
	const attempt = new Map<string, AttemptView>();
	for (const l of lines) if (l.type === "problem") by.set(l.id, { id: l.id, text: l.text, at: l.at, model: l.model, attempts: [], state: "waiting", updated: l.at });
	const later = (a: string, b: string) => (Date.parse(b) > Date.parse(a) ? b : a);
	for (const l of lines) {
		const p = l.type === "attempt" ? by.get(l.problem) : undefined;
		if (l.type !== "attempt" || !p) continue;
		const a: AttemptView = { id: l.id, n: p.attempts.length + 1, at: l.at, ...(l.run ? { run: l.run } : {}), model: l.model, change: l.change, why: l.why, expect: l.expect, outcomes: [] };
		p.attempts.push(a);
		attempt.set(a.id, a);
		p.updated = later(p.updated, l.at);
	}
	for (const l of lines) {
		const a = l.type === "outcome" ? attempt.get(l.attempt) : undefined;
		const p = l.type === "outcome" ? by.get(l.problem) : undefined;
		if (l.type !== "outcome" || !a || !p) continue;
		a.outcomes.push({ at: l.at, result: l.result, by: l.by, seen: l.seen, model: l.model });
		if (l.result !== "later not right") p.updated = later(p.updated, l.at);
	}
	for (const p of [...by.values()]) {
		// A problem whose attempt never reached the file (a tear between the two lines) has nothing to show; its line stays in the file.
		if (!p.attempts.length) by.delete(p.id);
		else p.state = (p.attempts.at(-1)!.outcomes.findLast((o) => o.result !== "later not right")?.result ?? "waiting") as State;
	}
	return [...by.values()];
}

const HIDDEN_ALL = new RegExp(HIDDEN.source, "gu");

/** One line of the persona's words: whitespace collapsed, hidden characters stripped, cut at MAX_FIELD characters (at a word boundary where one is near). */
export function cleanField(raw: unknown): string {
	const s = String(raw ?? "").replace(/\s+/g, " ").replace(HIDDEN_ALL, "").trim();
	const cs = [...s];
	if (cs.length <= MAX_FIELD) return s;
	const cut = cs.slice(0, MAX_FIELD).join("");
	const sp = cut.lastIndexOf(" ");
	return (sp > MAX_FIELD * 0.6 ? cut.slice(0, sp) : cut).trimEnd();
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

export type Fields = { problem?: unknown; why?: unknown; expect?: unknown };
export type Checked = { none: true } | { error: string } | { ref: { id: string } | { text: string }; why: string; expect: string };

/**
 * What the three optional fields of a save say. `none`: all three empty. `error`: the one line the result ends with, and
 * nothing is recorded (`again`: the persona may save the same text again, which a remembered line cannot ask for). The
 * save itself is never refused over them. `p<n>`, or words that start with `p<n>` and a word boundary, name that
 * problem and an unknown one is an error; words equal to an existing problem's text (case and spacing aside) join it;
 * anything else is a new problem.
 */
export function checkFields(views: ProblemView[], fields: Fields, again: boolean): Checked {
	const problem = cleanField(fields.problem);
	const why = cleanField(fields.why);
	const expect = cleanField(fields.expect);
	if (!problem && !why && !expect) return { none: true };
	const retry = (how: string) => (again ? ` ${how}` : "");
	if (!problem || !why || !expect) return { error: `Not recorded as a problem: give problem, why and expect together.${retry("Save the same text again with all three to record it.")}` };
	const named = /^p\d+(?![\w])/i.exec(problem);
	if (named) {
		const id = named[0].toLowerCase();
		if (views.some((v) => v.id === id)) return { ref: { id }, why, expect };
		const yours = views.length ? `Yours: ${views.map((v) => v.id).join(", ")}.` : "You have none yet.";
		return { error: `Not recorded as a problem: you have no problem ${id}. ${yours}${retry(views.length ? "Save the same text again with one of these, or the problem in words." : "Save the same text again with the problem in words.")}` };
	}
	const same = views.find((v) => squash(v.text) === squash(problem));
	return same ? { ref: { id: same.id }, why, expect } : { ref: { text: problem }, why, expect };
}

/** `n` is the attempt's position among the problem's readable attempts (what the persona, the digest and Setup say); its id's number can be higher where a line was skipped. */
export type Plan = { lines: Line[]; problem: string; n: number; isNew: boolean };

/** The lines one attempt adds: the problem when it is new, then the attempt. Ids are the next free ones; `floor` is the highest problem number the raw file mentions (highestProblem), `attemptFloor` the highest attempt number it mentions for the problem (highestAttempt). */
export function planAttempt(views: ProblemView[], input: { ref: { id: string } | { text: string }; why: string; expect: string; change: AttemptChange; at: string; run?: string; model: string; floor?: number; attemptFloor?: number }): Plan {
	const lines: Line[] = [];
	let id: string;
	let n: number;
	let k: number;
	let isNew = false;
	if ("id" in input.ref) {
		id = input.ref.id;
		const mine = views.find((v) => v.id === id)?.attempts ?? [];
		n = mine.length + 1;
		k = Math.max(input.attemptFloor ?? 0, ...mine.map((a) => Number(a.id.split(".")[1]) || 0)) + 1;
	} else {
		id = `p${Math.max(0, input.floor ?? 0, ...views.map((v) => Number(v.id.slice(1)) || 0)) + 1}`;
		n = 1;
		k = 1;
		isNew = true;
		lines.push({ v: 1, type: "problem", id, at: input.at, text: input.ref.text, ...(input.run ? { run: input.run } : {}), model: input.model });
	}
	lines.push({ v: 1, type: "attempt", id: `${id}.${k}`, problem: id, at: input.at, ...(input.run ? { run: input.run } : {}), model: input.model, change: input.change, why: input.why, expect: input.expect });
	return { lines, problem: id, n, isNew };
}

/** The sentence a save's result ends with once the attempt is written. */
export const recordSuffix = (plan: Pick<Plan, "problem" | "n" | "isNew">): string =>
	plan.isNew ? `Recorded as problem ${plan.problem}, attempt ${plan.n}.` : `Recorded under problem ${plan.problem}, attempt ${plan.n}.`;

/** Words for what an attempt changed. */
export const changeWords = (c: AttemptChange): string => (c.tool === "bots_remember" ? "a memory line" : `skill ${c.skill}`);

const UNRESOLVED: State[] = ["waiting", "did not help", "came back"];
const stateWords = (s: State): string => (s === "waiting" ? "waiting to see" : s);

/**
 * What a run on the owner's Not right sees of the record, run input: one quoted line per problem, unresolved ones first and
 * the newest first, each naming what its last attempt changed (the cue a small model matches on), at most SECTION_BYTES.
 * "" when there is no problem.
 */
export function problemsBrief(views: ProblemView[], cap = SECTION_BYTES): string {
	if (!views.length) return "";
	const order = [...views].sort((a, b) => Number(UNRESOLVED.includes(b.state)) - Number(UNRESOLVED.includes(a.state)) || Date.parse(b.updated) - Date.parse(a.updated));
	const head = ["## Your problems", "", "What you recorded after earlier corrections (your words, quoted). If this correction is one of these coming back, give its id as problem.", ""].join("\n");
	const rows: string[] = [];
	let used = Buffer.byteLength(head) + 64;
	for (const v of order) {
		const last = v.attempts.at(-1)!;
		const row = `${v.id} — ${v.text} (${stateWords(v.state)}; last change: ${changeWords(last.change)}, ${shortDate(last.at)})`;
		used += Buffer.byteLength(row) + 3;
		if (used > cap && rows.length) break;
		rows.push(row);
	}
	const more = order.length - rows.length;
	return `${head}\n${quote(rows.join("\n"))}${more ? `\n\n[${more} more not shown]` : ""}`;
}

/** What `seen` says for a mark of bots. */
const SEEN_READ = (skill: string, owner: Owner) => `${upper(owner.name)} marked a later reply Not right; the run that wrote it had read the skill ${skill}.`;
const SEEN_NAMED = (owner: Owner) => `${upper(owner.name)} said Not right on a reply written after this change, and the fix for it named this problem.`;

/** One mark per attempt and Not right: the id is derived from both, so a second click on the same reply marks nothing more. */
export const backId = (attempt: string, reply: string) => `back_${attempt}_${reply}`;
/** The same for evidence; a distinct prefix, so a came-back mark and evidence on one reply dedupe independently. */
export const lateId = (attempt: string, reply: string) => `late_${attempt}_${reply}`;

export type Mark = { attempt: AttemptView; line: OutcomeLine };
type Wrong = Pick<FeedbackLine, "message" | "run" | "reply_at">;
type Stamp = { at: string; run: string; model: string };

const markOf = (problem: ProblemView, attempt: AttemptView, wrong: Wrong, stamp: Stamp, seen: string, result: OutcomeResult, id: string): Mark => ({
	attempt,
	line: { v: 1, type: "outcome", id, problem: problem.id, attempt: attempt.id, at: stamp.at, run: stamp.run, model: stamp.model, result, by: "bots", seen },
});

/**
 * Evidence, not a verdict: the owner's Not right is on a reply by a run that read a skill after a problem's newest attempt on
 * it and before the reply. Each problem's newest attempt on that skill made before the reply gets one `later not right`
 * line; the run that made the attempt, a read after the reply, a review's reads, a reply older than the attempt and a Not
 * right with no run on its line count for nothing. It does not say which problem the reply was about, so it changes no state.
 */
export function evidenceByRead(views: ProblemView[], wrongs: Wrong[], reads: SkillRead[], stamp: Stamp, owner: Owner): Mark[] {
	const out: Mark[] = [];
	for (const w of wrongs) {
		const replied = w.reply_at ? Date.parse(w.reply_at) : NaN;
		if (!w.run || Number.isNaN(replied)) continue;
		for (const p of views) {
			const skills = new Set(p.attempts.flatMap((a) => (a.change.tool === "bots_skill_save" ? [a.change.skill] : [])));
			for (const skill of skills) {
				const a = p.attempts.findLast((x) => x.change.tool === "bots_skill_save" && x.change.skill === skill && Date.parse(x.at) < replied);
				if (!a || a.run === w.run) continue;
				const at = Date.parse(a.at);
				if (reads.some((u) => u.run === w.run && u.name === skill && u.at > at && u.at < replied)) out.push(markOf(p, a, w, stamp, SEEN_READ(skill, owner), "later not right", lateId(a.id, w.message)));
			}
		}
	}
	return out;
}

/**
 * The state-changing way: the persona's fix for this Not right names the problem. The newest attempt the reply is later
 * than, made in another run, is the one that came back; a reply older than every attempt marks nothing.
 */
export function backByName(problem: ProblemView, wrongs: Wrong[], stamp: Stamp, owner: Owner): Mark[] {
	const out: Mark[] = [];
	for (const w of wrongs) {
		const replied = w.reply_at ? Date.parse(w.reply_at) : NaN;
		if (Number.isNaN(replied)) continue;
		const a = problem.attempts.findLast((x) => Date.parse(x.at) < replied && x.run !== stamp.run);
		if (a) out.push(markOf(problem, a, w, stamp, SEEN_NAMED(owner), "came back", backId(a.id, w.message)));
	}
	return out;
}

/** The persona's Not right lines (not Good) whose feedback message is among `ids`. */
export const wrongOf = (house: House, persona: string, ids: readonly string[]): FeedbackLine[] => readFeedback(house, persona).filter((f) => f.verdict === "wrong" && !!f.feedback && ids.includes(f.feedback));

/** Writes the evidence lines for the Not rights in `feedback` (message ids); returns the lines written. */
export function markEvidence(house: House, persona: string, input: { feedback: readonly string[]; run: string; at: string; model: string }): Line[] {
	const views = foldProblems(readRecord(house, persona));
	if (!views.some((v) => v.attempts.some((a) => a.change.tool === "bots_skill_save"))) return [];
	const wrongs = wrongOf(house, persona, input.feedback);
	if (!wrongs.length) return [];
	return appendRecord(house, persona, evidenceByRead(views, wrongs, skillUses(house, persona), input, house.owner).map((m) => m.line));
}

/** A waiting attempt this old, with no outcome and no sign of the problem since, is shown as quiet (a display state; nothing is written). */
export const NO_SIGN_DAYS = 28;

/** When the last attempt was made, for a waiting problem with no outcome of any kind (evidence included) on any attempt dated at or after it, when it is at least NO_SIGN_DAYS old; undefined otherwise. */
export function quietSince(v: ProblemView, now: number): string | undefined {
	const last = v.attempts.at(-1);
	if (v.state !== "waiting" || !last || now - Date.parse(last.at) < NO_SIGN_DAYS * 86_400_000) return undefined;
	return v.attempts.some((a) => a.outcomes.some((o) => Date.parse(o.at) >= Date.parse(last.at))) ? undefined : last.at;
}

const attemptWords = (c: AttemptChange): string => {
	if (c.tool === "bots_remember") return "added a memory line";
	return c.action === "created" ? `saved new skill ${c.skill}` : c.action === "updated" ? `changed skill ${c.skill}` : `kept skill ${c.skill} as it was`;
};

/**
 * The weekly digest's `## Your problems`: each problem, unresolved first and the newest first, with its last attempt and
 * what it expected, and what has happened since: for a skill, probation's row for that change in the digest's own wording
 * (not a second count); for a problem that came back, when; a later Not right by a run that read the skill, as evidence; a waiting one with no sign for 28 days says so. At most
 * SECTION_BYTES, then a count. The words are the persona's, quoted.
 */
export function problemsSection(views: ProblemView[], rows: ProbationRow[], now: number, owner: Owner, cap = SECTION_BYTES): string {
	const head = ["## Your problems", "", `What you recorded after ${owner.name}'s corrections and what has happened since; the words are yours, quoted. bots_problem_outcome records what you saw.`];
	if (!views.length) return [...head, "", "None recorded yet."].join("\n");
	const order = [...views].sort((a, b) => Number(UNRESOLVED.includes(b.state)) - Number(UNRESOLVED.includes(a.state)) || Date.parse(b.updated) - Date.parse(a.updated));
	const indent = (t: string) => quote(t).replace(/^/gm, "  ");
	const items: string[] = [];
	let used = Buffer.byteLength(head.join("\n")) + 64;
	for (const v of order) {
		const last = v.attempts.at(-1)!;
		const quiet = quietSince(v, now);
		const state = quiet ? `no sign of it since ${shortDate(quiet)}` : stateWords(v.state);
		const lines: string[] = [];
		if (UNRESOLVED.includes(v.state)) {
			lines.push(`- ${v.id}, ${state}: attempt ${last.n} of ${v.attempts.length}, ${shortDate(last.at)}: ${attemptWords(last.change)}.`, indent(v.text), "  You expected:", indent(last.expect));
			const row = last.change.tool === "bots_skill_save" && last.change.ref ? rows.find((r) => r.change === (last.change as { ref?: string }).ref) : undefined;
			const back = last.outcomes.findLast((o) => o.result === "came back");
			if (v.state === "came back" && back) lines.push(`  Came back: your fix for a later Not right named this problem (${shortDate(back.at)}).`);
			else if (row) lines.push(`  Since then: ${probationText(row)}`);
			// Evidence dated at or after the last attempt, wherever it sits: the sign that keeps a waiting problem from reading quiet.
			const late = v.attempts.flatMap((a) => a.outcomes).filter((o) => o.result === "later not right" && Date.parse(o.at) >= Date.parse(last.at)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1);
			if (late) lines.push(`  Since then: ${upper(owner.name)} marked a later reply Not right (${shortDate(late.at)}); that run had read this skill. It may be about something else; see ${owner.name}'s note above.`);
		} else lines.push(`- ${v.id}, ${state} (${shortDate(last.outcomes.findLast((o) => o.result !== "later not right")?.at ?? last.at)}):`, indent(v.text));
		const item = lines.join("\n");
		used += Buffer.byteLength(item) + 1;
		if (used > cap && items.length) break;
		items.push(item);
	}
	const more = order.length - items.length;
	return [...head, "", items.join("\n"), ...(more ? ["", `[${more} more not shown]`] : [])].join("\n");
}

/** The Setup page's record: every problem, the newest first, with its attempts and their outcomes; hidden characters shown. */
export function problemsJson(views: ProblemView[], now: number) {
	const esc = escapeControls;
	return [...views]
		.sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated))
		.map((v) => ({
			id: v.id,
			text: esc(v.text),
			at: v.at,
			model: esc(v.model),
			state: v.state,
			quiet: quietSince(v, now) ?? null,
			attempts: v.attempts.map((a) => ({
				id: a.id,
				n: a.n,
				at: a.at,
				run: a.run ?? null,
				model: esc(a.model),
				change: a.change.tool === "bots_remember" ? { tool: a.change.tool, line: esc(a.change.line) } : { tool: a.change.tool, skill: esc(a.change.skill), action: a.change.action },
				why: esc(a.why),
				expect: esc(a.expect),
				outcomes: a.outcomes.map((o) => ({ at: o.at, result: o.result, by: esc(o.by), seen: esc(o.seen), model: esc(o.model) })),
			})),
		}));
}
