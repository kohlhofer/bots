// A persona's own model (`bots.model`, docs/model.md): bots.yaml's models: entries made fit to run side by side, the persona.md key and its
// check, runs on two faux models with their own thinking and spend, a model that does not answer holding only its personas, a session that
// moves to a model with less room, and the Setup page's splice.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxText, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { loadConfig, parseConfig } from "../src/config.ts";
import { ConvDoc, IndexDoc } from "../src/docs.ts";
import { houseModels, parseModels, resolveModel } from "../src/model.ts";
import { loadPersona, parsePersona } from "../src/persona.ts";
import { withSettings } from "../src/persona-settings.ts";
import { localDate, readDay } from "../src/records.ts";
import { makeHouse, message, openRuntime, persona, personaOfRequest, until } from "./helpers.ts";

const F = "/h/bots.yaml";
const entry = (name: string, extra = "") => `  - name: ${name}\n    base_url: http://127.0.0.1:1/v1\n    id: faux-${name === "small" ? 1 : 2}\n    provider: faux\n${extra}`;
/** Two models on one faux server: small (the default) and big, which thinks. */
const TWO = `models:\n${entry("small")}${entry("big", "    thinking: high\n    max_tokens: 16384\n")}default_model: small\n`;
const recs = (root: string) => readDay(path.join(root, "runs"), localDate(Date.now()));
const two = () => fauxProvider({ provider: "faux", models: [{ id: "faux-1" }, { id: "faux-2", reasoning: true }] });

test("models: two OpenAI-compatible servers get a provider each; the default keeps its own name", () => {
	const raw = { models: [{ name: "hosted", base_url: "https://openrouter.ai/api/v1", id: "x", key_file: "k" }, { name: "local", base_url: "http://127.0.0.1:1234/v1", id: "y" }], default_model: "local" };
	const { models, model } = parseModels(raw, F);
	assert.equal(model!.provider, "house", "the default's conversations keep their provider");
	assert.equal(models.find((m) => m.name === "hosted")!.provider, "house-hosted");
	const m = houseModels(models);
	assert.ok(m.getModel("house", "y") && m.getModel("house-hosted", "x"), "both are in the house's models");
	// One server, two entries: one provider holding both models.
	const same = parseModels({ models: [{ name: "a", base_url: "http://127.0.0.1:1/v1", id: "x" }, { name: "b", base_url: "http://127.0.0.1:1/v1", id: "y" }], default_model: "a" }, F).models;
	assert.deepEqual(same.map((m) => m.provider), ["house", "house"]);
});

