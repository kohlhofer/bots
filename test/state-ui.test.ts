// State that must survive the page's whole-DOM render(): a send in flight in the legacy composer, and a button
// captured before an await (the goal form and feedback: web/chat/Chat.test.tsx) (currentTarget is null once the event has finished dispatching). The real modules over a fake document.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uiSource } from "./ui-source.ts";
import { findAll, fire, mod, settle, startPage } from "./ui-dom.ts";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const find = (n: Any, pred: (n: Any) => boolean): Any[] => findAll(n, pred);

test("no handler reads currentTarget after an await or in a catch (the goal and feedback buttons themselves: web/chat/Chat.test.tsx)", () => {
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

