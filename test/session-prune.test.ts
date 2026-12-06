// Retention for Pi Durable's store (src/session-prune.ts): an archived session past the window is deleted at the next start with all its
// rows, its runs' transcripts kept for recall and the run's page; the live session, a recent archived one and one a card names stay.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, type FauxResponseFactory } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { ConvDoc, IndexDoc } from "../src/docs.ts";
import type { House } from "../src/house.ts";
import { Recall } from "../src/recall.ts";
import { localDate, readDay } from "../src/records.ts";
import { pruneStore, SESSION_KEEP_DAYS } from "../src/session-prune.ts";
import { transcriptsDir } from "../src/transcripts.ts";
import { makeHouse, message, openRuntime, persona, until } from "./helpers.ts";

const DAY = 86_400_000;
const later = (days: number) => () => Date.now() + days * DAY;
const recs = (h: House) => readDay(h.runsDir(), localDate(Date.now()));
const done = (h: House, n: number) => recs(h).filter((r) => r.status !== "running").length >= n;
const answers: FauxResponseFactory[] = Array.from({ length: 40 }, () => async (ctx) => {
	const last = JSON.stringify(ctx.messages.at(-1));
	return fauxAssistantMessage([fauxText(last.includes("walrus") ? "Noted the walrus count: 14." : "ok")]);
});
const db = (h: House) => new DatabaseSync(path.join(h.runsDir(), "pi-bots.sqlite"), { readOnly: true });
const count = (h: House, sql: string, ...args: (number | string)[]) => {
	const d = db(h);
	try {
		return (d.prepare(sql).get(...args) as { n: number }).n;
	} finally {
		d.close();
	}
};

/** A persona with two sessions: the first (a walrus count) archived by New session, the second live. Returns both conversations and runs. */
async function twoSessions(h: House) {
	const { rt } = await openRuntime(h, answers);
	rt.start();
	message(h, "cont", "count the walrus herd");
	await until(() => done(h, 1), 5000, "the first run");
	await rt.requestUpkeep("cont", { action: "new", why: "alex", save: false });
	await until(async () => (await rt.harness.snapshot(IndexDoc, context))!.personas.cont.at(-1)!.archived === true, 5000, "the session archived");
	message(h, "cont", "hello again");
	await until(() => done(h, 2), 5000, "the run in the new session");
	await rt.settled();
	const idx = (await rt.harness.snapshot(IndexDoc, context))!.personas.cont;
	await rt.close();
	const [old, live] = [recs(h).find((r) => r.conversation_id === idx[0].conv)!, recs(h).find((r) => r.conversation_id === idx.at(-1)!.conv)!];
	return { oldConv: idx[0].conv, liveConv: idx.at(-1)!.conv, old, live };
}

