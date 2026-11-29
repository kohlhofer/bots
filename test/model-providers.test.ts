// Model providers as plugins: bots.yaml's `models:` list and `default_model:`, the bundled openai provider that reads an entry's server keys, and
// the Settings page's edits of an entry in the list from the fields a provider declares.
import assert from "node:assert/strict";
import { test } from "node:test";
import openai from "../plugins/openai/index.ts";
import { editOnce } from "../src/config-edit.ts";
import { parseConfig } from "../src/config.ts";
import { parseModelEntry } from "../src/model.ts";
import type { PluginProvider } from "../src/plugin-api.ts";
import { providerFor, providers, PROVIDER_PLUGINS } from "../src/providers.ts";
import { changedKeys, modelOps, pageKey } from "../src/settings-fields.ts";

const HOUSE = "/house";
const cfg = (text: string) => parseConfig(text, HOUSE, { HOME: "/home" });
const LIST = "models:\n  - name: local\n    base_url: http://127.0.0.1:8000/v1\n    id: qwen3\n  - name: big\n    base_url: https://openrouter.ai/api/v1/\n    id: x\n    key_file: openrouter_key\n    thinking: low\n    context_window: 262144\ndefault_model: big\n";

test("three providers are bundled, openai first: an entry with no kind is its, and they are the plugins the core imports", () => {
	assert.deepEqual(providers().map((p) => p.kind), ["openai", "chatgpt", "anthropic"]);
	assert.equal(providerFor("openai"), openai.provider);
	assert.ok(PROVIDER_PLUGINS.includes(openai));
	assert.equal(providerFor("gemini"), undefined);
	assert.equal(cfg("model:\n  base_url: http://127.0.0.1:11434/v1\n  id: m\n").model?.kind, "openai");
});

test("models: is a list of named entries; default_model picks the one every persona runs on, and a single entry needs none", () => {
	const c = cfg(LIST);
	assert.equal(c.modelShape, "list");
	assert.deepEqual(c.models.map((m) => m.name), ["local", "big"]);
	assert.equal(c.model?.name, "big");
	assert.equal(c.model?.baseUrl, "https://openrouter.ai/api/v1", "the provider cleans the address");
	assert.equal(c.model?.keyFile, "openrouter_key");
	assert.equal(c.model?.contextWindow, 262144);
	const one = cfg("models:\n  - name: local\n    base_url: http://127.0.0.1:8000/v1\n    id: qwen3\n");
	assert.equal(one.model?.name, "local");
	assert.equal(cfg("models: []\n").model, undefined, "an empty list is no model");
	assert.deepEqual(cfg("").models, []);
	assert.equal(cfg("model:\n  base_url: http://127.0.0.1:11434/v1\n  id: m\n").modelShape, "block");
});

