// Held notes: a memory note a run may not write itself waits on the Approvals page instead of being refused. A run the owner did not start
// alone, of a persona that holds a tool acting outside the house, or a run that read a web page or outside text, could be steered into
// leaving words that later steer that tool. So the note is held: a card shows the exact line, who asked and what the run had read, and
// only the owner's Keep appends it to memory.md. Nothing of a held note reaches any run's prompt before then. Files are the truth:
// runs/proposals/notes/pending/<id>.json, an answered one in done/.
import fs from "node:fs";
import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { askedLine, isOrigin, isStr, readCardFile } from "./approval.ts";
import type { RunState } from "./docs.ts";
import type { Origin } from "./gate.ts";
import { ulid, type House } from "./house.ts";
import { writeAtomic } from "./fsx.ts";
import { ARCHIVE_NAME } from "./memory-archive.ts";
import { dropAnswered } from "./pending-cards.ts";
import type { CardKind } from "./cards.ts";
import { localIso } from "./records.ts";
import { escapeControls, isObj, sha256 } from "./text.ts";
import { recordDecision } from "./decisions.ts";

/** Why a note was held, as the decision log says it. */
export const heldReason = (why: HeldWhy, owner: string): string => (why === "browsed" ? "the run opened a web page" : why === "tainted" ? "the run read text from outside" : `${owner} did not start the run alone`);
/** One held-note line of the decision log: the note's text is never in it. */
const decideNote = (house: House, c: Pick<NoteCard, "id" | "persona" | "run" | "why">, outcome: string, now: number, by?: string) =>
	recordDecision(house, { kind: "note", source: "held-note", persona: c.persona, run: c.run, op: "memory", outcome, reason: heldReason(c.why, house.owner.name), card: c.id, ...(by ? { by } : {}) }, now);

/** Held notes waiting per persona: past this, a note is not held and the persona is told to wait. */
export const MAX_HELD_NOTES = 20;

/** Why the run could not write the note itself. */
export type HeldWhy = "browsed" | "tainted" | "untrusted";

export type NoteCard = {
	id: string;
	persona: string;
	run: string;
	/** Exactly what Keep appends, after the date stamp memory.md lines carry. */
	line: string;
	why: HeldWhy;
	origin: Origin;
	hash: string;
	asked_at: string;
	/** Keep pressed while the persona ran: the line goes in when its run ends (keepQueued), and the card leaves Approvals now. */
	keep_queued?: { at: string; always: boolean };
	decision?: string;
	decided_at?: string;
};

const dirs = (house: House) => ({ pending: path.join(house.runsDir(), "proposals", "notes", "pending"), done: path.join(house.runsDir(), "proposals", "notes", "done") });
export const noteHash = (c: Pick<NoteCard, "id" | "persona" | "line">) => sha256(JSON.stringify([c.id, c.persona, c.line]));

export function isNoteCard(c: unknown): c is NoteCard {
	return isObj(c) && ["id", "persona", "run", "line", "why", "hash", "asked_at"].every((k) => isStr(c[k])) && ["browsed", "tainted", "untrusted"].includes(c.why as string) && isOrigin(c.origin);
}

function readDir(dir: string): NoteCard[] {
	let names: string[] = [];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	return names
		.sort()
		.filter((n) => !n.startsWith(".") && n.endsWith(".json"))
		.flatMap((n) => readCardFile(path.join(dir, n), n.slice(0, -5), isNoteCard, "a held note") ?? []);
}

export function readPendingNotes(house: House): NoteCard[] {
	const d = dirs(house);
	return dropAnswered(readDir(d.pending), d);
}

export function readNote(house: House, id: string): { card: NoteCard; done: boolean } | undefined {
	for (const [dir, done] of [
		[dirs(house).done, true],
		[dirs(house).pending, false],
	] as const) {
		const card = readCardFile(path.join(dir, `${id}.json`), id, isNoteCard, "a held note");
		if (card) return { card, done };
	}
	return undefined;
}

/** What the persona is told for a held note: that it is not in memory yet, and that it should not save it again. */
const heldText = (owner: string, why: HeldWhy) =>
	`Held for ${owner}: ${why === "browsed" ? "this run opened a web page" : why === "tainted" ? "this run read text from outside" : `${owner} did not start this run alone`}, so the note waits on ${owner}'s Approvals page and is added to your memory only if ${owner} keeps it. Do not save it again, and do not count on it until then.`;

export type HoldEnv = { house: House; now(): number; log(line: string): void; noteAdded?(c: NoteCard): void };

