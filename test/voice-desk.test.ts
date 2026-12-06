// Voice without the realtime model: a spoken request through the desk to the persona, the answer back in its thread read aloud through a fake speech server.
// Speech shaping, the speech client's failures, the caps, what happens to a request (reply, card, silence, failure), and delivery only after the page played it.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { Bus, type BotsEvent } from "../src/events.ts";
import { ulid } from "../src/house.ts";
import { findMessage } from "../src/surface.ts";
import { MAX_OPEN, MAX_PER_HOUR, OPEN_MS, spokenText, VoiceDesk, type DeskDeps } from "../plugins/voice/desk.ts";
import { speechPcm, VoiceError, wavPcm } from "../plugins/voice/speech.ts";
import { delivered, makeHouse, openRuntime, persona, until } from "./helpers.ts";
import { deskReads, speaks, speechServer, wavOf } from "./voice-rig.ts";

const SESSION = "v_01JDZK8Q2M0000000000000000";
type Ctx = Parameters<FauxResponseFactory>[0];

// ---- speech shaping ----

test("spokenText is the first paragraph as one plain line: no markdown, no link, no code, no hidden characters", () => {
	assert.equal(spokenText("It is **four**. Two plus two makes four.\n\nDetails follow.\n\n- one\n- two"), "It is four. Two plus two makes four.");
	assert.equal(spokenText("See [the report](https://example.com/a_(b)) and https://example.com/x?y=1 or <https://example.org>.\n\nMore"), "See the report and a link or a link.");
	assert.equal(spokenText("## Heading\n\nFirst real paragraph.\nSecond line of it."), "Heading", "a heading is a paragraph of its own");
	assert.equal(spokenText("```\ncode here\n```\n\nThe answer is yes."), "The answer is yes.", "a code block is skipped");
	assert.equal(spokenText("> quoted _thing_ with `code` and ~~strike~~"), "quoted thing with code and strike");
	assert.equal(spokenText("a‮b​c d"), "a b c d");
	assert.equal(spokenText("1. First\n2. Second"), "First Second");
	assert.equal(spokenText("***\n\n!!!\n\nReal words."), "Real words.", "a paragraph with no letter or digit is passed over");
	assert.equal(spokenText("   \n\n"), "");
	assert.equal(spokenText("line one\r\nline two\r\n\r\nnext"), "line one line two");
});

test("spokenText stops on a sentence's end at about 600 characters, or at a word", () => {
	const sentence = "This is a sentence of some length. ";
	const long = sentence.repeat(40);
	const out = spokenText(long);
	assert.ok(out.length <= 600 && out.endsWith("sentence of some length."), out.slice(-40));
	const noStops = spokenText("word ".repeat(300));
	assert.ok(noStops.length <= 601 && noStops.endsWith("word."), noStops.slice(-20));
	assert.equal(spokenText("x".repeat(900)).length, 601, "no space at all: cut at the limit with a full stop");
	assert.equal(spokenText("Short one."), "Short one.");
});

// ---- the speech client ----

const SETTINGS = (base: string, keyFile?: string) => ({ id: "voice-model", baseUrl: base, ...(keyFile ? { keyFile } : {}) });
const homeWith = (key?: string) => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-voicehome-"));
	fs.mkdirSync(path.join(home, ".config", "bots"), { recursive: true });
	if (key !== undefined) fs.writeFileSync(path.join(home, ".config", "bots", "voice_key"), key);
	return { HOME: home };
};

test("speechPcm posts the model and the text with the key, and returns the PCM of the WAV", async () => {
	const s = await speechServer(speaks(240));
	try {
		const pcm = await speechPcm(SETTINGS(s.base, "voice_key"), "Hello there.", { env: homeWith("KEY-ONE-12345678") });
		assert.equal(pcm.length, 480);
		assert.equal(s.seen[0].url, "/v1/audio/speech");
		assert.equal(s.seen[0].authorization, "Bearer KEY-ONE-12345678");
		assert.deepEqual(JSON.parse(s.seen[0].body), { model: "voice-model", input: "Hello there." });
		await speechPcm(SETTINGS(s.base), "No key.", {});
		assert.equal(s.seen[1].authorization, undefined, "no key_file, no key sent");
	} finally {
		await s.close();
	}
});

test("speechPcm fails with a code and a plain sentence for each way a server goes wrong, and never says the server's own words", async () => {
	const code = async (handler: Parameters<typeof speechServer>[0], opts: Parameters<typeof speechPcm>[2] = {}, settings = (b: string) => SETTINGS(b)) => {
		const s = await speechServer(handler);
		try {
			await speechPcm(settings(s.base), "x", opts);
			return "none";
		} catch (err) {
			assert.ok(err instanceof VoiceError);
			assert.ok(!err.message.includes("SECRET-DETAIL"), err.message);
			return err.code;
		} finally {
			await s.close();
		}
	};
	assert.equal(await code((_q, r) => (r.writeHead(401), r.end("SECRET-DETAIL"))), "refused");
	assert.equal(await code((_q, r) => (r.writeHead(500), r.end("SECRET-DETAIL"))), "status");
	assert.equal(await code((_q, r) => (r.writeHead(200), r.end("not a wav SECRET-DETAIL"))), "format");
	assert.equal(await code((_q, r) => (r.writeHead(200), r.end(wavOf(new Uint8Array(100), 16_000)))), "format", "the wrong rate");
	assert.equal(await code((_q, r) => (r.writeHead(200), r.end(wavOf(new Uint8Array(100), 24_000, 8)))), "format", "the wrong depth");
	assert.equal(await code(() => {}, { timeoutMs: 80 }), "timeout", "a server that never answers");
	assert.equal(await code((_q, r) => r.destroy()), "unreachable");
	assert.equal(await code((_q, r) => (r.writeHead(302, { location: "http://127.0.0.1:1/" }), r.end())), "unreachable", "a redirect is not followed");
	assert.equal(await code(speaks(), { env: homeWith() }, (b) => SETTINGS(b, "voice_key")), "no-key");
	assert.equal(await code(speaks(), { secrets: ["TOKEN-0123456789-ABCDEF"] }, (b) => SETTINGS(b)), "none");
	assert.equal(await code(speaks(), { secrets: ["TOKEN-0123456789-ABCDEF"] }, (b) => SETTINGS(b)), "none");
	// A key over plain http to another computer is not sent at all.
	await assert.rejects(speechPcm({ id: "m", baseUrl: "http://studio.example.net/v1", keyFile: "voice_key" }, "x", { env: homeWith("KEY-ONE-12345678"), fetch: (() => assert.fail("no request")) as never }), (e: VoiceError) => e.code === "plain-http");
});

test("a text that holds a secret is not sent", async () => {
	const s = await speechServer(speaks());
	try {
		await assert.rejects(speechPcm(SETTINGS(s.base), "the token is TOKEN-0123456789-ABCDEF ok", { secrets: ["TOKEN-0123456789-ABCDEF"] }), (e: VoiceError) => e.code === "secret");
		assert.equal(s.seen.length, 0);
	} finally {
		await s.close();
	}
});

