// Receipts: a persona's own change to itself (a skill saved or deleted with bots_skill_save or bots_skill_delete, an entry of its own schedule
// set or removed with bots_schedule_set or bots_schedule_remove) leaves one, with what was there before and after, so the owner can take it
// back with Undo. runs/receipts/<id>.json, written only by the runtime (no tool reaches runs/), one file per change; the change's line in the
// persona's chat is a notice from bots that names it (`receipt`). Undo is the owner's alone (the API's bearer token), logged in the decision
// log, and puts back exactly the one skill or entry, only while it is still as the change left it. Approval cards (persona.md, scripts, About
// you) are not receipts: those wait for the owner before they happen.
import fs from "node:fs";
import path from "node:path";
import { canonical } from "./approval.ts";
import { recordDecision, writeDecision } from "./decisions.ts";
import { render, ulid, type House, type Meta } from "./house.ts";
import { writeAtomic } from "./fsx.ts";
import { describe, markNoticed, MAX_ENTRIES, readScheduleFile, writeScheduleFile, type Entry } from "./own-schedule.ts";
import { localIso } from "./records.ts";
import { listSkills, logChange, MAX_SKILLS, removeArchived, removeSkill, skillDiff, skillsDir, skillText, type SkillChange } from "./skills.ts";
import { escapeControls } from "./text.ts";

/** How long a receipt offers Undo; the start's sweep removes older receipt files. */
export const RECEIPT_DAYS = 14;
const DAY_MS = 86_400_000;

export type Receipt = {
	/** `skill_<ulid>`, the id of the skill change it is for, or `sched_<ulid>`. */
	id: string;
	at: string;
	persona: string;
	run?: string;
	what: "skill" | "schedule";
	/** The skill's name, or the schedule entry's id. */
	name: string;
	action: "created" | "updated" | "deleted" | "set" | "changed" | "removed";
	/** The skill file's text, or the entry as canonical JSON; null when there was none. */
	before: string | null;
	after: string | null;
	/** A weekly review's deletion went to the archive: Undo takes it out of there. */
	archived?: true;
	/** Undo: `at` when it was pressed (written before anything is put back), `done` when it finished, `change` the skill change it logs. */
	undo?: { at: string; done?: string; change?: string };
};

export type ReceiptState = "can" | "done" | "changed";

export const RECEIPT_ID = /^(skill|sched)_[0-9A-Z]{26}$/;
const dir = (house: House) => path.join(house.runsDir(), "receipts");
const fileOf = (house: House, id: string) => path.join(dir(house), `${id}.json`);
/** The notice's message id: one per receipt, so a rerun writes it once. */
export const noticeId = (id: string) => `rcpt-${id}`;

export function readReceipt(house: House, id: string): Receipt | undefined {
	if (!RECEIPT_ID.test(id)) return undefined;
	try {
		const r = JSON.parse(fs.readFileSync(fileOf(house, id), "utf8")) as Receipt;
		return r && r.id === id && typeof r.persona === "string" && typeof r.name === "string" ? r : undefined;
	} catch {
		return undefined;
	}
}

/** The entry as a receipt keeps it, or null. */
export const entryText = (e: Entry | undefined): string | null => (e ? canonical(e) : null);

/** The one line the persona's chat shows. */
export function receiptLine(r: Receipt): string {
	const who = r.persona;
	if (r.what === "skill") {
		if (r.action === "created") return `${who} saved a new skill, ${r.name}.`;
		if (r.action === "updated") return `${who} changed its skill ${r.name}.`;
		return `${who} deleted its skill ${r.name}${r.archived ? " (kept in its archive)" : ""}.`;
	}
	const e = (r.after ?? r.before) ? (JSON.parse((r.after ?? r.before)!) as Entry) : undefined;
	const what = e ? ` (${describe(e)}): "${escapeControls(e.note)}"` : "";
	if (r.action === "removed") return `${who} removed its schedule ${r.name}${what}.`;
	if (r.action === "changed") return `${who} changed its schedule ${r.name}${what}.`;
	return `${who} set itself a schedule, ${r.name}${what}.`;
}

/**
 * Writes the receipt, then its notice to the owner (a schedule's change writes the receipt before the change and the notice after it). Safe to repeat: a receipt already there is kept as it is (a rerun of the tool writes the same
 * change), and the notice has a fixed id. A skill's notice goes straight to done/ (the Skills list in Activity has it too); a schedule's waits
 * in the inbox, as a schedule a persona set itself always has.
 */
