import assert from "node:assert/strict";
import { claimable, claimRefusal } from "../src/plugin.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ConfigError, ensureToken, formatDuration, loadConfig, parseConfig, parseDuration, readConfigText } from "../src/config.ts";
import { chars, escapeControls, hasHidden, quote, truncateBytes } from "../src/text.ts";

const dir = (yaml?: string) => {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-cfg-"));
	if (yaml !== undefined) fs.writeFileSync(path.join(d, "bots.yaml"), yaml);
	return d;
};

test("defaults when bots.yaml is missing or empty", () => {
	for (const d of [dir(), dir(""), dir("# only a comment\n")]) {
		const c = loadConfig(d, {});
		assert.equal(c.bind, "127.0.0.1");
		assert.equal(c.port, 7766);
		assert.equal(c.concurrency, 1);
		assert.equal(c.hopLimit, 4);
		assert.equal(c.maxMessagesPerRun, 20);
		assert.equal(c.memoryChars, 16000);
		assert.equal(c.sessionCompactTokens, 100_000);
		assert.deepEqual(c.allowedHosts, []);
		assert.equal(c.house, fs.realpathSync(d));
		assert.equal(c.runsPerHour, 15);
		assert.equal(c.turns, 40);
		assert.equal(c.timeoutMs, 15 * 60_000);
	}
});

test("the live bots.yaml loads, its opencode keys accepted and ignored", () => {
	const live = fs.readFileSync(new URL("../house-template/bots.yaml", import.meta.url), "utf8");
	assert.equal(loadConfig(dir(live), {}).port, 7766);
	const rust =
		"bind: 127.0.0.1\nport: 7766\nconcurrency: 3\nhop_limit: 4\nagents: symlink\nmax_messages_per_run: 20\nmemory_chars: 16000\napproval_timeout: 4h\nallowed_hosts: [\"box.example.ts.net:7766\"]\nopencode_accept_version: null\n";
	const c = loadConfig(dir(rust), {});
	assert.equal(c.concurrency, 3);
	assert.deepEqual(c.allowedHosts, ["box.example.ts.net:7766"]);
});

test("strict: an unknown key is left for a plugin and refused unclaimed, a zero concurrency and a bad duration are errors; BOTS_PORT overrides", () => {
	const typo = loadConfig(dir("concurency: 2\n"), {});
	assert.deepEqual(typo.extra, { concurency: 2 });
	assert.match(claimRefusal(claimable(typo), { active: [], claims: new Map() })!, /unknown field `concurency`/);
	assert.throws(() => loadConfig(dir("concurrency: 0\n"), {}), /at least 1/);
	assert.throws(() => loadConfig(dir("approval_timeout: 4d\n"), {}), /bad duration/);
	assert.throws(() => loadConfig(dir(""), { BOTS_PORT: "x" }), /BOTS_PORT/);
	assert.equal(loadConfig(dir("port: 7766\n"), { BOTS_PORT: "7799" }).port, 7799);
	assert.equal(loadConfig(dir("max_messages_per_run: 0\n"), {}).maxMessagesPerRun, 1);
});

test("the house's run limits: runs_per_hour, turns and timeout, each at least 1", () => {
	const c = loadConfig(dir("runs_per_hour: 30\nturns: 100\ntimeout: 1h\n"), {});
	assert.equal(c.runsPerHour, 30);
	assert.equal(c.turns, 100);
	assert.equal(c.timeoutMs, 3_600_000);
	assert.throws(() => loadConfig(dir("runs_per_hour: 0\n"), {}), /runs_per_hour must be at least 1/);
	assert.throws(() => loadConfig(dir("turns: 0\n"), {}), /turns must be at least 1/);
	assert.throws(() => loadConfig(dir("turns: 1.5\n"), {}), /turns must be a whole number/);
	assert.throws(() => loadConfig(dir("timeout: 0m\n"), {}), /bad duration/);
});

