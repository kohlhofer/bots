// The house's model: the migration block frozen against the settings a house ran on before the model block, the budget, the key and the no-model state.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { piArgs, writeAgentDir } from "../src/build.ts";
import { budgetFor, compactionFor, LEGACY_BUDGET } from "../src/budget.ts";
import { loadConfig } from "../src/config.ts";
import { buildModel, houseModels, modelKey, modelObject, modelRef, NO_MODEL, probeFor, probeModel, probeSaid, readModelKey, resolveModel, THINKING_LEVEL, keyOverPlainHttp } from "../src/model.ts";

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "pibots-model-"));

// The block that reproduces what the house ran on before bots.yaml had a model block (the maintainer runbook, which is not in this repository). The model object is what Pi Durable
// stores and looks up again: a conversation made under the old settings must find the same provider, id, thinking level and numbers.
const MIGRATION = `model: {api: openai-completions, provider: omlx, base_url: https://studio.example:8443/v1, id: Thinklite-27B-oQ6-mtp, key_file: omlx_key, thinking: xhigh, context_window: 262144, max_tokens: 32768, images: true, compat: {supportsReasoningEffort: true, thinkingFormat: qwen}}\n`;
const migrated = () => {
	const d = dir();
	fs.writeFileSync(path.join(d, "bots.yaml"), MIGRATION);
	return loadConfig(d, {});
};

test("the migration block gives the model object, ref, thinking level and budget the house ran on, field for field", () => {
	const choice = resolveModel(migrated());
	const s = choice.settings!;
	assert.equal(choice.warn, undefined);
	assert.deepEqual(modelRef(s), { provider: "omlx", modelId: "Thinklite-27B-oQ6-mtp" });
	assert.equal(s.thinking, "xhigh");
	assert.equal(THINKING_LEVEL, "xhigh", "and a runtime given no settings asks for the same level");
	const expected = {
		id: "Thinklite-27B-oQ6-mtp",
		name: "Thinklite-27B-oQ6-mtp",
		api: "openai-completions",
		provider: "omlx",
		baseUrl: "https://studio.example:8443/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 262_144,
		maxTokens: 32_768,
		compat: { supportsDeveloperRole: false, supportsReasoningEffort: true, thinkingFormat: "qwen", supportsStore: false },
		thinkingLevelMap: { xhigh: "xhigh" },
	};
	assert.deepEqual(modelObject(s), expected);
	assert.deepEqual(houseModels(s, {}).getModel("omlx", "Thinklite-27B-oQ6-mtp"), expected, "the model Pi Durable looks up is the same object");
	assert.deepEqual(compactionFor(budgetFor(s.contextWindow, s.maxTokens)), compactionFor(LEGACY_BUDGET), "compaction and the stop lines are today's");
	assert.equal(migrated().sessionCompactTokens, 100_000);
	assert.equal(s.keyFile, "omlx_key", "the key stays where it is");
});

test("the migration block's build: pi's agent dir and arguments", () => {
	const m = buildModel(resolveModel(migrated()).settings)!;
	assert.deepEqual(m, {
		api: "openai-completions",
		provider: "omlx",
		id: "Thinklite-27B-oQ6-mtp",
		baseUrl: "https://studio.example:8443/v1",
		keyEnv: "BOTS_MODEL_KEY",
		keyless: false,
		reasoning: true,
		contextWindow: 262_144,
		maxTokens: 32_768,
		compat: { supportsDeveloperRole: false, supportsStore: false, supportsReasoningEffort: true, thinkingFormat: "qwen" },
	});
	const out = dir();
	try {
		writeAgentDir(out, { ...m, id: "m", baseUrl: "https://h.example:8443/v1" });
		assert.equal(
			fs.readFileSync(path.join(out, "models.json"), "utf8"),
			`{
  "providers": {
    "omlx": {
      "baseUrl": "https://h.example:8443/v1",
      "api": "openai-completions",
      "apiKey": "$BOTS_MODEL_KEY",
      "models": [
        {
          "id": "m",
          "name": "m",
          "reasoning": true,
          "input": [
            "text"
          ],
          "contextWindow": 262144,
          "maxTokens": 32768,
          "compat": {
            "supportsDeveloperRole": false,
            "supportsStore": false,
            "supportsReasoningEffort": true,
            "thinkingFormat": "qwen"
          }
        }
      ]
    }
  }
}
`,
		);
		assert.equal(fs.readFileSync(path.join(out, "settings.json"), "utf8"), `{\n  "defaultProvider": "omlx",\n  "defaultModel": "m",\n  "packages": [],\n  "quietStartup": true\n}\n`);
	} finally {
		fs.rmSync(out, { recursive: true, force: true });
	}
	assert.deepEqual(piArgs("omlx", "m").slice(0, 8), ["-p", "--mode", "json", "--no-session", "--provider", "omlx", "--model", "m"]);
});

