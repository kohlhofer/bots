// The home page's Needs you section, run in node over the fake document: its groups, what each says of why a row is there and how it
// leaves, the Dismiss that reads a notice or a failed run, the focus that follows it, and that leaving home reads nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uiFile } from "./ui-source.ts";
import { fire, findAll, loadMain, mod, pageText, persona, settle, startPage } from "./ui-dom.ts";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const everything = { personas: [], runs: [], messages: [], approvals: [], surfaces: [], tasks: [] };

/** The shell in a fake page with a token, so render() really redraws and the focus can be read. */
async function shell(t: Parameters<typeof startPage>[0]) {
	const started = await startPage(t);
	const root = started.page.mountRoot();
	await loadMain();
	const { setToken } = await mod("net");
	const { S } = await mod("state");
	const late = await mod("late");
	setToken("t");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona(), persona({ id: "chief", name: "Chief" })];
	S.status = { running: [], pending: [], model: "ok" };
	const draw = () => late.rerender();
	const active = () => (started.page.document.activeElement as Any).attrs?.id;
	return { ...started, root, S, draw, active, text: () => pageText(root), mod };
}
type Shell = Awaited<ReturnType<typeof shell>>;

const msg = (id: string, over: Record<string, Any> = {}) => ({ id, from: "ops", to: "alex", done: false, kind: "message", body: "Hello " + id, created: "2026-11-21T10:00:00", ...over });
const notice = (id: string, over: Record<string, Any> = {}) => msg(id, { from: "bots", kind: "notice", body: "Deployed " + id, ...over });
const failedNote = (run: string, who = "ops", over: Record<string, Any> = {}) => notice("run-failed-" + run, { about: who, body: `${who}'s run failed (turn_limit). (run ${run})`, ...over });
const run = (id: string, status: string, over: Record<string, Any> = {}) => ({ id, persona: "ops", status, started: "2026-11-21T09:00:00+01:00", triggers: [], consumed: [], ...over });
const heads = (s: Shell) => findAll(s.root, (n) => n.tag === "h3").map((n) => pageText(n).replace(/\s+/g, " ").trim());
const dismissIds = (s: Shell) => findAll(s.root, (n) => n.tag === "button" && "data-dismiss" in n.attrs).map((n) => n.attrs.id);
const byId = (s: Shell, id: string): Any => findAll(s.root, (n) => n.attrs.id === id)[0];
const doneCalls = (s: Shell) => s.page.calls.filter((c) => /\/done$/.test(c.path)).map((c) => c.path);

test("Needs you is in groups, Approvals, Questions, To fix, Messages, Failed runs, Notices (what only he can unblock first), each with its heading, its count and the line that says why its rows are there; an empty group is not drawn", async (t) => {
	const s = await shell(t);
	s.S.messages = [msg("m1"), msg("m2", { from: "chief" }), notice("deploy"), failedNote("F1")];
	s.S.approvals = [{ id: "a1", kind: "mcp", persona: "ops", server: "gh", tool: "create", asked: "x", asked_at: "2026-11-21T10:00:00" }];
	s.S.surfaces = [{ id: "s1", persona: "ops", kind: "choice", title: "Which day?", created: "2026-11-21T10:00:00" }];
	s.S.errors = { broken: "bad front matter" };
	s.S.runs = [run("F1", "failed")];
	s.draw();
	assert.deepEqual(heads(s), ["Approvals 1", "Questions 1", "To fix 1", "Messages 2", "Failed runs 1", "Notices 1"]);
	const sections = findAll(s.root, (n) => n.tag === "section" && n.attrs.class === "needs-group");
	assert.equal(sections.length, 6);
	for (const sec of sections) assert.ok(findAll(sec, (n) => n.tag === "h3" && n.attrs.id === sec.attrs["aria-labelledby"]).length === 1, "each section is labelled by its own heading");
	const notes = sections.map((sec) => { const n = findAll(sec, (x) => x.attrs.class === "group-note")[0]; return n ? pageText(n).trim() : null; });
	assert.deepEqual(notes, [
		null,   // Approvals: its heading and rows say it
		"They close when you answer, or after 7 days.",
		"Clears once it is fixed.",
		"Read when you open the chat.",
		"Runs that went wrong. Opening the chat or Dismiss clears them.",
		"From Bots itself. They stay until you dismiss them; dismissed ones stay in Activity.",
	]);
	s.S.approvals = []; s.S.surfaces = []; s.S.errors = {}; s.S.runs = [];
	s.draw();
	assert.deepEqual(heads(s), ["Messages 2", "Failed runs 1", "Notices 1"], "a group with nothing in it has no heading");
});

test("Messages keeps the five newest and the More unread line under its heading; notices and failure notices never take a slot", async (t) => {
	const s = await shell(t);
	s.S.messages = [...Array.from({ length: 7 }, (_, i) => msg("o" + i)), msg("c1", { from: "chief" }), notice("d1"), notice("d2"), failedNote("F1")];
	s.draw();
	assert.deepEqual(heads(s), ["Messages 8", "Failed runs 1", "Notices 2"], "the count is the ones shown plus the rest");
	const messages = findAll(s.root, (n) => n.tag === "section")[0];
	assert.match(pageText(messages), /More unread from\s+Ops \(2\)\s*,\s*Chief \(1\)/);
	assert.equal(findAll(messages, (n) => n.attrs.class === "item").length, 5, "the five newest, then a line for the rest");
	assert.doesNotMatch(pageText(messages), /Deployed|run failed/, "notices and failures are in their own groups");
});

