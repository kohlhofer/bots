// Skills: a persona's own playbooks, personas/<id>/skills/<name>.md, a `summary:` line of frontmatter and a Markdown
// body. Text only: a skill never grants a tool or a permission. The persona writes them with bots_skill_save, the owner
// deletes them from the web page; every change is one JSON line in runs/skill-changes.jsonl with a unified diff.
// Each read is a line in runs/skill-use.jsonl. A skill neither read nor changed for STALE_DAYS is stale; at ARCHIVE_DAYS
// the runtime moves it to skills/.archive/ just before a weekly review, where listing, the prompt and recall do not see it.
import fs from "node:fs";
import path from "node:path";
import { cappedDiff } from "./diff.ts";
import type { House } from "./house.ts";
import { writeAtomic } from "./fsx.ts";
import { appendLine } from "./fsx.ts";
import { escapeControls, HIDDEN, quote } from "./text.ts";
import { type Owner } from "./owner.ts";

export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const MAX_SKILL_BYTES = 8 * 1024;
export const MAX_SUMMARY = 160;
export const MAX_SKILLS = 30;
/** A change's diff in the log, at most this many bytes. */
export const MAX_DIFF = 8 * 1024;
/** No read and no change for this many days: stale. */
export const STALE_DAYS = 30;
/** No read and no change for this many days: archived at the next weekly review. */
export const ARCHIVE_DAYS = 90;
const DAY_MS = 86_400_000;

export type Skill = { name: string; summary: string; body: string };
export type SkillInfo = { name: string; summary: string; updated: string; size: number };
export type SkillState = "active" | "stale" | "archived";
/** A skill with its use: `reads` in the last STALE_DAYS, `last_read` over all time. */
export type SkillStatus = SkillInfo & { state: SkillState; reads: number; last_read: string | null };
export type SkillChange = {
	/** Names the change, so a rerun after a crash logs it once. */
	id: string;
	at: string;
	persona: string;
	name: string;
	action: "created" | "updated" | "deleted" | "archived" | "restored";
	/** The persona's id, alex, or bots (archiving). */
	by: string;
	run?: string;
	/** A weekly review made the change (a deletion by it goes to the archive). */
	review?: true;
	diff: string;
};

export const skillsDir = (house: House, persona: string) => path.join(house.personaDir(persona), "skills");
const fileOf = (house: House, persona: string, name: string) => path.join(skillsDir(house, persona), `${name}.md`);
// A dot directory, so the skill listing and recall's directory walk both pass over it.
const archiveDir = (house: House, persona: string) => path.join(skillsDir(house, persona), ".archive");
const archivedOf = (house: House, persona: string, name: string) => path.join(archiveDir(house, persona), `${name}.md`);

/** The file a skill is stored as. */
export function renderSkill(summary: string, body: string): string {
	return `---\nsummary: ${summary}\n---\n${body.endsWith("\n") ? body : `${body}\n`}`;
}

/** A skill file's summary and body; a file without the frontmatter is all body. */
export function parseSkill(text: string): { summary: string; body: string } {
	const m = /^---\r?\nsummary: ?(.*)\r?\n---\r?\n/.exec(text);
	return m ? { summary: m[1].trim(), body: text.slice(m[0].length) } : { summary: "", body: text };
}

/** Why a save is refused, or undefined when it may go ahead. */
export function checkSkill(name: unknown, summary: unknown, content: unknown): string | undefined {
	const n = String(name ?? "");
	if (!SKILL_NAME.test(n)) return `the name ${JSON.stringify(n.slice(0, 60))} is not a skill name: a-z, 0-9 and -, starting with a letter or digit, at most 48`;
	const s = String(summary ?? "");
	if (!s.trim()) return "the summary is empty";
	if (/[\r\n]/.test(s.trim())) return "the summary must be one line";
	if ([...s.trim()].length > MAX_SUMMARY) return `the summary is over ${MAX_SUMMARY} characters`;
	const c = String(content ?? "");
	if (!c.trim()) return "the content is empty";
	if (Buffer.byteLength(c) > MAX_SKILL_BYTES) return `the content is over ${MAX_SKILL_BYTES} bytes; keep a skill short and concrete`;
	for (const [what, t] of [
		["summary", s],
		["content", c.replace(/\r\n/g, "\n")],
	] as const) {
		const hidden = t.match(HIDDEN);
		if (hidden) return `the ${what} has a control, bidi or zero-width character, ${escapeControls(hidden[0])}`;
	}
	return undefined;
}

