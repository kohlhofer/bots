// The weekly reflection: once a week (bots.yaml reflect_at, personas 10 minutes apart in id order) each persona with
// bots.reflect: weekly looks back at its week's runs and the owner's feedback, and fixes how it works: skills and memory.
// The fire is a message from bots in its inbox (kind reflect, a fixed id per due time), so it happens once across
// restarts as schedule fires do; the run is outside the hourly rate and may only use REFLECT_TOOLS.
import fs from "node:fs";
import path from "node:path";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { readFeedback } from "./feedback.ts";
import type { House, Meta } from "./house.ts";
import { writeAtomic } from "./fsx.ts";
import { localShort, utcStamp } from "./own-schedule.ts";
import { parseCron } from "./persona.ts";
import { cap, type Owner } from "./owner.ts";
import { BROWSED_SUMMARY, longLocal, youAre } from "./prompt.ts";
import { days, localDate, readDay, type RunRecord } from "./records.ts";
import { ARCHIVE_NAME, readArchive } from "./memory-archive.ts";
import { ARCHIVE_DAYS, archivedText, parseSkill, skillStatuses, STALE_DAYS } from "./skills.ts";
import { chars, escapeControls, quote, truncateBytes } from "./text.ts";
import type { Message } from "./house.ts";
import type { Persona } from "./persona.ts";
import { isFeedback } from "./prompt.ts";
import { archiveDue, type SkillChange } from "./skills.ts";
import { computeOutcome, fireDueOf, logOutcome, readOutcomes, reviewNoticeDue, reviewNoticeText, sinceSection, stampTime, worseTwice, type Outcome } from "./outcome.ts";
import { repeatSection } from "./learn.ts";
import { foldProblems, markEvidence, problemsBrief, problemsSection, readRecord } from "./problems.ts";

/** What a reflection may call: memory, skills, recall, reading work/ and proposing an About you line, which only makes a card. Nothing that sends or reaches outside. */
export const REFLECT_TOOLS = ["bots_remember", "bots_rewrite_memory", "recall", "bots_skill_save", "bots_skill_read", "bots_skill_delete", "bots_about_propose", "bots_problem_outcome", "read_file", "list_files"];
export const STAGGER_MS = 10 * 60_000;
const WEEK_MS = 7 * 86_400_000;

export const reflectFireId = (persona: string, due: number) => `reflect-${persona}-${utcStamp(due)}`;
export const isReflectFire = (m: { meta: Pick<Meta, "from" | "kind"> }) => m.meta.from === "bots" && m.meta.kind === "reflect";

/**
 * The reflections due in (since, now]: the persona at index i of `ids` (sorted) reflects i * 10 minutes after
 * reflect_at's time. At most one per persona, the latest.
 */
export function reflectDue(expr: string, ids: string[], since: number, now: number): { persona: string; due: number }[] {
	const cron = parseCron(expr);
	const out: { persona: string; due: number }[] = [];
	[...ids].sort().forEach((persona, i) => {
		const off = i * STAGGER_MS;
		let last: number | undefined;
		for (let t = cron.nextRun(new Date(since - off))?.getTime(), n = 0; t !== undefined && t <= now - off && n < 1000; t = cron.nextRun(new Date(t))?.getTime(), n++) last = t;
		if (last !== undefined) out.push({ persona, due: last + off });
	});
	return out;
}

/**
 * The base reflect_at time a fire belongs to: the last cron fire at or before its due time, which every persona's fire
 * shares (the stagger only moves the later ones past it). Falls back to the due time when the cron has no such fire in
 * 8 days. Wrong only for a reflect_at that fires more often than the stagger spans.
 */
export const baseFireTime = (expr: string, due: number): number => reflectDue(expr, ["_"], due - 8 * 86_400_000, due)[0]?.due ?? due;

/**
 * Whether a reflection fire for the persona is already in its inbox or done/ from the last day: the stagger moves when
 * a persona comes or goes, and a moved time must not make a second reflection in the same week.
 */
export function firedRecently(house: House, persona: string, now: number): boolean {
	const prefix = `reflect-${persona}-`;
	for (const dir of [house.inbox(persona), path.join(house.inbox(persona), "done")]) {
		let names: string[] = [];
		try {
			names = fs.readdirSync(dir);
		} catch {
			continue;
		}
		for (const n of names) {
			const m = n.startsWith(prefix) ? /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})\.md$/.exec(n.slice(prefix.length)) : null;
			if (!m) continue;
			const at = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
			if (now - at < 86_400_000) return true;
		}
	}
	return false;
}