test("wavPcm finds the data chunk after other chunks and drops a half sample", () => {
	const wav = wavOf(new Uint8Array([1, 2, 3, 4, 5]));
	assert.deepEqual([...wavPcm(wav)], [1, 2, 3, 4], "an odd byte at the end is dropped");
	const extra = new Uint8Array(wav.length + 12);
	extra.set(wav.subarray(0, 36));
	extra.set(new TextEncoder().encode("LIST"), 36);
	new DataView(extra.buffer).setUint32(40, 4, true);
	extra.set(wav.subarray(36), 48);
	assert.deepEqual([...wavPcm(extra)], [1, 2, 3, 4]);
	assert.throws(() => wavPcm(new Uint8Array(8)), (e: VoiceError) => e.code === "format");
});

// ---- the desk over stubs: caps, expiry, threads, marks, delivery ----

/** A desk over a house of one persona, a fake bus the test feeds, and a stub for the asks. */
function rig(over: Partial<DeskDeps> = {}) {
	const house = makeHouse({ chief: persona("Chief."), ops: persona("Ops.") });
	let clock = Date.UTC(2026, 10, 21, 10);
	let handler: ((e: BotsEvent) => void) | undefined;
	const asks: { persona: string; asked: string; opts: Record<string, unknown> }[] = [];
	const logs: string[] = [];
	const spoken: string[] = [];
	const made: { id: string; thread: string }[] = [];
	const started = new Set<string>();
	let auto = 0;
	const deps: DeskDeps = {
		...deskReads(house),
		persona: "chief",
		subscribe: (fn) => ((handler = fn), () => (handler = undefined)),
		ask: (p, asked, opts) => {
			asks.push({ persona: p, asked, opts });
			const id = ulid(clock);
			made.push({ id, thread: opts.thread ?? id });
			return { ok: true, id, thread: opts.thread ?? id };
		},
		name: (id) => (id === "chief" ? "Chief" : id),
		speak: async (text) => (spoken.push(text), new Uint8Array(480)),
		now: () => clock,
		log: (l) => logs.push(l),
		...over,
	};
	const desk = new VoiceDesk(deps);
	desk.start();
	const emit = (type: string, persona: string | null, run: string | null, data: unknown) => {
		if (type === "run.started") for (const id of ((data as { consumed?: string[] }).consumed ?? [])) started.add(id);
		handler?.({ source: "bots", type, persona, run, data });
	};
	const owner = house.owner.id;
	/** The persona's message to the owner, written and announced the way the sweep does. */
	const replyFrom = (thread: string, body: string, from = "chief") => {
		// A reply comes from a run that answers a request: when the test has not started one, the oldest request in the thread gets its run now.
		const inThread = made.filter((m) => m.thread === thread || m.id === thread);
		const ask = inThread.some((m) => started.has(m.id)) ? undefined : inThread[0];
		if (ask && from === "chief") emit("run.started", "chief", `AUTO${auto++}`, { triggers: ["message"], consumed: [ask.id] });
		const id = ulid(clock++);
		house.write({ id, from, to: owner, thread, hop: 1, created: new Date(clock).toISOString(), kind: "message" }, body);
		emit("message.created", owner, null, { id, from, to: owner, thread, kind: "message" });
		return id;
	};
	/** The outcome of a card made in a run a spoken request woke, as the persona's inbox holds it. */
	const outcome = (thread: string, id = ulid(clock++)) => {
		house.write({ id, from: "bots", to: "chief", thread, hop: 0, created: new Date().toISOString(), kind: "mcp-result", origin: { from: "bots", thread, quote: "q", card: "c", tool: "n8n/x", outcome: "done", via: "voice" } }, "done");
		return id;
	};
	return { house, desk, asks, logs, spoken, emit, replyFrom, outcome, advance: (ms: number) => (clock += ms), owner };
}

test("a follow-up in one session goes in the first request's thread; another session starts its own", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "what is two plus two");
	const b = r.desk.ask(SESSION, "and times three");
	assert.ok(a.ok && b.ok);
	assert.equal(b.thread, a.thread, "the thread of the first");
	assert.notEqual(b.id, a.id);
	const c = r.desk.ask("v_other", "something else");
	assert.ok(c.ok);
	assert.notEqual(c.thread, a.thread);
	assert.deepEqual(r.asks.map((x) => x.opts.thread), [undefined, a.thread, undefined]);
	r.replyFrom(a.thread, "Done.");
	r.desk.forget(SESSION);
	const d = r.desk.ask(SESSION, "again");
	assert.ok(d.ok && d.thread !== a.thread, "a forgotten session starts a new thread");
});

test("three requests may wait; the fourth is refused with a sentence, and an answer frees a place", () => {
	const r = rig();
	const made = [1, 2, 3].map((n) => r.desk.ask(`v_s${n}`, `ask ${n}`));
	assert.ok(made.every((m) => m.ok));
	assert.equal(r.desk.openCount(), MAX_OPEN);
	const refused = r.desk.ask("v_s4", "ask 4");
	assert.deepEqual(refused, { ok: false, said: "3 requests are still waiting for an answer. Wait for one before asking more." });
	assert.equal(r.asks.length, 3, "nothing was written for the refused one");
	const first = made[0];
	assert.ok(first.ok);
	r.replyFrom(first.thread, "Done.");
	assert.equal(r.desk.openCount(), MAX_OPEN - 1);
	assert.ok(r.desk.ask("v_s4", "ask 4").ok);
});

test("twenty requests in an hour is the most, across sessions; the hour moves on", () => {
	const r = rig();
	for (let i = 0; i < MAX_PER_HOUR; i++) {
		const m = r.desk.ask(`v_s${i}`, `ask ${i}`);
		assert.ok(m.ok, `ask ${i}`);
		assert.ok(m.ok && (r.replyFrom(m.thread, "ok"), true));
		r.advance(60_000);
	}
	assert.equal(r.desk.ask("v_late", "one more").ok, false);
	assert.match((r.desk.ask("v_late", "one more") as { said: string }).said, /20 requests in an hour/);
	r.advance(60 * 60_000);
	assert.ok(r.desk.ask("v_late", "one more").ok);
});

test("a request nothing came back for stops counting after half an hour", () => {
	const r = rig();
	for (const n of [1, 2, 3]) r.desk.ask(`v_s${n}`, "x");
	assert.equal(r.desk.ask("v_s4", "x").ok, false);
	r.advance(OPEN_MS + 1);
	assert.equal(r.desk.openCount(), 0);
	assert.ok(r.desk.ask("v_s4", "x").ok);
});

test("a refused ask (a persona the house lacks) says why and counts nothing", () => {
	const r = rig({ ask: () => ({ ok: false, error: "ghost is not a persona of this house" }) });
	assert.deepEqual(r.desk.ask(SESSION, "x"), { ok: false, said: "I could not ask Chief: ghost is not a persona of this house." });
	assert.equal(r.desk.openCount(), 0);
});

test("a reply in the thread is the answer: its first paragraph, once; one from another persona or another thread is not", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "what is two plus two");
	assert.ok(a.ok);
	r.replyFrom("some-other-thread", "Not for this.");
	r.replyFrom(a.thread, "Wrong persona.", "ops");
	assert.deepEqual(r.desk.waiting(), []);
	const id = r.replyFrom(a.thread, "It is **four**.\n\nThe longer story.");
	assert.deepEqual(r.desk.waiting(), [{ id, ask: a.id, persona: "chief", kind: "reply", text: "It is four.", run: "AUTO0", tainted: true, browsed: false }]);
	r.emit("message.created", r.owner, null, { id, from: "chief", to: r.owner, thread: a.thread });
	assert.equal(r.desk.waiting().length, 1, "the same message is not queued twice");
	assert.equal(r.desk.openCount(), 0);
});

