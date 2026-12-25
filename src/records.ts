// Run records, runs/YYYY-MM-DD/<run>.json, in the Rust daemon's shape (the retired daemon's runs module) so the web UI and a rollback read
// them, plus `runtime`, `conversation_id` and `submission_id`. A record is a projection of the run's RunDoc, its
// submission and its transcript entries: written at dispatch (running), at the end, and again on recovery.
import fs from "node:fs";
import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation, EntryId, EntryRecord, SubmissionRecord } from "@earendil-works/pi-durable";
import type { RunState } from "./docs.ts";
import type { GoalMark } from "./goals.ts";
import { readJson, readJsonDir, writeAtomic } from "./fsx.ts";
import { READ_ONLY_TOOLS, STOPPED } from "./budget.ts";
import { clip, escapeControls, pad, truncateBytes } from "./text.ts";
import { relayedAs } from "./voice-ask.ts";
import type { PluginRunRecord } from "./plugin-api.ts";

export type Status = "running" | "succeeded" | "failed" | "timeout" | "interrupted" | "stopped";
export type Tokens = { cache: { read: number; write: number }; input: number; output: number; reasoning: number };
export type WorkerInfo = { parent: string; parent_run: string; brief: string; hop: number };
/** A build's run (build.ts): who asked for what, its branch, pull request and checks (null until they ran). */
export type BuildInfo = { id: string; persona: string; title: string; brief: string; branch: string | null; pr: string | null; draft: boolean; checks: boolean | null; phase: string | null };

export type RunRecord = {
	id: string;
	persona: string;
	triggers: string[];
	priority: string;
	session_id: string | null;
	prompt_id: string | null;
	prompt_time: number | null;
	prompt_sent: boolean;
	location: string;
	status: Status;
	started: string;
	deadline: string;
	paused_since: string | null;
	approvals: Record<string, string>;
	ended: string | null;
	duration_ms: number | null;
	consumed: string[];
	outcome: string | null;
	/** Why it did not succeed (src/failure.ts): `infra`, `conversation` or `persona`; absent for a run that did, or that the owner stopped. */
	failure?: "infra" | "conversation" | "persona";
	/** The model's server failed it, nobody waited on it and it had done nothing that stays: its messages went back to the inbox for one more run. */
	retried?: true;
	summary: string | null;
	tokens: Tokens | null;
	error: string | null;
	worker?: WorkerInfo;
	build?: BuildInfo;
	runtime?: "pi";
	conversation_id?: number;
	submission_id?: number;
	/** A persona's context after the run, in tokens: what the session meter shows. */
	context_tokens?: number;
	/** Compactions in the run, and an upkeep's own after it: their summary entries, why, when, and the summaries. */
	compactions?: { entry: number; reason: string; at: string | null; summary: string }[];
	/** A session upkeep run: what it was for, and how many saves its turn made. */
	// why: "alex" is a state token, not the owner id (src/owner.ts).
	upkeep?: { action: "compact" | "new"; why: "threshold" | "alex"; saved: number; error?: string };
	/** bots gave up on the run (giveUp or abandon): the record is final and recovery does not adopt the run. */
	given_up?: true;
	/** The run's tools were stopped because its context was nearly full. */
	context_stopped?: boolean;
	/** Tool results the model saw only part of, and why: the 16 KB cap of an MCP result, or the run's context budget. */
	cut_results?: CutResult[];
	/** Older read results the runtime elided from the model's context to make room (src/clear.ts): how many and their size in bytes. The transcript keeps them. */
	cleared?: { results: number; bytes: number };
	/** A stopped run the owner can continue: its card, why it stopped, and his answer once he gave one. */
	limit?: { card: string; stopped: "timeout" | "turn_limit" | "failed" | "interrupted" | "stopped"; decision?: string };
	/** A continued run: the run it continues. */
	continued_from?: string;
	/** A run a steer extended: the entry its transcript ends at, the last answer, or null when it ended without one. */
	last_answer?: number | null;
	/** Tool calls that finished, on a run offered for continuing: what the card says already ran. */
	tool_calls?: number;
	/** A weekly reflection: what it changed. */
	reflect?: { skills_saved: number; skills_deleted: number; memory_rewritten: boolean; notes: number };
	/** A run of a goal: which goal and round (round of `of`). */
	goal?: GoalMark;
	/** The run opened a web page (RunDoc `browsed`): its summary is page-influenced text, so the weekly review and recall leave it out. */
	browsed?: boolean;
};