export function writeReceipt(house: House, r: Receipt): void {
	saveReceipt(house, r);
	noticeReceipt(house, r);
}

/** The receipt file alone; one already there is kept as it is. */
export function saveReceipt(house: House, r: Receipt): void {
	if (readReceipt(house, r.id)) return;
	fs.mkdirSync(dir(house), { recursive: true });
	writeAtomic(fileOf(house, r.id), JSON.stringify(r, null, 2));
}

/** The receipt's notice alone, once. */
export function noticeReceipt(house: House, r: Receipt): void {
	const id = noticeId(r.id);
	const owner = house.owner.id;
	if (house.exists(owner, id)) return;
	const meta: Meta = { id, from: "bots", to: owner, thread: id, hop: 0, created: new Date(Date.parse(r.at) || Date.now()).toISOString(), kind: "notice", about: r.persona, receipt: r.id };
	const where = r.what === "skill" ? path.join(house.inbox(owner), "done") : house.inbox(owner);
	fs.mkdirSync(where, { recursive: true });
	writeAtomic(path.join(where, `${id}.md`), render(meta, receiptLine(r)));
}

/** Puts the schedule entry as the receipt's `after` says: a rerun of the tool after a crash makes the same change again, and a held change the owner keeps (src/held-saves.ts) is made. */
export function redoSchedule(house: House, r: Pick<Receipt, "persona" | "name" | "after">): void {
	const file = path.join(house.personaDir(r.persona), "schedule.json");
	const entries = readScheduleFile(file).entries;
	const after = r.after === null ? undefined : (JSON.parse(r.after) as Entry);
	const at = entries.findIndex((e) => e.id === r.name);
	const next = entries.filter((e) => e.id !== r.name);
	if (after) next.splice(at < 0 ? next.length : at, 0, after);
	writeScheduleFile(file, next);
	markNoticed(house.runsDir(), r.persona, r.name, after);
}

/** What is there now, in the receipt's terms; undefined when the schedule file cannot be read. */
function current(house: House, r: Receipt): string | null | undefined {
	if (r.what === "skill") return skillText(house, r.persona, r.name) ?? null;
	try {
		return entryText(readScheduleFile(path.join(house.personaDir(r.persona), "schedule.json")).entries.find((e) => e.id === r.name));
	} catch {
		return undefined;
	}
}

/** Whether Undo is offered: `can` while the thing is as the change left it, `done` once undone, `changed` when it changed again since. */
export function receiptState(house: House, r: Receipt): ReceiptState {
	if (r.undo?.done) return "done";
	const now = current(house, r);
	if (now === r.after) return "can";
	// Pressed, put back, and the crash came before `done` was written: the next press finishes it.
	if (r.undo && now === r.before) return "can";
	return "changed";
}

/** Each receipt's state by id, for the receipts named. A missing or swept receipt is left out (no Undo). */
export function receiptStates(house: House, ids: Iterable<string>): Map<string, ReceiptState> {
	const out = new Map<string, ReceiptState>();
	for (const id of ids) {
		const r = readReceipt(house, id);
		if (r) out.set(id, receiptState(house, r));
	}
	return out;
}

export type UndoResult = { status: number; body: Record<string, unknown>; receipt?: Receipt; skill?: SkillChange };

/**
 * The owner's Undo on a receipt. Synchronous from the checks to the last write, so no tool call of the persona runs in between. In order: the
 * decision log's line (nothing is done when it cannot be written), the receipt marked pressed, the skill or entry put back, the skill change
 * logged by the owner, the receipt marked done and the outcome line. A crash anywhere leaves a state the next press finishes, and a press
 * after `done` is refused.
 */
