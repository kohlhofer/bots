// The weekly reflection: once a week (bots.yaml reflect_at, personas 10 minutes apart in id order) each persona with
// bots.reflect: weekly looks back at its week's runs and the owner's feedback, and fixes how it works: skills and memory.
// The fire is a message from bots in its inbox (kind reflect, a fixed id per due time), so it happens once across
// restarts as schedule fires do; the run is outside the hourly rate and may only use REFLECT_TOOLS.
import fs from "node:fs";
import path from "node:path";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { readFeedback } from "./feedback.ts";
import { writeAtomic, type House, type Meta } from "./house.ts";
import { localShort, utcStamp } from "./own-schedule.ts";
import { parseCron } from "./persona.ts";
import { cap, type Owner } from "./owner.ts";
import { BROWSED_SUMMARY, longLocal, youAre } from "./prompt.ts";
import { days, localDate, readDay, type RunRecord } from "./records.ts";
import { ARCHIVE_NAME, readArchive } from "./memory-archive.ts";
import { ARCHIVE_DAYS, archivedText, parseSkill, skillStatuses, STALE_DAYS } from "./skills.ts";
import { chars, escapeControls, quote, truncateBytes } from "./text.ts";

/** What a reflection may call: memory, skills, recall, reading work/ and proposing an About you line, which only makes a card. Nothing that sends or reaches outside. */
export const REFLECT_TOOLS = ["bots_remember", "bots_rewrite_memory", "recall", "bots_skill_save", "bots_skill_read", "bots_skill_delete", "bots_about_propose", "bots_problem_outcome", "read_file", "list_files"];
export const DEFAULT_REFLECT_AT = "0 19 * * 0";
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

