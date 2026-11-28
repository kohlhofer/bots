// Chat message bodies go through the page's little markdown renderer, built from text nodes so that
// whatever HTML a message carries can never become a live element. The renderer also understands the
// GFM tables the metrics digests ship. The real md() runs over a fake document.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uiSource, uiCss } from "./ui-source.ts";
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
test("the home page's send path includes its attachments, like the chat's", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const { homeView } = await mod("home");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	const uploaded = ["work/a b.png", "work/notes.md"];
	let up = 0;
	page.on("POST", "/api/files", () => ({ path: uploaded[up++ % 2] }));
	page.on("POST", "/api/messages", () => ({ id: "m1" }));
	const send = async (text: string, files: File[]) => {
		const view = homeView();
		const ta = tags(view, "textarea")[0];
		const input = tags(view, "input").find((i) => i.attrs.type === "file")!;
		if (files.length) { input.files = files; fire(input, "change"); }
		ta.value = text;
		fire(ta, "input");
		await fire(findAll(view, (n) => n.attrs.class === "send")[0], "click");
	};
	await send("look", [new File(["x"], "a b.png", { type: "image/png" }), new File(["y"], "notes.md", { type: "text/markdown" })]);
	const sent = () => page.calls.filter((c) => c.path === "/api/messages").map((c) => c.body);
	assert.equal(sent()[0].thread, undefined, "home sends no thread");
	assert.deepEqual(sent()[0], { to: "ops", text: "look", attachments: ["work/a b.png", "work/notes.md"] }, "the uploaded paths go to the message, in the order they were attached");
	assert.equal(page.location.hash, "#/p/ops", "and the page goes to the conversation");
	await send("plain", []);
	assert.equal(sent()[1].attachments, undefined, "a message without files carries no attachments field");
});

test("both chat directions render their bodies through md", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { personaView } = await mod("chat");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	S.feedback.ops = [];
	S.messages = [
		{ id: "a", from: "alex", to: "ops", body: "**mine**", kind: "message", created: "2026-11-13T10:00:00" },
		{ id: "b", from: "ops", to: "alex", body: "**theirs**", kind: "message", created: "2026-11-13T10:01:00" },
		{ id: "c", from: "alex", to: "ops", body: "> what it said\n\nnote **x**", kind: "feedback", created: "2026-11-13T10:02:00" },
	];
	const view = personaView("ops");
	assert.deepEqual(findAll(view, (n) => n.attrs.class === "bubble").flatMap((b) => tags(b, "strong")).map((s) => s.textContent), ["mine", "x"], "Alex's messages render their body as markdown, a feedback note too");
	assert.equal(findAll(view, (n) => n.attrs.class === "fbquote").length, 1, "and the reply a feedback message quotes is set off by a rule");
	assert.deepEqual(findAll(view, (n) => n.attrs.class === "msg them").flatMap((b) => tags(b, "strong")).map((s) => s.textContent), ["theirs"], "the persona's messages use the same rendering");
	assert.equal((uiSource().match(/md\(m\.body\)/g) ?? []).length, 2, "nothing else renders a message body");
});