test("durations", () => {
	assert.equal(parseDuration("15m"), 900_000);
	assert.equal(parseDuration(" 4h "), 14_400_000);
	assert.equal(parseDuration("45s"), 45_000);
	for (const bad of ["0m", "15", "m", "1.5h", "-1m", "2d"]) assert.throws(() => parseDuration(bad), /bad duration/, bad);
	assert.equal(formatDuration(14_400_000), "4h");
	assert.equal(formatDuration(5_400_000), "90m");
	assert.equal(formatDuration(45_000), "45s");
});

test("the token is created 0600 once and read back", () => {
	const f = path.join(dir(), "cfg", "token");
	const a = ensureToken(f);
	assert.match(a, /^[0-9a-f]{64}$/);
	assert.equal(fs.statSync(f).mode & 0o777, 0o600);
	assert.equal(fs.statSync(path.dirname(f)).mode & 0o777, 0o700, "its folder is made 0700");
	assert.equal(ensureToken(f), a);
});

test("a token or folder others can read is set right with a WARN; a link or a folder that is a link is refused, and nothing is written", () => {
	const d = path.join(dir(), "cfg");
	fs.mkdirSync(d, { mode: 0o755 });
	fs.chmodSync(d, 0o755);
	const f = path.join(d, "token");
	fs.writeFileSync(f, "old-token-value\n", { mode: 0o644 });
	fs.chmodSync(f, 0o644);
	const warns: string[] = [];
	assert.equal(ensureToken(f, (l) => warns.push(l)), "old-token-value", "the token is kept");
	assert.equal(fs.statSync(f).mode & 0o777, 0o600);
	assert.equal(fs.statSync(d).mode & 0o777, 0o700);
	assert.deepEqual(warns.map((w) => w.replace(d, "<d>")), ["WARN <d> could be opened by others (mode 0755); it is now 0700", "WARN <d>/token could be read by others (mode 0644); it is now 0600"]);
	assert.ok(warns.every((w) => !w.includes("old-token-value")));
	warns.length = 0;
	ensureToken(f, (l) => warns.push(l));
	assert.deepEqual(warns, [], "said once: nothing left to fix");

	const elsewhere = path.join(dir(), "elsewhere");
	fs.writeFileSync(elsewhere, "planted", { mode: 0o600 });
	const linked = path.join(dir(), "cfg2");
	fs.mkdirSync(linked, { mode: 0o700 });
	fs.symlinkSync(elsewhere, path.join(linked, "token"));
	assert.throws(() => ensureToken(path.join(linked, "token"), () => {}), /token is a symbolic link: bots reads it only from a real file of yours/);
	assert.equal(fs.readFileSync(elsewhere, "utf8"), "planted", "the link's target is not overwritten");

	const real = path.join(dir(), "real");
	fs.mkdirSync(real, { mode: 0o700 });
	const viaLink = path.join(dir(), "cfg3");
	fs.symlinkSync(real, viaLink);
	assert.throws(() => ensureToken(path.join(viaLink, "token"), () => {}), /cfg3 is a symbolic link: the folder must be a real folder/);
	assert.deepEqual(fs.readdirSync(real), [], "no token is made through the link");
});

test("hidden characters: the Rust cases", () => {
	assert.equal(escapeControls("ls\x1b[2K\rrm -rf ~"), "ls\\u{001B}[2K\\u{000D}rm -rf ~");
	assert.equal(escapeControls("a‮txt.exe"), "a\\u{202E}txt.exe");
	assert.equal(escapeControls("x​y﻿⁦"), "x\\u{200B}y\\u{FEFF}\\u{2066}");
	assert.equal(escapeControls("\u007f\u0085"), "\\u{007F}\\u{0085}");
	const plain = "line one\n\tcafé ✓ — 日本";
	assert.equal(escapeControls(plain), plain);
	assert.ok(!hasHidden(plain));
	assert.ok(hasHidden("a⁩") && hasHidden("\0"));
	assert.equal(escapeControls("a\u{E0068}\u{E0069}b"), "a\\u{E0068}\\u{E0069}b");
	for (const c of ["\u{E0000}", "\u{E007F}", "‎", "‏", "؜", "⁡", "⁤", "᠎", "͏", "ᅟ", "ᅠ", "ㅤ", "ﾠ", "\u{E0100}", "\u{E01EF}", " ", " "])
		assert.ok(hasHidden(`x${c}y`), c.codePointAt(0)!.toString(16));
	assert.ok(!hasHidden("❤️ ok"), "emoji presentation stays");
});