export type CutResult = { tool: string; total: number; kept: number; why: string };

export const SUMMARY_BYTES = 2048;

/** Local time with its offset, as chrono writes it: 2026-11-07T14:00:00.045-05:00. */
export function localIso(ms: number): string {
	const d = new Date(ms);
	const off = -d.getTimezoneOffset();
	const sign = off >= 0 ? "+" : "-";
	const a = Math.abs(off);
	return `${localDate(ms)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

/** The local date, YYYY-MM-DD, that names a runs/ directory. */
export function localDate(ms: number): string {
	const d = new Date(ms);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** `ms` moved by `n` local calendar days, keeping the local time of day: a day is 23 or 25 hours long across a clock change, so 24 hours is not a day. */
export function addLocalDays(ms: number, n: number): number {
	const d = new Date(ms);
	d.setDate(d.getDate() + n);
	return d.getTime();
}

/** A local time with its offset, as localIso (and the Rust daemon's chrono) writes `started`: its date is the folder's. */
const LOCAL_ISO = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?[+-]\d{2}:\d{2}$/;

/**
 * runs/<local date of started>/<id>.json: the date as `started` was written, in the time zone the run started in, so a record is
 * found again after the computer's zone changed. A `started` in another form (UTC) falls back to this zone's date of it.
 */
export function recordPath(runsDir: string, rec: Pick<RunRecord, "id" | "started">): string {
	return path.join(runsDir, recordDate(rec.started), `${rec.id}.json`);
}

/** The runs/ folder a record that started at `started` is in (recordPath). */
export const recordDate = (started: string): string => LOCAL_ISO.exec(started)?.[1] ?? localDate(Date.parse(started));

export function writeRecord(runsDir: string, rec: RunRecord): void {
	writeAtomic(recordPath(runsDir, rec), JSON.stringify(rec, null, 2));
}

/** Every record of one local date, oldest first. Unreadable files are skipped. */
/** A record as read: one of another shape is none; an older record's missing `prompt_sent` is true. */
const asRecord = (v: unknown): RunRecord | undefined => {
	const r = v as RunRecord | undefined;
	return typeof r?.id === "string" && typeof r.persona === "string" ? { ...r, prompt_sent: r.prompt_sent ?? true } : undefined;
};

/** Every record of one local date, oldest first. A file of another shape is skipped, one that does not parse moved aside (src/fsx.ts quarantine). */
export function readDay(runsDir: string, date: string): RunRecord[] {
	return readJsonDir(path.join(runsDir, date), asRecord).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** One record by id, read straight from runs/<date>/<id>.json; undefined when the file is missing, unreadable or of another id. */
export function readRecord(runsDir: string, date: string, id: string): RunRecord | undefined {
	if (!/^[\w.-]+$/.test(id) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
	const r = asRecord(readJson(path.join(runsDir, date, `${id}.json`)));
	return r?.id === id ? r : undefined;
}

/** The records of the local dates around `at` (epoch ms): the day before, the day and the day after, which a run spanning midnight needs. */
export function readAround(runsDir: string, at: number, spread = 1): RunRecord[] {
	const dates = new Set<string>();
	for (let i = -spread; i <= spread; i++) dates.add(localDate(addLocalDays(at, i)));
	return [...dates].sort().flatMap((d) => readDay(runsDir, d));
}

/**
 * The run of `persona` that was live at `at` (epoch ms), if any: not a worker's or a build's, started at or before `at`,
 * and still running (a record with no end only counts while its status says so, so a stale one a crash left does not
 * match) or ended at or after it. With overlapping runs the latest start wins.
 */
export function liveRun(runs: RunRecord[], persona: string, at: number): RunRecord | undefined {
	let best: RunRecord | undefined;
	let bestStart = -Infinity;
	for (const r of runs) {
		if (r.persona !== persona || r.worker || r.build) continue;
		const start = Date.parse(r.started);
		if (Number.isNaN(start) || start > at) continue;
		if (r.ended === null ? r.status !== "running" : !(at <= Date.parse(r.ended))) continue;
		if (start > bestStart) {
			best = r;
			bestStart = start;
		}
	}
	return best;
}

/** Day directories under runs/, newest first. */
export function days(runsDir: string): string[] {
	try {
		return fs
			.readdirSync(runsDir)
			.filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n))
			.sort()
			.reverse();
	} catch {
		return [];
	}
}

/** Workers `parent` spawned that ran (or started) on a date: what its daily cap counts. */
export function workersOn(runsDir: string, parent: string, date: string): number {
	return readDay(runsDir, date).filter((r) => r.worker?.parent === parent).length;
}

/**
 * Records an opencode-era daemon left `running` (no conversation id): their session is gone with opencode, so they
 * end `interrupted`. Returns how many were marked.
 */
export function interruptOrphans(runsDir: string, now: number): number {
	let n = 0;
	for (const day of days(runsDir)) {
		for (const r of readDay(runsDir, day)) {
			// A build's record has no conversation; its build file says whether it is still going.
			if (r.status !== "running" || r.conversation_id || r.build) continue;
			r.status = "interrupted";
			r.ended = localIso(now);
			r.duration_ms = now - Date.parse(r.started);
			r.error ??= "the opencode daemon stopped before this run ended; it was not continued";
			writeRecord(runsDir, r);
			n++;
		}
	}
	return n;
}

/** The marker in runs/ that says the opencode-era scan ran: every record since has a conversation id, so it never needs to run again. */
export const ORPHANS_MARKER = "opencode-orphans.done";

/**
 * `interruptOrphans` once per house: the first start runs it and writes the marker, every later start reads the marker and no record.
 * A house whose runs/ was copied from an opencode-era house without the marker is scanned once more. Undefined when the scan was skipped.
 */
export function interruptOrphansOnce(runsDir: string, now: number): number | undefined {
	const marker = path.join(runsDir, ORPHANS_MARKER);
	if (fs.existsSync(marker)) return undefined;
	const n = interruptOrphans(runsDir, now);
	try {
		fs.writeFileSync(marker, JSON.stringify({ at: localIso(now), interrupted: n }) + "\n");
	} catch {}
	return n;
}

/** The record of a run that just started, from its RunDoc. */
export function runningRecord(run: RunState, house: string, convId: number, worker: WorkerInfo | undefined = run.worker): RunRecord {
	return {
		id: run.runId,
		persona: run.key,
		triggers: run.triggers,
		priority: run.priority,
		session_id: null,
		prompt_id: null,
		prompt_time: run.started,
		prompt_sent: true,
		location: house,
		status: "running",
		started: localIso(run.started),
		deadline: localIso(run.deadline),
		paused_since: null,
		approvals: {},
		ended: null,
		duration_ms: null,
		consumed: run.messages,
		outcome: null,
		summary: null,
		tokens: null,
		error: null,
		...(worker ? { worker } : {}),
		// A continue card's id is limit_<the run it continues>.
		...(run.continues?.startsWith("limit_") ? { continued_from: run.continues.replace(/^limit_/, "") } : {}),
		...(run.goal ? { goal: run.goal } : {}),
		...(run.browsed ? { browsed: true } : {}),
		runtime: "pi",
		conversation_id: convId,
		submission_id: run.submissionId,
	};
}

/** How a settled submission ends the record: every RunFailureReason has a status, anything else is a failure. */
export type Settled = { status: Status; error: string | null; outcome: string; detail?: string };

export const STOPPED_BY_ALEX = "stopped by Alex";
/** The outcome of a run whose context filled before it saved or sent anything; and what a run that stopped with something saved leaves for the next one. */
export const CONTEXT_FULL = "context_full";
export const CONTEXT_PARTIAL = "its context filled before it finished";

/**
 * The record at `file` when it is the failed one giveUp or abandon writes (`given_up`), else undefined. A run that ended faulted by
 * itself has the same status and outcome and is finalized as usual; an older release's give-up has no mark, and its error is not
 * settle()'s "the run failed: ...".
 */
export function givenUpRecord(file: string): RunRecord | undefined {
	try {
		const rec = JSON.parse(fs.readFileSync(file, "utf8")) as RunRecord;
		if (rec.status !== "failed" || rec.outcome !== "faulted") return undefined;
		return rec.given_up === true || !rec.error?.startsWith("the run failed:") ? rec : undefined;
	} catch {
		return undefined;
	}
}

/** `scrub` cuts what must not be saved or told from the failure detail (the model's key, which a proxy may echo in an error body). */
export function settle(sub: SubmissionRecord, timedOut: boolean, timeoutMs: number, stopped = false, scrub: (text: string) => string = (t) => t): Settled {
	if (sub.status === "done") return { status: "succeeded", error: null, outcome: "succeeded" };
	const reason = sub.status === "unanswered" ? sub.reason : sub.status;
	const detail = scrub(sub.status === "unanswered" && sub.detail !== undefined ? (typeof sub.detail === "string" ? sub.detail : JSON.stringify(sub.detail)) : "");
	if (reason === "aborted" && stopped) return { status: "stopped", error: STOPPED_BY_ALEX, outcome: reason, ...(detail ? { detail } : {}) };
	if (reason === "aborted" && timedOut) return { status: "timeout", error: `timed out after ${Math.round(timeoutMs / 1000)}s; aborted the run`, outcome: reason, ...(detail ? { detail } : {}) };
	if (["aborted", "interrupted", "restart_limit", "orphaned", "reset"].includes(reason))
		return { status: "interrupted", error: `the run was interrupted: ${reason}${detail ? ` (${detail})` : ""}`, outcome: reason, ...(detail ? { detail } : {}) };
	return { status: "failed", error: `the run failed: ${reason}${detail ? ` (${detail})` : ""}`, outcome: reason, ...(detail ? { detail } : {}) };
}

/** `10 min`, `2 s`. */
const span = (ms: number) => (ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} min` : `${Math.round(ms / 1000)} s`);
export const people = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

