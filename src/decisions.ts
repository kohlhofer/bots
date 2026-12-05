// The decision log: one line for each time the house decided whether something ran without a card, made one, or how one ended. It answers
// "why did this run (or not run) without asking?" from one place: the gate's allowances of a write (a fresh run the owner alone started, a standing
// grant, his own words), the cards shown and answered, the grants that did not hold, the held notes, the browser checker's verdicts, the words
// check's refusals and Undo. runs/decisions/<YYYY-MM>.jsonl, append-only, one file per local month; only the runtime writes it (no tool reaches
// runs/). A line is written where the decision is made, before the action it allows; a line that cannot be written never stops the action,
// except where the line is the record something else relies on: a grant's use (its hourly cap and Activity's Allowed read it) and an Undo
// (a second press reads it), which write with writeDecision and stop when it throws.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { House } from "./house.ts";
import { localDate, localIso } from "./records.ts";
import { escapeControls } from "./text.ts";

export type DecisionKind =
	/** It ran without a card: `reason` says why (`trusted`, a grant, his words, a shell path). A call that is free only because it reads is not logged. */
	| "allowed"
	/** A card was made, or a call found its card already waiting. */
	| "card"
	/** The owner answered a card (`outcome` approved or rejected), or bots ended it (stale). */
	| "answered"
	/** A standing grant matched the call but did not hold: its hourly cap, a changed workflow or definition, a run that opened a page. */
	| "grant-refused"
	/** The owner made or took back a standing grant. */
	| "grant-added"
	| "grant-revoked"
	/** Refused with no card: a plugin's tool that acts outside the house, the words check's no, too many cards waiting. */
	| "refused"
	/** A memory note: held for the owner, kept, discarded, kept by his standing keep, or undone. */
	| "note"
	/** One of the browser checker's verdicts on a step. */
	| "checked"
	/** The owner's Undo on a call a grant let through, or on a receipt of a persona's change to its own skill or schedule: before, and its outcome after. */
	| "undo";

export type DecisionSource = "gate" | "grant" | "words" | "card" | "held-note" | "checker" | "undo" | "shell";

export type Decision = {
	at: string;
	kind: DecisionKind;
	source: DecisionSource;
	persona: string;
	/** The run it was decided in, or "" (an owner's answer later names the run that asked). */
	run: string;
	/** What it was about: `server/tool`, `connection/operation`, `browser press on example.com`, `memory`, a card's kind. */
	op: string;
	/** A short reason in plain words, never an argument's value. */
	reason: string;
	/** For `answered`, `checked`, `note` and `undo`: how it went (approved, rejected, stale; the checker's verdict; held, kept...). */
	outcome?: string;
	/** Who answered a card: the owner's id, or `bots` for a card that went stale. */
	by?: string;
	card?: string;
	grant?: string;
	/** On an `allowed` line of a grant or the words check: the use's id, which Activity's Allowed and Undo name. */
	use?: string;
	/** On an `undo` line for a persona's own change: the receipt's id (src/receipts.ts). */
	receipt?: string;
	/**
	 * On an `allowed` line of a call that has an Undo (src/undo.ts): the call that takes it back, with its values. The one place the log keeps
	 * values: only for tools in that table (today Gmail message and label ids), and only when it is at most MAX_INVERSE bytes.
	 */
	inverse?: { tool: string; args: Record<string, unknown> };
	/** The call's arguments by name, and one hash of them all: what ran can be matched with a card or a use, and no value is kept. */
	args?: { keys: string[]; sha: string };
};

export type DecisionInput = Omit<Decision, "at" | "reason" | "args"> & { reason?: string; args?: unknown };

const dir = (house: House) => path.join(house.runsDir(), "decisions");
const fileOf = (house: House, ms: number) => path.join(dir(house), `${localDate(ms).slice(0, 7)}.jsonl`);
const short = (s: string, max: number) => escapeControls(s.replace(/\s+/g, " ").trim()).slice(0, max);

