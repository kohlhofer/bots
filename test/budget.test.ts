// A run's context budget: the estimate, the stop and hard lines, a cut result and the record.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { budgetFor, compactionFor, LEGACY_BUDGET, maxTokensCeiling, PROMPT_FLOOR, RUN_HARD_TOKENS, RUN_STOP_TOKENS, roomAt, sessionDefault, STOPPED, stopFor } from "../src/budget.ts";
import { loadConfig } from "../src/config.ts";
import { parseModelBlock, resolveModel } from "../src/model.ts";
import { COMPACTION, type RuntimeOptions } from "../src/runtime.ts";
import { readClass } from "../src/clear.ts";
import { keptWork as kept, localDate, readDay } from "../src/records.ts";
import { delivered, makeHouse, message, openRuntime, persona, until } from "./helpers.ts";

const entry = (kind: string, model: unknown[]) => ({ kind, model }) as unknown as EntryRecord;

test("the stop and hard lines are the legacy window's", () => {
	assert.equal(RUN_STOP_TOKENS, 131_072);
	assert.equal(RUN_HARD_TOKENS, 131_072 + 16_384);
});

test("past stop only the tools that save work; past hard nothing", () => {
	assert.equal(stopFor("read_file", RUN_STOP_TOKENS - 1), undefined);
	assert.match(stopFor("read_file", RUN_STOP_TOKENS)!, /context is full\. Save what you have learned/);
	for (const t of ["bots_remember", "bots_send", "write_file", "recall"]) assert.equal(stopFor(t, RUN_STOP_TOKENS), undefined, t);
	assert.match(stopFor("bots_send", RUN_HARD_TOKENS)!, /nothing more fits/);
	assert.equal(roomAt(RUN_STOP_TOKENS - 10), 10);
	assert.equal(roomAt(RUN_STOP_TOKENS + 10), 16_384 - 10);
	assert.equal(roomAt(RUN_HARD_TOKENS + 1), 0);
});

// The faux provider measures its usage from the prompt: a long message is how a run gets a big context.
const run = async (house: ReturnType<typeof makeHouse>, promptChars: number, calls: [string, Record<string, unknown>][], extra: Partial<RuntimeOptions> = {}) => {
	let results: { name: string; text: string; details?: unknown }[] = [];
	message(house, "p", "x".repeat(promptChars));
	const { rt, logs } = await openRuntime(
		house,
		[
			async () => fauxAssistantMessage(calls.map(([n, a], i) => fauxToolCall(n, a as never, { id: `c${i}` })), { stopReason: "toolUse" }),
			async (ctx) => {
				const last = ctx.messages.findLastIndex((m) => m.role === "assistant");
				results = ctx.messages.slice(last + 1).filter((m) => m.role === "toolResult").map((m) => {
					const r = m as unknown as { toolName: string; content: { text?: string }[]; details?: unknown };
					return { name: r.toolName, text: r.content.map((c) => c.text ?? "").join(""), details: r.details };
				});
				return fauxAssistantMessage([fauxText("done")]);
			},
		],
		extra,
		fauxProvider({ models: [{ id: "big", contextWindow: 262_144, maxTokens: 32_768 }] }),
	);
	rt.start();
	await until(() => results.length > 0 && rt.active.size === 0, 10_000, "the run to end");
	await rt.close();
	return { results, logs, rec: readDay(house.runsDir(), localDate(Date.now())).find((r) => !r.triggers.includes("upkeep"))! };
};

