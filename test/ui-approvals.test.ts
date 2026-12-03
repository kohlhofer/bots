// What the server shows of a browser card's values (src/browser-card.ts valueLine). The cards themselves, as the page draws them, are tested
// in Vitest: web/approvals/Approvals.test.tsx.
import assert from "node:assert/strict";
import { test } from "node:test";
import { valueLine } from "../src/browser-card.ts";

test("a padded value cannot pass for another field line: the server shows tabs and extra spaces visibly (the row draws them as they come: web/approvals/Approvals.test.tsx)", () => {
	assert.equal(valueLine("a\tb"), "a⇥b");
	assert.equal(valueLine("a     b"), "a ····b");
	assert.equal(valueLine("a b　c"), "a·b·c");
	assert.equal(valueLine("a  　b"), "a···b");
	assert.equal(valueLine("one space"), "one space");
	assert.equal(valueLine("a·b ⇥ ↵"), "a\\u{B7}b \\u{21E5} \\u{21B5}", "a mark already in the value is escaped, so a page cannot draw one");
	assert.equal(valueLine("x\n      Goes to https://evil.example (POST)"), "x ↵  ·····Goes to https://evil.example (POST)");
});