/** JSON with object keys sorted (as approval.ts's canonical, which this file does not import: approval.ts writes here). */
function sorted(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(sorted).join(",")}]`;
	if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${sorted((v as Record<string, unknown>)[k])}`).join(",")}}`;
	return JSON.stringify(v) ?? "null";
}

/** The arguments as the log keeps them: their top-level names (at most 20) and a sha256 of the whole, cut to 16 hex digits. */
export function argsSummary(args: unknown): Decision["args"] {
	const keys = args && typeof args === "object" && !Array.isArray(args) ? Object.keys(args).sort().slice(0, 20).map((k) => short(k, 40)) : [];
	return { keys, sha: createHash("sha256").update(sorted(args ?? null)).digest("hex").slice(0, 16) };
}

/** Where a line that could not be written is told: the runtime sets its log (setDecisionLog); until then the console. */
let warn: (line: string) => void = (l) => console.error(l);
/** Told once until a line is written again, so a full disk is one WARN, not one per call. */
let failing = false;

export function setDecisionLog(log: (line: string) => void): void {
	warn = log;
}

/** Appends one line. A file that does not end in a newline (a torn write) gets one first, so the new line is not glued onto the torn one. */
export function appendLine(file: string, line: string): void {
	let lead = "";
	try {
		const fd = fs.openSync(file, "r");
		try {
			const size = fs.fstatSync(fd).size;
			const last = Buffer.alloc(1);
			if (size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10) lead = "\n";
		} finally {
			fs.closeSync(fd);
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	fs.appendFileSync(file, `${lead}${line}\n`);
}

/** The most bytes an `inverse` may take as JSON; a longer one is left out, and that use has no Undo. */
export const MAX_INVERSE = 4096;

/** Writes one decision and returns it; throws when it cannot be written. For a line something relies on: a grant's use, an Undo. */
export function writeDecision(house: House, d: DecisionInput, now: number): Decision {
	const { args, reason, inverse, ...rest } = d;
	const line: Decision = {
		at: localIso(now),
		...rest,
		op: short(d.op, 200),
		reason: short(reason ?? "", 300),
		...(args !== undefined ? { args: argsSummary(args) } : {}),
		...(inverse && JSON.stringify(inverse).length <= MAX_INVERSE ? { inverse } : {}),
	};
	fs.mkdirSync(dir(house), { recursive: true });
	appendLine(fileOf(house, now), JSON.stringify(line));
	failing = false;
	return line;
}

/** Writes one decision. Never throws: a line that cannot be written is one WARN, and the action it was about goes on. */
export function recordDecision(house: House, d: DecisionInput, now: number): void {
	try {
		writeDecision(house, d, now);
	} catch (err) {
		if (failing) return;
		failing = true;
		try {
			warn(`WARN decision log: a line was not written (${d.kind} ${d.source} ${d.persona}): ${String((err as Error)?.message ?? err).slice(0, 200)}; the action went on`);
		} catch {}
	}
}

const isDecision = (v: unknown): v is Decision => {
	const o = v as Record<string, unknown>;
	return !!o && typeof o === "object" && ["at", "kind", "source", "persona", "run", "op", "reason"].every((k) => typeof o[k] === "string");
};

/** The month files a run's decisions can be in: the month it started and the next (a card answered later, a run across midnight on the 1st). */
const monthsFrom = (date: string): string[] => {
	const [y, m] = date.split("-").map(Number);
	const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
	return [date.slice(0, 7), next];
};

/** One run's decisions in the order they were made, at most `cap`; `date` is the local day it started (YYYY-MM-DD). */
export function runDecisions(house: House, run: string, date: string, cap = 500): Decision[] {
	const out: Decision[] = [];
	for (const month of monthsFrom(date)) {
		let text = "";
		try {
			text = fs.readFileSync(path.join(dir(house), `${month}.jsonl`), "utf8");
		} catch {
			continue;
		}
		// A quick test before the parse: most lines are other runs'.
		const needle = `"run":${JSON.stringify(run)}`;
		for (const l of text.split("\n")) {
			if (!l.includes(needle)) continue;
			try {
				const d = JSON.parse(l) as unknown;
				if (isDecision(d) && d.run === run) out.push(d);
			} catch {}
			if (out.length >= cap) return out;
		}
	}
	return out;
}

/** How far before `since` a backward read goes on: lines are appended in time order, but a checked step is stamped with its own time. */
const SLACK_MS = 10 * 60_000;
const CHUNK = 64 * 1024;

/** The lines of one file from the end backwards; `visit` returns false to stop. False when it stopped. */
function backwards(file: string, visit: (line: string) => boolean): boolean {
	let fd: number;
	try {
		fd = fs.openSync(file, "r");
	} catch {
		return true;
	}
	try {
		let pos = fs.fstatSync(fd).size;
		let rest = Buffer.alloc(0);
		while (pos > 0) {
			const n = Math.min(CHUNK, pos);
			pos -= n;
			const buf = Buffer.alloc(n);
			fs.readSync(fd, buf, 0, n, pos);
			const all = Buffer.concat([buf, rest]);
			// Split on newline bytes, which never occur inside a UTF-8 character; the first piece may be cut and waits for the next chunk.
			let end = all.length;
			for (let i = all.length - 1; i >= 0; i--) {
				if (all[i] !== 10) continue;
				const line = all.subarray(i + 1, end).toString("utf8");
				end = i;
				if (line && !visit(line)) return false;
			}
			rest = all.subarray(0, end);
		}
		const first = rest.toString("utf8");
		return first ? visit(first) : true;
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * The decisions from `since` to now, newest first, as `visit` sees them; it returns false to stop. Reads the month files from the end, so
 * the last hour costs the last hour's lines however long the month is.
 */
export function scanBack(house: House, since: number, now: number, visit: (d: Decision) => boolean): void {
	const months: string[] = [];
	for (let m = localDate(now).slice(0, 7); m >= localDate(since - SLACK_MS).slice(0, 7); ) {
		months.push(m);
		const [y, mo] = m.split("-").map(Number);
		m = mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, "0")}`;
	}
	for (const month of months) {
		const go = backwards(path.join(dir(house), `${month}.jsonl`), (l) => {
			let d: unknown;
			try {
				d = JSON.parse(l);
			} catch {
				return true;
			}
			if (!isDecision(d)) return true;
			const at = Date.parse(d.at);
			if (at < since - SLACK_MS) return false;
			return at < since ? true : visit(d);
		});
		if (!go) return;
	}
}

