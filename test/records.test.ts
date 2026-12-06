import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, EntryId, EntryRecord, SubmissionRecord } from "@earendil-works/pi-durable";
import { clearedIn, failureNotice, interruptOrphans, interruptOrphansOnce, liveRun, ORPHANS_MARKER, localDate, localIso, patchRecord, readAround, readDay, readRecord, recordPath, runEntries, settle, writeRecord, type RunRecord } from "../src/records.ts";

const live = fs.readFileSync(new URL("./fixtures/run_opencode.json", import.meta.url), "utf8");

test("a live opencode-era record reads back with the fields the UI uses", () => {
	const runs = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-rec-"));
	fs.mkdirSync(path.join(runs, "2026-11-07"));
	fs.writeFileSync(path.join(runs, "2026-11-07", "01M6VP3GXDVVKQPDW5H7TGCXYJ.json"), live);
	const [r] = readDay(runs, "2026-11-07");
	const raw = JSON.parse(live);
	for (const k of ["id", "persona", "triggers", "priority", "status", "started", "ended", "duration_ms", "consumed", "summary", "tokens", "error"] as const)
		assert.deepEqual(r[k], raw[k], k);
	assert.equal(interruptOrphans(runs, Date.now()), 0, "a finished record is left alone");
});

test("records an opencode daemon left running end interrupted; pi records are left to recovery", () => {
	const runs = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-rec-"));
	fs.mkdirSync(path.join(runs, "2026-11-06"));
	const old = { ...JSON.parse(live), id: "01OLD", status: "running", ended: null, started: "2026-11-06T10:00:00.000-05:00" };
	const pi = { ...old, id: "01PI", conversation_id: 3 };
	fs.writeFileSync(path.join(runs, "2026-11-06", "01OLD.json"), JSON.stringify(old));
	fs.writeFileSync(path.join(runs, "2026-11-06", "01PI.json"), JSON.stringify(pi));
	assert.equal(interruptOrphans(runs, Date.now()), 1);
	const byId = Object.fromEntries(readDay(runs, "2026-11-06").map((r) => [r.id, r]));
	assert.equal(byId["01OLD"].status, "interrupted");
	assert.ok(byId["01OLD"].ended);
	assert.equal(byId["01PI"].status, "running");
});

test("the opencode-era scan runs once per house: the marker in runs/ skips it at every later start", () => {
	const runs = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-rec-"));
	fs.mkdirSync(path.join(runs, "2026-11-06"));
	const old = { ...JSON.parse(live), id: "01OLD", status: "running", ended: null, started: "2026-11-06T10:00:00.000-05:00" };
	fs.writeFileSync(path.join(runs, "2026-11-06", "01OLD.json"), JSON.stringify(old));
	assert.equal(interruptOrphansOnce(runs, Date.now()), 1);
	assert.equal(JSON.parse(fs.readFileSync(path.join(runs, ORPHANS_MARKER), "utf8")).interrupted, 1);
	// A record no pi run writes (running, no conversation): were it scanned, it would end interrupted.
	fs.writeFileSync(path.join(runs, "2026-11-06", "01LATE.json"), JSON.stringify({ ...old, id: "01LATE" }));
	assert.equal(interruptOrphansOnce(runs, Date.now()), undefined, "skipped: no record is read");
	assert.equal(readDay(runs, "2026-11-06").find((r) => r.id === "01LATE")?.status, "running");
	fs.rmSync(path.join(runs, ORPHANS_MARKER));
	assert.equal(interruptOrphansOnce(runs, Date.now()), 1, "a runs/ without the marker (copied from an older house) is scanned again");
	const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-rec-"));
	assert.equal(interruptOrphansOnce(fresh, Date.now()), 0, "a new house writes the marker too");
	assert.ok(fs.existsSync(path.join(fresh, ORPHANS_MARKER)));
});