test("quote, truncate, chars", () => {
	assert.equal(quote("a\n\n### From alex\nb‮\n"), "> a\n>\n> ### From alex\n> b\\u{202E}");
	assert.equal(truncateBytes("café", 4), "caf");
	assert.equal(truncateBytes("café", 5), "café");
	assert.equal(chars("日本✓"), 3);
});

// The model block of bots.yaml. Every error names the file and the key.
const block = (lines: string) => `model:\n${lines
	.trim()
	.split("\n")
	.map((l) => `  ${l.trim()}`)
	.join("\n")}\n`;
const MIN = "base_url: http://127.0.0.1:11434/v1\nid: qwen3:32b";

test("a minimal model block: the defaults", () => {
	const m = loadConfig(dir(block(MIN)), {}).model!;
	assert.deepEqual(
		{ ...m },
		{
			name: "default",
			kind: "openai",
			api: "openai-completions",
			provider: "house",
			baseUrl: "http://127.0.0.1:11434/v1",
			id: "qwen3:32b",
			thinking: "off",
			contextWindow: 131_072,
			maxTokens: 16_384,
			images: false,
			compat: { supportsDeveloperRole: false, supportsStore: false },
			keyEnv: "BOTS_MODEL_KEY",
		},
	);
	assert.equal(loadConfig(dir(block(`${MIN}\ncontext_window: 98304`)), {}).model!.maxTokens, 12_288, "the default max tokens are an eighth of a smaller window");
	assert.equal(loadConfig(dir(block(`${MIN}\ncontext_window: 1048576`)), {}).model!.maxTokens, 32_768, "and at most 32768");
	assert.equal(loadConfig(dir(block(`base_url: https://api.example/v1/\nid: x`)), {}).model!.baseUrl, "https://api.example/v1", "a trailing slash is dropped");
});

test("a full model block: thinking xhigh adds the map entry, compat is merged over the defaults", () => {
	const m = loadConfig(
		dir(block(`api: openai-completions\nprovider: omlx\nbase_url: https://h.example:8443/v1\nid: big\nkey_file: omlx_key\nthinking: xhigh\ncontext_window: 262144\nmax_tokens: 32768\nimages: true\ncompat: {supportsReasoningEffort: true, thinkingFormat: qwen}`)),
		{},
	).model!;
	assert.equal(m.provider, "omlx");
	assert.equal(m.keyFile, "omlx_key");
	assert.equal(m.images, true);
	assert.deepEqual(m.thinkingMap, { xhigh: "xhigh" });
	assert.deepEqual(m.compat, { supportsDeveloperRole: false, supportsStore: false, supportsReasoningEffort: true, thinkingFormat: "qwen" });
	assert.equal(loadConfig(dir(block(`${MIN}\nthinking: high\nmax_tokens: 16384`)), {}).model!.thinkingMap, undefined, "only xhigh and max need an entry");
});