export function undoReceipt(house: House, id: string, now: number, log: (line: string) => void): UndoResult {
	if (!RECEIPT_ID.test(id)) return { status: 400, body: { error: "bad receipt id" } };
	const r = readReceipt(house, id);
	if (!r) return { status: 404, body: { error: `no receipt ${id}; Undo is kept for ${RECEIPT_DAYS} days` } };
	if (r.undo?.done) return { status: 409, body: { error: "this change was undone already" } };
	const what = r.what === "skill" ? `skill ${r.name}` : `schedule ${r.name}`;
	const there = current(house, r);
	if (there === undefined) return { status: 409, body: { error: `${r.persona}'s schedule.json cannot be read; nothing was undone` } };
	const finishing = r.undo !== undefined && there === r.before;
	if (there !== r.after && !finishing) return { status: 409, body: { error: `${r.persona} changed its ${what} again since, so this Undo would undo more than this change; nothing was undone` } };
	// What putting it back needs: room for a skill or an entry that comes back, and a one-time entry still ahead.
	if (!finishing && r.before !== null && r.after === null) {
		if (r.what === "skill" && listSkills(house, r.persona).length >= MAX_SKILLS) return { status: 409, body: { error: `${r.persona} has ${MAX_SKILLS} skills; delete one first` } };
		if (r.what === "schedule") {
			const e = JSON.parse(r.before) as Entry;
			if (e.kind === "once" && Date.parse(e.at) <= now) return { status: 409, body: { error: `the one-time schedule ${r.name} was due at ${e.at}, which has passed; nothing was undone` } };
			const n = readScheduleFile(path.join(house.personaDir(r.persona), "schedule.json")).entries.length;
			if (n >= MAX_ENTRIES) return { status: 409, body: { error: `${r.persona} has ${MAX_ENTRIES} schedules; remove one first` } };
		}
	}
	const line = (outcome: string) => ({ kind: "undo" as const, source: "undo" as const, persona: r.persona, run: r.run ?? "", op: `own ${what}`, reason: `its ${r.action === "deleted" || r.action === "removed" ? "removal" : "change"} of ${r.at}`, outcome, by: house.owner.id, receipt: r.id });
	try {
		writeDecision(house, line("putting it back"), now);
	} catch (err) {
		return { status: 500, body: { error: `nothing was undone: the decision log could not be written (${String((err as Error).message).slice(0, 200)})` } };
	}
	const undo = { at: r.undo?.at ?? localIso(now), change: r.undo?.change ?? `skill_${ulid(now)}` };
	writeAtomic(fileOf(house, r.id), JSON.stringify({ ...r, undo }, null, 2));
	let skill: SkillChange | undefined;
	if (r.what === "skill") {
		if (r.before === null) removeSkill(house, r.persona, r.name);
		else {
			fs.mkdirSync(skillsDir(house, r.persona), { recursive: true });
			writeAtomic(path.join(skillsDir(house, r.persona), `${r.name}.md`), r.before);
			// A review's deletion went to the archive; the skill is live again, so the archived copy goes.
			if (r.archived) removeArchived(house, r.persona, r.name);
		}
		skill = { id: undo.change, at: undo.at, persona: r.persona, name: r.name, action: r.before === null ? "deleted" : "restored", by: house.owner.id, diff: skillDiff(r.after ?? "", r.before ?? "") };
		logChange(house, skill);
	} else {
		const file = path.join(house.personaDir(r.persona), "schedule.json");
		const entries = readScheduleFile(file).entries.filter((e) => e.id !== r.name);
		const back = r.before === null ? undefined : (JSON.parse(r.before) as Entry);
		const was = readScheduleFile(file).entries.findIndex((e) => e.id === r.name);
		if (back) entries.splice(was < 0 ? entries.length : was, 0, back);
		writeScheduleFile(file, entries);
		// The owner put it back himself: no notice that the persona changed its schedule.
		markNoticed(house.runsDir(), r.persona, r.name, back);
	}
	const done: Receipt = { ...r, undo: { ...undo, done: localIso(now) } };
	writeAtomic(fileOf(house, r.id), JSON.stringify(done, null, 2));
	recordDecision(house, line("put back"), now);
	log(`EVENT receipt-undone ${r.id} ${r.persona} ${r.what} ${r.name}`);
	return { status: 200, body: { ok: true }, receipt: done, ...(skill ? { skill } : {}) };
}

/** The start's sweep: receipt files past RECEIPT_DAYS go (their notices stay, without Undo). Returns how many. */
export function sweepReceipts(house: House, now: number): number {
	let names: string[] = [];
	try {
		names = fs.readdirSync(dir(house));
	} catch {
		return 0;
	}
	let n = 0;
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const r = readReceipt(house, name.slice(0, -5));
		const at = r ? Date.parse(r.at) : NaN;
		if (r && Number.isFinite(at) && now - at <= RECEIPT_DAYS * DAY_MS) continue;
		if (!r && !RECEIPT_ID.test(name.slice(0, -5))) continue;
		fs.rmSync(path.join(dir(house), name), { force: true });
		n++;
	}
	return n;
}