test("a models: list that does not hold together is refused with the key named", () => {
	const bad: [string, RegExp][] = [
		[LIST.replace("default_model: big\n", ""), /default_model is required when models has more than one entry/],
		[LIST.replace("default_model: big", "default_model: huge"), /default_model must name an entry of models: \(local, big\)/],
		[LIST.replace("name: big", "name: local"), /models has two entries named local/],
		[LIST + "model:\n  base_url: http://x/v1\n  id: m\n", /model and models are both set/],
		["default_model: local\n", /there is no models: list/],
		["models:\n  - base_url: http://x/v1\n    id: m\n", /models\[0\]\.name is required/],
		["models:\n  - name: Local\n    base_url: http://x/v1\n    id: m\n", /models\[0\]\.name must be lower case/],
		["models:\n  - name: a\n    kind: gemini\n    id: m\n", /models\[0\]\.kind names no provider: "gemini"/],
		["models:\n  - name: a\n    base_url: http://x/v1\n    id: m\n    colour: red\n", /unknown field `models\[0\]\.colour`/],
		["models:\n  - name: a\n    base_url: http://x/v1/models\n    id: m\n", /models\[0\]\.base_url must be the server's root/],
		["models:\n  - name: a\n    base_url: http://x/v1\n    id: m\n    thinking: high\n    context_window: 98304\n", /models\[0\]\.context_window must be at least 131072 when models\[0\]\.thinking is not off/],
		["model:\n  name: a\n  base_url: http://x/v1\n  id: m\n", /unknown field `model\.name`/],
		["models: local\n", /models must be a list/],
	];
	for (const [text, why] of bad) assert.throws(() => cfg(text), why, text);
});

test("the core reads its keys and hands the rest to the entry's provider, which sees only its own", () => {
	let seen: Record<string, unknown> | undefined;
	const fake: PluginProvider = {
		kind: "fake",
		label: "Fake",
		fields: [{ key: "host", label: "Host", kind: "text", required: true }],
		parse: (raw, { at }) => {
			seen = { ...raw, at };
			return { api: "openai-completions", baseUrl: `https://${raw.host}/v1`, label: "fake" };
		},
		values: (e) => ({ host: new URL(e.baseUrl).host }),
	};
	const s = parseModelEntry({ name: "f", kind: "fake", host: "h.example", id: "m", thinking: "low", context_window: 131072, max_tokens: 16384 }, "bots.yaml", "models[2]", (k) => (k === "fake" ? fake : undefined));
	assert.deepEqual(seen, { host: "h.example", at: "models[2]" });
	assert.equal(s.kind, "fake");
	assert.equal(s.baseUrl, "https://h.example/v1");
	assert.equal(s.provider, "fake");
	assert.equal(s.thinking, "low");
});

test("an entry of the list is edited in place: a value replaced, a key added under the item, a key the page does not write left alone", () => {
	const ops = modelOps({ id: "y", thinking: "medium", key_file: "" }, new Set(["name", "base_url", "id", "key_file", "thinking", "context_window"]), { id: "x", thinking: "low", key_file: "openrouter_key" }, { path: ["models", "1"], kind: "openai" });
	assert.ok(Array.isArray(ops), String(ops));
	let text = LIST;
	for (const op of ops as Exclude<typeof ops, string>) text = editOnce(text, op).text;
	const c = cfg(text);
	assert.equal(c.model?.id, "y");
	assert.equal(c.model?.thinking, "medium");
	assert.equal(c.model?.keyFile, undefined, "an empty key file that is not required takes the key out");
	assert.equal(c.models[0].id, "qwen3");
	const added = editOnce(LIST, { kind: "set", path: ["models", "0", "images"], value: true }).text;
	assert.match(added, /\n {4}id: qwen3\n {4}images: true\n/);
	assert.throws(() => editOnce(LIST, { kind: "set", path: ["models", "5", "id"], value: "z" }), /no such list item/);
	assert.throws(() => editOnce(LIST, { kind: "remove", path: ["models", "0", "name"] }), /does not start its line/);
	assert.equal(modelOps({ base_url: null }, new Set(), {}, { path: ["models", "0"], kind: "openai" }), "models.0.base_url cannot be left out.");
	assert.match(String(modelOps({ compat: {} }, new Set(), {}, { path: ["models", "0"], kind: "openai" })), /models\.0\.compat is not a setting this page changes/);
});

test("a change inside an entry of models: is a page key; the list's shape, a name and the provider's other keys are not", () => {
	const was = { models: [{ name: "local", id: "a" }, { name: "big", id: "x", compat: { a: 1 } }] };
	assert.deepEqual(changedKeys(was, { models: [{ name: "local", id: "b" }, { name: "big", id: "x", compat: { a: 2 } }] }), ["models.0.id", "models.1.compat"]);
	assert.deepEqual(changedKeys(was, { models: [{ name: "local", id: "a" }] }), ["models"]);
	assert.deepEqual(changedKeys(was, { models: [{ name: "other", id: "a" }, { name: "big", id: "x", compat: { a: 1 } }] }), ["models"]);
	assert.ok(pageKey("models.0.id") && pageKey("models.3.key_file") && pageKey("model.base_url"));
	assert.ok(pageKey("models.0.kind"), "the page moves the default entry to another provider");
	assert.ok(!pageKey("models.1.compat") && !pageKey("models.0.name") && !pageKey("models") && !pageKey("default_model"));
});
