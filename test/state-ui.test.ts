// State that must survive the page's whole-DOM render(): the goal form's text, a send in flight, and a button
// captured before an await (currentTarget is null once the event has finished dispatching). The real modules over a fake document.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uiSource } from "./ui-source.ts";
import { findAll, fire, mod, persona, settle, startPage } from "./ui-dom.ts";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const find = (n: Any, pred: (n: Any) => boolean): Any[] => findAll(n, pred);

async function goalPage(t: Parameters<typeof startPage>[0], fail = false) {
	const started = await startPage(t);
	const { S, draft } = await mod("state");
	const chat = await mod("chat");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona(), persona({ id: "chief", name: "Chief" })];
	started.page.on("POST", /\/goal/, () => (fail ? { status: 500, json: { error: "refused" } } : {}));
	return { ...started, draft: draft as Record<string, string>, chat };
}

test("the goal form keeps its text and rounds in the draft, under keys of its own, and shows them again", async (t) => {
	const g = await goalPage(t);
	const form = g.chat.goalSetForm("ops");
	const ta = find(form, (n) => n.tag === "textarea")[0], n = find(form, (n) => n.tag === "input")[0];
	assert.equal(ta.attrs["data-key"], "goal:text:ops");
	assert.equal(n.attrs["data-key"], "goal:rounds:ops");
	ta.value = "ship the thing"; fire(ta, "input");
	n.value = "9"; fire(n, "input");
	const again = g.chat.goalSetForm("ops");
	assert.equal(find(again, (x) => x.tag === "textarea")[0].value, "ship the thing", "the text survives a render");
	assert.equal(find(again, (x) => x.tag === "input")[0].value, "9", "so do the rounds");
	const other = g.chat.goalSetForm("chief");
	assert.equal(find(other, (x) => x.tag === "textarea")[0].value, "", "another persona's form starts empty");
	assert.equal(find(other, (x) => x.tag === "input")[0].value, "5");
});

test("a started goal and Cancel clear the drafts; a refused start keeps them", async (t) => {
	const g = await goalPage(t, true);
	g.draft["goal:text:ops"] = "x"; g.draft["goal:rounds:ops"] = "3";
	await g.chat.goalAction("ops", "", { text: "x" }, { currentTarget: { disabled: false } });
	assert.equal(g.draft["goal:text:ops"], "x", "the text is still there after a failure");
	g.page.on("POST", /\/goal/, () => ({}));
	await g.chat.goalAction("ops", "", { text: "x" }, { currentTarget: { disabled: false } });
	assert.deepEqual(g.draft, {}, "started: both drafts gone");
	g.draft["goal:text:ops"] = "y"; g.draft["goal:rounds:ops"] = "4";
	const buttons = find(g.chat.goalSetForm("ops"), (n) => n.tag === "button");
	fire(buttons[1], "click");
	assert.deepEqual(g.draft, {}, "cancelled: both drafts gone");
});

test("a goal that opens by other means clears the open form, so its end does not bring the form back", async (t) => {
	const g = await goalPage(t);
	const goal = (state: string) => ({ id: "ops", goal: { state, round: 1, max_rounds: 3, text: "t" } });
	const form = (p: object) => find(g.chat.goalView(p), (n) => n.attrs["aria-label"] === "Set a goal").length;
	const press = (p: object, label: string) => fire(find(g.chat.goalView(p), (n) => n.tag === "button" && n.textContent === label)[0], "click");
	press({ id: "ops" }, "Set a goal");
	assert.equal(form({ id: "ops" }), 1, "the form is open");
	assert.equal(form(goal("active")), 0, "a goal opened by other means: the view is the goal's, not the form");
	assert.equal(form(goal("done")), 0, "no empty form after the goal ends");
	press(goal("done"), "Set a new goal");
	assert.equal(form(goal("done")), 1, "with no open goal the form still opens");
});

