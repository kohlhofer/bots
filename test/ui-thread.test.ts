// The page's conversation pieces, run as the page runs them: the persona chat, home, the hop-limit messages and what a message says.
// The real modules are imported and driven through a fake document (test/ui-dom.ts); the server is a fake fetch.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uiCss } from "./ui-source.ts";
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

test("the actions stay in the markup, so the tab order is unchanged", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { personaView } = await mod("chat");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	S.feedback.ops = [];
	S.messages = [{ id: "m1", from: "ops", to: "alex", body: "Here you go", kind: "message", created: "2026-11-13T10:00:00" }];
	const view = personaView("ops");
	const labels = findAll(view, (n) => n.tag === "button").map((b) => pageText(b).trim());
	for (const label of ["Reply to this", "Good", "Not right…"]) assert.ok(labels.includes(label), "the " + label + " action is still rendered");
});

// One read state: opening a persona's conversation reads what it sent and the notices about it. A refused mark-read
// fails silently, because a dialog on every navigation was the regression PR #16 shipped.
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
	const { uiSource } = await import("./ui-source.ts");
	const html = uiSource();
	assert.ok(!html.includes("#/inbox"));
	assert.ok(!html.includes("Mark read"));
	assert.ok(!/function inboxView/.test(html));
});

// A render rebuilds the chat. A picture made anew is empty until its file is back, so the page shrinks and the scroll
// lands earlier (Safari does not drift back): the same loaded node goes back in on every render.
test("a render puts a message's loaded picture back instead of making an empty one", async (t) => {
	const { page } = await startPage(t);
	const { filesView } = await mod("files");
	page.on("GET", /^\/api\/files\?path=/, () => new Promise(() => {}));
	const m = { id: "m1", attachments: ["a/pic.png", "a/clip.mp4", "a/notes.txt"] };
	const first = [...filesView(m).kids], again = [...filesView(m).kids];
	assert.equal(first[0].tag, "img");
	assert.equal(first[1].tag, "video");
	assert.equal(again[0], first[0], "the same img node");
	assert.equal(again[1], first[1], "the same video node");
	assert.equal(filesView({ id: "m2", attachments: ["a/pic.png"] }).kids[0] === first[0], false, "another message gets its own node");
	assert.ok(!/loading: "lazy"/.test((await import("./ui-source.ts")).uiFile("js/files.js")), "a lazy picture has no height when the chat opens at its end");
});

// A message the hop limit turned around: one action sends it on, from the persona chat and from home; no dialog.
test("a turned-around message offers Pass it on, which POSTs to its pass route", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const { passButton } = await mod("messages");
	const { uiSource } = await import("./ui-source.ts");
	S.personas = [persona()];
	page.on("POST", /\/pass$/, () => ({ ok: true }));
	const button = passButton({ id: "a b", rerouted_from: "ops" });
	assert.equal(pageText(button).trim(), "Pass it on to Ops");
	await fire(button, "click");
	assert.deepEqual(page.calls.map((c) => [c.method, c.path]), [["POST", "/api/messages/a%20b/pass"]]);
	assert.ok(!uiSource().includes("#/inbox"));
});

// The line that says why it is with Alex and the button, run as the page runs them.
test("a turned-around message says why it is with Alex, the same on home and in the chat", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { hopLine } = await mod("messages");
	const { uiSource } = await import("./ui-source.ts");
	S.personas = [persona()];
	assert.equal(hopLine({ id: "a" }), null, "an ordinary message has no hop line");
	assert.equal(hopLine({ id: "a", rerouted_from: "ops" }), "Meant for Ops, stopped at the hop limit");
	assert.equal(hopLine({ id: "a", rerouted_from: "gone" }), "Meant for gone, stopped at the hop limit; gone is gone");
	assert.equal(hopLine({ id: "a", rerouted_from: "ops", passed_on: "2026-11-13T00:00:00Z" }), "Passed on to Ops");
	assert.ok(!/m\.note\b[^\n]*hopLine|hopLine[^\n]*m\.note/.test(uiSource()), "the stored note is not shown beside it");
});

test("Pass it on is offered only for a known recipient, and stays in flight across a render", async (t) => {
	const { page, rec } = await startPage(t);
	const { S } = await mod("state");
	const { passButton } = await mod("messages");
	S.personas = [persona()];
	assert.equal(passButton({ id: "a", rerouted_from: "gone" }), null);
	assert.equal(passButton({ id: "a", rerouted_from: "ops", passed_on: "x" }), null);
	const idle = passButton({ id: "a", rerouted_from: "ops" });
	assert.equal(pageText(idle), "Pass it on to Ops");
	assert.equal(idle.disabled, false);
	let release!: () => void;
	const gate = new Promise<void>((r) => { release = r; });
	page.on("POST", "/api/messages/a/pass", async () => { await gate; return { ok: true }; });
	const started = fire(idle, "click");
	await settle();
	const busy = passButton({ id: "a", rerouted_from: "ops" });
	assert.equal(pageText(busy), "Passing on…");
	assert.equal(busy.disabled, true);
	release();
	await started;
	assert.equal(passButton({ id: "a", rerouted_from: "ops" }).disabled, false, "it is free again once the pass is done");
	assert.ok(rec.renders.length >= 2, "the page was rendered while it went and after");
});

