// Admin asks to change a setting: bots_settings_read shows what the Settings page changes, bots_settings_propose makes a card holding only the
// request, and the card is staged only by the Settings page's own route from the owner's device, through the same checks as the forms. The
// approvals route never stages it; a refusal answers it. Nothing here writes bots.yaml.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { readCandidate } from "../src/config-apply.ts";
import { readPendingSettings, readSettingsCard, settingsCardHash, type SettingsCard } from "../src/settings-card.ts";
import { callTools, makeHouse, persona, NO_VOICE } from "./helpers.ts";
import { rig } from "./settings-rig.ts";

const YAML_MODEL = "# the house\nconcurrency: 1  # runs at once\nhop_limit: 4\nmodel:\n  base_url: http://127.0.0.1:1234/v1\n  id: m\n";

test("bots_settings_read lists the page's settings with their names and values, the offered plugins among them, and never a key", { skip: NO_VOICE }, async () => {
	const house = makeHouse({ admin: persona("Admin."), dev: persona("D.") }, YAML_MODEL);
	fs.mkdirSync(path.join(house.root, "home"), { recursive: true });
	const [r] = await callTools(house, "admin", [["bots_settings_read", {}]]);
	assert.match(r.text, /- concurrency \(Runs at once\): 1\./);
	assert.match(r.text, /- id: m/);
	assert.match(r.text, /- base_url: http:\/\/127\.0\.0\.1:1234\/v1/);
	assert.match(r.text, /Voice \(off: its block is absent; setting its required fields turns it on\), on the Model tab:\n- voice\.id \(Voice model, model, required\): not set/);
	assert.match(r.text, /- embeddings\.base_url \(Server, server\): not set/);
	assert.match(r.text, /bots_settings_propose\(set, model, why\)/);
});

test("bots_settings_propose makes one card with the lines from and to, warns of a server the key would go to, and refuses what the page would refuse", { skip: NO_VOICE }, async () => {
	const house = makeHouse({ admin: persona("Admin."), dev: persona("D.") }, YAML_MODEL);
	const results = await callTools(house, "admin", [
		["bots_settings_propose", { set: { concurrency: 2, "voice.id": "rt-1", "voice.persona": "dev" }, model: { thinking: "low" }, why: "Alex asked for voice." }],
		["bots_settings_propose", { set: { bind: "0.0.0.0" }, why: "x" }],
		["bots_settings_propose", { set: { concurrency: 0 }, why: "x" }],
		["bots_settings_propose", { set: { "voice.persona": "nobody" }, why: "x" }],
		["bots_settings_propose", { model: { kind: "anthropic" }, why: "x" }],
		["bots_settings_propose", { set: {}, model: {}, why: "x" }],
		["bots_settings_propose", { set: { concurrency: 2 }, why: "" }],
		["bots_settings_propose", { model: { base_url: "https://elsewhere.example/v1", key_file: "model_key" }, why: "Alex moved the model." }],
	]);
	assert.match(results[0].text, /^Proposed as card set_[0-9A-Z]{26}\. Nothing has changed/);
	assert.match(results[1].text, /Not proposed: bind is changed in bots\.yaml by hand/);
	assert.match(results[2].text, /Not proposed: Runs at once must be a whole number, at least 1/);
	assert.match(results[3].text, /Not proposed: Persona that answers must be one of the house's personas/);
	assert.match(results[4].text, /Not proposed: model\.kind is not one the page changes/);
	assert.match(results[5].text, /Not proposed: name at least one setting to change/);
	assert.match(results[6].text, /Not proposed: say why/);
	assert.match(results[7].text, /^Proposed as card/);
	const cards = readPendingSettings(house).sort((a, b) => a.lines.length - b.lines.length);
	assert.equal(cards.length, 2);
	const [moved, voice] = cards;
	assert.deepEqual(voice.lines.map((l) => [l.key, l.label, l.from, l.to]), [["concurrency", "Runs at once", 1, 2], ["voice.id", "Voice: Voice model", null, "rt-1"], ["voice.persona", "Voice: Persona that answers", null, "dev"], ["model.thinking", "Thinking", "off", "low"]]);
	assert.deepEqual(voice.warnings, []);
	assert.match(moved.warnings[0], /The house's model would talk to elsewhere\.example, and send it the key in the key file model_key\. Stage it only if you know that server\./);
	assert.equal(voice.hash, settingsCardHash(voice));
	for (const k of ["why", "persona", "run", "asked_at"] as const) assert.notEqual(settingsCardHash({ ...voice, [k]: `${voice[k]}!` }), voice.hash, `${k} is in the hash`);
});

/** Every message file under an inbox, as one text. */
const inboxText = (dir: string) => (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith(".md")).map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");

/** A pending card written as the tool writes it. */
function card(root: string, over: Partial<SettingsCard> = {}): SettingsCard {
	const shown = { persona: "admin", run: "", set: { concurrency: 2 }, model: {}, lines: [{ key: "concurrency", label: "Runs at once", from: 1, to: 2 }], warnings: [], why: "Two at once.", asked_at: "2026-12-01T10:00:00+01:00", ...over };
	const c: SettingsCard = { id: "set_01J00000000000000000000000", ...shown, hash: settingsCardHash(shown) };
	const dir = path.join(root, "runs", "proposals", "settings", "pending");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, `${c.id}.json`), JSON.stringify(c));
	return c;
}

