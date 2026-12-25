// The Settings page's builder, over fake envs: the model without its key, the plugins as declared with who uses each tool, and the one thing a URL may show.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { NO_MODEL, resolveModel, type ModelSettings } from "../src/model.ts";
import { installPlugins, loadPlugins, pluginEnv, type PluginLoad } from "../src/plugin.ts";
import { checkView, plainUrl, pluginsKey, settingsView, tilde, type SettingsEnv, type SettingsPersona } from "../src/settings.ts";
import { reservedNames } from "../src/tools/index.ts";
import { makeHouse } from "./helpers.ts";
import { echo } from "./fixtures/plugins/tool.ts";
import { packageVersion } from "../src/release.ts";

const SECRET = "sk-scratch-key-DO-NOT-SHOW-9f3a";
const home = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-settings-home-"));
fs.mkdirSync(path.join(home, ".config", "bots"), { recursive: true });
fs.writeFileSync(path.join(home, ".config", "bots", "model_key"), `${SECRET}\n`);
fs.writeFileSync(path.join(home, ".config", "bots", "empty_key"), "\n");

const model = (lines: string): ModelSettings => {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-settings-cfg-"));
	fs.writeFileSync(path.join(d, "bots.yaml"), `model:\n  base_url: http://127.0.0.1:11434/v1\n  id: qwen\n${lines}`);
	return resolveModel(loadConfig(d, {})).settings!;
};

/** Plugins installed from objects, so a check can count its calls. */
function installed(plugins: { name: string; spec?: string; tools: ReturnType<typeof echo>[] }[]) {
	const house = makeHouse({});
	const loads: PluginLoad[] = plugins.map((p) => ({ spec: p.spec ?? `/x/${p.name}`, path: p.spec ?? `/x/${p.name}`, state: "loaded", plugin: { name: p.name, description: `About ${p.name}.`, tools: () => p.tools } }));
	return installPlugins(loads, pluginEnv(house, () => {}, Date.now), { names: new Set(["shell"]), prefixes: ["bots_"] });
}

const personas = (...p: [string, string[], string[]?][]): SettingsPersona[] => p.map(([id, tools, helperTools]) => ({ id, name: id.toUpperCase(), tools, helperTools: helperTools ?? [] }));

function env(over: Partial<SettingsEnv> = {}): SettingsEnv {
	return {
		model: model("  key_file: model_key\n"),
		modelState: true,
		sessionCompactTokens: 65536,
		listed: [],
		off: [],
		bundled: [],
		plugins: installed([]),
		pluginsKey: "listed",
		personas: [],
		repoPlugins: "/repo/plugins",
		startedAt: "2026-11-22T10:00:00.000+00:00",
		sha: "7f9adf2",
		house: path.join(home, "Bots"),
		secrets: "keychain",
		home,
		...over,
	};
}

test("the model block shows what runs and says only whether its key was found, with the file's name", () => {
	const v = settingsView(env());
	assert.deepEqual(v.model, {
		configured: true,
		state: "ok",
		why: null,
		provider: "house",
		name: "default",
		kind: "openai",
		kind_label: "OpenAI-compatible server",
		id: "qwen",
		base_url: "http://127.0.0.1:11434/v1",
		thinking: "off",
		chat_thinking: null,
		context_window: 131072,
		max_tokens: 16384,
		images: false,
		key: { source: "file", file: "model_key", found: true },
		hosted: false,
		run_stops_at_tokens: v.model.run_stops_at_tokens,
		session_compact_tokens: 65536,
	});
	const text = JSON.stringify(v);
	assert.ok(!text.includes(SECRET), "the key is not in the view");
	assert.ok(!text.includes(home), "no path of the key's folder, nor the home folder as an absolute path");
	assert.ok(!text.includes(".config"));
});

test("a key file that is missing or empty is not found, and no key_file means none", () => {
	assert.deepEqual((settingsView(env({ model: model("  key_file: absent_key\n") })).model as { key: unknown }).key, { source: "file", file: "absent_key", found: false });
	assert.deepEqual((settingsView(env({ model: model("  key_file: empty_key\n") })).model as { key: unknown }).key, { source: "file", file: "empty_key", found: false });
	assert.deepEqual((settingsView(env({ model: model("") })).model as { key: unknown }).key, { source: "none", file: null, found: false });
});