test("a reply with nothing to read says that it wrote back; at most three replies are spoken for one request", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "x");
	assert.ok(a.ok);
	// A run that writes several messages: all go to its request, up to three in all.
	r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
	r.replyFrom(a.thread, "***");
	assert.equal(r.desk.waiting()[0].text, "Chief wrote back. It's in the chat.");
	for (const n of [2, 3, 4]) r.replyFrom(a.thread, `Reply ${n}.`);
	assert.deepEqual(r.desk.waiting().map((s) => s.text), ["Chief wrote back. It's in the chat.", "Reply 2.", "Reply 3."]);
});

test("a run that ends with no reply says so; with a card, says the card; failed, says it could not finish; the reply the sweep has not announced is still found", () => {
	for (const [status, cards, want, kind] of [
		["succeeded", 0, "Chief finished without writing back. It's in the chat.", "silent"],
		["succeeded", 1, "Chief needs your OK on a card.", "card"],
		["failed", 0, "Chief could not finish that. It's in the chat.", "failed"],
		["timeout", 1, "Chief could not finish that. It's in the chat.", "failed"],
	] as const) {
		const r = rig();
		const a = r.desk.ask(SESSION, "x");
		assert.ok(a.ok);
		r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
		for (let i = 0; i < cards; i++) r.emit("approval.added", "chief", "R1", { id: `c${i}`, kind: "mcp" });
		r.emit("run.finished", "chief", "R1", { status });
		assert.deepEqual(r.desk.waiting().map((s) => [s.kind, s.text]), [[kind, want]], `${status} ${cards}`);
	}
	// The run wrote back and ended before the sweep looked: its message is found by a scan at the end.
	const r = rig();
	const a = r.desk.ask(SESSION, "x");
	assert.ok(a.ok);
	r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
	const id = ulid();
	r.house.write({ id, from: "chief", to: r.owner, thread: a.thread, hop: 1, created: new Date().toISOString(), kind: "message" }, "Four.");
	r.emit("run.finished", "chief", "R1", { status: "succeeded" });
	assert.deepEqual(r.desk.waiting().map((s) => [s.kind, s.text]), [["reply", "Four."]]);
});

test("a run that was not this request's, or that ended while a card waited, does not end it; the reply after the card is still spoken", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "x");
	assert.ok(a.ok);
	r.emit("run.started", "chief", "R0", { triggers: ["message"], consumed: ["unrelated"] });
	r.emit("run.finished", "chief", "R0", { status: "failed" });
	assert.deepEqual(r.desk.waiting(), [], "a run that did not consume the request says nothing about it");
	r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
	r.emit("approval.added", "chief", "R1", { id: "c1", kind: "about" });
	r.emit("run.finished", "chief", "R1", { status: "succeeded" });
	assert.equal(r.desk.openCount(), 1, "a card keeps it open");
	r.emit("run.started", "chief", "R2", { triggers: ["message"], consumed: [r.outcome(a.thread)] });
	r.replyFrom(a.thread, "Done after your OK.");
	assert.deepEqual(r.desk.waiting().map((s) => s.kind), ["card", "reply"]);
	assert.equal(r.desk.openCount(), 0);
});

test("what a run read carries to the session's next request: clean is clean, a run still going or whose end was never seen counts as having read, and every ask of the run gets it whatever its state", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "x");
	assert.ok(a.ok);
	assert.deepEqual(r.desk.flagsOf(SESSION), {});
	r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
	assert.deepEqual(r.desk.flagsOf(SESSION), { tainted: true }, "still going: not known to be clean");
	// The sweep credits the reply first, which used to skip the marks; then the run ends having read the web.
	r.replyFrom(a.thread, "Answer.");
	r.emit("run.finished", "chief", "R1", { status: "succeeded", tainted: true, browsed: true });
	assert.deepEqual(r.desk.flagsOf(SESSION), { tainted: true, browsed: true });
	r.desk.ask(SESSION, "next");
	assert.deepEqual(r.asks[1].opts, { session: SESSION, thread: a.thread, tainted: true, browsed: true });
	assert.deepEqual(r.desk.flagsOf("v_other"), {}, "only that session");
	// A clean run leaves nothing; an end with no flags at all counts as tainted.
	const c = r.desk.ask("v_clean", "y");
	assert.ok(c.ok);
	r.emit("run.started", "chief", "R2", { triggers: ["message"], consumed: [c.id] });
	r.emit("run.finished", "chief", "R2", { status: "succeeded", tainted: false, browsed: false });
	assert.deepEqual(r.desk.flagsOf("v_clean"), {});
	const d = r.desk.ask("v_unknown", "z");
	assert.ok(d.ok);
	r.emit("run.started", "chief", "R3", { triggers: ["message"], consumed: [d.id] });
	r.emit("run.finished", "chief", "R3", { status: "succeeded" });
	assert.deepEqual(r.desk.flagsOf("v_unknown"), { tainted: true });
});

test("a run a card's outcome woke, and a reply read back to the model, mark the session too", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "x");
	assert.ok(a.ok);
	r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
	r.emit("approval.added", "chief", "R1", { id: "c1", kind: "mcp" });
	r.emit("run.finished", "chief", "R1", { status: "succeeded", tainted: false, browsed: false });
	assert.deepEqual(r.desk.flagsOf(SESSION), {});
	// The follow-up run reads the web and writes the answer.
	r.emit("run.started", "chief", "R2", { triggers: ["message"], consumed: [r.outcome(a.thread)] });
	r.replyFrom(a.thread, "From the web.");
	r.emit("run.finished", "chief", "R2", { status: "succeeded", tainted: true, browsed: true });
	assert.deepEqual(r.desk.flagsOf(SESSION), { tainted: true, browsed: true });
	// Another session that reads the same reply through check_tasks takes it on, before and after the run's end is known.
	const s = r.desk.waiting().find((x) => x.kind === "reply")!;
	assert.equal(s.tainted, true);
	assert.equal(s.browsed, true);
	r.desk.read("v_reader", s);
	assert.deepEqual(r.desk.flagsOf("v_reader"), { tainted: true, browsed: true });
	r.desk.forget("v_reader");
	assert.deepEqual(r.desk.flagsOf("v_reader"), {});
	const clean = { ...s, tainted: false, browsed: false };
	r.desk.read("v_clean", clean);
	assert.deepEqual(r.desk.flagsOf("v_clean"), {});
});

test("two requests in one thread: each reply goes to the request whose run wrote it, and a run that wrote back is not 'silent'", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "first");
	const b = r.desk.ask(SESSION, "second");
	assert.ok(a.ok && b.ok);
	assert.equal(a.thread, b.thread);
	r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
	const first = r.replyFrom(a.thread, "Answer to first.\n\nmore");
	r.emit("run.finished", "chief", "R1", { status: "succeeded", tainted: false, browsed: false });
	assert.deepEqual(r.desk.waiting().map((s) => [s.ask === a.id ? "a" : "b", s.kind, s.text]), [["a", "reply", "Answer to first."]], "no false 'finished without writing back'");
	assert.equal(r.desk.openCount(), 1, "the second is still open");
	r.emit("run.started", "chief", "R2", { triggers: ["message"], consumed: [b.id] });
	const second = r.replyFrom(a.thread, "Answer to second.");
	r.emit("run.finished", "chief", "R2", { status: "failed", tainted: false, browsed: false });
	assert.deepEqual(r.desk.waiting().map((s) => [s.id === first ? "a" : s.id === second ? "b" : "end", s.ask === a.id ? "a" : "b"]), [["a", "a"], ["b", "b"]]);
	assert.equal(r.desk.openCount(), 0);
});