export function writeReflectFire(house: House, persona: string, due: number, now: number): Meta {
	const id = reflectFireId(persona, due);
	const meta: Meta = { id, from: "bots", to: persona, thread: id, hop: 0, created: new Date(now).toISOString(), kind: "reflect" };
	house.write(meta, `Your weekly review is due (${localShort(due)}).\n`);
	return meta;
}

/** The persona's own runs of the last 7 days, oldest first; upkeep and reflections aside. */
function weekRuns(house: House, persona: string, now: number): RunRecord[] {
	const from = now - WEEK_MS;
	const first = localDate(from - 86_400_000);
	const out: RunRecord[] = [];
	for (const d of days(house.runsDir())) {
		if (d < first) break;
		for (const r of readDay(house.runsDir(), d)) {
			if (r.persona !== persona || r.worker || r.triggers.includes("upkeep") || r.triggers.includes("reflect")) continue;
			const t = Date.parse(r.started);
			if (t >= from && t <= now) out.push(r);
		}
	}
	return out.sort((a, b) => Date.parse(a.started) - Date.parse(b.started));
}

/**
 * Why the weekly review should run, empty when the week had nothing to review: a run of the week (any status), a line
 * of the owner's feedback, or a memory longer than the prompt shows. Stale and archived skills are not reasons: a persona
 * idle for a month still skips.
 */
export function reflectNeeded(house: House, persona: string, now: number, memoryChars: number): string[] {
	const out: string[] = [];
	if (weekRuns(house, persona, now).length) out.push("runs");
	if (readFeedback(house, persona, now - WEEK_MS).length) out.push("feedback");
	if (chars(house.memory(persona)) > memoryChars) out.push("memory");
	return out;
}

const STATUS = (owner: Owner): Record<string, string> => ({ succeeded: "succeeded", failed: "failed", timeout: "timed out", interrupted: "interrupted", stopped: `stopped by ${owner.name}`, running: "still running" });
const when = (iso: string) => {
	const t = Date.parse(iso);
	return Number.isNaN(t) ? iso : localShort(t);
};
const cut = (s: string, max = 400) => {
	const t = truncateBytes(s.trim(), max);
	return t.length < s.trim().length ? `${t} …` : t;
};

