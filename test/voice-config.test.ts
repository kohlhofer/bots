// The `voice:` block of bots.yaml, which the voice plugin claims and parses: absent is off, a bad key or value is an error naming it, base_url and key_file default to the model's only together.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { configCommand } from "../src/config-cli.ts";
import { loadConfig } from "../src/config.ts";
import { parseVoiceBlock, voiceKey } from "../plugins/voice/config.ts";
import { claimable } from "../src/plugin.ts";

const dir = (yaml: string) => {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-voicecfg-"));
	fs.writeFileSync(path.join(d, "bots.yaml"), yaml);
	return d;
};
/** The voice block as a start reads it: bots.yaml loads with the key left for a plugin, and the voice plugin parses it against the model block. */
const voiceOf = (d: string) => {
	const c = loadConfig(d, {});
	const y = claimable(c);
	const raw = y.extra?.voice;
	return raw === undefined || raw === null ? undefined : parseVoiceBlock(raw, y.file, y.model);
};
const MODEL = "model:\n  base_url: http://127.0.0.1:11434/v1\n  id: m\n  key_file: model_key\n";

test("no voice block: voice is off, and a house that has one still loads the rest", () => {
	assert.equal(voiceOf(dir(MODEL)), undefined);
	assert.equal(voiceOf(dir("voice:\n")), undefined);
});

test("a voice block with its own server reads id, base_url, key_file and persona", () => {
	const c = voiceOf(dir(`${MODEL}voice:\n  id: rt-model\n  base_url: http://127.0.0.1:8000/v1/\n  key_file: voice_key\n  persona: scout\n`));
	assert.deepEqual(c, { id: "rt-model", baseUrl: "http://127.0.0.1:8000/v1", keyFile: "voice_key", persona: "scout", sharesModel: false });
});

test("without base_url the voice server is the model's, and so is its key; a key_file of its own replaces it", () => {
	assert.deepEqual(voiceOf(dir(`${MODEL}voice:\n  id: rt\n  persona: scout\n`)), { id: "rt", baseUrl: "http://127.0.0.1:11434/v1", keyFile: "model_key", persona: "scout", sharesModel: true });
	assert.equal(voiceOf(dir(`${MODEL}voice:\n  id: rt\n  persona: scout\n  key_file: other\n`))?.keyFile, "other");
});

test("a voice server of its own never gets the model's key", () => {
	const c = voiceOf(dir(`${MODEL}voice:\n  id: rt\n  base_url: http://127.0.0.1:8000/v1\n  persona: scout\n`));
	assert.equal(c?.keyFile, undefined);
});

test("errors name the file and the key: unknown key, missing id or persona, a bad persona id, a bad URL, a key_file that is a path or the token", () => {
	const err = (block: string, re: RegExp) => assert.throws(() => voiceOf(dir(`${MODEL}voice:\n${block}`)), re);
	err("  id: rt\n  persona: scout\n  speaker: x\n", /unknown field `voice.speaker`/);
	err("  persona: scout\n", /voice.id is required/);
	err("  id: rt\n", /voice.persona is required/);
	err("  id: rt\n  persona: Scout Bot\n", /voice.persona must be a persona id/);
	err("  id: rt\n  persona: scout\n  base_url: ftp://x/v1\n", /voice.base_url must start with http/);
	err("  id: rt\n  persona: scout\n  base_url: http://u:p@x/v1\n", /voice.base_url must not hold a user name/);
	err("  id: rt\n  persona: scout\n  key_file: ../x\n", /voice.key_file must be a plain file name/);
	err("  id: rt\n  persona: scout\n  key_file: token\n", /voice.key_file must be a plain file name.*not token/);
	err("  id: rt\n  persona: scout\n  key_file: push-vapid.json\n", /voice.key_file must be a plain file name/);
	assert.throws(() => voiceOf(dir("voice:\n  id: rt\n  persona: scout\n")), /voice.base_url is required when bots.yaml has no model block/);
	assert.throws(() => voiceOf(dir("voice: yes\n")), /voice must be a mapping/);
});

test("voiceKey reads the key file when asked and is undefined when it is missing or empty", () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-voicekey-"));
	fs.mkdirSync(path.join(home, ".config", "bots"), { recursive: true });
	assert.equal(voiceKey({ keyFile: "k" }, { HOME: home }), undefined);
	fs.writeFileSync(path.join(home, ".config", "bots", "k"), "  secret\n");
	assert.equal(voiceKey({ keyFile: "k" }, { HOME: home }), "secret");
	assert.equal(voiceKey({}, { HOME: home }), undefined);
	// Read as the model's key is: never through a link, and never a file bots keeps for itself.
	fs.writeFileSync(path.join(home, "elsewhere"), "other\n");
	fs.symlinkSync(path.join(home, "elsewhere"), path.join(home, ".config", "bots", "linked"));
	assert.equal(voiceKey({ keyFile: "linked" }, { HOME: home }), undefined);
	fs.writeFileSync(path.join(home, ".config", "bots", "token"), "page-token\n", { mode: 0o600 });
	assert.equal(voiceKey({ keyFile: "token" }, { HOME: home }), undefined);
});

test("config check leaves the voice block to its plugin: it names the key, never its key file's secret, and points at the plugins command", async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-voicecheck-"));
	fs.mkdirSync(path.join(home, ".config", "bots"), { recursive: true });
	fs.writeFileSync(path.join(home, ".config", "bots", "voice_key"), "VOICE-SECRET");
	const d = dir("model:\n  base_url: http://127.0.0.1:11434/v1\n  id: m\nvoice:\n  id: rt\n  base_url: http://127.0.0.1:8000/v1\n  key_file: voice_key\n  persona: scout\n");
	const out: string[] = [];
	const err: string[] = [];
	await configCommand(d, ["check", "--no-probe"], { HOME: home }, (l) => out.push(l), (l) => err.push(l));
	assert.match(out.join("\n"), /voice: a plugin's key, not checked here: node src\/cli\.ts plugins/);
	assert.ok(!out.join("\n").includes("VOICE-SECRET") && !err.join("\n").includes("VOICE-SECRET"));
});