test("a reply the run wrote before the sweep saw it is credited to its own request, not to the newest in the thread", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "first");
	const b = r.desk.ask(SESSION, "second");
	assert.ok(a.ok && b.ok);
	r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
	const id = ulid();
	r.house.write({ id, from: "chief", to: r.owner, thread: a.thread, hop: 1, created: new Date().toISOString(), kind: "message" }, "Four.");
	r.emit("run.finished", "chief", "R1", { status: "succeeded", tainted: false, browsed: false });
	assert.deepEqual(r.desk.waiting().map((s) => [s.ask === a.id ? "a" : "b", s.kind]), [["a", "reply"]]);
	assert.equal(r.desk.openCount(), 1);
});

test("a follow-up answered in the request's own message id, which the model took for the thread, is still its answer, by the sweep and by the scan at the run's end", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "first");
	const b = r.desk.ask(SESSION, "follow-up");
	assert.ok(a.ok && b.ok);
	assert.notEqual(b.id, b.thread);
	r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
	r.replyFrom(a.thread, "First.");
	r.emit("run.finished", "chief", "R1", { status: "succeeded", tainted: false, browsed: false });
	r.emit("run.started", "chief", "R2", { triggers: ["message"], consumed: [b.id] });
	const id = ulid();
	r.house.write({ id, from: "chief", to: r.owner, thread: b.id, hop: 1, created: new Date().toISOString(), kind: "message" }, "Second.");
	r.emit("run.finished", "chief", "R2", { status: "succeeded", tainted: false, browsed: false });
	assert.deepEqual(r.desk.waiting().map((s) => [s.kind, s.text]), [["reply", "First."], ["reply", "Second."]], "no false 'finished without writing back'");
	assert.equal(r.desk.openCount(), 0);
	const c = r.desk.ask(SESSION, "third");
	assert.ok(c.ok);
	r.emit("run.started", "chief", "R3", { triggers: ["message"], consumed: [c.id] });
	r.replyFrom(c.id, "Third.");
	assert.deepEqual(r.desk.waiting().map((s) => s.text).at(-1), "Third.", "by the sweep too");
});

test("a run that answers the owner's typed message, or a schedule, in the request's thread is not the request's answer, even while it waits on a card", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "x");
	assert.ok(a.ok);
	r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
	r.emit("approval.added", "chief", "R1", { id: "c1", kind: "mcp" });
	r.emit("run.finished", "chief", "R1", { status: "succeeded", tainted: false, browsed: false });
	assert.deepEqual(r.desk.waiting().map((s) => s.kind), ["card"]);
	// The owner types "Reply to this" in the chat: a message of his in the thread, and a run for it, which answers in the thread.
	const typedId = ulid();
	r.house.write({ id: typedId, from: r.owner, to: "chief", thread: a.thread, hop: 0, created: new Date().toISOString(), kind: "message" }, "Why?");
	r.emit("run.started", "chief", "R2", { triggers: ["alex"], consumed: [typedId] });
	const reply = ulid();
	r.house.write({ id: reply, from: "chief", to: r.owner, thread: a.thread, hop: 1, created: new Date().toISOString(), kind: "message" }, "Because.");
	r.emit("message.created", r.owner, null, { id: reply, from: "chief", to: r.owner, thread: a.thread });
	r.emit("run.finished", "chief", "R2", { status: "succeeded", tainted: false, browsed: false });
	// A schedule run does the same.
	r.emit("run.started", "chief", "R3", { triggers: ["cron"], consumed: [] });
	const sched = ulid();
	r.house.write({ id: sched, from: "chief", to: r.owner, thread: a.thread, hop: 1, created: new Date().toISOString(), kind: "message" }, "Daily.");
	r.emit("message.created", r.owner, null, { id: sched, from: "chief", to: r.owner, thread: a.thread });
	r.emit("run.finished", "chief", "R3", { status: "succeeded", tainted: false, browsed: false });
	assert.deepEqual(r.desk.waiting().map((s) => s.kind), ["card"], "neither was spoken");
	assert.equal(r.desk.openCount(), 1, "the request is still waiting on its card");
});

test("an old message of the persona in the thread, unseen until a later request's run ends, is not that request's answer; what the scan finds carries its run's flags", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "first");
	assert.ok(a.ok);
	const old = ulid(1_000);
	r.house.write({ id: old, from: "chief", to: r.owner, thread: a.thread, hop: 1, created: new Date(Date.now() - 3_600_000).toISOString(), kind: "message" }, "An old reply to something typed.");
	r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
	r.emit("run.finished", "chief", "R1", { status: "succeeded", tainted: false, browsed: false });
	assert.deepEqual(r.desk.waiting().map((s) => s.kind), ["silent"], "the old message is not an answer");
	// A reply this run wrote, found by the scan, is flagged by the run that ended.
	const b = r.desk.ask(SESSION, "second");
	assert.ok(b.ok);
	r.emit("run.started", "chief", "R2", { triggers: ["message"], consumed: [b.id] });
	const id = ulid();
	r.house.write({ id, from: "chief", to: r.owner, thread: a.thread, hop: 1, created: new Date().toISOString(), kind: "message" }, "Fresh.");
	r.emit("run.finished", "chief", "R2", { status: "succeeded", tainted: true, browsed: true });
	const s = r.desk.waiting().find((x) => x.id === id)!;
	assert.deepEqual([s.tainted, s.browsed], [true, true]);
	const c = r.desk.ask(SESSION, "third");
	assert.ok(c.ok);
	r.emit("run.started", "chief", "R3", { triggers: ["message"], consumed: [c.id] });
	const id3 = ulid();
	r.house.write({ id: id3, from: "chief", to: r.owner, thread: a.thread, hop: 1, created: new Date().toISOString(), kind: "message" }, "Clean.");
	r.emit("run.finished", "chief", "R3", { status: "succeeded", tainted: false, browsed: false });
	const t = r.desk.waiting().find((x) => x.id === id3)!;
	assert.deepEqual([t.tainted, t.browsed], [false, false], "a clean run's reply is clean once it ended");
});

// ---- a request the persona hands to another persona ----

type Rig = ReturnType<typeof rig>;
/** The persona's message to another persona, as bots_send writes it: stamped with the run, in that persona's inbox, and announced at once with that run. */
function handOff(r: Rig, to = "ops", opts: { done?: boolean; run?: string } = {}) {
	const id = ulid();
	const run = opts.run ?? "R1";
	r.house.write({ id, from: "chief", to, thread: id, hop: 1, created: new Date().toISOString(), kind: "message", run }, "Can you check the weather in Cary?");
	r.emit("message.created", to, null, { id, from: "chief", to, thread: id, kind: "message", run });
	if (opts.done) {
		fs.mkdirSync(path.join(r.house.inbox(to), "done"), { recursive: true });
		fs.renameSync(path.join(r.house.inbox(to), `${id}.md`), path.join(r.house.inbox(to), "done", `${id}.md`));
	}
	return id;
}
/** The other persona's answer to chief, in the hand-off's thread. */
function answerBack(r: Rig, thread: string, from = "ops") {
	const id = ulid();
	r.house.write({ id, from, to: "chief", thread, hop: 2, created: new Date().toISOString(), kind: "message" }, "Sixty-one degrees.");
	r.emit("message.created", "chief", null, { id, from, to: "chief", thread, kind: "message" });
	return id;
}
/** What the desk holds to say: the answers that wait, and the hand-off notes. */
const kinds = (r: Rig) => [...r.desk.waiting(), ...r.desk.notes()].map((s) => [s.kind, s.text]);

