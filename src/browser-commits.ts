// The browser's commit records and decision log (runs/browser/): what a judge let through, whether it went, and every decision.
import fs from "node:fs";
import path from "node:path";
import { recordDecision } from "./decisions.ts";
import { appendLine } from "./fsx.ts";
import type { House } from "./house.ts";
import { localDate } from "./records.ts";
import { siteOf } from "./site.ts";
import { isObj } from "./text.ts";

export const REPEAT_MS = 6 * 24 * 60 * 60_000;


export type Commit = { at: string; persona: string; run: string; host: string; dest: string; basis: "words" | "card"; source: string; /** For a form: the card key (every value), so a card he allowed can tell that the same form went out since. */ key?: string; /** For a form: its `sentKey`, the same under any button label. */ sent?: string; /** Names the record, for the outcome line that may follow it. */ id?: string };
const browserDir = (house: House) => path.join(house.runsDir(), "browser");
const commitsFile = (house: House) => path.join(browserDir(house), "commits.jsonl");

export type CommitRecord = Commit & { ms: number; notSent?: true; neverPressed?: true; /** Every outcome line of it says refused, stale or stopped: the form did not go, and in its own run it may be taken again. */ didNotGo?: true };
/**
 * The commit records, read whole: a missing file is none, any other read error throws, and a line that does not read is skipped.
 * With `keep`, a record line as `appendCommit` writes it whose time is before `keep.since` is not parsed unless it may be of
 * `keep.run`; an outcome line, and any line of another shape, is always parsed.
 */
export function readCommits(house: House, keep?: { since: number; run: string }): CommitRecord[] {
	let text = "";
	try {
		text = fs.readFileSync(commitsFile(house), "utf8");
	} catch (err) {
		// A missing file is none; any other failure throws, and the step is then refused: records that cannot be read cannot be said to be none.
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw err;
	}
	const out: CommitRecord[] = [];
	const unsent = new Set<string>();
	const unpressed = new Set<string>();
	const pressed = new Set<string>();
	/** Records with an outcome line that is not refused, stale or stopped (none, or one it does not know). */
	const unknown = new Set<string>();
	const ofRun = keep ? `"run":${JSON.stringify(keep.run)}` : "";
	for (const line of text.split("\n")) {
		if (keep && line.startsWith('{"at":"')) {
			// The time as `toISOString` writes it, so the text is the value JSON.parse would give.
			const at = line.slice(7, 31);
			const ms = line[31] === '"' && ISO_AT.test(at) ? Date.parse(at) : NaN;
			// Too old for the repeat rule, and not this run's: what it says cannot matter. Anything else is parsed.
			if (ms < keep.since && !line.includes(ofRun)) continue;
		}
		try {
			const c = JSON.parse(line) as Commit;
			if (isObj(c) && typeof c.at === "string" && typeof c.persona === "string" && typeof c.run === "string" && typeof c.host === "string" && typeof c.dest === "string" && typeof c.source === "string") out.push({ ...c, ms: Date.parse(c.at) });
			// An outcome line is not a record: it says that the record with its id was of a form that did not go.
			else if (isObj(c) && (c as { outcome?: unknown }).outcome === "not-sent" && typeof c.id === "string") {
				unsent.add(c.id);
				// Its `end` says whether the step was pressed: refused or stale was not. A line with no `end` (an older one) or another end counts as pressed.
				const end = (c as { end?: unknown }).end;
				(typeof end === "string" && NEVER_PRESSED.includes(end) ? unpressed : pressed).add(c.id);
				if (!(typeof end === "string" && NOT_SENT.includes(end))) unknown.add(c.id);
			}
		} catch {}
	}
	for (const r of out) {
		if (r.id === undefined || !unsent.has(r.id)) continue;
		r.notSent = true;
		// One line that says it may have been pressed outweighs any that say it was not.
		if (unpressed.has(r.id) && !pressed.has(r.id)) r.neverPressed = true;
		// One line that does not say refused, stale or stopped outweighs any that do.
		if (!unknown.has(r.id)) r.didNotGo = true;
	}
	return out;
}
const ISO_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** How far back a judge parses the commit records of other runs: the repeat window and a day more. */
export const COMMITS_KEPT_MS = REPEAT_MS + 24 * 60 * 60_000;
/** The outcomes of a press after which its form is known not to have gone: refused before the press, a page that had changed, a form the browser stopped. */
export const NOT_SENT: readonly string[] = ["refused", "stale", "stopped"];
/** The outcomes of those after which nothing was pressed: a stopped step was pressed, and the page's own scripts may have sent something. */
const NEVER_PRESSED: readonly string[] = ["refused", "stale"];
/** Says in one appended line that the record with this id was of a form that did not go, and, as `end`, the step's outcome. A record with no such line (a crash between the record and the press) counts as a send. */
export function markNotSent(house: House, id: string, outcome?: string): void {
	appendLine(commitsFile(house), JSON.stringify({ outcome: "not-sent", id, ...(outcome !== undefined ? { end: outcome } : {}) }));
}
/** Appends one record; it throws when it cannot, and the step is then refused (fail closed). */
export function appendCommit(house: House, c: Commit): void {
	fs.mkdirSync(browserDir(house), { recursive: true });
	appendLine(commitsFile(house), JSON.stringify(c));
}

