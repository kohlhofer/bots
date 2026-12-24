// A plugin's settings on the Settings page (PluginConfig.settings): GET /api/settings lists them by plugin, POST /api/settings/change stages them
// with the same checks a start makes (the plugin's own parse among them), and a staged file that changes the rest of the plugin's key is refused.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { readCandidate } from "../src/config-apply.ts";
import { changeLabels, changedKeys, deepKeys, keyFileClash, pageKey, pluginFields } from "../src/settings-fields.ts";
import { parseConfig } from "../src/config.ts";
import { loadPlugins } from "../src/plugin.ts";
import { FIXTURES, rig } from "./settings-rig.ts";
import { makeHouse, persona, TASKS_DIR, NO_VOICE } from "./helpers.ts";

const DIAL = path.join(FIXTURES, "dial");
const BASE = `# the house\nconcurrency: 1\nhop_limit: 4\nplugins: [${DIAL}, ${TASKS_DIR}]\ndial:\n  name: one  # who\n  secret: s\n`;
const change = (r: Awaited<ReturnType<typeof rig>>, set: Record<string, unknown>) => r.call("POST", "/api/settings/change", { set });

test("the General tab gets each loaded plugin's settings: the value in the file, the running one and the default", async () => {
	const r = await rig({ yaml: BASE + "tasks_daily: 30\n", plugins: [DIAL, TASKS_DIR] });
	try {
		const all = (await r.get()).body.edit.fields.plugins;
		const ps = all.filter((p: { on: boolean }) => p.on);
		assert.deepEqual(ps.map((p: { plugin: string; place: string }) => [p.plugin, p.place]), [["dial", "general"], ["tasks", "general"]]);
		const dial = ps[0].fields;
		assert.deepEqual(dial.map((f: { id: string }) => f.id), ["dial.level", "dial.loud", "dial.tone", "dial.name", "dial.who"]);
		assert.deepEqual([dial[0].file, dial[0].default, dial[3].file, dial[3].required], [null, 3, "one", true]);
		assert.deepEqual([ps[1].fields[0].id, ps[1].fields[0].file, ps[1].fields[0].running, ps[1].fields[0].default], ["tasks_daily", 30, 30, 20]);
	} finally {
		await r.close();
	}
});

