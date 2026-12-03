// The Review tab's styles (the tab itself: web/settings/Review.test.ts; what it reads again on events: web/app/controller.test.tsx).
import assert from "node:assert/strict";
import { test } from "node:test";
import { uiCss } from "./ui-source.ts";

test("the Review tab's styles: the Ask Admin button sits in the table's own rules, and a repeat's quoted signature is isolated (the tab itself: web/settings/Review.test.ts)", () => {
	assert.match(uiCss(), /\.cast td \.ask \{/, "styled with the table's own rules, no cards");
	assert.match(uiCss(), /\.rev-note code \{[^}]*unicode-bidi: isolate/);
});

// What the Review page and the apps read again on events: web/app/controller.test.tsx (refreshes), where the pages are mounted.