test("the model's state is ok, checking or why not, and no model block says so", () => {
	assert.equal(settingsView(env({ modelState: undefined })).model.state, "checking");
	const down = settingsView(env({ modelState: "the model's server is unreachable: ECONNREFUSED" })).model;
	assert.equal(down.state, "unreachable");
	assert.equal(down.why, "the model's server is unreachable: ECONNREFUSED");
	assert.deepEqual(settingsView(env({ model: undefined })).model, { configured: false, state: "unreachable", why: NO_MODEL });
});

test("a URL shows no user name, password, query or fragment, and a path under home shows as ~", () => {
	assert.equal(plainUrl("https://u:tok@host.example/x/y.git?token=abc#frag"), "https://host.example/x/y.git");
	assert.equal(plainUrl("not a url"), "");
	const s = model("");
	s.baseUrl = "https://user:pw@models.example/v1?key=zzz";
	const v = JSON.stringify(settingsView(env({ model: s })));
	assert.ok(!/user|pw@|zzz/.test(v));
	assert.equal(tilde(`${home}/code/weather`, home), "~/code/weather");
	assert.equal(tilde("/opt/x", home), "/opt/x");
	assert.equal(tilde("/", "/"), "/", "a home of / is not a prefix of everything");
});

test("a plugin's tool is shown with what it declares, whether it is available now, and who uses it", () => {
	let calls = 0;
	let why: string | undefined;
	const plugins = installed([
		{
			name: "moon",
			spec: "/repo/plugins/moon",
			tools: [echo("moon_phase", { effect: "read", taints: false, workers: true, label: "Moon", line: "Says the moon's phase" }), echo("moon_x", { effect: "write", available: () => (calls++, why) })],
		},
	]);
	const ps = personas(["ops", ["moon_phase", "moon_x"], ["moon_phase"]], ["news", ["moon_x", "oc"]], ["idle", []]);
	const e = env({ plugins, personas: ps });
	calls = 0; // installing the plugin asked once
	const first = settingsView(e).plugins.items[0];
	assert.equal(calls, 1);
	assert.equal(first.name, "moon");
	assert.equal(first.in_repo, true);
	assert.equal(first.description, "About moon.");
	const [phase, x] = first.tools;
	assert.equal(phase.says, "says it changes nothing outside the house, workers may use it");
	assert.equal(phase.available, null);
	assert.deepEqual(phase.used_by, [{ id: "ops", name: "OPS" }]);
	assert.deepEqual(phase.helpers_of, [{ id: "ops", name: "OPS" }]);
	assert.deepEqual(x.used_by.map((u) => u.id), ["ops", "news"]);
	assert.equal(x.says, "acts outside the house (declared), brings in outside text");
	// The check runs again on the next read: it is asked now, never kept from the start.
	why = "Needs a program that is not here.";
	const second = settingsView(e).plugins.items[0].tools[1];
	assert.equal(calls, 2);
	assert.equal(second.available, why);
	// A persona that names a tool nothing gives.
	assert.deepEqual(settingsView(e).plugins.missing, [{ persona: "news", name: "NEWS", tools: ["oc"] }]);
});

test("a plugin from elsewhere is not in the repo, a tool left out for its name is listed, and a plugin's check answer is cleaned", () => {
	const plugins = installed([
		{ name: "weather", spec: `${home}/code/weather`, tools: [echo("shell", { effect: "read", taints: false }), echo("fine_tool", { effect: "read", taints: false, warning: "Careful", available: () => "Needs a thing\u001b[2J gone" })] },
	]);
	const p = settingsView(env({ plugins })).plugins.items[0];
	assert.equal(p.in_repo, false);
	assert.equal(p.spec, "~/code/weather");
	assert.equal(p.skipped.length, 1);
	assert.equal(p.skipped[0].name, "shell");
	assert.match(p.skipped[0].why, /core tool/);
	assert.ok(!JSON.stringify(p).includes("\u001b"), "a control character in a check's answer is made visible, not passed on");
	assert.match(p.tools[0].available ?? "", /^Needs a thing/);
});