/** Holds a note for the owner, once across a crash (the id is memoized). Returns what the model is told. */
export async function holdNote(env: HoldEnv, api: ToolExecutionApi, context: Context, req: { persona: string; run: RunState | undefined; line: string; why: HeldWhy }): Promise<string> {
	const owner = env.house.owner.name;
	const fixed = await api.memo<{ id: string; asked_at: string }>("held-note", { id: `note_${ulid(env.now())}`, asked_at: localIso(env.now()) }, context);
	if (readNote(env.house, fixed.id)) return heldText(owner, req.why);
	const pending = readPendingNotes(env.house).filter((c) => c.persona === req.persona);
	if (pending.some((c) => c.line === req.line)) return heldText(owner, req.why);
	if (pending.length >= MAX_HELD_NOTES) {
		recordDecision(env.house, { kind: "refused", source: "held-note", persona: req.persona, run: req.run?.runId ?? "", op: "memory", reason: `${MAX_HELD_NOTES} notes already wait` }, env.now());
		return `Not saved: ${MAX_HELD_NOTES} of your notes already wait for ${owner}. Say what is worth keeping in your answer instead.`;
	}
	const card: NoteCard = {
		id: fixed.id,
		persona: req.persona,
		run: req.run?.runId ?? "",
		line: req.line,
		why: req.why,
		origin: req.run?.origin ?? { from: "bots", hop: 0, quote: "(no run on record)" },
		hash: "",
		asked_at: fixed.asked_at,
	};
	card.hash = noteHash(card);
	writeAtomic(path.join(dirs(env.house).pending, `${card.id}.json`), JSON.stringify(card, null, 2));
	decideNote(env.house, card, "held for you", env.now());
	env.log(`EVENT note-held ${card.id} ${req.persona} ${req.why}`);
	env.noteAdded?.(card);
	return heldText(owner, req.why);
}

/** The approvals list entry. */
export const noteJson = (c: NoteCard, name: (id: string) => string, ownerId: string) => ({
	kind: "note",
	id: c.id,
	persona: c.persona,
	run: c.run,
	line: escapeControls(c.line),
	why: c.why,
	asked: askedLine(c.origin, name, ownerId),
	origin: { ...c.origin, quote: escapeControls(c.origin.quote) },
	hash: c.hash,
	asked_at: c.asked_at,
});

type AnswerEnv = { house: House; now(): number; log(line: string): void; changed?(c: NoteCard): void; archive?(persona: string): void; running?(persona: string): boolean; name?(id: string): string };

/**
 * Keep appends the line to memory.md (once: a line already there is not added again); Drop ends the card. Nothing is told to the persona.
 * While the persona runs, Keep is taken and the line waits until the run ends (keepQueued, from the sweep): the run may rewrite memory.md
 * from what it read before (bots_rewrite_memory), which would take a line added now out again while the card says kept.
 */
export function answerNote(env: AnswerEnv, id: string, decision: string, body: Record<string, unknown>): { status: number; body: unknown } {
	const found = readNote(env.house, id);
	if (!found || found.done || found.card.keep_queued) return { status: 404, body: { error: `no pending approval ${id}` } };
	const c = found.card;
	if (decision === "once") {
		if (body.hash !== c.hash) return { status: 409, body: { error: "this is not the note you saw; reload the page and look again" } };
		if (!fs.existsSync(env.house.personaDir(c.persona))) return finish(env, c, "stale", { status: 409, body: { error: `${c.persona} is gone` } });
		const always = body.always === true && KEEPABLE.includes(c.why);
		if (env.running?.(c.persona)) {
			c.keep_queued = { at: localIso(env.now()), always };
			writeAtomic(path.join(dirs(env.house).pending, `${c.id}.json`), JSON.stringify(c, null, 2));
			env.log(`EVENT note-keep-queued ${c.id} ${c.persona}`);
			env.changed?.(c);
			return { status: 200, body: { ok: true, queued: true } };
		}
		return keepNow(env, c, always);
	}
	decideNote(env.house, c, "discarded", env.now(), env.house.owner.id);
	env.log(`EVENT note-dropped ${c.id} ${c.persona}`);
	return finish(env, c, "dropped", { status: 200, body: { ok: true } });
}