test("a run past stop has gather tools blocked, save tools allowed, and the record says so", async () => {
	const house = makeHouse({ p: persona("P.") });
	const { results, rec, logs } = await run(house, (RUN_STOP_TOKENS + 1000) * 4, [
		["read_file", { path: "x.txt" }],
		["bots_remember", { note: "kept" }],
	]);
	assert.equal(logs.filter((l) => /^WARN p run \S+ starts with a context of \d+ tokens, at or past the stop line of 131072/.test(l)).length, 1, "a run that starts past the line says so once");
	assert.match(results[0].text, /Not run: this run's context is full/);
	assert.equal(results[1].text, "Saved to memory.");
	assert.equal(rec.context_stopped, true);
});

test("a result that would cross the stop line is cut to what is left, with details the record picks up", async () => {
	const house = makeHouse({ p: persona("P.") });
	fs.writeFileSync(path.join(house.root, "work", "big.txt"), "y".repeat(64 * 1024));
	// Far enough under the line that the file (a 64K-character read, about 16k tokens) does not fit either.
	const { results, rec, logs } = await run(house, (RUN_STOP_TOKENS - 5100) * 4, [["read_file", { path: "big.txt" }]]);
	assert.ok(!logs.some((l) => /stop line/.test(l)), "no warning for a run that starts under the line");
	assert.ok(results[0].text.length < 64_000, `kept ${results[0].text.length}`);
	const [cut] = rec.cut_results!;
	assert.match(results[0].text, new RegExp(`\\[cut: this run's context is nearly full; read less at a time\\. To read on, call read_file with the same path and from: ${cut.kept}\\]$`), "a read names the byte it stopped at");
	assert.equal(cut.tool, "read_file");
	assert.equal(cut.why, "context");
	assert.ok(cut.kept < cut.total);
	assert.equal(rec.context_stopped, undefined, "nothing was blocked");
});

test("any other result cut at the context's edge is kept whole in work/results/, and the cut line names the file", async () => {
	const house = makeHouse({ p: persona("P.") });
	for (let i = 0; i < 400; i++) fs.writeFileSync(path.join(house.root, "work", `${String(i).padStart(4, "0")}-${"n".repeat(150)}.txt`), "");
	const { results, rec } = await run(house, (RUN_STOP_TOKENS - 5100) * 4, [["list_files", {}]]);
	const m = results[0].text.match(/The whole result \(\d+ KB\) is in work\/(results\/p\/\S+\.txt): to read on, call read_file with that path and from: (\d+)\]$/);
	assert.ok(m, results[0].text.slice(-300));
	assert.equal(Number(m[2]), rec.cut_results![0].kept, "from is where the part shown stops");
	const kept = fs.readFileSync(path.join(house.root, "work", m[1]), "utf8");
	assert.equal(Buffer.byteLength(kept), rec.cut_results![0].total, "the file holds the whole result");
	assert.ok(kept.includes("0399-"), "with its tail");
});

test("the budget of the legacy window is the numbers this house has always run with", () => {
	assert.deepEqual(budgetFor(262_144, 32_768), { reserve: 32_768, background: 65_536, keepRecent: 24_000, clear: 114_688, clearTo: 65_536, stop: 131_072, hard: 147_456 });
	assert.deepEqual(LEGACY_BUDGET, budgetFor(262_144, 32_768));
	assert.deepEqual(compactionFor(LEGACY_BUDGET), { enabled: true, reserveTokens: 32_768, keepRecentTokens: 24_000, backgroundTokens: 65_536 });
	assert.deepEqual(COMPACTION, compactionFor(LEGACY_BUDGET));
	assert.equal(sessionDefault(LEGACY_BUDGET), 100_000, "the session threshold of a house with no model block does not move");
});

test("a small budget moves the stop lines", () => {
	const b = budgetFor(65_536, 8_192);
	assert.deepEqual(b, { reserve: 8_192, background: 16_384, keepRecent: 6_553, clear: 28_672, clearTo: 12_288, stop: 32_768, hard: 36_864 });
	assert.equal(stopFor("read_file", 32_767, b), undefined);
	assert.match(stopFor("read_file", 32_768, b)!, /context is full/);
	assert.equal(stopFor("bots_remember", 32_768, b), undefined);
	assert.match(stopFor("bots_remember", 36_864, b)!, /nothing more fits/);
	assert.equal(roomAt(32_000, b), 768);
	assert.equal(roomAt(33_000, b), 3_864);
	assert.equal(roomAt(36_865, b), 0);
});

// The model block allows windows from 98,304 (131,072 with thinking) and max tokens from 4,096 up to the ceiling of the window. A persona's
// context right after a run is 4k to 15k tokens before any conversation (PROMPT_FLOOR is a tool-rich one), and a compaction's summary spends
// 0.8 of the reserve: the invariant is that this floor plus the kept recent context sits below the session threshold, so a continuous
// session is not saved and compacted after every run.
const defaultMax = (w: number) => Math.min(32_768, Math.floor(w / 8));
const floorOf = (b: ReturnType<typeof budgetFor>) => PROMPT_FLOOR + Math.floor(0.8 * b.reserve) + b.keepRecent;

