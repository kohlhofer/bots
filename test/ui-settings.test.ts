// The Settings page: the real modules over a fake document and a fake fetch. The route, the sidebar link, every section's words, the key rows, Check now and when the page reloads.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { uiCss, uiSource } from "./ui-source.ts";
import { findAll, fire, mod, pageText, persona, startPage } from "./ui-dom.ts";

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


test("the styles: a tool row's lines sit close, and on a phone a plugin's rows stack like the others", () => {
	const css = uiCss();
	assert.match(css, /\.set-row \.sub \{[^}]*margin: 2px 0 0;/, "no 20px under every line, which main .sub gives");
	const phone = /@media \(max-width: 560px\) \{([^@]*)\}\s*\n/.exec(css.slice(css.indexOf(".set-block > .set-row {")))?.[1] ?? "";
	assert.match(phone, /\.set-block > \.set-row \{ grid-template-columns: 1fr; \}/, "the plugin rows outrank .set-row, so the phone rule names them");
});