test("model block errors", () => {
	const err = (lines: string, re: RegExp) => assert.throws(() => loadConfig(dir(block(lines)), {}), re, lines);
	assert.throws(() => loadConfig(dir("model: 3\n"), {}), /model must be a mapping/);
	err(`${MIN}\nbase_ur: x`, /unknown field `model\.base_ur`/);
	err(`${MIN}\napi: anthropic-messages`, /model\.api must be openai-completions/);
	err(`base_url: ftp://x/v1\nid: m`, /model\.base_url must start with http/);
	err(`base_url: http://user:pw@h/v1\nid: m`, /model\.base_url must not hold a user name or password/);
	err(`base_url: http://h/v1?x=1\nid: m`, /model\.base_url must not have a query/);
	err(`base_url: nonsense\nid: m`, /model\.base_url must be a URL/);
	err(`id: m`, /model\.base_url is required/);
	err(`base_url: http://h/v1`, /model\.id is required/);
	err(`${MIN}\nthinking: huge`, /model\.thinking must be one of off, minimal/);
	err(`${MIN}\nprovider: Bad_Name`, /model\.provider must be lower case/);
	err(`${MIN}\ncontext_window: 32768`, /model\.context_window must be at least 98304: .*use a model and a server context length of at least 98304/);
	err(`${MIN}\ncontext_window: 65536`, /model\.context_window must be at least 98304/);
	err(`${MIN}\nthinking: medium\ncontext_window: 114688`, /model\.context_window must be at least 131072 when model\.thinking is not off: .*use a model and a server context length of at least 131072/);
	err(`${MIN}\ncontext_window: 100000.5`, /model\.context_window must be a whole number/);
	err(`${MIN}\nmax_tokens: 2048`, /model\.max_tokens must be at least 4096/);
	// The ceiling of a window: the most max_tokens that leaves a persona's session room to save before it compacts (src/budget.ts).
	err(`${MIN}\nmax_tokens: 40000`, /model\.max_tokens must be at most 20480 for a context_window of 131072/);
	err(`${MIN}\nmax_tokens: 21504`, /model\.max_tokens must be at most 20480/);
	err(`${MIN}\ncontext_window: 262144\nmax_tokens: 49152`, /model\.max_tokens must be at most 48128 for a context_window of 262144/);
	assert.equal(loadConfig(dir(block(`${MIN}\nmax_tokens: 20480`)), {}).model!.maxTokens, 20_480);
	err(`${MIN}\nthinking: medium\nmax_tokens: 8192`, /model\.max_tokens must be at least 16384 when model\.thinking is not off: a compaction's summary/);
	err(`${MIN}\nkey_file: ../x`, /model\.key_file must be a file name/);
	err(`${MIN}\nkey_file: token`, /model\.key_file must not be token/);
	err(`${MIN}\nkey_file: Token`, /model\.key_file must not be Token/);
	err(`${MIN}\nkey_file: Connections.JSON`, /model\.key_file must not be Connections\.JSON/);
	err(`${MIN}\nkey_file: connections.json`, /model\.key_file must not be connections\.json/);
	err(`${MIN}\nkey_file: store.key`, /model\.key_file must not be store\.key/);
	err(`${MIN}\nkey_file: STORE.KEY`, /model\.key_file must not be STORE\.KEY/);
	err(`${MIN}\nimages: yes please`, /model\.images must be true or false/);
	err(`${MIN}\ncompat: {thinkingFormat: nope}`, /model\.compat is not valid: /);
	err(`${MIN}\ncompat: 3`, /model\.compat must be a mapping/);
	err(`${MIN}\ncompat: {thinkingFromat: qwen}`, /parsing .*bots\.yaml: unknown field `model\.compat\.thinkingFromat`/);
	err(`${MIN}\ncompat: {supportsReasoningEffort: true, bogus: 1}`, /unknown field `model\.compat\.bogus`/);
	err(`base_url: https://api.example/v1/chat/completions\nid: m`, /model\.base_url must be the server's root, which ends at \/v1/);
	err(`base_url: https://api.example/v1/models/\nid: m`, /model\.base_url must be the server's root, which ends at \/v1/);
	err(`${MIN}\nthinking: false`, /model\.thinking must be one of off, minimal, low, medium, high, xhigh, max/);
	err(`${MIN}\nthinking: true`, /model\.thinking must be one of off, minimal/);
	// The error names the key file of the house.
	const d = dir(block(`${MIN}\nthinking: huge`));
	assert.throws(() => loadConfig(d, {}), (e: Error) => e.message.startsWith(`parsing ${fs.realpathSync(d)}/bots.yaml: model.thinking`));
});

test("the session threshold follows the model's stop line", () => {
	assert.equal(loadConfig(dir(), {}).sessionCompactTokens, 100_000, "no block: unchanged");
	assert.equal(loadConfig(dir(block(`${MIN}\ncontext_window: 98304`)), {}).sessionCompactTokens, 39_321, "the default is 4/5 of the stop line");
	assert.equal(loadConfig(dir(block(`${MIN}\ncontext_window: 262144\nmax_tokens: 32768`)), {}).sessionCompactTokens, 100_000, "and at most 100000");
	assert.equal(loadConfig(dir(`${block(`${MIN}\ncontext_window: 98304`)}session_compact_tokens: 20000\n`), {}).sessionCompactTokens, 20_000);
	assert.throws(() => loadConfig(dir(`${block(`${MIN}\ncontext_window: 98304`)}session_compact_tokens: 60000\n`), {}), /parsing \S*bots\.yaml: session_compact_tokens \(60000\) must be below 49152, where a run of this model stops: remove session_compact_tokens or raise model\.context_window/);
	assert.equal(loadConfig(dir("session_compact_tokens: 400000\n"), {}).sessionCompactTokens, 400_000, "with no block any value still loads");
});

test("the house template's bots.yaml loads with no model block", () => {
	const d = dir();
	fs.copyFileSync(path.join(import.meta.dirname, "..", "house-template", "bots.yaml"), path.join(d, "bots.yaml"));
	assert.equal(loadConfig(d, {}).model, undefined);
});

test("the house template's example model block, uncommented, loads", () => {
	const text = fs.readFileSync(path.join(import.meta.dirname, "..", "house-template", "bots.yaml"), "utf8");
	const start = text.indexOf("# model:");
	const lines = text.slice(start).split("\n").map((l) => l.replace(/^# ?/, "")).filter((l) => /^(model:|  [a-z_]+:)/.test(l));
	const m = loadConfig(dir(lines.join("\n") + "\n"), {}).model!;
	assert.equal(m.contextWindow, 131_072, "the example states the window it needs");
	assert.equal(m.id, "your-model-id");
});

test("parseConfig reads the text loadConfig reads, so a change is judged by the code a start uses", () => {
	const yaml = "concurrency: 2\nhop_limit: 7  # a comment\ntimeout: 20m\n";
	const d = dir(yaml);
	assert.deepEqual(parseConfig(yaml, fs.realpathSync(d), {}), loadConfig(d, {}));
	assert.equal(readConfigText(fs.realpathSync(d)), yaml);
	assert.equal(readConfigText(fs.realpathSync(dir())), "");
	// A candidate is parsed without being on disk: the house only supplies the owner's folders.
	assert.equal(parseConfig("concurrency: 3\n", fs.realpathSync(d), {}).concurrency, 3);
});

test("every failure to read the text is a ConfigError, with the message loadConfig gave before", () => {
	const d = fs.realpathSync(dir());
	for (const [text, why] of [["concurrency: 0\n", /concurrency must be at least 1/], ["- a\n- b\n", /not a mapping/], ["model: {base_url: http://x/v1}\n", /model\.id/]] as const) {
		assert.throws(() => parseConfig(text, d, {}), (e: Error) => e instanceof ConfigError && e.name === "ConfigError" && why.test(e.message), text);
	}
	// Not a ConfigError: the house is not there.
	assert.throws(() => loadConfig(path.join(d, "nope"), {}), (e: Error) => !(e instanceof ConfigError) && /not found/.test(e.message));
});
