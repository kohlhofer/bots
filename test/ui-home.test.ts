// The legacy pages Home's tests used to sit beside, run in node over the fake document: Activity's kinds and Undo, and the search page.
// Home itself is React; its tests are web/home/Home.test.tsx.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { fire, findAll, mod, pageText, persona, settle, startPage } from "./ui-dom.ts";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any


const msg = (id: string, over: Record<string, Any> = {}) => ({ id, from: "ops", to: "alex", done: false, kind: "message", body: "Hello " + id, created: "2026-11-21T10:00:00", ...over });

// Home's Needs you, its Dismiss and the focus that follows it, the first-run line, the Bots place and the composer moved with the page to
// web/home/Home.test.tsx; the rail's Home count, a thing shown once and a removed persona's message are in web/shell/Places.test.tsx.

test("the page's file draws no inline style on home, and the Dismiss button never uses the disabled attribute", () => {
	const src = fs.readFileSync(new URL("../web/home/Home.tsx", import.meta.url), "utf8");
	assert.doesNotMatch(src, /\bstyle=/);
	assert.doesNotMatch(src, /[^-]disabled=/, "aria-disabled keeps the focus; disabled loses it");
});

