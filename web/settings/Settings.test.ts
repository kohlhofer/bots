// The Settings page's tabs drawn over /api/settings (moved from test/ui-settings.test.ts): every section's words, the key rows, Check now.
import assert from "node:assert/strict";
import { test } from "vitest";
import { findAll, fire, pageText } from "../test/legacy-dom.ts";
import { persona, settle } from "../test/page.ts";
import { settingsShell } from "./test-shell.ts";

const SECRET_WORDS = /sk-|\.config/;

const model = (over: Record<string, unknown> = {}) => ({
	configured: true, state: "ok", why: null, provider: "house", id: "qwen3-30b", base_url: "http://127.0.0.1:11434/v1", thinking: "off", context_window: 131072, max_tokens: 16384, images: false,
	key: { source: "file", file: "model_key", found: true }, run_stops_at_tokens: 81920, session_compact_tokens: 65536, ...over,
});
const tool = (over: Record<string, unknown> = {}) => ({
	name: "moon_phase", label: "Moon", line: "Says the moon's phase on a date", says: "says it only reads, workers may use it", effect: "read", effect_declared: true, taints: false, workers: true,
	min_timeout: null, warning: null, available: null, used_by: [{ id: "ops", name: "Ops" }], helpers_of: [{ id: "news", name: "News" }], ...over,
});
const settings = (over: Record<string, unknown> = {}) => ({
	model: model(),
	plugins: {
		key: "listed",
		items: [
			{ name: "moon", state: "loaded", error: null, spec: "/repo/plugins/moon", path: "/repo/plugins/moon", in_repo: true, description: "An example: the moon's phase on a date.", tools: [tool()], skipped: [{ name: "moon_x", why: "a core tool has this name" }] },
			{ name: "weather", state: "loaded", error: null, spec: "~/code/weather", path: "~/code/weather", in_repo: false, description: null, tools: [tool({ name: "forecast", label: "Forecast", available: "Needs the forecast program, which is not installed here.", warning: "Sends the city to a weather service", min_timeout: "10m", used_by: [] })], skipped: [] },
		],
		missing: [{ persona: "news", name: "News", tools: ["oc"] }],
	},
	computer: { sha: "7f9adf2e1c", house: "/Users/sam/Bots", secrets: { kind: "keychain" } },
	...over,
});

async function shell(_t: unknown, data: unknown = settings()) {
	const s = await settingsShell(() => data, "#/");
	// The page's tabs: General is #/settings, the others #/settings/<tab>.
	const open = async (tab = "general") => { await s.page.go(tab === "general" ? "#/settings" : "#/settings/" + tab); };
	// render() as the old tests called it through the late binding.
	const late = { rerender: () => s.draw() };
	return { ...s, late, open, text: () => pageText(s.root) };
}

test("going to #/settings asks for GET /api/settings, and its tabs draw the model, the plugins and this computer (the sections in the pane, the rail and the top bar: web/shell/Places.test.tsx)", async (t) => {
	const s = await shell(t);
	await s.open();
	assert.equal(s.page.calls.filter((c) => c.method === "GET" && c.path === "/api/settings").length, 1);
	let text = s.text();
	for (const tab of ["model", "plugins", "system"]) {
		await s.open(tab);
		text += " " + s.text();
	}
	for (const words of [
		"Your name and the limits every persona works within.", "The model every persona thinks with.", "/Users/sam/Bots",
		"Model", "Ready", "qwen3-30b", "http://127.0.0.1:11434/v1", "Key file", "model_key", "Found. The key itself is never shown here.",
		"131k tokens", "16k tokens", "Off", "Text only", "house", "A run stops at 82k tokens, and a session compacts past 66k.",
		"Plugins", "so add only code you have read",
		"moon", "Comes with bots", "1 tool", "An example: the moon's phase on a date.", "/repo/plugins/moon",
		"Moon", "moon_phase", "says it only reads, workers may use it", "Works on this computer", "Used by", "Ops", "Helpers of", "News", "may use it",
		"Not installed: moon_x, because a core tool has this name.",
		"weather", "~/code/weather", "Not available here: Needs the forecast program, which is not installed here.", "Its author adds: Sends the city to a weather service", "Needs runs of at least 10m", "Not used yet", "A tool that is not used yet is turned on from a persona's Setup page.",
		"News names oc, which no plugin gives. It still runs, without that tool.",
		"This computer", "bots version", "7f9adf2", "House folder", "Kept in your login Keychain.",
	]) assert.ok(text.includes(words), `the page says: ${words}`);
	assert.ok(!SECRET_WORDS.test(text), "no key and no config folder path");
	assert.ok(!text.includes("7f9adf2e1c"), "the commit is the short form");
	// Who uses a tool, and the missing tool, link to that persona's Setup page.
	await s.open("plugins");
	const hrefs = findAll(s.root, (n) => n.tag === "a").map((a) => a.attrs.href);
	assert.ok(hrefs.includes("#/p/ops/setup") && hrefs.includes("#/p/news/setup"));
	const open = findAll(s.root, (n) => n.tag === "a" && pageText(n).trim() === "Open Setup");
	assert.equal(open[0].attrs.href, "#/p/news/setup");
});