for (const done of [false, true]) {
	test(`the live sequence: a run that handed the request to another persona stays open with one note, and the answer that comes back in its second run is spoken${done ? " (the recipient had already moved the message to done/)" : ""}`, async () => {
		const r = rig();
		const a = r.desk.ask(SESSION, "what is the weather like in Cary");
		assert.ok(a.ok);
		r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
		const sent = handOff(r, "ops", { done });
		// As live: the run ends before the sweep announces the message to ops.
		r.emit("run.finished", "chief", "R1", { status: "succeeded", tainted: true, browsed: false });
		assert.deepEqual(kinds(r), [["handoff", "Chief asked ops and will answer here."]], "not 'finished without writing back'");
		assert.equal(r.desk.openCount(), 1, "still counted as open");
		r.emit("run.finished", "chief", "R1", { status: "succeeded" });
		assert.deepEqual([r.desk.waiting().length, r.desk.notes().length], [0, 1], "one note, however often the end is seen, and it is not an answer that waits");
		assert.equal(await r.desk.deliver(r.desk.notes()[0].id, async () => true), "played");
		// ops answers in the hand-off's thread; chief's second run takes it in and writes to the owner in the request's thread.
		const back = answerBack(r, sent);
		r.emit("run.started", "chief", "R2", { triggers: ["message"], consumed: [back] });
		const id = r.replyFrom(a.thread, "It is about sixty-one degrees in Cary.");
		r.emit("run.finished", "chief", "R2", { status: "succeeded", tainted: true, browsed: false });
		assert.deepEqual(r.desk.waiting().map((s) => [s.id, s.kind, s.text]), [[id, "reply", "It is about sixty-one degrees in Cary."]]);
		assert.equal(r.desk.openCount(), 0, "the answer closes it");
		assert.equal(r.desk.waiting()[0].tainted, true);
	});
}

test("a run linked by a hand-off writes to the owner in a thread of its own, and that is the answer; an unrelated run of the same persona is not credited", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "x");
	assert.ok(a.ok);
	r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
	const sent = handOff(r);
	r.emit("run.finished", "chief", "R1", { status: "succeeded", tainted: false, browsed: false });
	// A run of chief that took in something else writes in the request's thread: not an answer.
	const other = ulid();
	r.house.write({ id: other, from: "ops", to: "chief", thread: other, hop: 0, created: new Date().toISOString(), kind: "message" }, "Unrelated.");
	r.emit("run.started", "chief", "R9", { triggers: ["message"], consumed: [other] });
	const stray = ulid();
	r.house.write({ id: stray, from: "chief", to: r.owner, thread: a.thread, hop: 1, created: new Date().toISOString(), kind: "message" }, "Stray.");
	r.emit("message.created", r.owner, null, { id: stray, from: "chief", to: r.owner, thread: a.thread });
	r.emit("run.finished", "chief", "R9", { status: "succeeded", tainted: false, browsed: false });
	assert.deepEqual(kinds(r), [["handoff", "Chief asked ops and will answer here."]], "the stray message was not spoken and R9 did not close the request");
	assert.equal(r.desk.openCount(), 1);
	// The linked run answers in a fresh thread.
	r.emit("run.started", "chief", "R2", { triggers: ["message"], consumed: [answerBack(r, sent)] });
	const fresh = ulid();
	r.house.write({ id: fresh, from: "chief", to: r.owner, thread: fresh, hop: 3, created: new Date().toISOString(), kind: "message" }, "Sunny.");
	r.emit("message.created", r.owner, null, { id: fresh, from: "chief", to: r.owner, thread: fresh });
	assert.deepEqual(kinds(r), [["reply", "Sunny."]], "the hand-off's note was dropped before it was spoken, and the answer is credited whatever its thread");
	assert.equal(r.desk.openCount(), 0);
});

test("a linked run that ends in a card, fails or stays silent gives that verdict, and its card counts", () => {
	for (const [how, want] of [["card", ["card", "Chief needs your OK on a card."]], ["failed", ["failed", "Chief could not finish that. It's in the chat."]], ["silent", ["silent", "Chief finished without writing back. It's in the chat."]]] as const) {
		const r = rig();
		const a = r.desk.ask(SESSION, "x");
		assert.ok(a.ok);
		r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
		const sent = handOff(r);
		r.emit("run.finished", "chief", "R1", { status: "succeeded", tainted: false, browsed: false });
		r.emit("run.started", "chief", "R2", { triggers: ["message"], consumed: [answerBack(r, sent)] });
		if (how === "card") r.emit("approval.added", "chief", "R2", { id: "c1", kind: "mcp" });
		r.emit("run.finished", "chief", "R2", { status: how === "failed" ? "failed" : "succeeded", tainted: false, browsed: false });
		assert.deepEqual(kinds(r), [want], how);
		assert.equal(r.desk.openCount(), how === "card" ? 1 : 0, how);
	}
});

test("a hand-off nobody answers expires like any request, and two messages to one persona are one note", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "x");
	assert.ok(a.ok);
	r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
	handOff(r, "ops");
	const again = ulid();
	r.house.write({ id: again, from: "chief", to: "ops", thread: "t2", hop: 1, created: new Date().toISOString(), kind: "message", run: "R1" }, "again");
	r.emit("message.created", "ops", null, { id: again, from: "chief", to: "ops", thread: "t2", kind: "message", run: "R1" });
	r.emit("run.finished", "chief", "R1", { status: "succeeded", tainted: false, browsed: false });
	assert.deepEqual(kinds(r), [["handoff", "Chief asked ops and will answer here."]], "one recipient once");
	assert.equal(r.desk.openCount(), 1);
	r.advance(OPEN_MS + 1);
	assert.equal(r.desk.openCount(), 0);
});

test("a run.finished seen twice says nothing twice, and a card is not turned into 'could not finish'", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "x");
	assert.ok(a.ok);
	r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
	r.emit("approval.added", "chief", "R1", { id: "c1", kind: "mcp" });
	r.emit("run.finished", "chief", "R1", { status: "succeeded", tainted: false, browsed: false });
	r.emit("run.finished", "chief", "R1", { status: "failed" });
	assert.deepEqual(r.desk.waiting().map((s) => s.kind), ["card"]);
});

test("a throw in the desk's event handler or in the request write is logged and not thrown at the caller", () => {
	const r = rig({ ask: () => { throw new Error("disk full"); } });
	assert.deepEqual(r.desk.ask(SESSION, "x"), { ok: false, said: "I could not ask Chief." });
	assert.ok(r.logs.some((l) => /could not be written: disk full/.test(l)));
	const s = rig({ messages: () => { throw new Error("unreadable"); } });
	assert.doesNotThrow(() => s.emit("run.finished", "chief", "R1", { status: "succeeded" }));
});

