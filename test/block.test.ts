// Display blocks (src/block.ts): what bots_show reads, refuses and writes, and what a message's `block` header is read back as.
import assert from "node:assert/strict";
import { test } from "node:test";
import { blockText, checkBlock, countItems, EXAMPLE, parseBlock, readBlock, signatures, type Block } from "../src/block.ts";

const ok = (src: string, words?: string): Block => {
	const b = readBlock(src, words);
	assert.ok(!("path" in b), JSON.stringify(b));
	return b as Block;
};
const refused = (src: string, words?: string) => {
	const b = readBlock(src, words) as { path: string; message: string };
	assert.ok("path" in b, `refused: ${src}`);
	return b;
};

test("the example reads to a tree of the catalog's components, its names put in", () => {
	const b = ok(EXAMPLE, "Here is the week.");
	assert.deepEqual(b, {
		v: 1,
		words: "Here is the week.",
		root: { c: "Card", title: "Backups this week", children: [
			{ c: "Row", children: [{ c: "Stat", label: "Succeeded", value: "19" }, { c: "Stat", label: "Failed", value: "2", change: "+2", tone: "bad" }] },
			{ c: "Callout", tone: "warn", title: "The laptop missed Tuesday", text: "Its disk was full; it ran again on Wednesday." },
		] },
	});
	assert.equal(countItems(b.root), 3);
});

test("every component reads, inline or by name, with optional arguments left out from the end, a fence and comments ignored", () => {
	const b = ok(`\`\`\`openui-lang
root = Card("Move", [plan, files, t, chart, Tag("draft"), Row([Stat("Size", 12), Tag("ok", "good")])])
// the plan
plan = Steps([Step("Export", "from WordPress", "done"), Step("Build"), Step("Publish", null, "todo")])
files = EntityList([Item("index.md", "4 KB"), Item("about.md")])
t = Table(["Page", "Words"], [["Home", "300"], ["About"]])
chart = BarChart("Visits", [Bar("Mon", 3), Bar("Tue", 4.5)], "k")
\`\`\``);
	const [plan, files, table, chart, tag, row] = b.root.children as never[];
	assert.deepEqual(plan, { c: "Steps", items: [{ c: "Step", title: "Export", detail: "from WordPress", state: "done" }, { c: "Step", title: "Build" }, { c: "Step", title: "Publish", state: "todo" }] });
	assert.deepEqual(files, { c: "EntityList", items: [{ c: "Item", title: "index.md", meta: "4 KB" }, { c: "Item", title: "about.md" }] });
	assert.deepEqual(table, { c: "Table", columns: ["Page", "Words"], rows: [["Home", "300"], ["About", ""]] }, "a short row is padded");
	assert.deepEqual(chart, { c: "BarChart", title: "Visits", bars: [{ c: "Bar", label: "Mon", value: 3 }, { c: "Bar", label: "Tue", value: 4.5 }], unit: "k" });
	assert.deepEqual(tag, { c: "Tag", text: "draft" });
	assert.deepEqual(row, { c: "Row", children: [{ c: "Stat", label: "Size", value: "12" }, { c: "Tag", text: "ok", tone: "good" }] }, "a number for a Stat's value is its text");
});

test("a refusal says where and what to fix, so the model can repair it", () => {
	assert.match(refused(`root = Card("x", [Link("a")])`).message, /Link is not a component here; use one of Card, Row, Stat/);
	assert.match(refused(`root = Card("x", [Stat("a", "1"), Stat("b", "2", "+1", "bad", "extra")])`).message, /Stat takes at most 4 arguments/);
	assert.match(refused(`root = Card("x", [a, b])`).message, /a is used but never defined/);
	assert.match(refused(`card = Card("x", [])`).message, /no root/);
	assert.match(refused(`root = Card("x", [Step("a"), Step("b")])`).message, /Step cannot go here/);
	assert.match(refused(`root = Card("x", [Callout("loud", "a"), Stat("b", "1")])`).message, /must be one of "neutral", "good", "warn", "bad"/);
	assert.match(refused(`root = Card("Sites", [EntityList([Item("Docs", "see https://example.com"), Item("b")])])`).message, /web address/);
	assert.match(refused(`root = Card("x", [Stat("a", "1"), Stat("b, "2")])`).message, /never closed|past the end of its line|expected/);
	assert.match(refused(`root = Card("x", [Table(["A"], [["1", "2"]])])`).message, /has 2 cells for 1 columns/);
	assert.match(refused(`root = Card("x", [Bar("a", 1)])`).message, /Bar cannot go here/);
	assert.match(refused(`root = Card("x", [BarChart("v", [Bar("a", "lots"), Bar("b", 2)])])`).message, /must be a number/);
	assert.match(refused(`root = Card("x", [r])\nr = Row([r])`).message, /refers to itself/);
	assert.match(refused("").message, /is empty/);
	assert.match(refused(`root = Card("x", [Stat("a", "1"), Stat("b", "2")])`, "a‮b").message, /invisible/);
});