test("the plugins key is listed, empty or absent, from the config", () => {
	const key = (yaml: string) => {
		const d = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-settings-cfg-"));
		fs.writeFileSync(path.join(d, "bots.yaml"), yaml);
		return pluginsKey(loadConfig(d, {}));
	};
	assert.equal(key("plugins:\n  - /repo/plugins/moon\n"), "listed");
	assert.equal(key("plugins:\n"), "empty");
	assert.equal(key(""), "absent");
});

test("this computer shows the version, the commit, the house folder and the kind of secret store, and nothing else", () => {
	assert.deepEqual(settingsView(env()).computer, { version: packageVersion(), sha: "7f9adf2", house: "~/Bots", started_at: "2026-11-22T10:00:00.000+00:00", secrets: { kind: "keychain" } });
	assert.deepEqual(settingsView(env({ sha: null, secrets: "file", house: "/srv/bots" })).computer, { version: packageVersion(), sha: null, house: "/srv/bots", started_at: "2026-11-22T10:00:00.000+00:00", secrets: { kind: "file" } });
});

test("checkView words an answer, and a refusal names the key file only; ids it lists are cut, counted and cleaned", () => {
	const s = model("  key_file: model_key\n");
	const ok = checkView({ ok: true, url: "http://u:p@127.0.0.1:11434/v1/models?x=1", status: 200, listed: ["qwen"] }, s, "2026-11-22T14:02:00") as { not_checked: string };
	assert.deepEqual({ ...ok, not_checked: undefined }, { ok: true, url: "http://127.0.0.1:11434/v1/models", status: 200, said: "answered 200 and lists qwen", checked_at: "2026-11-22T14:02:00", not_checked: undefined });
	assert.match(String(ok.not_checked), /^Not checked: that the model calls tools/);
	const ids = Array.from({ length: 25 }, (_, i) => (i === 0 ? `bad\u001b[2Jid${"x".repeat(300)}` : `m${i}`));
	const no = checkView({ ok: false, kind: "unlisted", why: "w", url: "http://127.0.0.1:11434/v1/models", status: 200, listed: ids }, s, "t") as { listed: string[]; listed_count: number; said: string };
	assert.equal(no.listed.length, 20);
	assert.equal(no.listed_count, 25);
	assert.equal(no.said, "answered 200 and does not list qwen");
	assert.ok(no.listed[0].length <= 260 && !no.listed[0].includes("\u001b"));
	const refused = checkView({ ok: false, kind: "refused", why: "w", url: "http://x/v1/models", status: 401 }, s, "t") as { said: string };
	assert.equal(refused.said, "answered 401: the server refused the key in model_key");
	assert.ok(!JSON.stringify(refused).includes(".config"));
});

// Loaded for the reader: the repo's own plugins give names the plan's scratch house uses.
test("the repo's two plugins load and show as coming with bots", async () => {
	const repo = path.resolve(import.meta.dirname, "..", "plugins");
	const house = makeHouse({});
	const loads = await loadPlugins([path.join(repo, "moon"), path.join(repo, "local-tools")], house.root);
	const plugins = installPlugins(loads, pluginEnv(house, () => {}, Date.now), reservedNames([]));
	const items = settingsView(env({ plugins, repoPlugins: repo })).plugins.items;
	assert.deepEqual(items.map((i) => [i.name, i.in_repo]), [["moon", true], ["local-tools", true], ["openai", true], ["chatgpt", true], ["anthropic", true]]);
});

test("the model provider is listed as always on, and says whether the house's model runs through it", () => {
	const view = (m: ModelSettings | undefined) => settingsView(env({ model: m })).plugins.items.find((i) => i.name === "openai")!;
	const on = view(model("  key_file: model_key\n"));
	assert.equal(on.on, true);
	assert.equal(on.how, "always");
	assert.equal(on.state, "loaded");
	assert.equal(on.in_repo, true);
	assert.match(on.path ?? "", /plugins\/openai$/);
	assert.deepEqual(on.provides, { label: "OpenAI-compatible server", used: true });
	assert.equal(view(undefined).provides?.used, false, "with no model block it is still on, and carries no model");
});