test("a tool reads as a compact group, and the hint to turn on an unused tool shows once per plugin", async (t) => {
	const unused = (name: string, label: string) => tool({ name, label, used_by: [], helpers_of: [] });
	const data = settings();
	data.plugins.items = [
		{ name: "many", state: "loaded", error: null, spec: "/p/many", path: "/p/many", in_repo: false, description: null, tools: [unused("a_one", "One"), unused("a_two", "Two"), tool({ name: "a_three", label: "Three" })], skipped: [] },
		{ name: "busy", state: "loaded", error: null, spec: "/p/busy", path: "/p/busy", in_repo: false, description: null, tools: [tool({ name: "b_one", label: "Busy one" })], skipped: [] },
	] as never;
	const s = await shell(t, data);
	await s.open("plugins");
	const text = s.text();
	const hint = "A tool that is not used yet is turned on from a persona's Setup page.";
	assert.equal(text.split(hint).length - 1, 1, "once for the plugin with two unused tools, not per tool and not for the plugin whose tools are all used");
	assert.equal(text.split("Not used yet").length - 1, 2, "each unused tool says so in its own group");
	const rows = findAll(s.root, (n) => n.attrs.class === "set-row" && pageText(n).includes("a_one"));
	assert.equal(rows.length, 1);
	const subs = findAll(rows[0], (n) => /\bsub\b/.test(String(n.attrs.class ?? "")));
	assert.ok(subs.length <= 2, "the description and one line of availability and use: " + subs.length);
	assert.match(pageText(rows[0]).replace(/\s+/g, " "), /Works on this computer · Not used yet/);
});

test("a loaded plugin whose service or house hooks did not start reads as partly loaded, with each problem; one with none does not", async (t) => {
	const data = settings();
	(data.plugins.items[0] as Record<string, unknown>).problems = ["its service did not start: port in use"];
	const s = await shell(t, data);
	await s.open("plugins");
	const text = s.text();
	assert.equal(text.split("Partly loaded").length - 1, 2, "the chip and the state row, for moon only");
	assert.ok(text.includes("Its service did not start: port in use."), text);
	assert.ok(text.includes("The rest of it works."));
	assert.ok(!text.includes("Did not load"));
});

test("with no plugins key or an empty one the page says so, and with no model it says what to do", async (t) => {
	const a = await shell(t, settings({ plugins: { key: "absent", items: [], missing: [] }, model: { configured: false, state: "unreachable", why: "no model configured" } }));
	await a.open("plugins");
	assert.match(a.text(), /No plugins yet\.\s*Add one below, or see docs\/plugins\.md\./);
	await a.open("model");
	assert.match(a.text(), /None yet/);
	assert.match(a.text(), /Press Edit to choose one: your ChatGPT plan, Claude with an Anthropic key, a model on this computer through LM Studio or Ollama, or a hosted one through OpenRouter\. Until then your messages wait, and nothing is lost\./);
	assert.equal(findAll(a.root, (n) => n.tag === "button" && pageText(n).trim() === "Check now").length, 0, "nothing to check with no model");
	const b = await shell(t, settings({ plugins: { key: "empty", items: [], missing: [] } }));
	await b.open("plugins");
	assert.match(b.text(), /bots\.yaml lists no plugins\./);
});

