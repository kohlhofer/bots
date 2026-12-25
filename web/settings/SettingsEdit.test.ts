// The Settings page's forms (moved from test/ui-settings-edit.test.ts): what each sends, what it shows while a change waits for a restart, the restart and the wait for bots to come back, and the plugin steps.
import assert from "node:assert/strict";
import { test } from "vitest";
import fs from "node:fs";
import { findAll, fire, pageText } from "../test/legacy-dom.ts";
import { persona, settle } from "../test/page.ts";
import { settingsShell } from "./test-shell.ts";
import { execFileSync } from "node:child_process";
import path from "node:path";

type Any = Record<string, any>;
/** The bundled provider as GET /api/settings describes it: the Model form is drawn from these fields. */
// Made by the server's own code in node (test/fixtures/provider-views.ts): its modules do not load in Vitest.
const VIEWS = JSON.parse(execFileSync(process.execPath, [path.join(import.meta.dirname, "..", "..", "test", "fixtures", "provider-views.ts")], { encoding: "utf8" }));
const OPENAI = VIEWS.openai;
const ANTHROPIC = VIEWS.anthropic;
const CHATGPT = VIEWS.chatgpt;
const LIMITS = [
	["concurrency", "Runs at once", "int", 1, 1], ["hop_limit", "Hops before a message comes to you", "int", 0, 4], ["runs_per_hour", "Runs an hour", "int", 1, 15], ["turns", "Tool rounds in a run", "int", 1, 40],
	["timeout", "Longest run", "duration", 1, "15m"], ["max_messages_per_run", "Messages in a run", "int", 1, 20], ["memory_chars", "Memory shown to a persona", "int", 0, 16000],
	["builds_daily", "Builds a day", "int", 0, 3], ["build_timeout", "Longest build", "duration", 1, "90m"],
].map(([key, label, kind, min, v]) => ({ key: key as string, label: label as string, help: `Help for ${label as string}.`, kind, min, running: v, file: v }));

const settings = (edit: Any = {}, over: Any = {}): Any => ({
	model: { configured: true, state: "ok", why: null, provider: "house", id: "qwen3", base_url: "http://127.0.0.1:11434/v1", thinking: "off", context_window: 131072, max_tokens: 16384, images: false, key: { source: "none", file: null, found: false }, run_stops_at_tokens: 81920, session_compact_tokens: 65536 },
	plugins: {
		key: "listed", missing: [],
		items: [{ name: "weather", state: "loaded", error: null, spec: "~/code/weather", path: "~/code/weather", in_repo: false, description: null, skipped: [], tools: [{ name: "forecast", label: "Forecast", line: "", says: "says it only reads", effect: "read", effect_declared: true, taints: false, workers: false, min_timeout: null, warning: null, available: null, used_by: [{ id: "news", name: "News" }], helpers_of: [] }] }],
	},
	computer: { sha: "7f9adf2e1c", house: "/Users/sam/Bots", started_at: "2026-11-22T10:00:00+01:00", secrets: { kind: "keychain" } },
	edit: {
		local: true, writable: true, why_not: null, version: "v1", candidate: null, staged: null, waiting: null, reverted: null,
		restart: { can: false, why_not: "Nothing is staged.", via: "launchd", supervised: true, min_uptime_s: 120 },
		access: { bind: "127.0.0.1", port: 7766, allowed_hosts: [] },
		fields: {
			owner: { explicit: null, file: "Alex", running: "Alex", fallback: "Alex", legacy: true },
			limits: LIMITS,
			model: { configured: true, base_url: "http://127.0.0.1:11434/v1", id: "qwen3", key_file: null, thinking: "off", context_window: 131072, max_tokens: 16384, images: false, explicit: ["base_url", "id"], running_id: "qwen3", name: "default", kind: "openai", where: "model", models: 1, provider: OPENAI, values: { base_url: "http://127.0.0.1:11434/v1", key_file: null } },
		},
		picker: [{ source: "house", label: "In your house, plugins/", path: "~/Bots/plugins", usable: true, why: null, choices: [{ choice: "house:tidy", name: "tidy" }] }, { source: "repo", label: "Shipped with bots", path: "/repo/plugins", usable: true, why: null, choices: [] }],
		...edit,
	},
	...over,
});

async function shell(_t: unknown, data: () => Any = () => settings()) {
	return settingsShell(data);
}

test("a house on this computer has Edit on You, Limits and Model; away from it there are no forms and the page says where to go", async (t) => {
	const s = await shell(t);
	const edits = () => findAll(s.root, (n) => n.tag === "button" && pageText(n).trim() === "Edit").length;
	assert.equal(edits(), 2, "General: You and Limits");
	await s.tab("model");
	assert.equal(edits(), 1, "Model");
	const away = await shell(t, () => settings({ local: false, writable: false, why_not: "Settings are changed on the computer bots runs on." }));
	assert.equal(findAll(away.root, (n) => n.tag === "button" && pageText(n).trim() === "Edit").length, 0);
	await away.tab("plugins");
	assert.match(away.text(), /Settings are changed on the computer bots runs on, or from your own devices through Tailscale Serve\. Open this page there/);
	assert.equal(findAll(away.root, (n) => n.tag === "a" && pageText(n).includes("Open this page there"))[0].attrs.href, "http://127.0.0.1:7766/#/settings");
	assert.equal(findAll(away.root, (n) => n.tag === "button" && /Remove|Look inside/.test(pageText(n))).length, 0, "nor on a plugin");
	const broken = await shell(t, () => settings({ writable: false, why_not: "bots.yaml does not read as it is: concurrency must be at least 1", fields: null, picker: null }));
	assert.equal(findAll(broken.root, (n) => n.tag === "button" && pageText(n).trim() === "Edit").length, 0);
});

test("Your name: the field, the parser's sentence, and exactly {set: {owner.name}} on Save; Use no name sends null and says what it gives", async (t) => {
	const s = await shell(t);
	s.page.on("POST", "/api/settings/change", () => ({ staged: true }));
	await s.press("Edit");
	assert.ok(s.input("Your name"));
	assert.match(s.text(), /1 to 40 letters, digits, spaces, dots, apostrophes or hyphens, starting with a letter\./);
	assert.match(s.text(), /Without a name, bots call you Alex, as they did before this setting existed\./);
	await s.press("Save");
	assert.equal(s.post("/api/settings/change").length, 0, "an empty name is not sent");
	assert.match(s.text(), /Type a name, or press Use no name\./);
	s.type("Your name", "  Sam Rivera ");
	await s.press("Save");
	assert.deepEqual(s.post("/api/settings/change").map((c) => c.body), [{ set: { "owner.name": "Sam Rivera" } }]);
	assert.equal(s.page.calls.filter((c) => c.path === "/api/settings" && c.method === "GET").length >= 2, true, "the page asks again for what is staged");
	assert.equal(s.input("Your name"), undefined, "the form closes");
	await s.press("Edit");
	await s.press("Use no name");
	assert.deepEqual(s.post("/api/settings/change").at(-1)!.body, { set: { "owner.name": null } });
});

