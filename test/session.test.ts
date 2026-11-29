// Continuous sessions: one conversation per persona that goes on from run to run, the notes a run's input carries, the
// migration from reset-per-run, compaction markers and the context size.
import assert from "node:assert/strict";
import { LEGACY_OWNER } from "../src/owner.ts";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { IndexDoc } from "../src/docs.ts";
import { localDate, readDay } from "../src/records.ts";
import { contextTokens, sessionNotes } from "../src/session.ts";
import { toTranscript } from "../src/transcript.ts";
import { delivered, lastRole, makeHouse, message, openRuntime, persona, sleep, until } from "./helpers.ts";

type Ctx = Parameters<FauxResponseFactory>[0];
const recs = (root: string) => readDay(path.join(root, "runs"), localDate(Date.now()));
const systemOf = (ctx: Ctx) => JSON.stringify(ctx.messages.filter((m) => (m.role as string) === "system"));
const textOf = (m: Ctx["messages"][number] | undefined) =>
	!m ? "" : typeof m.content === "string" ? m.content : (m.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("");
const lastUser = (ctx: Ctx) => textOf(ctx.messages.findLast((m) => m.role === "user"));
const isSummary = (ctx: Ctx) => JSON.stringify(ctx.messages).includes("context summarization assistant");
const done = (root: string, n: number) => recs(root).filter((r) => r.status !== "running").length >= n;

/** Records every request; answers each run's input with "ok <n>" (n counts runs) unless `answer` says otherwise. */
function recorder(answer?: (ctx: Ctx, seen: Ctx[]) => ReturnType<FauxResponseFactory> | undefined) {
	const seen: Ctx[] = [];
	const step: FauxResponseFactory = async (ctx) => {
		seen.push(ctx);
		const a = answer?.(ctx, seen);
		if (a) return a;
		return fauxAssistantMessage([fauxText(`ok ${seen.length}`)]);
	};
	return { seen, steps: Array.from({ length: 40 }, () => step) };
}

test("contextTokens: the newest measured assistant plus estimates of what follows", () => {
	const usage = (n: number) => ({ input: n, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: n, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
	const a = { role: "assistant", content: [{ type: "text", text: "x" }], usage: usage(1000) };
	const u = { role: "user", content: "y".repeat(400), timestamp: 0 };
	const view = { head: undefined, entries: [{ id: 1 }, { id: 2 }], contributions: [[a], [u]], messages: [a, u] } as never;
	assert.equal(contextTokens(view), 1000 + estimateMessageTokens(u as never));
	const unmeasured = { head: undefined, entries: [{ id: 2 }], contributions: [[u]], messages: [u] } as never;
	assert.equal(contextTokens(unmeasured), estimateMessageTokens(u as never));
	const afterHead = { head: { id: 5 }, entries: [{ id: 5 }, { id: 2 }], contributions: [[u], [a]], messages: [u, a] } as never;
	assert.ok(contextTokens(afterHead) < 1000, "usage from before the head marker does not count");
});

test("session notes: the last run did not finish, memory or schedules changed outside", () => {
	const now = { memoryHash: "m2", memory: "- new\n", schedulesHash: "s1", schedules: "## Your schedules\n\nNone." };
	assert.deepEqual(sessionNotes(LEGACY_OWNER, {}, now), [], "a new conversation has nothing to compare");
	assert.deepEqual(sessionNotes(LEGACY_OWNER, { memoryHash: "m2", schedulesHash: "s1" }, now), []);
	const [n1, n2, n3] = sessionNotes(LEGACY_OWNER, { memoryHash: "m1", schedulesHash: "s0", unfinished: "timed out after 600s; aborted the run" }, now);
	assert.equal(n1, "Your last run did not finish (timed out after 600s; aborted the run). What it did is above; anything it did not get to is still undone.");
	assert.equal(n2, "memory.md was changed outside this conversation. It now reads, quoted with `> `:\n\n> - new");
	assert.equal(n3, "Your schedules changed outside this conversation. They now are:\n\nNone.");
});

test("a continuous persona's next run sees the last; a fresh one does not; the system prompt stays byte for byte", async () => {
	const house = makeHouse({ cont: persona("Cont."), fresh: persona("Fresh.", "  session: fresh\n") });
	const { seen, steps } = recorder((ctx, all) => {
		// The first request of each persona's first run saves a note; everything else answers.
		if (lastRole(ctx) === "user" && lastUser(ctx).includes("first run") && all.filter((c) => lastRole(c) === "user" && lastUser(c).includes("first run")).length <= 2)
			return fauxAssistantMessage([fauxToolCall("bots_remember", { note: "likes tea" })], { stopReason: "toolUse" });
		return undefined;
	});
	const { rt } = await openRuntime(house, steps);
	rt.start();
	message(house, "cont", "first run: hello");
	message(house, "fresh", "first run: hello");
	await until(() => done(house.root, 2), 5000, "the first runs");
	message(house, "cont", "second run");
	message(house, "fresh", "second run");
	await until(() => done(house.root, 4), 5000, "the second runs");
	await rt.close();
	const of = (who: string) => seen.filter((c) => JSON.stringify(c.messages).includes(`You are ${who}.`));
	const cont = of("cont");
	const fresh = of("fresh");
	const second = cont.at(-1)!;
	assert.ok(lastUser(second).includes("second run"));
	assert.ok(JSON.stringify(second.messages).includes("first run: hello"), "the conversation goes on");
	assert.ok(!lastUser(second).includes("You remember nothing"));
	assert.equal(new Set(cont.map(systemOf)).size, 1, "one system prompt for every request of the session");
	assert.ok(!systemOf(second).includes("likes tea"), "the save is in the transcript, not the head");
	assert.ok(systemOf(second).includes("This conversation continues from run to run"));
	assert.ok(!JSON.stringify(fresh.at(-1)!.messages).includes("first run: hello"), "a fresh persona starts over");
	assert.ok(lastUser(fresh.at(-1)!).includes("You remember nothing"));
	assert.ok(systemOf(fresh.at(-1)!).includes("likes tea"), "and sees its memory afresh");
	const tokens = recs(house.root).find((r) => r.persona === "cont")!.context_tokens!;
	assert.ok(tokens > 100, `context tokens recorded: ${tokens}`);
});

test("the next run is told when the last did not finish, and what changed outside the conversation", async () => {
	const house = makeHouse({ cont: persona("Cont.") }, "memory_chars: 40\n");
	const { seen, steps } = recorder((ctx) => (lastUser(ctx).includes("break") ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "boom" }) : undefined));
	const { rt } = await openRuntime(house, steps, { settings: { retry: { maxRetries: 0 } } as never });
	rt.start();
	message(house, "cont", "please break");
	await until(() => done(house.root, 1), 5000, "the failed run");
	fs.writeFileSync(path.join(house.personaDir("cont"), "memory.md"), "- an old line that is long enough\n- Alex moved to Berlin\n");
	fs.writeFileSync(path.join(house.personaDir("cont"), "persona.md"), persona("Cont.", "  schedule: ['0 9 * * *']\n"));
	await rt.settled();
	message(house, "cont", "again");
	await until(() => done(house.root, 2), 5000, "the second run");
	await rt.close();
	const input = lastUser(seen.at(-1)!);
	assert.match(input, /Your last run did not finish \(the run failed: model_error \(boom\)\)/);
	assert.match(input, /memory.md was changed outside this conversation. It now reads, quoted with `> `:\n\n> - Alex moved to Berlin/);
	assert.match(input, /Your schedules changed outside this conversation. They now are:\n\nAlex's, in persona.md \(only Alex changes these\):\n- cron 0 9 \* \* \*/);
	assert.ok(!input.includes("an old line"), "only the tail the prompt would show");
	assert.ok(!systemOf(seen.at(-1)!).includes("Berlin"), "the head stays as it was");
});

test("at the first start with sessions, a conversation from before them is archived and the next run starts anew", async () => {
	const house = makeHouse({ cont: persona("Cont.") });
	const { seen, steps } = recorder();
	let { rt } = await openRuntime(house, steps);
	rt.start();
	message(house, "cont", "before sessions");
	await until(() => done(house.root, 1), 5000, "the first run");
	// Make it look like a conversation from before sessions: no continuous mark, no start time.
	await rt.harness.commit(async (tx) => {
		const ix = await tx.doc(IndexDoc);
		ix.personas.cont = ix.personas.cont.map((e) => ({ conv: e.conv }));
	}, context);
	const old = (await rt.harness.snapshot(IndexDoc, context))!.personas.cont[0].conv;
	await rt.close();
	({ rt } = await openRuntime(house, steps));
	const idx = (await rt.harness.snapshot(IndexDoc, context))!;
	assert.equal(idx.personas.cont.length, 1);
	assert.equal(idx.personas.cont[0].archived, true);
	assert.equal(idx.personas.cont[0].reason, "upgrade");
	assert.ok(idx.personas.cont[0].ended);
	rt.start();
	message(house, "cont", "after sessions");
	await until(() => done(house.root, 2), 5000, "the run after the upgrade");
	await rt.close();
	({ rt } = await openRuntime(house, steps));
	const after = (await rt.harness.snapshot(IndexDoc, context))!.personas.cont;
	await rt.close();
	assert.equal(after.length, 2, "a second start archives nothing more");
	assert.notEqual(after[1].conv, old);
	assert.equal(after[1].continuous, true);
	assert.ok(after[1].started);
	assert.ok(!JSON.stringify(seen.at(-1)!.messages).includes("before sessions"));
	const oldRec = recs(house.root).find((r) => r.conversation_id === old)!;
	const tx = await (await openRuntime(house)).rt.transcript(oldRec);
	assert.ok(JSON.stringify(tx).includes("before sessions"), "the old conversation stays readable");
});

test("a context overflow compacts and retries; the run's transcript shows the compaction", async () => {
	const house = makeHouse({ cont: persona("Cont.") });
	const faux = fauxProvider({ models: [{ id: "small", contextWindow: 6200 }] });
	let overflowed = false;
	const { seen, steps } = recorder((ctx) => {
		if (isSummary(ctx)) return fauxAssistantMessage([fauxText("SUMMARY: Alex sent three long notes.")]);
		if (lastUser(ctx).includes("overflow now") && !overflowed) {
			overflowed = true;
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: "Your input exceeds the context window of this model" });
		}
		return undefined;
	});
	const { rt } = await openRuntime(house, steps, { settings: { compaction: { enabled: true, reserveTokens: 500, keepRecentTokens: 300, backgroundTokens: 0 } } as never }, faux);
	rt.start();
	for (let i = 0; i < 3; i++) {
		message(house, "cont", `note ${i}: ${"word ".repeat(800)}`);
		await until(() => done(house.root, i + 1), 5000, `run ${i}`);
	}
	message(house, "cont", "overflow now");
	await until(() => done(house.root, 4), 5000, "the overflowing run");
	const rec = recs(house.root).at(-1)!;
	const tx = (await rt.transcript(rec))!;
	await rt.close();
	assert.equal(rec.status, "succeeded");
	assert.ok(seen.some(isSummary), "the conversation's model wrote a summary");
	const retried = seen.at(-1)!;
	assert.ok(JSON.stringify(retried.messages).includes("SUMMARY: Alex sent three long notes."), "the retry starts from the summary");
	assert.ok(!JSON.stringify(retried.messages).includes("note 0:"), "and the old notes are gone");
	const marker = tx.find((m) => m.type === "marker");
	assert.deepEqual(marker && { ...marker, at: undefined }, { type: "marker", kind: "compaction", reason: "overflow", summary: "SUMMARY: Alex sent three long notes.", at: undefined });
});