/**
 * Whether a words verdict repeats an earlier run's commit within 6 days. persona.md's words are blocked by any earlier record for
 * the same persona and site (so it cannot book on Tuesday what Monday's message booked); a message's by one with the same message
 * too. Records of the same run never block: a booking flow commits several times on one site. A record of a step that was refused
 * or stale before anything was pressed does not block; a stopped one, and one with no outcome line, does.
 */
export function isRepeat(records: (Commit & { ms: number; neverPressed?: true })[], now: number, who: { persona: string; run: string; host: string; source: string }): (Commit & { ms: number }) | undefined {
	return records.find((r) => !r.neverPressed && r.persona === who.persona && siteOf(r.host) === siteOf(who.host) && r.run !== who.run && now - r.ms <= REPEAT_MS && now - r.ms >= -60_000 && (who.source === "standing" || r.source === who.source));
}

/** How a step ended: `stopped` is a checked form whose grant was not used while the browser stopped a form (the one checked, or one the page sent in its place), `redirect` one that went and was sent on to another site. */
export type Outcome = "done" | "moved" | "refused" | "stale" | "redirect" | "failed" | "stopped";
export type Decision = {
	verdict: "read" | "words" | "no" | "unanswered" | "unreadable" | "override" | "memo" | "capped" | "bare" | "none" | "allowance" | "card";
	basis?: "read" | "words" | "card";
	/** The card this decision made or used. */
	card?: string;
	/** For a card a run waited on: how the wait ended. */
	card_end?: string;
	source?: string;
	/** His own words as the runtime verified them: at most 300 characters, on one line. */
	quote?: string;
	/** At most 200 characters, on one line. */
	why?: string;
	commit?: string;
};
export type DecisionLine = Decision & { ms: number; at: string; persona: string; run: string; trusted: boolean; started_by: string; action: string; site: string; page: string; frame?: string; control: { role: string; label: string }; effect: string; /** The hash of what the step read of the page. */ bind: string; form?: { method: string; to: string; into: string; fields: { name: string; hidden: boolean }[] }; model: string; level: string; checks: number; outcome: Outcome; sent?: boolean };

/** Appends one line to runs/browser/<local date>.jsonl; false (and nothing thrown) when it cannot. What the persona typed or chose, the query, the hash of any field's value and what the checker compared (its terms) are not in it: `form.fields` are names, `bind` is one hash of the whole read, and `quote` is his own words as the runtime verified them (at most 300 characters). What can still carry a typed value is the `why` (at most 200 characters, the model's sentence or the runtime's), the control's label and the path of `form.to` (the query is cut off), because the page or the model chose them. */
export function logDecision(house: House, line: DecisionLine): boolean {
	// The house's one decision log gets the verdict too: what the step was and how it ended, not the model's sentence (which can carry a typed value).
	recordDecision(house, { kind: "checked", source: "checker", persona: line.persona, run: line.run, op: `browser ${line.action} on ${line.site}`, outcome: line.verdict, reason: `${line.basis ? `on ${line.basis === "card" ? "a card" : line.basis === "words" ? "your words" : "a read"}, ` : ""}the step ended ${line.outcome}`, ...(line.card ? { card: line.card } : {}) }, Date.parse(line.at) || Date.now());
	try {
		fs.mkdirSync(browserDir(house), { recursive: true });
		appendLine(path.join(browserDir(house), `${localDate(Date.now())}.jsonl`), JSON.stringify(line));
		return true;
	} catch {
		return false;
	}
}