function keepNow(env: AnswerEnv, c: NoteCard, always: boolean): { status: number; body: unknown } {
	const file = path.join(env.house.personaDir(c.persona), "memory.md");
	let old = "";
	try {
		old = fs.readFileSync(file, "utf8");
	} catch {}
	const already = old.split("\n").some((l) => isNoteLine(l, c.line));
	decideNote(env.house, c, always ? "kept, and its notes from now on" : "kept", env.now(), env.house.owner.id);
	if (!already) fs.appendFileSync(file, `${old && !old.endsWith("\n") ? "\n" : ""}- ${new Date(env.now()).toISOString()} ${c.line}\n`);
	// Memory over its budget moves its oldest dated notes to the archive; the kept line, now the newest, stays.
	if (!already) env.archive?.(c.persona);
	// "Keep its notes from now on": the standing keep, for the reasons it covers.
	if (always) setKeeps(env.house, c.persona, true, env.now());
	env.log(`EVENT note-kept ${c.id} ${c.persona}${always ? " always" : ""}${c.keep_queued ? " after its run" : ""}`);
	return finish(env, c, "kept", { status: 200, body: { ok: true } });
}

/**
 * The notes kept while their persona ran, put into memory.md once it no longer runs. Called by the sweep, before runs are started; a note
 * that fails is logged and tried again on the next sweep, and never stops the sweep.
 */
export function keepQueued(env: AnswerEnv & { running(persona: string): boolean }): number {
	let kept = 0;
	for (const c of readPendingNotes(env.house)) {
		if (!c.keep_queued || env.running(c.persona)) continue;
		try {
			if (!fs.existsSync(env.house.personaDir(c.persona))) finish(env, c, "stale", { status: 409, body: {} });
			else keepNow(env, c, c.keep_queued.always);
			kept++;
		} catch (err) {
			env.log(`ERROR keeping note ${c.id}: ${(err as Error).message}`);
		}
	}
	return kept;
}

/** The persona was deleted: its held notes end as stale and its standing keep goes, so one made again under its id inherits neither. */
export function forgetNotes(env: { house: House; now(): number; changed?(c: NoteCard): void }, persona: string, why: string): number {
	const mine = readPendingNotes(env.house).filter((c) => c.persona === persona);
	for (const c of mine) {
		recordDecision(env.house, { kind: "note", source: "held-note", persona: c.persona, run: c.run, op: "memory", outcome: "stale", reason: why, card: c.id, by: "bots" }, env.now());
		finish(env, c, "stale", { status: 200, body: {} });
	}
	setKeeps(env.house, persona, false, env.now());
	return mine.length;
}

function finish(env: { house: House; now(): number; changed?(c: NoteCard): void }, c: NoteCard, decision: string, out: { status: number; body: unknown }) {
	c.decision = decision;
	c.decided_at = localIso(env.now());
	const d = dirs(env.house);
	writeAtomic(path.join(d.done, `${c.id}.json`), JSON.stringify(c, null, 2));
	fs.rmSync(path.join(d.pending, `${c.id}.json`), { force: true });
	env.changed?.(c);
	return out;
}

// ---- Keep without asking ----
// The owner's standing answer for one persona: its notes that would be held for a run it did not start alone (`untrusted`) or that read
// outside text (`tainted`) go into memory.md at once. A run that opened a web page is still held. runs/note-keeps.json is written only by
// the owner's routes (the Setup switch, the held note's "from now on" box); a persona's file tools and shell cannot reach runs/. Each note
// kept this way is a card in done/ with decision `auto-kept`, so Activity lists it with Undo, which takes exactly that line out again.

/** The reasons a standing keep covers: a run that opened a web page is always held. */
export const KEEPABLE: readonly HeldWhy[] = ["untrusted", "tainted"];
type Keeps = Record<string, { since: string }>;
const keepsFile = (house: House) => path.join(house.runsDir(), "note-keeps.json");

export function readKeeps(house: House): Keeps {
	try {
		const raw = JSON.parse(fs.readFileSync(keepsFile(house), "utf8")) as { personas?: unknown };
		if (!isObj(raw.personas)) return {};
		return Object.fromEntries(Object.entries(raw.personas).filter(([, v]) => isObj(v) && isStr(v.since))) as Keeps;
	} catch {
		return {};
	}
}

export const keepsNotes = (house: House, persona: string): boolean => Object.hasOwn(readKeeps(house), persona);

/** Turns the standing keep on or off for a persona. */
export function setKeeps(house: House, persona: string, on: boolean, now: number): void {
	const keeps = readKeeps(house);
	if (on === Object.hasOwn(keeps, persona)) return;
	if (on) keeps[persona] = { since: localIso(now) };
	else delete keeps[persona];
	writeAtomic(keepsFile(house), `${JSON.stringify({ personas: keeps }, null, 2)}\n`);
}

