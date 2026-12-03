import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { between, uiFile, uiParts, uiSource } from "./ui-source.ts";

test("the page source holds the redraw function, the styles and the root element, wherever they live", () => {
	const src = uiSource();
	assert.ok(src.includes("export function redraw(stick?: unknown, msg?: string | null)"));
	assert.ok(src.includes(":root {"));
	assert.ok(src.includes('<div id="root"></div>'));
});

test("every file the shell names exists", () => {
	const { css, js } = uiParts();
	for (const f of [...css, ...js]) assert.ok(fs.existsSync(new URL(`../ui/${f}`, import.meta.url)), f);
	assert.ok(uiFile("index.html").length > 0);
});

test("between returns the text between two markers and throws when one is missing or they are out of order", () => {
	assert.equal(between("a [one] b [two] c", "[one]", "[two]"), "[one] b ");
	assert.throws(() => between("a b", "[one]", "b"), /no longer has the marker/);
	assert.throws(() => between("[two] a [one]", "[one]", "[two]"), /no marker/);
});

test("the stylesheets are linked in cascade order: the tokens first, the phone rules last", () => {
	assert.deepEqual(uiParts().css, ["css/base.css", "css/pages.css", "css/mobile.css"]);
	assert.ok(uiFile("css/base.css").startsWith(":root {"));
	assert.ok(uiFile("css/mobile.css").startsWith("@media (max-width: 760px) {"));
});