test("a refusal from the server is shown as its own sentence and the form stays", async (t) => {
	const s = await shell(t);
	s.page.on("POST", "/api/settings/change", () => ({ status: 400, json: { error: "owner.name must be 1 to 40 letters, digits, spaces, dots, apostrophes or hyphens, starting with a letter" } }));
	await s.press("Edit");
	s.type("Your name", "Sam<b>");
	await s.press("Save");
	assert.match(s.text(), /owner\.name must be 1 to 40 letters/);
	assert.ok(s.input("Your name"), "the form stays, with what was typed");
});

test("a new house's name copy says the owner, and a removal that loses a comment asks first and sends confirm on yes", async (t) => {
	const s = await shell(t, () => settings({ fields: { ...settings().edit.fields, owner: { explicit: "Sam", file: "Sam", running: "Sam", fallback: "the owner", legacy: false } } }));
	let first = true;
	s.page.on("POST", "/api/settings/change", (c) => { if (first && !c.body.confirm) { first = false; return { status: 409, json: { error: "x", needs_confirm: true, comments_lost: ["# who this is"] } }; } return { staged: true }; });
	await s.press("Edit");
	assert.match(s.text(), /Without a name, bots say "the owner"\./);
	await s.press("Use no name");
	assert.match(s.text(), /This removes a line that has a comment on it\./);
	assert.match(s.text(), /# who this is/);
	await s.press("Remove it");
	assert.deepEqual(s.post("/api/settings/change").map((c) => c.body), [{ set: { "owner.name": null } }, { set: { "owner.name": null }, confirm: true }]);
});

test("Limits: nine fields with their help; Save sends only what changed, numbers as numbers and durations as text; a bad number is stopped here", async (t) => {
	const s = await shell(t);
	s.page.on("POST", "/api/settings/change", () => ({ staged: true }));
	const rows = s.text();
	for (const l of LIMITS) assert.ok(rows.includes(l.label) && rows.includes(`Help for ${l.label}.`), l.key);
	fire(findAll(s.root, (n) => n.tag === "button" && pageText(n).trim() === "Edit")[1], "click");
	await settle();
	for (const l of LIMITS) assert.ok(s.input(l.label), `a field for ${l.label}`);
	s.type("Runs at once", "two");
	await s.press("Save");
	assert.match(s.text(), /Runs at once must be a whole number\./);
	assert.equal(s.post("/api/settings/change").length, 0);
	s.type("Runs at once", "2");
	s.type("Longest run", "20m");
	await s.press("Save");
	assert.deepEqual(s.post("/api/settings/change").map((c) => c.body), [{ set: { concurrency: 2, timeout: "20m" } }]);
	fire(findAll(s.root, (n) => n.tag === "button" && pageText(n).trim() === "Edit")[1], "click");
	await settle();
	await s.press("Save");
	assert.equal(s.post("/api/settings/change").length, 1, "nothing changed, nothing sent");
});

test("a plugin's settings are a card of their own on General: the default when it is left out, what waits for a restart, and a form that sends only what changed", async (t) => {
	const PLUGINS = [
		{ plugin: "tasks", fields: [{ id: "tasks_daily", label: "Tasks a day", kind: "int", help: "Tasks one persona may make in a day.", min: 0, choices: null, default: 20, required: false, file: null, running: null }] },
		{ plugin: "dial", fields: [{ id: "dial.loud", label: "Loud", kind: "yesno", help: null, min: null, choices: null, default: false, required: false, file: true, running: false }, { id: "dial.name", label: "Name", kind: "text", help: null, min: null, choices: null, default: null, required: true, file: "one", running: "one" }, { id: "dial.who", label: "Who", kind: "persona", help: null, min: null, choices: null, default: null, required: true, file: "ops", running: "ops" }] },
	];
	const s = await shell(t, () => settings({ fields: { ...settings().edit.fields, plugins: PLUGINS } }));
	s.page.on("POST", "/api/settings/change", () => ({ staged: true }));
	assert.match(s.text(), /Tasks Edit Tasks a day 20 \(the default\)/);
	assert.match(s.text(), /Loud No → Yes after restart/);
	const card = (label: string) => findAll(s.root, (n) => n.tag === "section" && n.attrs["aria-label"] === label)[0];
	const editIn = (label: string) => findAll(card(label), (n) => n.tag === "button" && pageText(n).trim() === "Edit")[0];
	fire(editIn("Tasks"), "click");
	await settle();
	s.type("Tasks a day", "many");
	await s.press("Save");
	assert.match(s.text(), /Tasks a day must be a whole number\./);
	s.type("Tasks a day", "8");
	await s.press("Save");
	fire(editIn("Dial"), "click");
	await settle();
	s.type("Name", "");
	await s.press("Save");
	assert.match(s.text(), /Name cannot be left empty\./);
	s.type("Name", "two");
	const who = s.select("Who");
	assert.deepEqual(findAll(who, (n) => n.tag === "option").map((n) => n.attrs.value), ["ops", "news"], "a persona field is a choice of the house's personas");
	fire(who, "change", { target: { value: "news" } });
	await settle();
	await s.press("Save");
	assert.deepEqual(s.post("/api/settings/change").map((c) => c.body), [{ set: { tasks_daily: 8 } }, { set: { "dial.name": "two", "dial.who": "news" } }], "the switch left as it was is not sent");
});

test("a plugin's own model is a card on the Model tab: off until its model is chosen, listed from the house model's server, and a pasted key goes to its file first", async (t) => {
	const f = (id: string, label: string, kind: string, over: Any = {}) => ({ id, label, kind, help: null, min: null, choices: null, default: null, required: false, file: null, running: null, ...over });
	const PLUGINS = [
		{ plugin: "tasks", on: true, place: "general", line: "", fields: [f("tasks_daily", "Tasks a day", "int", { default: 20 })] },
		{ plugin: "embeddings", on: false, place: "model", line: "Search by meaning.", fields: [f("embeddings.id", "Embedding model", "model", { required: true }), f("embeddings.base_url", "Server", "server"), f("embeddings.key_file", "Key", "key_file")] },
	];
	const s = await shell(t, () => settings({ fields: { ...settings().edit.fields, plugins: PLUGINS } }));
	s.page.on("POST", "/api/settings/model/list", () => ({ models: [{ id: "nomic-embed", context: null, tools: null }, { id: "qwen3", context: null, tools: true }] }));
	s.page.on("POST", "/api/settings/model/key", () => ({ saved: true, file: "emb_key" }));
	s.page.on("POST", "/api/settings/change", () => ({ staged: true }));
	assert.doesNotMatch(s.text(), /Embedding model/, "not on General");
	await s.tab("model");
	assert.match(s.text(), /Embeddings Edit Search by meaning\. Off\. Press Edit and choose the embedding model to turn it on/);
	assert.doesNotMatch(s.text(), /The house model's server/, "an off card with nothing staged is its note alone");
	const card = findAll(s.root, (n) => n.tag === "section" && n.attrs["aria-label"] === "Embeddings")[0];
	fire(findAll(card, (n) => n.tag === "button" && pageText(n).trim() === "Edit")[0], "click");
	await settle();
	await s.press("List models");
	assert.deepEqual(s.post("/api/settings/model/list").map((c) => c.body), [{ base_url: "http://127.0.0.1:11434/v1", key_file: null }], "the house model's server, with its key (none here)");
	const pick = findAll(s.root, (n) => n.tag === "select" && n.kids.some((o: Any) => o.attrs.value === "nomic-embed"))[0];
	fire(pick, "change", { target: { value: "nomic-embed" } });
	await settle();
	s.type("Server", "https://emb.example.com/v1");
	fire(findAll(s.root, (n) => n.tag === "select" && n.kids.some((o: Any) => o.attrs.value === "file"))[0], "change", { target: { value: "file" } });
	await settle();
	s.type("Key: paste the key", "sk-1");
	await s.press("Save");
	assert.deepEqual(s.post("/api/settings/model/key").map((c) => c.body), [{ file: "embeddings_key", key: "sk-1" }]);
	assert.deepEqual(s.post("/api/settings/change").map((c) => c.body), [{ set: { "embeddings.id": "nomic-embed", "embeddings.base_url": "https://emb.example.com/v1", "embeddings.key_file": "embeddings_key" } }]);
});

test("a value that waits for a restart is shown beside the one running", async (t) => {
	const lim = LIMITS.map((l) => (l.key === "concurrency" ? { ...l, file: 3 } : l));
	const s = await shell(t, () => settings({ fields: { ...settings().edit.fields, limits: lim, owner: { explicit: "Sam", file: "Sam", running: "Alex", fallback: "Alex", legacy: true } } }));
	assert.match(s.text(), /Runs at once 1 → 3 after restart/);
	assert.match(s.text(), /Your name Sam after restart/);
});

test("Model: the form sends one block; a pasted key goes to its own route first, once, and never into the block; leaving the longest reply empty sends nothing for it", async (t) => {
	const s = await shell(t);
	s.page.on("POST", "/api/settings/model", () => ({ staged: true }));
	s.page.on("POST", "/api/settings/model/key", () => ({ saved: true, file: "model_key" }));
	await s.tab("model");
	const modelEdit = findAll(s.root, (n) => n.tag === "button" && pageText(n).trim() === "Edit")[0];
	fire(modelEdit, "click");
	await settle();
	for (const label of ["Server address", "Model id", "Longest reply in tokens"]) assert.ok(s.input(label), label);
	const password = () => findAll(s.root, (n) => n.tag === "input" && n.attrs.type === "password");
	assert.equal(password().length, 0, "no key box while the server needs no key");
	assert.match(s.text(), /The provider label and the compatibility flags are changed in bots\.yaml by hand\./);
	fire(s.select("Key") ?? findAll(s.root, (n) => n.tag === "select" && n.kids.some((o: Any) => o.attrs.value === "file"))[0], "change", { target: { value: "file" } });
	await settle();
	assert.equal(password().length, 1);
	assert.match(s.text(), /bots saves it in ~\/\.config\/bots\/model_key, readable only by you, and never shows it again\. Leave it empty to keep the file as it is\./);
	s.type("Paste the key", "sk-test-123");
	s.type("Model id", "qwen3-32b");
	await s.press("Save");
	await settle();
	assert.deepEqual(s.post("/api/settings/model/key").map((c) => c.body), [{ file: "model_key", key: "sk-test-123" }]);
	assert.deepEqual(s.post("/api/settings/model").map((c) => c.body), [{ block: { base_url: "http://127.0.0.1:11434/v1", id: "qwen3-32b", key_file: "model_key", thinking: "off", context_window: 131072, images: false } }]);
	assert.ok(!JSON.stringify(s.post("/api/settings/model")).includes("sk-test"), "the key never goes into bots.yaml");
});

test("Model: OpenRouter fills the address and the key file, List models offers what the server has without the ones that cannot call tools, and a refusal says why", async (t) => {
	const none = () => settings({ fields: { ...settings().edit.fields, model: { configured: false, running_id: null, providers: [OPENAI] } } }, { model: { configured: false, state: "unreachable", why: "no model" } });
	const s = await shell(t, none);
	s.page.on("POST", "/api/settings/model/detect", () => ({ found: [] }));
	s.page.on("POST", "/api/settings/model", () => ({ staged: true }));
	s.page.on("POST", "/api/settings/model/key", () => ({ saved: true, file: "openrouter_key" }));
	s.page.on("POST", "/api/settings/model/list", () => ({ models: [{ id: "a/chat", context: 131072, tools: true }, { id: "b/no-tools", context: 8192, tools: false }, { id: "c/big", context: 262144, tools: true }] }));
	await s.tab("model");
	// With no model the tab opens on its form.
	await settle();
	await s.press("OpenRouter");
	assert.equal(s.input("Server address").attrs.value, "https://openrouter.ai/api/v1");
	s.type("Paste the key", "sk-or-1");
	await s.press("List models");
	await settle();
	assert.deepEqual(s.post("/api/settings/model/key").map((c) => c.body), [{ file: "openrouter_key", key: "sk-or-1" }]);
	assert.deepEqual(s.post("/api/settings/model/list").map((c) => c.body), [{ base_url: "https://openrouter.ai/api/v1", key_file: "openrouter_key" }]);
	const choice = findAll(s.root, (n) => n.tag === "select" && n.attrs["data-key"] === "settings:id")[0];
	assert.deepEqual(choice.kids.map((o) => pageText(o).trim()), ["Choose a model…", "a/chat · 131k context", "c/big · 262k context"]);
	assert.match(s.text(), /1 that the server says cannot call tools are left out/);
	fire(choice, "change", { target: { value: "c/big" } });
	s.page.on("POST", "/api/settings/model/list", () => ({ status: 409, json: { error: "Could not list the models: the server refused the key (401)." } }));
	await s.press("List again");
	await settle();
	assert.match(s.text(), /Could not list the models: the server refused the key \(401\)\./);
	await s.press("Use this model");
	await settle();
	assert.equal(s.post("/api/settings/model/key").length, 1, "the key was saved once, before the list, and the box is empty again");
	assert.deepEqual(s.post("/api/settings/model").at(-1)!.body, { block: { base_url: "https://openrouter.ai/api/v1", id: "c/big", key_file: "openrouter_key", thinking: "off", context_window: 131072, images: false } });
});

test("Model: with none yet the form says Add a model, and a bad context window or reply is stopped here", async (t) => {
	const none = () => settings({ fields: { ...settings().edit.fields, model: { configured: false, running_id: null, providers: [OPENAI] } } }, { model: { configured: false, state: "unreachable", why: "no model" } });
	const s = await shell(t, none);
	s.page.on("POST", "/api/settings/model/detect", () => ({ found: [] }));
	s.page.on("POST", "/api/settings/model", () => ({ staged: true }));
	await s.tab("model");
	await settle();
	assert.match(s.text(), /Add a model\. Until then your messages wait, and nothing is lost\./);
	s.type("Server address", "http://127.0.0.1:1234/v1");
	s.type("Model id", "m");
	s.type("Longest reply in tokens", "lots");
	await s.press("Use this model");
	assert.match(s.text(), /The longest reply must be a whole number of tokens, or empty\./);
	s.type("Longest reply in tokens", "20000");
	await s.press("Use this model");
	assert.deepEqual(s.post("/api/settings/model")[0].body, { block: { base_url: "http://127.0.0.1:1234/v1", id: "m", key_file: null, thinking: "off", context_window: 131072, images: false, max_tokens: 20000 } });
});

test("Model: Thinking in chats sends nothing while it is the same, its level when chosen, and null to take it out", async (t) => {
	const cases: [string | null, string, unknown][] = [[null, "", undefined], [null, "low", "low"], ["low", "", null]];
	for (const [now, pick, want] of cases) {
		const old = settings().edit.fields.model;
		const model = { ...old, chat_thinking: now, explicit: now ? [...old.explicit, "chat_thinking"] : old.explicit };
		const s = await shell(t, () => settings({ fields: { ...settings().edit.fields, model } }));
		s.page.on("POST", "/api/settings/model", () => ({ staged: true }));
		await s.tab("model");
		fire(findAll(s.root, (n) => n.tag === "button" && pageText(n).trim() === "Edit")[0], "click");
		await settle();
		await fire(s.select("Thinking in chats"), "change", { target: { value: pick } });
		await s.press("Save");
		await settle();
		assert.deepEqual((s.post("/api/settings/model").at(-1)!.body as { block: Record<string, unknown> }).block.chat_thinking, want);
	}
});

const STAGED = { changes: ["Your name", "Runs at once"], at: "2026-11-22T10:00:00+01:00", stale: false, diff: { text: "@@ -1,2 +1,3 @@\n # the house\n-concurrency: 1\n+concurrency: 2\n+owner:\n", additions: 2, deletions: 1 } };
const waiting = (over: Any = {}) => () => settings({ staged: STAGED, candidate: "c1", restart: { can: true, why_not: null, via: "launchd", supervised: true, min_uptime_s: 120 }, ...over });

test("what waits is listed with the exact difference, and Apply asks first with the words of what happens", async (t) => {
	const s = await shell(t, waiting());
	assert.match(s.text(), /Waiting for you: Your name, Runs at once\./);
	const diff = findAll(s.root, (n) => n.tag === "pre")[0];
	assert.deepEqual(findAll(diff, (n) => n.tag === "span").map((n) => [n.attrs.class, pageText(n).trim()]), [["at", "@@ -1,2 +1,3 @@"], ["", "# the house"], ["del", "-concurrency: 1"], ["add", "+concurrency: 2"], ["add", "+owner:"]]);
	await s.press("Apply and restart…");
	assert.match(s.text(), /Restart bots now\?/);
	assert.match(s.text(), /bots stops for a few seconds, then carries on\. If the new settings do not start, bots puts the old ones back and tells you\./);
	assert.equal(s.post("/api/settings/restart").length, 0, "nothing is sent until the second press");
	await s.press("Not now");
	assert.match(s.text(), /Apply and restart…/);
});

test("Apply is off, with the reason, when the server says a restart cannot happen now", async (t) => {
	const s = await shell(t, waiting({ restart: { can: false, why_not: "bots started a moment ago; try again in a minute.", via: "launchd", supervised: true, min_uptime_s: 120 } }));
	assert.equal(s.button("Apply and restart…").attrs.disabled !== undefined, true);
	assert.match(s.text(), /bots started a moment ago; try again in a minute\./);
});

test("Apply and restart sends the version and the candidate shown, then asks every two seconds through errors until the start time changes", async (t) => {
	let polls = 0;
	const s = await shell(t, () => (polls++ < 3 ? waiting()() : settings({}, { computer: { sha: "x", house: "/h", started_at: "2026-11-22T10:05:00+01:00", secrets: { kind: "keychain" } } })));
	s.page.on("POST", "/api/settings/restart", () => ({ status: 202, json: { restarting: true, via: "launchd", written_sha: "w" } }));
	await s.press("Apply and restart…");
	await s.press("Restart bots");
	assert.deepEqual(s.post("/api/settings/restart").map((c) => c.body), [{ version: "v1", candidate: "c1" }]);
	assert.match(s.text(), /Restarting… bots is usually back in a few seconds\./);
	assert.deepEqual(s.timers.delays.slice(-1), [2000]);
	// The server is down: the fetch throws; the page asks again.
	let down = true;
	s.page.on("GET", "/api/settings", () => { if (down) throw new Error("fetch failed"); return settings({}, { computer: { sha: "x", house: "/h", started_at: "2026-11-22T10:05:00+01:00", secrets: { kind: "keychain" } } }); });
	await s.timers.run();
	assert.match(s.text(), /Restarting…/);
	assert.equal(s.timers.pending(), 1, "it asks again");
	s.page.on("GET", "/api/settings", () => ({ status: 503, json: { error: "starting" } }));
	await s.timers.run();
	assert.equal(s.timers.pending(), 1, "a 503 is not the answer either");
	down = false;
	s.page.on("GET", "/api/settings", () => settings({}, { computer: { sha: "x", house: "/h", started_at: "2026-11-22T10:05:00+01:00", secrets: { kind: "keychain" } } }));
	await s.timers.run();
	assert.match(s.text(), /bots is back, running the new settings\./);
	assert.equal(s.timers.pending(), 0, "it stops asking");
});

test("when bots came back on the old file the page says what did not start and why", async (t) => {
	const s = await shell(t, waiting());
	s.page.on("POST", "/api/settings/restart", () => ({ status: 202, json: { restarting: true } }));
	await s.press("Apply and restart…");
	await s.press("Restart bots");
	s.page.on("GET", "/api/settings", () => settings({ reverted: { at: "2026-11-22T10:05:00+01:00", why: "the plugin named in bots.yaml did not load: ./plugins/x: boom" } }, { computer: { sha: "x", house: "/h", started_at: "2026-11-22T10:05:00+01:00", secrets: { kind: "keychain" } } }));
	await s.timers.run();
	assert.match(s.text(), /That change did not start: the plugin named in bots\.yaml did not load: \.\/plugins\/x: boom\. bots put back the file it last started with, and is running on that\./);
});

test("after 90 seconds with no answer the page says where the log is, and keeps asking", async (t) => {
	const realNow = Date.now;
	let now = 1_000_000;
	Date.now = () => now;
	try {
		const s = await shell(t, waiting());
		s.page.on("POST", "/api/settings/restart", () => ({ status: 202, json: { restarting: true } }));
		await s.press("Apply and restart…");
		await s.press("Restart bots");
		s.page.on("GET", "/api/settings", () => { throw new Error("fetch failed"); });
		now += 91_000;
		await s.timers.run();
		assert.match(s.text(), /bots has not come back yet\. Its log is ~\/Library\/Logs\/bots\.log on a Mac, or journalctl --user -u local.bots on Linux\./);
		assert.equal(s.timers.pending(), 1);
	} finally {
		Date.now = realNow;
	}
});

test("the wait for bots to come back goes on through Settings' tabs and stops when the owner leaves Settings", async (t) => {
	const s = await shell(t, waiting());
	s.page.on("POST", "/api/settings/restart", () => ({ status: 202, json: { restarting: true } }));
	await s.press("Apply and restart…");
	await s.press("Restart bots");
	s.page.on("GET", "/api/settings", () => { throw new Error("fetch failed"); });
	await s.tab("system");
	await s.timers.run();
	assert.equal(s.timers.pending(), 1, "another tab of Settings: it asks again");
	await s.go("#/feed");
	assert.equal(s.timers.pending(), 0, "leaving Settings drops the next ask");
	const before = s.calls.filter((c) => c.path === "/api/settings").length;
	await s.timers.run();
	assert.equal(s.calls.filter((c) => c.path === "/api/settings").length, before, "nothing asks the server after");
});

test("a refusal of the restart is shown in words and nothing says it is restarting; where nothing supervises, the file is written and the owner restarts by hand", async (t) => {
	const s = await shell(t, waiting());
	s.page.on("POST", "/api/settings/restart", () => ({ status: 409, json: { error: "bots is not idle: ops is running. Restart when it finishes, or stop the run in Activity, under Runs." } }));
	await s.press("Apply and restart…");
	await s.press("Restart bots");
	assert.match(s.text(), /bots is not idle: ops is running\./);
	assert.ok(!/Restarting…/.test(s.text()));
	const u = await shell(t, waiting({ restart: { can: true, why_not: null, via: null, supervised: false, min_uptime_s: 120 } }));
	u.page.on("POST", "/api/settings/restart", () => ({ written: true, restarting: false, said: "bots.yaml is written. Nothing keeps bots running on this computer, so it cannot start itself again: stop it in its terminal and start it again to use the new settings." }));
	await u.press("Apply…");
	assert.match(u.text(), /Write bots\.yaml now\?/);
	assert.match(u.text(), /Nothing restarts bots here, so this only writes bots\.yaml; then stop bots in its terminal/);
	await u.press("Write bots.yaml");
	assert.match(u.text(), /bots\.yaml is written\. Nothing keeps bots running on this computer/);
	assert.equal(u.timers.pending(), 0, "no polling: nothing restarts");
});

test("a staged change that is stale offers only Discard, and Discard sends the request and asks again", async (t) => {
	const s = await shell(t, () => settings({ staged: { ...STAGED, stale: true, diff: null }, candidate: "c1" }));
	assert.match(s.text(), /bots\.yaml was changed by hand after these changes were made, so they cannot be applied\./);
	assert.equal(s.button("Apply and restart…"), undefined);
	s.page.on("POST", "/api/settings/discard", () => ({ discarded: true }));
	await s.press("Discard these changes");
	assert.deepEqual(s.post("/api/settings/discard").map((c) => c.body), [{}]);
});

test("a change that did not start is told on the page, with the failed file's name, and Dismiss clears it", async (t) => {
	const s = await shell(t, () => settings({ reverted: { at: "2026-11-22T10:05:00+01:00", why: "concurrency must be at least 1" } }));
	assert.match(s.text(), /That change did not start: concurrency must be at least 1\./);
	assert.match(s.text(), /bots put back the file it last started with, and it is running on that\. The file that failed is kept next to it as bots\.yaml\.rejected\./);
	s.page.on("POST", "/api/settings/discard", () => ({ discarded: true }));
	await s.press("Dismiss");
	assert.equal(s.post("/api/settings/discard").length, 1);
});

test("Who can open this page shows the address and host names and has no field", async (t) => {
	const s = await shell(t, () => settings({ access: { bind: "0.0.0.0", port: 7766, allowed_hosts: ["box.tail.ts.net"] } }));
	await s.tab("system");
	assert.match(s.text(), /Who can open this page Address 0\.0\.0\.0:7766 Other computers can reach bots at this address\./);
	assert.match(s.text(), /Other names it answers to box\.tail\.ts\.net/);
	assert.match(s.text(), /Change these in bots\.yaml by hand, since a wrong value could lock you out/);
	const sec = findAll(s.root, (n) => n.tag === "h2" && pageText(n).includes("Who can open"))[0];
	assert.ok(sec);
	const local = await shell(t);
	await local.tab("system");
	assert.match(local.text(), /Only this computer can reach bots at this address\./);
});

test("Plugins: nothing runs until the second press; the look sends the choice and 'run'; the name must be typed before Add is on; Add sends the hash that was looked at", async (t) => {
	const s = await shell(t);
	const look = { choice: "house:tidy", name: "tidy", description: "Tidies.", hash: "h1", files: { count: 2, bytes: 9, names: ["index.ts", "lib.ts"] }, tools: [{ name: "tidy_up", says: "says it only reads", available: null, warning: "Moves files", min_timeout: null }], skipped: [{ name: "oc", why: "a core tool has this name" }], problem: null };
	s.page.on("POST", "/api/settings/plugins/look", () => look);
	s.page.on("POST", "/api/settings/plugins", () => ({ staged: true }));
	await s.tab("plugins");
	assert.match(s.text(), /Add your own A folder in plugins\/ in your house\. You look inside it before it is added\. T tidy In your house, plugins\//);
	await s.press("Look inside…");
	assert.equal(s.post("/api/settings/plugins/look").length, 0, "pressing Look inside only asks");
	assert.match(s.text(), /bots runs this plugin's code once, as you, to list its tools\. Do this only for code you have read or trust\./);
	await s.press("Run it and show me its tools");
	assert.deepEqual(s.post("/api/settings/plugins/look").map((c) => c.body), [{ choice: "house:tidy", confirm: "run" }]);
	assert.match(s.text(), /Tidies\./);
	assert.match(s.text(), /2 files: index\.ts, lib\.ts/);
	assert.match(s.text(), /tidy_up · says it only reads · Its author adds: Moves files/);
	assert.match(s.text(), /Left out: oc, because a core tool has this name\./);
	assert.match(s.text(), /From the next restart its code runs inside bots, as you\. Type tidy to add it\./);
	assert.equal(s.button("Add tidy").attrs.disabled !== undefined, true, "off until the name is typed");
	s.type("Type tidy to add it", "tid");
	assert.equal(s.button("Add tidy").attrs.disabled !== undefined, true);
	s.type("Type tidy to add it", "tidy");
	assert.equal(s.button("Add tidy").attrs.disabled, undefined);
	await s.press("Add tidy");
	assert.deepEqual(s.post("/api/settings/plugins").map((c) => c.body), [{ action: "add", choice: "house:tidy", hash: "h1", confirm: "tidy" }]);
});

test("Plugins: a plugin that did not load shows why and offers no Add; Cancel at the question runs nothing", async (t) => {
	const s = await shell(t);
	s.page.on("POST", "/api/settings/plugins/look", () => ({ choice: "house:tidy", name: null, description: null, hash: "h", files: { count: 1, bytes: 1, names: ["index.ts"] }, tools: [], skipped: [], problem: "It did not load: boom at import." }));
	await s.tab("plugins");
	await s.press("Look inside…");
	await s.press("Cancel");
	assert.equal(s.post("/api/settings/plugins/look").length, 0);
	await s.press("Look inside…");
	await s.press("Run it and show me its tools");
	assert.match(s.text(), /It did not load: boom at import\./);
	assert.equal(s.button("Add tidy"), undefined);
});

test("Plugins: a folder that cannot be offered says why, and with nothing to offer the page says where plugins go", async (t) => {
	const s = await shell(t, () => settings({ picker: [{ source: "house", label: "In your house, plugins/", path: "~/Bots/plugins", usable: false, why: "a persona's shell can write there (bots.shell.write /x): what it writes would run as you at the next start", choices: [] }, { source: "repo", label: "Shipped with bots", path: "/r", usable: true, why: null, choices: [] }] }));
	await s.tab("plugins");
	assert.match(s.text(), /Nothing to add yet\. A plugin is a folder with an index\.ts in it/);
	assert.match(s.text(), /In your house, plugins\/ is left out: a persona's shell can write there/);
});

test("Plugins: Remove asks the server, shows who loses tools, and removes only on the second press with confirm", async (t) => {
	const s = await shell(t);
	let n = 0;
	// The first answer is a plain 200 that asks, not an error: nothing is logged by the browser.
	s.page.on("POST", "/api/settings/plugins", () => (n++ ? { staged: true } : { needs_confirm: true, name: "weather", holders: [{ persona: "news", name: "News", tools: ["forecast"] }], comments_lost: ["# mine"] }));
	await s.tab("plugins");
	await s.press("Remove weather");
	assert.match(s.text(), /Remove weather\?/);
	assert.match(s.text(), /News uses its tools \(forecast\)\. They keep the name, the tool stops being offered, and you get a notice\. You can turn it off on their Setup pages first\./);
	assert.match(s.text(), /This also removes a comment: # mine/);
	await s.press("Remove weather");
	assert.deepEqual(s.post("/api/settings/plugins").map((c) => c.body), [{ action: "remove", spec: "~/code/weather" }, { action: "remove", spec: "~/code/weather", confirm: true }]);
});

test("the page's code never reads the address, takes a key anywhere but the model's own box, uses an em dash, or writes markup", () => {
	const src = fs.readFileSync(path.join(import.meta.dirname, "Settings.tsx"), "utf8");
	assert.ok(src.length > 20000);
	assert.ok(!/\blocation\b/.test(src), "no form is ever filled from the address");
	// One key box, drawn for the model's key and a plugin's model's, posting to the key route and never drawn with a value the server sent.
	assert.equal(src.match(/type="password"/g)?.length, 1);
	assert.match(src, /<input type="password" className="app-in" value=\{v == null \? "" : String\(v\)\}/);
	assert.match(src, /<KeyPaste k="key_paste" /);
	assert.match(src, /<KeyPaste k=\{"paste:" \+ x\.id\} /);
	assert.equal(src.match(/<KeyPaste /g)?.length, 2);
	assert.ok(!/innerHTML|insertAdjacentHTML|document\.write|dangerouslySetInnerHTML/.test(src));
	assert.ok(!/—/.test(src), "no em dash in the page's words");
});

test("after bots came back, a change staged since still shows its bar and its Apply, under the answer", async (t) => {
	let staged = false;
	const s = await shell(t, () => (staged ? waiting()() : settings()));
	s.page.on("POST", "/api/settings/restart", () => ({ status: 202, json: { restarting: true } }));
	// Reach the "back" answer by a restart that came back.
	staged = true;
	// Opening the tab again reads the settings again.
	await s.page.go("#/");
	await s.page.go("#/settings");
	await s.press("Apply and restart…");
	await s.press("Restart bots");
	s.page.on("GET", "/api/settings", () => settings({ staged: STAGED, candidate: "c2", restart: { can: true, why_not: null, via: "launchd", supervised: true, min_uptime_s: 120 } }, { computer: { sha: "x", house: "/h", started_at: "2026-11-22T10:09:00+01:00", secrets: { kind: "keychain" } } }));
	await s.timers.run();
	assert.match(s.text(), /bots is back, running the new settings\./);
	assert.match(s.text(), /Waiting for you: Your name, Runs at once\./, "what was staged since is not hidden by the answer");
	assert.ok(s.button("Apply and restart…"));
	await s.press("Dismiss");
	assert.ok(!/bots is back/.test(s.text()));
	assert.ok(s.button("Apply and restart…"));
});

test("no form, and no state of one, shows the text null or undefined", async (t) => {
	const s = await shell(t);
	const words = () => findAll(s.root, (n) => typeof n.text === "string" && /\b(null|undefined)\b/.test(n.text)).map((n) => n.text);
	assert.deepEqual(words(), [], "the page as it opens");
	for (const which of [0, 1, 2]) {
		await s.press("Edit");
		assert.deepEqual(words(), [], `the form number ${which}`);
		await s.press("Cancel");
	}
	// The confirm that a removal asks for sits in the same list of actions.
	s.page.on("POST", "/api/settings/change", () => ({ status: 409, json: { error: "That removes a line with a comment.", needs_confirm: true, comments_lost: ["# kept for Sam"] } }));
	await s.press("Edit");
	s.type("Your name", "Sam");
	await s.press("Save");
	assert.match(s.text(), /This removes a line that has a comment on it/);
	assert.deepEqual(words(), [], "the confirm");
});

test("a refusal of Apply (422) closes the confirmation, says why, and offers Discard", async (t) => {
	const s = await shell(t, waiting());
	s.page.on("POST", "/api/settings/restart", () => ({ status: 422, json: { error: "bots.yaml would not start: concurrency must be at least 1. Nothing was written." } }));
	await s.press("Apply and restart…");
	await s.press("Restart bots");
	assert.match(s.text(), /concurrency must be at least 1\. Nothing was written\./);
	assert.equal(s.button("Restart bots"), undefined, "the confirmation is closed");
	assert.ok(s.button("Discard"), "Discard is offered");
	assert.ok(s.button("Apply and restart…"), "and Apply can be tried again");
});

test("a staged change that does not read says so plainly, with the server's reason, and offers Discard only", async (t) => {
	const why = "The staged changes would not start: concurrency must be at least 1. Discard them to go on.";
	const s = await shell(t, waiting({ writable: false, why_not: why, fields: null, picker: null, restart: { can: false, why_not: null, via: "launchd", supervised: true, min_uptime_s: 120 } }));
	assert.ok(s.text().includes("The staged changes would not start: concurrency must be at least 1."), s.text().slice(0, 400));
	assert.ok(s.button("Discard"));
	assert.equal(s.button("Apply and restart…"), undefined, "no Apply for a file that would not start");
	s.page.on("POST", "/api/settings/discard", () => ({ discarded: true }));
	await s.press("Discard");
	assert.equal(s.post("/api/settings/discard").length, 1);
});

test("the name field takes as many characters as the parser does", async (t) => {
	const s = await shell(t);
	await s.press("Edit");
	assert.equal(s.input("Your name").attrs.maxlength, "40");
});

test("a staged file that does not parse shows one plain sentence, not the parser's lines, its caret or the dangling advice, and Discard", async (t) => {
	const why = `The staged changes would not start: bots.yaml line 4: mapping values are not allowed here ${"x".repeat(200)}\n\nconcurrency: : 2\n            ^\n. Discard them to go on.`;
	const s = await shell(t, waiting({ writable: false, why_not: why, fields: null, picker: null, restart: { can: false, why_not: null, via: "launchd", supervised: true, min_uptime_s: 120 } }));
	const line = findAll(s.root, (n) => n.attrs?.class === "error-line").map((n) => pageText(n).trim())[0];
	assert.match(line, /^The staged changes would not start: bots\.yaml line 4: mapping values are not allowed here x+…$/);
	assert.ok(line.length <= 161);
	assert.ok(!/\^|\. Discard them|concurrency: :/.test(s.text()), s.text());
	assert.ok(s.button("Discard"));
});

test("Show the change: the diff is in the page, and once the disclosure is open it is the open details' content", async (t) => {
	const s = await shell(t, waiting());
	const details = findAll(s.root, (n) => n.tag === "details" && n.attrs.class === "set-more");
	assert.equal(details.length, 1);
	assert.equal(pageText(details[0].kids[0]).trim(), "Show the change");
	assert.equal(details[0].open, false, "closed as it starts");
	// The diff is the disclosure's own content, so the browser shows it exactly when the disclosure is open.
	const pre = findAll(details[0], (n) => n.tag === "pre" && n.attrs.class === "set-diff");
	assert.equal(pre.length, 1);
	assert.match(pageText(pre[0]), /\+concurrency: 2/);
	// Opened by the owner (the toggle a browser fires), and a render that follows keeps it open with the diff in it.
	details[0].open = true;
	fire(details[0], "toggle");
	await s.press("Apply and restart…");
	await s.press("Not now");
	const again = findAll(s.root, (n) => n.tag === "details" && n.attrs.class === "set-more");
	assert.equal(again.length, 1);
	assert.equal(again[0].open, true, "still open after a render");
	assert.match(pageText(findAll(again[0], (n) => n.tag === "pre")[0]), /\+concurrency: 2/);
});

test("Plugins: a card's switch asks before turning a plugin off, says who loses tools, and a staged change reads Off after restart; an off plugin turns on in one press", async (t) => {
	const off = { name: "voice", on: false, how: "bundled", claims: null, pages: [], service: false, state: "off", error: null, spec: "~/bots/plugins/voice", path: "~/bots/plugins/voice", in_repo: true, description: null, tools: [], skipped: [] };
	let staged = false;
	const data = () => {
		const d = settings({ plugins_off: staged ? ["~/code/weather", "~/bots/plugins/voice"] : ["~/bots/plugins/voice"] });
		d.plugins.items = [{ ...d.plugins.items[0], on: true, how: "listed", pages: [{ id: "w", label: "Weather" }], claims: "weather", service: true }, off];
		return d;
	};
	const s = await shell(t, data);
	let n = 0;
	s.page.on("POST", "/api/settings/plugins", () => (n++ ? (staged = true, { staged: true }) : { needs_confirm: true, name: "weather", holders: [{ persona: "news", name: "News", tools: ["forecast"] }], comments_lost: [] }));
	await s.tab("plugins");
	assert.match(s.text(), /weather .*Page: Weather.*Settings: weather: in bots\.yaml.*Runs while bots runs/);
	assert.match(s.text(), /voice Off\. Its code does not run, so bots knows only its folder\..*Loads because bots\.yaml has its block/);
	const sw = (name: string) => findAll(s.root, (x) => x.tag === "button" && x.attrs.role === "switch" && String(x.attrs["aria-label"]).endsWith(name))[0];
	assert.equal(sw("weather").attrs["aria-checked"], "true");
	assert.equal(sw("voice").attrs["aria-checked"], "false");
	fire(sw("weather"), "click");
	await settle();
	assert.match(s.text(), /Turn weather off\?.*its page leaves the sidebar.*News uses its tools \(forecast\) and will work without them\./);
	await s.press("Turn off");
	assert.deepEqual(s.post("/api/settings/plugins").map((c) => c.body), [{ action: "off", spec: "~/code/weather" }, { action: "off", spec: "~/code/weather", confirm: true }]);
	assert.match(s.text(), /weather Off after restart/);
	fire(sw("voice"), "click");
	await settle();
	assert.deepEqual(s.post("/api/settings/plugins").at(-1)!.body, { action: "on", spec: "~/bots/plugins/voice" });
});

test("Model: the provider is a choice; ChatGPT plan signs in on OpenAI's page and lists its models, Anthropic takes a pasted key, and a server found on this computer is offered", async (t) => {
	const none = () => settings({ fields: { ...settings().edit.fields, model: { configured: false, running_id: null, providers: [OPENAI, CHATGPT, ANTHROPIC] } } }, { model: { configured: false, state: "unreachable", why: "no model" } });
	const s = await shell(t, none);
	let signed = false;
	s.page.on("POST", "/api/settings/model", () => ({ staged: true }));
	s.page.on("POST", "/api/settings/model/key", () => ({ saved: true, file: "anthropic_key" }));
	s.page.on("POST", "/api/settings/model/detect", () => ({ found: [{ label: "LM Studio", base_url: "http://127.0.0.1:1234/v1", models: 3 }] }));
	s.page.on("POST", "/api/settings/model/list", (req: Any) => (req.body.kind ? { models: [{ id: "gpt-5", context: 400000, tools: true, thinks: true, pictures: true }, { id: "gpt-4.1", context: 1047576, tools: true, thinks: false, pictures: true }] } : { models: [{ id: "qwen3", context: 131072, tools: true }] }));
	s.page.on("POST", "/api/settings/model/signin", (req: Any) => (req.body.action === "start" ? { state: "waiting", url: "https://auth.openai.com/x", said: "Sign in on the page that opened." } : req.body.action === "code" ? ((signed = true), { state: "waiting", url: "https://auth.openai.com/x", said: "Checking the address…" }) : signed ? { state: "done", signed_in: true, said: "Signed in." } : { state: "idle", signed_in: false }));
	await s.tab("model");
	await settle();
	const radio = (kind: string) => findAll(s.root, (n) => n.tag === "input" && n.attrs.type === "radio" && n.attrs.value === kind)[0];
	assert.ok(radio("chatgpt").attrs.checked !== undefined, "it opens on the one that needs the least");
	fire(radio("openai"), "change");
	await settle();
	await settle();
	assert.match(s.text(), /Found on this computer/);
	await s.press("Use LM Studio (3 models)");
	await settle();
	assert.equal(s.input("Server address").attrs.value, "http://127.0.0.1:1234/v1");
	assert.deepEqual(s.post("/api/settings/model/list").at(-1)!.body, { base_url: "http://127.0.0.1:1234/v1", key_file: null });
	fire(radio("chatgpt"), "change");
	await settle();
	await settle();
	assert.deepEqual(s.post("/api/settings/model/list").at(-1)!.body, { kind: "chatgpt" });
	assert.equal(s.input("Server address"), undefined, "a hosted provider has no address");
	await s.press("Use this model");
	assert.match(s.text(), /Sign in first/);
	await s.press("Sign in with ChatGPT");
	await settle();
	assert.match(s.text(), /Sign in on the page that opened\./);
	s.type("The address the browser ended on", "http://127.0.0.1:1455/auth/callback?code=c");
	await s.press("Use this address");
	assert.deepEqual(s.post("/api/settings/model/signin").find((c) => c.body.action === "code")!.body, { kind: "chatgpt", action: "code", code: "http://127.0.0.1:1455/auth/callback?code=c" });
	// The page asks how the sign-in went until it is over; here it is done at the next ask.
	await s.timers.run();
	await settle();
	assert.match(s.text(), /Signed in\./);
	const pick = findAll(s.root, (n) => n.tag === "select" && n.attrs["data-key"] === "settings:id")[0];
	fire(pick, "change", { target: { value: "gpt-4.1" } });
	await s.press("Use this model");
	await settle();
	assert.deepEqual(s.post("/api/settings/model").at(-1)!.body, { block: { kind: "chatgpt", id: "gpt-4.1", thinking: "off", images: true, context_window: null } });
	await s.tab("model");
	fire(findAll(s.root, (n) => n.tag === "button" && pageText(n).trim() === "Edit")[0], "click");
	await settle();
	fire(radio("anthropic"), "change");
	await settle();
	await settle();
	assert.deepEqual(s.post("/api/settings/model/list").at(-1)!.body, { kind: "anthropic" });
	s.type("Paste the key", "sk-ant-1");
	const pick2 = findAll(s.root, (n) => n.tag === "select" && n.attrs["data-key"] === "settings:id")[0];
	fire(pick2, "change", { target: { value: "gpt-5" } });
	await s.press("Use this model");
	await settle();
	assert.deepEqual(s.post("/api/settings/model/key").at(-1)!.body, { file: "anthropic_key", key: "sk-ant-1" });
	assert.deepEqual(s.post("/api/settings/model").at(-1)!.body, { block: { kind: "anthropic", key_file: "anthropic_key", id: "gpt-5", thinking: "off", images: true, context_window: null } });
});

test("Model: the first one is saved and applied in one press, and the page then leads to Home", async (t) => {
	const none = (edit: Any = {}, started = "2026-11-22T10:00:00+01:00") => settings({ fields: { ...settings().edit.fields, model: { configured: false, running_id: null, providers: [OPENAI] } }, ...edit }, { model: { configured: false, state: "unreachable", why: "no model" }, computer: { ...settings().computer, started_at: started } });
	let staged = false;
	const s = await shell(t, () => (staged ? none({ staged: { changes: ["Model"], at: "x", stale: false, diff: null }, candidate: "c9", restart: { can: true, why_not: null, via: "launchd", supervised: true, min_uptime_s: 120 } }) : none()));
	s.page.on("POST", "/api/settings/model/detect", () => ({ found: [] }));
	s.page.on("POST", "/api/settings/model", () => { staged = true; return { staged: true }; });
	s.page.on("POST", "/api/settings/restart", () => ({ restarting: true }));
	await s.tab("model");
	await settle();
	s.type("Server address", "http://127.0.0.1:1234/v1");
	s.type("Model id", "m");
	await s.press("Use this model");
	await settle();
	assert.deepEqual(s.post("/api/settings/restart").map((c) => c.body), [{ version: "v1", candidate: "c9" }]);
	assert.match(s.text(), /Restarting…/);
	s.page.on("GET", "/api/settings", () => settings({}, { computer: { ...settings().computer, started_at: "2026-11-22T10:05:00+01:00" } }));
	await s.timers.run();
	await settle();
	assert.match(s.text(), /bots is back, and has its model\. Start using bots/);
});

test("Plugins: one that comes with bots says what it is and turns on in one press; one waiting says so, and one that needs settings opens its form", async (t) => {
	const repo = { source: "repo", label: "Shipped with bots", path: "/r", usable: true, why: null, choices: [{ choice: "repo:tasks", name: "tasks", title: "Tasks and the Board", about: "Hand work on." }, { choice: "repo:moon", name: "moon", title: "Moon", waiting: true }, { choice: "repo:voice", name: "voice", title: "Voice", setup: "model" }] };
	const s = await shell(t, () => settings({ picker: [repo] }));
	s.page.on("POST", "/api/settings/plugins", () => ({ staged: true }));
	await s.tab("plugins");
	assert.match(s.text(), /Comes with bots M Moon On after restart .* T Tasks and the Board Hand work on\. Turn on V Voice Set up/);
	assert.equal(findAll(s.root, (n) => n.tag === "a" && n.attrs["aria-label"] === "Set up Voice")[0].attrs.href, "#/settings/model");
	await s.press("Turn on");
	assert.deepEqual(s.post("/api/settings/plugins").map((c) => c.body), [{ action: "add", choice: "repo:tasks", confirm: true }]);
	assert.equal(s.post("/api/settings/plugins/look").length, 0);
});
