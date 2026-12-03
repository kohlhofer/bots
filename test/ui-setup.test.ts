// What stays in node of a persona's Setup page: its stylesheet rules, the token's one setter and the event reloads. The page itself is React: web/setup/Setup.test.tsx.
import assert from "node:assert/strict";
import { test } from "node:test";
import { between, uiCss, uiFile } from "./ui-source.ts";
import { event, findAll, fire, mod, pageText, persona, settle, startPage } from "./ui-dom.ts";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

test("Setup tools: a switch is drawn the same in every browser, and the Ask Admin link is in the main colour (the page itself: web/setup/Setup.test.tsx)", () => {
	const css = between(uiCss(), ".set-row .tool-v {", ".copy {");
	// The checkbox is drawn as a switch the same in every browser: a track with a knob, green and the knob at the end when on, dimmed when it cannot change.
	assert.match(css, /\.set-row \.tool-v input\[type=checkbox\] \{[^}]*appearance: none[^}]*width: 44px; height: 26px/);
	assert.match(css, /input\[type=checkbox\]::before \{[^}]*border-radius: 50%/, "the knob");
	assert.match(css, /input\[type=checkbox\]:checked \{ background: var\(--ok\); \}/, "on is the green of on, in both schemes");
	assert.match(css, /input\[type=checkbox\]:checked::before \{ transform: translateX\(18px\); \}/, "and the knob moves, so on is not told by colour alone");
	assert.match(css, /input\[type=checkbox\]:disabled \{ opacity: \.45;/);
	assert.match(css, /input\[type=checkbox\]:focus-visible \{ outline: 2px solid var\(--focus\)/, "a keyboard focus ring");
	assert.match(css, /\.tool-body \.confirm \{[^}]*border-bottom: 0/);
	assert.match(uiCss(), /\.set-row \.acts a\.link[^{]*\{ color: var\(--fg\); \}/, "the Ask Admin link is in the main colour like the other row links");
});

test("the token has one setter: nothing else in the page assigns it", async () => {
	const { webSources } = await import("./ui-source.ts");
	const net = "export function setToken(v: string) { token = v; }";
	const script = webSources().map((w) => w.text).join("\n").replace(net, "").replace('export let token = "";', "");
	assert.deepEqual(script.match(/(?<![\w.$])token\s*=(?!=)/g) ?? [], []);
	assert.ok(webSources().some((w) => w.file === "web/lib/net.ts" && w.text.includes(net)));
});

// What Activity and a Setup page read again on events: web/app/controller.test.tsx (refreshes).

test("Details is gone: no Details panel is left, and the chat page does not load the skills (the bar's Setup link: web/chat/Chat.test.tsx)", async () => {
	const { uiSource, webSources } = await import("./ui-source.ts");
	assert.doesNotMatch(uiSource(), /barOpen|bar-panel|"Details"/, "no Details panel left");
	// The chat page does not load the skills: only the Setup page does.
	for (const w of webSources().filter((x) => x.file.startsWith("web/chat/"))) assert.doesNotMatch(w.text, /loadSkills/, w.file);
});
