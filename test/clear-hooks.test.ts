// The clearing hooks of the bots extension, called directly with a fake durable api: where a clear is skipped, where it fails, and which result carries the note.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { budgetFor } from "../src/budget.ts";
import type { ClearView } from "../src/clear.ts";
import { RunDoc } from "../src/docs.ts";
import { botsExtension } from "../src/tools/index.ts";

const b = budgetFor(262_144, 32_768);
const usage = (n: number) => ({ input: n, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: n, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
type Item = { kind: string; model: any[] }; // eslint-disable-line @typescript-eslint/no-explicit-any
const resultOf = (id: string, bytes: number, over: Record<string, unknown> = {}) => ({ role: "toolResult", toolCallId: id, toolName: "read_file", content: [{ type: "text", text: "x".repeat(bytes) }], isError: false, timestamp: 1, ...over });
const assistantOf = (ids: string[], tokens: number) => ({ role: "assistant", content: ids.map((id) => ({ type: "toolCall", id, name: "read_file", arguments: { path: id } })), usage: usage(tokens), stopReason: "toolUse", timestamp: 1 });

/** Forty rounds of one 16 KB read, the last round of two results (the newest of them an error when `errorLast`), the newest usage `last`. */
function items(last: number, errorLast = false): Item[] {
	const out: Item[] = [{ kind: "bots.run", model: [{ role: "user", content: "go", timestamp: 1 }] }];
	for (let i = 0; i < 39; i++) out.push({ kind: "pi.assistant", model: [assistantOf([`c${i}`], 1000)] }, { kind: "pi.tool", model: [resultOf(`c${i}`, 16 * 1024)] });
	out.push({ kind: "pi.assistant", model: [assistantOf(["a", "z"], last)] }, { kind: "pi.tool", model: [resultOf("a", 100)] }, { kind: "pi.tool", model: [resultOf("z", 100, errorLast ? { isError: true } : {})] });
	return out;
}
const viewOf = (its: Item[]): ClearView => {
	const entries = its.map((it, i) => ({ id: i + 1, conversationId: 1, kind: it.kind, model: it.model }) as unknown as EntryRecord);
	const contributions = its.map((it) => it.model);
	return { head: undefined, entries, contributions, messages: contributions.flat() } as ClearView;
};

function setup(triggers: string[], its: Item[], clearContext?: () => Promise<void>) {
	const log: string[] = [];
	const writes: { edits: { target: number; messages: unknown[] }[] }[] = [];
	let views = 0;
	const env = {
		house: { owner: { id: "alex", name: "Alex" } },
		personas: () => ({ personas: new Map(), errors: new Map() }),
		gate: { isGated: () => true, isWrite: () => true, isConnection: () => false },
		budget: b,
		log: (l: string) => log.push(l),
		contextOf: async () => (views++, viewOf(its)),
		clearContext: clearContext ?? (async (_id: unknown, _req: string, edits: never) => void writes.push({ edits })),
	};
	const { extension } = botsExtension(env as never);
	const hooks = (extension.hooks ?? []) as unknown as { handlers: Record<string, (...a: unknown[]) => Promise<any>> }[]; // eslint-disable-line @typescript-eslint/no-explicit-any
	const api = { conversationId: 1, snapshot: async (doc: unknown) => (doc === RunDoc ? { current: { runId: "R", key: "p", triggers, reported: false } } : {}) };
	const afterTools = hooks.find((h) => h.handlers.afterTools)!.handlers.afterTools;
	const afterTool = hooks.find((h) => h.handlers.afterTool)!.handlers.afterTool;
	return { log, writes, views: () => views, api, afterTools: (results: number[]) => afterTools(7, results, api, {}), afterTool: (text: string) => afterTool({ name: "read_file" }, { output: [{ type: "text", text }] }, api, {}) };
}

test("an upkeep turn never clears, whatever the context holds", async () => {
	const t = setup(["upkeep"], items(125_000));
	await t.afterTools([81, 82]);
	assert.equal(t.writes.length, 0);
	assert.equal(t.views(), 0, "the context is not even read");
	const run = setup(["alex"], items(125_000));
	await run.afterTools([81, 82]);
	assert.equal(run.writes.length, 1, "the same context in a run is cleared");
});

test("the note rides on the newest result of the round that is no error", async () => {
	const its = items(125_000, true);
	const t = setup(["alex"], its);
	await t.afterTools([81, 82]);
	const note = t.writes[0].edits.filter((e) => !(e.messages[0] as { details?: unknown }).details);
	assert.equal(note.length, 1);
	assert.equal(note[0].target, 81, "result a, not the error z");
	const clean = setup(["alex"], items(125_000));
	await clean.afterTools([81, 82]);
	assert.equal(clean.writes[0].edits.filter((e) => !(e.messages[0] as { details?: unknown }).details)[0].target, 82, "with no error the newest result");
});

test("a clear that throws is logged, ends nothing, and takes the credit off the run: its results are cut as without elision", async () => {
	const big = "r".repeat(30_000);
	const t = setup(["alex"], items(125_000), async () => void (await Promise.reject(new Error("write failed"))));
	assert.equal(await t.afterTool(big), undefined, "while the round's end will clear room, the straddling result arrives whole");
	await t.afterTools([81, 82]);
	assert.equal(t.log.filter((l) => /^WARN context clear failed p R: write failed/.test(l)).length, 1);
	const cut = await t.afterTool(big);
	assert.ok(cut && (cut.details as { bots_cut: { why: string } }).bots_cut.why === "context", "no credit: the result is cut to the room");
});
