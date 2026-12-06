// recall: BM25 over what a persona may know. Its own memory.md and memory.prev.md, the lines its memory rewrites dropped
// (one doc each, from runs/memory-changes.jsonl: only what changed, not the snapshots, so a stable line is found once), its skills, every message it sent or received,
// the text files in work/ (shared by every persona), and the summaries of its own past runs and compacted sessions. The
// index lives in memory: built on the first search and brought up to date before each one, rereading only files whose
// size or mtime changed and taking only their docs out and back in; done/ and the days of run records are skipped while their mtime holds.
// A hit prints a short id; `open` returns the whole chunk (a message whole, optionally with its thread) under the same visibility rule as search.
// The owner's ~/knowledge embedding index is not used: kb-index indexes a KB workspace's Wiki/ and Outputs/ into one shared
// database, which kb_search also reads, so house files there would show up in the owner's knowledge-base searches.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { House } from "./house.ts";
import { parse, readConfined } from "./house.ts";
import { parseSkill, SKILL_NAME } from "./skills.ts";
import type { RunRecord } from "./records.ts";
import { ledgerTail } from "./memory-log.ts";
import { ARCHIVE_NAME } from "./memory-archive.ts";
import { RECALL_LEDGER_BYTES } from "./thresholds.ts";
import { terms } from "./text.ts";
import { Transcripts } from "./transcripts.ts";

/**
 * A second ranking of recall's documents, by meaning, from a plugin (HouseHooks.recall, docs/plugins.md). The core keeps the documents and who may
 * see each; the ranker sees text only, by key (a hash of the text, so a text in two places is one key). `sync` tells it what came and went since the
 * last call; `search` returns keys, best first, and asks `allow` which keys the asker may see. A ranker that fails or is slow costs only its half:
 * recall answers with the word search alone.
 */
export type Ranker = {
	sync(added: readonly { key: string; text: string }[], removed: readonly string[]): void;
	search(query: string, limit: number, allow: (key: string) => boolean): Promise<readonly { key: string; score: number }[]>;
};
/** How long recall waits for a ranker's answer before it answers with the word search alone. */
export const RANKER_WAIT_MS = 8000;
/** Reciprocal rank fusion's constant: a hit's share of the merged score is 1 / (RRF_K + its rank) in each list it is in. */
const RRF_K = 60;
/** How deep each list is read for the merge. */
const FUSE_DEPTH = 50;

export type Source = "memory" | "message" | "work" | "run" | "skill";
export type Doc = {
	/** The short id a hit is opened by: from the source and the chunk's first line, so it holds across turns, restarts and appends to the chunk. */
	id: string;
	source: Source;
	/** Who may find it: persona ids, or "*" for everyone (work/). The owner finds everything. */
	visible: string[] | "*";
	/** How a hit names where it is from, e.g. `message from chief to ops on 2026-11-07`. */
	label: string;
	text: string;
	/** A message's whole text: chunks cut very long lines. */
	full?: string;
	/** For the web UI: what a hit links to. */
	link: { persona?: string; message?: string; thread?: string; run?: string; date?: string; path?: string; skill?: string };
	/** Sort key for ties: newer first. */
	at: number;
};
export type Hit = Doc & { score: number; snippet: string };

const TEXT_EXT = new Set([".md", ".txt", ".csv", ".json", ".yaml", ".yml", ".log", ".html", ".xml", ".tsv"]);
const MAX_FILE = 256 * 1024;
const CHUNK = 900;
const OPEN_MAX = 8192;
const K1 = 1.2;
const B = 0.75;

