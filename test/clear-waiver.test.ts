// The stop-line waiver and the result that arrives on its credit (afterTool in src/tools/index.ts): a read let in past the stop line because the
// edits at the round's end bring the context under it is cut so that those edits are still planned; the credit is not lost once the result is counted.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { budgetFor, stopFor } from "../src/budget.ts";
import { calibrationOf, planClear, readClass, sizeOf, type ClearView } from "../src/clear.ts";
import { contextTokens } from "../src/session.ts";
import { RunDoc } from "../src/docs.ts";
import { botsExtension } from "../src/tools/index.ts";

const b = budgetFor(262_144, 32_768);
const isRead = readClass(undefined, "mcp_call", "connection_call");
const usage = (n: number) => ({ input: n, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: n, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const res = (id: string, name: string, bytes: number) => ({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: "x".repeat(bytes) }], isError: false, timestamp: 1 });
const asst = (id: string, name: string, u: number) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: { path: id } }], usage: usage(u), stopReason: "toolUse", timestamp: 1 });
type Item = { kind: string; model: any[] }; // eslint-disable-line @typescript-eslint/no-explicit-any
const viewOf = (its: Item[]): ClearView => {
	const entries = its.map((it, i) => ({ id: i + 1, conversationId: 1, kind: it.kind, model: it.model }) as unknown as EntryRecord);
	const contributions = its.map((it) => it.model);
	return { head: undefined, entries, contributions, messages: contributions.flat() } as ClearView;
};
const total = (its: Item[]) => its.flatMap((i) => i.model).reduce((n, m) => n + estimateMessageTokens(m as never), 0);

function hooksOf(view: () => ClearView) {
	const writes: unknown[] = [];
	const env = { house: { owner: { id: "alex", name: "Alex" } }, personas: () => ({ personas: new Map(), errors: new Map() }), gate: { isGated: () => true, isWrite: () => true, isConnection: () => false }, budget: b, log: () => {}, contextOf: async () => view(), clearContext: async (_i: unknown, _r: string, edits: unknown) => void writes.push(edits) };
	const { extension } = botsExtension(env as never);
	const hooks = (extension.hooks ?? []) as any[]; // eslint-disable-line @typescript-eslint/no-explicit-any
	const api = { conversationId: 1, snapshot: async (doc: unknown) => (doc === RunDoc ? { current: { runId: "R", key: "p", triggers: ["alex"], reported: false } } : {}) };
	return {
		writes,
		afterTool: (text: string, name = "read_file") => hooks.find((h) => h.handlers.afterTool).handlers.afterTool({ name }, { output: [{ type: "text", text }] }, api, {}),
		afterTools: (ids: number[]) => hooks.find((h) => h.handlers.afterTools).handlers.afterTools(7, ids, api, {}),
	};
}

/** A first read of 16 KB (the one thing to clear), sixteen shell results, and a newest assistant at `calls` of past the stop line by 2,000 tokens, calibration 1. */
function pastStop(): { its: Item[]; view: ClearView } {
	const its: Item[] = [{ kind: "bots.run", model: [{ role: "user", content: "u", timestamp: 1 }] }];
	its.push({ kind: "pi.assistant", model: [asst("r0", "read_file", 1000)] }, { kind: "pi.tool", model: [res("r0", "read_file", 16 * 1024)] });
	for (let i = 0; i < 16; i++) its.push({ kind: "pi.assistant", model: [asst(`s${i}`, "shell", 1000)] }, { kind: "pi.tool", model: [res(`s${i}`, "shell", 8000)] });
	its.push({ kind: "pi.assistant", model: [asst("new", "read_file", 0)] });
	const user = its[0].model[0];
	const target = b.stop + 2000;
	user.content = "g".repeat(Math.max(0, (target - total(its)) * 4));
	for (let k = 0; k < 3; k++) user.content = "g".repeat(Math.max(0, user.content.length + (target - total(its)) * 4));
	its.at(-1)!.model[0].usage = usage(total(its));
	return { its, view: viewOf(its) };
}

test("a read admitted past the stop line on the waiver's credit keeps that credit once its result is counted: it is cut to land under the line and the round-end clear is still planned", async () => {
	const { its, view } = pastStop();
	const measured = sizeOf(view);
	const credit = planClear(view, measured, b, isRead)?.freed ?? 0;
	assert.ok(measured >= b.stop && credit > 0 && credit < (b.clear - b.clearTo) / 4, "past the stop line with a small waived credit");
	assert.equal(stopFor("read_file", measured - credit, b), undefined, "beforeTool admits the read on the credit");
	const h = hooksOf(() => view);
	const out = await h.afterTool("d".repeat(48_000)); // 12k tokens
	assert.ok(out, "the read is cut, not let in whole to the hard line");
	const text = out.output[0].text as string;
	// The round ends with the cut result in the context.
	const cutResult = res("new", "read_file", 0);
	cutResult.content = [{ type: "text", text }];
	const withIt: Item[] = [...its, { kind: "pi.tool", model: [cutResult] }];
	const after = viewOf(withIt);
	const end = sizeOf(after);
	const plan = planClear(after, end, b, isRead);
	assert.ok(plan, "the round-end plan is not refused");
	assert.ok(end - plan.freed < b.stop, `the context with the edits is strictly under the stop line (${end - plan.freed} < ${b.stop})`);
	const round = hooksOf(() => after);
	await round.afterTools([withIt.length]);
	assert.equal(round.writes.length, 1, "a clear lands");
});

