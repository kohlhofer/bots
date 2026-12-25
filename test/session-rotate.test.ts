// The session store does not grow without end: a fresh persona's conversation is replaced each week, so the prune can take the old one, and the
// long tool results and images behind a continuous session's compaction are cut once they are old (src/session-prune.ts).
import assert from "node:assert/strict";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, type FauxResponseFactory } from "@earendil-works/pi-ai";
import type { House } from "../src/house.ts";
import { FRESH_ROTATE_MS, trimStore } from "../src/session-prune.ts";
import { renderEntry } from "../src/transcripts.ts";
import { ulid } from "../src/house.ts";
import { makeHouse, message, openRuntime, persona, until } from "./helpers.ts";

const DAY = 86_400_000;
const answers: FauxResponseFactory[] = Array.from({ length: 40 }, () => async () => fauxAssistantMessage([fauxText("ok")]));
const file = (h: House) => path.join(h.runsDir(), "pi-bots.sqlite");
const ends = (logs: string[]) => logs.filter((l) => l.includes("EVENT run-end")).length;

test("a fresh persona's conversation is replaced after a week and pruned 90 days later; a continuous one goes on", async () => {
	const h = makeHouse({ web: persona("Web.", "  session: fresh\n"), cont: persona("Cont.") });
	let off = 0;
	const now = () => Date.now() + off;
	let { rt, logs } = await openRuntime(h, answers, { now });
	rt.start();
	const send = async (who: string) => {
		const n = ends(logs);
		message(h, who, "x");
		await until(() => ends(logs) === n + 1 && rt.active.size === 0, 10_000, `a run of ${who}`);
	};
	await send("web");
	await send("cont");
	off = FRESH_ROTATE_MS - DAY;
	await send("web");
	assert.equal((await rt.sessionsOf("web")).length, 1, "six days: the same one");
	off = FRESH_ROTATE_MS + DAY;
	await send("web");
	await send("cont");
	const s = await rt.sessionsOf("web");
	assert.deepEqual(s.map((x) => [x.current, x.reason]), [[false, "age"], [true, null]]);
	assert.equal((await rt.sessionsOf("cont")).length, 1);
	await rt.close();
	off = FRESH_ROTATE_MS + 92 * DAY;
	({ rt, logs } = await openRuntime(h, answers, { now }));
	assert.ok(logs.some((l) => /^EVENT pruned 1 sessions/.test(l)), logs.join("\n"));
	assert.equal(await rt.harness.conversation(s[0].conv, context), undefined);
	assert.ok(await rt.harness.conversation(s[1].conv, context));
	await rt.close();
});

test("a stop between the archive and the new conversation: the message waits, and the next start runs it once in a new one", async () => {
	const h = makeHouse({ web: persona("Web.", "  session: fresh\n") });
	let off = 0;
	const now = () => Date.now() + off;
	const one = await openRuntime(h, answers, { now });
	one.rt.start();
	const first = message(h, "web", "one");
	await until(() => ends(one.logs) === 1 && one.rt.active.size === 0, 10_000, "the first run");
	const real = one.rt.personaConversation.bind(one.rt);
	let calls = 0;
	one.rt.personaConversation = async (p) => {
		if (++calls === 2) throw new Error("killed here");
		return real(p);
	};
	off = FRESH_ROTATE_MS + DAY;
	const id = message(h, "web", "two");
	await until(() => one.logs.some((l) => l.includes("killed here")), 10_000, "the kill");
	await one.rt.close();
	assert.deepEqual(h.scan("web").messages.map((m) => m.meta.id), [id]);
	const two = await openRuntime(h, answers, { now });
	two.rt.start();
	await until(() => ends(two.logs) === 1 && two.rt.active.size === 0, 10_000, "the run");
	assert.equal(h.scan("web").messages.length, 0);
	const s = await two.rt.sessionsOf("web");
	assert.deepEqual(s.map((x) => [x.current, x.reason]), [[false, "age"], [true, null]]);
	assert.ok(first);
	await two.rt.close();
});

test("old tool results and images behind a compaction are cut, and nothing a run or recall reads changes", async () => {
	const h = makeHouse({ cont: persona("Cont.") });
	const { rt, logs } = await openRuntime(h, answers);
	rt.start();
	message(h, "cont", "x");
	await until(() => ends(logs) === 1 && rt.active.size === 0, 10_000, "a run");
	const conv = (await rt.currentSession("cont"))!.conv;
	await rt.close();
	// The entries of three more runs, written as Pi Durable stores them: one old behind the marker, one recent behind it, one after it.
	const db = new DatabaseSync(file(h));
	const top = () => (db.prepare("SELECT max(id) n FROM entries").get() as { n: number }).n;
	const base = 1_000_000;
	const put = (id: number, record: unknown, head: number | null = null) => db.prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, ?, 1, ?)").run(id, conv, head, JSON.stringify(record));
	const run = (at: number) => ({ kind: "bots.run", data: { run: ulid(at) }, model: [{ role: "user", content: "You woke for: x" }] });
	const result = (n: string) => ({ kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: n, toolName: "shell", isError: false, content: [{ type: "text", text: `${n} ${"word ".repeat(4000)}` }, { type: "image", data: "A".repeat(20_000), mimeType: "image/png" }] }] });
	const old = Date.now() - 100 * DAY;
	put(base + 1, run(old));
	put(base + 2, result("old"));
	put(base + 3, run(Date.now() - 5 * DAY));
	put(base + 4, result("recent"));
	put(base + 5, { kind: "pi.compaction", model: [] }, base + 5);
	put(base + 6, result("kept"));
	assert.equal(top(), base + 6);
	db.prepare("DELETE FROM entries WHERE id < ? AND conversation_id = ?").run(base, conv);
	db.close();
	const read = () => {
		const d = new DatabaseSync(file(h), { readOnly: true });
		const rows = d.prepare("SELECT id, record FROM entries WHERE id > ? ORDER BY id").all(base) as { id: number; record: string }[];
		d.close();
		return new Map(rows.map((r) => [r.id - base, r.record]));
	};
	const before = read();
	const r = await trimStore(file(h), [{ conv, who: "cont" }], Date.now(), 90, () => {});
	assert.equal(r.entries, 1);
	assert.ok(r.bytes > 35_000, String(r.bytes));
	const after = read();
	for (const n of [1, 3, 4, 5, 6]) assert.equal(after.get(n), before.get(n), `entry ${n} is as it was`);
	const cut = JSON.parse(after.get(2)!);
	assert.equal(cut.model[0].toolCallId, "old");
	assert.match(cut.model[0].content[0].text, /the rest was removed because it is old/);
	assert.match(cut.model[0].content[1].text, /^\[an image, removed/);
	assert.equal(renderEntry(cut), renderEntry(JSON.parse(before.get(2)!)), "recall reads the same");
	// Again: nothing left to do. With work that did not end: left alone.
	assert.equal((await trimStore(file(h), [{ conv, who: "cont" }], Date.now(), 90, () => {})).entries, 0);
	const w = new DatabaseSync(file(h));
	w.prepare("UPDATE tasks SET status = 'running' WHERE id = (SELECT max(id) FROM tasks WHERE conversation_id = ?)").run(conv);
	w.close();
	assert.equal((await trimStore(file(h), [{ conv, who: "cont" }], Date.now() + 90 * DAY, 90, () => {})).entries, 0);
});