/** What alex is told when a run did not succeed, in plain words, naming whose messages it was handling, or that he can continue it and whose run it was. */
export function failureNotice(key: string, runId: string, end: Settled, timeoutMs: number, senders: string[], continuable = false, origin?: string, answered?: string | { spoken: string; agent?: string; channel?: true }): string {
	const d = end.detail ? escapeControls(end.detail) : "";
	let what: string;
	if (end.status === "timeout") what = `${key} timed out after ${span(timeoutMs)}.`;
	else if (end.status === "interrupted") what = `${key}'s run was interrupted.`;
	else if (end.outcome === "turn_limit") what = `${key} used all ${/\d+/.exec(d)?.[0] ?? "its"} tool rounds and stopped.`;
	else if (end.outcome === CONTEXT_FULL) what = `${key}'s run filled its context and stopped before it saved or sent anything. Retrying will likely stop the same way. Tell ${key} in chat to write its findings to a file as it goes, or split the work into smaller scheduled runs.`;
	else if (end.outcome === REPORTED) what = `${key} could not do the work: ${d || "no reason given"}.`;
	else if (end.outcome === "model_error") what = `${key}'s run failed: the model returned an error: ${d || "no detail"}.`;
	else if (end.outcome === "no_model") what = `${key}'s run failed: the model is not available${d ? ` (${d})` : ""}.`;
	else what = `${key}'s run failed (${end.outcome}${d ? `: ${d}` : ""}).`;
	return `${what}${continuable ? ` Continue or dismiss it on the Approvals page.${origin ? ` ${origin}` : ""}` : end.outcome === CONTEXT_FULL ? "" : senderTail(senders, answered)} (run ${runId})`;
}