export function readSkill(house: House, persona: string, name: string): Skill | undefined {
	if (!SKILL_NAME.test(name)) return undefined;
	let text: string;
	try {
		text = fs.readFileSync(fileOf(house, persona, name), "utf8");
	} catch {
		return undefined;
	}
	return { name, ...parseSkill(text) };
}

/** The skill file as it is, or undefined when there is none. */
export function skillText(house: House, persona: string, name: string): string | undefined {
	if (!SKILL_NAME.test(name)) return undefined;
	try {
		return fs.readFileSync(fileOf(house, persona, name), "utf8");
	} catch {
		return undefined;
	}
}

/** The persona's skills by name: summary, last change and size. Files that are not skills are skipped. */
export function listSkills(house: House, persona: string): SkillInfo[] {
	return listDir(skillsDir(house, persona));
}

function listDir(dir: string): SkillInfo[] {
	let names: string[] = [];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	const out: SkillInfo[] = [];
	for (const n of names.sort()) {
		if (!n.endsWith(".md") || !SKILL_NAME.test(n.slice(0, -3))) continue;
		try {
			const p = path.join(dir, n);
			const st = fs.lstatSync(p);
			if (!st.isFile()) continue;
			out.push({ name: n.slice(0, -3), summary: parseSkill(fs.readFileSync(p, "utf8")).summary, updated: st.mtime.toISOString(), size: st.size });
		} catch {}
	}
	return out;
}

/** Writes the skill (atomic). The caller checked it. */
export function writeSkill(house: House, persona: string, name: string, summary: string, body: string): string {
	const text = renderSkill(summary.trim(), body.replace(/\r\n/g, "\n"));
	// Only a real change moves the file's mtime: an identical save must not make an unused skill look alive.
	if (skillText(house, persona, name) !== text) writeAtomic(fileOf(house, persona, name), text);
	return text;
}

export function removeSkill(house: House, persona: string, name: string): void {
	fs.rmSync(fileOf(house, persona, name), { force: true });
}

/** A review's deletion: the archived copy (atomic, from the text the skill had), then the live file goes. Safe to repeat. */
export function archiveDeleted(house: House, persona: string, name: string, text: string): void {
	writeAtomic(archivedOf(house, persona, name), text);
	removeSkill(house, persona, name);
}

/** The change's diff, cut at MAX_DIFF bytes on a line. */
export const skillDiff = (before: string, after: string): string => cappedDiff(before, after, MAX_DIFF);

export const changesFile = (house: House) => path.join(house.runsDir(), "skill-changes.jsonl");

/** Every change logged, oldest first; lines that do not parse are skipped. */
export function readChanges(house: House): SkillChange[] {
	let text = "";
	try {
		text = fs.readFileSync(changesFile(house), "utf8");
	} catch {
		return [];
	}
	const out: SkillChange[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const c = JSON.parse(line) as SkillChange;
			if (typeof c?.persona === "string" && typeof c.name === "string") out.push(c);
		} catch {}
	}
	return out;
}

/** Appends the change unless a line with its id is already there. Returns whether it was written. */
export function logChange(house: House, change: SkillChange): boolean {
	const file = changesFile(house);
	try {
		if (fs.readFileSync(file, "utf8").includes(`"id":${JSON.stringify(change.id)}`)) return false;
	} catch {}
	appendLine(file, JSON.stringify(change));
	return true;
}

export type SkillUse = {
	at: string;
	persona: string;
	name: string;
	run?: string;
	/** Read by a weekly review, which reads skills to judge them: logged, but not use, or reviewing would keep every skill alive. */
	review?: true;
};

export const useFile = (house: House) => path.join(house.runsDir(), "skill-use.jsonl");

/**
 * Appends the read unless its exact line is already there: `at` is memoized before this, so a rerun writes the same line.
 * Two reads of one skill in one run in the same millisecond count as one.
 */
export function logSkillUse(house: House, use: SkillUse): boolean {
	const file = useFile(house);
	const line = JSON.stringify(use);
	try {
		if (fs.readFileSync(file, "utf8").includes(`${line}\n`)) return false;
	} catch {}
	appendLine(file, line);
	return true;
}