test("a result that arrives with the context below the clear line but over it with the result in is judged with the credit of the larger context", async () => {
	// Base under the clear line by 100 tokens, old results to elide, a read of 17,000 tokens: with the credit of the base alone (none) the room is 16,484 and it is cut.
	const its: Item[] = [{ kind: "bots.run", model: [{ role: "user", content: "u", timestamp: 1 }] }];
	for (let i = 0; i < 20; i++) its.push({ kind: "pi.assistant", model: [asst(`c${i}`, "read_file", 1000)] }, { kind: "pi.tool", model: [res(`c${i}`, "read_file", 16 * 1024)] });
	its.push({ kind: "pi.assistant", model: [asst("new", "read_file", b.clear - 100)] });
	const view = viewOf(its);
	assert.equal(planClear(view, sizeOf(view), b, isRead), undefined, "no credit at the base");
	const pending = 17_000;
	assert.ok(planClear(view, sizeOf(view, pending), b, isRead), "a credit with the result in");
	const h = hooksOf(() => view);
	// 59.5 KB is past what one call returns, so it is cut for that, never for the context: the round's end clears the room.
	const out = await h.afterTool("d".repeat(Math.round(pending * 3.5)));
	assert.equal(out?.details.bots_cut.why, "size", "not cut for the context");
	assert.ok(Buffer.byteLength(out.output[0].text) <= 50 * 1024);
});

test("the size the clear is planned at is calibrated: raw under the clear line and calibrated over it clears", async () => {
	// Twelve reads estimated at about 56k tokens that the model measured at 100k: calibration about 1.8. The round's result of 40 KB counts 11.4k raw, 20k calibrated.
	const its: Item[] = [{ kind: "bots.run", model: [{ role: "user", content: "u", timestamp: 1 }] }];
	for (let i = 0; i < 12; i++) its.push({ kind: "pi.assistant", model: [asst(`c${i}`, "read_file", 1000)] }, { kind: "pi.tool", model: [res(`c${i}`, "read_file", 16 * 1024)] });
	its.push({ kind: "pi.assistant", model: [asst("new", "read_file", 0)] });
	its.at(-1)!.model[0].usage = usage(100_000);
	its.push({ kind: "pi.tool", model: [res("new", "read_file", 40_000)] });
	const view = viewOf(its);
	assert.ok(calibrationOf(view) > 1.5);
	const raw = contextTokens(view, 1);
	assert.ok(raw < b.clear && sizeOf(view) >= b.clear, `raw ${raw} under ${b.clear}, calibrated ${sizeOf(view)} over`);
	const h = hooksOf(() => view);
	await h.afterTools([its.length]);
	assert.equal(h.writes.length, 1, "the calibrated size is over the clear line and a clear lands");
});

test("a cut with no credit keeps floor(room / calibration) * 4 characters: the room is in calibrated tokens", async () => {
	// Nothing to clear (small results), a newest usage 3 times the estimate, so the room to the stop line is in calibrated tokens.
	const its: Item[] = [{ kind: "bots.run", model: [{ role: "user", content: "u", timestamp: 1 }] }];
	its.push({ kind: "pi.assistant", model: [asst("new", "list_files", 0)] });
	its.at(-1)!.model[0].usage = usage(120_000);
	const view = viewOf(its);
	const ratio = calibrationOf(view);
	assert.ok(ratio > 2);
	const room = b.stop - sizeOf(view);
	assert.ok(room > 0 && room < 20_000);
	const h = hooksOf(() => view);
	const out = await h.afterTool("d".repeat(400_000), "list_files");
	const kept = (out.output[0].text as string).split("\n[cut:")[0];
	assert.equal(kept.length, Math.floor(room / ratio) * 4);
	assert.equal(out.details.bots_cut.kept, kept.length);
});

test("a tool that may not run past the stop line is measured to that line, never to the hard one: a read past it gets no room, a saving tool the margin", async () => {
	const { view } = pastStop();
	const loose = { ...view, entries: view.entries.map((e) => ({ ...e, model: [] })) } as ClearView; // nothing worth eliding: no credit
	assert.equal(planClear(loose, sizeOf(loose), b, isRead), undefined);
	const h = hooksOf(() => loose);
	const read = await h.afterTool("d".repeat(8_000));
	assert.equal(read.output[0].text.split("\n[cut:")[0].length, 0, "no room past the stop line for a read");
	const save = await h.afterTool("d".repeat(200_000), "write_file");
	assert.ok(save.output[0].text.split("\n[cut:")[0].length > 0, "a saving tool uses the margin");
});