/** ` It was handling messages from alex and chief; send again or use Run now ...`, or a run woken by his answer on a surface (`answered` is its title), or nothing. */
export function senderTail(senders: string[], answered?: string | { spoken: string; agent?: string; channel?: true }): string {
	const from = senders.filter((s) => s !== "bots");
	// A run woken only by a request he spoke: say what it was, since a transcript of speech is not something he can send again by pressing.
	if (!from.length && typeof answered === "object" && answered.agent) return ` It was handling ${escapeControls(relayedAs(answered))}: ${escapeControls(JSON.stringify(clip(answered.spoken, 120)))}; ${answered.channel ? "ask again there, or write to it in chat" : "the agent can ask again"}.`;
	if (!from.length && typeof answered === "object") return ` It was handling your spoken request ${escapeControls(JSON.stringify(clip(answered.spoken, 120)))}; ask again, or write to it in chat.`;
	// A run woken only by his answer on a surface has no sender but bots: say what it was handling, since he cannot press the same button again.
	if (!from.length && typeof answered === "string") return ` It was handling your answer on ${escapeControls(JSON.stringify(clip(answered, 120)))}; reply in your own words if it still needs one.`;
	return from.length
		? ` It was handling ${from.length === 1 ? "a message" : "messages"} from ${people(from)}; send again or use Run now if ${from.length === 1 ? "it still needs" : "they still need"} an answer.`
		: "";
}

