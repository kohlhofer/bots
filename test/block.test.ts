// Display blocks (src/block.ts): what bots_show reads, refuses and writes, and what a message's `block` header is read back as.
import assert from "node:assert/strict";
import { test } from "node:test";
import { blockText, checkActionArgs, checkBlock, checkPluginView, countItems, EXAMPLE, isBad, parseBlock, readBlock, signatures, type Block } from "../src/block.ts";
import { chatView, homeView, type Task } from "../plugins/tasks/views.ts";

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

// ---- a plugin's view (docs/plugins.md, Declarative pages): the same parts, plus links into the page and buttons ----

test("a persona's block still links nowhere and presses nothing: Link, Button, an Item's href and a web address are refused there", () => {
	const card = (child: unknown) => ({ v: 1, root: { c: "Card", title: "T", children: [child, { c: "Stat", label: "a", value: "1" }] } });
	assert.ok(isBad(checkBlock(card({ c: "Link", label: "x", href: "#/board" }))));
	assert.ok(isBad(checkBlock(card({ c: "Button", label: "x", action: "go" }))));
	assert.ok(isBad(checkBlock(card({ c: "EntityList", items: [{ c: "Item", title: "x", href: "#/board" }] }))));
	assert.ok(isBad(checkBlock({ v: 1, root: { c: "Card", children: [{ c: "Stat", label: "a", value: "1" }] } })), "a persona's Card has a title");
	assert.match((readBlock('root = Card("T", [Stat("a", "1"), Stat("b", "see https://x.com/a")])', "") as { message: string }).message, /web address/);
});

test("a plugin's view: links only into the page, buttons name an action with plain arguments, text is cleaned, and null is nothing", () => {
	assert.equal(checkPluginView(null), null);
	const ok = checkPluginView({ c: "Card", children: [{ c: "Link", label: "All", href: "#/board" }, { c: "Button", label: "Go", action: "go-now", args: { id: "t1", n: 2, yes: true }, tone: "good" }] });
	assert.ok(!isBad(ok));
	for (const bad of [
		{ c: "Card", children: [{ c: "Link", label: "x", href: "https://evil.example/" }] },
		{ c: "Card", children: [{ c: "Link", label: "x", href: "javascript:alert(1)" }] },
		{ c: "Card", children: [{ c: "Button", label: "x", action: "Go Now" }] },
		{ c: "Card", children: [{ c: "Button", label: "x", action: "go", args: { a: { b: 1 } } }] },
		{ c: "Card", children: [{ c: "EntityList", items: [{ c: "Item", title: "x", persona: "../etc" }] }] },
		{ c: "Stat", label: "a", value: "1" },
	]) assert.ok(isBad(checkPluginView(bad)), JSON.stringify(bad));
	const cleaned = checkPluginView({ c: "Card", title: "a‮b\n\nc", children: [{ c: "Stat", label: "l", value: "x".repeat(60) }] }) as { title: string; children: { value: string }[] };
	assert.equal(cleaned.title, "ab c");
	assert.equal([...cleaned.children[0].value].length, 40);
	assert.deepEqual(checkActionArgs(undefined), {});
	assert.ok(isBad(checkActionArgs({ "bad key": 1 })));
	assert.ok(isBad(checkActionArgs(Object.fromEntries(Array.from({ length: 9 }, (_, i) => ["k" + i, i])))), "at most 8");
});

test("the tasks plugin's views: Home lists what waits on the owner with who has it, a chat that persona's open tasks; nothing to show is null", () => {
	const t = (id: string, state: string, over: Partial<Task> = {}): Task => ({ id, title: "Task " + id, state, assignee: "ops", reviewer: null, message: null, question: null, ...over });
	const host = (tasks: Task[]) => ({ tasks: () => tasks, owner: "alex", name: (id: string) => (id === "ops" ? "Ops" : id) });
	const where = (persona: string | null) => ({ persona, path: [], local: true, host: "" });
	const many = [t("a", "blocked", { question: "which repo?" }), t("b", "review", { reviewer: "alex", message: "m" }), t("c", "running"), t("d", "review", { reviewer: "news", message: "m2" })];
	const home = checkPluginView(homeView(host(many))) as { children: { items: { title: string; meta: string; href: string; persona: string }[] }[] };
	assert.deepEqual(home.children.flatMap((c) => c.items ?? []).map((i) => i.href), ["#/board/a", "#/board/b"]);
	assert.equal(home.children[0].items[0].meta, "Ops · Blocked: which repo?");
	assert.equal(home.children[0].items[0].persona, "ops");
	assert.equal(homeView(host([t("a", "ready")])), null);
	// What one line settles is settled there: a question takes an answer, a task that gave up goes again; the rest is the Board's.
	const acts = (over: Partial<Task>) => (checkPluginView(homeView(host([t("a", "blocked", over)]))) as { children: { c: string; label?: string; action?: string; args?: unknown }[] }).children.slice(1).map((c) => [c.c, c.label, c.action, c.args]);
	assert.deepEqual(acts({ block: "question", question: "which repo?" }), [["Reply", "Answer", "answer", { id: "a" }]]);
	assert.deepEqual(acts({ block: "attempts" }), [["Button", "Try again", "answer", { id: "a" }]]);
	assert.deepEqual(acts({ block: "reviews" }), []);
	const lots = Array.from({ length: 7 }, (_, i) => t("x" + i, "blocked"));
	assert.deepEqual((checkPluginView(homeView(host(lots))) as { children: { c: string; label?: string }[] }).children.at(-1), { c: "Link", label: "and 2 more on the Board", href: "#/board" });
	const chat = checkPluginView(chatView(host([t("a", "ready"), t("b", "done"), t("c", "review", { assignee: "news", reviewer: "ops" })]), where("ops"))) as { children: { items: { meta: string }[] }[] };
	assert.deepEqual(chat.children[0].items.map((i) => i.meta), ["ready", "to review, in review"]);
	assert.equal(chatView(host(many), where("idle")), null);
	assert.equal(chatView(host(many), where(null)), null);
});