// Home always lists a notice about no persona until its Dismiss, and the persona messages past the fifth wait in
// their conversations, counted by persona.
test("home lists every notice about no persona and the five newest persona messages", async () => {
	const { homeUnread } = await mod("home");
	const unread = [
		...Array.from({ length: 4 }, (_, i) => ({ id: `ops${i}`, o: "ops" })),
		{ id: "deploy", o: null },
		...Array.from({ length: 3 }, (_, i) => ({ id: `chief${i}`, o: "chief" })),
		{ id: "model-down", o: null },
	];
	const { shown, rest } = homeUnread(unread, (m: { o: string | null }) => m.o);
	assert.deepEqual(shown.map((m: { id: string }) => m.id), ["ops0", "ops1", "ops2", "ops3", "deploy", "chief0", "model-down"]);
	assert.deepEqual(rest, { chief: 2 });
});

test("a notice's Dismiss reads it, once; leaving home reads nothing", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const home = await mod("home");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	S.messages = [
		{ id: "deploy", from: "bots", to: "alex", done: false, body: "Deployed", created: "2026-11-13T10:00:00" },
		{ id: "other", from: "ops", to: "alex", done: false, body: "Hello", created: "2026-11-13T10:01:00" },
	];
	const dismisses = () => findAll(home.homeView(), (n) => n.tag === "button" && "data-dismiss" in n.attrs);
	assert.deepEqual(dismisses().map((b) => b.attrs["data-dismiss"]), ["deploy"], "home lists exactly one notice about no persona with a Dismiss; the persona's message is read in its chat");
	assert.equal(page.calls.length, 0, "showing it reads nothing");
	page.on("POST", /\/done$/, () => ({}));
	await fire(dismisses()[0], "click");
	assert.deepEqual(page.calls.map((c) => c.path), ["/api/messages/deploy/done"]);
	assert.equal(S.messages[0].done, true);
	assert.equal(S.messages[1].done, false);
	assert.deepEqual(dismisses(), [], "the notice has no Dismiss any more");
	assert.equal(page.calls.length, 1, "nothing is read twice");
});

test("a page open across a rollback to a server without owner keeps the owner it had", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const { load } = await mod("data");
	assert.deepEqual(S.owner, { id: "", name: null }, "the first state is an object, so S.owner.id never throws");
	S.owner = { id: "alex", name: "Alex" };
	page.on("GET", "/api/personas", () => ({ personas: [{ id: "ops" }] }));
	await load(new Set(["personas"]));
	assert.deepEqual(S.owner, { id: "alex", name: "Alex" }, "the personas answer has no owner: the page keeps the one it had");
	page.on("GET", "/api/personas", () => ({ personas: [{ id: "ops" }], owner: { id: "sam", name: "Sam" } }));
	await load(new Set(["personas"]));
	assert.deepEqual(S.owner, { id: "sam", name: "Sam" }, "the page takes the owner from the personas answer");
});

test("a pass made from home stays there as Passed on until he leaves; the feed says he passed it on", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const home = await mod("home");
	const { passedHere } = await mod("messages");
	const { feedView } = await mod("feed");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona({ id: "chief", name: "Chief" }), persona({ id: "ops", name: "Ops" })];
	const m = { id: "p1", from: "chief", to: "alex", rerouted_from: "ops", done: false, body: "Please look", created: "2026-11-13T10:00:00" };
	S.messages = [m];
	page.on("POST", "/api/messages/p1/pass", () => ({ ok: true }));
	const pass = findAll(home.homeView(), (n) => n.tag === "button" && pageText(n).trim() === "Pass it on to Ops")[0];
	await fire(pass, "click");
	assert.equal(page.location.hash, "", "home is the route");
	assert.ok(passedHere.has("p1"), "a pass made from home is remembered there");
	assert.match(pageText(home.homeView()), /Passed on to Ops/, "it stays on home as Passed on, though it is done");
	passedHere.clear();
	assert.doesNotMatch(pageText(home.homeView()), /Passed on to Ops/, "once he leaves, it is gone");
	S.feed = [{ id: "p1", from: "chief", to: "ops", passed_on: "2026-11-13T10:05:00Z", rerouted_from: "ops", body: "Please look", created: "2026-11-13T10:00:00" }];
	assert.ok(pageText(feedView()).includes("You passed it on after the hop limit"));
});