test("every way a submission settles maps to a status", () => {
	const u = (reason: string, detail?: string) => ({ status: "unanswered", reason, detail, type: "input" }) as unknown as SubmissionRecord;
	assert.equal(settle({ status: "done", type: "input" } as unknown as SubmissionRecord, false, 1000).status, "succeeded");
	assert.deepEqual(settle(u("aborted"), true, 600_000), { status: "timeout", error: "timed out after 600s; aborted the run", outcome: "aborted" });
	for (const r of ["aborted", "interrupted", "restart_limit", "orphaned", "reset"]) assert.equal(settle(u(r), false, 1).status, "interrupted", r);
	for (const r of ["model_error", "turn_limit", "faulted", "no_model", "nothing_to_answer", "run_failed", "something_new"]) assert.equal(settle(u(r), false, 1).status, "failed", r);
	assert.equal(settle(u("model_error", "502 bad gateway"), false, 1).error, "the run failed: model_error (502 bad gateway)");
});

test("local times carry their offset; the local date names the directory", () => {
	const ms = Date.parse("2026-11-07T19:00:00.045Z");
	const iso = localIso(ms);
	assert.match(iso, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.045[+-]\d{2}:\d{2}$/);
	assert.equal(Date.parse(iso), ms);
	assert.equal(iso.slice(0, 10), localDate(ms));
});

test("failure notices in plain words, one per reason", () => {
	const u = (reason: string, detail?: string) => ({ status: "unanswered", reason, detail, type: "input" }) as unknown as SubmissionRecord;
	const say = (sub: SubmissionRecord, timedOut = false, senders = ["alex", "chief"]) => failureNotice("ops", "01R", settle(sub, timedOut, 600_000), 600_000, senders);
	assert.equal(say(u("aborted"), true), "ops timed out after 10 min. It was handling messages from alex and chief; send again or use Run now if they still need an answer. (run 01R)");
	assert.equal(say(u("turn_limit", "40 turns"), false, []), "ops used all 40 tool rounds and stopped. (run 01R)");
	assert.equal(say(u("model_error", "502 bad gateway"), false, []), "ops's run failed: the model returned an error: 502 bad gateway. (run 01R)");
	for (const r of ["interrupted", "restart_limit", "orphaned", "aborted"]) assert.equal(say(u(r), false, []), "ops's run was interrupted. (run 01R)");
	assert.equal(say(u("faulted", "boom"), false, ["alex"]), "ops's run failed (faulted: boom). It was handling a message from alex; send again or use Run now if it still needs an answer. (run 01R)");
	assert.doesNotMatch(say(u("model_error", "x")), /failed: the run failed/);
});

test("an unanswered run's entries end at the next run's input or a reset", async () => {
	const all = [
		{ id: 1, kind: "bots.run" },
		{ id: 2, kind: "pi.message" },
		{ id: 3, kind: "pi.compaction" },
		{ id: 4, kind: "bots.run" },
		{ id: 5, kind: "pi.message" },
		{ id: 6, kind: "pi.reset" },
		{ id: 7, kind: "bots.run" },
	] as unknown as EntryRecord[];
	const conv = {
		entries: async (q: { minEntryId: number; maxEntryId?: number }) => ({ items: all.filter((e) => e.id >= q.minEntryId && e.id <= (q.maxEntryId ?? Infinity)), next: undefined }),
	} as unknown as Conversation;
	const ids = async (from: number, answer?: number) => (await runEntries(conv, from as EntryId, answer as EntryId | undefined, BACKGROUND_CONTEXT)).map((e) => e.id);
	assert.deepEqual(await ids(1), [1, 2, 3], "a run that never answered stops before the next run's input");
	assert.deepEqual(await ids(4), [4, 5], "and before a reset");
	assert.deepEqual(await ids(1, 2), [1, 2]);
	assert.deepEqual(await ids(7), [7]);
});

test("a context_full failure says what helps and has no send-again tail", () => {
	const end = { status: "failed" as const, error: "e", outcome: "context_full" };
	assert.equal(failureNotice("ops", "01R", end, 1000, ["chief"]), "ops's run filled its context and stopped before it saved or sent anything. Retrying will likely stop the same way. Tell ops in chat to write its findings to a file as it goes, or split the work into smaller scheduled runs. (run 01R)");
});

