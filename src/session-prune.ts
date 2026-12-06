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
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { IndexDoc, RunDoc } from "./docs.ts";
import { isOpen, readGoals } from "./goals.ts";
import type { House } from "./house.ts";
import { readPendingLimits } from "./limits.ts";
import { localDate } from "./records.ts";
import { renderEntry, transcriptsDir } from "./transcripts.ts";

/** A session that ended (or a worker whose run started) longer ago than this is pruned at the next start. */
export const SESSION_KEEP_DAYS = 90;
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