/** Splits text into chunks of about CHUNK characters at blank lines, then at line ends. */
export function chunks(text: string): string[] {
	const out: string[] = [];
	let cur = "";
	const flush = () => {
		if (cur.trim()) out.push(cur.trim());
		cur = "";
	};
	for (const para of text.split(/\n\s*\n/)) {
		for (const line of para.split("\n")) {
			if (cur.length + line.length + 1 > CHUNK) flush();
			cur += (cur ? "\n" : "") + line.slice(0, CHUNK * 2);
		}
		if (cur.length > CHUNK / 2) flush();
		else cur += "\n";
	}
	flush();
	return out;
}

type Entry = { sig: string; indexed: Indexed[] };
type Indexed = { doc: Doc; tf: Map<string, number>; len: number; key: string };
/** What a run record says that recall needs: whose run it is, when, and whether it opened a web page. */
/** A run record as recall last read it, by its file. */
type RunInfo = { who: string; date: string; started: number; browsed: boolean; worker: boolean; status: string; file: string };

const day = (iso: string) => (/^\d{4}-\d{2}-\d{2}/.exec(iso) ?? [""])[0];
/** `nth` tells apart chunks of one source that start alike, as compaction summaries do. */
const hitId = (key: string, firstLine: string, nth: number) => createHash("sha256").update(`${key}\0${firstLine}\0${nth}`).digest("hex").slice(0, 10);
/** Who may find or open a doc: the one rule, for search and for open. */
const sees = (doc: Doc, who: string, ownerId: string) => who === ownerId || doc.visible === "*" || doc.visible.includes(who);
/** A text's key for a ranker: the same text anywhere is one key. */
const textKey = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 24);
const whole = (doc: Doc) => `${doc.label}, thread ${doc.link.thread}\n\n${doc.full ?? doc.text}`;

export class Recall {
	/** Every indexed file (or transcript, by `transcript:<run>`) and its docs, each doc's terms counted once when it came in. */
	private files = new Map<string, Entry>();
	/** How many docs hold each term, the docs and their terms in all: kept as files come and go, never rebuilt whole. */
	private df = new Map<string, number>();
	private count = 0;
	private avg = 1;
	private total = 0;
	/** The folders that only gain files or have files renamed in (done/, a day of run records), by their mtime: unchanged, their files are not looked at. */
	private dirs = new Map<string, { mtime: number; files: string[] }>();
	/** Each ranker key's text and how many docs carry it, and the keys that came or went since the ranker was told. */
	private keys = new Map<string, { text: string; n: number }>();
	private dirty = new Set<string>();
	private refreshedAt = 0;
	private house: House;
	private now: () => number;
	private ledgerBytes: number;
	private runInfo = new Map<string, RunInfo>();
	private transcripts: Transcripts;
	private ranker: Ranker | undefined;
	/** The keys the ranker was last told about. */
	private synced = new Set<string>();
	constructor(house: House, now: () => number = Date.now, ledgerBytes = RECALL_LEDGER_BYTES) {
		this.house = house;
		this.now = now;
		this.ledgerBytes = ledgerBytes;
		this.transcripts = new Transcripts(path.join(house.runsDir(), "pi-bots.sqlite"));
	}

	/** Gives recall a ranker by meaning (a plugin's), or takes it away; the next refresh tells a new one every document. */
	setRanker(r: Ranker | undefined): void {
		this.ranker = r;
		this.synced = new Set();
		this.dirty = new Set(this.keys.keys());
		if (r && this.count) this.syncRanker();
	}

	close(): void {
		this.transcripts.close();
	}

