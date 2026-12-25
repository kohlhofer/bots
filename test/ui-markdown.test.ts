// Chat message bodies go through the page's little markdown renderer, built from text nodes so that
// whatever HTML a message carries can never become a live element. The renderer also understands the
// GFM tables the metrics digests ship. The real md() runs over a fake document.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uiSource, uiCss, webSources } from "./ui-source.ts";
import { findAll, fire, mod, persona, startPage } from "./ui-dom.ts";

const tags = (n: unknown, tag: string) => findAll(n, (x) => x.tag === tag);
/** The text under nodes with nothing between it. */
const textOf = (ns: { textContent: string }[]): string => ns.map((n) => n.textContent).join("");

async function makeMd(t: Parameters<typeof startPage>[0]): Promise<(text: string, cls?: string) => ReturnType<typeof findAll>[number]> {
	await startPage(t);
	return (await mod("markdown")).md;
}

test("a GFM table in a chat message renders as a table, not pipes", async (t) => {
	const md = await makeMd(t);
	const root = md("| metric | value |\n| --- | --- |\n| runs | 42 |\n| bad | 1 |");
	const tables = tags(root, "table");
	assert.equal(tables.length, 1, "the table is one element");
	assert.deepEqual(textOf(tables.flatMap((x) => tags(x, "th"))), "metricvalue", "the header row");
	const rows = tables.flatMap((x) => tags(x, "tr")).filter((r) => r.kids.length);
	const bodyRows = rows.slice(1);
	assert.deepEqual(bodyRows.map((r) => textOf(tags(r, "td"))), ["runs42", "bad1"], "each body row keeps its cells");
	assert.ok(!root.textContent.includes("|"), "no pipes left in the rendered text");
});

test("a pipe that is not a table stays plain text", async (t) => {
	const md = await makeMd(t);
	const root = md("either | neither");
	assert.equal(tags(root, "table").length, 0, "no table");
	assert.ok(root.textContent.includes("either | neither"), "the line is kept");
});

test("a message with HTML in it renders inert: no script element, the tags are text", async (t) => {
	const md = await makeMd(t);
	const root = md("<script>alert(1)</script>\n**ok**");
	assert.equal(tags(root, "script").length, 0, "the script tag is not a live element");
	assert.ok(root.textContent.includes("<script>alert(1)</script>"), "it shows as text");
	assert.equal(textOf(tags(root, "strong")).length > 0, true, "markdown still works next to it");
});

test("bold, italic, headings, lists, inline code and fenced code render in a chat message", async (t) => {
	const md = await makeMd(t);
	const root = md("# Heading\n\n**bold** and *italic* and `tick`\n\n- one\n- two\n\n```\nlet x = 1;\n```");
	const hd = tags(root, "p").find((p) => p.attrs.class === "hd");
	assert.ok(hd && hd.textContent === "Heading", "the heading");
	assert.ok(textOf(tags(root, "strong")).includes("bold"), "bold");
	assert.ok(textOf(tags(root, "em")).includes("italic"), "italic");
	const lis = tags(root, "li");
	assert.deepEqual(lis.map((l) => l.textContent), ["one", "two"], "the list");
	const pres = tags(root, "pre");
	assert.equal(pres.length, 1, "one code block");
	assert.ok(textOf(pres).includes("let x = 1;"), "the fenced code");
	const inlineCode = tags(root, "code").filter((c) => !c.textContent.includes("\n"));
	assert.ok(inlineCode.some((c) => c.textContent === "tick"), "the inline code");
});

test("the markdown tables are styled with borders, like the chat", () => {
	const css = uiCss();
	assert.match(css, /\.md table \{[^}]*border-collapse[^}]*\}/u, "the table keeps its edges");
	assert.match(css, /\.md th, \.md td \{[^}]*border: 1px solid var\(--rule\)[^}]*padding[^}]*\}/u, "the cells are bordered and padded");
});

// The home page composer sends its attachments the chat's way: the one composer uploads its files and hands the
// work/ paths to its onSend, the home's of which gives them to sendTo, whose POST carries them as the message's
// attachments (files arrive in work/ with the message, images on the run's prompt) — the same call as the chat's.
// The home page's send path with its attachments: web/home/Home.test.tsx.

test("a message body is drawn by markdown in two places only, the chat's two directions (their rendering: web/chat/Chat.test.tsx)", () => {
	const legacy = (uiSource().match(/md\(m\.body\)/g) ?? []).length;
	const react = webSources().reduce((n, w) => n + (w.text.match(/<Markdown text=\{m\.body\} \/>/g) ?? []).length, 0);
	assert.equal(legacy, 0, "no legacy page draws a message body with md() any more");
	assert.equal(react, 2, "nothing else renders a message body");
});

test("a quote and a callout render as a quote block, without their marks", async (t) => {
	const md = await makeMd(t);
	const root = md("> [!tip] The figs are ripe\n> - pick them\n\nafter");
	assert.equal(tags(root, "blockquote").length, 1);
	assert.equal(tags(tags(root, "blockquote")[0], "li").length, 1, "what it quotes is Markdown too");
	assert.doesNotMatch(root.textContent, />|\[!/);
});