test("an answer leaves the list only when the page says it played; speech that fails or a page that never says leaves it, and nothing sticks", async () => {
	let fail = true;
	const r = rig({ playMs: 50, speak: async (t) => (fail ? Promise.reject(new VoiceError("timeout", "slow")) : new Uint8Array(t.length)) });
	const a = r.desk.ask(SESSION, "x");
	assert.ok(a.ok);
	const id = r.replyFrom(a.thread, "Four.");
	assert.equal(await r.desk.deliver(id, async () => true), "speech-failed");
	assert.equal(r.desk.waiting().length, 1);
	fail = false;
	assert.equal(await r.desk.deliver(id, async () => false), "not-played", "the page could not play it");
	assert.equal(r.desk.waiting().length, 1);
	assert.equal(await r.desk.deliver(id, () => new Promise(() => {})), "not-played", "the page never says");
	assert.equal(await r.desk.deliver(id, async () => { throw new Error("socket closed"); }), "not-played");
	assert.equal(r.desk.waiting().length, 1, "still waiting, and not stuck");
	let during = "";
	const slow = r.desk.deliver(id, async (pcm) => {
		during = await r.desk.deliver(id, async () => true);
		assert.equal(pcm.length, 5);
		return true;
	});
	assert.equal(await slow, "played");
	assert.equal(during, "busy", "one at a time");
	assert.equal(r.desk.waiting().length, 0);
	assert.equal(await r.desk.deliver(id, async () => true), "gone");
});

test("onWaiting is told of each answer, and not after stop", () => {
	const r = rig();
	let n = 0;
	r.desk.onWaiting(() => n++);
	const a = r.desk.ask(SESSION, "x");
	assert.ok(a.ok);
	r.replyFrom(a.thread, "One.");
	assert.equal(n, 1);
	r.desk.stop();
	r.replyFrom(a.thread, "Two.");
	assert.equal(n, 1);
});

// ---- the whole loop over a runtime: typed ask, run, reply, speech ----

const sender = (text: string) => (async (ctx: Ctx) =>
	ctx.messages.at(-1)?.role === "user" ? fauxAssistantMessage([fauxToolCall("bots_send", { to: "alex", text })], { stopReason: "toolUse" }) : fauxAssistantMessage([fauxText("Told him.")])) as FauxResponseFactory;

async function loop(steps: FauxResponseFactory[], others: Record<string, string> = {}) {
	const speech = await speechServer(speaks(480));
	const house = makeHouse({ chief: persona("Chief."), ...others });
	const t = await openRuntime(house, steps);
	const desk = new VoiceDesk({
		...deskReads(house),
		persona: "chief",
		subscribe: (fn) => t.rt.bus.subscribe(fn),
		ask: (p, asked, opts) => t.rt.voiceAsk(p, asked, opts),
		name: t.rt.displayName,
		speak: (text) => speechPcm({ id: "voice-model", baseUrl: speech.base }, text),
		now: () => Date.now(),
		log: () => {},
	});
	desk.start();
	t.rt.start();
	const done = async () => {
		desk.stop();
		await t.rt.close();
		await speech.close();
	};
	return { ...t, house, desk, speech, done };
}

test("a typed ask reaches the persona as a voice message, and its reply comes back as speech", async () => {
	const l = await loop(Array.from({ length: 6 }, () => sender("It is four. Two plus two makes four.\n\nHere is the long version.")));
	try {
		const a = l.desk.ask(SESSION, "ask chief what two plus two is");
		assert.ok(a.ok);
		const [m] = delivered(l.house, "chief");
		assert.deepEqual([m.meta.from, m.meta.kind, m.meta.thread, m.meta.id], ["bots", "voice", a.thread, a.id]);
		assert.deepEqual(m.meta.voice, { session: SESSION, asked: "ask chief what two plus two is" });
		await until(() => l.desk.waiting().length > 0, 10_000, "the spoken answer");
		const [s] = l.desk.waiting();
		assert.deepEqual([s.kind, s.persona, s.ask, s.text], ["reply", "chief", a.id, "It is four. Two plus two makes four."]);
		let heard = 0;
		assert.equal(await l.desk.deliver(s.id, async (pcm) => ((heard = pcm.length), true)), "played");
		assert.equal(heard, 960, "the fake server's 480 samples");
		assert.deepEqual(JSON.parse(l.speech.seen[0].body), { model: "voice-model", input: "It is four. Two plus two makes four." });
		assert.equal(l.desk.waiting().length, 0);
		// A follow-up goes in the same thread, and the persona's reply to it is spoken too.
		const b = l.desk.ask(SESSION, "and times three");
		assert.ok(b.ok);
		assert.equal(b.thread, a.thread);
		await until(() => l.desk.waiting().length > 0, 10_000, "the second answer");
		assert.equal(l.desk.waiting()[0].kind, "reply");
	} finally {
		await l.done();
	}
});

test("a persona that hands the request to another with bots_send stamps the message with its run and announces it at once: the note is made when the run ends, whichever of the sweep and the end comes first", async () => {
	const handoff = (async (ctx: Ctx) =>
		ctx.messages.at(-1)?.role === "user" ? fauxAssistantMessage([fauxToolCall("bots_send", { to: "ops", text: "What is the weather in Cary?" })], { stopReason: "toolUse" }) : fauxAssistantMessage([fauxText("Asked.")])) as FauxResponseFactory;
	const l = await loop([handoff, handoff, async () => fauxAssistantMessage([fauxText("Nothing to say.")])], { ops: persona("Ops.") });
	try {
		const events: { run: string | null; data: Record<string, unknown> }[] = [];
		l.rt.bus.subscribe((e) => e.type === "message.created" && e.persona === "ops" && events.push({ run: e.run, data: e.data as Record<string, unknown> }));
		const chiefRuns: string[] = [];
		l.rt.bus.subscribe((e) => e.type === "run.started" && e.persona === "chief" && e.run && chiefRuns.push(e.run));
		const told: string[] = [];
		l.desk.onNote((s) => told.push(s.text));
		const a = l.desk.ask(SESSION, "what is the weather like in Cary");
		assert.ok(a.ok);
		await until(() => told.length > 0, 10_000, "the hand-off note");
		assert.deepEqual(told, ["chief asked ops and will answer here."]);
		const sent = events.find((e) => e.data.from === "chief");
		assert.ok(sent, "bots_send announced the message");
		assert.ok(chiefRuns.length >= 1 && chiefRuns.includes(String(sent.data.run)), `stamped with the run that sent it (${String(sent.data.run)} of ${chiefRuns})`);
		assert.equal(findMessage(l.house, "ops", String(sent.data.id))?.meta.run, sent.data.run, "and the file says so, in the inbox or in done/");
		assert.deepEqual(l.desk.waiting(), [], "no answer waits");
	} finally {
		await l.done();
	}
});