test("no model block: no model, no default, no environment path, and a probe that answers without a request", async () => {
	const choice = resolveModel(loadConfig(dir(), {}));
	assert.equal(choice.settings, undefined);
	assert.equal(choice.why, NO_MODEL);
	assert.match(choice.why!, /^no model configured: choose one in Settings, Model \(or add a model block to bots\.yaml\), then restart bots$/);
	assert.deepEqual(modelRef(undefined), { provider: "none", modelId: "none" });
	assert.deepEqual(houseModels(undefined).getModels(), []);
	assert.equal(buildModel(undefined), undefined);
	assert.equal(await probeFor(choice)(), NO_MODEL);
});

const withBlock = (lines: string) => {
	const d = dir();
	fs.writeFileSync(path.join(d, "bots.yaml"), `model:\n${lines.split("\n").map((l) => `  ${l}`).join("\n")}\n`);
	return loadConfig(d, {});
};

test("warnings: a small window, and a key over plain http to another host", () => {
	assert.match(resolveModel(withBlock("base_url: http://127.0.0.1:1/v1\nid: m\ncontext_window: 98304")).warn!, /model\.context_window is below 131072/);
	assert.equal(resolveModel(withBlock("base_url: http://127.0.0.1:1/v1\nid: m\nkey_file: k")).warn, undefined, "loopback is fine");
	assert.match(resolveModel(withBlock("base_url: http://models.example/v1\nid: m\nkey_file: k")).warn!, /key is sent over plain http/);
	assert.equal(resolveModel(withBlock("base_url: http://models.example/v1\nid: m")).warn, undefined, "no key, nothing sent");
	assert.equal(resolveModel(withBlock("base_url: https://models.example/v1\nid: m\nkey_file: k")).warn, undefined);
});

test("a configured model: the object, the ref, the budget, the build's view", () => {
	const settings = resolveModel(withBlock("provider: omlx\nbase_url: http://127.0.0.1:1/v1\nid: m\nthinking: xhigh\nimages: true\nkey_file: omlx_key")).settings!;
	assert.deepEqual(modelRef(settings), { provider: "omlx", modelId: "m" });
	const m = modelObject(settings);
	assert.equal(m.reasoning, true);
	assert.deepEqual(m.input, ["text", "image"]);
	assert.deepEqual(m.thinkingLevelMap, { xhigh: "xhigh" });
	assert.equal(m.contextWindow, 131_072);
	assert.equal(m.maxTokens, 16_384);
	const b = buildModel(settings)!;
	assert.equal(b.keyEnv, "BOTS_MODEL_KEY");
	assert.equal(b.keyless, false);
	assert.deepEqual(b.compat, { supportsDeveloperRole: false, supportsStore: false });
	const plain = resolveModel(withBlock("base_url: http://127.0.0.1:1/v1\nid: m")).settings!;
	assert.equal(modelObject(plain).reasoning, false);
	assert.deepEqual(modelObject(plain).input, ["text"]);
	assert.equal("thinkingLevelMap" in modelObject(plain), false);
	assert.equal(buildModel(plain)!.keyless, true);
});

test("a model's key is its key_file in ~/.config/bots, read on every call, and never the environment's", () => {
	const home = dir();
	const settings = resolveModel(withBlock("base_url: http://127.0.0.1:1/v1\nid: m\nkey_file: my_key")).settings!;
	const env = { HOME: home, OMLX_API_KEY: "not-this", BOTS_MODEL_KEY: "nor-this" };
	assert.equal(modelKey(settings, env), undefined, "no file, no key");
	fs.mkdirSync(path.join(home, ".config", "bots"), { recursive: true });
	fs.writeFileSync(path.join(home, ".config", "bots", "my_key"), "first\n");
	assert.equal(modelKey(settings, env), "first");
	fs.writeFileSync(path.join(home, ".config", "bots", "my_key"), "second\n");
	assert.equal(modelKey(settings, env), "second", "a new key needs no restart");
	const keyless = resolveModel(withBlock("base_url: http://127.0.0.1:1/v1\nid: m")).settings!;
	assert.equal(modelKey(keyless, env), undefined, "no key_file: no key is sent");
});