test("an archived session past the window goes at the next start with its rows; its transcript is kept; the live session stays and goes on", async () => {
	const h = makeHouse({ cont: persona("Cont.") });
	const { oldConv, liveConv, old, live } = await twoSessions(h);
	assert.ok(old && live && oldConv !== liveConv);
	assert.ok(count(h, "SELECT count(*) n FROM entries WHERE conversation_id = ?", oldConv) > 0);

	// Inside the window nothing goes.
	let { rt, logs } = await openRuntime(h, answers, { now: later(SESSION_KEEP_DAYS - 1) });
	assert.ok(await rt.harness.conversation(oldConv, context), "a session archived 89 days ago stays");
	await rt.close();
	assert.ok(!logs.some((l) => l.includes("pruned")));

	({ rt, logs } = await openRuntime(h, answers, { now: later(SESSION_KEEP_DAYS + 1) }));
	assert.ok(logs.some((l) => /^SWEEP pruned session cont conversation \d+: \d+ entries, 1 run transcripts kept$/.test(l)), logs.join("\n"));
	const event = logs.find((l) => l.startsWith("EVENT pruned 1 sessions older than 90 days"));
	assert.ok(event, logs.join("\n"));
	assert.match(event, /1 conversations, \d+ entries, \d+ tasks, 1 submissions, \d+ documents; 1 run transcripts kept; store [\d.]+ MB to [\d.]+ MB/);
	assert.ok(logs.includes("EVENT dropped 1 pruned sessions from the index"));
	assert.equal(await rt.harness.conversation(oldConv, context), undefined);
	assert.ok(await rt.harness.conversation(liveConv, context), "the live session stays");
	assert.deepEqual((await rt.harness.snapshot(IndexDoc, context))!.personas.cont.map((e) => e.conv), [liveConv], "the pruned session left the index");
	assert.equal((await rt.sessionsOf("cont")).length, 1);

	// The run's page: no transcript from the store, the kept text instead; the live run's transcript is whole.
	assert.equal(await rt.transcript(old), undefined);
	assert.match(rt.prunedTranscript(old)!, /Noted the walrus count: 14\./);
	assert.equal(rt.prunedTranscript(live), undefined);
	assert.match(JSON.stringify(await rt.transcript(live)), /hello again/);
	assert.equal((await rt.retryRun(old.id)).status, 409);

	// The live session goes on: the next run sees the run before it.
	rt.start();
	message(h, "cont", "and once more");
	const then = () => readDay(h.runsDir(), localDate(later(SESSION_KEEP_DAYS + 1)()));
	await until(() => then().some((r) => r.status !== "running"), 5000, "a run after the prune");
	await rt.close();
	const third = then()[0];
	assert.equal(third.status, "succeeded");
	assert.equal(third.conversation_id, liveConv, "in the live session");

	// Nothing of the old session is left in the store, and the file now gives freed pages back as it goes.
	for (const t of ["entries", "submissions", "tasks"]) assert.equal(count(h, `SELECT count(*) n FROM ${t} WHERE conversation_id = ?`, oldConv), 0, t);
	assert.equal(count(h, "SELECT count(*) n FROM documents WHERE scope_kind = 'conversation' AND owner_id = ?", oldConv), 0);
	assert.equal(count(h, "SELECT count(*) n FROM conversations WHERE id = ?", oldConv), 0);
	assert.equal(count(h, "SELECT count(*) n FROM record_ids WHERE id = ?", oldConv), 0);
	assert.equal(count(h, "SELECT count(*) n FROM record_ids WHERE id NOT IN (SELECT id FROM conversations UNION SELECT id FROM entries UNION SELECT id FROM tasks UNION SELECT id FROM submissions UNION SELECT id FROM documents)"), 0, "no stray ids");
	assert.equal(count(h, "SELECT auto_vacuum n FROM pragma_auto_vacuum"), 2);
	const kept = fs.readdirSync(transcriptsDir(h.runsDir()));
	assert.equal(kept.length, 1);

	// Recall still finds what the pruned run said, from the kept text, and finds it once.
	const r = new Recall(h);
	const hits = r.search("walrus count", "cont", { source: "run" }).filter((x) => x.label.includes("what was said and done"));
	assert.equal(hits.length, 1, JSON.stringify(hits.map((x) => x.label)));
	assert.equal(hits[0].link.run, old.id);
	r.close();

	// A later start finds nothing more to prune.
	({ rt, logs } = await openRuntime(h, answers, { now: later(SESSION_KEEP_DAYS + 2) }));
	await rt.close();
	assert.ok(!logs.some((l) => l.includes("pruned")), logs.join("\n"));
});

test("an old archived session a pending continue card names stays; once the card is gone it goes", async () => {
	const h = makeHouse({ cont: persona("Cont.") });
	const { oldConv, old } = await twoSessions(h);
	const pending = path.join(h.runsDir(), "proposals", "limit", "pending");
	fs.mkdirSync(pending, { recursive: true });
	const card = path.join(pending, `limit_${old.id}.json`);
	fs.writeFileSync(card, JSON.stringify({ id: `limit_${old.id}`, kind: "continue", persona: "cont", run: old.id, run_started: old.started, stopped: "timeout", session: "continuous", conversation_id: oldConv, messages: [], senders: [], hop: 0, replyThreads: {}, trusted: false, summary: null, attempt: 1, asked_at: old.started }));
	let { rt, logs } = await openRuntime(h, answers, { now: later(SESSION_KEEP_DAYS + 1) });
	assert.ok(await rt.harness.conversation(oldConv as ConversationId, context), "the card's session stays");
	await rt.close();
	assert.ok(!logs.some((l) => l.includes("pruned")));
	fs.rmSync(card);
	({ rt, logs } = await openRuntime(h, answers, { now: later(SESSION_KEEP_DAYS + 1) }));
	assert.equal(await rt.harness.conversation(oldConv as ConversationId, context), undefined);
	await rt.close();
});

