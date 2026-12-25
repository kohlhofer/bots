// Retention for Pi Durable's store (runs/pi-bots.sqlite): at each start, before the runtime opens it, the sessions that ended more than
// SESSION_KEEP_DAYS ago are deleted, with everything Pi Durable keeps for them (entries, tasks, submissions, documents and their revisions,
// child conversations), and a compact copy of each run's transcript is kept first in runs/transcripts/, so recall and the run's page still
// have what was said and done. No model call. Pi Durable has no API for this, so it is done with SQL on its tables while no Harness has the
// file open: a Harness caches conversations and documents, and rows deleted under it would leave it holding what is gone.
//
// What is never deleted: a persona's current session, an archived one that ended inside the window, a worker whose run is not reported or
// started inside the window, a conversation a pending card or an open goal names, one with an upkeep still held, and any tree with a task
// that is not terminal or a submission still queued or placed. Each session goes in one transaction, after its transcript is on disk.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createRegistry, Harness, type ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { IndexDoc, RunDoc } from "./docs.ts";
import { isOpen, readGoals } from "./goals.ts";
import type { House } from "./house.ts";
import { readPendingLimits } from "./limits.ts";
import { ulidTime } from "./outcome.ts";
import { localDate } from "./records.ts";
import { renderEntry, transcriptsDir } from "./transcripts.ts";

/** A session that ended (or a worker whose run started) longer ago than this is pruned at the next start; bots.yaml's `session_keep_days` changes it. */
export const SESSION_KEEP_DAYS = 90;
/** A persona with `session: fresh` gets a new conversation once its own is this old (runtime start1): it is never "ended" otherwise, so nothing of it could be pruned. */
export const FRESH_ROTATE_MS = 7 * 86_400_000;
/** What trimStore leaves of a tool result: more than recall reads of one (RESULT_MAX in src/transcripts.ts), so what recall finds stays the same. */
const TRIM_KEEP = 2000;
/** Entries smaller than this are not worth rewriting. */
const TRIM_MIN = 6000;
/** A start spends at most this long deleting; what is left waits for the next start. */
const BUDGET_MS = 10_000;
/** Pages the incremental vacuum frees per step, between which the event loop runs. */
const VACUUM_PAGES = 2048;
/** Entries read per query while the transcripts are copied. */
const PAGE = 2000;

export type PruneTarget = { conv: number; who: string };
export type PruneResult = {
	sessions: number;
	skipped: number;
	conversations: number;
	entries: number;
	tasks: number;
	submissions: number;
	documents: number;
	transcripts: number;
	before: number;
	after: number;
	left: number;
};

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The store's size on disk: the database and its WAL. */
export function storeBytes(file: string): number {
	let n = 0;
	for (const f of [file, `${file}-wal`])
		try {
			n += fs.statSync(f).size;
		} catch {}
	return n;
}

/** The sessions old enough to prune, read through a Harness (read-only is enough): nothing here writes. */
export async function planPrune(harness: Harness, house: House, now: number, keepDays = SESSION_KEEP_DAYS): Promise<PruneTarget[]> {
	const cutoff = now - keepDays * 86_400_000;
	const idx = await harness.snapshot(IndexDoc, context);
	if (!idx) return [];
	// What a card or goal still names: Continue may carry on in that conversation, and its page reads it.
	const named = new Set<number>();
	for (const c of readPendingLimits(house)) if (c.kind === "continue" && typeof c.conversation_id === "number") named.add(c.conversation_id);
	for (const g of readGoals(house)) if (isOpen(g) && typeof g.last_run?.conversation === "number") named.add(g.last_run.conversation);
	const out: PruneTarget[] = [];
	const settled = async (conv: ConversationId) => {
		if (named.has(conv)) return false;
		// An upkeep left on an archived session (one asked for before a start or a restart archived it) never runs: only the
		// current session's is started or recovered, so it does not keep the session.
		const run = (await harness.snapshot(RunDoc, conv, context))?.current;
		return !run || run.reported === true;
	};
	for (const [persona, list] of Object.entries(idx.personas))
		for (const e of list) {
			// Only an archived session, which no run uses again, and only by its end time.
			if (!e.archived || e.ended === undefined || e.ended >= cutoff) continue;
			if (!(await harness.conversation(e.conv, context))) continue;
			if (await settled(e.conv)) out.push({ conv: e.conv, who: persona });
		}
	for (const [worker, conv] of Object.entries(idx.workers)) {
		if (!(await harness.conversation(conv, context))) continue;
		const run = (await harness.snapshot(RunDoc, conv, context))?.current;
		if (!run?.reported || run.started >= cutoff) continue;
		if (await settled(conv)) out.push({ conv, who: `worker:${worker}` });
	}
	return out;
}