test("every allowed window and max tokens leave room to run: the lines are ordered, and the session threshold sits above a tool-rich persona's floor", () => {
	for (let w = 98_304; w <= 1_048_576; w += w < 262_144 ? 16_384 : 65_536) {
		const ceiling = maxTokensCeiling(w);
		assert.ok(ceiling >= 4_096 && ceiling <= Math.floor(w / 4) && ceiling % 1_024 === 0, `ceiling ${ceiling} at ${w}`);
		assert.ok(defaultMax(w) <= ceiling, `the default max tokens are under the ceiling at ${w}`);
		const ms = new Set([4_096, ceiling, defaultMax(w)]);
		for (let m = 4_096; m <= ceiling; m += m < 32_768 ? 2_048 : 16_384) ms.add(m);
		for (const m of ms) {
			const b = budgetFor(w, m);
			const where = `window ${w}, max tokens ${m}`;
			assert.ok(b.stop >= w / 4 && b.stop > 0, `stop ${where}`);
			assert.ok(b.hard < w - b.reserve - b.background, `hard stays below the background start, ${where}`);
			assert.ok(b.hard > b.stop, where);
			// The elision's lines: a stop's worth of growth below the stop line, and a target a whole batch (at least 16,384) below it.
			assert.ok(b.clearTo < b.clear && b.clear < b.stop, `clear lines are ordered, ${where}`);
			assert.equal(b.stop - b.clear, Math.floor(m / 2), `one response's output fits between the clear and stop lines, ${where}`);
			assert.ok(b.clear - b.clearTo >= 16_384, `a batch frees at least 16384 tokens, ${where}`);
			assert.ok(b.clearTo > 0 && b.clearTo <= Math.floor(b.stop / 2), where);
			assert.ok(sessionDefault(b) < b.stop, `the session threshold is below the stop line, ${where}`);
			assert.ok(floorOf(b) < sessionDefault(b), `floor ${floorOf(b)} below the session threshold ${sessionDefault(b)}, ${where}`);
			// And the block parser allows exactly these.
			const block = { base_url: "http://127.0.0.1:1/v1", id: "m", context_window: w, max_tokens: m, ...(w >= 131_072 && m >= 16_384 ? { thinking: "high" } : {}) };
			assert.equal(parseModelBlock(block, "bots.yaml").maxTokens, m, where);
		}
		// The ceiling is the largest multiple of 1024 that holds: one step more breaks the invariant (or passes a quarter of the window).
		const over = ceiling + 1_024;
		assert.ok(over > Math.floor(w / 4) || floorOf(budgetFor(w, over)) >= sessionDefault(budgetFor(w, over)), `ceiling ${ceiling} at ${w} is the largest`);
		if (over <= Math.floor(w / 4)) assert.throws(() => parseModelBlock({ base_url: "http://127.0.0.1:1/v1", id: "m", context_window: w, max_tokens: over }, "bots.yaml"), /model\.max_tokens must be at most/);
	}
});

test("the ceilings of the windows docs/model.md names", () => {
	assert.deepEqual([98_304, 114_688, 131_072, 262_144].map(maxTokensCeiling), [13_312, 16_384, 20_480, 48_128]);
});