test("toTranscript renders compactions and resets as markers", () => {
	const summary = { role: "user", content: [{ type: "text", text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\nS1\n</summary>" }], timestamp: 42 };
	const tx = toTranscript([
		{ id: 1, conversationId: 1, kind: "pi.compaction", head: 1, model: [summary], data: { reason: "manual" } },
		{ id: 2, conversationId: 1, kind: "pi.reset" },
	] as unknown as EntryRecord[]);
	assert.deepEqual(tx, [
		{ type: "marker", kind: "compaction", at: 42, reason: "manual", summary: "S1" },
		{ type: "marker", kind: "reset" },
	]);
});

test("toTranscript marks where older read results left the model's context", () => {
	const tx = toTranscript([{ id: 1, conversationId: 1, kind: "bots.clear", data: { run: "r", results: 12, bytes: 150_000, freed: 1, targets: [] } }] as unknown as EntryRecord[]);
	assert.deepEqual(tx, [{ type: "marker", kind: "clear", results: 12, bytes: 150_000 }]);
});

const SMALL_KEEP = { compaction: { enabled: true, reserveTokens: 500, keepRecentTokens: 300, backgroundTokens: 0 } } as never;
const isUpkeep = (ctx: Ctx) => lastRole(ctx) === "user" && lastUser(ctx).includes("You woke for: session upkeep");

/** The upkeep turn saves `note` and tries a send (blocked); summaries are SUMMARY-<n>; anything else answers ok. */
function sessionModel(note = "the code is 7781", hold?: (ctx: Ctx) => Promise<void> | undefined) {
	let summaries = 0;
	return recorder((ctx) => {
		if (isSummary(ctx)) return fauxAssistantMessage([fauxText(`SUMMARY-${++summaries}: Alex said the code.`)]);
		if (isUpkeep(ctx))
			return fauxAssistantMessage([fauxToolCall("bots_remember", { note }, { id: "u1" }), fauxToolCall("bots_send", { to: "alex", text: "bye" }, { id: "u2" })], { stopReason: "toolUse" });
		const h = hold?.(ctx);
		if (h) return h.then(() => fauxAssistantMessage([fauxText("held")]));
		return undefined;
	});
}
const toolTexts = (ctx: Ctx) => ctx.messages.filter((m) => m.role === "toolResult").map((m) => textOf(m));

test("past the threshold: a save turn with only the memory tools, then a compaction; the next run starts from the summary", async () => {
	const house = makeHouse({ cont: persona("Cont.") }, "session_compact_tokens: 4800\n");
	const { seen, steps } = sessionModel();
	const { rt } = await openRuntime(house, steps, { settings: SMALL_KEEP });
	rt.start();
	message(house, "cont", `the code is 7781. ${"filler ".repeat(2400)}`);
	await until(() => recs(house.root).some((r) => r.upkeep && r.status !== "running"), 5000, "the upkeep run");
	const sys0 = systemOf(seen[0]);
	message(house, "cont", "what is the code?");
	await until(() => done(house.root, 3), 5000, "the next run");
	await rt.close();
	const up = recs(house.root).find((r) => r.upkeep)!;
	assert.deepEqual(up.triggers, ["upkeep"]);
	assert.equal(up.status, "succeeded");
	assert.deepEqual(up.upkeep, { action: "compact", why: "threshold", saved: 1 });
	assert.equal(up.compactions?.length, 1);
	assert.equal(up.compactions![0].reason, "manual");
	assert.match(up.compactions![0].summary, /^SUMMARY-1/);
	assert.ok(up.context_tokens! < 4800, `the context shrank: ${up.context_tokens}`);
	const turn = seen.find((c) => lastRole(c) === "toolResult" && lastUser(c).includes("You woke for: session upkeep"))!;
	const [saved, sent] = toolTexts(turn).slice(-2);
	assert.equal(saved, "Saved to memory.");
	assert.match(sent, /Tool call blocked: Not now: this turn is for saving to memory/);
	assert.ok(!delivered(house, "alex").some((m) => m.body.includes("bye")), "nothing was sent");
	const summarizer = seen.find(isSummary)!;
	assert.ok(JSON.stringify(summarizer.messages).includes("Keep who asked what and when"), "the persona's focus");
	const next = seen.find((c) => lastRole(c) === "user" && lastUser(c).includes("what is the code?"))!;
	assert.ok(JSON.stringify(next.messages).includes("<summary>\\nSUMMARY-1"), "the next run starts from the summary");
	assert.ok(!JSON.stringify(next.messages).includes("filler filler"), "the old turns are gone");
	assert.ok(systemOf(next).includes("> ") && systemOf(next).includes("the code is 7781"), "the saved note shows in the new context's memory");
	assert.ok(!sys0.includes("7781"));
	assert.ok(!lastUser(next).includes("memory.md was changed outside"), "no note: the new context shows the memory");
	assert.equal(recs(house.root).filter((r) => r.upkeep).length, 1, "one upkeep: the compacted session is under the threshold");
	assert.equal(rt.queue.runsInWindow("cont", Date.now()), 0, "Alex's runs and the upkeep are not counted");
});

test("New session: a save turn, then the session is archived; the next run starts over and the old one stays readable", async () => {
	const house = makeHouse({ cont: persona("Cont.") });
	const { seen, steps } = sessionModel("Alex prefers mornings");
	const { rt } = await openRuntime(house, steps);
	rt.start();
	message(house, "cont", "only in this conversation: the door code is 4410");
	await until(() => done(house.root, 1), 5000, "the first run");
	const first = recs(house.root)[0];
	const twice = await Promise.all([
		rt.requestUpkeep("cont", { action: "new", why: "alex", save: true }),
		rt.requestUpkeep("cont", { action: "new", why: "alex", save: true }),
	]);
	assert.equal(twice[0].requested, twice[1].requested, "a double click is one request");
	await until(() => done(house.root, 2), 5000, "the save turn");
	await rt.settled();
	message(house, "cont", "what do you know?");
	await until(() => done(house.root, 3), 5000, "the run in the new session");
	const idx = (await rt.harness.snapshot(IndexDoc, context))!.personas.cont;
	const oldTx = await rt.transcript(first);
	await rt.close();
	assert.equal(recs(house.root).filter((r) => r.upkeep).length, 1, "one save turn");
	assert.deepEqual(recs(house.root).find((r) => r.upkeep)!.upkeep, { action: "new", why: "alex", saved: 1 });
	assert.equal(idx.length, 2);
	assert.equal(idx[0].archived, true);
	assert.equal(idx[0].reason, "alex");
	assert.equal(idx[0].conv, first.conversation_id);
	assert.equal(idx[1].continuous, true);
	const next = seen.at(-1)!;
	assert.ok(!JSON.stringify(next.messages).includes("4410"), "the new session does not see the old one");
	assert.ok(systemOf(next).includes("Alex prefers mornings"), "but its memory has what was saved");
	assert.ok(JSON.stringify(oldTx).includes("4410"), "the old transcript stays readable");
});

test("Compact now during a run applies after it", async () => {
	const house = makeHouse({ cont: persona("Cont.") });
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	const { seen, steps } = sessionModel("x", (ctx) => (lastUser(ctx).includes("slow one") ? gate : undefined));
	const { rt } = await openRuntime(house, steps, { settings: SMALL_KEEP });
	rt.start();
	message(house, "cont", `first ${"filler ".repeat(400)}`);
	await until(() => done(house.root, 1), 5000, "the first run");
	message(house, "cont", "slow one");
	await until(() => rt.active.size === 1 && seen.some((c) => lastUser(c).includes("slow one")), 5000, "the slow run");
	await rt.requestUpkeep("cont", { action: "compact", why: "alex", save: true });
	await sleep(200);
	assert.ok(!seen.some(isUpkeep), "nothing happens while the run goes on");
	release();
	await until(() => recs(house.root).some((r) => r.upkeep && r.status !== "running"), 5000, "the upkeep after it");
	await rt.close();
	const order = recs(house.root).map((r) => (r.upkeep ? "upkeep" : r.consumed.length ? "message" : "?"));
	assert.deepEqual(order, ["message", "message", "upkeep"]);
	assert.equal(recs(house.root).find((r) => r.upkeep)!.compactions?.length, 1);
});

test("a fault right after compact(): one summary, the upkeep cleared, one record", async () => {
	const house = makeHouse({ cont: persona("Cont.") }, "session_compact_tokens: 1000\n");
	const { seen, steps } = sessionModel();
	let faults = 0;
	const { rt } = await openRuntime(house, steps, {
		settings: SMALL_KEEP,
		finalizeBackoffMs: 20,
		faults: {
			afterCompact: () => {
				if (faults++ === 0) throw new Error("injected after compact()");
			},
		},
	});
	rt.start();
	message(house, "cont", `the code is 7781. ${"filler ".repeat(800)}`);
	await until(() => recs(house.root).some((r) => r.upkeep && r.status !== "running"), 5000, "the upkeep run");
	const conv = recs(house.root)[0].conversation_id!;
	const entries = (await (await rt.harness.conversation(conv as never, context))!.entries({ order: "ascending" }, 500, undefined, context)).items;
	const info = await rt.harness.snapshot((await import("../src/docs.ts")).ConvDoc, conv as never, context);
	await rt.close();
	assert.equal(faults, 1);
	assert.equal(entries.filter((e) => e.kind === "pi.compaction").length, 1, "one summary placed");
	assert.equal(seen.filter(isSummary).length, 1, "one summarization");
	assert.equal(info?.upkeep, undefined);
	assert.equal(recs(house.root).filter((r) => r.upkeep).length, 1);
});

for (const modelUp of [true, false])
	test(`two model errors in a row ${modelUp ? "with the model up start a new session and tell Alex once" : "while the model is down change nothing"}`, async () => {
		const house = makeHouse({ cont: persona("Cont.") });
		let probe: string | undefined;
		const { seen, steps } = recorder((ctx) => {
			if (!lastUser(ctx).includes("break")) return undefined;
			// The second failure comes with the model down: its finalizer's probe says so.
			if (!modelUp && lastUser(ctx).includes("break 2")) probe = "connection refused";
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: "boom" });
		});
		const { rt } = await openRuntime(house, steps, { settings: { retry: { maxRetries: 0 } } as never, probe: async () => probe });
		rt.start();
		for (let i = 1; i <= 2; i++) {
			message(house, "cont", `break ${i}`);
			await until(() => done(house.root, i), 5000, `failed run ${i}`);
		}
		probe = undefined;
		await rt.probeNow();
		message(house, "cont", "fine now");
		await until(() => done(house.root, 3), 5000, "the next run");
		const idx = (await rt.harness.snapshot(IndexDoc, context))!.personas.cont;
		await rt.close();
		const notices = delivered(house, "alex").filter((m) => /starts a new session/.test(m.body));
		const last = seen.at(-1)!;
		if (modelUp) {
			assert.equal(idx.length, 2);
			assert.equal(idx[0].reason, "recovery");
			assert.equal(notices.length, 1);
			assert.match(notices[0].body, /^cont's last 2 runs failed with the model up/);
			assert.ok(!JSON.stringify(last.messages).includes("break 1"), "the new session starts over");
		} else {
			assert.equal(idx.length, 1);
			assert.equal(notices.length, 0);
			assert.ok(JSON.stringify(last.messages).includes("break 1"));
		}
	});