/** The ids as a JSON array, for `IN (SELECT value FROM json_each(?))`. */
const arr = (ids: Iterable<number>) => JSON.stringify([...ids]);
const IN = "IN (SELECT value FROM json_each(?))";

/** A conversation and every conversation under it (owned by it or by one of its tasks), with their tasks. */
function tree(db: DatabaseSync, root: number): { convs: Set<number>; tasks: Set<number> } {
	const convs = new Set([root]);
	const tasks = new Set<number>();
	for (;;) {
		for (const r of db.prepare(`SELECT id FROM tasks WHERE conversation_id ${IN}`).all(arr(convs)) as { id: number }[]) tasks.add(r.id);
		const before = convs.size;
		for (const r of db.prepare(`SELECT id FROM conversations WHERE owner_conversation_id ${IN} OR owner_task_id ${IN}`).all(arr(convs), arr(tasks)) as { id: number }[]) convs.add(r.id);
		if (convs.size === before) return { convs, tasks };
	}
}

/** The transcripts of the runs in these conversations, as recall reads them (src/transcripts.ts): one text per run. */
function transcriptsOf(db: DatabaseSync, convs: Set<number>): Map<string, string[]> {
	const out = new Map<string, string[]>();
	const convRun = new Map<number, string>();
	const q = db.prepare(`SELECT id, conversation_id, record FROM entries WHERE conversation_id ${IN} AND id > ? ORDER BY id LIMIT ?`);
	let last = 0;
	for (;;) {
		const rows = q.all(arr(convs), last, PAGE) as { id: number; conversation_id: number; record: string }[];
		for (const r of rows) {
			last = r.id;
			let rec: Parameters<typeof renderEntry>[0];
			try {
				rec = JSON.parse(r.record);
			} catch {
				continue;
			}
			if (rec.kind === "bots.run" && typeof rec.data?.run === "string") {
				convRun.set(r.conversation_id, rec.data.run);
				if (!out.has(rec.data.run)) out.set(rec.data.run, []);
			}
			const run = convRun.get(r.conversation_id);
			const text = run ? renderEntry(rec) : "";
			if (run && text) out.get(run)!.push(text);
		}
		if (rows.length < PAGE) return out;
	}
}