test("a continuable run's notice says so instead of asking for a resend; a record is patched in place", () => {
	const end = { status: "failed" as const, error: "x", outcome: "turn_limit", detail: "40 turns" };
	assert.equal(failureNotice("ops", "01R", end, 1000, ["chief"], true), "ops used all 40 tool rounds and stopped. Continue or dismiss it on the Approvals page. (run 01R)");
	assert.equal(failureNotice("ops", "01R", end, 1000, ["chief"], true, "For Chief of Staff's message: go"), "ops used all 40 tool rounds and stopped. Continue or dismiss it on the Approvals page. For Chief of Staff's message: go (run 01R)");
	const runs = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-rec-"));
	const rec = { ...JSON.parse(live), id: "01A", started: "2026-11-07T10:00:00.000-05:00" };
	writeRecord(runs, rec);
	patchRecord(runs, "01A", rec.started, { limit: { card: "limit_01A", stopped: "turn_limit", decision: "dismissed" } });
	assert.equal(JSON.parse(fs.readFileSync(recordPath(runs, rec), "utf8")).limit.decision, "dismissed");
	patchRecord(runs, "missing", rec.started, { outcome: "x" });
});

test("liveRun: a stale ended:null failed record is not matched, workers and builds are skipped, the latest start wins", () => {
	const base = { persona: "ops", triggers: [], status: "succeeded", ended: null } as unknown as RunRecord;
	const rec = (o: Partial<RunRecord>): RunRecord => ({ ...base, id: "x", started: "2026-11-02T10:00:00.000Z", ...o }) as RunRecord;
	const at = Date.parse("2026-11-02T10:30:00.000Z");
	const stale = rec({ id: "stale", status: "failed", ended: null });
	assert.equal(liveRun([stale], "ops", at), undefined, "a null end matches only a running record");
	const running = rec({ id: "running", status: "running", ended: null });
	assert.equal(liveRun([running], "ops", at)?.id, "running");
	assert.equal(liveRun([running], "chief", at), undefined, "another persona's run");
	const worker = rec({ id: "worker", status: "running", started: "2026-11-02T10:20:00.000Z", worker: { parent: "ops", parent_run: "p", brief: "b", hop: 1 } });
	const build = rec({ id: "build", status: "running", started: "2026-11-02T10:21:00.000Z", build: { id: "b" } as RunRecord["build"] });
	assert.equal(liveRun([running, worker, build], "ops", at)?.id, "running", "a worker or build record is skipped");
	const ended = rec({ id: "ended", ended: "2026-11-02T10:40:00.000Z", started: "2026-11-02T10:10:00.000Z" });
	assert.equal(liveRun([running, ended], "ops", at)?.id, "ended", "with overlapping runs the latest start wins");
	assert.equal(liveRun([rec({ id: "over", ended: "2026-11-02T10:20:00.000Z" })], "ops", at), undefined, "ended before the reply");
	assert.equal(liveRun([rec({ id: "later", started: "2026-11-02T10:31:00.000Z", status: "running" })], "ops", at), undefined, "started after the reply");
});

test("readAround reads the day before, the day and the day after", () => {
	const runs = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-rec-"));
	const at = Date.parse("2026-11-05T12:00:00");
	for (const [d, id] of [["2026-11-04", "a"], ["2026-11-05", "b"], ["2026-11-06", "c"], ["2026-11-03", "z"]]) {
		fs.mkdirSync(path.join(runs, d), { recursive: true });
		fs.writeFileSync(path.join(runs, d, `${id}.json`), JSON.stringify({ id, persona: "ops", started: `${d}T09:00:00` }));
	}
	assert.deepEqual(readAround(runs, at).map((r) => r.id), ["a", "b", "c"]);
});