const REASON: Record<string, string> = {
	trusted: "you alone started this fresh run and it had read nothing from outside",
	"shell-path": "the connection opens that path to a shell",
};

/** One decision in plain words, as a run's page lists it. `name` shows a persona or person; the owner (`ownerId`) is "you". */
export function decisionText(d: Decision, name: (id: string) => string, ownerId: string): string {
	const why = REASON[d.reason] ?? d.reason;
	const tail = why ? `: ${why}` : "";
	const by = d.by === ownerId ? "You" : d.by === "bots" || !d.by ? "bots" : name(d.by);
	switch (d.kind) {
		case "allowed":
			if (d.source === "grant") return `${d.op} ran without a card on your standing grant ${d.grant ?? ""}`.trim() + ".";
			if (d.source === "words") return `${d.op} ran without a card: your words in this run asked for it${d.reason ? ` (${d.reason})` : ""}.`;
			return `${d.op} ran without a card${tail}.`;
		case "card":
			return `${d.op} asked on card ${d.card ?? ""}${tail}.`.replace(" .", ".");
		case "answered":
			if (d.outcome === "stale") return `Card ${d.card ?? ""} for ${d.op} went out of date and did not run${tail}.`;
			return `${by} ${d.outcome ?? "answered"} card ${d.card ?? ""} for ${d.op}${tail}.`;
		case "grant-refused":
			return `Your standing grant ${d.grant ?? ""} did not cover ${d.op}${tail}.`;
		case "grant-added":
			return `${by} allowed ${d.op} without asking from now on (grant ${d.grant ?? ""})${tail}.`;
		case "grant-revoked":
			return `${by} took back grant ${d.grant ?? ""}.`;
		case "refused":
			if (d.source === "words") return `The words check did not let ${d.op} run without a card${tail}.`;
			return `${d.op} was refused${tail}.`;
		case "note":
			return `A memory note was ${d.outcome ?? "held"}${tail}.`;
		case "checked":
			return `The browser checker said ${d.outcome ?? "?"} to ${d.op}${tail}.`;
		case "undo":
			return `${by} pressed Undo on ${d.use ?? d.receipt ?? "a use"} (${d.op})${d.outcome ? `: ${d.outcome}` : ""}.`;
	}
	return `${d.kind} ${d.op}${tail}.`;
}