/**
 * The run's entries: from its input entry to its answer; without an answer, to the entry before the next run's input
 * (a bots.run entry) or pi.reset, or the newest when it is still running.
 */
export async function runEntries(conv: Conversation, from: EntryId, answer: EntryId | undefined, context: Context): Promise<EntryRecord[]> {
	const out: EntryRecord[] = [];
	let cursor: Parameters<Conversation["entries"]>[2];
	do {
		const page = await conv.entries({ minEntryId: from, ...(answer ? { maxEntryId: answer } : {}), order: "ascending" }, 200, cursor, context);
		for (const e of page.items) {
			if ((e.kind === "pi.reset" || e.kind === "bots.run") && e.id !== from) return out;
			out.push(e);
		}
		cursor = page.next;
	} while (cursor);
	return out;
}

/** The tool calls of the run that finished. */
export function toolCalls(entries: readonly EntryRecord[]): number {
	return entries.reduce((n, e) => n + (e.model ?? []).filter((m) => m.role === "toolResult").length, 0);
}

/** Changes fields of a record on disk. Returns false when it is not there (or does not parse), for the caller to log: nothing is written then. */
export function patchRecord(runsDir: string, id: string, started: string, patch: Partial<RunRecord>): boolean {
	const rec = asRecord(readJson(recordPath(runsDir, { id, started })));
	if (!rec) return false;
	writeRecord(runsDir, { ...rec, ...patch });
	return true;
}

/** The last assistant text of the run, up to `max` bytes: a worker's report. */
export function lastText(entries: readonly EntryRecord[], max: number): string | undefined {
	let out: string | undefined;
	for (const e of entries)
		for (const m of e.model ?? []) {
			if (m.role !== "assistant") continue;
			const t = m.content
				.filter((c) => c.type === "text")
				.map((c) => (c as { text: string }).text)
				.join("")
				.trim();
			if (t) out = truncateBytes(t, max);
		}
	return out;
}

/** The results a tool cut, from the `bots_cut` it left in the result's details. */
export function cutResults(entries: readonly EntryRecord[]): CutResult[] {
	const out: CutResult[] = [];
	for (const e of entries)
		for (const m of e.model ?? []) {
			if (m.role !== "toolResult") continue;
			const cut = (m.details as { bots_cut?: { total: number; kept: number; why: string } } | undefined)?.bots_cut;
			if (cut) out.push({ tool: m.toolName, total: cut.total, kept: cut.kept, why: cut.why });
		}
	return out;
}

/** Whether a tool was refused because the run's context was full: an error result whose text is the block's own words, in the harness's wrapper (a read that quotes them is none). */
export function contextStopped(entries: readonly EntryRecord[]): boolean {
	return entries.some((e) => (e.model ?? []).some((m) => m.role === "toolResult" && m.isError === true && m.content.some((c) => c.type === "text" && c.text.replace(/^<harness>\n\[error\] Tool call blocked: /, "").startsWith(`Not run: ${STOPPED}`))));
}

/** The reason of the run's last successful bots_report_failure call, or undefined when the persona did not report a failure. */
export function reportedFailure(entries: readonly EntryRecord[]): string | undefined {
	const calls = new Map<string, unknown>();
	for (const e of entries) for (const m of e.model ?? []) if (m.role === "assistant") for (const p of m.content) if (p.type === "toolCall") calls.set(p.id, p.arguments);
	let out: string | undefined;
	for (const e of entries)
		for (const m of e.model ?? []) {
			if (m.role !== "toolResult" || m.toolName !== "bots_report_failure" || m.isError === true) continue;
			if (!m.content.some((c) => c.type === "text" && c.text.startsWith("Recorded."))) continue;
			const reason = (calls.get(m.toolCallId) as { reason?: unknown } | undefined)?.reason;
			if (typeof reason === "string" && reason.trim()) out = reason.replace(/\s+/g, " ").trim().slice(0, 500);
		}
	return out;
}

