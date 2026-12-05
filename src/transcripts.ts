// What was said and done in each run, from Pi Durable's own store (runs/pi-bots.sqlite), for recall: the run's input, the model's answers, its tool
// calls and what they returned, cut short where they are long. The summaries recall already had say what a run concluded; these are the run itself,
// which a summary or a compaction loses. Read only, through a read-only connection of its own, from the last entry read on: the store only grows while bots runs (a prune deletes at the start, and ids are never reused).
// Runs whose sessions were pruned (src/session-prune.ts) come from the text kept for them in runs/transcripts/ instead.
// Thinking is left out (it is the model's, long, and says again what the answer says), and so are recall's own calls and results, which only
// repeat a query and copies of other documents. Which persona a run is and whether it opened a web page
// come from the run records (src/recall.ts decides who may find it); this module only turns entries into text per run.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** The most of a run's input, a tool call's arguments and a tool's result that is kept. */
const INPUT_MAX = 3000;
const ARGS_MAX = 600;
const RESULT_MAX = 1500;
const TEXT_MAX = 4000;
/** Entries read per query, so a first read of a big store is a few bounded steps. */
const PAGE = 2000;

type Part = { type?: string; text?: string; name?: string; arguments?: unknown };
type Model = { role?: string; content?: string | Part[]; toolName?: string; isError?: boolean };
type EntryRecord = { kind?: string; data?: { run?: unknown }; model?: Model[] };

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)} [cut]` : s);
const texts = (c: Model["content"]) => (typeof c === "string" ? [c] : Array.isArray(c) ? c.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text!) : []);

/** One entry as transcript text, or nothing for an entry that says nothing worth finding (system prompt, resets, context edits). */
export function renderEntry(rec: EntryRecord): string {
	const m = rec.model ?? [];
	switch (rec.kind) {
		case "bots.run": {
			// The run's input is the house's frame around messages recall indexes on their own: only what woke it is kept, else its start.
			const input = m.flatMap((x) => texts(x.content)).join("\n");
			const woke = /^You woke for: .*$/m.exec(input)?.[0];
			return woke ? `Run: ${cut(woke, 300)}` : `Input:\n${cut(input, INPUT_MAX)}`;
		}
		case "bots.steer":
			return `Steered: ${cut(m.flatMap((x) => texts(x.content)).join("\n"), INPUT_MAX)}`;
		case "pi.assistant": {
			const out: string[] = [];
			for (const x of m)
				for (const p of Array.isArray(x.content) ? x.content : [])
					if (p?.type === "text" && p.text?.trim()) out.push(cut(p.text.trim(), TEXT_MAX));
					else if (p?.type === "toolCall" && typeof p.name === "string" && p.name !== "recall") out.push(`Called ${p.name} ${cut(JSON.stringify(p.arguments ?? {}), ARGS_MAX)}`);
			return out.join("\n");
		}
		case "pi.tool-result":
			return m
				.filter((x) => x.toolName !== "recall")
				.map((x) => {
					const t = texts(x.content).join("\n").trim();
					return t ? `${x.toolName ?? "a tool"}${x.isError ? " failed" : " returned"}: ${cut(t, RESULT_MAX)}` : "";
				})
				.filter(Boolean)
				.join("\n");
		default:
			return "";
	}
}

/** The runs' transcripts as they grow: entries are read once, in id order, each added to the run its conversation is on. */
export class Transcripts {
	private readonly file: string;
	private db: DatabaseSync | undefined;
	private last = 0;
	/** The run each conversation is on: the latest `bots.run` entry seen in it. */
	private readonly convRun = new Map<number, string>();
	private readonly parts = new Map<string, string[]>();
	/** Bumped per run on each entry, so a caller can tell which runs changed. */
	private readonly version = new Map<string, number>();
	/** The runs whose transcript was kept when their session was pruned, read once: entries of theirs still in the store add nothing. */
	private kept: Set<string> | undefined;

	constructor(file: string) {
		this.file = file;
	}

	/** Reads the entries written since the last call. Returns the runs whose text grew. A store that is not there (yet) or cannot be read is no change. */
	refresh(): Set<string> {
		const touched = new Set<string>();
		if (!this.kept) {
			this.kept = new Set();
			for (const [run, text] of readKept(path.dirname(this.file))) {
				this.kept.add(run);
				this.parts.set(run, [text]);
				this.version.set(run, 1);
				touched.add(run);
			}
		}
		if (!this.db) {
			if (!fs.existsSync(this.file)) return touched;
			try {
				this.db = new DatabaseSync(this.file, { readOnly: true });
			} catch {
				return touched;
			}
		}
		let rows: { id: number; conversation_id: number; record: string }[];
		try {
			const q = this.db.prepare("SELECT id, conversation_id, record FROM entries WHERE id > ? ORDER BY id LIMIT ?");
			for (;;) {
				rows = q.all(this.last, PAGE) as typeof rows;
				for (const r of rows) {
					this.last = r.id;
					let rec: EntryRecord;
					try {
						rec = JSON.parse(r.record) as EntryRecord;
					} catch {
						continue;
					}
					if (rec.kind === "bots.run" && typeof rec.data?.run === "string") {
						this.convRun.set(r.conversation_id, rec.data.run);
						if (!this.parts.has(rec.data.run)) this.parts.set(rec.data.run, []);
					}
					const run = this.convRun.get(r.conversation_id);
					if (!run || this.kept.has(run)) continue;
					const text = renderEntry(rec);
					if (!text) continue;
					this.parts.get(run)!.push(text);
					this.version.set(run, (this.version.get(run) ?? 0) + 1);
					touched.add(run);
				}
				if (rows.length < PAGE) break;
			}
		} catch {
			// A store mid-migration or locked: try again on the next refresh.
		}
		return touched;
	}

	/** Every run with a transcript. */
	runs(): IterableIterator<string> {
		return this.parts.keys();
	}

	/** Lets go of a finished run's text once it is indexed; its version stays, so an entry that still comes in (a late one) starts it again. */
	release(run: string): void {
		if (this.parts.get(run)?.length) this.parts.set(run, []);
	}

	/** A run's transcript so far, and its version (how many entries it has). */
	text(run: string): { text: string; version: number } | undefined {
		const p = this.parts.get(run);
		return p ? { text: p.join("\n\n"), version: this.version.get(run) ?? 0 } : undefined;
	}

	close(): void {
		try {
			this.db?.close();
		} catch {}
		this.db = undefined;
	}
}

// The transcripts of runs whose sessions were pruned (src/session-prune.ts), kept as the text above before their entries were deleted.

/** Where the transcripts of pruned runs are kept: one file per day a prune ran, a JSON line per run ({run, conv, text}). */
export const transcriptsDir = (runsDir: string) => path.join(runsDir, "transcripts");

/** Every kept transcript, by run: a run written twice (a prune cut off before its delete) is the same text. */
export function readKept(runsDir: string): Map<string, string> {
	const out = new Map<string, string>();
	let names: string[];
	try {
		names = fs.readdirSync(transcriptsDir(runsDir)).filter((n) => n.endsWith(".jsonl")).sort();
	} catch {
		return out;
	}
	for (const n of names) {
		let text: string;
		try {
			text = fs.readFileSync(path.join(transcriptsDir(runsDir), n), "utf8");
		} catch {
			continue;
		}
		for (const line of text.split("\n")) {
			if (!line) continue;
			try {
				const l = JSON.parse(line) as { run?: unknown; text?: unknown };
				if (typeof l.run === "string" && typeof l.text === "string") out.set(l.run, l.text);
			} catch {}
		}
	}
	return out;
}

/** One run's kept transcript, or undefined when it has none: the newest files first, only lines that name it parsed. */
export function keptTranscript(runsDir: string, run: string): string | undefined {
	let names: string[];
	try {
		names = fs.readdirSync(transcriptsDir(runsDir)).filter((n) => n.endsWith(".jsonl")).sort().reverse();
	} catch {
		return undefined;
	}
	const needle = `{"run":${JSON.stringify(run)},`;
	for (const n of names) {
		let text: string;
		try {
			text = fs.readFileSync(path.join(transcriptsDir(runsDir), n), "utf8");
		} catch {
			continue;
		}
		for (const line of text.split("\n"))
			if (line.startsWith(needle))
				try {
					return (JSON.parse(line) as { text: string }).text;
				} catch {}
	}
	return undefined;
}