/** Appends the lines and syncs them, so the rows are deleted only once their text is on disk. */
function keep(runsDir: string, now: number, conv: number, texts: Map<string, string[]>): number {
	const lines = [...texts].filter(([, parts]) => parts.length).map(([run, parts]) => JSON.stringify({ run, conv, text: parts.join("\n\n") }));
	if (!lines.length) return 0;
	const dir = transcriptsDir(runsDir);
	fs.mkdirSync(dir, { recursive: true });
	const fd = fs.openSync(path.join(dir, `${localDate(now)}.jsonl`), "a");
	try {
		fs.writeSync(fd, `${lines.join("\n")}\n`);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	return lines.length;
}

/**
 * Deletes the targets' conversations from the store at `file`, which no Harness may have open, each after its transcripts are kept. Stops
 * after BUDGET_MS (what is left waits for the next start), then gives the freed pages back to the file system: in steps when the file's
 * auto_vacuum is incremental, else once by converting it (a VACUUM, only when the disk has room for a second copy).
 */
export async function pruneStore(file: string, runsDir: string, targets: readonly PruneTarget[], now: number, log: (line: string) => void, budgetMs = BUDGET_MS): Promise<PruneResult> {
	const res: PruneResult = { sessions: 0, skipped: 0, conversations: 0, entries: 0, tasks: 0, submissions: 0, documents: 0, transcripts: 0, before: storeBytes(file), after: 0, left: 0 };
	const db = new DatabaseSync(file);
	try {
		db.exec("PRAGMA busy_timeout = 2000");
		const start = Date.now();
		for (const [i, t] of targets.entries()) {
			if (Date.now() - start > budgetMs) {
				res.left = targets.length - i;
				break;
			}
			await tick();
			const { convs, tasks } = tree(db, t.conv);
			const live =
				(db.prepare(`SELECT count(*) n FROM tasks WHERE conversation_id ${IN} AND status != 'terminal'`).get(arr(convs)) as { n: number }).n +
				(db.prepare(`SELECT count(*) n FROM submissions WHERE conversation_id ${IN} AND status IN ('queued', 'placed')`).get(arr(convs)) as { n: number }).n;
			if (live) {
				res.skipped++;
				log(`WARN session ${t.who} conversation ${t.conv} not pruned: it still has work that did not end`);
				continue;
			}
			const kept = keep(runsDir, now, t.conv, transcriptsOf(db, convs));
			const docs = (db.prepare(`SELECT id FROM documents WHERE (scope_kind = 'conversation' AND owner_id ${IN}) OR (scope_kind = 'task' AND owner_id ${IN})`).all(arr(convs), arr(tasks)) as { id: number }[]).map((r) => r.id);
			const ids = (table: string) => (db.prepare(`SELECT id FROM ${table} WHERE conversation_id ${IN}`).all(arr(convs)) as { id: number }[]).map((r) => r.id);
			const entries = ids("entries");
			const subs = ids("submissions");
			db.exec("BEGIN IMMEDIATE");
			try {
				db.prepare(`DELETE FROM document_revisions WHERE document_id ${IN}`).run(arr(docs));
				db.prepare(`DELETE FROM documents WHERE id ${IN}`).run(arr(docs));
				db.prepare(`DELETE FROM entries WHERE conversation_id ${IN}`).run(arr(convs));
				db.prepare(`DELETE FROM submissions WHERE conversation_id ${IN}`).run(arr(convs));
				db.prepare(`DELETE FROM tasks WHERE id ${IN}`).run(arr(tasks));
				db.prepare(`DELETE FROM conversations WHERE id ${IN}`).run(arr(convs));
				db.prepare(`DELETE FROM record_ids WHERE id ${IN}`).run(arr([...convs, ...tasks, ...docs, ...entries, ...subs]));
				db.exec("COMMIT");
			} catch (err) {
				db.exec("ROLLBACK");
				throw err;
			}
			res.sessions++;
			res.conversations += convs.size;
			res.entries += entries.length;
			res.tasks += tasks.size;
			res.submissions += subs.length;
			res.documents += docs.length;
			res.transcripts += kept;
			log(`SWEEP pruned session ${t.who} conversation ${t.conv}: ${entries.length} entries, ${kept} run transcripts kept`);
		}
		if (res.sessions) await vacuum(db, file, log);
	} finally {
		db.close();
	}
	res.after = storeBytes(file);
	return res;
}

type Part = { type?: string; text?: string };
type Rec = { kind?: string; data?: { run?: unknown }; model?: { role?: string; content?: string | Part[] }[] };

/** The entry with its images dropped and, for a tool result, its text cut to TRIM_KEEP characters; undefined when there is nothing to gain. */
function trimmed(raw: string): string | undefined {
	let rec: Rec;
	try {
		rec = JSON.parse(raw) as Rec;
	} catch {
		return undefined;
	}
	if (rec.kind !== "pi.tool-result" && rec.kind !== "bots.run" && rec.kind !== "bots.steer") return undefined;
	let changed = false;
	for (const m of rec.model ?? []) {
		if (!Array.isArray(m.content)) continue;
		let left = TRIM_KEEP;
		m.content = m.content.map((p) => {
			if (p.type === "image") {
				changed = true;
				return { type: "text", text: "[an image, removed because it is old]" };
			}
			if (rec.kind !== "pi.tool-result" || p.type !== "text" || typeof p.text !== "string") return p;
			const keep = Math.max(0, left);
			left -= p.text.length;
			if (p.text.length <= keep) return p;
			changed = true;
			return { ...p, text: `${p.text.slice(0, keep)}\n[the rest was removed because it is old]` };
		});
	}
	return changed ? JSON.stringify(rec) : undefined;
}

/**
 * Cuts the long tool results and drops the images in sessions that go on, in runs older than `keepDays` and behind the newest head marker (a
 * compaction, or a fresh persona's reset): Pi Durable derives a context from the newest marker's head on, and heads only move forward, so no
 * run reads those entries again; only a run's page does, and it says what was removed. The entries, their ids and what the model said stay.
 * A conversation with work that did not end is left alone. Like pruneStore, only while no Harness has the file open.
 */
export async function trimStore(file: string, targets: readonly PruneTarget[], now: number, keepDays: number, log: (line: string) => void, budgetMs = BUDGET_MS): Promise<{ entries: number; bytes: number }> {
	const res = { entries: 0, bytes: 0 };
	if (!targets.length) return res;
	const cutoff = now - keepDays * 86_400_000;
	const db = new DatabaseSync(file);
	try {
		db.exec("PRAGMA busy_timeout = 2000");
		const start = Date.now();
		for (const { conv } of targets) {
			const live = (db.prepare("SELECT (SELECT count(*) FROM tasks WHERE conversation_id = ?1 AND status != 'terminal') + (SELECT count(*) FROM submissions WHERE conversation_id = ?1 AND status IN ('queued', 'placed')) n").get(conv) as { n: number }).n;
			const marker = db.prepare("SELECT head FROM entries WHERE conversation_id = ? AND head IS NOT NULL ORDER BY id DESC LIMIT 1").get(conv) as { head: number } | undefined;
			if (live || !marker) continue;
			// The first run inside the window: everything before its input is older. Without one, the session is quiet and all of it is.
			let below = marker.head;
			for (const r of db.prepare("SELECT id, json_extract(record, '$.data.run') run FROM entries WHERE conversation_id = ? AND id < ? AND json_extract(record, '$.kind') = 'bots.run' ORDER BY id").iterate(conv, marker.head) as Iterable<{ id: number; run: unknown }>) {
				const at = typeof r.run === "string" ? ulidTime(r.run) : NaN;
				if (at >= cutoff || Number.isNaN(at)) {
					below = r.id;
					break;
				}
			}
			const ids = (db.prepare("SELECT id FROM entries WHERE conversation_id = ? AND id < ? AND length(record) > ? ORDER BY id").all(conv, below, TRIM_MIN) as { id: number }[]).map((r) => r.id);
			for (const id of ids) {
				if (Date.now() - start > budgetMs) break;
				const raw = (db.prepare("SELECT record FROM entries WHERE id = ?").get(id) as { record: string }).record;
				const next = trimmed(raw);
				if (next === undefined || next.length >= raw.length) continue;
				db.prepare("UPDATE entries SET record = ? WHERE id = ?").run(next, id);
				res.entries++;
				res.bytes += raw.length - next.length;
				if (res.entries % 50 === 0) await tick();
			}
		}
		if (res.entries) await vacuum(db, file, log);
	} finally {
		db.close();
	}
	return res;
}

/** Gives the free pages back. auto_vacuum 2 (incremental): in steps. 0 (none, Pi Durable's default): converted once with a VACUUM, which blocks for as long as it copies the file. */
async function vacuum(db: DatabaseSync, file: string, log: (line: string) => void): Promise<void> {
	const pragma = (p: string) => Object.values(db.prepare(`PRAGMA ${p}`).get() as Record<string, number>)[0];
	if (pragma("auto_vacuum") !== 2) {
		const size = storeBytes(file);
		let free = Infinity;
		try {
			const s = fs.statfsSync(path.dirname(file));
			free = s.bavail * s.bsize;
		} catch {}
		if (free < 2 * size + 64 * 1024 * 1024) {
			log(`WARN the session store was not compacted: it needs ${Math.round((2 * size) / 1048576)} MB free for a copy; freed pages are reused by new writes`);
			return;
		}
		const t = Date.now();
		db.exec("PRAGMA auto_vacuum = INCREMENTAL");
		db.exec("VACUUM");
		log(`EVENT session store converted to incremental vacuum in ${Date.now() - t} ms`);
	} else
		while (pragma("freelist_count") > 0) {
			db.exec(`PRAGMA incremental_vacuum(${VACUUM_PAGES})`);
			await tick();
		}
	db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
}

/**
 * At a start, before the runtime opens the store: the sessions that ended more than SESSION_KEEP_DAYS ago (bots.yaml `session_keep_days`) are found through a read-only Harness, which
 * is closed again, then deleted with SQL, each after its runs' transcripts are kept in runs/transcripts/; and in the sessions that go on, the
 * long tool results as old as that behind a compaction are cut. Never stops a start.
 */
export async function pruneSessions(file: string, env: { house: House; models: Parameters<typeof Harness.open>[1]["models"]; days: number; now(): number; log(line: string): void }): Promise<void> {
	if (!fs.existsSync(file)) return;
	const { house, days, log } = env;
	try {
		const ro = await Harness.open(await openNodeSqliteStorage(file), { models: env.models, registry: createRegistry(), readOnly: true }, context);
		let targets: PruneTarget[];
		const current: PruneTarget[] = [];
		try {
			targets = await planPrune(ro, house, env.now(), days);
			for (const [who, list] of Object.entries((await ro.snapshot(IndexDoc, context))?.personas ?? {})) for (const e of list) if (!e.archived) current.push({ conv: e.conv, who });
		} finally {
			await ro.close(context);
		}
		const t = await trimStore(file, current, env.now(), days, log);
		if (t.entries) log(`EVENT cut ${t.entries} tool results and images older than ${days} days, behind a compaction: ${(t.bytes / 1048576).toFixed(1)} MB freed in the session store`);
		if (!targets.length) return;
		const r = await pruneStore(file, house.runsDir(), targets, env.now(), log);
		const mb = (n: number) => (n / 1048576).toFixed(1);
		if (r.sessions || r.skipped)
			log(
				`EVENT pruned ${r.sessions} sessions older than ${days} days: ${r.conversations} conversations, ${r.entries} entries, ${r.tasks} tasks, ${r.submissions} submissions, ${r.documents} documents; ${r.transcripts} run transcripts kept; store ${mb(r.before)} MB to ${mb(r.after)} MB${r.skipped ? `; ${r.skipped} skipped` : ""}${r.left ? `; ${r.left} left for the next start` : ""}`,
			);
	} catch (err) {
		log(`WARN sessions not pruned: ${(err as Error).message}`);
	}
}

/** The index entries of pruned sessions (archived ones and workers whose conversation is gone) leave the index: also those of a prune cut off before this commit. */
export async function dropPruned(harness: Harness, log: (line: string) => void): Promise<void> {
	const idx = await harness.snapshot(IndexDoc, context);
	if (!idx) return;
	const gone = new Set<ConversationId>();
	for (const list of Object.values(idx.personas)) for (const e of list) if (e.archived && !(await harness.conversation(e.conv, context))) gone.add(e.conv);
	for (const conv of Object.values(idx.workers)) if (!(await harness.conversation(conv, context))) gone.add(conv);
	if (!gone.size) return;
	await harness.commit(async (tx) => {
		const ix = await tx.doc(IndexDoc);
		for (const [p, list] of Object.entries(ix.personas)) if (list.some((e) => e.archived && gone.has(e.conv))) ix.personas[p] = list.filter((e) => !(e.archived && gone.has(e.conv))).map((e) => ({ ...e }));
		for (const [w, conv] of Object.entries(ix.workers)) if (gone.has(conv)) delete ix.workers[w];
	}, context);
	log(`EVENT dropped ${gone.size} pruned sessions from the index`);
}
