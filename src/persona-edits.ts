// Which persona.md files changed outside bots: by hand, by another program, or while bots was stopped. Every write bots makes
// itself (an approved proposal, the Setup page, the Apps page, a script card's job, an archive) marks the content it wrote; a
// change to content nobody marked is told to Admin once it has held for SETTLE_MS, so an editor that saves three times makes
// one notice. What was last seen is kept in runs/persona-seen.json, so an edit made while bots was stopped is told at the next start.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PERSONA, writeAtomic } from "./house.ts";

/** How long a new content must hold before it is told. */
export const SETTLE_MS = 60_000;
const FILE = "persona-seen.json";
/** Marks kept per persona: the newest few writes bots made. */
const MARKS = 8;

export type EditKind = "changed" | "new" | "removed";
type State = { seen: Record<string, string>; pending: Record<string, { sha: string | null; since: number }> };

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const marks = new Map<string, string[]>();
const key = (root: string, id: string) => `${path.resolve(root)}\0${id}`;

/** bots is about to write `text` to personas/<id>/persona.md (null: it removes the persona). Call before the write. */
export function markPersonaWrite(house: { root: string }, id: string, text: string | null): void {
	const k = key(house.root, id);
	const list = (marks.get(k) ?? []).filter((s) => s !== (text === null ? "-" : sha(text)));
	list.push(text === null ? "-" : sha(text));
	marks.set(k, list.slice(-MARKS));
}

/** Only for tests: forget every mark. */
export function resetMarksForTest(): void {
	marks.clear();
}

function current(root: string): Map<string, string> {
	const out = new Map<string, string>();
	let names: string[] = [];
	try {
		names = fs.readdirSync(path.join(root, "personas"));
	} catch {
		return out;
	}
	for (const id of names) {
		if (!PERSONA.test(id)) continue;
		try {
			out.set(id, sha(fs.readFileSync(path.join(root, "personas", id, "persona.md"), "utf8")));
		} catch {}
	}
	return out;
}

function readState(file: string): State | undefined {
	try {
		const s = JSON.parse(fs.readFileSync(file, "utf8"));
		if (s && typeof s.seen === "object" && typeof s.pending === "object") return s as State;
	} catch {}
	return undefined;
}

/**
 * One look at personas/: returns the personas whose persona.md changed outside bots and has held for SETTLE_MS, each once.
 * The first look in a house with no state file records what is there and tells nothing.
 */
export function checkPersonaEdits(root: string, now: number): { id: string; kind: EditKind }[] {
	const file = path.join(root, "runs", FILE);
	const files = current(root);
	const read = readState(file);
	const before = read ? JSON.stringify(read) : undefined;
	const state: State = read ?? { seen: Object.fromEntries(files), pending: {} };
	const told: { id: string; kind: EditKind }[] = [];
	for (const id of new Set([...Object.keys(state.seen), ...files.keys()])) {
		const cur = files.get(id) ?? null;
		const prev = state.seen[id] ?? null;
		if (cur === prev) {
			delete state.pending[id];
			continue;
		}
		if ((marks.get(key(root, id)) ?? []).includes(cur ?? "-")) {
			if (cur === null) delete state.seen[id];
			else state.seen[id] = cur;
			delete state.pending[id];
			continue;
		}
		const p = state.pending[id];
		if (!p || p.sha !== cur) {
			state.pending[id] = { sha: cur, since: now };
			continue;
		}
		if (now - p.since < SETTLE_MS) continue;
		told.push({ id, kind: prev === null ? "new" : cur === null ? "removed" : "changed" });
		if (cur === null) delete state.seen[id];
		else state.seen[id] = cur;
		delete state.pending[id];
	}
	for (const id of Object.keys(state.pending)) if (!files.has(id) && !(id in state.seen)) delete state.pending[id];
	const text = JSON.stringify(state);
	if (before !== text) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		writeAtomic(file, text);
	}
	return told;
}

/** What Admin is told. */
export function editNotice(id: string, kind: EditKind): string {
	if (kind === "removed") return `personas/${id}/ was removed outside a proposal (by hand or by another program). Nothing to do unless it matters to your picture of the cast.`;
	if (kind === "new") return `personas/${id}/persona.md appeared outside a proposal (by hand or by another program). Read it with bots_persona_read before you propose anything about ${id}.`;
	return `personas/${id}/persona.md was changed outside a proposal (by hand or by another program). Read it again with bots_persona_read before you propose a change to ${id}.`;
}