// A run started by a task's message says so, with the task's title, instead of "working on a message".
test("a run on a task says which task, and a review says reviewing", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { workingOn } = await mod("status");
	const { personaView } = await mod("chat");
	S.owner = { id: "alex", name: "Alex" };
	S.messages = [
		{ id: "m1", from: "bots", kind: "task", task: { id: "t 1" } },
		{ id: "m2", from: "bots", kind: "task-review", task: { id: "t 1" } },
		{ id: "m3", from: "ops", kind: "message" },
	];
	S.tasks = [{ id: "t 1", title: "Weekly GA4 check" }];
	assert.equal(workingOn({ triggers: ["message"], consumed: ["m1"] }), "working on the task “Weekly GA4 check”");
	assert.equal(workingOn({ triggers: ["message"], consumed: ["m2"] }), "reviewing the task “Weekly GA4 check”");
	assert.equal(workingOn({ triggers: ["message"], consumed: ["m3"] }), "working on ops’s message");
	// The chat of the persona that runs it links to the task.
	S.personas = [persona({ running: true })];
	S.status = { running: [{ persona: "ops", run: "r1" }], pending: [], model: "ok" };
	S.runs = [{ id: "r1", persona: "ops", status: "running", started: "2026-11-13T10:00:00", triggers: ["message"], consumed: ["m1"] }];
	const links = findAll(personaView("ops"), (n) => n.tag === "a" && n.attrs.href === "#/board/t%201");
	assert.equal(links.length, 1, "the chat links to the task, its id encoded");
	assert.equal(pageText(links[0]), "the task “Weekly GA4 check”");
	S.tasks = [];
	assert.equal(workingOn({ triggers: ["message"], consumed: ["m1"] }), "working on a task", "a task the board no longer lists");
});

test("the board is kanban columns by state, and a card opens its task in a full-view modal on the same route", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { boardView } = await mod("board");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	S.tasksLoaded = true;
	const states = ["todo", "ready", "running", "review", "blocked", "done", "cancelled"];
	S.tasks = states.map((state, i) => ({ id: "t " + i, title: "Task " + state, state, assignee: "ops", creator: "alex", reviewer: null, depends_on: [], comments: [], body: "b", attempts: 0, created: "2026-11-13T10:00:00", message: null }));
	const view = boardView({ view: "board", id: null });
	const columns = findAll(view, (n) => n.tag === "section" && String(n.attrs.class).startsWith("kb-col"));
	assert.deepEqual(columns.map((c) => pageText(byTag(c, "h2")[0]).replace(/\s*\d+$/, "")), ["Waiting on another task", "Ready", "Under way", "In review", "Blocked", "Done", "Cancelled"], "one column per state");
	const cards = findAll(view, (n) => n.tag === "a" && String(n.attrs.class).startsWith("tk-card"));
	assert.equal(cards[0].attrs.href, "#/board/t%200", "a card links to #/board/<id>, encoded, so chat links open the same view");
	assert.equal(findAll(view, (n) => n.attrs.class === "tk-modal").length, 0, "no modal until a task is named by the route");
	const open = boardView({ view: "board", id: "t 2" });
	const modal = findAll(open, (n) => n.attrs.class === "tk-modal")[0];
	assert.equal(modal.attrs.role, "dialog");
	assert.equal(modal.attrs["aria-label"], "Task running");
	const { uiCss } = await import("./ui-source.ts");
	assert.match(uiCss(), /\.tk-modal \{[^}]*position: fixed; inset: 0/, "the task fills the window");
	assert.match(uiCss(), /\.kb \{[^}]*overflow-x: auto/, "the columns scroll sideways when they do not fit");
});

// ---- the owner the page learns from /api/personas ----
test("the page shows the owner as you by the id the server names, and greets by name only when there is one", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { who } = await mod("people");
	const { greeting } = await mod("home");
	S.personas = [persona({ id: "ops", name: "Ops Desk" })];
	S.owner = { id: "owner", name: "Sam" };
	assert.equal(who("owner"), "you");
	assert.equal(who("alex"), "alex", "alex is no one in a new house");
	assert.equal(who("ops"), "Ops Desk");
	assert.match(greeting(), /^(Still up|Good (morning|afternoon|evening)), Sam$/);
	S.owner = { id: "owner", name: null };
	assert.match(greeting(), /^(Still up|Good (morning|afternoon|evening))$/);
	S.owner = { id: "alex", name: "Alex" };
	assert.equal(who("alex"), "you");
});