/** Each skill's reads in the last STALE_DAYS and its last read, reviews aside. Lines that do not parse are skipped. */
function skillUsage(house: House, persona: string, now: number): Map<string, { reads: number; last: number }> {
	const out = new Map<string, { reads: number; last: number }>();
	let text = "";
	try {
		text = fs.readFileSync(useFile(house), "utf8");
	} catch {
		return out;
	}
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const u = JSON.parse(line) as SkillUse;
			const at = Date.parse(u.at);
			if (u.persona !== persona || typeof u.name !== "string" || u.review || Number.isNaN(at)) continue;
			const seen = out.get(u.name) ?? { reads: 0, last: 0 };
			out.set(u.name, { reads: seen.reads + (at > now - STALE_DAYS * DAY_MS && at <= now ? 1 : 0), last: Math.max(seen.last, at) });
		} catch {}
	}
	return out;
}

const lastActive = (s: SkillInfo, use: Map<string, { last: number }>) => Math.max(Date.parse(s.updated), use.get(s.name)?.last ?? 0);

/** The skills in use and the archived ones, each with its state, reads and last read. */
export function skillStatuses(house: House, persona: string, now: number): { skills: SkillStatus[]; archived: SkillStatus[] } {
	const use = skillUsage(house, persona, now);
	const status = (s: SkillInfo, state: SkillState): SkillStatus => {
		const u = use.get(s.name);
		return { ...s, state, reads: u?.reads ?? 0, last_read: u?.last ? new Date(u.last).toISOString() : null };
	};
	return {
		skills: listSkills(house, persona).map((s) => status(s, now - lastActive(s, use) >= STALE_DAYS * DAY_MS ? "stale" : "active")),
		archived: listDir(archiveDir(house, persona)).map((s) => status(s, "archived")),
	};
}

/**
 * Moves every skill past ARCHIVE_DAYS to .archive/ and logs it, by bots. `tag` names the weekly review: the same review
 * after a crash logs a skill once and still reports the ones its first attempt moved. The line goes first, so no move
 * goes unrecorded. `moved` needs its events emitted; `names` is everything this review archived.
 */
export function archiveDue(house: House, persona: string, now: number, tag: string): { moved: SkillChange[]; names: string[] } {
	const use = skillUsage(house, persona, now);
	const moved: SkillChange[] = [];
	const prefix = `skill_archive_${tag}_`;
	for (const s of listSkills(house, persona)) {
		if (now - lastActive(s, use) < ARCHIVE_DAYS * DAY_MS) continue;
		const from = fileOf(house, persona, s.name);
		const change: SkillChange = { id: `${prefix}${s.name}`, at: new Date(now).toISOString(), persona, name: s.name, action: "archived", by: "bots", diff: skillDiff(fs.readFileSync(from, "utf8"), "") };
		logChange(house, change);
		fs.mkdirSync(archiveDir(house, persona), { recursive: true });
		fs.renameSync(from, archivedOf(house, persona, s.name));
		moved.push(change);
	}
	return { moved, names: readChanges(house).filter((c) => c.persona === persona && c.id.startsWith(prefix)).map((c) => c.name) };
}

/** The archived skill as a file, or undefined when there is none. */
export function archivedText(house: House, persona: string, name: string): string | undefined {
	if (!SKILL_NAME.test(name)) return undefined;
	try {
		return fs.readFileSync(archivedOf(house, persona, name), "utf8");
	} catch {
		return undefined;
	}
}

/** A save under an archived name replaces it: the old copy goes, so a later restore cannot overwrite the new skill. */
export function removeArchived(house: House, persona: string, name: string): void {
	fs.rmSync(archivedOf(house, persona, name), { force: true });
}

/** Moves the skill back. The mtime becomes now: a restored skill is fresh, or the next review would archive it again. */
export function unarchive(house: House, persona: string, name: string, now: number): void {
	const to = fileOf(house, persona, name);
	fs.renameSync(archivedOf(house, persona, name), to);
	fs.utimesSync(to, new Date(now), new Date(now));
}

/**
 * The skills section of the system prompt: name and summary of each, no bodies. Summaries are the persona's own text,
 * quoted like memory.
 */
export function skillsSection(owner: Owner, list: Pick<SkillInfo, "name" | "summary">[]): string {
	const out = ["## Your skills", ""];
	if (!list.length) {
		out.push(`None yet. When you work out how to do a recurring task, or ${owner.name} corrects you, save how with bots_skill_save.`);
		return out.join("\n");
	}
	out.push(
		"Playbooks you saved, as they were when this conversation began or was last summarized: name and summary, quoted with `> `. Before a task one of them covers, read it with bots_skill_read; update it when the way changes.",
		"",
		quote(list.map((s) => `${s.name} — ${s.summary}`).join("\n")),
	);
	return out.join("\n");
}
