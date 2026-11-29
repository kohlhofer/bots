// The Settings page: the real modules over a fake document and a fake fetch. The route, the sidebar link, every section's words, the key rows, Check now and when the page reloads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uiCss, uiSource } from "./ui-source.ts";
import { findAll, fire, loadMain, mod, pageText, persona, startPage } from "./ui-dom.ts";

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

async function shell(t: Parameters<typeof startPage>[0], data: unknown = settings()) {
	const started = await startPage(t);
	const root = started.page.mountRoot();
	const main = await loadMain();
	const net = await mod("net");
	const { S } = await mod("state");
	net.setToken("t");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona(), persona({ id: "news", name: "News" })];
	S.status = { running: [], pending: [], model: "ok" };
	started.page.on("GET", "/api/settings", () => data as never);
	const late = await mod("late");
	// The page's tabs: General is #/settings, the others #/settings/<tab>.
	const open = async (tab = "general") => { await started.page.go(tab === "general" ? "#/settings" : "#/settings/" + tab); };
	return { ...started, root, main, net, S, late, open, text: () => pageText(root) };
}

test("the route: #/settings is the Settings page, and the old #/settings/connections still opens Apps", async (t) => {
	const { page } = await startPage(t);
	const { route } = await mod("router");
	page.location.hash = "#/settings";
	assert.deepEqual(route(), { view: "settings", tab: "general" });
	for (const tab of ["model", "plugins", "system"]) {
		page.location.hash = "#/settings/" + tab;
		assert.deepEqual(route(), { view: "settings", tab });
	}
	page.location.hash = "#/settings/nowhere";
	assert.deepEqual(route(), { view: "settings", tab: "general" }, "an unknown tab is General");
	assert.deepEqual(page.location.replaced, []);
	page.location.hash = "#/settings/connections";
	assert.deepEqual(route(), { view: "apps" });
	assert.deepEqual(page.location.replaced, ["#/settings/apps"], "the address is replaced, so back does not return to the old one");
	assert.ok(!/#\/settings\/connections/.test(uiSource().replace(/p\[0\] === "settings" && p\[1\] === "connections"[^\n]*\n/, "")), "no link to the old address");
});

test("the sidebar links to Settings, not to the pages that became its tabs, and the top bar says Settings on each tab", async (t) => {
	const s = await shell(t);
	s.page.location.hash = "#/";
	s.late.rerender();
	const links = findAll(s.root.querySelector(".side")!, (n) => n.tag === "a").map((a) => [a.attrs.href, pageText(a).trim()]);
	const at = links.findIndex(([h]) => h === "#/settings");
	assert.ok(at > 0, "the Settings link");
	assert.equal(links[at][1], "Settings");
	for (const gone of ["#/apps", "#/about", "#/review"]) assert.ok(!links.some(([h]) => h === gone), gone + " is a tab of Settings now");
	await s.open();
	assert.match(pageText(s.root.querySelector(".top")!), /Settings/);
	s.S.about = { text: "", hash: "h", max: 4000 };
	s.page.location.hash = "#/settings/about";
	s.late.rerender();
	assert.match(pageText(s.root.querySelector(".top")!), /Settings/, "the top bar on a tab with a view of its own");
	const side = findAll(s.root.querySelector(".side")!, (n) => n.tag === "a" && n.attrs.href === "#/settings")[0];
	assert.equal(side.attrs.class, "on", "the Settings link is marked on its tabs");
});

test("going to #/settings asks for GET /api/settings, and its tabs draw the model, the plugins and this computer", async (t) => {
	const s = await shell(t);
	await s.open();
	assert.equal(s.page.calls.filter((c) => c.method === "GET" && c.path === "/api/settings").length, 1);
	const tabs = findAll(s.root.querySelector(".side .pane nav")!, (n) => n.tag === "a");
	assert.deepEqual(tabs.map((a) => [a.attrs.href, pageText(a).replace(/\d+/g, "").trim()]), [["#/settings", "General"], ["#/settings/model", "Model"], ["#/settings/plugins", "Plugins"], ["#/settings/apps", "MCP & APIs"], ["#/settings/about", "About you"], ["#/settings/review", "Review"], ["#/settings/system", "System"]]);
	assert.equal(tabs[0].attrs["aria-current"], "page");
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

test("the styles: a tool row's lines sit close, and on a phone a plugin's rows stack like the others", () => {
	const css = uiCss();
	assert.match(css, /\.set-row \.sub \{[^}]*margin: 2px 0 0;/, "no 20px under every line, which main .sub gives");
	const phone = /@media \(max-width: 560px\) \{([^@]*)\}\s*\n/.exec(css.slice(css.indexOf(".set-block > .set-row {")))?.[1] ?? "";
	assert.match(phone, /\.set-block > \.set-row \{ grid-template-columns: 1fr; \}/, "the plugin rows outrank .set-row, so the phone rule names them");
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
	s.late.rerender();
	const text = s.text();
	assert.match(text, /The server answered and lists qwen3-30b\./);
	assert.match(text, /Checked at .*This proves the server answers and knows the model\. It does not prove that the model can call tools, or that the server was given a context length of at least 98,304 tokens/);
	assert.ok(!text.includes("Asking the server…"));
});

test("Check now: a server that is not ready says what it said, lists what it knows with the count, and a 409 shows its sentence", async (t) => {
	const s = await shell(t);
	await s.open("model");
	const { checkNow } = await mod("settings");
	s.page.on("POST", "/api/settings/model/check", () => ({ json: { ok: false, kind: "unlisted", url: "u", status: 200, said: "answered 200 and does not list qwen3-30b", listed: ["a", "b", "c"], listed_count: 925, checked_at: "2026-11-22T14:02:00", cached: false } }));
	await checkNow();
	s.late.rerender();
	let text = s.text().replace(/\s+/g, " ");
	assert.match(text, /The server is not ready: answered 200 and does not list qwen3-30b\./);
	assert.match(text, /It lists: a, b, c \(3 of 925\)\./);
	assert.match(text, /bots\.yaml itself is fine\. The server, its address or the model id needs a look\./);
	s.page.on("POST", "/api/settings/model/check", () => ({ json: { ok: false, kind: "refused", url: "u", status: 401, said: "answered 401: the server refused the key in model_key", checked_at: "2026-11-22T14:03:00", cached: false } }));
	await checkNow();
	text = s.text().replace(/\s+/g, " ");
	assert.match(text, /refused the key in model_key/);
	assert.match(text, /fix the file and press Check now again/);
	s.page.on("POST", "/api/settings/model/check", () => ({ status: 409, json: { error: "No model is set up yet: choose one with Edit, then Apply and restart." } }));
	await checkNow();
	assert.match(s.text(), /No model is set up yet: choose one with Edit, then Apply and restart\./);
	assert.ok(!/The server is not ready/.test(s.text()), "the old answer is gone");
});

test("the page reloads on the settings, personas and model.changed events, and not on a status or an approval alone", async (t) => {
	const s = await shell(t);
	await s.open();
	const { onEvent } = await mod("events");
	const reads = () => s.page.calls.filter((c) => c.method === "GET" && c.path === "/api/settings").length;
	s.page.on("GET", "/api/status", () => ({ running: [], pending: [], model: "ok", model_error: null, model_configured: true, approvals: 0 }));
	s.page.on("GET", "/api/approvals", () => ({ approvals: [] }));
	s.page.on("GET", "/api/personas", () => ({ personas: [persona()], errors: {}, owner: { id: "alex", name: "Alex" } }));
	const first = reads();
	onEvent({ source: "bots", type: "approval.created" });
	await s.timers.run();
	assert.equal(reads(), first, "an approval changes status, which does not reload settings");
	onEvent({ source: "bots", type: "model.changed", data: { ok: false } });
	await s.timers.run();
	assert.equal(reads(), first + 1, "the model changing reloads it");
	onEvent({ source: "bots", type: "personas.changed" });
	await s.timers.run();
	assert.equal(reads(), first + 2, "so does a persona change");
});

test("a run's events do not reload the page: run.step, run.live and run.finished fetch no /api/settings", async (t) => {
	const s = await shell(t);
	await s.open();
	const { onEvent } = await mod("events");
	const reads = () => s.page.calls.filter((c) => c.method === "GET" && c.path === "/api/settings").length;
	s.page.on("GET", "/api/status", () => ({ running: [], pending: [], model: "ok", model_error: null, model_configured: true, approvals: 0 }));
	s.page.on("GET", "/api/approvals", () => ({ approvals: [] }));
	s.page.on("GET", "/api/personas", () => ({ personas: [persona()], errors: {}, owner: { id: "alex", name: "Alex" } }));
	s.page.on("GET", /^\/api\/runs/, () => ({ runs: [] }));
	s.page.on("GET", /^\/api\/messages/, () => ({ messages: [] }));
	const first = reads();
	for (const type of ["run.started", "run.step", "run.live", "run.finished"]) {
		onEvent({ source: "bots", type, persona: "ops", run: "r1", data: {} });
		await s.timers.run();
	}
	assert.equal(reads(), first, "a run changes who is busy, not the settings");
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
	s.late.rerender();
	assert.match(s.text().replace(/\s+/g, " "), /answered, but runs still wait: the model's server refused the key \(401\)/);
});

test("a failed read says so", async (t) => {
	const s = await shell(t);
	s.page.on("GET", "/api/settings", () => ({ status: 503, json: { error: "starting" } }));
	await s.open();
	assert.match(s.text(), /Could not load the settings: starting/);
});

test("Settings and Activity list their sections only in the pane, and Setup keeps its tabs", async (t) => {
	const s = await shell(t);
	await s.open();
	assert.equal(s.root.querySelectorAll("main .set-tabs").length, 0, "no tab strip beside the pane's list");
	s.page.location.hash = "#/feed";
	s.late.rerender();
	assert.equal(s.root.querySelectorAll("main .set-tabs").length, 0, "nor on Activity");
	const { tabsNav } = await mod("widgets");
	assert.equal(tabsNav("x", [["a", "A", "#/a"]], "a").attrs.class, "set-tabs", "Setup's tabs");
	assert.doesNotMatch(uiCss(), /\.set-tabs[^{]*\{\s*display:\s*none/, "no rule hides a tab strip");
});

test("the sidebar shows only the open place's context: the bots beside a chat, the sections in Settings, nothing on Home", async (t) => {
	const s = await shell(t);
	s.page.location.hash = "#/";
	s.late.rerender();
	assert.equal(s.root.querySelector(".side .pane"), null, "Home has no sidebar");
	assert.ok(!s.root.querySelector("#app")!.classList.contains("has-pane"));
	s.page.location.hash = "#/p/ops";
	s.late.rerender();
	const pane = () => s.root.querySelector(".side .pane")!;
	assert.ok(findAll(pane(), (n) => n.tag === "a" && n.attrs.href === "#/p/ops").length, "a chat: the bots beside it");
	assert.ok(s.root.querySelector("#app")!.classList.contains("has-pane"));
	await s.open("model");
	const rows = findAll(pane(), (n) => n.tag === "a" && String(n.attrs.href ?? "").startsWith("#/settings"));
	assert.deepEqual(rows.map((a) => pageText(a).replace(/\d+/g, "").trim()), ["General", "Model", "Plugins", "MCP & APIs", "About you", "Review", "System"]);
	assert.equal(rows[1].attrs["aria-current"], "page");
	assert.equal(findAll(pane(), (n) => n.tag === "a" && n.attrs.href === "#/p/ops").length, 0, "no bots while Settings is open");
	assert.equal(pageText(s.root.querySelector(".bar h1")!), "Model", "the bar names the section");
	const rail = findAll(s.root.querySelector(".rail")!, (n) => n.tag === "a" && n.attrs.href === "#/settings")[0];
	assert.equal(rail.attrs["aria-current"], "page", "the rail marks Settings");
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