test("a plugin's settings are staged into its key, comments kept; empty removes a field, and the rest of the block is never touched", async () => {
	const r = await rig({ yaml: BASE, plugins: [DIAL, TASKS_DIR] });
	try {
		const a = await change(r, { "dial.level": 5, "dial.loud": true, "dial.tone": "warm", tasks_daily: 7 });
		assert.equal(a.status, 200, JSON.stringify(a.body));
		assert.deepEqual(a.body.changes, ["Level", "Loud", "Tone", "Tasks a day"]);
		let text = readCandidate(r.root)!.text;
		assert.match(text, /dial:\n  name: one  # who\n  secret: s\n  level: 5\n  loud: true\n  tone: "?warm"?\n/);
		assert.match(text, /tasks_daily: 7/);
		assert.equal(r.yaml(), BASE, "bots.yaml waits for Apply");
		assert.equal((await change(r, { "dial.tone": null })).status, 200);
		text = readCandidate(r.root)!.text;
		assert.doesNotMatch(text, /tone/);
		assert.match(text, /secret: s/);
	} finally {
		await r.close();
	}
});

test("a value of the wrong kind, one the plugin's parse refuses, or a required field left out is refused with its sentence and not staged", async () => {
	const r = await rig({ yaml: BASE, plugins: [DIAL, TASKS_DIR] });
	try {
		const cases: [Record<string, unknown>, RegExp][] = [
			[{ "dial.level": 0 }, /Level must be a whole number, at least 1/],
			[{ "dial.level": 12 }, /dial\.level must be 9 or less/],
			[{ "dial.loud": "yes" }, /Loud must be yes or no/],
			[{ "dial.tone": "hot" }, /Tone must be one of warm, cool/],
			[{ "dial.name": null }, /Name cannot be left out/],
			[{ "dial.secret": "x" }, /not a setting this page changes/],
			[{ tasks_daily: -1 }, /Tasks a day must be a whole number/],
			[{ "dial.who": "nobody" }, /Who must be one of the house's personas/],
		];
		for (const [set, why] of cases) {
			const a = await change(r, set);
			assert.equal(a.status, 400, JSON.stringify(set));
			assert.match(a.body.error, why, JSON.stringify(set));
		}
		assert.equal(readCandidate(r.root), undefined);
	} finally {
		await r.close();
	}
});

test("a plugin that is not loaded has no settings on the page and its key cannot be set from it", { skip: NO_VOICE }, async () => {
	const r = await rig({ yaml: "# the house\nconcurrency: 1\n", plugins: [] });
	try {
		// Only the bundled plugins with settings are offered while their key is absent, off: two on the Model tab, the digest on General.
		const ps = (await r.get()).body.edit.fields.plugins;
		assert.deepEqual(ps.map((p: { plugin: string; on: boolean; place: string }) => [p.plugin, p.on, p.place]), [["voice", false, "model"], ["embeddings", false, "model"], ["digest", false, "general"], ["companion", false, "general"]]);
		assert.equal((await change(r, { tasks_daily: 5 })).status, 400);
	} finally {
		await r.close();
	}
});

test("changedKeys looks inside a plugin's block only for a plugin whose settings live there, so a field is told from the rest", async () => {
	const plugged = pluginFields((await loadPlugins([DIAL, TASKS_DIR], makeHouse({}).root)).flatMap((l) => (l.plugin ? [{ name: l.plugin.name, plugin: l.plugin }] : [])));
	const was = { dial: { name: "a", secret: "s" }, tasks_daily: 1 };
	assert.deepEqual(changedKeys(was, { dial: { name: "b", secret: "t" }, tasks_daily: 2 }, deepKeys(plugged)), ["dial.name", "dial.secret", "tasks_daily"]);
	assert.deepEqual(changedKeys(was, { dial: { name: "b", secret: "s" }, tasks_daily: 1 }), ["dial"], "without it, the block as a whole");
	assert.deepEqual(changeLabels(was, { dial: { name: "b", secret: "s" }, tasks_daily: 2 }, plugged), ["Name", "Tasks a day"], "in the order the plugins declare them");
});

test("a loaded plugin's fields are keys the page writes, and the rest of its block is not; a plugin whose fields do not hold together is refused", async () => {
	const plugged = pluginFields((await loadPlugins([DIAL], makeHouse({}).root)).flatMap((l) => (l.plugin ? [{ name: l.plugin.name, plugin: l.plugin }] : [])));
	assert.deepEqual([pageKey("dial.level", plugged), pageKey("dial.secret", plugged), pageKey("dial.level")], [true, false, false]);
	const [bad] = await loadPlugins([path.join(FIXTURES, "badsettings")], makeHouse({}).root);
	assert.equal(bad.state, "refused");
	assert.match(bad.error!, /two fields have the same at/);
});

test("a persona field takes one of the house's personas", async () => {
	const r = await rig({ yaml: BASE, plugins: [DIAL, TASKS_DIR], personas: { ops: persona("Ops.", "") } });
	try {
		const a = await change(r, { "dial.who": "ops" });
		assert.equal(a.status, 200, JSON.stringify(a.body));
		assert.match(readCandidate(r.root)!.text, /who: "?ops"?/);
	} finally {
		await r.close();
	}
});

const MODEL = "# the house\nconcurrency: 1\nmodel:\n  base_url: http://127.0.0.1:1234/v1\n  id: m\n";

test("an offered bundled plugin is turned on by saving its required fields: its block is staged, and its own parse judges it", { skip: NO_VOICE }, async () => {
	const r = await rig({ yaml: MODEL, plugins: [], personas: { ops: persona("Ops.", "") } });
	try {
		const voice = (await r.get()).body.edit.fields.plugins.find((p: { plugin: string }) => p.plugin === "voice");
		assert.deepEqual(voice.fields.map((f: { id: string; kind: string }) => [f.id, f.kind]), [["voice.id", "model"], ["voice.base_url", "server"], ["voice.key_file", "key_file"], ["voice.persona", "persona"]]);
		const a = await change(r, { "voice.id": "rt-1", "voice.persona": "ops" });
		assert.equal(a.status, 200, JSON.stringify(a.body));
		assert.match(readCandidate(r.root)!.text, /voice:\n  id: "?rt-1"?\n  persona: "?ops"?\n/);
		assert.equal(r.yaml(), MODEL, "bots.yaml waits for Apply");
		// The rest of the block stays out of reach, and a value the plugin's parse refuses is refused with its sentence.
		const bad = await change(r, { "voice.base_url": "http://127.0.0.1:8000/v1/realtime" });
		assert.equal(bad.status, 400);
		assert.match(bad.body.error, /must be the server's root/);
	} finally {
		await r.close();
	}
});

test("the digest is turned on from Settings by saving When: its block is staged, and a bad cron is refused with its parse's sentence", async () => {
	const r = await rig({ yaml: MODEL, plugins: [] });
	try {
		const bad = await change(r, { "digest.at": "every sunday" });
		assert.equal(bad.status, 400);
		assert.match(bad.body.error, /digest\.at is not a cron expression/);
		const ok = await change(r, { "digest.at": "0 9 * * 1" });
		assert.equal(ok.status, 200, JSON.stringify(ok.body));
		assert.match(readCandidate(r.root)!.text, /digest:\n  at: "?0 9 \* \* 1"?\n/);
	} finally {
		await r.close();
	}
});

test("a plugin's own server and key are checked as the house model's: an address, a plain file name, and no key over plain http to another computer", async () => {
	const r = await rig({ yaml: MODEL, plugins: [] });
	try {
		const cases: [Record<string, unknown>, RegExp][] = [
			[{ "embeddings.id": "e", "embeddings.base_url": "ftp://x/v1" }, /Server must be an http or https address/],
			[{ "embeddings.id": "e", "embeddings.key_file": "../token" }, /Key must be a plain file name/],
			[{ "embeddings.id": "e", "embeddings.key_file": "token" }, /Key must be a plain file name/],
			[{ "embeddings.id": "e", "embeddings.base_url": "http://192.168.1.9:1234/v1", "embeddings.key_file": "emb_key" }, /sent over plain http/],
		];
		for (const [set, why] of cases) {
			const a = await change(r, set);
			assert.equal(a.status, 400, JSON.stringify(set));
			assert.match(a.body.error, why, JSON.stringify(set));
		}
		const ok = await change(r, { "embeddings.id": "e", "embeddings.base_url": "https://emb.example.com/v1", "embeddings.key_file": "emb_key" });
		assert.equal(ok.status, 200, JSON.stringify(ok.body));
		assert.match(readCandidate(r.root)!.text, /embeddings:\n  id: "?e"?\n  base_url: "?https:\/\/emb\.example\.com\/v1"?\n  key_file: "?emb_key"?\n/);
	} finally {
		await r.close();
	}
});

test("a plugin turned off is not offered, and one already loaded is shown as on", { skip: NO_VOICE }, async () => {
	const off = await rig({ yaml: MODEL + `plugins_off: [${path.join(import.meta.dirname, "..", "plugins", "voice")}]\n`, plugins: [] });
	try {
		assert.deepEqual((await off.get()).body.edit.fields.plugins.map((p: { plugin: string }) => p.plugin), ["embeddings", "digest", "companion"]);
	} finally {
		await off.close();
	}
});

test("a key file holds one server's key: the page refuses a model and a plugin, or two plugins, sharing one for two servers", { skip: NO_VOICE }, async () => {
	const r = await rig({ yaml: MODEL.replace("id: m\n", "id: m\n  key_file: house_key\n"), plugins: [], personas: { ops: persona("Ops.", "") } });
	try {
		const on = await change(r, { "embeddings.id": "e", "embeddings.base_url": "https://emb.example.com/v1", "embeddings.key_file": "emb_key" });
		assert.equal(on.status, 200, JSON.stringify(on.body));
		// The model pointed at the plugin's key and another server: the key would leave for that server.
		const steal = await r.call("POST", "/api/settings/model", { block: { base_url: "https://elsewhere.example/v1", id: "m", key_file: "emb_key" } });
		assert.equal(steal.status, 400);
		assert.match(steal.body.error, /^Not saved: embeddings\.key_file and the model both name the key file emb_key, so its key would go to two servers\./);
		const reuse = await change(r, { "embeddings.key_file": "house_key" });
		assert.equal(reuse.status, 400);
		assert.match(reuse.body.error, /embeddings\.key_file and the model both name the key file house_key/);
		const twice = await change(r, { "voice.id": "rt", "voice.persona": "ops", "voice.base_url": "https://voice.example.com/v1", "voice.key_file": "emb_key" });
		assert.equal(twice.status, 400);
		assert.match(twice.body.error, /(voice|embeddings)\.key_file and (voice|embeddings)\.key_file both name the key file emb_key/);
		assert.match(readCandidate(r.root)!.text, /key_file: "?emb_key"?\n/, "the staged file is as it was");
		assert.doesNotMatch(readCandidate(r.root)!.text, /elsewhere/);
	} finally {
		await r.close();
	}
});

test("a plugin may name the model's key file for the model's own server, and models may share a key", async () => {
	const r = await rig({ yaml: MODEL.replace("id: m\n", "id: m\n  key_file: house_key\n"), plugins: [] });
	try {
		const same = await change(r, { "embeddings.id": "e", "embeddings.base_url": "http://127.0.0.1:1234/v1/", "embeddings.key_file": "house_key" });
		assert.equal(same.status, 200, JSON.stringify(same.body));
		const none = await change(r, { "embeddings.base_url": null });
		assert.equal(none.status, 200, JSON.stringify(none.body));
	} finally {
		await r.close();
	}
	const two = parseConfig("models:\n  - name: a\n    base_url: https://one.example/v1\n    id: m\n    key_file: shared\n  - name: b\n    base_url: https://two.example/v1\n    id: n\n    key_file: shared\ndefault_model: a\n", "/tmp/h", {});
	assert.equal(keyFileClash(two, []), undefined);
});

test("a key file bots.yaml already shares between a plugin and the model on another address does not block other changes, and nothing may widen it", async () => {
	// As a house set up before the check: the model through Tailscale Serve, the plugin at the same server's local address, one key file.
	const yaml = "# the house\nconcurrency: 1\nmodel:\n  base_url: https://serve.example/v1\n  id: m\n  key_file: shared_key\nembeddings:\n  id: e\n  base_url: http://127.0.0.1:12345/v1\n  key_file: shared_key\n";
	const r = await rig({ yaml, plugins: [] });
	try {
		const id = await r.call("POST", "/api/settings/model", { block: { base_url: "https://serve.example/v1", id: "m2", key_file: "shared_key" } });
		assert.equal(id.status, 200, JSON.stringify(id.body));
		assert.match(readCandidate(r.root)!.text, /id: "?m2"?\n/);
		const limit = await change(r, { concurrency: 2 });
		assert.equal(limit.status, 200, JSON.stringify(limit.body));
		const moved = await r.call("POST", "/api/settings/model", { block: { base_url: "https://elsewhere.example/v1", id: "m2", key_file: "shared_key" } });
		assert.equal(moved.status, 400, "the key would reach a server it did not before");
		assert.match(moved.body.error, /both name the key file shared_key/);
		const third = await change(r, { "embeddings.base_url": "https://emb.example.com/v1" });
		assert.equal(third.status, 400);
	} finally {
		await r.close();
	}
});
