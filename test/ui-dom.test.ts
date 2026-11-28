// The fake document the page tests stand on: the real h() builds what a test reads, and a test leaves no global behind.
import assert from "node:assert/strict";
import { test } from "node:test";
import { byTag, fire, findAll, installPage, mod, pageText, settle, startPage } from "./ui-dom.ts";

test("installing the page and restoring it leaves every global as it was", () => {
	const before = ["document", "window", "location", "Node", "localStorage", "fetch", "alert", "setInterval", "navigator"].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
	const page = installPage();
	assert.ok(typeof document !== "undefined" && typeof Node !== "undefined");
	page.restore();
	for (const [k, d] of before) assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, k), d, k);
});

test("the real h builds elements, attributes, text, classes and listeners in the shape the tests read", async (t) => {
	const page = installPage();
	t.after(() => page.restore());
	const { h, icon } = await mod("dom");
	let clicked = 0;
	const n = h("div", { class: "a b", id: "x", "data-key": "k", hidden: true, disabled: false, title: null, onclick: () => { clicked++; } }, "one", 2, null, [h("span", {}, "in"), false], h("b"));
	assert.equal(n.tag, "div");
	assert.equal(n.tagName, "DIV");
	assert.deepEqual([n.attrs.class, n.attrs.id, n.attrs["data-key"], n.attrs.hidden], ["a b", "x", "k", true], "a bare attribute is true");
	assert.ok(!("disabled" in n.attrs) && !("title" in n.attrs), "false and null are not set");
	assert.equal(n.className, "a b");
	assert.equal(n.hidden, true);
	assert.equal(n.disabled, false);
	assert.equal(pageText(n), "one 2 in ");
	assert.deepEqual(n.kids.map((k: { text?: string; tag?: string }) => k.text ?? k.tag), ["one", "2", "span", "b"]);
	fire(n, "click");
	assert.equal(clicked, 1);
	n.classList.add("c");
	assert.equal(n.attrs.class, "a b c");
	n.disabled = true;
	assert.equal(n.attrs.disabled, true);
	const svg = icon("up", 12);
	assert.equal(svg.tag, "svg");
	assert.equal(byTag(svg, "path").length, 1);
	assert.equal(findAll(n, (x) => x.tag === "span").length, 1);
});

test("the document finds by id and by selector, keeps focus and replaces children", async (t) => {
	const page = installPage();
	t.after(() => page.restore());
	const { h } = await mod("dom");
	const root = page.mountRoot();
	const ta = h("textarea", { "data-key": "k1" });
	root.replaceChildren(h("div", { class: "side" }, h("div", { id: "deep", class: "inner" }, ta)));
	assert.equal(document.getElementById("deep")!.tagName, "DIV");
	assert.equal(root.querySelector('textarea[data-key="k1"]'), ta);
	assert.equal(root.querySelector(".side .inner textarea"), ta);
	assert.equal(root.querySelector(".nope"), null);
	assert.equal(ta.closest(".side")!.tagName, "DIV");
	ta.focus();
	assert.equal(document.activeElement, ta);
	root.replaceChildren();
	assert.equal(root.kids.length, 0);
});

test("fetch answers by path and method, records the call, and says plainly when nothing answers", async (t) => {
	const page = installPage();
	t.after(() => page.restore());
	page.on("POST", "/api/x", (c) => ({ status: 409, json: { error: "no", echoed: c.body } }));
	const res = await fetch("/api/x", { method: "POST", body: JSON.stringify({ a: 1 }) });
	assert.equal(res.status, 409);
	assert.deepEqual(await res.json(), { error: "no", echoed: { a: 1 } });
	assert.deepEqual(page.calls.map((c) => [c.method, c.path, c.body]), [["POST", "/api/x", { a: 1 }]]);
	await assert.rejects(() => fetch("/api/other"), /no route for GET \/api\/other/);
	const timers = page.fakeTimers();
	let ran = 0;
	setTimeout(() => { ran++; }, 400);
	assert.equal(timers.pending(), 1);
	await timers.run();
	assert.equal(ran, 1);
	await settle();
});

test("a page module sees the globals while installed and the state starts clean per reset", async (t) => {
	const page = installPage();
	t.after(() => page.restore());
	const { api, setToken } = await mod("net");
	setToken("tok");
	page.on(null, "/api/ping", (c) => ({ auth: c.headers.Authorization }));
	assert.deepEqual(await api("/api/ping"), { auth: "Bearer tok" });
	setToken("");
});

const realFetch = globalThis.fetch;

test("a second startPage in one test is restored with the first, newest first", async (t) => {
	await startPage(t);
	await startPage(t);
	assert.notEqual(globalThis.fetch, realFetch, "the fake is installed during the test");
});

test("after a test that started two pages no fake document or fetch is left behind", () => {
	assert.equal(typeof document, "undefined", "the fake document leaked into the next test");
	assert.equal(globalThis.fetch, realFetch, "the fake fetch leaked into the next test");
});

test("isConnected follows the parent chain up to the document, and a request no route answers is recorded", async (t) => {
	const { page } = await startPage(t);
	const { h } = await mod("dom");
	const el = h("div", {}, h("span", { id: "in" }));
	assert.equal(el.isConnected, false, "not on the page yet");
	page.mountRoot().append(el);
	assert.equal(el.isConnected, true);
	assert.equal(page.document.getElementById("in")!.isConnected, true, "nor is a child of a connected node any less");
	el.remove();
	assert.equal(el.isConnected, false);
	await assert.rejects(fetch("/api/nowhere"), /no route/);
	assert.deepEqual(page.unrouted, ["GET /api/nowhere"]);
	page.unrouted.length = 0;   // said, and checked: the end of the test would fail on it
});

test("h() sets a style through the element's CSSOM (cssText), never as an attribute, so the page's policy needs no 'unsafe-inline'", async (t) => {
	const page = installPage();
	t.after(() => page.restore());
	const { h } = await mod("dom");
	const n = h("div", { style: "--h:332;margin-top:4px" });
	assert.equal(n.style.cssText, "--h:332;margin-top:4px");
	assert.ok(!("style" in n.attrs), "no style attribute is written");
	assert.ok(!("style" in h("div", { style: null }).attrs) && h("div", { style: null }).style.cssText === undefined, "a null style sets nothing");
});

test("the policy the shell is sent with does not allow inline styles", async () => {
	const { readFileSync } = await import("node:fs");
	assert.doesNotMatch(readFileSync(new URL("../src/web.ts", import.meta.url), "utf8").match(/const PAGE_CSP = "[^"]*"/)![0], /unsafe-inline/);
});

test("append takes an array as the real DOM does: as its text, so a page that appends a list without spreading it fails a test and not only the browser", async (t) => {
	const page = installPage();
	t.after(() => page.restore());
	const { h } = await mod("dom");
	const a = h("div", {});
	a.append([h("span", {}, "x")]);
	assert.equal(findAll(a, (n) => n.tag === "span").length, 0, "the span is not a child");
	assert.match(pageText(a), /\[object/);
	const b = h("div", {});
	b.append(...[h("span", {}, "x")]);
	assert.equal(findAll(b, (n) => n.tag === "span").length, 1, "spread, it is");
	assert.equal(pageText(h("div", {}, [h("span", {}, "y")])).trim(), "y", "h flattens its own children");
});