test("a notice's Dismiss posts /done once, the notice goes, the persona's message stays, and the persona badge is asked for again", async (t) => {
	const s = await shell(t);
	s.S.messages = [notice("deploy"), msg("m1")];
	s.page.on("POST", /\/done$/, () => ({ ok: true }));
	s.page.on("GET", /^\/api\//, () => everything);
	s.draw();
	const btn = byId(s, "dismiss-deploy");
	assert.equal(btn.attrs["aria-label"], "Dismiss the notice: Deployed deploy");
	assert.deepEqual(dismissIds(s), ["dismiss-deploy"], "the persona's message has no Dismiss");
	await fire(btn, "click");
	await settle();
	assert.deepEqual(doneCalls(s), ["/api/messages/deploy/done"]);
	assert.equal(s.S.messages[0].done, true);
	assert.equal(s.S.messages[1].done, false);
	assert.deepEqual(heads(s), ["Messages 1"], "the Notices group is gone with its last notice");
	assert.equal(s.timers.pending() > 0, true, "messages and personas are reloaded");
	await s.timers.run();
	assert.ok(s.page.calls.some((c) => c.path === "/api/personas"), "so the badge of the persona follows");
	assert.equal(doneCalls(s).length, 1, "nothing is read twice");
});

test("a second press while the first is in flight does nothing, and the button stays on the page, marked aria-disabled, still holding the focus", async (t) => {
	const s = await shell(t);
	s.S.messages = [notice("a"), notice("b")];
	let release!: () => void;
	const gate = new Promise<void>((r) => { release = r; });
	s.page.on("POST", /\/done$/, async () => { await gate; return { ok: true }; });
	s.page.on("GET", /^\/api\//, () => everything);
	s.draw();
	byId(s, "dismiss-a").focus();
	const pressing = fire(byId(s, "dismiss-a"), "click");
	await settle();
	const now = byId(s, "dismiss-a");
	assert.equal(now.attrs["aria-disabled"], "true");
	assert.equal(now.attrs.disabled, undefined, "not disabled: a browser would drop the focus from a disabled button");
	assert.equal(pageText(now).trim(), "Dismissing…");
	assert.equal(s.active(), "dismiss-a", "the focus is where it was while the request runs");
	fire(now, "click");
	fire(byId(s, "dismiss-all"), "click");
	release();
	await pressing;
	await settle();
	assert.deepEqual(doneCalls(s), ["/api/messages/a/done"], "one request, not three");
});

test("Tab to a Dismiss and Enter: the focus moves to the next Dismiss, then back, then to the Needs you heading, and is never lost", async (t) => {
	const s = await shell(t);
	s.S.messages = [notice("a"), notice("b"), failedNote("F1")];
	s.page.on("POST", /\/done$/, () => ({ ok: true }));
	s.page.on("GET", /^\/api\//, () => everything);
	s.draw();
	assert.deepEqual(dismissIds(s), ["dismiss-run-failed-F1", "dismiss-a", "dismiss-b"]);
	byId(s, "dismiss-a").focus();
	await fire(byId(s, "dismiss-a"), "click"); await settle();
	assert.equal(s.active(), "dismiss-b", "the next Dismiss");
	byId(s, "dismiss-b").focus();
	await fire(byId(s, "dismiss-b"), "click"); await settle();
	assert.equal(s.active(), "dismiss-run-failed-F1", "the one before when there is no next");
	await fire(byId(s, "dismiss-run-failed-F1"), "click"); await settle();
	assert.equal(s.active(), "needs-h", "the heading when nothing is left to dismiss");
	assert.match(s.text(), /Nothing needs you right now\./);
});

test("a refused Dismiss keeps the row and says why, and the focus stays on its button; a notice read elsewhere meanwhile (404) goes", async (t) => {
	const s = await shell(t);
	s.S.messages = [notice("a"), notice("b")];
	s.page.on("POST", /\/done$/, (c) => (c.path.includes("/a/") ? { status: 500, json: { error: "down" } } : { status: 404, json: { error: "no unread message b" } }));
	s.page.on("GET", /^\/api\//, () => everything);
	s.draw();
	byId(s, "dismiss-a").focus();
	await fire(byId(s, "dismiss-a"), "click"); await settle();
	assert.equal(s.S.messages[0].done, false);
	assert.match(s.text(), /Could not dismiss it: down/);
	assert.equal(findAll(s.root, (n) => n.attrs.role === "status" && /down/.test(pageText(n))).length, 1);
	assert.equal(s.active(), "dismiss-a", "the focus stays on the button that did not work");
	await fire(byId(s, "dismiss-b"), "click"); await settle();
	assert.equal(s.S.messages[1].done, true, "a 404 is a notice that is already read");
	assert.equal(byId(s, "dismiss-b"), undefined);
});

test("Dismiss all is offered for two or more notices, posts /done once for each, and says how many it could not", async (t) => {
	const s = await shell(t);
	s.S.messages = [notice("a")];
	s.page.on("POST", /\/done$/, (c) => (c.path.includes("/b/") ? { status: 500, json: { error: "down" } } : { ok: true }));
	s.page.on("GET", /^\/api\//, () => everything);
	s.draw();
	assert.equal(byId(s, "dismiss-all"), undefined, "one notice has its own Dismiss");
	s.S.messages = [notice("a"), notice("b"), notice("c"), msg("m1")];
	s.draw();
	const all = byId(s, "dismiss-all");
	assert.equal(all.attrs["aria-label"], "Dismiss all 3 notices");
	await fire(all, "click"); await settle();
	assert.deepEqual(doneCalls(s), ["/api/messages/a/done", "/api/messages/b/done", "/api/messages/c/done"]);
	assert.deepEqual(s.S.messages.map((m: Any) => m.done), [true, false, true, false]);
	assert.match(s.text(), /Could not dismiss 1 of 3: down/);
	assert.deepEqual(dismissIds(s), ["dismiss-b"], "the one that failed is still there with its Dismiss");
});

test("Dismiss all that leaves one notice puts the focus on that notice's Dismiss: the Dismiss all button is gone, and the focus is never left on a node a render removed", async (t) => {
	const s = await shell(t);
	s.S.messages = [notice("a"), notice("b"), notice("c")];
	s.page.on("POST", /\/done$/, (c) => (c.path.includes("/b/") ? { status: 500, json: { error: "down" } } : { ok: true }));
	s.page.on("GET", /^\/api\//, () => everything);
	s.draw();
	byId(s, "dismiss-all").focus();
	await fire(byId(s, "dismiss-all"), "click"); await settle();
	assert.equal(byId(s, "dismiss-all"), undefined);
	assert.equal(s.active(), "dismiss-b", "the first row that could not be dismissed holds the focus");
	assert.equal((s.page.document.activeElement as Any).isConnected, true);
});

test("two single Dismisses that finish out of order: the focus ends on a Dismiss that is still on the page", async (t) => {
	const s = await shell(t);
	s.S.messages = [notice("a"), notice("b"), notice("c")];
	const gates: Record<string, () => void> = {};
	s.page.on("POST", /\/done$/, (c) => new Promise((r) => { gates[c.path.split("/")[3]] = () => r({ ok: true }); }));
	s.page.on("GET", /^\/api\//, () => everything);
	s.draw();
	byId(s, "dismiss-a").focus();
	const pa = fire(byId(s, "dismiss-a"), "click");
	await settle();
	const pb = fire(byId(s, "dismiss-b"), "click");
	await settle();
	gates.b(); await pb; await settle();
	gates.a(); await pa; await settle();
	assert.deepEqual(dismissIds(s), ["dismiss-c"]);
	assert.equal(s.active(), "dismiss-c", "not the button of a row that has gone");
});

test("a failed run is its failure notice: who, why in the words of the run's status, a link to the run and a Dismiss; two failures of one persona on one day are both listed, and neither is repeated under Messages", async (t) => {
	const s = await shell(t);
	s.S.messages = [failedNote("F0"), failedNote("F1"), failedNote("T1", "chief"), failedNote("I1", "ops"), failedNote("U1", "ops", { created: "2026-11-20T23:30:00" }), msg("m1")];
	s.S.runs = [run("F0", "failed", { started: "2026-11-21T08:00:00+01:00" }), run("F1", "failed", { started: "2026-11-21T09:00:00+01:00" }),
		run("T1", "timeout", { persona: "chief" }), run("I1", "interrupted"), run("W1", "failed", { worker: { parent: "ops" } })];
	s.draw();
	assert.deepEqual(heads(s), ["Messages 1", "Failed runs 5"]);
	fire(byId(s, "failed-more-ops"), "click");   // four of ops: one line until it is opened
	const section = findAll(s.root, (n) => n.tag === "section")[1];
	const rows = findAll(section, (n) => n.attrs.class === "item");
	const why = rows.map((r) => pageText(findAll(r, (n) => n.attrs.class === "why")[0]).trim());
	assert.deepEqual(why, ["run failed", "run failed", "run interrupted", "run did not succeed", "run timed out"], "an unknown run is not described by a status nobody knows");
	const hrefs = rows.map((r) => findAll(r, (n) => n.tag === "a" && /^See the run/.test(pageText(n).trim()))[0].attrs.href);
	assert.deepEqual(hrefs, ["#/runs/F0/2026-11-21", "#/runs/F1/2026-11-21", "#/runs/I1/2026-11-21", "#/runs/U1/2026-11-20", "#/runs/T1/2026-11-21"], "the day is the run's, else the notice's own");
	assert.match(pageText(rows[4]), /Chief/);
	assert.match(pageText(rows[0]), /ops's run failed \(turn_limit\)/, "the notice's own words say what happened");
	assert.doesNotMatch(pageText(findAll(s.root, (n) => n.tag === "section")[0]), /run failed/);
	assert.equal(findAll(s.root, (n) => n.tag === "button" && /^Dismiss Ops: run failed$/.test(n.attrs["aria-label"] ?? "")).length, 2);
});

test("a build's notice stays an ordinary row under Messages", async (t) => {
	const s = await shell(t);
	s.S.messages = [notice("build-B1", { about: "ops", body: "The build failed." })];
	s.draw();
	assert.deepEqual(heads(s), ["Messages 1"]);
	assert.deepEqual(dismissIds(s), [], "read in the chat, like any message about a persona");
});

test("a failed run's Dismiss posts /done for its notice, and the row goes; the run's record is not touched", async (t) => {
	const s = await shell(t);
	s.S.messages = [failedNote("F1")];
	s.S.runs = [run("F1", "failed")];
	s.page.on("POST", /\/done$/, () => ({ ok: true }));
	s.page.on("GET", /^\/api\//, () => everything);
	s.draw();
	await fire(byId(s, "dismiss-run-failed-F1"), "click"); await settle();
	assert.deepEqual(s.page.calls.filter((c) => c.method === "POST").map((c) => c.path), ["/api/messages/run-failed-F1/done"], "the existing route, nothing new");
	assert.deepEqual(heads(s), []);
	assert.equal(s.S.runs.length, 1);
});

test("a failure read in the persona's chat leaves home, as it leaves the badge; a failure of a persona since removed is still a Failed runs row", async (t) => {
	const s = await shell(t);
	s.S.messages = [failedNote("F0"), failedNote("F1"), failedNote("G1", "gone")];
	s.S.runs = [run("F0", "failed"), run("F1", "failed")];
	s.page.on("POST", "/api/personas/ops/read", () => ({ ok: true, unread: 0 }));
	s.draw();
	assert.deepEqual(heads(s), ["Failed runs 3"]);
	const { markPersonaRead } = await mod("data");
	await markPersonaRead("ops");
	s.draw();
	assert.deepEqual(heads(s), ["Failed runs 1"], "both of ops's failures are read with its chat");
	assert.match(s.text(), /gone/);
});

test("leaving home reads nothing and home is still the same when he comes back", async (t) => {
	const s = await shell(t);
	s.S.messages = [notice("deploy"), failedNote("F1"), msg("m1")];
	s.page.on("GET", /^\/api\//, () => everything);
	s.page.on("POST", /^\/api\//, () => ({ ok: true }));
	s.draw();
	const before = heads(s);
	await s.page.go("#/runs");
	await s.page.go("#/");
	assert.deepEqual(s.page.calls.filter((c) => c.method === "POST"), [], "no message was read by going away");
	assert.deepEqual(s.S.messages.map((m: Any) => m.done), [false, false, false]);
	assert.deepEqual(heads(s), before);
});

test("with nothing in any group home says Nothing needs you right now., with a check and no line under it", async (t) => {
	const s = await shell(t);
	s.draw();
	assert.deepEqual(heads(s), []);
	const empty = findAll(s.root, (n) => n.attrs.class === "needs-empty");
	assert.equal(empty.length, 1);
	assert.equal(pageText(empty[0]).trim(), "Nothing needs you right now.");
	assert.equal(findAll(empty[0], (n) => n.tag === "svg").length, 1, "the check icon");
});

const homeRow = (s: Shell): Any => findAll(s.root, (n) => n.tag === "a" && n.attrs.href === "#/" && pageText(n).trim().startsWith("Home"))[0];
const homeCount = (s: Shell): string | null => { const n = findAll(homeRow(s), (x) => /^n\b/.test(x.attrs.class ?? ""))[0]; return n ? pageText(n).trim() : null; };

test("the sidebar's Home row counts the notices only, as many as the Notices group lists, and says so to a screen reader", async (t) => {
	const s = await shell(t);
	s.S.messages = [notice("d1"), notice("d2"), msg("m1"), msg("m2"), msg("m3"), failedNote("F1"), notice("build-B1", { about: "ops" })];
	s.S.approvals = [{ id: "a1", kind: "mcp", persona: "ops", server: "gh", tool: "create", asked: "x", asked_at: "2026-11-21T10:00:00" }];
	s.draw();
	assert.equal(homeRow(s).attrs["aria-label"], "Home, 2 notices");
	assert.equal(homeRow(s).attrs.title, "Home, 2 notices", "and a mouse can read it too");
	const head = findAll(s.root, (n) => n.tag === "button" && n.attrs.id === "dismiss-d1")[0].parentNode as Any;
	assert.equal(head.attrs.class, "head", "a row's Dismiss is on its head line, not a line of its own");
	assert.equal(homeCount(s), "2");
	assert.deepEqual(heads(s).filter((h) => h.startsWith("Notices")), ["Notices 2"], "the same number as the group's heading");
	assert.equal(findAll(s.root, (n) => n.tag === "nav")[0].kids[0], homeRow(s), "Home is the first row of the navigation");
	s.S.messages = [notice("d1")];
	s.draw();
	assert.equal(homeRow(s).attrs["aria-label"], "Home, 1 notice");
	s.S.messages = [msg("m1"), failedNote("F1")];
	s.draw();
	assert.equal(homeCount(s), null, "no notices, no count");
	assert.equal(homeRow(s).attrs["aria-label"], undefined, "and no label that says so");
});

test("the Home count follows a dismissal and the stream: a notice that arrives raises it, one read in another tab lowers it", async (t) => {
	const s = await shell(t);
	const { onEvent } = await mod("events");
	s.S.messages = [notice("d1"), notice("d2")];
	s.page.on("POST", /\/done$/, () => ({ ok: true }));
	s.page.on("GET", "/api/personas", () => ({ personas: [persona()], owner: { id: "alex", name: "Alex" } }));
	s.draw();
	assert.equal(homeCount(s), "2");
	await fire(byId(s, "dismiss-d1"), "click"); await settle();
	assert.equal(homeCount(s), "1", "a Dismiss lowers it at once");
	let server = [notice("d2"), notice("d3"), notice("d4")];
	s.page.on("GET", /^\/api\/messages/, () => ({ messages: server }));
	s.page.on("GET", "/api/surfaces", () => ({ surfaces: [] }));
	onEvent({ source: "bots", type: "message.created", persona: null, data: { id: "d3", from: "bots", to: "alex", kind: "notice" } });
	await s.timers.run(); await settle();
	assert.equal(homeCount(s), "3");
	server = [notice("d2")];
	onEvent({ source: "bots", type: "messages.read", persona: null, data: { count: 2 } });
	await s.timers.run(); await settle();
	assert.equal(homeCount(s), "1");
});

test("the page's files draw no inline style on home, and the Dismiss button never uses the disabled attribute", () => {
	const src = uiFile("js/home.js");
	assert.doesNotMatch(src, /style:/);
	assert.doesNotMatch(src, /disabled:/, "aria-disabled keeps the focus; disabled loses it");
});

test("a question on Home shows what it was made after, links to its message, and has no line repeating where to answer it", async (t) => {
	const s = await shell(t);
	const chat = await mod("chat");
	s.S.surfaces = [
		{ id: "s1", persona: "ops", kind: "choice", title: "Which day?", created: "2026-11-21T10:00:00", message: "M1", origin: { trusted: false, browsed: true, tainted: true, by: "chief" } },
		{ id: "s2", persona: "chief", kind: "form", title: "Dinner", created: "2026-11-21T09:00:00", message: "M2", origin: { trusted: true, browsed: false, tainted: false } },
	];
	s.draw();
	const rows = findAll(s.root, (n) => n.tag === "a" && n.attrs.class === "item" && /Which day|Dinner/.test(pageText(n)));
	assert.equal(rows.length, 2);
	assert.match(pageText(rows[0]), /Made in a run that read the web/);
	assert.match(pageText(rows[0]), /Made while working on\s+Chief’s message/);
	assert.doesNotMatch(pageText(rows[1]), /Made /, "a question from the owner's own run has no mark line");
	for (const r of rows) assert.doesNotMatch(pageText(r), /Answer in/);
	assert.equal(rows[0].attrs.href, "#/p/ops");
	fire(rows[0], "click");
	assert.equal(chat.takeScrollTarget(), "M1", "it opens the chat at that message");
	assert.equal(chat.takeScrollTarget(), null, "once");
});

test("the sidebar keeps a count on a persona while one of its questions is open, and does not count the question twice while its message is unread", async (t) => {
	const s = await shell(t);
	const badge = (id: string) => {
		const link = findAll(s.root, (n) => n.tag === "a" && n.attrs.href === "#/p/" + id)[0];
		return pageText(findAll(link, (n) => n.attrs.class === "unread")[0] ?? "").trim();
	};
	s.S.surfaces = [{ id: "s1", persona: "ops", kind: "choice", title: "Which day?", created: "2026-11-21T10:00:00", message: "M1", origin: {} }];
	s.S.personas = [persona({ unread: 0 }), persona({ id: "chief", name: "Chief", unread: 0 })];
	s.page.location.hash = "#/bots";
	s.draw();
	assert.equal(badge("ops"), "1", "the chat was opened, the question still waits");
	assert.equal(badge("chief"), "");
	s.S.personas = [persona({ unread: 3 }), persona({ id: "chief", name: "Chief", unread: 0 })];
	s.draw();
	assert.equal(badge("ops"), "3", "the unread count already holds its message");
	s.S.surfaces = [];
	s.S.personas = [persona({ unread: 0 }), persona({ id: "chief", name: "Chief" })];
	s.draw();
	assert.equal(badge("ops"), "");
});

test("a persona.md that does not load is on Home once: its row under To fix, not also the system's message under Messages", async (t) => {
	const s = await shell(t);
	s.S.errors = { ops: "bad front matter" };
	s.S.messages = [notice("load-ops-ab12", { about: "ops", body: "ops has an error in persona.md: bad front matter. It does not run until the file loads; its messages wait." }), msg("m1", { from: "chief" })];
	s.draw();
	assert.deepEqual(heads(s), ["To fix 1", "Messages 1"], "only chief's message is in Messages");
	assert.equal((s.text().match(/persona\.md has an error/g) ?? []).length, 1, "the To fix row says it");
	assert.doesNotMatch(s.text(), /It does not run until the file loads/, "and the system's message does not repeat it");
	// Fixed: the persona is out of the errors list, and the message (still unread) is a message about it again.
	s.S.errors = {};
	s.draw();
	assert.deepEqual(heads(s), ["Messages 2"]);
	// An ordinary notice about a persona that has an error is not that message.
	s.S.errors = { ops: "bad front matter" };
	s.S.messages = [notice("deploy-1", { about: "ops", body: "A build finished." })];
	s.draw();
	assert.deepEqual(heads(s), ["To fix 1", "Messages 1"]);
});

const limitCard = (run: string) => ({ id: "limit_" + run, kind: "limit", limit: "continue", persona: "ops", run, stopped: "timeout", summary: "ran out of time", asked_at: "2026-11-21T10:00:00" });

test("a thing shows once, where its action is: an approval's note is not also a message, a timed-out run with a Continue card is not also a failed run, and the model notice is not repeated under the banner", async (t) => {
	const s = await shell(t);
	s.S.approvals = [{ id: "about_X1", kind: "about", persona: "ops", line: "Alex lives in Berlin", reason: "he said so", asked_at: "2026-11-21T10:00:00" }, limitCard("R1")];
	s.S.messages = [notice("about-card-about_X1", { from: "bots", about: "ops", body: "ops asks to note a line about you" }), failedNote("R1"), failedNote("R2"), msg("m1")];
	s.S.runs = [run("R1", "timeout"), run("R2", "failed")];
	s.draw();
	assert.deepEqual(heads(s), ["Approvals 2", "Messages 1", "Failed runs 1"]);
	assert.doesNotMatch(s.text(), /asks to note a line about you/);
	assert.deepEqual(dismissIds(s), ["dismiss-run-failed-R2"], "R1 has its Continue card under Approvals");
	// Once the cards are answered, both notes are things to read again.
	s.S.approvals = [];
	s.draw();
	assert.deepEqual(heads(s), ["Messages 2", "Failed runs 2"]);
	// The banner says no model answers: the system's notice of it is not a second line about it.
	s.S.messages = [notice("model-none-1", { body: "No model is configured, so runs wait." })];
	s.S.status = { running: [], pending: [], model: "unreachable", model_configured: false, model_error: "no model configured: add a model block" };
	s.draw();
	assert.deepEqual(heads(s), [], "the banner alone");
	assert.equal(findAll(s.root, (n) => /^health( |$)/.test(n.attrs.class ?? "")).length, 1);
	assert.equal(homeCount(s), null, "and the sidebar does not count it either");
	s.S.status = { running: [], pending: [], model: "ok" };
	s.draw();
	assert.deepEqual(heads(s), ["Notices 1"], "the model is back or never was down: an unread notice is still a notice");
});

test("a message from a persona since removed is a Messages row with its own Dismiss, not a notice; the sidebar's Home count equals the Notices count", async (t) => {
	const s = await shell(t);
	s.page.on("POST", /\/done$/, () => ({ ok: true }));
	s.page.on("GET", /^\/api\//, () => everything);
	s.S.messages = [notice("deploy"), failedNote("G1", "gone"), msg("x", { from: "gone" })];
	s.draw();
	assert.deepEqual(heads(s), ["Messages 1", "Failed runs 1", "Notices 1"]);
	const messages = findAll(s.root, (n) => n.tag === "section")[0];
	assert.match(pageText(messages), /Hello x/);
	assert.ok(findAll(messages, (n) => n.tag === "button" && n.attrs.id === "dismiss-x").length === 1);
	assert.equal(homeCount(s), "1", "one notice, as the group says");
});

test("Failed runs: Dismiss all reads every one; a persona with more than two has one line that says how many and since when and opens its rows; its Dismiss reads only its own", async (t) => {
	const s = await shell(t);
	s.page.on("POST", /\/done$/, () => ({ ok: true }));
	s.page.on("GET", /^\/api\//, () => everything);
	s.S.messages = [...["A", "B", "C", "D", "E"].map((r, i) => failedNote(r, "ops", { created: "2026-11-21T09:0" + i + ":00" })), failedNote("X", "chief"), msg("m1")];
	s.S.runs = [];
	s.draw();
	assert.deepEqual(heads(s), ["Messages 1", "Failed runs 6"]);
	assert.deepEqual(dismissIds(s), ["dismiss-run-failed-X"], "chief's one failure has its row; ops' five are one line");
	const line = findAll(s.root, (n) => n.attrs.class === "item collapsed")[0];
	assert.match(pageText(line).replace(/\s+/g, " "), /Ops 5 failed runs since \d{1,2}:09? ?(AM|PM)?/i);
	assert.equal(byId(s, "failed-more-ops").attrs["aria-expanded"], "false");
	fire(byId(s, "failed-more-ops"), "click");
	assert.equal(byId(s, "failed-more-ops").attrs["aria-expanded"], "true", "the rows open under the line");
	assert.equal(s.active(), "failed-more-ops", "and the focus stays on the button that opened them");
	assert.equal(dismissIds(s).length, 6);
	fire(byId(s, "failed-more-ops"), "click");
	await fire(byId(s, "dismiss-failed-ops"), "click"); await settle();
	assert.deepEqual(doneCalls(s).map((c) => c.split("/")[3]), ["run-failed-A", "run-failed-B", "run-failed-C", "run-failed-D", "run-failed-E"], "five requests, chief's untouched");
	assert.deepEqual(heads(s), ["Messages 1", "Failed runs 1"]);
	s.S.messages.push(failedNote("Y", "chief"));
	s.draw();
	byId(s, "dismiss-failed--all").focus();
	await fire(byId(s, "dismiss-failed--all"), "click"); await settle();
	assert.equal(doneCalls(s).length, 7, "Dismiss all of the Failed runs reads both that were left");
	assert.deepEqual(heads(s), ["Messages 1"]);
	assert.equal(s.active(), "needs-h", "nothing left to press: the heading");
});

test("Dismiss all of one group does not block the other group's buttons, and a Notices Dismiss all does not touch the failed ones", async (t) => {
	const s = await shell(t);
	let release!: () => void;
	const gate = new Promise<void>((r) => { release = r; });
	s.page.on("POST", /\/done$/, async () => { await gate; return { ok: true }; });
	s.page.on("GET", /^\/api\//, () => everything);
	s.S.messages = [notice("n1"), notice("n2"), failedNote("F1"), failedNote("F2")];
	s.S.runs = [];
	s.draw();
	const pressing = fire(byId(s, "dismiss-all"), "click");
	await settle();
	assert.equal(byId(s, "dismiss-run-failed-F1").attrs["aria-disabled"], undefined, "a failed run's Dismiss is not marked busy");
	assert.equal(byId(s, "dismiss-n1").attrs["aria-disabled"], "true");
	release(); await pressing; await settle();
});

test("See the run: an unknown run's day comes from its ULID (when it started), not from when the failure was written", async (t) => {
	const s = await shell(t);
	const id = "01KA5Y0000" + "0".repeat(16);   // a start time encoded in the id
	const time = await mod("time");
	const day = time.ulidDay(id);
	assert.match(day, /^\d{4}-\d{2}-\d{2}$/);
	assert.equal(time.ulidDay("F1"), null, "an id that is not a ULID has no day");
	s.S.messages = [failedNote(id, "ops", { created: "2030-01-01T00:10:00" })];
	s.S.runs = [];
	s.draw();
	const href = findAll(s.root, (n) => n.tag === "a" && /^See the run/.test(pageText(n).trim()))[0].attrs.href;
	assert.equal(href, "#/runs/" + id + "/" + day);
});

test("Dismiss all of the Failed runs, with a persona's folded line among them, puts the focus on the heading, not on the folded line's button that went with them", async (t) => {
	const s = await shell(t);
	s.page.on("POST", /\/done$/, () => ({ ok: true }));
	s.page.on("GET", /^\/api\//, () => everything);
	s.S.messages = [...["A", "B", "C"].map((r) => failedNote(r, "ops")), failedNote("X", "chief")];
	s.S.runs = [];
	s.draw();
	assert.deepEqual(dismissIds(s), ["dismiss-run-failed-X"]);
	byId(s, "dismiss-failed--all").focus();
	await fire(byId(s, "dismiss-failed--all"), "click"); await settle();
	assert.deepEqual(heads(s), []);
	assert.equal(s.active(), "needs-h");
});

test("a failed run's row keeps the run id out of its sentence, and puts Dismiss and See the run on one line under the text", async (t) => {
	const s = await shell(t);
	s.S.messages = [failedNote("F1")];
	s.S.runs = [run("F1", "failed")];
	s.draw();
	const row = findAll(s.root, (n) => n.attrs.class === "item" && /failed/.test(pageText(n)))[0];
	assert.ok(!/\(run /.test(pageText(row)), "no run id in the row");
	assert.match(pageText(row), /ops's run failed \(turn_limit\)\./, "the sentence is whole");
	const actions = findAll(row, (n) => n.attrs.class === "actions")[0];
	assert.deepEqual(findAll(actions, (n) => n.tag === "button" || n.tag === "a").map((n) => pageText(n).trim()), ["Dismiss", "See the run"]);
	assert.equal(findAll(findAll(row, (n) => n.attrs.class === "head")[0], (n) => n.tag === "button").length, 0, "the head line holds no buttons");
});

test("a house nobody has written to and no run has happened in says what to do first by its own persona names, and the composer is for the example persona", async (t) => {
	const s = await shell(t);
	s.S.personas = [persona({ id: "admin", name: "Norman" }), persona({ id: "example", name: "Example" })];
	s.S.messages = [];
	s.S.runs = [];
	s.draw();
	const text = s.text().replace(/\s+/g, " ");
	assert.match(text, /Nothing needs you right now\./);
	assert.match(text, /To start, say hello to Example in the box above, or ask Norman for a new persona\./);
	const chosen = findAll(s.root, (n) => n.tag === "option" && "selected" in n.attrs && n.attrs.selected !== false).map((n) => n.attrs.value);
	assert.deepEqual(chosen, ["example"], "not admin, the first of the list");
});

test("the first-run line and the example preset are gone once the owner has written or a run has happened, and a house without them says nothing extra", async (t) => {
	for (const used of [{ messages: [msg("m1", { from: "alex", to: "example" })], runs: [] }, { messages: [], runs: [run("R1", "succeeded", { persona: "example" })] }]) {
		const s = await shell(t);
		s.S.personas = [persona({ id: "admin", name: "Norman" }), persona({ id: "example", name: "Example" })];
		Object.assign(s.S, used);
		s.draw();
		assert.doesNotMatch(s.text(), /To start/);
		const chosen = findAll(s.root, (n) => n.tag === "option" && "selected" in n.attrs && n.attrs.selected !== false).map((n) => n.attrs.value);
		assert.deepEqual(chosen, ["admin"]);
	}
	const s = await shell(t);
	s.S.personas = [persona({ id: "ops", name: "Ops" })];
	s.S.messages = [];
	s.S.runs = [];
	s.draw();
	assert.match(s.text(), /Nothing needs you right now\./);
	assert.doesNotMatch(s.text(), /To start/);
});

test("the first-run line is gone when the page loaded a run of another day, a run now going, or a persona that ran in the last hour, though today has none", async (t) => {
	for (const used of [{ dayRuns: [run("R1", "succeeded", { persona: "example" })] }, { status: { running: [{ persona: "example" }], pending: [] } }, { personasRan: true }]) {
		const s = await shell(t);
		s.S.personas = [persona({ id: "admin", name: "Norman" }), persona({ id: "example", name: "Example", ...(used.personasRan ? { runs_last_hour: 1 } : {}) })];
		s.S.messages = [];
		s.S.runs = [];
		if (used.dayRuns) s.S.dayRuns = used.dayRuns;
		if (used.status) s.S.status = used.status;
		s.draw();
		assert.doesNotMatch(s.text(), /To start/, JSON.stringify(used));
	}
});

test("a persona named all has a folded Dismiss whose id is not the Failed runs group's Dismiss all", async (t) => {
	const s = await shell(t);
	s.S.personas = [persona({ id: "all", name: "All" }), persona({ id: "chief", name: "Chief" })];
	s.S.messages = [...["A", "B", "C"].map((r) => failedNote(r, "all")), failedNote("X", "chief")];
	s.S.runs = [];
	s.draw();
	const ids = findAll(s.root, (n) => n.tag === "button" && typeof n.attrs.id === "string" && n.attrs.id.startsWith("dismiss")).map((n) => n.attrs.id);
	assert.deepEqual([...ids].sort(), ["dismiss-failed--all", "dismiss-failed-all", "dismiss-run-failed-X"], "three buttons, three ids");
	assert.equal(new Set(ids).size, ids.length);
});

test("a folded Dismiss that fails in part leaves two rows or fewer, and its reason is still shown under them", async (t) => {
	const s = await shell(t);
	s.S.messages = ["A", "B", "C"].map((r) => failedNote(r, "ops"));
	s.S.runs = [];
	s.page.on("POST", /\/done$/, (c) => (c.path.includes("run-failed-C") ? Promise.reject(Object.assign(new Error("the disk is full"), { status: 500 })) : { ok: true }));
	s.page.on("GET", /^\/api\//, () => everything);
	s.draw();
	await fire(byId(s, "dismiss-failed-ops"), "click"); await settle();
	assert.equal(findAll(s.root, (n) => n.attrs.class === "item collapsed").length, 0, "one row is left, so the folded line is gone");
	assert.match(s.text(), /Could not dismiss 1 of 3: the disk is full/);
});

test("a refusal told for a persona's folded line is forgotten once those rows are gone: a later failure of that persona does not show it", async (t) => {
	const s = await shell(t);
	s.S.messages = ["A", "B", "C"].map((r) => failedNote(r, "ops"));
	s.S.runs = [];
	s.page.on("POST", /\/done$/, (c) => (c.path.includes("run-failed-C") ? Promise.reject(Object.assign(new Error("the disk is full"), { status: 500 })) : { ok: true }));
	s.page.on("GET", /^\/api\//, () => everything);
	s.draw();
	await fire(byId(s, "dismiss-failed-ops"), "click"); await settle();
	assert.match(s.text(), /Could not dismiss 1 of 3: the disk is full/);
	// The row that was left is read elsewhere: nothing of that persona is on the page.
	s.S.messages = [];
	s.draw();
	assert.doesNotMatch(s.text(), /Could not dismiss/);
	// Three new failures of the same persona are new rows, and the old refusal does not belong to them.
	s.S.messages = ["D", "E", "F"].map((r) => failedNote(r, "ops"));
	s.draw();
	assert.doesNotMatch(s.text(), /Could not dismiss/, "the refusal of earlier rows is not carried to new ones");
});

test("a failure whose Continue card hides it does not count as left in the group: the focus never goes to the group's Dismiss all once it is gone", async (t) => {
	const s = await shell(t);
	s.S.personas = [persona(), persona({ id: "chief", name: "Chief" }), persona({ id: "zed", name: "Zed" })];
	s.S.messages = [failedNote("A", "ops"), failedNote("B", "chief"), failedNote("H", "zed")];
	s.S.approvals = [{ ...limitCard("H"), persona: "zed" }];
	s.S.runs = [];
	const gates: Record<string, () => void> = {};
	s.page.on("POST", /\/done$/, (c) => (c.path.includes("run-failed-B") ? new Promise((r) => { gates.b = () => r({ ok: true }); }) : { ok: true }));
	s.page.on("GET", /^\/api\//, () => everything);
	s.draw();
	assert.ok(byId(s, "dismiss-failed--all"), "two visible failures: the group has a Dismiss all");
	const pb = fire(byId(s, "dismiss-run-failed-B"), "click");
	await settle();
	byId(s, "dismiss-run-failed-A").focus();
	await fire(byId(s, "dismiss-run-failed-A"), "click"); await settle();
	assert.equal(byId(s, "dismiss-failed--all"), undefined, "one visible failure is left, in flight: no Dismiss all");
	assert.equal(s.active(), "needs-h", "the focus goes to the heading, not to a button that is not drawn");
	gates.b(); await pb; await settle();
});

test("the Bots place lists every bot with its state, description and unread count; the rail marks it, also from a bot's chat", async (t) => {
	const s = await shell(t);
	s.S.personas = [persona({ unread: 2, description: "Runs the house." }), persona({ id: "chief", name: "Chief", unread: 0 })];
	s.page.location.hash = "#/bots";
	s.draw();
	const rows = findAll(s.root.querySelector("main.bots .list")!, (n) => n.tag === "a");
	assert.deepEqual(rows.map((a) => a.attrs.href), ["#/p/ops", "#/p/chief"]);
	assert.match(pageText(rows[0]), /Runs the house\./);
	assert.match(pageText(rows[0]), /2/);
	const railBots = () => findAll(s.root.querySelector(".rail")!, (n) => n.tag === "a" && n.attrs.href === "#/bots")[0];
	assert.equal(railBots().attrs["aria-current"], "page");
	assert.equal(railBots().attrs["aria-label"], "Bots, 2 unread messages");
	const pane = s.root.querySelector(".side .pane");
	assert.ok(pane, "the pane lists the bots before one is picked");
	assert.deepEqual(findAll(pane!, (n) => n.tag === "a" && String(n.attrs.href).startsWith("#/p/")).map((a) => a.attrs.href), ["#/p/ops", "#/p/chief"]);
	assert.ok(s.root.querySelector("main.bots .bots-pick"), "the page asks to pick one; the list under it is for a phone");
	s.page.on("POST", "/api/personas/chief/read", () => ({}));
	s.page.location.hash = "#/p/chief";
	s.draw();
	assert.equal(railBots().attrs["aria-current"], "page", "a bot's chat is in the Bots place");
});

test("Activity: the pane lists its kinds with counts, and a kind filters the page; an unknown kind is All", async (t) => {
	const s = await shell(t);
	s.S.feed = [
		msg("m1"),
		{ id: "sk1", kind: "skill", persona: "ops", action: "updated", name: "triage", diff: "+a\n", created: "2026-11-21T11:00:00" },
		{ id: "tl1", kind: "tools", persona: "ops", tool: "oc", label: "Web reading", action: "on", created: "2026-11-21T12:00:00" },
		{ id: "gr1", kind: "grant", persona: "ops", grant: "grant_1", server: "gmail", tool: "GMAIL_BATCH_MODIFY_MESSAGES", run: "r1", args: '{"addLabelIds":["Later"]}', use: "use_01J00000000000000000000000", undo: "can", created: "2026-11-21T13:00:00" },
	];
	const items = () => findAll(s.root.querySelector("main.feed-page .list") ?? s.root, (n) => n.attrs.class === "item").length;
	s.page.location.hash = "#/feed";
	s.draw();
	const pane = s.root.querySelector(".side .pane");
	assert.ok(pane, "Activity has a pane");
	const kinds = findAll(pane!.querySelector("nav")!, (n) => n.tag === "a");
	assert.deepEqual(kinds.map((a) => pageText(a).replace(/\s+/g, " ").trim()), ["All 4", "Messages 1", "Skills 1", "Memory", "Tools 1", "Allowed 1"]);
	assert.equal(kinds[0].attrs["aria-current"], "page");
	assert.equal(items(), 4);
	s.page.location.hash = "#/feed/grant";
	s.draw();
	assert.equal(items(), 1, "Allowed shows only the call a grant let through");
	assert.match(pageText(s.root.querySelector("main.feed-page")!), /Ops\s+ran\s+gmail\/GMAIL_BATCH_MODIFY_MESSAGES\s+without asking/);
	assert.match(pageText(s.root.querySelector("main.feed-page")!), /What it ran with/);
	const undo = findAll(s.root.querySelector("main.feed-page")!, (n) => n.tag === "button" && pageText(n).trim() === "Undo");
	assert.equal(undo.length, 1, "a use whose call can be taken back offers Undo");
	s.page.on("POST", "/api/grants/uses/use_01J00000000000000000000000/undo", () => ({ ok: true }));
	fire(undo[0], "click", { currentTarget: { disabled: false } });
	for (let i = 0; i < 20 && !s.page.calls.some((c) => c.path.endsWith("/undo")); i++) await settle();
	assert.ok(s.page.calls.some((c) => c.method === "POST" && c.path === "/api/grants/uses/use_01J00000000000000000000000/undo"));
	s.page.location.hash = "#/feed/skill";
	s.draw();
	assert.equal(items(), 1, "Skills shows only the skill change");
	assert.equal(pageText(s.root.querySelector(".bar h1")!), "Skills");
	s.page.location.hash = "#/feed/memory";
	s.draw();
	assert.match(pageText(s.root.querySelector("main.feed-page")!), /No memory rewrites yet\./);
	s.page.location.hash = "#/feed/nope";
	s.draw();
	assert.equal(items(), 4, "an unknown kind shows everything");
});

test("Activity, Memory: a note a persona kept without asking shows its line with Undo, which takes it out", async (t) => {
	const s = await shell(t);
	s.S.feed = [{ id: "note_01J00000000000000000000003", kind: "memory", note: true, persona: "ops", line: "Ana prefers mornings", why: "untrusted", run: "r1", undo: "can", created: "2026-11-21T13:00:00" }];
	s.page.location.hash = "#/feed/memory";
	s.draw();
	const main = s.root.querySelector("main.feed-page")!;
	assert.match(pageText(main), /Ops\s+saved a note to its memory without asking[\s\S]*Ana prefers mornings/);
	assert.ok(findAll(main, (n) => n.tag === "a" && n.attrs.href === "#/p/ops/setup/knowledge").length, "it links to the switch that allowed it");
	s.page.on("POST", "/api/notes/note_01J00000000000000000000003/undo", () => ({ ok: true }));
	fire(findAll(main, (n) => n.tag === "button" && pageText(n).trim() === "Undo")[0], "click", { currentTarget: { disabled: false } });
	for (let i = 0; i < 20 && !s.page.calls.some((c) => c.path.endsWith("/undo")); i++) await settle();
	assert.ok(s.page.calls.some((c) => c.method === "POST" && c.path === "/api/notes/note_01J00000000000000000000003/undo"));
});

test("the search page has its own field, and an empty search asks nothing", async (t) => {
	const s = await shell(t);
	s.page.location.hash = "#/search";
	s.draw();
	const input = findAll(s.root.querySelector("main")!, (n) => n.tag === "input" && n.attrs.name === "q")[0];
	assert.ok(input, "the field");
	assert.equal(s.page.calls.filter((c) => c.path.startsWith("/api/search")).length, 0);
});
