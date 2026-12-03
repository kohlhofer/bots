// What is left of the page's node tests beside the shell: words, hues and stylesheet rules. The controller's own tests are web/app/controller.test.tsx. The page's other modules are the real ones;
// main.js is imported afresh into a fake document, and its handlers are driven the way the browser drives them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uiCss, uiFile } from "./ui-source.ts";
import { event, findAll, fire, mod, pageText, persona, pluginMod, settle, startPage } from "./ui-dom.ts";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const everything = { weeks: [], personas: [], runs: [], messages: [], approvals: [], tasks: [], sessions: [], feedback: [], skills: [], archived: [], running: [], pending: [], connections: [], invalid: {} };


test("one verb for the pause, and no host read from the status (Review and Apps as Settings tabs, and the secret field's focus: web/settings/Settings.test.ts)", async () => {
	const src = (await import("./ui-source.ts")).uiSource();
	assert.ok(!src.includes("runs paused") && !src.includes("Runs are paused"), "one verb: runs wait");
	assert.ok(!src.includes("model_config."), "nothing reads the model's host from the status");
});

test("a persona waiting for an unreachable model says so in one phrase (its chat's line: web/chat/Chat.test.tsx)", async (t) => {
	await startPage(t);
	const status = await mod("status");
	const { S } = await mod("state");
	S.status = { running: [], pending: ["p"], model: "unreachable", model_configured: true, model_error: "the model's server refused the key (401): fix the key file or the account, then restart bots" };
	assert.equal(status.stateOf({ id: "p", pending: true }).text, "waiting for the model");
});
test("the model banner's columns: home's needs list, and the whole column for a plugin page that asks for it (the banner itself: web/shell/Shell.test.tsx)", () => {
	assert.match(uiCss(), /\.health\.at-home \{ max-width: 728px; \}/, "680px of needs plus the page's 24px sides");
	assert.match(uiCss(), /\.health\.at-wide \{ max-width: none; \}/, "a plugin page that asks for the whole column (the Board) gets it");
});
test("avatar hues: stable per id, the starter house's three far apart, none in the muddy olive band, and spread round the wheel", async (t) => {
	await startPage(t);
	const { hue } = await mod("people");
	assert.equal(hue("admin"), hue("admin"), "the same id, the same hue");
	const gap = (a: number, b: number) => { const d = Math.abs(a - b) % 360; return Math.min(d, 360 - d); };
	const [a, b, e] = ["admin", "builder", "example"].map((id) => hue(id) as number);
	assert.ok(Math.min(gap(a, b), gap(a, e), gap(b, e)) >= 60, `admin ${a}, builder ${b}, example ${e}`);
	const many = Array.from({ length: 600 }, (_, i) => hue("persona-" + i) as number);
	assert.ok(many.every((h) => Number.isInteger(h) && h >= 0 && h < 360 && !(h > 40 && h < 100)), "no olive or mustard");
	const sixths = [0, 1, 2, 3, 4, 5].map((k) => many.filter((h) => h >= k * 60 && h < (k + 1) * 60).length);
	for (const [k, n] of sixths.entries()) if (k !== 1) assert.ok(n > 600 / 6 / 2, `each sixth of the wheel outside the olive band gets its share: ${sixths}`);
	assert.notEqual(hue("ops"), hue("opt"), "ids one letter apart do not share a hue");
});

test("on a phone the tab bar stays in a bot's chat, with the composer on top of it, so every place stays one tap away", () => {
	const css = uiFile("css/mobile.css");
	assert.doesNotMatch(css, /\.v-persona \.rail\s*\{[^}]*display:\s*none/, "the tab bar is not hidden in a chat");
	assert.match(css, /\.composer-dock\s*\{[^}]*bottom:\s*calc\(var\(--tabbar\)/, "the composer sits above it");
});

// A held surface press sent when the tab goes away or to the background: web/surface/Surface.test.tsx. A plugin's page told when the tab is
// hidden and back: web/plugins/Host.test.tsx.