test("a persona that ends without writing back is told in speech, and one whose run fails too", async () => {
	const silent = await loop([async () => fauxAssistantMessage([fauxText("Nothing to send.")])]);
	try {
		assert.ok(silent.desk.ask(SESSION, "x").ok);
		await until(() => silent.desk.waiting().length > 0, 10_000, "the verdict");
		assert.deepEqual(silent.desk.waiting().map((s) => [s.kind, s.text]), [["silent", "chief finished without writing back. It's in the chat."]]);
	} finally {
		await silent.done();
	}
	const broken = await loop([async () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "boom" })]);
	try {
		assert.ok(broken.desk.ask(SESSION, "x").ok);
		await until(() => broken.desk.waiting().length > 0, 10_000, "the verdict");
		assert.deepEqual(broken.desk.waiting().map((s) => s.kind), ["failed"]);
	} finally {
		await broken.done();
	}
});

test("a persona whose run makes a card is told in speech that the card waits, and the reply after the owner's OK is spoken in the same thread", async () => {
	let first = true;
	const model: FauxResponseFactory = async (ctx) => {
		const last = ctx.messages.at(-1);
		if (last?.role !== "user") return fauxAssistantMessage([fauxText("ok")]);
		if (JSON.stringify(last).includes("spoke this to a voice model") && first) {
			first = false;
			return fauxAssistantMessage([fauxToolCall("bots_about_propose", { line: "The owner likes tea.", why: "They said so." })], { stopReason: "toolUse" });
		}
		return fauxAssistantMessage([fauxToolCall("bots_send", { to: "alex", text: "Added it to the profile." })], { stopReason: "toolUse" });
	};
	const l = await loop(Array.from({ length: 8 }, () => model));
	try {
		const a = l.desk.ask(SESSION, "remember that I like tea");
		assert.ok(a.ok);
		await until(() => l.desk.waiting().some((s) => s.kind === "card"), 10_000, "the card verdict");
		assert.equal(l.desk.waiting()[0].text, "chief needs your OK on a card.");
		const { readPendingAbout } = await import("../src/about.ts");
		const card = readPendingAbout(l.house)[0];
		assert.equal((await l.rt.answerApproval(card.id, { decision: "once", hash: card.hash })).status, 200);
		await until(() => l.desk.waiting().some((s) => s.kind === "reply"), 15_000, "the reply after the card");
		assert.equal(l.desk.waiting().find((s) => s.kind === "reply")?.text, "Added it to the profile.");
	} finally {
		await l.done();
	}
});

test("voiceAsk refuses a persona the house lacks, an empty request and a bad id, redacts and clips, and writes nothing", async () => {
	const house = makeHouse({ chief: persona("Chief.") });
	const { rt } = await openRuntime(house, []);
	assert.deepEqual(rt.voiceAsk("ghost", "x", { session: SESSION }), { ok: false, error: "ghost is not a persona of this house" });
	assert.deepEqual(rt.voiceAsk("chief", "  \n ", { session: SESSION }), { ok: false, error: "the request is empty" });
	assert.deepEqual(rt.voiceAsk("chief", "x", { session: "bad id" }), { ok: false, error: "bad session or thread id" });
	assert.deepEqual(rt.voiceAsk("chief", "x", { session: SESSION, thread: "../x" }), { ok: false, error: "bad session or thread id" });
	assert.equal(fs.readdirSync(house.inbox("chief")).filter((n) => n.endsWith(".md")).length, 0);
	const ok = rt.voiceAsk("chief", `a‮b ${"y".repeat(2000)}`, { session: SESSION, tainted: true });
	assert.ok(ok.ok);
	const [m] = delivered(house, "chief");
	assert.equal((m.meta.voice as { asked: string }).asked.slice(0, 6), "a b yy", JSON.stringify(m.meta));
	assert.ok([...(m.meta.voice as { asked: string }).asked].length === 1001, "clipped at 1000 and the ellipsis");
	assert.equal((m.meta.voice as { tainted?: boolean }).tainted, true);
	await rt.close();
});

// ---- the life of a hand-off: found by the run that sent it, linked while its answer is awaited, noted once ----

const toOwner = (r: Rig, thread: string, body: string, hop = 3) => {
	const id = ulid();
	r.house.write({ id, from: "chief", to: r.owner, thread, hop, created: new Date().toISOString(), kind: "message" }, body);
	r.emit("message.created", r.owner, null, { id, from: "chief", to: r.owner, thread, kind: "message" });
	return id;
};
const OK = { status: "succeeded", tainted: false, browsed: false };

test("a run that tells the owner it asked, and hands off, does not lose the real answer: the request stays linkable though it already has a reply", () => {
	const r = rig();
	const told: string[] = [];
	r.desk.onNote((s) => told.push(s.text));
	const a = r.desk.ask(SESSION, "weather in Cary");
	assert.ok(a.ok);
	r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
	const sent = handOff(r);
	toOwner(r, a.thread, "I've asked Ops, back soon.", 1);
	r.emit("run.finished", "chief", "R1", OK);
	r.emit("run.started", "chief", "R2", { triggers: ["message"], consumed: [answerBack(r, sent)] });
	toOwner(r, ulid(), "Sixty-one degrees.");
	r.emit("run.finished", "chief", "R2", OK);
	assert.deepEqual(r.desk.waiting().map((s) => s.text), ["I've asked Ops, back soon.", "Sixty-one degrees."], "the interim words and the real answer");
	assert.deepEqual(told, [], "the request already has the persona's words, so no hand-off note is made");
	assert.deepEqual(r.desk.notes(), []);
});

test("a linked run that writes the answer and then fails is not voiced as a failure after it; one that fails with no words still is", () => {
	for (const words of [true, false]) {
		const r = rig();
		const a = r.desk.ask(SESSION, "weather in Cary");
		assert.ok(a.ok);
		r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
		const sent = handOff(r);
		toOwner(r, a.thread, "I've asked Ops, back soon.", 1);
		r.emit("run.finished", "chief", "R1", OK);
		r.emit("run.started", "chief", "R2", { triggers: ["message"], consumed: [answerBack(r, sent)] });
		if (words) toOwner(r, ulid(), "Sixty-one degrees.");
		r.emit("run.finished", "chief", "R2", { ...OK, status: "failed" });
		const said = r.desk.waiting().map((s) => s.text);
		if (words) assert.deepEqual(said, ["I've asked Ops, back soon.", "Sixty-one degrees."], "the answer, and nothing after it");
		else assert.deepEqual(said, ["I've asked Ops, back soon.", "Chief could not finish that. It's in the chat."], "the real answer never came");
		assert.equal(r.desk.openCount(), 0);
	}
});

test("a run that makes a card and hands off still awaits the recipient: its plain reply links the next run and its answer is spoken", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "weather in Cary");
	assert.ok(a.ok);
	r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
	const sent = handOff(r);
	r.emit("approval.added", "chief", "R1", { id: "c1", kind: "mcp" });
	r.emit("run.finished", "chief", "R1", OK);
	assert.deepEqual(r.desk.waiting().map((s) => s.kind), ["card"]);
	r.emit("run.started", "chief", "R2", { triggers: ["message"], consumed: [answerBack(r, sent)] });
	toOwner(r, ulid(), "Sixty-one degrees.");
	r.emit("run.finished", "chief", "R2", OK);
	assert.deepEqual(r.desk.waiting().map((s) => [s.kind, s.text]), [["card", "Chief needs your OK on a card."], ["reply", "Sixty-one degrees."]]);
});