	/** Rereads changed files; at most once a second. */
	refresh(): void {
		if (this.now() - this.refreshedAt < 1000 && this.count) return;
		this.refreshedAt = this.now();
		const seen = new Set<string>();
		/** The files a settled() folder holds, as they are visited. */
		let collect: string[] | undefined;
		let changed = false;
		const visit = (file: string, make: (text: string) => Omit<Doc, "id">[], key = path.relative(this.house.root, file), max = MAX_FILE, read?: () => string) => {
			seen.add(file);
			collect?.push(file);
			// A file that is gone, not a regular file or over the cap is no longer indexed: its old text must not outlive it.
			const drop = () => {
				if (this.drop(file)) changed = true;
			};
			let st: fs.Stats;
			try {
				st = fs.lstatSync(file);
			} catch {
				return drop();
			}
			if (!st.isFile() || (!read && st.size > max)) return drop();
			const sig = `${st.size}:${st.mtimeMs}`;
			if (this.files.get(file)?.sig === sig) return;
			let docs: Doc[] = [];
			try {
				const starts = new Map<string, number>();
				docs = make(read ? read() : fs.readFileSync(file, "utf8")).map((d) => {
					const first = d.text.split("\n", 1)[0];
					const nth = starts.get(first) ?? 0;
					starts.set(first, nth + 1);
					return { ...d, id: hitId(key, first, nth) };
				});
			} catch {}
			this.put(file, sig, docs);
			changed = true;
		};
		// A folder that only gains files (or has one renamed in, as every write here is, src/fsx.ts writeAtomic) and whose mtime has not
		// moved: its files are as they were, and only marked seen. A folder that changed in the last 2 s is read whole, for a clock too coarse to tell.
		const settled = (dir: string, each: () => void) => {
			let mtime: number;
			try {
				mtime = fs.statSync(dir).mtimeMs;
			} catch {
				this.dirs.delete(dir);
				return;
			}
			const was = this.dirs.get(dir);
			if (was && was.mtime === mtime) {
				for (const f of was.files) seen.add(f);
				return;
			}
			const outer = collect;
			const files: string[] = [];
			collect = files;
			try {
				each();
			} finally {
				collect = outer;
			}
			if (Date.now() - mtime > 2000) this.dirs.set(dir, { mtime, files });
			else this.dirs.delete(dir);
		};
		const list = (dir: string) => {
			try {
				return fs.readdirSync(dir).filter((n) => !n.startsWith("."));
			} catch {
				return [];
			}
		};
		const root = this.house.root;
		const people = list(path.join(root, "personas"));
		for (const id of people) {
			for (const name of ["memory.md", "memory.prev.md", ARCHIVE_NAME]) {
				const file = path.join(root, "personas", id, name);
				visit(file, (text) =>
					chunks(text.replace(/^# Memory\s*\n/, "")).map((c) => ({
						source: "memory" as const,
						visible: [id],
						label: name === "memory.md" ? `${id}'s memory` : name === ARCHIVE_NAME ? `${id}'s archived memory (${ARCHIVE_NAME})` : `${id}'s earlier memory (memory.prev.md)`,
						text: c,
						link: { persona: id },
						at: 0,
					})),
				);
			}
		}
		// The ledger of memory rewrites (src/memory-log.ts), which only grows: its last ledgerBytes (16 MB), each change once by id.
		const ledger = path.join(root, "runs", "memory-changes.jsonl");
		visit(
			ledger,
			(text) => {
				const out: Omit<Doc, "id">[] = [];
				const ids = new Set<string>();
				for (const line of text.split("\n")) {
					try {
						const c = JSON.parse(line) as { id?: string; persona?: string; at?: string; dropped?: { text?: string }[] };
						if (typeof c.persona !== "string" || !Array.isArray(c.dropped)) continue;
						if (typeof c.id === "string") {
							if (ids.has(c.id)) continue;
							ids.add(c.id);
						}
						const at = Date.parse(String(c.at)) || 0;
						for (const d of c.dropped)
							if (typeof d?.text === "string" && d.text.trim())
								out.push({ source: "memory", visible: [c.persona], label: `${c.persona}'s memory line dropped on ${day(String(c.at)) || "an unknown day"}`, text: d.text, link: { persona: c.persona }, at });
					} catch {}
				}
				return out;
			},
			undefined,
			undefined,
			() => ledgerTail(ledger, this.ledgerBytes),
		);
		for (const id of people)
			for (const n of list(path.join(root, "personas", id, "skills"))) {
				if (!n.endsWith(".md") || !SKILL_NAME.test(n.slice(0, -3))) continue;
				const name = n.slice(0, -3);
				visit(path.join(root, "personas", id, "skills", n), (text) => {
					const { summary, body } = parseSkill(text);
					return chunks(`${summary}\n\n${body}`).map((c) => ({ source: "skill" as const, visible: [id], label: `${id}'s skill ${name}`, text: c, link: { persona: id, skill: name }, at: 0 }));
				});
			}
		for (const who of [...people, this.house.owner.id]) {
			const inbox = this.house.inbox(who);
			const messages = (dir: string) => {
				for (const n of list(dir)) {
					if (!n.endsWith(".md")) continue;
					visit(path.join(dir, n), (text) => {
						const { meta, body } = parse(text, n.slice(0, -3), who);
						const at = Date.parse(meta.created) || 0;
						const files = meta.attachments?.length ? `\nattachments: ${meta.attachments.join(" ")}` : "";
						return chunks(body + files).map((c) => ({
							source: "message" as const,
							visible: [meta.from, meta.to],
							label: `message from ${meta.from} to ${meta.to}${day(meta.created) ? ` on ${day(meta.created)}` : ""} (id ${meta.id})`,
							text: c,
							full: (body + files).trim(),
							link: { persona: meta.from === this.house.owner.id || meta.from === "bots" || meta.from.startsWith("worker") ? meta.to : meta.from, message: meta.id, thread: meta.thread },
							at,
						}));
					}, `messages/${n}`); // Keyed by the file name alone: the id survives the move to done/ and a reroute.
				}
			};
			messages(inbox);
			const done = path.join(inbox, "done");
			settled(done, () => messages(done));
		}
		const work = path.join(root, "work");
		const walk = (dir: string, depth: number) => {
			if (depth > 8) return;
			for (const n of list(dir)) {
				const p = path.join(dir, n);
				let st: fs.Stats;
				try {
					st = fs.lstatSync(p);
				} catch {
					continue;
				}
				if (st.isDirectory()) walk(p, depth + 1);
				else if (st.isFile() && TEXT_EXT.has(path.extname(n).toLowerCase())) {
					const rel = `work/${path.relative(work, p).split(path.sep).join("/")}`;
					// Read pinned (src/house.ts readConfined): a folder a shell swapped for a symlink after the lstat never brings an outside file into an index every persona sees.
					visit(
						p,
						(text) =>
							text.includes("\0") ? [] : chunks(text).map((c) => ({ source: "work" as const, visible: "*" as const, label: rel, text: c, link: { path: rel }, at: st.mtimeMs })),
						undefined,
						undefined,
						() => readConfined(this.house, rel, MAX_FILE).toString("utf8"),
					);
				}
			}
		};
		walk(work, 0);
		const runs = this.house.runsDir();
		for (const d of list(runs)) {
			if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
			settled(path.join(runs, d), () => {
				for (const n of list(path.join(runs, d))) {
					if (!n.endsWith(".json")) continue;
					const file = path.join(runs, d, n);
					visit(file, (text) => {
						const r = JSON.parse(text) as RunRecord;
						const who = r.worker ? r.worker.parent : r.persona;
						const link = { persona: who, run: r.id, date: d };
						this.runInfo.set(r.id, { who, date: d, started: Date.parse(r.started) || 0, browsed: r.browsed === true, worker: !!r.worker, status: r.status, file });
						// A browsed run's summary and compaction summaries are page-influenced text a later run that can save would read: nothing of it is indexed.
						if (r.browsed) return [];
						const out = [];
						if (r.summary?.trim())
							out.push({
								source: "run" as const,
								visible: [who],
								label: `${r.worker ? `${who}'s worker run` : `${who}'s run`} on ${d} (${r.status})`,
								text: r.summary,
								link,
								at: Date.parse(r.started) || 0,
							});
						// What a compaction kept of the session: the older turns are only here (and in the transcript) now.
						for (const c of r.compactions ?? [])
							if (c.summary?.trim())
								out.push(
									...chunks(c.summary).map((t) => ({ source: "run" as const, visible: [who], label: `${who}'s session summary on ${d}`, text: t, link, at: Date.parse(c.at ?? r.started) || 0 })),
								);
						return out;
					});
				}
			});
		}
		// What was said and done in each run (src/transcripts.ts), keyed by run: rebuilt when the run grew or its record changed (a browsed run
		// is dropped whole, as its summary is). A run with no record yet, or still going, waits: a run would otherwise find its own search.
		// A record that is gone takes its run with it, as a fresh index would not know the run either.
		for (const [run, info] of this.runInfo) if (!seen.has(info.file)) this.runInfo.delete(run);
		this.transcripts.refresh();
		for (const run of this.transcripts.runs()) {
			const info = this.runInfo.get(run);
			const key = `transcript:${run}`;
			if (!info || info.status === "running") continue;
			seen.add(key);
			const t = this.transcripts.text(run)!;
			const sig = `${t.version}:${info.browsed ? 1 : 0}`;
			if (this.files.get(key)?.sig === sig) continue;
			// Its text was let go after it was indexed: a record that changed since (browsed now) only drops what is there.
			if (!t.text && this.files.has(key)) {
				if (info.browsed) this.put(key, sig, []), (changed = true);
				continue;
			}
			const starts = new Map<string, number>();
			const docs = info.browsed
				? []
				: chunks(t.text).map((c) => {
						const first = c.split("\n", 1)[0];
						const nth = starts.get(first) ?? 0;
						starts.set(first, nth + 1);
						return {
							id: hitId(key, first, nth),
							source: "run" as const,
							visible: [info.who],
							label: `${info.who}'s ${info.worker ? "worker run" : "run"} on ${info.date}, what was said and done`,
							text: c,
							link: { persona: info.who, run, date: info.date },
							at: info.started,
						};
					});
			this.put(key, sig, docs);
			changed = true;
			// A finished run does not grow: its text is in the docs now.
			this.transcripts.release(run);
		}
		for (const f of [...this.files.keys()]) if (!seen.has(f) && this.drop(f)) changed = true;
		if (changed) {
			this.avg = Math.max(1, this.total / Math.max(1, this.count));
			this.syncRanker();
		}
	}

	/** Every doc indexed, in the order its file came in. */
	private *entries(): Generator<Indexed> {
		for (const e of this.files.values()) yield* e.indexed;
	}

	/** Indexes `docs` as `file`'s, in place of what it had. */
	private put(file: string, sig: string, docs: Doc[]): void {
		this.drop(file);
		const indexed: Indexed[] = [];
		for (const doc of docs) {
			const ts = terms(`${doc.label} ${doc.text}`);
			const tf = new Map<string, number>();
			for (const t of ts) tf.set(t, (tf.get(t) ?? 0) + 1);
			for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
			const key = textKey(doc.text);
			const k = this.keys.get(key);
			if (k) k.n++;
			else this.keys.set(key, { text: doc.text, n: 1 }), this.dirty.add(key);
			indexed.push({ doc, tf, len: ts.length, key });
			this.total += ts.length;
		}
		this.count += indexed.length;
		this.files.set(file, { sig, indexed });
	}

	/** Takes `file`'s docs out of the index; false when it had none there. */
	private drop(file: string): boolean {
		const was = this.files.get(file);
		if (!was) return false;
		this.files.delete(file);
		for (const e of was.indexed) {
			for (const t of e.tf.keys()) {
				const n = (this.df.get(t) ?? 0) - 1;
				if (n > 0) this.df.set(t, n);
				else this.df.delete(t);
			}
			const k = this.keys.get(e.key)!;
			if (--k.n === 0) this.keys.delete(e.key), this.dirty.add(e.key);
			this.total -= e.len;
		}
		this.count -= was.indexed.length;
		return true;
	}

	/** Tells the ranker which texts came and went since it was last told. A ranker that throws is logged by its host and keeps its old view. */
	private syncRanker(): void {
		if (!this.ranker || !this.dirty.size) return;
		const added: { key: string; text: string }[] = [];
		const removed: string[] = [];
		for (const k of this.dirty) {
			const now = this.keys.get(k);
			if (now && !this.synced.has(k)) added.push({ key: k, text: now.text });
			else if (!now && this.synced.has(k)) removed.push(k);
		}
		if (added.length || removed.length)
			try {
				this.ranker.sync(added, removed);
			} catch {
				return;
			}
		for (const a of added) this.synced.add(a.key);
		for (const k of removed) this.synced.delete(k);
		this.dirty.clear();
	}

	/**
	 * Search with the ranker too, when there is one: the word search's hits and the ranker's merged by reciprocal rank fusion, so a hit both find comes
	 * first and a hit only the meaning finds (other words for the same thing) is there too. Visibility is the word search's rule for both lists.
	 * Without a ranker, or when it fails or takes longer than RANKER_WAIT_MS, this is the word search.
	 */
	async find(query: string, who: string, opts: { source?: Source; limit?: number } = {}): Promise<Hit[]> {
		const limit = opts.limit ?? 8;
		const words = this.search(query, who, { ...opts, limit: FUSE_DEPTH });
		if (!this.ranker) return words.slice(0, limit);
		const ownerId = this.house.owner.id;
		const byKey = new Map<string, Doc>();
		for (const e of this.entries()) if (!byKey.has(e.key) && (!opts.source || e.doc.source === opts.source) && sees(e.doc, who, ownerId)) byKey.set(e.key, e.doc);
		let meant: readonly { key: string; score: number }[] = [];
		try {
			let timer: NodeJS.Timeout | undefined;
			meant = await Promise.race([
				this.ranker.search(query, FUSE_DEPTH, (k) => byKey.has(k)),
				new Promise<never>((_, no) => {
					timer = setTimeout(() => no(new Error("slow")), RANKER_WAIT_MS);
					timer.unref();
				}),
			]).finally(() => clearTimeout(timer));
		} catch {
			return words.slice(0, limit);
		}
		const q = [...new Set(terms(query))];
		const fused = new Map<string, Hit>();
		const add = (doc: Doc, rank: number, snip?: string) => {
			const key = doc.id;
			const was = fused.get(key);
			const score = 1 / (RRF_K + rank + 1);
			if (was) was.score += score;
			else fused.set(key, { ...doc, score, snippet: snip ?? snippet(doc.text, q) });
		};
		words.forEach((h, i) => add(h, i, h.snippet));
		meant.forEach((m, i) => {
			const doc = byKey.get(m.key);
			if (doc) add(doc, i);
		});
		return [...fused.values()].sort((a, b) => b.score - a.score || b.at - a.at).slice(0, limit);
	}

	/** The best hits for `query` that `who` may see (the owner sees everything), optionally of one source. */
	search(query: string, who: string, opts: { source?: Source; limit?: number } = {}): Hit[] {
		this.refresh();
		const q = [...new Set(terms(query))];
		if (!q.length) return [];
		const n = this.count;
		const hits: Hit[] = [];
		for (const { doc, tf, len } of this.entries()) {
			if (opts.source && doc.source !== opts.source) continue;
			if (!sees(doc, who, this.house.owner.id)) continue;
			let score = 0;
			for (const t of q) {
				const f = tf.get(t);
				if (!f) continue;
				const df = this.df.get(t) ?? 0;
				const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
				score += (idf * f * (K1 + 1)) / (f + K1 * (1 - B + (B * len) / this.avg));
			}
			if (score > 0) hits.push({ ...doc, score, snippet: snippet(doc.text, q) });
		}
		return hits.sort((a, b) => b.score - a.score || b.at - a.at).slice(0, opts.limit ?? 8);
	}

	/**
	 * The hit `id` if `who` may see it, else undefined: unknown and forbidden are one answer, so ids can't be probed. Copies
	 * of a message share an id, and only one `who` may see counts. A message comes whole; with `thread`, so do the others
	 * of its thread that `who` may see, each checked by itself.
	 */
	open(id: string, who: string, opts: { thread?: boolean } = {}): string | undefined {
		this.refresh();
		let doc: Doc | undefined;
		for (const e of this.entries())
			if (e.doc.id === id && sees(e.doc, who, this.house.owner.id)) {
				doc = e.doc;
				break;
			}
		if (!doc) return undefined;
		if (doc.source !== "message") return `${doc.label}\n\n${doc.text}`;
		if (!opts.thread) return whole(doc);
		const messages = new Map<string, Doc>();
		for (const { doc: d } of this.entries())
			if (d.source === "message" && d.link.thread === doc.link.thread && sees(d, who, this.house.owner.id) && !messages.has(d.link.message!)) messages.set(d.link.message!, d);
		const all = [...messages.values()].sort((a, b) => a.at - b.at || a.link.message!.localeCompare(b.link.message!));
		return `Thread ${doc.link.thread}: ${all.length} message${all.length > 1 ? "s" : ""} you may see, oldest first; you opened ${doc.link.message}.\n\n${all.map(whole).join("\n\n----\n\n")}`;
	}
}