/**
 * Records a note a standing keep put into memory.md: a card straight in done/, once across a crash (the id is memoized). The caller has
 * appended the line, with its stamp, already.
 */
export async function recordAutoKept(env: HoldEnv, api: ToolExecutionApi, context: Context, req: { persona: string; run: RunState | undefined; line: string; why: HeldWhy }): Promise<void> {
	const fixed = await api.memo<{ id: string; asked_at: string }>("kept-note", { id: `note_${ulid(env.now())}`, asked_at: localIso(env.now()) }, context);
	if (readNote(env.house, fixed.id)) return;
	const card: NoteCard = {
		id: fixed.id,
		persona: req.persona,
		run: req.run?.runId ?? "",
		line: req.line,
		why: req.why,
		origin: req.run?.origin ?? { from: "bots", hop: 0, quote: "(no run on record)" },
		hash: "",
		asked_at: fixed.asked_at,
		decision: "auto-kept",
		decided_at: fixed.asked_at,
	};
	card.hash = noteHash(card);
	writeAtomic(path.join(dirs(env.house).done, `${card.id}.json`), JSON.stringify(card, null, 2));
	env.log(`EVENT note-auto-kept ${card.id} ${req.persona} ${req.why}`);
}

/** Whether a memory.md line is this note's: the date stamp a saved line carries, then the note itself. */
const isNoteLine = (l: string, line: string) => l.replace(/^- \S+ /, "") === line;

/** The notes a standing keep put into memory, newest first, for Activity: at most 200. */
export function autoKeptNotes(house: House): (NoteCard & { undone_at?: string })[] {
	return (readDir(dirs(house).done) as (NoteCard & { undone_at?: string })[])
		.filter((c) => c.decision === "auto-kept")
		.reverse()
		.slice(0, 200);
}

/** Undo on Activity: takes the note's line out of memory.md (the newest copy) and marks the card. A line no longer there is a 409. */
export function undoNote(env: { house: House; now(): number; log(line: string): void }, id: string): { status: number; body: unknown } {
	const found = readNote(env.house, id);
	const c = found?.card as (NoteCard & { undone_at?: string }) | undefined;
	if (!found?.done || !c || c.decision !== "auto-kept") return { status: 404, body: { error: `no kept note ${id}` } };
	if (c.undone_at) return { status: 409, body: { error: "this note was taken out already" } };
	const file = path.join(env.house.personaDir(c.persona), "memory.md");
	let lines: string[];
	try {
		lines = fs.readFileSync(file, "utf8").split("\n");
	} catch {
		return { status: 409, body: { error: `${c.persona} has no memory any more` } };
	}
	let at = lines.findLastIndex((l) => isNoteLine(l, c.line));
	// A note that memory.archive.md took since (src/memory-archive.ts) is taken out of there, so recall does not find it either.
	if (at < 0) {
		const archive = path.join(env.house.personaDir(c.persona), ARCHIVE_NAME);
		try {
			lines = fs.readFileSync(archive, "utf8").split("\n");
		} catch {
			lines = [];
		}
		at = lines.findLastIndex((l) => isNoteLine(l, c.line));
		if (at < 0) return { status: 409, body: { error: `the line is no longer in ${c.persona}'s memory; it may have been rewritten since` } };
		decideNote(env.house, c, "taken out of memory by Undo", env.now(), env.house.owner.id);
		lines.splice(at, 1);
		writeAtomic(archive, lines.join("\n"));
	} else {
		decideNote(env.house, c, "taken out of memory by Undo", env.now(), env.house.owner.id);
		lines.splice(at, 1);
		writeAtomic(file, lines.join("\n"));
	}
	c.undone_at = localIso(env.now());
	writeAtomic(path.join(dirs(env.house).done, `${c.id}.json`), JSON.stringify(c, null, 2));
	env.log(`EVENT note-undone ${c.id} ${c.persona}`);
	return { status: 200, body: { ok: true } };
}

/** The held note as one kind of card (src/cards.ts). It writes its own decision lines, and adds quietly: the persona's run says it held one. */
export const noteKind = (env: AnswerEnv & { name(id: string): string }): CardKind<NoteCard> => ({
	kind: "note",
	id: /^note_[0-9A-Z]{26}$/,
	logs: "all",
	pending: () => readPendingNotes(env.house).filter((c) => !c.keep_queued),
	json: (c) => noteJson(c, env.name, env.house.owner.id),
	who: (c) => ({ persona: c.persona, run: c.run }),
	answer: (id, decision, body) => answerNote(env, id, decision, body),
});