/** What the reflection looks back at: the week's runs, the owner's feedback, the skills and how big memory is. */
export function reflectDigest(house: House, persona: string, now: number, memoryChars: number, archived: string[] = [], since = "", repeat = "", problems = ""): string {
	const runs = weekRuns(house, persona, now);
	const status = STATUS(house.owner);
	const out: string[] = [];
	if (since) out.push(since, "");
	if (repeat) out.push(repeat, "");
	out.push(`## Your week (since ${localShort(now - WEEK_MS)})`, "");
	if (!runs.length) out.push("No runs.");
	else {
		const by = new Map<string, number>();
		for (const r of runs) by.set(r.status, (by.get(r.status) ?? 0) + 1);
		const order = ["succeeded", "failed", "timeout", "interrupted", "stopped", "running"];
		out.push(`${runs.length} run${runs.length === 1 ? "" : "s"}: ${order.filter((s) => by.get(s)).map((s) => `${by.get(s)} ${status[s]}`).join(", ")}.`);
		const bad = runs.filter((r) => r.status === "failed" || r.status === "timeout" || r.status === "interrupted").slice(-10);
		if (bad.length) {
			out.push("", "Runs that went wrong (summaries are your own words, quoted):");
			for (const r of bad) {
				out.push("", `- ${when(r.started)}, run ${r.id}, ${status[r.status] ?? r.status}: ${escapeControls(cut(r.error ?? "no error recorded", 300))}`);
				if (r.browsed) out.push(BROWSED_SUMMARY);
				else if (r.summary?.trim()) out.push(quote(cut(r.summary)));
			}
		}
		// A browsed run's summary is withheld, so it is no example: it is counted above and left out here.
		const good = runs.filter((r) => r.status === "succeeded" && r.summary?.trim() && !r.browsed).slice(-5);
		if (good.length) {
			out.push("", "Some that went well:");
			for (const r of good) out.push("", `- ${when(r.started)}, run ${r.id}:`, quote(cut(r.summary ?? "", 240)));
		}
	}
	const fb = readFeedback(house, persona, now - WEEK_MS);
	out.push("", `## ${cap(house.owner.name)}'s feedback this week`, "");
	if (!fb.length) out.push("None.");
	for (const f of fb) {
		out.push(`- ${when(f.at)}: ${f.verdict === "good" ? "Good" : "Not right"} on your message ${f.message}, which began:`, quote(cut(f.excerpt, 300)));
		if (f.verdict === "wrong") out.push(f.note ? "  What it should have done:" : "  No note.", ...(f.note ? [quote(cut(f.note, 600))] : []));
		out.push("");
	}
	if (problems) out.push("", problems);
	const skills = skillStatuses(house, persona, now).skills;
	out.push("", "## Your skills now", "");
	out.push(skills.length ? quote(skills.map((s) => `${s.name} — ${s.summary}`).join("\n")) : "None yet.");
	if (skills.length) {
		out.push("", `How each was used (reads in the last ${STALE_DAYS} days; a review's own reads do not count):`, "");
		for (const s of skills) out.push(`- ${s.name}: ${s.state}, ${s.reads} read${s.reads === 1 ? "" : "s"}, ${s.last_read ? `last read ${when(s.last_read)}` : "never read"}`);
	}
	if (archived.length) {
		out.push("", "## Just archived", "", `Not read or changed for ${ARCHIVE_DAYS} days, so bots moved these out of your skills just now. They leave your prompt from the next context. Save one under the same name if you still need it; otherwise let it go.`, "");
		out.push(quote(archived.map((n) => `${n} — ${parseSkill(archivedText(house, persona, n) ?? "").summary}`).join("\n")));
	}
	const memory = house.memory(persona);
	out.push("", "## Your memory", "", `memory.md is ${chars(memory)} characters; the prompt shows up to ${memoryChars}.`);
	const archive = readArchive(house, persona);
	if (archive.trim()) out.push(`${ARCHIVE_NAME} holds ${archive.replace(/\n$/, "").split("\n").length} older lines, moved there when memory was full or past their until date; recall searches them. Keep a fact in memory.md without a date stamp if it must stay in view.`);
	return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

/**
 * The deploy step that comes with reflections: each persona's own `tidy-memory` schedule is now the weekly review's
 * job, so it is removed from schedule.json (atomic). Returns one line per persona it touched or could not read.
 */
export function migrateReflect(house: House, id = "tidy-memory"): string[] {
	const out: string[] = [];
	let names: string[] = [];
	try {
		names = fs.readdirSync(path.join(house.root, "personas")).sort();
	} catch {
		return out;
	}
	for (const who of names) {
		const file = path.join(house.personaDir(who), "schedule.json");
		if (who.startsWith(".") || !fs.existsSync(file)) continue;
		let data: { version?: unknown; entries?: { id?: unknown; kind?: unknown; cron?: unknown; at?: unknown; note?: unknown }[] };
		try {
			data = JSON.parse(fs.readFileSync(file, "utf8"));
			if (data?.version !== 1 || !Array.isArray(data.entries)) throw new Error("it is not version 1 with an entries list");
		} catch (err) {
			out.push(`${who}: schedule.json is unreadable (${(err as Error).message}); left as it is`);
			continue;
		}
		const gone = data.entries.filter((e) => e?.id === id);
		if (!gone.length) continue;
		writeAtomic(file, `${JSON.stringify({ ...data, entries: data.entries.filter((e) => e?.id !== id) }, null, 2)}\n`);
		for (const e of gone) out.push(`${who}: removed ${id} (${e.kind === "once" ? `once ${String(e.at)}` : `cron ${String(e.cron)}`}): ${escapeControls(String(e.note ?? ""))}`);
	}
	return out;
}

/** The input of a reflection run. */
export function reflectPrompt(input: { runId: string; owner: Owner; persona: string; name?: string; now: number; digest: string }): string {
	return [
		`# bots run ${input.runId}`,
		`${youAre(input.persona, input.name)} Local time: ${longLocal(input.now)}.`,
		"You woke for: your weekly review, not a message.",
		"",
		`Once a week you look back at how your work went and improve how you do it: your skills and your memory. What follows is from bots: your week's runs, ${input.owner.name}'s feedback, your problems, your skills and the size of your memory.`,
		"",
		input.digest,
		"",
		"## What to do now",
		"",
		"1. For each problem under Your problems that is waiting: if what happened since tells you, record it with bots_problem_outcome, helped or did not help. Say did not help as readily as helped; a change that did not help is worth knowing. Leave it when it is too early to tell.",
		`2. For each run that went wrong and each Not right from ${input.owner.name}: find the cause and fix how you work. Update the skill that covers it, or save a new one, and give problem (the id from Your problems when it is one of them, else what went wrong in one line), why and expect with it.`,
		"3. Delete skills that are wrong or stale with bots_skill_delete; merge near-duplicates into one. A skill the digest marks stale: delete it if it no longer earns its place, leave it if it does.",
		"4. Tidy your memory with bots_rewrite_memory: keep what still matters, merge repeats, drop what is done or stale. Skip it when it is tidy already.",
		`Only ${REFLECT_TOOLS.join(", ")} work in this run; send nothing to anyone. End with one paragraph: what you changed and why.`,
		"",
	].join("\n");
}

/** What a reflection changed, from its tool results: skills saved and deleted, a memory rewrite, notes added. */
export function reflectOutcome(entries: readonly EntryRecord[]): { skills_saved: number; skills_deleted: number; memory_rewritten: boolean; notes: number } {
	const out = { skills_saved: 0, skills_deleted: 0, memory_rewritten: false, notes: 0 };
	for (const e of entries)
		for (const m of e.model ?? []) {
			if (m.role !== "toolResult" || m.isError) continue;
			const t = m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
			if (m.toolName === "bots_skill_save" && t.startsWith("Saved skill")) out.skills_saved++;
			else if (m.toolName === "bots_skill_delete" && t.startsWith("Deleted skill")) out.skills_deleted++;
			else if (m.toolName === "bots_rewrite_memory" && t.startsWith("Memory replaced")) out.memory_rewritten = true;
			else if (m.toolName === "bots_remember" && t.startsWith("Saved to memory")) out.notes++;
		}
	return out;
}


/** How often the schedule pass looks at the weekly notice's 24-hour backstop. */
const REVIEW_BACKSTOP_EVERY_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

export type ReviewsEnv = {
	house: House;
	/** bots.yaml's reflect_at and memory_chars. */
	reflectAt: string;
	memoryChars: number;
	log: (line: string) => void;
	now: () => number;
	notice: (text: string, id: string) => void;
	name: (id: string) => string;
	emit: (type: string, persona: string | null, run: string | null, data: unknown) => void;
	personas: () => Iterable<Persona>;
	/** The memory archive's step (src/memory-archive.ts). */
	archiveMemory: (persona: string, why: string) => void;
	skillChanged: (c: SkillChange) => void;
	/** The model id a persona runs on, stamped on its evidence lines. */
	modelIdOf: (persona: string) => string;
};

/** The weekly review's steps that need no model: the archiving, the scorecard line and the digest's sections, and the owner's weekly notice. */
export class Reviews {
	private checked = 0;
	private backstopWeek = "";
	private env: ReviewsEnv;

	constructor(env: ReviewsEnv) {
		this.env = env;
	}

	/**
	 * Everything a weekly review does before its digest, no model involved, each step on its own: a failure loses that
	 * step and never the review. Archives the idle skills, decides whether the week gave the review something
	 * (`needed`), writes the persona's scorecard line (once per fire, so a rerun after a crash keeps the first) and builds the
	 * digest's "Since your last review" section from it. A quiet week still gets its line.
	 */
	prepare(key: string, persona: Persona, now: number, fireId: string, runId: string): { archived: string[]; needed: boolean; since: string; repeat: string; problems: string } {
		const { house, log } = this.env;
		const weekly = persona.reflect === "weekly";
		const archived = weekly ? this.archiveSkills(key, now, fireId) : [];
		this.env.archiveMemory(key, "review");
		let needed = true;
		try {
			needed = reflectNeeded(house, key, now, this.env.memoryChars).length > 0;
		} catch (err) {
			log(`EVENT review-step-failed ${key} needed: ${(err as Error).message}`);
		}
		let line: Outcome | undefined;
		if (weekly)
			try {
				const id = `outcome_${fireId}`;
				line = readOutcomes(house, { records: 400 }).find((o) => o.id === id);
				if (!line) {
					line = computeOutcome(house, { id, persona: key, week: this.weekOf(fireId, now), now, held: needed, reviewRun: runId });
					logOutcome(house, line);
				}
			} catch (err) {
				line = undefined;
				log(`EVENT review-step-failed ${key} outcome: ${(err as Error).message}`);
			}
		let since = "";
		if (line && needed)
			try {
				since = sinceSection(house, key, now, line);
			} catch (err) {
				log(`EVENT review-step-failed ${key} since: ${(err as Error).message}`);
			}
		let repeat = "";
		if (line && needed)
			try {
				repeat = repeatSection(line.repeats, house.owner);
			} catch (err) {
				log(`EVENT review-step-failed ${key} repeat: ${(err as Error).message}`);
			}
		// The problems, with the probation rows the scorecard line already computed: not a second count.
		let problems = "";
		if (needed)
			try {
				problems = problemsSection(foldProblems(readRecord(house, key)), line?.probation ?? [], now, house.owner);
			} catch (err) {
				log(`EVENT review-step-failed ${key} problems: ${(err as Error).message}`);
			}
		return { archived, needed, since, repeat, problems };
	}

	/** The week stamp of a review fire: the UTC stamp of the base reflect_at fire, the same for every persona. */
	private weekOf(fireId: string, now: number): string {
		const due = fireDueOf(fireId);
		return utcStamp(baseFireTime(this.env.reflectAt, Number.isNaN(due) ? now : due));
	}

	/**
	 * One notice to the owner per week, naming every persona whose week was worse and so was its week before. The reviews are
	 * staggered, so a notice sent at the first finish would leave out the personas whose line comes later: this returns
	 * until every persona with `reflect: weekly` has its line for the week, and the finish or quiet skip that completes the
	 * set sends it. Backstop, so a persona whose fire never comes (added mid-week, fired recently) cannot hold it back
	 * forever: it is also sent when the persona finishing is the last weekly persona in id order, or when 24 hours have
	 * passed since the week's base stamp. The notice id is the week, so a later look says nothing again.
	 */
	notice(fireId: string | undefined, key: string): void {
		try {
			if (!fireId) return;
			const now = this.env.now();
			this.sendNotice(this.weekOf(fireId, now), key, now);
		} catch (err) {
			this.env.log(`EVENT review-notice-failed: ${(err as Error).message}`);
		}
	}

	/**
	 * The 24-hour backstop of the weekly notice, from the schedule pass: if the last persona's fire never comes, no review
	 * finishes to look. At most every ten minutes, and the ledger is read only once the week is a day old and unsent.
	 */
	backstop(now: number): void {
		if (now - this.checked < REVIEW_BACKSTOP_EVERY_MS) return;
		this.checked = now;
		try {
			const week = utcStamp(baseFireTime(this.env.reflectAt, now));
			if (now - stampTime(week) < DAY_MS || this.backstopWeek === week) return;
			this.sendNotice(week, "", now);
			// After the look, so one that failed is made again.
			this.backstopWeek = week;
		} catch (err) {
			this.env.log(`EVENT review-notice-failed: ${(err as Error).message}`);
		}
	}

	/** Sends the week's notice when it is due and not sent; `key` is the persona finishing, empty for the backstop alone. */
	private sendNotice(week: string, key: string, now: number): void {
		const { house } = this.env;
		const nid = `review-${week}`;
		if (house.exists(house.owner.id, nid)) return;
		const lines = readOutcomes(house, { records: 400 });
		const weekly = [...this.env.personas()].filter((p) => p.reflect === "weekly").map((p) => p.id).sort();
		const have = new Set(lines.filter((o) => o.week === week).map((o) => o.persona));
		if (!reviewNoticeDue({ weekly, have, finishing: key, week, now })) return;
		const rows = worseTwice(lines, week);
		if (rows.length) this.env.notice(reviewNoticeText(week, rows, (p) => this.env.name(p)), nid);
	}

	/** The archiving step of a weekly review, no model involved. A failure costs a week's archiving, never the review. */
	private archiveSkills(persona: string, now: number, fireId: string): string[] {
		try {
			const { moved, names } = archiveDue(this.env.house, persona, now, fireId);
			for (const c of moved) {
				this.env.log(`EVENT skill-archived ${persona} ${c.name}`);
				this.env.skillChanged(c);
			}
			return names;
		} catch (err) {
			this.env.log(`EVENT skill-archive-failed ${persona}: ${(err as Error).message}`);
			return [];
		}
	}

	/**
	 * What a run on the owner's Not right sees of the persona's problems. First the evidence bots knows by itself: a reply written
	 * after a skill attempt, by a run that read the skill, gets a `later not right` line on that attempt (also for a persona
	 * whose feedback run may not save); it changes no state and the brief does not show it. Then the brief, which buildPrompt shows only to a persona that may save. A bad file never fails the run.
	 */
	problemsBrief(key: string, runId: string, now: number, batch: Message[]): string {
		const { house } = this.env;
		const ids = batch.filter((m) => isFeedback(m, house.owner.id)).map((m) => m.meta.id);
		if (!ids.length) return "";
		try {
			const written = markEvidence(house, key, { feedback: ids, run: runId, at: new Date(now).toISOString(), model: this.env.modelIdOf(key) });
			for (const problem of new Set(written.map((l) => (l as { problem: string }).problem))) this.env.emit("problem.changed", key, runId, { problem, kinds: ["outcome"] });
			return problemsBrief(foldProblems(readRecord(house, key)));
		} catch (err) {
			this.env.log(`EVENT problems-brief-failed ${key}: ${(err as Error).message}`);
			return "";
		}
	}
}