test("Stage it stages the card's change through the forms' checks, answers the card and tells Admin; bots.yaml waits for Apply", { skip: NO_VOICE }, async () => {
	const r = await rig({ yaml: YAML_MODEL, personas: { admin: persona("Admin."), dev: persona("D.") } });
	try {
		const c = card(r.root, { set: { concurrency: 2, "voice.id": "rt-1", "voice.persona": "dev" }, model: { thinking: "low" } });
		assert.equal((await r.call("POST", "/api/settings/card", { id: c.id, hash: "other" })).status, 409, "not the card the owner saw");
		const away = await r.call("POST", "/api/settings/card", { id: c.id, hash: c.hash }, { headers: { origin: "https://evil.example" } });
		assert.equal(away.status, 403, "only from the owner's own device");
		const once = await r.call("POST", `/api/approvals/${c.id}`, { decision: "once", hash: c.hash });
		assert.equal(once.status, 409);
		assert.match(once.body.error, /press Stage it on the card/);
		const a = await r.call("POST", "/api/settings/card", { id: c.id, hash: c.hash });
		assert.equal(a.status, 200, JSON.stringify(a.body));
		const text = readCandidate(r.root)!.text;
		assert.match(text, /concurrency: 2  # runs at once/);
		assert.match(text, /thinking: "?low"?/);
		assert.match(text, /voice:\n  id: "?rt-1"?\n  persona: "?dev"?\n/);
		assert.equal(r.yaml(), YAML_MODEL, "bots.yaml waits for Apply");
		assert.equal(readSettingsCard(r.house, c.id)?.done, true);
		assert.equal(readSettingsCard(r.house, c.id)?.card.decision, "approved");
		const inbox = inboxText(r.house.inbox("admin"));
		assert.match(inbox, /staged your settings change \(Runs at once, card set_/);
		assert.equal((await r.call("POST", "/api/settings/card", { id: c.id, hash: c.hash })).status, 404, "answered once");
	} finally {
		await r.close();
	}
});

test("a card the page would refuse stays pending with the reason; Refuse answers it and tells Admin", { skip: NO_VOICE }, async () => {
	const r = await rig({ yaml: YAML_MODEL, personas: { admin: persona("Admin."), dev: persona("D.") } });
	try {
		const c = card(r.root, { set: { "voice.id": "rt-1", "voice.persona": "dev", "voice.base_url": "http://192.168.1.9:8000/v1", "voice.key_file": "voice_key" } });
		const a = await r.call("POST", "/api/settings/card", { id: c.id, hash: c.hash });
		assert.equal(a.status, 400);
		assert.match(a.body.error, /sent over plain http/);
		assert.equal(readCandidate(r.root), undefined);
		assert.equal(readSettingsCard(r.house, c.id)?.done, false);
		const no = await r.call("POST", `/api/approvals/${c.id}`, { decision: "reject", message: "Not that server." });
		assert.equal(no.status, 200);
		assert.equal(readSettingsCard(r.house, c.id)?.card.decision, "rejected");
		const inbox = inboxText(r.house.inbox("admin"));
		assert.match(inbox, /rejected your settings card .*: Not that server/);
	} finally {
		await r.close();
	}
});