test("the key row says found, missing or none, and the model's state says ready, checking or not answering with why", async (t) => {
	const cases: [Record<string, unknown>, RegExp][] = [
		[{ key: { source: "file", file: "model_key", found: false } }, /The key file model_key is missing or empty.*bots reads it on every call, so no restart is needed/],
		[{ key: { source: "none", file: null, found: false } }, /None: this server does not ask for one/],
		[{ state: "checking" }, /Checking…/],
		[{ state: "unreachable", why: "the model's server is unreachable: ECONNREFUSED" }, /Not answering.*the model's server is unreachable: ECONNREFUSED/],
	];
	for (const [over, expect] of cases) {
		const s = await shell(t, settings({ model: model(over) }));
		await s.open("model");
		assert.match(s.text().replace(/\s+/g, " "), expect);
	}
});

test("Check now posts {} once, the button waits while it asks, and the answer is said in words", async (t) => {
	const s = await shell(t);
	await s.open("model");
	let release: () => void = () => {};
	const gate = new Promise<void>((r) => { release = r; });
	s.page.on("POST", "/api/settings/model/check", async () => { await gate; return { json: { ok: true, url: "u", status: 200, said: "answered 200 and lists qwen3-30b", checked_at: "2026-11-22T14:02:00", not_checked: "n", cached: false } }; });
	const button = () => findAll(s.root, (n) => n.tag === "button" && pageText(n).trim() === "Check now")[0];
	assert.equal(button().attrs.disabled === undefined || button().attrs.disabled === false, true, "ready to press");
	fire(button(), "click");
	await new Promise((r) => setImmediate(r));
	fire(button(), "click");
	assert.ok(s.text().includes("Asking the server…"));
	assert.ok(button().attrs.disabled !== undefined && button().attrs.disabled !== false, "disabled while it asks");
	release();
	await new Promise((r) => setImmediate(r));
	await new Promise((r) => setImmediate(r));
	const posts = s.page.calls.filter((c) => c.method === "POST");
	assert.equal(posts.length, 1, "a second press while it asks sends nothing");
	assert.deepEqual(posts[0].body, {});
	await s.late.rerender();
	const text = s.text();
	assert.match(text, /The server answered and lists qwen3-30b\./);
	assert.match(text, /Checked at .*This proves the server answers and knows the model\. It does not prove that the model can call tools, or that the server was given a context length of at least 98,304 tokens/);
	assert.ok(!text.includes("Asking the server…"));
});

test("Check now: a server that is not ready says what it said, lists what it knows with the count, and a 409 shows its sentence", async (t) => {
	const s = await shell(t);
	await s.open("model");
	s.page.on("POST", "/api/settings/model/check", () => ({ json: { ok: false, kind: "unlisted", url: "u", status: 200, said: "answered 200 and does not list qwen3-30b", listed: ["a", "b", "c"], listed_count: 925, checked_at: "2026-11-22T14:02:00", cached: false } }));
	await s.press("Check now");
	await settle();
	let text = s.text().replace(/\s+/g, " ");
	assert.match(text, /The server is not ready: answered 200 and does not list qwen3-30b\./);
	assert.match(text, /It lists: a, b, c \(3 of 925\)\./);
	assert.match(text, /bots\.yaml itself is fine\. The server, its address or the model id needs a look\./);
	s.page.on("POST", "/api/settings/model/check", () => ({ json: { ok: false, kind: "refused", url: "u", status: 401, said: "answered 401: the server refused the key in model_key", checked_at: "2026-11-22T14:03:00", cached: false } }));
	await s.press("Check now");
	await settle();
	text = s.text().replace(/\s+/g, " ");
	assert.match(text, /refused the key in model_key/);
	assert.match(text, /fix the file and press Check now again/);
	s.page.on("POST", "/api/settings/model/check", () => ({ status: 409, json: { error: "No model is set up yet: choose one with Edit, then Apply and restart." } }));
	await s.press("Check now");
	await settle();
	assert.match(s.text(), /No model is set up yet: choose one with Edit, then Apply and restart\./);
	assert.ok(!/The server is not ready/.test(s.text()), "the old answer is gone");
});

test("a model that is not answering names a next step with the server's address", async (t) => {
	const s = await shell(t, settings({ model: model({ state: "unreachable", why: "the model's server is unreachable: ECONNREFUSED" }) }));
	await s.open("model");
	assert.match(s.text().replace(/\s+/g, " "), /ECONNREFUSED.*Is the server running at http:\/\/127\.0\.0\.1:11434\/v1\?/);
	const ready = await shell(t);
	await ready.open();
	assert.ok(!ready.text().includes("Is the server running"), "a model that answers gets no such line");
});

test("Check now while a key refusal is held says the server answered and why runs still wait", async (t) => {
	const s = await shell(t);
	await s.open("model");
	s.page.on("POST", "/api/settings/model/check", () => ({ json: { ok: true, url: "u", status: 200, said: "answered 200 and lists qwen3-30b", checked_at: "2026-11-22T14:02:00", not_checked: "n", cached: false, held: "the model's server refused the key (401): fix the key file or the account, then restart bots" } }));
	fire(findAll(s.root, (n) => n.tag === "button" && pageText(n).trim() === "Check now")[0], "click");
	await new Promise((r) => setImmediate(r));
	await new Promise((r) => setImmediate(r));
	await s.late.rerender();
	assert.match(s.text().replace(/\s+/g, " "), /answered, but runs still wait: the model's server refused the key \(401\)/);
});

test("a failed read says so", async (t) => {
	const s = await shell(t);
	s.page.on("GET", "/api/settings", () => ({ status: 503, json: { error: "starting" } }));
	await s.open();
	assert.match(s.text(), /Could not load the settings: starting/);
});

test("the model provider shows as always on, with no switch to flip and no Remove, and the empty state still shows", async (t) => {
	const openai = { name: "openai", on: true, how: "always", claims: null, pages: [], service: false, state: "loaded", error: null, spec: "/repo/plugins/openai", path: "/repo/plugins/openai", in_repo: true, description: "Models on an OpenAI-compatible server. Every house has it.", tools: [], skipped: [], provides: { label: "OpenAI-compatible server", used: true } };
	const s = await shell(t, settings({ plugins: { key: "absent", items: [openai], missing: [] } }));
	await s.open("plugins");
	const text = s.text().replace(/\s+/g, " ");
	assert.match(text, /Always on/);
	assert.match(text, /Gives models: OpenAI-compatible server/);
	assert.match(text, /Your model runs through it/);
	assert.match(text, /No other plugins yet\./, "the provider is not a plugin the owner added");
	const sw = findAll(s.root, (n) => n.attrs.role === "switch");
	assert.equal(sw.length, 1);
	assert.equal(sw[0].attrs["aria-checked"], "true");
	assert.ok(sw[0].attrs.disabled, "it cannot be turned off");
	assert.equal(findAll(s.root, (n) => n.tag === "button" && /^Remove/.test(pageText(n).trim())).length, 0);
});

test("Review and Apps are Settings tabs drawn from their modules (moved from test/ui-main.test.ts)", async () => {
	const s = await shell(null);
	s.S.review = [];
	s.on("GET", "/api/cast", () => ({ personas: [] }));
	s.on("GET", /^\/api\/outcomes/, () => ({ weeks: [] }));
	await s.page.go("#/settings/review");
	assert.match(s.text(), /Nothing yet: a line is written for each persona/, "the Review view");
	s.S.connInfo = { store: "", invalid: {}, local: true, version: "v1", writable: true, file: "f" };
	await s.page.go("#/settings/apps");
	assert.match(s.text(), /The services the bots use with your credentials/, "the Apps view");
});

test("a secret field on the Apps tab keeps the focus, its value and its caret across a render (moved from test/ui-main.test.ts)", async () => {
	const s = await shell(null);
	s.S.connInfo = { store: "", invalid: {}, local: true, version: "v1", writable: true, file: "f" };
	s.S.connections = [];
	await s.page.go("#/settings/apps");
	s.S.connInfo = { store: "", invalid: {}, local: true, here: true, version: "v1", writable: true, file: "f" };
	await s.draw();
	await s.press("Add app by hand");
	const field = () => s.root.querySelector('[data-key="secret:new.secret"]') as HTMLInputElement;
	assert.ok(field(), "the add form has its secret field");
	field().focus();
	field().value = "abcdef";
	field().setSelectionRange(2, 4);
	await s.draw();
	assert.equal(document.activeElement, field(), "the same field, kept across the render, has the focus");
	assert.equal(field().value, "abcdef", "and what was typed, which lives only in the field");
	assert.deepEqual([field().selectionStart, field().selectionEnd], [2, 4], "with its selection");
});