test("models: a provider named twice for two servers, one model with two windows, and two Anthropic keys are refused", () => {
	const two = (b: Record<string, unknown>) => ({ models: [{ name: "a", base_url: "http://127.0.0.1:1/v1", id: "x", provider: "p" }, { name: "b", base_url: "http://127.0.0.1:2/v1", id: "y", ...b }], default_model: "a" });
	assert.throws(() => parseModels(two({ provider: "p" }), F), /models\[1\]\.provider p is already models\[0\]'s, which reaches another server/);
	assert.throws(() => parseModels({ models: [{ name: "a", base_url: "http://127.0.0.1:1/v1", id: "x" }, { name: "b", base_url: "http://127.0.0.1:1/v1", id: "x", context_window: 98304, max_tokens: 12288 }], default_model: "a" }, F), /the same model \(x\) with another context_window/);
	// The same model with another thinking level is fine.
	assert.equal(parseModels({ models: [{ name: "a", base_url: "http://127.0.0.1:1/v1", id: "x" }, { name: "b", base_url: "http://127.0.0.1:1/v1", id: "x", thinking: "high", max_tokens: 16384 }], default_model: "a" }, F).models.length, 2);
	const claude = (name: string, key: string) => ({ name, kind: "anthropic", id: "claude-sonnet-4-5", key_file: key });
	assert.throws(() => parseModels({ models: [claude("a", "k1"), claude("b", "k2")], default_model: "a" }, F), /share its key_file/);
});

test("session_compact_tokens is checked against every entry; another model's sessions compact at their own default", () => {
	assert.throws(() => parseConfig(`${TWO.replace(entry("big", "    thinking: high\n    max_tokens: 16384\n"), entry("big", "    context_window: 98304\n    max_tokens: 12288\n"))}session_compact_tokens: 60000\n`, "/h"), /below 49152, where a run of models entry big stops/);
});

test("bots.model names an entry of bots.yaml; one the house lacks fails the load and says which it has", () => {
	const names = new Set(["small", "big"]);
	assert.equal(parsePersona("p", persona("P.", "  model: big\n"), { models: names }).model, "big");
	assert.equal(parsePersona("p", persona("P."), { models: names }).model, undefined);
	assert.throws(() => parsePersona("p", persona("P.", "  model: huge\n"), { models: names }), /bots\.model: bots\.yaml has no model named huge \(small, big\)/);
	assert.throws(() => parsePersona("p", persona("P.", "  model: 7\n"), { models: names }), /bots\.model must be the name of a model entry/);
});

test("each persona runs on its own model with that model's thinking, and its spend is its own", async () => {
	const house = makeHouse({ a: persona("A."), b: persona("B.", "  model: big\n"), c: persona("C.", "  model: nope\n") }, TWO);
	const seen = new Map<string, { model: string; reasoning: unknown }>();
	const step: FauxResponseFactory = (ctx, options, _s, model) => {
		seen.set(personaOfRequest(ctx), { model: model.id, reasoning: options?.reasoning });
		return fauxAssistantMessage([fauxText("ok")]);
	};
	message(house, "a", "hi");
	message(house, "b", "hi");
	const { rt } = await openRuntime(house, Array.from({ length: 10 }, () => step), { modelChoice: resolveModel(loadConfig(house.root, {})) }, two());
	assert.match(rt.personas.errors.get("c") ?? "", /bots\.yaml has no model named nope/, "the safer choice: it does not fall back");
	rt.start();
	await until(() => recs(house.root).filter((r) => r.status === "succeeded").length >= 2, 10_000, "both runs");
	await until(() => rt.spend.personaToday("a").tokens > 0 && rt.spend.personaToday("b").tokens > 0, 5000, "the counts");
	assert.equal(rt.modelIdOf("b"), "faux-2");
	await rt.close();
	assert.deepEqual(seen.get("a"), { model: "faux-1", reasoning: undefined });
	assert.equal(seen.get("b")!.model, "faux-2");
	assert.equal(seen.get("b")!.reasoning, "high");
});

test("a model other than the default that does not answer holds only its personas, with one notice each way", async () => {
	const house = makeHouse({ a: persona("A."), b: persona("B.", "  model: big\n") }, TWO);
	let down = true;
	const probeOther = async (name: string) => (name === "big" && down ? "the model's server is unreachable: ECONNREFUSED" : undefined);
	const step: FauxResponseFactory = () => fauxAssistantMessage([fauxText("ok")]);
	const { rt, logs } = await openRuntime(house, Array.from({ length: 10 }, () => step), { modelChoice: resolveModel(loadConfig(house.root, {})), probeOther }, two());
	rt.start();
	message(house, "b", "wait for big");
	message(house, "a", "go");
	await until(() => recs(house.root).some((r) => r.persona === "a" && r.status === "succeeded"), 10_000, "a's run");
	await until(() => logs.some((l) => l.includes("EVENT model-held b: model big does not answer")), 5000, "b held");
	assert.ok(!recs(house.root).some((r) => r.persona === "b"), "b did not start");
	const inbox = () => fs.readdirSync(house.inbox(house.owner.id));
	const downNotice = inbox().find((n) => n.startsWith("model-down-big-"));
	assert.ok(downNotice, "one down notice");
	assert.match(fs.readFileSync(path.join(house.inbox(house.owner.id), downNotice!), "utf8"), /The model big is unreachable: .*b waits until it answers; the other bots run\./);
	down = false;
	await rt.probeNow();
	await until(() => recs(house.root).some((r) => r.persona === "b" && r.status === "succeeded"), 10_000, "b's run once big answers");
	assert.ok(inbox().some((n) => n.startsWith("model-up-big-")), "one up notice");
	await rt.close();
});

test("a session that moves to a model with less room starts over; one that fits goes on there", async () => {
	const yaml = `models:\n${entry("small")}${entry("big", "    context_window: 98304\n    max_tokens: 12288\n")}default_model: small\n`;
	const house = makeHouse({ c: persona("C."), d: persona("D.") }, yaml);
	const step: FauxResponseFactory = () => fauxAssistantMessage([fauxText("ok")]);
	const { rt, logs } = await openRuntime(house, Array.from({ length: 10 }, () => step), { modelChoice: resolveModel(loadConfig(house.root, {})) }, two());
	rt.start();
	message(house, "c", "one");
	message(house, "d", "one");
	await until(() => recs(house.root).filter((r) => r.status === "succeeded").length >= 2, 10_000, "the first runs");
	const convs = async () => (await rt.harness.snapshot(IndexDoc, context))!.personas;
	const [c0, d0] = [(await convs()).c[0].conv, (await convs()).d[0].conv];
	// c's session is past big's threshold (39321 at 98304 and 12288), d's is small.
	await rt.harness.commit(async (tx) => void ((await tx.doc(ConvDoc, c0)).tokens = 45_000), context);
	for (const id of ["c", "d"]) fs.writeFileSync(path.join(house.root, "personas", id, "persona.md"), persona(id.toUpperCase() + ".", "  model: big\n"));
	await until(() => rt.personas.personas.get("c")?.model === "big" && rt.personas.personas.get("d")?.model === "big", 5000, "the new model");
	message(house, "c", "two");
	message(house, "d", "two");
	await until(() => recs(house.root).filter((r) => r.status === "succeeded").length >= 4, 10_000, "the second runs");
	const after = await convs();
	assert.equal(after.c.length, 2, "c starts a new session");
	assert.equal(after.c[0].reason, "model");
	assert.ok(logs.some((l) => l.includes("EVENT session-new c: its session of 45000 tokens does not fit model big, which compacts at 39321")));
	assert.equal(after.d.length, 1, "d goes on in its session");
	assert.equal(after.d[0].conv, d0);
	assert.equal((await (await rt.harness.conversation(d0, context))!.agent(context)).model?.modelId, "faux-2");
	await rt.close();
});

test("the Setup page writes bots.model, and null where there is none adds no line", () => {
	const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "pm-root-"));
	const load = (t: string) => loadPersona(root, "p", t, { models: new Set(["small", "big"]) });
	const raw = "---\ndescription: x\nbots:\n  turns: 3\n---\nBody.\n";
	const set = withSettings(raw, { model: "big" }, load);
	assert.equal(set.text, raw.replace("bots:\n", "bots:\n  model: big\n"));
	assert.equal(set.persona.model, "big");
	assert.equal(withSettings(set.text, { model: null }, load).persona.model, undefined);
	assert.equal(withSettings(raw, { model: null }, load).text, raw, "no model: null line where there was no model");
	assert.throws(() => withSettings(raw, { model: "huge" }, load), /no model named huge/);
});
