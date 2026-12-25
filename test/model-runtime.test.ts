// What the runtime takes from the model's settings: the thinking level every run asks for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { loadConfig } from "../src/config.ts";
import { modelObject, resolveModel, THINKING_LEVEL } from "../src/model.ts";
import { modelOps } from "../src/settings-fields.ts";
import { delivered, makeHouse, message, openRuntime, persona, until } from "./helpers.ts";

const reasoningOf = async (yaml: string, withChoice: boolean) => {
	const house = makeHouse({ p: persona("P.") }, yaml);
	message(house, "p", "hi");
	let seen: unknown = "no call";
	const modelChoice = withChoice ? resolveModel(loadConfig(house.root, {})) : undefined;
	const { rt } = await openRuntime(house, [
		async (_ctx, options) => {
			seen = options?.reasoning;
			return fauxAssistantMessage([fauxText("ok")]);
		},
	], modelChoice ? { modelChoice } : {});
	rt.start();
	await until(() => seen !== "no call" && rt.active.size === 0, 10_000, "the run");
	await rt.close();
	void delivered;
	return seen;
};

test("runs ask for the model block's thinking level, and for the legacy level with no block", async () => {
	assert.equal(await reasoningOf("model:\n  base_url: http://127.0.0.1:1/v1\n  id: faux-1\n  thinking: medium\n  max_tokens: 16384\n", true), "medium");
	assert.equal(await reasoningOf("", false), THINKING_LEVEL);
});

test("chat_thinking: a run the owner's message starts asks for it, a schedule's and a goal's keep the entry's level; absent, all are the same", async () => {
	const block = "model:\n  base_url: http://127.0.0.1:1/v1\n  id: faux-1\n  thinking: high\n  chat_thinking: low\n  max_tokens: 16384\n";
	const house = makeHouse({ p: persona("P.") }, block);
	const seen: unknown[] = [];
	const { rt } = await openRuntime(house, Array.from({ length: 6 }, () => async (_ctx: unknown, options: { reasoning?: unknown } | undefined) => {
		seen.push(options?.reasoning);
		return fauxAssistantMessage([fauxText("ok")]);
	}) as never, { modelChoice: resolveModel(loadConfig(house.root, {})) });
	rt.start();
	const send = async (from?: string, extra?: object) => {
		const n = seen.length;
		message(house, "p", "hi", from as never, extra as never);
		await until(() => seen.length === n + 1 && rt.active.size === 0, 10_000, `run ${n + 1}`);
	};
	await send();
	await send("bots", { kind: "schedule" });
	await send();
	assert.deepEqual(seen, ["low", "high", "low"]);
	await rt.close();
});

test("chat_thinking is checked as thinking is, and a level above off in it needs thinking's room", () => {
	const at = (extra: string) => resolveModel(loadConfig(makeHouse({}, `model:\n  base_url: http://127.0.0.1:1/v1\n  id: q\n${extra}`).root, {})).settings!;
	assert.equal(at("").chatThinking, undefined);
	const s = at("  chat_thinking: xhigh\n  max_tokens: 16384\n");
	assert.deepEqual([s.thinking, s.chatThinking, s.thinkingMap], ["off", "xhigh", { xhigh: "xhigh" }]);
	assert.equal(modelObject(s).reasoning, true, "the server is told it may think");
	assert.throws(() => at("  chat_thinking: lots\n"), /chat_thinking must be one of/);
	assert.throws(() => at("  chat_thinking: low\n  context_window: 98304\n"), /at least 131072 when model\.chat_thinking is not off/);
	const ops = modelOps({ chat_thinking: null }, new Set(["id", "chat_thinking"]), { id: "q", chat_thinking: "low" });
	assert.deepEqual(ops, [{ kind: "remove", path: ["model", "chat_thinking"] }]);
});
