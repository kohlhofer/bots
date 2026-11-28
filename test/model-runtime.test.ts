// What the runtime takes from the model's settings: the thinking level every run asks for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { loadConfig } from "../src/config.ts";
import { resolveModel, THINKING_LEVEL } from "../src/model.ts";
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
