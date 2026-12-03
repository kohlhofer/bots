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

test("Connect opens the sign-in in the page's dialog, which waits once the link is pressed and turns into what polling found", async (t) => {
	await startPage(t);
	const cx = await pluginMod("composio", "composio.js");
	const dom = await mod("dom");
	const dialog = await mod("dialog");
	cx.resetForTest();
	t.after(() => cx.resetForTest());
	const sent: string[] = [];
	let polled = { state: "waiting" } as Record<string, unknown>;
	const api = async (path: string) => {
		sent.push(path);
		if (path === "connect") return { url: "https://connect.composio.dev/link/abc", account: "ca_9" };
		if (path === "status") return { key: true, local: true, apps: [], pending: polled.state === "waiting" ? [{ account: "ca_9", slug: "googlesheets", name: "Google Sheets", app: "composio-googlesheets" }] : [] };
		if (path.startsWith("poll")) return polled;
		if (path === "forget") return { ok: true };
		if (path.startsWith("toolkits")) return { items: [] };
		throw new Error("unrouted " + path);
	};
	cx.useContext({ h: dom.h, rerender: () => {}, api, confirm: dialog.ask, closeConfirm: dialog.dismissDialog });
	const kit = { slug: "googlesheets", name: "Google Sheets", logo: "", description: "", categories: [], managed: true, noAuth: false, tools: 3, app: "composio-googlesheets" };
	// The dialog as the page draws it (web/ui/Dialog.tsx), read from its state: its words, its main action and what happens next.
	const shown = () => {
		const d = dialog.currentDialog();
		return d && { text: [d.title, ...d.body, d.opened && d.after ? d.after : "", d.link ? (d.opened ? "Open it again" : d.link.label) : d.confirm].join(" "), link: d.link, cancel: d.cancel };
	};
	await cx.connect(kit);
	let v = shown()!;
	assert.match(v.text, /Sign in to Google Sheets/);
	assert.equal(v.link.href, "https://connect.composio.dev/link/abc", "the main action is a link (a new tab: web/ui/Dialog.tsx)");
	assert.doesNotMatch(v.text, /Waiting for you/, "nothing waits until the link is pressed");
	dialog.linkOpened();
	v = shown()!;
	assert.match(v.text, /Waiting for you to finish in the other tab/);
	assert.match(v.text, /Open it again/);

	// The section's row opens it again, and polling that finds the account connected turns it into the result.
	const row = findAll(cx.sectionView(), (n) => n.tag === "button" && /Continue signing in to Google Sheets/.test(pageText(n)))[0];
	assert.ok(row, "the pending row is a button back to the dialog");
	polled = { state: "ready", app: "composio-googlesheets", tools: 40, reads: 12 };
	await cx.pollOnce();
	v = shown()!;
	assert.match(v.text, /Google Sheets is connected/);
	assert.match(v.text, /composio-googlesheets is added with 40 tools, 12 of them read-only/);
	assert.equal(v.cancel, null, "the result has only Done");

	// Cancel sign-in ends it at the server; Escape only hides it.
	polled = { state: "waiting" };
	await cx.connect(kit);
	assert.equal(dialog.closeDialog(), true);
	assert.ok(!sent.includes("forget"), "Escape cancels nothing");
	cx.signIn({ account: "ca_9", name: "Google Sheets" });
	dialog.cancelDialog();
	await new Promise((r) => setImmediate(r));
	assert.ok(sent.includes("forget"));
	assert.equal(shown(), null);
});
