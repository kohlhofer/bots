// The stylesheet a question or form a persona made is drawn with (ui/css/pages.css and mobile.css). What it draws and what pressing does are
// web/surface/Surface.test.tsx, over the real chat.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { uiCss } from "./ui-source.ts";

const JS = path.join(import.meta.dirname, "..", "ui", "js");

test("the surface styles use no position, so nothing overlays the page or a card, and the submit has its own look", () => {
	const css = uiCss();
	const pages = fs.readFileSync(path.join(JS, "..", "css", "pages.css"), "utf8");
	const block = pages.slice(pages.indexOf("/* ---- surfaces:"));
	assert.ok(block.length > 500);
	const mobile = fs.readFileSync(path.join(JS, "..", "css", "mobile.css"), "utf8");
	assert.doesNotMatch(mobile.split("\n").filter((l) => /\.sf/.test(l)).join("\n"), /\bposition\s*:/);
	assert.doesNotMatch(block, /\bposition\s*:/);
	assert.doesNotMatch(block, /\bz-index\b/);
	assert.match(block, /\.sf-go \{[^}]*box-shadow: inset 0 0 0 2px var\(--sf-ink\)/);
	assert.match(block, /\.sf \.btn \{[^}]*white-space: normal; text-align: start/);
	// The line is the persona's hue at 30% saturation, at 42% lightness on the light page and 58% on the dark: at least 3.5:1 against the page and 3.5:1 against the panel's tint, for every one of the 13 hues.
	assert.ok(css.includes("--sf-line-l: 42%") && css.includes("--sf-line-l: 58%"), "both themes set the line's lightness");
	// The submit's edge is the persona's hue at 36% lightness on the light page and 64% on the dark: at least 3.6:1 against the page for every one of the 13 hues the page can pick.
	assert.ok(css.includes("--sf-ink-l: 36%") && css.includes("--sf-ink-l: 64%"));
});

test("the radio rows are at least 44px tall on a phone, like the buttons", () => {
	const mobile = fs.readFileSync(path.join(JS, "..", "css", "mobile.css"), "utf8");
	const rule = mobile.split("\n").find((l) => /\.sf \.btn/.test(l)) ?? "";
	assert.match(rule, /\.sf-opt/);
	assert.match(rule, /min-height: 44px/);
});

test("an expired or closed surface looks inert: no tint, the pills dimmed; an answered one keeps its picked answer loud", () => {
	const pages = fs.readFileSync(path.join(JS, "..", "css", "pages.css"), "utf8");
	assert.match(pages, /\.sf\.done:not\(:has\(\.sf-picked\)\) \{[^}]*background: transparent/);
	assert.match(pages, /\.sf\.done:not\(:has\(\.sf-picked\)\) \.sf-btn, \.sf\.done:not\(:has\(\.sf-picked\)\) \.sf-opt \{[^}]*opacity: \.55/);
});

test("the controls are warm: lines and focus take the persona's hue, a picked answer is a soft tint with a hue edge, a choice field is one list with dividers, and a phone stacks the buttons", () => {
	const base = fs.readFileSync(path.join(JS, "..", "css", "base.css"), "utf8");
	const pages = fs.readFileSync(path.join(JS, "..", "css", "pages.css"), "utf8");
	const mobile = fs.readFileSync(path.join(JS, "..", "css", "mobile.css"), "utf8");
	assert.doesNotMatch(base, /--sf-line: #/, "the line is no longer a flat grey");
	assert.match(pages, /\.sf-wrap \{[^}]*--sf-line: hsl\(var\(--h\)/);
	assert.match(pages, /\.sf :focus-visible \{ outline: 2px solid var\(--sf-ink\)/);
	assert.match(pages, /\.sf \.btn\.sf-picked \{[^}]*background: hsl\(var\(--h\)[^}]*box-shadow: inset 0 0 0 2px var\(--sf-ink\)/);
	assert.doesNotMatch(pages, /\.sf-picked \{[^}]*background: var\(--fg\)/, "not solid black or white");
	assert.match(pages, /\.sf-opts \{[^}]*gap: 0[^}]*border: 1px solid var\(--sf-line\)[^}]*overflow: hidden/);
	assert.match(pages, /\.sf-opt \+ \.sf-opt \{[^}]*border-top: 1px solid var\(--sf-line\)/);
	assert.match(pages, /\.sf-opt:has\(input:checked\) \{[^}]*background: hsl\(var\(--h\)/);
	assert.match(pages, /accent-color: var\(--sf-ink\)/);
	assert.match(mobile, /\.sf-row:has\(\.sf-btn\) \{[^}]*flex-direction: column[^}]*align-items: stretch/);
	assert.match(mobile, /\.sf-row:has\(\.sf-btn\) > \.sf-btn \{[^}]*justify-content: flex-start/, "more specific than the rule that centres a row's buttons, or a short one is centred while a long one starts at the left");
});