test("a linked run that hands off again, then is answered, makes no second note", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "weather");
	assert.ok(a.ok);
	r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
	const s1 = handOff(r);
	r.emit("run.finished", "chief", "R1", OK);
	r.emit("run.started", "chief", "R2", { triggers: ["message"], consumed: [answerBack(r, s1)] });
	const s2 = handOff(r, "ops", { run: "R2" });
	r.emit("run.finished", "chief", "R2", OK);
	assert.equal(r.desk.notes().length, 1, "one note for the request, not one for each run that handed off");
	assert.equal(r.desk.openCount(), 1);
	r.emit("run.started", "chief", "R3", { triggers: ["message"], consumed: [answerBack(r, s2)] });
	toOwner(r, ulid(), "Sixty-one degrees.");
	r.emit("run.finished", "chief", "R3", OK);
	assert.deepEqual(kinds(r), [["reply", "Sixty-one degrees."]]);
	assert.equal(r.desk.openCount(), 0);
});

test("one run that took two requests and handed off: each reply goes to the request whose thread it is in, and neither gets a false 'finished without writing back'", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "weather");
	const b = r.desk.ask("v_01JDZK8Q2M0000000000000001", "news");
	assert.ok(a.ok && b.ok);
	r.emit("run.started", "chief", "R1", { consumed: [a.id, b.id] });
	const h = handOff(r);
	r.emit("run.finished", "chief", "R1", OK);
	assert.equal(r.desk.notes().length, 2, "a note for each request");
	r.emit("run.started", "chief", "R2", { consumed: [answerBack(r, h)] });
	toOwner(r, b.thread, "Here is the news.");
	toOwner(r, a.thread, "It's 61F.");
	r.emit("run.finished", "chief", "R2", OK);
	assert.deepEqual(r.desk.waiting().map((s) => [s.ask === a.id ? "A" : "B", s.kind, s.text]), [["B", "reply", "Here is the news."], ["A", "reply", "It's 61F."]]);
	assert.equal(r.desk.openCount(), 0);
});

test("a run linked by a hand-off is credited with its first message to the owner only", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "x");
	assert.ok(a.ok);
	r.emit("run.started", "chief", "R1", { consumed: [a.id] });
	const h = handOff(r);
	r.emit("run.finished", "chief", "R1", OK);
	r.emit("run.started", "chief", "R2", { consumed: [answerBack(r, h)] });
	toOwner(r, ulid(), "The answer.");
	toOwner(r, ulid(), "Something else I wanted to say.");
	r.emit("run.finished", "chief", "R2", OK);
	assert.deepEqual(r.desk.waiting().map((s) => s.text), ["The answer."]);
});

test("a message an unrelated run sent to another persona just before this run started is not this run's hand-off, nor is one with no run on it", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "x");
	assert.ok(a.ok);
	r.emit("run.started", "chief", "R0", { consumed: ["unrelated"] });
	handOff(r, "ops", { run: "R0" });
	r.emit("run.finished", "chief", "R0", OK);
	const rerouted = ulid();
	r.house.write({ id: rerouted, from: "chief", to: "ops", thread: rerouted, hop: 0, created: new Date().toISOString(), kind: "message" }, "turned around at the hop limit");
	r.emit("message.created", "ops", null, { id: rerouted, from: "chief", to: "ops", thread: rerouted, kind: "message" });
	r.emit("run.started", "chief", "R1", { consumed: [a.id] });
	r.emit("run.finished", "chief", "R1", OK);
	assert.deepEqual(kinds(r), [["silent", "Chief finished without writing back. It's in the chat."]]);
});

test("after the answer, a later message in the hand-off's thread links no run, and a message in it from a persona the request was not handed to never does", async () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "weather");
	assert.ok(a.ok);
	r.emit("run.started", "chief", "R1", { consumed: [a.id] });
	const sent = handOff(r);
	r.emit("run.finished", "chief", "R1", OK);
	// While it is awaited, a third persona writes in the thread: not the one asked.
	const stray = answerBack(r, sent, "scout");
	r.emit("run.started", "chief", "R8", { consumed: [stray] });
	toOwner(r, ulid(), "Nothing to do with it.");
	r.emit("run.finished", "chief", "R8", OK);
	assert.deepEqual(r.desk.waiting(), [], "R8 was not linked");
	r.emit("run.started", "chief", "R2", { consumed: [answerBack(r, sent)] });
	toOwner(r, a.thread, "Sixty-one.");
	r.emit("run.finished", "chief", "R2", OK);
	for (const s of r.desk.waiting()) await r.desk.deliver(s.id, async () => true);
	r.advance(60 * 60_000);
	// An hour later ops writes in that thread about something else: the request is long done.
	r.emit("run.started", "chief", "R3", { consumed: [answerBack(r, sent)] });
	toOwner(r, ulid(), "Something else entirely.");
	r.emit("run.finished", "chief", "R3", OK);
	assert.deepEqual(r.desk.waiting(), []);
});

test("a hand-off nobody answers stops linking at the request's expiry", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "x");
	assert.ok(a.ok);
	r.emit("run.started", "chief", "R1", { consumed: [a.id] });
	const sent = handOff(r);
	toOwner(r, a.thread, "Asking Ops.", 1);
	r.emit("run.finished", "chief", "R1", OK);
	r.advance(OPEN_MS + 1);
	assert.equal(r.desk.openCount(), 0);
	r.emit("run.started", "chief", "R2", { consumed: [answerBack(r, sent)] });
	toOwner(r, ulid(), "Late.");
	assert.deepEqual(r.desk.waiting().map((s) => s.text), ["Asking Ops."], "the late run was not linked");
});

test("what a persona read that a run took in from another persona is not known: the answer counts as read outside text, and so does the session after it", () => {
	const r = rig();
	const a = r.desk.ask(SESSION, "weather");
	assert.ok(a.ok);
	r.emit("run.started", "chief", "R1", { triggers: ["message"], consumed: [a.id] });
	const sent = handOff(r);
	r.emit("run.finished", "chief", "R1", OK);
	r.emit("run.started", "ops", "N1", { triggers: ["message"], consumed: [sent] });
	const back = answerBack(r, sent);
	r.emit("run.finished", "ops", "N1", { status: "succeeded", tainted: true, browsed: true });
	r.emit("run.started", "chief", "R2", { triggers: ["message"], consumed: [back] });
	toOwner(r, a.thread, "Per the web: sixty-one.");
	r.emit("run.finished", "chief", "R2", OK);
	const reply = r.desk.waiting()[0];
	assert.deepEqual([reply.tainted, reply.browsed], [true, false]);
	assert.equal(r.desk.flagsOf(SESSION).tainted, true);
});

test("a hand-off note is told to onNote, and is not an answer that waits; it is not counted, and dismissing it leaves nothing", async () => {
	const r = rig();
	const told: string[] = [];
	r.desk.onNote((s) => told.push(s.text));
	const a = r.desk.ask(SESSION, "x");
	assert.ok(a.ok);
	let waited = 0;
	r.desk.onWaiting(() => waited++);
	r.emit("run.started", "chief", "R1", { consumed: [a.id] });
	handOff(r);
	r.emit("run.finished", "chief", "R1", OK);
	assert.deepEqual(told, ["Chief asked ops and will answer here."]);
	assert.equal(waited, 0, "nothing joined the list of answers");
	assert.deepEqual(r.desk.waiting(), []);
	assert.equal(r.desk.openCount(), 1);
	r.desk.dismiss(r.desk.notes()[0].id);
	assert.deepEqual(r.desk.notes(), []);
});
