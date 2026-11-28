// Composio's section of Apps (plugins/composio/ui/composio.js): a second account of an app already added takes a short name, and its Connect
// follows the field as it is typed (the field is not redrawn), so the button is not stuck greyed out.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fire, findAll, mod, pageText, pluginMod, startPage } from "./ui-dom.ts";

test("Add account: the name field turns Connect on as it is typed, says what the name is for, and Connect sends it as the label", async (t) => {
	await startPage(t);
	const cx = await pluginMod("composio", "composio.js");
	const dom = await mod("dom");
	cx.resetForTest();
	t.after(() => cx.resetForTest());
	const sent: unknown[] = [];
	cx.useContext({ h: dom.h, rerender: () => {}, api: async (path: string, opts: { body: string }) => (sent.push([path, JSON.parse(opts.body)]), { link: "https://accounts.example/x", account: "ca_1" }) });
	cx.S.status = { key: true, local: true, apps: [{ slug: "gmail", name: "Gmail", app: "composio-gmail", here: true }], pending: [] };
	cx.S.kits = [{ slug: "gmail", name: "Gmail", logo: "", description: "", categories: [], managed: true, noAuth: false, tools: 3, app: "composio-gmail" }];
	cx.S.another.gmail = { label: "" };
	const v = cx.sectionView();
	const connect = findAll(v, (n) => n.tag === "button" && pageText(n).trim() === "Connect")[0];
	const input = findAll(v, (n) => n.tag === "input" && n.attrs["data-key"] === "composio:label:gmail")[0];
	assert.equal(connect.disabled, true, "nothing typed yet");
	assert.match(pageText(v), /A name for this account, such as work, or its email/);
	assert.match(pageText(v), /composio-gmail- and the letters and digits before any @\. You pick which Gmail account at its sign-in/);
	assert.equal(String(input.attrs.maxlength), "100", "long enough for an email");
	input.value = "work";
	fire(input, "input");
	assert.equal(connect.disabled, false, "typing turns Connect on without a redraw");
	input.value = "  ";
	fire(input, "input");
	assert.equal(connect.disabled, true);
	input.value = "work";
	fire(input, "input");
	fire(connect, "click");
	await new Promise((r) => setImmediate(r));
	assert.deepEqual((sent[0] as [string, { toolkit: string; label: string }])[1].label, "work");
});