test("a block needs two items at least: one number is a sentence", () => {
	assert.match(refused(`root = Card("Disk", [Stat("Free", "85%")])`).message, /at least two items/);
	ok(`root = Card("Disk", [Stat("Free", "85%"), Stat("Used", "15%")])`);
	ok(`root = Card("Pages", [Table(["Page"], [["Home"], ["About"]])])`, "two table rows are two items");
});

test("the plain text a block's message carries reads on its own: the words, then the block in Markdown", () => {
	const b = ok(`root = Card("Week", [Row([Stat("Runs", "19"), Stat("Failed", "2", "+2", "bad")]), Callout("warn", "Tuesday missed", "disk full"), Steps([Step("Clean", null, "done"), Step("Rerun")]), Table(["A", "B"], [["1", "x|y"]]), BarChart("Visits", [Bar("Mon", 3), Bar("Tue", 4)], "k")])`, "Here it is.");
	assert.equal(blockText(b), [
		"Here it is.",
		"",
		"**Week**",
		"",
		"- Runs: 19",
		"- Failed: 2 (+2) (!)",
		"",
		"> **Tuesday missed** disk full",
		"",
		"1. Clean (done)",
		"2. Rerun",
		"",
		"| A | B |",
		"|---|---|",
		"| 1 | x/y |",
		"",
		"Visits:",
		"- Mon: 3 k",
		"- Tue: 4 k",
	].join("\n"));
});

test("a header read back is checked again: a tree that would not have been written is dropped", () => {
	const b = ok(EXAMPLE);
	assert.deepEqual(parseBlock(JSON.parse(JSON.stringify(b))), b);
	assert.equal(parseBlock({ ...b, v: 2 }), undefined);
	assert.equal(parseBlock({ v: 1, root: { c: "Card", title: "x", children: [{ c: "Image", src: "x.png" }] } }), undefined);
	assert.equal(parseBlock({ v: 1, root: { c: "Card", title: "x", children: [{ c: "Stat", label: "a", value: "1", onclick: "x" }] } }), undefined, "no key the catalog lacks");
	assert.equal(parseBlock({ v: 1, root: { c: "Card", title: "see www.evil.test", children: [{ c: "Tag", text: "a" }] } }), undefined);
	assert.ok(!("path" in checkBlock(b)));
});

test("the signatures the tool lists name every component, optional arguments marked", () => {
	const s = signatures();
	assert.match(s, /^Card\(title, children\)$/m);
	assert.match(s, /^Stat\(label, value, change\?, tone\?\)$/m);
	assert.match(s, /^Item\(title, meta\?\)$/m);
	assert.equal(s.split("\n").length, 12);
});

test("an argument given by name goes in its place, as a model often writes one; a wrong name or one given twice is refused", () => {
	const b = ok(`root = Card("Plan", [Steps([Step("Tests", state="done"), Step(title="Ship", detail="Friday")])])`);
	assert.deepEqual((b.root.children[0] as { items: unknown[] }).items, [{ c: "Step", title: "Tests", state: "done" }, { c: "Step", title: "Ship", detail: "Friday" }]);
	assert.match(refused(`root = Card("x", [Stat("a", "1", colour="red"), Stat("b", "2")])`).message, /Stat has no argument called colour; its arguments are label, value, change, tone/);
	assert.match(refused(`root = Card("x", [Stat("a", "1", label="b"), Stat("b", "2")])`).message, /Stat's label is given twice/);
});

test("a Callout's text may run to 300 characters, a label to 200", () => {
	ok(`root = Card("x", [Callout("warn", "Disk", "${"w".repeat(300)}"), Stat("a", "1")])`);
	assert.match(refused(`root = Card("x", [Callout("warn", "Disk", "${"w".repeat(301)}"), Stat("a", "1")])`).message, /over 300 characters/);
	assert.match(refused(`root = Card("x", [Callout("warn", "${"w".repeat(201)}"), Stat("a", "1")])`).message, /over 200 characters/);
});