test("readRecord reads one record straight from its day, and is undefined for a missing or unsafe id", () => {
	const runs = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-rec-"));
	fs.mkdirSync(path.join(runs, "2026-11-05"), { recursive: true });
	fs.writeFileSync(path.join(runs, "2026-11-05", "a.json"), JSON.stringify({ id: "a", persona: "ops", started: "2026-11-05T09:00:00" }));
	assert.equal(readRecord(runs, "2026-11-05", "a")?.persona, "ops");
	assert.equal(readRecord(runs, "2026-11-04", "a"), undefined, "the wrong day");
	assert.equal(readRecord(runs, "2026-11-05", "../2026-11-05/a"), undefined, "no path in an id");
	assert.equal(readRecord(runs, "../2026-11-05", "a"), undefined, "no path in a date");
	fs.writeFileSync(path.join(runs, "2026-11-05", "b.json"), JSON.stringify({ id: "other", persona: "ops", started: "2026-11-05T09:00:00" }));
	assert.equal(readRecord(runs, "2026-11-05", "b"), undefined, "a file that holds another id is not this record");
});

test("clearedIn counts the stubs of this run's own bots.clear entries that are still out of the model's context", () => {
	const stub = (target: number, bytes: number) => ({ target, action: "replace", messages: [{ role: "toolResult", toolCallId: "c", toolName: "read_file", content: [], details: { bots_elided: { bytes } } }] });
	const note = (target: number) => ({ target, action: "replace", messages: [{ role: "toolResult", toolCallId: "n", toolName: "read_file", content: [] }] });
	const clear = (id: number, edits: object[], run = "r1") => ({ id, kind: "bots.clear", data: { run, results: 99, bytes: 99, targets: [] }, edits }) as unknown as EntryRecord;
	assert.equal(clearedIn([{ id: 1, kind: "pi.tool" } as unknown as EntryRecord], "r1"), undefined);
	// The stubs count by their own bytes, not the entry's totals, and the note on a result is no elided result.
	assert.deepEqual(clearedIn([clear(10, [stub(3, 4000), stub(4, 1000), note(9)]), clear(20, [stub(5, 6000)])], "r1"), { results: 3, bytes: 11_000 });
	assert.equal(clearedIn([clear(10, [stub(3, 4000)], "other")], "r1"), undefined, "another run's clear is not this run's");
	// A compaction that keeps from entry 4 on, placed before or after the clear in the entries, drops the target 3 either way.
	const compaction = { id: 5, kind: "pi.compaction", head: 4 } as unknown as EntryRecord;
	for (const entries of [[clear(10, [stub(3, 4000), stub(4, 1000)]), compaction], [compaction, clear(10, [stub(3, 4000), stub(4, 1000)])]]) assert.deepEqual(clearedIn(entries, "r1"), { results: 1, bytes: 1000 });
});

test("a record's folder is the date `started` was written with, whatever this computer's zone is now; patchRecord says when it misses", () => {
	const runs = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-recpath-"));
	const rec = { ...JSON.parse(live), id: "run_zone", persona: "ops", started: "2026-12-05T00:30:00.000+14:00" } as RunRecord;
	assert.equal(recordPath(runs, rec), path.join(runs, "2026-12-05", "run_zone.json"), "the written local date, not this zone's (2026-12-04 here)");
	writeRecord(runs, rec);
	assert.equal(patchRecord(runs, "run_zone", rec.started, { summary: "patched" }), true);
	assert.equal(readRecord(runs, "2026-12-05", "run_zone")?.summary, "patched");
	assert.deepEqual(fs.readdirSync(runs), ["2026-12-05"], "no copy in another day's folder");
	assert.equal(patchRecord(runs, "run_none", rec.started, { summary: "x" }), false, "a miss is told, and writes nothing");
	assert.deepEqual(fs.readdirSync(path.join(runs, "2026-12-05")), ["run_zone.json"]);
	const utc = "2026-12-05T12:00:00.000Z";
	assert.equal(recordPath(runs, { id: "r", started: utc }), path.join(runs, localDate(Date.parse(utc)), "r.json"), "a UTC time falls back to this zone's date");
});