export const OPEN_UNKNOWN = "Nothing to open for that id. It may be out of date; search again with a query.";

/** `text` from byte `from`, at most `max` bytes, cut on a character boundary, with a marked cut that says how to read on. */
export function pageOpen(text: string, from = 0, max = OPEN_MAX): string {
	const buf = Buffer.from(text);
	const continues = (i: number) => (buf[i] & 0xc0) === 0x80;
	let start = Number.isFinite(from) ? Math.max(0, Math.floor(from)) : 0;
	while (start < buf.length && continues(start)) start++;
	if (start >= buf.length) return `[nothing past byte ${buf.length}; that is the end]`;
	let end = Math.min(buf.length, start + max);
	if (end < buf.length) while (end > start && continues(end)) end--;
	const head = start > 0 ? `[from byte ${start} of ${buf.length}]\n\n` : "";
	const tail = end < buf.length ? `\n\n[cut at byte ${end} of ${buf.length}; to read on, call recall with the same open and thread and from: ${end}]` : "";
	return head + buf.subarray(start, end).toString("utf8") + tail;
}

/** About 240 characters around the first query term, on one line. */
export function snippet(text: string, q: string[]): string {
	const flat = text.replace(/\s+/g, " ").trim();
	const lower = flat.toLowerCase();
	let at = -1;
	for (const t of q) {
		const i = lower.indexOf(t);
		if (i >= 0 && (at < 0 || i < at)) at = i;
	}
	const start = Math.max(0, at - 80);
	const cut = flat.slice(start, start + 240);
	return `${start > 0 ? "…" : ""}${cut}${start + 240 < flat.length ? "…" : ""}`;
}

/** Hits as the recall tool returns them, at most `max` bytes. */
export function formatHits(query: string, hits: Hit[], max = 4096): string {
	if (!hits.length) return `Nothing found for: ${query}. Try other words.`;
	let out = `${hits.length} hits for: ${query}`;
	for (const [i, h] of hits.entries()) {
		const line = `\n\n${i + 1}. ${h.label} [open: ${h.id}]\n   ${h.snippet}`;
		if (Buffer.byteLength(out + line) > max) {
			out += `\n\n(${hits.length - i} more cut; ask a narrower question)`;
			break;
		}
		out += line;
	}
	return out;
}