/** The outcome of a run whose persona reported, with bots_report_failure, that it could not do the work. */
export const REPORTED = "reported";

/**
 * How many calls of the run did something that stays: a result that is no error, no refusal ("Not saved: ...", "Not sent: ...") and no read.
 * What a read is comes from `isRead` (readClass in src/clear.ts, with the gate): MCP and connection reads are reads, and so are the core read tools.
 */
export function keptWork(entries: readonly EntryRecord[], isRead: (tool: string, args: unknown) => boolean): number {
	const calls = new Map<string, unknown>();
	for (const e of entries) for (const m of e.model ?? []) if (m.role === "assistant") for (const p of m.content) if (p.type === "toolCall") calls.set(p.id, p.arguments);
	let n = 0;
	for (const e of entries)
		for (const m of e.model ?? []) {
			if (m.role !== "toolResult" || m.isError === true || isRead(m.toolName, calls.get(m.toolCallId))) continue;
			if (!m.content.some((c) => c.type === "text" && c.text.startsWith("Not "))) n++;
		}
	return n;
}

/**
 * What this run's `bots.clear` entries elided (their stubs, not the note on a result) that is still out of the model's context: a target before
 * the newest compaction's head, wherever in the run that compaction sits, is not counted. Undefined when nothing was.
 */
export function clearedIn(entries: readonly EntryRecord[], run: string): { results: number; bytes: number } | undefined {
	const head = Math.max(0, ...entries.map((e) => (e.head === undefined ? 0 : Number(e.head))));
	let results = 0;
	let bytes = 0;
	for (const e of entries) {
		if (e.kind !== "bots.clear" || (e.data as { run?: string } | undefined)?.run !== run) continue;
		for (const edit of e.edits ?? []) {
			const stub = edit.action === "replace" ? (edit.messages[0]?.role === "toolResult" ? (edit.messages[0].details as { bots_elided?: { bytes: number } } | undefined)?.bots_elided : undefined) : undefined;
			if (!stub || Number(edit.target) < head) continue;
			results++;
			bytes += stub.bytes;
		}
	}
	return results ? { results, bytes } : undefined;
}

/** The last assistant text (at most 2 KB) and the tokens summed over the run's assistant messages. */
export function summarize(entries: readonly EntryRecord[]): { summary: string | null; tokens: Tokens | null } {
	let summary: string | null = null;
	let tokens: Tokens | null = null;
	for (const e of entries) {
		for (const m of e.model ?? []) {
			if (m.role !== "assistant") continue;
			const u = m.usage;
			if (u) {
				tokens ??= { cache: { read: 0, write: 0 }, input: 0, output: 0, reasoning: 0 };
				tokens.input += u.input ?? 0;
				tokens.output += u.output ?? 0;
				tokens.reasoning += u.reasoning ?? 0;
				tokens.cache.read += u.cacheRead ?? 0;
				tokens.cache.write += u.cacheWrite ?? 0;
			}
			const text = m.content
				.filter((c) => c.type === "text")
				.map((c) => (c as { text: string }).text)
				.join("")
				.trim();
			if (text) summary = truncateBytes(text, SUMMARY_BYTES);
		}
	}
	return { summary, tokens };
}

/** The records of runs started at or after `since`, oldest first, read from the date folders that can hold them (at most the last 60 days): HouseEnv.runs. */
export function pluginRuns(runsDir: string, since: number, now: number): PluginRunRecord[] {
	const from = Math.max(since, now - 60 * 86_400_000);
	const first = localDate(from);
	const out: PluginRunRecord[] = [];
	for (const day of days(runsDir).filter((d) => d >= first).sort())
		for (const r of readDay(runsDir, day)) {
			const t = Date.parse(r.started);
			if (!(t >= from)) continue;
			out.push({
				id: r.id,
				persona: r.worker?.parent ?? r.persona,
				worker: r.worker !== undefined,
				triggers: [...r.triggers],
				status: r.status,
				started: r.started,
				outcome: r.outcome,
				compactions: r.compactions?.length ?? 0,
				contextStopped: r.context_stopped === true,
				summary: r.summary,
				browsed: r.browsed === true,
				...(r.build ? { build: { persona: r.build.persona, title: r.build.title, pr: r.build.pr } } : {}),
			});
		}
	return out.sort((a, b) => Date.parse(a.started) - Date.parse(b.started));
}