test("a button is captured before the await: a refused goal action and feedback re-enable it and carry on", async (t) => {
	// currentTarget is null once dispatch has finished: the stub reads like the browser does.
	const mkEvent = () => { const btn = { disabled: false }; let live = true; return { btn, e: { get currentTarget() { return live ? btn : null; } }, end: () => { live = false; } }; };
	const g = await goalPage(t, true);
	const ev = mkEvent();
	const p = g.chat.goalAction("ops", "", { text: "x" }, ev.e);
	assert.equal(ev.btn.disabled, true);
	ev.end();
	await assert.doesNotReject(p);
	assert.equal(ev.btn.disabled, false, "the button is enabled again");
	assert.equal(g.timers.pending(), 1, "the refresh after the catch still runs");
	g.page.on("POST", "/api/feedback", () => ({ status: 500, json: { error: "refused" } }));
	g.rec.renders.length = 0;
	const ev2 = mkEvent();
	const p2 = g.chat.giveFeedback("ops", { id: "m" }, "good", "", ev2.e);
	ev2.end();
	await assert.doesNotReject(p2);
	assert.equal(ev2.btn.disabled, false);
	assert.equal(g.rec.renders.length, 0, "a failure returns before the render");
	const html = uiSource();
	assert.ok(!/await[^\n]*\n[^\n]*currentTarget/.test(html), "no handler reads currentTarget on the line after an await");
	assert.equal([...html.matchAll(/catch \(err\) \{[^}]*currentTarget/g)].length, 0, "no catch reads currentTarget");
});

// The composer, built twice as a render would.
async function composerPage(t: Parameters<typeof startPage>[0]) {
	const started = await startPage(t);
	const { draft } = await mod("state");
	const { composer, picked, sending } = await mod("composer");
	started.page.on("POST", "/api/files", () => ({ path: "up/x.txt" }));
	return { ...started, composer, draft, picked, sending };
}
const parts = (root: Any) => ({ ta: find(root, (n) => n.tag === "textarea")[0], send: find(root, (n) => n.attrs.class === "send")[0], attach: find(root, (n) => n.attrs.class === "attach")[0] });
const enter = () => ({ key: "Enter", shiftKey: false, preventDefault() {} });

test("a render during a send builds the composer disabled, so a second Enter cannot send twice", async (t) => {
	const c = await composerPage(t);
	let release!: () => void;
	const gate = new Promise<void>((r) => { release = r; });
	const sent: string[] = [];
	const opts = { key: "ops", placeholder: "Message", onSend: async (text: string) => { sent.push(text); await gate; } };
	const firstRoot = c.composer(opts);
	c.page.mountRoot().append(firstRoot);   // on the page, as a render leaves it
	const first = parts(firstRoot);
	first.ta.value = "hello"; fire(first.ta, "input");
	fire(first.ta, "keydown", enter());
	await settle();
	assert.ok(c.sending.has("ops"));
	const second = parts(c.composer(opts));   // a render builds a fresh one
	assert.equal(second.ta.disabled, true, "the fresh composer comes up disabled");
	assert.equal(second.send.disabled, true);
	assert.equal(second.attach.disabled, true);
	fire(second.ta, "keydown", enter());
	fire(second.send, "click");
	await settle();
	assert.deepEqual(sent, ["hello"], "one send, not two");
	firstRoot.remove();   // the render replaced it
	assert.equal(first.ta.isConnected, false);
	release();
	await settle(5);
	assert.ok(!c.sending.has("ops"));
	assert.equal(c.draft.ops, "", "the draft is cleared by key");
	assert.equal(c.picked.ops.length, 0, "and the files");
	assert.equal(c.rec.renders.length, 1, "the visible composer is rebuilt from the cleared state");
	const third = parts(c.composer(opts));
	assert.equal(third.ta.value, "");
	assert.equal(third.ta.disabled, false);
});

test("a failed send leaves the text and files, enables the composer and renders when it was replaced", async (t) => {
	const c = await composerPage(t);
	const opts = { key: "ops", placeholder: "Message", onSend: async () => { throw new Error("down"); } };
	const firstRoot = c.composer(opts);
	c.page.mountRoot().append(firstRoot);
	const first = parts(firstRoot);
	first.ta.value = "keep me"; fire(first.ta, "input");
	c.picked.ops.push({ file: { name: "a.txt" }, thumb: "" });
	firstRoot.remove();   // the render replaced it
	fire(first.ta, "keydown", enter());
	await settle(5);
	assert.deepEqual(c.page.alerts, ["down"]);
	assert.equal(c.draft.ops, "keep me");
	assert.equal(c.picked.ops.length, 1);
	assert.ok(!c.sending.has("ops"));
	assert.equal(c.rec.renders.length, 1);
	const next = parts(c.composer(opts));
	assert.equal(next.ta.disabled, false);
	assert.equal(next.ta.value, "keep me");
});
