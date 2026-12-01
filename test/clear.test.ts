// Eliding old read results from the model's context: the plan (pure), the stub, the calibration and the classes of reads; then the runtime on the faux provider.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { budgetFor } from "../src/budget.ts";
import { calibration, calibrationOf, CLEARABLE_TOOLS, MAX_REREADS, noted, planClear, readClass, rereads, sizeOf, stubOf, type ClearView } from "../src/clear.ts";

const b = budgetFor(262_144, 32_768);
const usage = (n: number) => ({ input: n, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: n, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const isRead = (tool: string) => tool === "read_file";

type Item = { kind: string; model: any[]; data?: unknown }; // eslint-disable-line @typescript-eslint/no-explicit-any
const call = (id: string, name = "read_file", args: unknown = { path: id }) => ({ type: "toolCall", id, name, arguments: args });
const assistantOf = (calls: ReturnType<typeof call>[], tokens = 1000) => ({ role: "assistant", content: calls, usage: usage(tokens), stopReason: "toolUse", timestamp: 1 });
const resultOf = (id: string, bytes: number, over: Record<string, unknown> = {}) => ({ role: "toolResult", toolCallId: id, toolName: "read_file", content: [{ type: "text", text: "x".repeat(bytes) }], isError: false, timestamp: 1, ...over });

/** A view of items in order, ids from 1; `edited` maps a target index to the messages that replace it. */
function view(items: Item[], edited: Record<number, any[]> = {}): ClearView { // eslint-disable-line @typescript-eslint/no-explicit-any
	const entries = items.map((it, i) => ({ id: i + 1, conversationId: 1, kind: it.kind, model: it.model, data: it.data }) as unknown as EntryRecord);
	const contributions = items.map((it, i) => edited[i] ?? it.model);
	return { head: undefined, entries, contributions, messages: contributions.flat() } as ClearView;
}
/** n rounds of one read of `bytes` each, with the run's input first and a final assistant message that is the round to come. */
function rounds(n: number, bytes = 16 * 1024, last = 100_000): Item[] {
	const items: Item[] = [{ kind: "bots.run", data: { run: RUN }, model: [{ role: "user", content: "go", timestamp: 1 }] }];
	for (let i = 0; i < n; i++) {
		items.push({ kind: "pi.assistant", model: [assistantOf([call(`c${i}`)], i === n - 1 ? last : 1000)] });
		items.push({ kind: "pi.tool", model: [resultOf(`c${i}`, bytes)] });
	}
	return items;
}
/** The run the views below are of, and its clear entry: the targets are entry ids. */
const RUN = "R1";
const clearOf = (targets: number[], run = RUN): Item => ({ kind: "bots.clear", data: { run, targets }, model: [] });
const tokens = (items: Item[], i: number) => estimateMessageTokens(items[i].model[0]);

test("nothing is planned below the clear line", () => {
	const v = view(rounds(30));
	assert.equal(planClear(v, b.clear - 1, b, isRead), undefined);
	assert.ok(planClear(v, b.clear + 1, b, isRead));
});

test("results are elided oldest first, down to the target and no further", () => {
	const items = rounds(40);
	const size = 125_000;
	const plan = planClear(view(items), size, b, isRead)!;
	assert.deepEqual(plan.targets, plan.targets.toSorted((x, y) => x - y), "oldest first");
	assert.equal(plan.targets[0], 3, "the oldest result: entry 3 (input 1, assistant 2, result 3)");
	assert.ok(plan.targets.every((t, i) => t === 3 + 2 * i), "one after the other");
	assert.ok(size - plan.freed <= b.clearTo, `${size} - ${plan.freed} is at or under ${b.clearTo}`);
	const fewer = plan.freed - Math.round(tokens(items, 2) - estimateMessageTokens(stubOf(items[2].model[0])));
	assert.ok(size - fewer > b.clearTo, "one fewer would not reach it");
	assert.equal(plan.results, plan.edits.length);
	assert.deepEqual(plan.edits[0], { target: 3, action: "replace", messages: [stubOf(items[2].model[0])] });
});

test("the round in progress and the newest results up to keepRecent tokens are never elided", () => {
	const items = rounds(40);
	const plan = planClear(view(items), 140_000, b, isRead)!;
	// Entries after the newest assistant message (the results of its round) are protected: there are none here, the last item is a result of the previous round.
	const lastAssistant = items.findLastIndex((it) => it.model[0].role === "assistant") + 1;
	assert.ok(plan.targets.every((t) => t < lastAssistant), "nothing at or after the newest assistant entry");
	let kept = 0;
	for (let i = lastAssistant - 1; i >= 0 && kept < b.keepRecent; i--) kept += estimateMessageTokens(items[i].model[0]);
	const newestElided = Math.max(...plan.targets);
	let after = 0;
	for (let i = newestElided; i < lastAssistant; i++) after += estimateMessageTokens(items[i].model[0]);
	assert.ok(after >= b.keepRecent, `${after} tokens of newer context stay in full, at least keepRecent ${b.keepRecent}`);
	// A round of unseen results after the newest assistant entry stays whole too.
	const unseen = [...rounds(40), { kind: "pi.tool", model: [resultOf("c39", 16 * 1024, { toolCallId: "c39" })] }];
	const p2 = planClear(view(unseen), 140_000, b, isRead)!;
	assert.ok(!(p2.targets as number[]).includes(unseen.length));
});

test("a result under 2 KB, an error, a stub, a result of a tool that is no read, and a result with no call behind it are never candidates", () => {
	const items = rounds(40);
	items[2] = { kind: "pi.tool", model: [resultOf("c0", 2000)] };
	items[4] = { kind: "pi.tool", model: [resultOf("c1", 16 * 1024, { isError: true })] };
	items[6] = { kind: "pi.tool", model: [stubOf(resultOf("c2", 16 * 1024) as never)] };
	(items[7].model[0] as { content: unknown[] }).content = [call("c3", "shell", { command: "ls" })];
	items[8] = { kind: "pi.tool", model: [resultOf("c3", 16 * 1024, { toolName: "shell" })] };
	items[10] = { kind: "pi.tool", model: [resultOf("lost", 16 * 1024)] };
	const plan = planClear(view(items), 140_000, b, isRead)!;
	for (const id of [3, 5, 7, 9, 11]) assert.ok(!(plan.targets as number[]).includes(id), `entry ${id} is skipped`);
	assert.ok((plan.targets as number[]).includes(13), "the next one is taken");
	// The persona's own instructions are reads, and stay in view.
	(items[1].model[0] as { content: unknown[] }).content = [call("c0", "bots_skill_read", { name: "s" })];
	items[2] = { kind: "pi.tool", model: [resultOf("c0", 16 * 1024, { toolName: "bots_skill_read" })] };
	assert.ok(!(planClear(view(items), 140_000, b, () => true)!.targets as number[]).includes(3), "a skill read is never elided");
});

test("an elision that frees under a quarter of the way to the target waits, unless the context is past the stop line and the edits bring it under", () => {
	const items = rounds(40, 100, 1000);
	items[2] = { kind: "pi.tool", model: [resultOf("c0", 3000)] };
	for (let i = 1; i <= 7; i++) items[items.length - 2 * i + 1] = { kind: "pi.tool", model: [resultOf(`c${40 - i}`, 16 * 1024)] };
	assert.equal(planClear(view(items), b.clear + 10, b, isRead), undefined, "about 750 tokens is not worth a cache break");
	assert.equal(planClear(view(items), b.stop + 1000, b, isRead), undefined, "past the stop line it still frees too little to unblock anything: the cache break is not paid every round");
	const small = planClear(view(items), b.stop + 100, b, isRead);
	assert.ok(small && small.freed > 100, "a context that the edits bring under the stop line takes any room");
	assert.equal(planClear(view(items), b.hard + 5000, b, isRead), undefined, "far past the line the quarter rule holds");
});

test("the size is the newest usage plus the tail after it times the calibration, and a pending result counts the same way", () => {
	const input = { role: "user", content: "g".repeat(40_000), timestamp: 1 };
	const upTo = estimateMessageTokens(input as never) + estimateMessageTokens(assistantOf([call("c0")]) as never);
	const tail = resultOf("c0", 8000);
	const tailTokens = estimateMessageTokens(tail as never);
	const sized = (measured: number, pending = 0) => sizeOf(view([{ kind: "bots.run", model: [input] }, { kind: "pi.assistant", model: [assistantOf([call("c0")], measured)] }, { kind: "pi.tool", model: [tail] }]), pending);
	for (const [measured, ratio] of [[upTo, 1], [2 * upTo, 2], [10 * upTo, 3], [Math.floor(upTo / 2), 1]] as const) {
		assert.equal(sized(measured), measured + Math.round(ratio * tailTokens), `measured ${measured}`);
		assert.equal(sized(measured, 1000), measured + Math.round(ratio * tailTokens) + Math.round(ratio * 1000), `measured ${measured} with 1000 pending`);
	}
	assert.equal(sizeOf(view([{ kind: "bots.run", model: [input] }])), estimateMessageTokens(input as never), "no usage: the estimate");
});

test("the newest results kept in view are counted at the calibration: keepRecent is real tokens, not estimates", () => {
	const plainItems = rounds(40);
	const last = plainItems.length - 2;
	const estimate = plainItems.slice(0, last + 1).reduce((n, it) => n + estimateMessageTokens(it.model[0]), 0);
	const denseItems = rounds(40, 16 * 1024, 2 * estimate);
	assert.equal(calibrationOf(view(denseItems)), 2);
	const newest = (its: Item[]) => Math.max(...(planClear(view(its), 400_000, b, isRead)!.targets as number[]));
	const keptTokens = (its: Item[]) => its.slice(newest(its)).slice(0, last - newest(its) + 1).reduce((n, it) => n + estimateMessageTokens(it.model[0]), 0);
	assert.ok(newest(denseItems) > newest(plainItems), "at calibration 2 fewer results are protected");
	assert.ok(2 * keptTokens(denseItems) >= b.keepRecent && 2 * (keptTokens(denseItems) - tokens(denseItems, newest(denseItems) + 1)) < b.keepRecent, `${2 * keptTokens(denseItems)} real tokens kept`);
});

test("a stub is the same bytes for the same message, keeps the call and non-text parts, and is not planned again", () => {
	const m = resultOf("c0", 5000, { content: [{ type: "text", text: "y".repeat(5000) }, { type: "image", data: "AAAA", mimeType: "image/png" }], details: { bots_cut: { total: 1, kept: 1, why: "size" } } });
	const a = stubOf(m as never);
	assert.equal(JSON.stringify(a), JSON.stringify(stubOf(m as never)));
	assert.equal(a.toolCallId, "c0");
	assert.equal(a.toolName, "read_file");
	assert.equal(a.isError, false);
	assert.equal((a.content[0] as { text: string }).text, "[read_file result (5 KB) removed to make room. Its data is no longer in view: use what you wrote to files; read it again only if no file has it, and only the part you need. Never write numbers you cannot see.]");
	assert.equal(a.content[1].type, "image");
	assert.deepEqual(a.details, { bots_elided: { bytes: 5000 } });
	// A view in which the oldest results are stubs already plans from the first one that is not.
	const items = rounds(40);
	const first = planClear(view(items), 140_000, b, isRead)!;
	const edited = Object.fromEntries((first.targets as number[]).map((t) => [t - 1, [stubOf(items[t - 1].model[0])]]));
	const second = planClear(view(items, edited), 140_000, b, isRead);
	assert.ok(!second || second.targets.every((t) => !first.targets.includes(t)), "no stub is edited twice");
});

test("the note is appended to the last text part of a result", () => {
	const r = noted(resultOf("c0", 3) as never, "\n\n[note]");
	assert.equal((r.content[0] as { text: string }).text, "xxx\n\n[note]");
});

test("the calibration is the measured tokens over the estimate, from 1 to 3", () => {
	for (const [measured, estimated, want] of [[100, 100, 1], [180, 100, 1.8], [500, 100, 3], [50, 100, 1], [10, 0, 1]]) assert.equal(calibration(measured, estimated), want, `${measured}/${estimated}`);
	// From a view: the newest usage over the estimate of what it covered. Dense JSON is about 2 bytes a token.
	const items = rounds(40);
	const raw = view(items);
	const covered = raw.messages.slice(0, raw.messages.findLastIndex((m) => m.role === "assistant") + 1).reduce((n, m) => n + estimateMessageTokens(m), 0);
	items[items.findLastIndex((it) => it.model[0].role === "assistant")].model[0].usage = usage(Math.round(covered * 1.8));
	assert.ok(Math.abs(calibrationOf(view(items)) - 1.8) < 0.01);
	const plain = planClear(view(rounds(40)), 140_000, b, isRead)!;
	const dense = planClear(view(items), 140_000, b, isRead)!;
	assert.ok(dense.results < plain.results, "each result frees more, so fewer are taken");
});

test("a run that goes back for what was elided three times after its own clear stops eliding", () => {
	const items = rounds(40);
	const edit = (i: number) => [stubOf(items[i].model[0])];
	const edited: Record<number, any[]> = { 2: edit(2) }; // eslint-disable-line @typescript-eslint/no-explicit-any
	// The clear of entry 3 (the result of c0), then three later calls repeat that call: path "c0".
	items.splice(items.length - 2, 0, clearOf([3]));
	for (let k = 0; k < MAX_REREADS; k++) items.splice(items.length - 2, 0, { kind: "pi.assistant", model: [assistantOf([call(`again${k}`, "read_file", { path: "c0" })])] }, { kind: "pi.tool", model: [resultOf(`again${k}`, 16 * 1024)] });
	assert.equal(rereads(view(items, edited)), MAX_REREADS);
	assert.equal(planClear(view(items, edited), 140_000, b, isRead), undefined);
	assert.ok(planClear(view(rounds(40)), 140_000, b, isRead), "with nothing elided there is nothing to go back for");
	assert.equal(rereads(view(items.filter((it) => it.kind !== "bots.clear"), edited)), 0, "without a clear of this run the stub alone counts for nothing");
});

test("polling the same call before any clear is no re-read of what a later clear elided", () => {
	// Four identical listings, then 36 distinct reads; the first clear elides the first listing, and nothing went back for it afterwards.
	const items: Item[] = [{ kind: "bots.run", data: { run: RUN }, model: [{ role: "user", content: "go", timestamp: 1 }] }];
	for (let i = 0; i < 40; i++) {
		const same = i < 4;
		items.push({ kind: "pi.assistant", model: [assistantOf([call(`c${i}`, same ? "list_files" : "read_file", same ? {} : { path: `f${i}` })], i === 39 ? 120_000 : 1000)] });
		items.push({ kind: "pi.tool", model: [resultOf(`c${i}`, same ? 3000 : 16 * 1024, { toolName: same ? "list_files" : "read_file" })] });
	}
	const any = () => true;
	const first = planClear(view(items), 125_000, b, any)!;
	assert.ok((first.targets as number[]).includes(3), "the first clear elides the first listing");
	const edited = Object.fromEntries((first.targets as number[]).map((t) => [t - 1, [stubOf(items[t - 1].model[0])]]));
	const after = [...items.slice(0, items.length - 2), clearOf(first.targets as number[]), ...items.slice(items.length - 2)];
	assert.equal(rereads(view(after, edited)), 0, "every repeat came before the clear");
});

test("stubs of an earlier run in a continuous session do not count: reading three of them again in today's run is no re-read", () => {
	const items: Item[] = [{ kind: "bots.run", data: { run: "yesterday" }, model: [{ role: "user", content: "yesterday", timestamp: 1 }] }];
	const files = ["STATE.md", "plan.md", "sites.json"];
	items.push({ kind: "pi.assistant", model: [assistantOf(files.map((f, k) => call(`y${k}`, "read_file", { path: f })))] });
	files.forEach((_f, k) => items.push({ kind: "pi.tool", model: [resultOf(`y${k}`, 4096)] }));
	items.push(clearOf([3, 4, 5], "yesterday"));
	items.push({ kind: "bots.run", data: { run: "today" }, model: [{ role: "user", content: "today", timestamp: 2 }] });
	items.push({ kind: "pi.assistant", model: [assistantOf(files.map((f, k) => call(`t${k}`, "read_file", { path: f })))] });
	files.forEach((_f, k) => items.push({ kind: "pi.tool", model: [resultOf(`t${k}`, 4096)] }));
	const edited = Object.fromEntries([2, 3, 4].map((i) => [i, [stubOf(items[i].model[0])]]));
	assert.equal(rereads(view(items, edited)), 0);
	// The same three reads after a clear of today's own run do count.
	const own = [...items.slice(0, 7), clearOf([3, 4, 5], "today"), ...items.slice(7)];
	assert.equal(rereads(view(own, edited)), 3);
});

test("what a read is: the core read tools, MCP and connection reads by the gate, never a write or a plugin", () => {
	const gate = {
		isGated: (s: string, t: string) => !(s === "n8n" && t.startsWith("get_")),
		isWrite: (c: string, o: string) => !(c === "ga" && o === "report"),
		origin: (n: string) => (n === "n8n_get_rows" ? { server: "n8n", tool: "get_rows" } : n === "n8n_run" ? { server: "n8n", tool: "run" } : undefined),
	};
	const read = readClass(gate, "mcp_call", "connection_call");
	assert.deepEqual([...CLEARABLE_TOOLS].sort(), ["bots_docs", "bots_persona_options", "bots_settings_read", "build_status", "list_files", "mcp_search", "read_file", "recall", "task_list"]);
	for (const t of [...CLEARABLE_TOOLS, "bots_skill_read", "bots_persona_read"]) assert.ok(read(t, {}), t);
	for (const t of ["shell", "browser", "write_file", "build", "bots_spawn", "kb_search"]) assert.ok(!read(t, {}), t);
	assert.ok(read("mcp_call", { tool: "n8n/get_workflow_details", arguments: {} }));
	assert.ok(!read("mcp_call", { tool: "n8n/execute_workflow" }));
	assert.ok(!read("mcp_call", { tool: "nothing" }));
	assert.ok(read("connection_call", { connection: "ga", operation: "report" }));
	assert.ok(!read("connection_call", { connection: "ga", operation: "delete" }));
	assert.ok(read("n8n_get_rows", {}));
	assert.ok(!read("n8n_run", {}));
	assert.ok(!readClass(undefined, "mcp_call", "connection_call")("mcp_call", { tool: "n8n/get_x" }), "without a gate nothing outside the core tools is a read");
});

// ---- the runtime ----
import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { STOP_TEXT } from "../src/budget.ts";
import { localDate, readDay } from "../src/records.ts";
import { makeHouse, message, openRuntime, persona, until } from "./helpers.ts";

type Req = { tokens: number; results: Map<string, string> };
/** What a request carries: the estimate of its size, and the text of each tool result by call id. */
function seen(ctx: { systemPrompt?: string; messages: any[] }): Req { // eslint-disable-line @typescript-eslint/no-explicit-any
	const results = new Map<string, string>();
	let tokens = Math.ceil((ctx.systemPrompt ?? "").length / 4);
	for (const m of ctx.messages) {
		tokens += estimateMessageTokens(m);
		if (m.role === "toolResult") results.set(m.toolCallId, m.content.map((c: { text?: string }) => c.text ?? "").join(""));
	}
	return { tokens, results };
}
const isStub = (t: string) => /^\[read_file result \(\d+ KB\) removed to make room/.test(t);
const big = (house: ReturnType<typeof makeHouse>, n: number, bytes = 16 * 1024) => {
	for (let i = 0; i < n; i++) fs.writeFileSync(path.join(house.root, "work", `f${i}.txt`), `file ${i}\n`.repeat(Math.ceil(bytes / 8)).slice(0, bytes - 1) + "\n");
};
const window262 = () => fauxProvider({ models: [{ id: "big", contextWindow: 262_144, maxTokens: 32_768 }] });

/** `rounds` rounds of `per` parallel reads of distinct files; then, when `finish`, a write_file and an answer. The requests are recorded. */
function steps(rounds: number, per: number, reqs: Req[], finish = true) {
	const out: ((ctx: any) => Promise<any>)[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
	for (let r = 0; r < rounds; r++)
		out.push(async (ctx) => {
			reqs.push(seen(ctx));
			return fauxAssistantMessage(Array.from({ length: per }, (_, k) => fauxToolCall("read_file", { path: `f${r * per + k}.txt` }, { id: `r${r}c${k}` })), { stopReason: "toolUse" });
		});
	if (finish) {
		out.push(async (ctx) => {
			reqs.push(seen(ctx));
			return fauxAssistantMessage([fauxToolCall("write_file", { path: "out.csv", content: "a,b\n1,2\n" }, { id: "w" })], { stopReason: "toolUse" });
		});
		out.push(async (ctx) => {
			reqs.push(seen(ctx));
			return fauxAssistantMessage([fauxText("done")]);
		});
	}
	return out;
}
const recOf = (house: ReturnType<typeof makeHouse>) => readDay(house.runsDir(), localDate(Date.now())).find((r) => !r.triggers.includes("upkeep"))!;

test("a data-heavy run (rounds of nine reads, about 184k tokens raw) goes on past the stop line and saves its file", async () => {
	const house = makeHouse({ p: persona("P.") });
	big(house, 45);
	message(house, "p", "digest");
	const reqs: Req[] = [];
	const { rt, logs } = await openRuntime(house, steps(5, 9, reqs), {}, window262());
	rt.start();
	await until(() => rt.active.size === 0 && reqs.length >= 7, 20_000, "the run to end");
	const rec = recOf(house);
	const conv = await rt.harness.conversation(rec.conversation_id as never, BACKGROUND_CONTEXT);
	const entries = (await conv!.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT)).items;
	await rt.close();
	assert.ok(fs.existsSync(path.join(house.root, "work", "out.csv")), "the file was written");
	assert.equal(rec.status, "succeeded");
	assert.equal(rec.context_stopped, undefined, "no call was blocked");
	assert.equal(reqs.length, 7);
	const peak = Math.max(...reqs.map((r) => r.tokens));
	assert.ok(peak < 131_072, `every request is under the stop line: peak ${peak}`);
	const events = logs.filter((l) => /^EVENT context-cleared p /.test(l));
	assert.ok(events.length >= 1 && events.length <= 3, `${events.length} clears: ${events.join(" | ")}`);
	// A stub stays the same bytes in every later request, and a result never comes back in full.
	const stubs = new Map<string, string>();
	for (const r of reqs) {
		for (const [id, t] of stubs) assert.equal(r.results.get(id), t, `${id} is the same stub`);
		for (const [id, t] of r.results) if (isStub(t)) stubs.set(id, t);
	}
	assert.ok(stubs.size >= 10, `${stubs.size} stubs`);
	// The round that crossed the line says so, on its newest result.
	const noted = new Set(reqs.flatMap((r) => [...r.results]).filter(([, t]) => /\[Context: \d+ older read results \(\d+ KB\) were removed to make room\. Write what you need to files as you go\.\]/.test(t)).map(([id]) => id));
	assert.equal(noted.size, events.length, "one note per clear, on a result of the round that triggered it");
	// The transcript keeps every result: the elided ones are stored whole.
	const stored = entries.flatMap((e) => (e.model ?? []).filter((m) => m.role === "toolResult"));
	assert.equal(stored.filter((m) => m.toolName === "read_file" && (m.content[0] as { text: string }).text.length > 10_000).length, 45);
	assert.equal(entries.filter((e) => e.kind === "bots.clear").length, events.length);
	assert.ok(rec.cleared && rec.cleared.results >= 10 && rec.cleared.bytes > 100_000, `the record says what was elided: ${JSON.stringify(rec.cleared)}`);
	assert.equal(entries.filter((e) => e.kind === "bots.clear").reduce((n, e) => n + (e.data as { results: number }).results, 0), rec.cleared.results);
	// The write is placed at the round's boundary: after its results, before the model's next message.
	for (const [i, e] of entries.entries()) {
		if (e.kind !== "bots.clear") continue;
		assert.equal(entries[i - 1].model?.[0]?.role, "toolResult", "after the round's last result");
		assert.equal(entries[i + 1].model?.[0]?.role, "assistant", "before the next answer of the model");
	}
});

test("a round whose own results are what fills the context has nothing older to elide: its calls past the line are blocked as before", async () => {
	const house = makeHouse({ p: persona("P.") });
	big(house, 9);
	// A run that starts at about 105k tokens, with a prompt and no read results in it: nine reads of about 3.5k tokens cross the stop line.
	message(house, "p", "x".repeat(105_000 * 4));
	const reqs: Req[] = [];
	const s = steps(1, 9, reqs);
	const { rt, logs } = await openRuntime(house, s, {}, window262());
	rt.start();
	await until(() => rt.active.size === 0 && reqs.length >= 3, 20_000, "the run to end");
	const rec = recOf(house);
	const conv = await rt.harness.conversation(rec.conversation_id as never, BACKGROUND_CONTEXT);
	const entries = (await conv!.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT)).items;
	await rt.close();
	const results = [...reqs[1].results.values()];
	assert.equal(results.length, 9);
	assert.ok(results.some((t) => t.includes(STOP_TEXT)), "a read past the line is blocked");
	assert.ok(results.some((t) => !isStub(t) && !t.includes(STOP_TEXT) && t.length > 10_000), "the ones before it ran");
	assert.ok(!results.some(isStub), "nothing the model has not seen yet is elided");
	assert.equal(entries.filter((e) => e.kind === "bots.clear").length, 0);
	assert.ok(!logs.some((l) => /context-cleared/.test(l)));
	assert.equal(rec.context_stopped, true);
	assert.equal(rec.status, "succeeded", "it saved out.csv");
});

test("a restart after a clear: the first request of the new process has the same stubs, and the round has exactly one bots.clear entry", async () => {
	const house = makeHouse({ p: persona("P.") });
	big(house, 45);
	message(house, "p", "digest");
	const before: Req[] = [];
	const hang = async (ctx: any, options?: { signal?: AbortSignal }) => { // eslint-disable-line @typescript-eslint/no-explicit-any
		before.push(seen(ctx));
		await new Promise((r) => options?.signal?.addEventListener("abort", r));
		return fauxAssistantMessage([fauxText("never")]);
	};
	const { rt } = await openRuntime(house, [...steps(4, 9, before, false), hang], {}, window262());
	rt.start();
	await until(() => before.length === 5, 20_000, "the request after the clear");
	await rt.close();
	const stubsBefore = [...before[4].results].filter(([, t]) => isStub(t));
	assert.ok(stubsBefore.length >= 10, `${stubsBefore.length} stubs before the restart`);

	const after: Req[] = [];
	const { rt: rt2 } = await openRuntime(house, [async (ctx) => { after.push(seen(ctx)); return fauxAssistantMessage([fauxText("done")]); }], {}, window262());
	rt2.start();
	await until(() => after.length === 1 && rt2.active.size === 0, 20_000, "the first request after the restart");
	const rec = recOf(house);
	const conv = await rt2.harness.conversation(rec.conversation_id as never, BACKGROUND_CONTEXT);
	const entries = (await conv!.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT)).items;
	await rt2.close();
	for (const [id, t] of stubsBefore) assert.equal(after[0].results.get(id), t, `${id} is the same stub after the restart`);
	assert.equal(entries.filter((e) => e.kind === "bots.clear").length, 1);
});

test("a read that straddles the stop line is not cut when the round's end clears the room for it, and the run clears again later", async () => {
	const house = makeHouse({ p: persona("P.") });
	big(house, 60, 12 * 1024);
	message(house, "p", "digest " + "y".repeat(40_000));
	const reqs: Req[] = [];
	const { rt, logs } = await openRuntime(house, steps(7, 8, reqs), {}, window262());
	rt.start();
	await until(() => rt.active.size === 0 && reqs.length >= 9, 20_000, "the run to end");
	const rec = recOf(house);
	const conv = await rt.harness.conversation(rec.conversation_id as never, BACKGROUND_CONTEXT);
	const entries = (await conv!.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT)).items;
	await rt.close();
	assert.equal(rec.cut_results, undefined, `no result is cut: ${JSON.stringify(rec.cut_results)}`);
	assert.equal(rec.context_stopped, undefined);
	const events = logs.filter((l) => /^EVENT context-cleared p /.test(l));
	assert.ok(events.length >= 2, `${events.length} clears: a second clear in one run is a second write, not the first again`);
	assert.equal(entries.filter((e) => e.kind === "bots.clear").length, events.length, "every clear that was logged was written: a constant request id would write the first only");
});