test("a model block's window moves the runtime's stop line: with a 98304 window a context of about 46000 tokens is a full one", async () => {
	const house = makeHouse({ p: persona("P.") }, "model:\n  base_url: http://127.0.0.1:1/v1\n  id: big\n  context_window: 98304\n");
	const modelChoice = resolveModel(loadConfig(house.root, {}));
	const { results, rec } = await run(house, (49_152 - 3000) * 4, [["read_file", { path: "x.txt" }], ["bots_remember", { note: "kept" }]], { modelChoice });
	assert.match(results[0].text, /Not run: this run's context is full/, "past this model's stop line, though far under the legacy one");
	assert.equal(results[1].text, "Saved to memory.");
	assert.equal(rec.context_stopped, true);
	const legacy = makeHouse({ p: persona("P.") });
	const again = await run(legacy, (49_152 - 3000) * 4, [["read_file", { path: "x.txt" }]]);
	assert.doesNotMatch(again.results[0].text, /context is full/, "the same context is no stop at the legacy window");
});

const keptWork = (e: EntryRecord[]) => kept(e, readClass(undefined, "mcp_call", "connection_call"));
const withResults = (...rs: { name: string; text: string; isError?: boolean }[]) => rs.map((r) => entry("t", [{ role: "toolResult", toolName: r.name, isError: r.isError ?? false, content: [{ type: "text", text: r.text }] }]));

test("kept work is every successful, unblocked call that is no read: a tool that is not a read-only core tool, an MCP call among them unless the gate lists it a read (test/kept-work.test.ts)", () => {
	assert.equal(keptWork(withResults({ name: "bots_remember", text: "Saved to memory." })), 1);
	assert.equal(keptWork(withResults({ name: "shell", text: "ok" }, { name: "n8n_run", text: "ok" }, { name: "mcp_call", text: "ok" })), 3, "an unknown, shell or MCP call counts as work kept");
	assert.equal(keptWork(withResults({ name: "read_file", text: "data" }, { name: "list_files", text: "a" }, { name: "recall", text: "x" }, { name: "task_list", text: "x" })), 0, "reads are not work");
	assert.equal(keptWork(withResults({ name: "bots_remember", text: "no", isError: true }, { name: "write_file", text: `Not run: ${STOPPED}. Save` })), 0, "an error and a block are not work");
});

test("a run whose context filled and that only read ends failed with a notice that says what helps; one that saved stays succeeded and tells the next run", async () => {
	const house = makeHouse({ p: persona("P.") });
	const failed = await run(house, (RUN_STOP_TOKENS + 1000) * 4, [["read_file", { path: "x.txt" }], ["list_files", {}]]);
	assert.equal(failed.rec.status, "failed");
	assert.equal(failed.rec.outcome, "context_full");
	assert.equal(failed.rec.error, "the run's context filled before it saved or sent anything");
	assert.equal(failed.rec.context_stopped, true);
	const notices = delivered(house, "alex").filter((m) => m.meta.id === `run-failed-${failed.rec.id}`);
	assert.equal(notices.length, 1);
	assert.match(notices[0].body, /^p's run filled its context and stopped before it saved or sent anything\. Retrying will likely stop the same way\. Tell p in chat to write its findings to a file as it goes, or split the work into smaller scheduled runs\. \(run \w+\)\s*$/);
	// The same context with a save: succeeded, and a continuous session's next run is told.
	const kept = makeHouse({ p: persona("P.") }, "session_compact_tokens: 900000\n");
	message(kept, "p", "x".repeat((RUN_STOP_TOKENS + 1000) * 4));
	const prompts: string[] = [];
	const { rt } = await openRuntime(
		kept,
		[
			async () => fauxAssistantMessage([fauxToolCall("read_file", { path: "x.txt" }, { id: "a" }), fauxToolCall("bots_remember", { note: "kept" }, { id: "b" })], { stopReason: "toolUse" }),
			async () => fauxAssistantMessage([fauxText("done")]),
			async (ctx) => {
				prompts.push(JSON.stringify(ctx.messages.at(-1)));
				return fauxAssistantMessage([fauxText("again")]);
			},
		],
		{},
		fauxProvider({ models: [{ id: "big", contextWindow: 262_144, maxTokens: 32_768 }] }),
	);
	rt.start();
	await until(() => readDay(kept.runsDir(), localDate(Date.now())).some((r) => r.status === "succeeded"), 10_000, "the first run");
	message(kept, "p", "second");
	await until(() => prompts.length > 0, 10_000, "the second run");
	await rt.close();
	const [first] = readDay(kept.runsDir(), localDate(Date.now())).filter((r) => !r.triggers.includes("upkeep"));
	assert.equal(first.status, "succeeded");
	assert.equal(first.context_stopped, true);
	assert.match(prompts[0], /Your last run did not finish \(its context filled before it finished\)/);
});

test("the bound bots cuts a result to is the harness's own, by bytes and by lines, with room for the cut line", async () => {
	const { HARNESS_LIMITS, overLimits, cutLine } = await import("../src/tools/index.ts");
	const pi = await import(new URL("../node_modules/@earendil-works/pi-durable/dist/truncate.js", import.meta.url).href);
	assert.deepEqual(HARNESS_LIMITS, { maxBytes: pi.DEFAULT_MAX_BYTES, maxLines: pi.DEFAULT_MAX_LINES }, "pi-durable moved its bound");
	assert.equal(overLimits("x".repeat(50 * 1024), undefined, 400), undefined, "exactly at the bound fits");
	const bytes = overLimits("é".repeat(40_000), undefined, 400)!;
	assert.ok(Buffer.byteLength("é".repeat(bytes)) <= 50 * 1024 - 400 && Buffer.byteLength("é".repeat(bytes + 1)) > 50 * 1024 - 400 - 2, `${bytes} characters`);
	const lines = "a\n".repeat(3000);
	const kept = lines.slice(0, overLimits(lines, undefined, 400));
	assert.equal(kept.split("\n").length - 1, 1998, "two lines left for the cut line");
	assert.equal(overLimits("x".repeat(100), { maxBytes: 50 }, 10), 40, "a tool's own bound holds");
	assert.equal(cutLine("size", { file: "results/p/r-c.txt", total: 70_000, from: 51_000 }), "\n[cut: longer than one tool call returns. The whole result (69 KB) is in work/results/p/r-c.txt: to read on, call read_file with that path and from: 51000]");
});