test("an old archived session with an upkeep left on it goes: an archived session's upkeep never runs", async () => {
	const h = makeHouse({ cont: persona("Cont.") });
	const { oldConv } = await twoSessions(h);
	// What start1 left before: the session archived by a mode or model change while an upkeep waited on it.
	let { rt } = await openRuntime(h, answers);
	const conv = (await rt.harness.conversation(oldConv as ConversationId, context))!;
	await conv.commit(async (tx) => void ((await tx.doc(ConvDoc, conv.id)).upkeep = { action: "compact", why: "threshold", save: true, requested: Date.now() }), context);
	await rt.close();
	let logs: string[];
	({ rt, logs } = await openRuntime(h, answers, { now: later(SESSION_KEEP_DAYS + 1) }));
	assert.ok(logs.some((l) => l.startsWith("EVENT pruned 1 sessions")), logs.join("\n"));
	assert.equal(await rt.harness.conversation(oldConv as ConversationId, context), undefined);
	assert.ok(!rt.queue.isPending("cont"), "and no upkeep is queued for it");
	await rt.close();
});

test("pruneStore leaves a session whose tree still has work that did not end, and keeps nothing for it", async () => {
	const h = makeHouse({ cont: persona("Cont.") });
	const { oldConv } = await twoSessions(h);
	const w = new DatabaseSync(path.join(h.runsDir(), "pi-bots.sqlite"));
	w.prepare("UPDATE tasks SET status = 'waiting' WHERE id = (SELECT min(id) FROM tasks WHERE conversation_id = ?)").run(oldConv);
	w.close();
	const lines: string[] = [];
	const r = await pruneStore(path.join(h.runsDir(), "pi-bots.sqlite"), h.runsDir(), [{ conv: oldConv, who: "cont" }], Date.now(), (l) => lines.push(l));
	assert.equal(r.sessions, 0);
	assert.equal(r.skipped, 1);
	assert.deepEqual(lines, [`WARN session cont conversation ${oldConv} not pruned: it still has work that did not end`]);
	assert.ok(count(h, "SELECT count(*) n FROM entries WHERE conversation_id = ?", oldConv) > 0);
	assert.ok(!fs.existsSync(transcriptsDir(h.runsDir())));
});

test("a worker's conversation goes once its run is reported and started before the window, and leaves the index", async () => {
	const h = makeHouse({ cont: persona("Cont.") });
	const { oldConv } = await twoSessions(h);
	// The first session stands in for a worker's conversation: its RunDoc holds a reported run.
	let { rt, logs } = await openRuntime(h, answers);
	await rt.harness.commit(async (tx) => {
		const ix = await tx.doc(IndexDoc);
		ix.personas.cont = ix.personas.cont.filter((e) => e.conv !== oldConv).map((e) => ({ ...e }));
		ix.workers.w1 = oldConv as ConversationId;
	}, context);
	await rt.close();
	({ rt, logs } = await openRuntime(h, answers, { now: later(SESSION_KEEP_DAYS - 1) }));
	await rt.close();
	assert.ok(!logs.some((l) => l.includes("pruned")), "inside the window it stays");
	({ rt, logs } = await openRuntime(h, answers, { now: later(SESSION_KEEP_DAYS + 1) }));
	assert.ok(logs.some((l) => l.startsWith(`SWEEP pruned session worker:w1 conversation ${oldConv}:`)), logs.join("\n"));
	assert.deepEqual((await rt.harness.snapshot(IndexDoc, context))!.workers, {});
	await rt.close();
});