test("a key file others can read is set to 0600 with a WARN and still read; a link is refused with the reason, and the probe says it", async () => {
	const home = dir();
	const folder = path.join(home, ".config", "bots");
	fs.mkdirSync(folder, { recursive: true });
	const settings = resolveModel(withBlock("base_url: http://127.0.0.1:1/v1\nid: m\nkey_file: my_key")).settings!;
	const env = { HOME: home };
	const file = path.join(folder, "my_key");
	fs.writeFileSync(file, "the-key-value\n", { mode: 0o644 });
	fs.chmodSync(file, 0o644);
	const warns: string[] = [];
	assert.deepEqual(readModelKey(settings, env, (l) => warns.push(l)), { key: "the-key-value" });
	assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	assert.deepEqual(warns, [`WARN ${file} could be read by others (mode 0644); it is now 0600`]);
	fs.rmSync(file);
	const target = path.join(home, "planted");
	fs.writeFileSync(target, "planted-key", { mode: 0o600 });
	fs.symlinkSync(target, file);
	warns.length = 0;
	const r = readModelKey(settings, env, (l) => warns.push(l));
	assert.equal(r.key, undefined, "a link is never read");
	assert.match(r.problem!, /my_key is a symbolic link: bots reads it only from a real file of yours/);
	assert.match(warns[0], /^WARN the model's key is not read: .*symbolic link/);
	assert.equal(modelKey(settings, env), undefined);
	const probe = await probeModel(settings, env);
	assert.equal(probe.ok, false);
	assert.match((probe as { why: string }).why, /symbolic link/);
});

test("probeSaid words every kind of not-ready probe, and only a refusal names where the key is read from", () => {
	const url = "http://m/v1/models";
	assert.equal(probeSaid({ ok: false, kind: "down", why: "x", url, code: "ECONNREFUSED" }, "m"), "no answer (ECONNREFUSED)");
	assert.equal(probeSaid({ ok: false, kind: "unlisted", why: "x", url, status: 200, listed: [] }, "qwen"), "answered 200 and does not list qwen");
	assert.equal(probeSaid({ ok: false, kind: "refused", why: "x", url, status: 401 }, "m", "~/.config/bots/my_key"), "answered 401: the server refused the key in ~/.config/bots/my_key");
	assert.match(probeSaid({ ok: false, kind: "refused", why: "x", url, status: 401 }, "m"), /\(no key_file\)/);
	assert.equal(probeSaid({ ok: false, kind: "key", why: "x", url }, "m"), "no key");
});

test("keyOverPlainHttp: a key over plain http to a host that is not this computer, and nothing else", () => {
	const s = (baseUrl: string, keyFile?: string) => ({ baseUrl, ...(keyFile ? { keyFile } : {}) });
	assert.equal(keyOverPlainHttp(s("http://models.example/v1", "model_key")), true);
	assert.equal(keyOverPlainHttp(s("http://models.example/v1")), false, "no key");
	assert.equal(keyOverPlainHttp(s("https://models.example/v1", "model_key")), false);
	for (const host of ["127.0.0.1", "127.8.9.10", "localhost", "[::1]"]) assert.equal(keyOverPlainHttp(s(`http://${host}:11434/v1`, "model_key")), false, host);
	// A name that only starts like loopback is another computer's, and so is an address outside 127.0.0.0/8.
	for (const host of ["127.0.0.1.evil.example", "127.evil.example", "128.0.0.1", "[::2]", "[::ffff:10.0.0.5]"]) assert.equal(keyOverPlainHttp(s(`http://${host}:11434/v1`, "model_key")), true, host);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-kh-"));
	fs.writeFileSync(path.join(dir, "bots.yaml"), "model:\n  base_url: http://models.example/v1\n  id: q\n  key_file: k\n");
	assert.match(resolveModel(loadConfig(dir, {})).warn ?? "", /plain http/);
});

test("probeModel asks through the fetcher it is given, and words a refusal, a redirect and no answer", async () => {
	const home = dir();
	fs.mkdirSync(path.join(home, ".config", "bots"), { recursive: true });
	fs.writeFileSync(path.join(home, ".config", "bots", "my_key"), "k\n", { mode: 0o600 });
	const settings = resolveModel(withBlock("base_url: http://127.0.0.1:1/v1\nid: m\nkey_file: my_key")).settings!;
	const env = { HOME: home };
	const asked: string[] = [];
	const answer = (status: number, body: unknown) => (async (url: string | URL | Request, init?: RequestInit) => {
		asked.push(`${url} ${new Headers(init?.headers).get("authorization")}`);
		return new Response(JSON.stringify(body), { status });
	}) as typeof fetch;
	assert.deepEqual(await probeModel(settings, env, answer(200, { data: [{ id: "m" }] })), { ok: true, url: "http://127.0.0.1:1/v1/models", status: 200, listed: ["m"] });
	assert.deepEqual(asked, ["http://127.0.0.1:1/v1/models Bearer k"], "the fetcher, not the global fetch, with the key");
	const refused = await probeModel(settings, env, answer(401, {}));
	assert.equal(refused.ok === false && refused.kind, "refused");
	const throws = (err: unknown) => (async () => Promise.reject(err)) as typeof fetch;
	const redirect = await probeModel(settings, env, throws(new TypeError("fetch failed", { cause: new Error("unexpected redirect") })));
	assert.equal(redirect.ok === false && redirect.kind, "redirect");
	const down = await probeModel(settings, env, throws(new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) })));
	assert.deepEqual(down.ok === false && [down.kind, down.code, down.why], ["down", "ECONNREFUSED", "the model's server is unreachable: ECONNREFUSED"]);
	const slow = await probeModel(settings, env, throws(Object.assign(new Error("t"), { name: "TimeoutError" })));
	assert.equal(slow.ok === false && slow.code, "no answer in 10 seconds");
});
