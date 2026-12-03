// The page's conversation pieces, run as the page runs them: the persona chat, home, the hop-limit messages and what a message says.
// The real modules are imported and driven through a fake document (test/ui-dom.ts); the server is a fake fetch.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { uiCss, uiSource } from "./ui-source.ts";
import { byTag, findAll, fire, mod, pageText, persona, settle, startPage } from "./ui-dom.ts";

const css = uiCss();

// The rules that apply to hover-capable pointers only.
const hoverBlock = css
	.split(/@media \(hover: hover\)\s*\{/)
	.slice(1)
	.map((part) => part.split("\n}")[0])
	.find((rule) => rule.includes(".msg.them .actions"));

test("the hover-reveal of the per-message actions is gated on @media (hover: hover)", () => {
	assert.ok(hoverBlock, "a @media (hover: hover) block hides .msg.them .actions, so touch keeps the row visible");
	// The hide-at-rest and the hover/focus-within reveal must both sit inside the gate:
	// outside it, a touch device would lose the actions.
	const atRest = hoverBlock.match(/\.msg\.them \.actions\s*\{[^}]*\}/u)?.[0] ?? "";
	assert.match(atRest, /opacity:\s*0/, "the row is hidden at rest");
	assert.match(atRest, /pointer-events:\s*none/, "a hidden row must not catch clicks");
	const reveal = hoverBlock.match(/\.msg\.them:hover \.actions[^{]*\{[^}]*\}/u)?.[0] ?? "";
	assert.match(reveal, /opacity:\s*1/, "hovering the message reveals the row");
	const focusReveal = hoverBlock.match(/\.msg\.them:focus-within \.actions[^{]*\{[^}]*\}/u)?.[0] ?? "";
	assert.match(focusReveal, /opacity:\s*1/, "keyboard focus keeps the row visible");
});

test("opening a persona's conversation reads its messages and the notices about it, nothing else", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const { markPersonaRead } = await mod("data");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona({ id: "ops", unread: 3 }), persona({ id: "chief", unread: 1 })];
	S.messages = [
		{ id: "a", from: "ops", to: "alex", done: false },
		{ id: "b", from: "bots", to: "alex", about: "ops", done: false },
		{ id: "c", from: "chief", to: "alex", done: false },
		{ id: "d", from: "bots", to: "alex", done: false },
	];
	page.on("POST", "/api/personas/ops/read", () => ({ ok: true, persona: "ops", read: 2, unread: 0 }));
	await markPersonaRead("ops");
	assert.deepEqual(page.calls.map((c) => c.path), ["/api/personas/ops/read"], "it marks the persona read, nothing else");
	assert.equal(S.personas[0].unread, 0, "the badge clears");
	assert.deepEqual(S.messages.filter((m: { done: boolean }) => m.done).map((m: { id: string }) => m.id), ["a", "b"]);
});

test("a refused mark-read fails silently: no dialog, the badge stays as it was", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const { markPersonaRead } = await mod("data");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona({ id: "ops", unread: 2 })];
	page.on("POST", "/api/personas/ops/read", () => ({ status: 404, json: { error: "no persona ops" } }));
	await assert.doesNotReject(() => markPersonaRead("ops"), "the navigation must not surface the error");
	assert.equal(S.personas[0].unread, 2, "the badge is untouched");
	assert.deepEqual(page.alerts, [], "and no dialog");
});

test("there is no separate inbox: no Inbox page, link or Mark read", async () => {
	const html = uiSource();
	assert.ok(!html.includes("#/inbox"));
	assert.ok(!html.includes("Mark read"));
	assert.ok(!/function inboxView/.test(html));
});

// A render rebuilds the chat. A picture made anew is empty until its file is back, so the page shrinks and the scroll
// lands earlier (Safari does not drift back): the same loaded node goes back in on every render.
test("a turned-around message says why it is with Alex, the same on home and in the chat", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { hopLine } = await mod("messages");
	S.personas = [persona()];
	assert.equal(hopLine({ id: "a" }), null, "an ordinary message has no hop line");
	assert.equal(hopLine({ id: "a", rerouted_from: "ops" }), "Meant for Ops, stopped at the hop limit");
	assert.equal(hopLine({ id: "a", rerouted_from: "gone" }), "Meant for gone, stopped at the hop limit; gone is gone");
	assert.equal(hopLine({ id: "a", rerouted_from: "ops", passed_on: "2026-11-13T00:00:00Z" }), "Passed on to Ops");
	// The pages show the hop line or the stored note, never both: web/feed/Feed.test.tsx and web/chat/Chat.test.tsx draw that.
});

test("a page open across a rollback to a server without owner keeps the owner it had", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const { QK } = await mod("data");
	const { FETCH, refresh } = await mod("queries");
	const load = () => refresh(QK.personas, FETCH.personas);
	assert.deepEqual(S.owner, { id: "", name: null }, "the first state is an object, so S.owner.id never throws");
	S.owner = { id: "alex", name: "Alex" };
	page.on("GET", "/api/personas", () => ({ personas: [{ id: "ops" }] }));
	await load();
	assert.deepEqual(S.owner, { id: "alex", name: "Alex" }, "the personas answer has no owner: the page keeps the one it had");
	page.on("GET", "/api/personas", () => ({ personas: [{ id: "ops" }], owner: { id: "sam", name: "Sam" } }));
	await load();
	assert.deepEqual(S.owner, { id: "sam", name: "Sam" }, "the page takes the owner from the personas answer");
});

// That the feed says the owner passed it on after the hop limit: web/feed/Feed.test.tsx.

test("a run on a plugin's work says what it is: a task, and a review says reviewing (the chat's link to the task: web/chat/Chat.test.tsx)", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { workingOn } = await mod("status");
	S.owner = { id: "alex", name: "Alex" };
	S.pages = [{ plugin: "tasks", id: "board", label: "Board", module: "board.js", styles: [], place: "sidebar", alias: "board" }];
	S.messages = [
		{ id: "m1", from: "bots", kind: "task", plugin: "tasks", data: { id: "t 1", title: "Weekly GA4 check", what: "task", verb: "working on" } },
		{ id: "m2", from: "bots", kind: "task-review", plugin: "tasks", data: { id: "t 1", title: "Weekly GA4 check", what: "task", verb: "reviewing" } },
		{ id: "m3", from: "ops", kind: "message" },
		{ id: "m4", from: "bots", kind: "task", plugin: "tasks", data: { id: "t 2" } },
	];
	assert.equal(workingOn({ triggers: ["message"], consumed: ["m1"] }), "working on the task “Weekly GA4 check”");
	assert.equal(workingOn({ triggers: ["message"], consumed: ["m2"] }), "reviewing the task “Weekly GA4 check”");
	assert.equal(workingOn({ triggers: ["message"], consumed: ["m3"] }), "working on ops’s message");
	assert.equal(workingOn({ triggers: ["message"], consumed: ["m4"] }), "working on an item", "a message whose plugin names nothing more");
	// The chat's link to the task: web/chat/Chat.test.tsx.
});

// ---- the owner the page learns from /api/personas ----
