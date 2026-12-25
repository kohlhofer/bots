// Home's Needs you and the Bots place over the real legacy controller and the React shell: its groups, what each says of why a row is there
// and how it leaves, the Dismiss that reads a notice or a failed run, the focus that follows it, the composer, and that leaving home reads
// nothing (ported from test/ui-home, ui-thread, ui-main, ui-markdown, ui-surface, ui-plugin-sections and state2-ui).
import { act } from "react";
import { fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import { persona, settle, shellPage, words } from "../test/page.ts";
import { homeUnread } from "./Home.tsx";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
type Page = Awaited<ReturnType<typeof shellPage>>;

const msg = (id: string, over: Record<string, Any> = {}) => ({ id, from: "ops", to: "alex", done: false, kind: "message", body: "Hello " + id, created: "2026-11-21T10:00:00", ...over });
const notice = (id: string, over: Record<string, Any> = {}) => msg(id, { from: "bots", kind: "notice", body: "Deployed " + id, ...over });
const failedNote = (run: string, who = "ops", over: Record<string, Any> = {}) => notice("run-failed-" + run, { about: who, body: `${who}'s run failed (turn_limit). (run ${run})`, ...over });
const run = (id: string, status: string, over: Record<string, Any> = {}) => ({ id, persona: "ops", status, started: "2026-11-21T09:00:00+01:00", triggers: [], consumed: [], ...over });
const limitCard = (r: string) => ({ id: "limit_" + r, kind: "limit", limit: "continue", persona: "ops", run: r, stopped: "timeout", summary: "ran out of time", asked_at: "2026-11-21T10:00:00" });

const heads = (s: Page) => [...s.root.querySelectorAll(".group-head > h3")].map(words);
const dismissIds = (s: Page) => [...s.root.querySelectorAll("button[data-dismiss]")].map((b) => b.id);
const byId = (s: Page, id: string) => s.root.querySelector(`[id="${id}"]`) as HTMLElement | null;
const doneCalls = (s: Page) => s.calls.filter((c) => /\/done$/.test(c.path)).map((c) => c.path);
const active = () => document.activeElement?.id;
const click = (el: Element | null | undefined) => act(() => { (el as HTMLElement).click(); });
/** A press and what it starts, run to the end: the old harness awaited the handler. */
const press = async (el: Element | null | undefined) => { await click(el); await settle(); };
const sections = (s: Page) => [...s.root.querySelectorAll("section.needs-group")];
const items = (el: Element) => [...el.querySelectorAll(".item")].filter((n) => n.className === "item");

/** Home with two personas, as the old home tests had it; what the page asks for answers with every list empty. */
async function home() {
	const s = await shellPage();
	s.S.personas = [persona(), persona({ id: "chief", name: "Chief" })];
	s.at("#/");
	return s;
}

describe("Needs you", () => {
	test("is in groups, Approvals, Questions, To fix, Messages, Failed runs, Notices (what only the owner can unblock first), each with its heading, its count and the line that says why its rows are there; an empty group is not drawn", async () => {
		const s = await home();
		s.S.messages = [msg("m1"), msg("m2", { from: "chief" }), notice("deploy"), failedNote("F1")];
		s.S.approvals = [{ id: "a1", kind: "mcp", persona: "ops", server: "gh", tool: "create", args: { t: 1 }, args_text: "{}", origin: { from: "alex", hop: 0, quote: "q" }, details: null, unknown: null, hash: "h1", asked: "x", asked_at: "2026-11-21T10:00:00" }];
		s.S.surfaces = [{ id: "s1", persona: "ops", kind: "choice", title: "Which day?", created: "2026-11-21T10:00:00" }];
		s.S.errors = { broken: "bad front matter" };
		s.S.runs = [run("F1", "failed")];
		await s.draw();
		expect(heads(s)).toEqual(["Approvals 1", "Questions 1", "To fix 1", "Messages 2", "Failed runs 1", "Notices 1"]);
		const secs = sections(s);
		expect(secs.length).toBe(6);
		for (const sec of secs) expect(sec.querySelectorAll(`h3[id="${sec.getAttribute("aria-labelledby")}"]`).length, "each section is labelled by its own heading").toBe(1);
		expect(secs.map((sec) => { const n = sec.querySelector(".group-note"); return n ? words(n) : null; })).toEqual([
			null, // Approvals: its heading and rows say it
			"They close when you answer, or after 7 days.",
			"Clears once it is fixed.",
			"Read when you open the chat.",
			"Runs that went wrong. Opening the chat or Dismiss clears them.",
			"From Bots itself. They stay until you dismiss them; dismissed ones stay in Activity.",
		]);
		s.S.approvals = []; s.S.surfaces = []; s.S.errors = {}; s.S.runs = [];
		await s.draw();
		expect(heads(s), "a group with nothing in it has no heading").toEqual(["Messages 2", "Failed runs 1", "Notices 1"]);
	});

	test("Messages keeps the five newest and the More unread line under its heading; notices and failure notices never take a slot", async () => {
		const s = await home();
		s.S.messages = [...Array.from({ length: 7 }, (_, i) => msg("o" + i)), msg("c1", { from: "chief" }), notice("d1"), notice("d2"), failedNote("F1")];
		await s.draw();
		expect(heads(s), "the count is the ones shown plus the rest").toEqual(["Messages 8", "Failed runs 1", "Notices 2"]);
		const messages = sections(s)[0];
		expect(words(messages)).toMatch(/More unread from\s+Ops \(2\)\s*,\s*Chief \(1\)/);
		expect(items(messages).length, "the five newest, then a line for the rest").toBe(5);
		expect(words(messages)).not.toMatch(/Deployed|run failed/);
	});

	test("home lists every notice about no persona and the five newest persona messages", () => {
		const unread = [
			...Array.from({ length: 4 }, (_, i) => ({ id: `ops${i}`, o: "ops" })),
			{ id: "deploy", o: null },
			...Array.from({ length: 3 }, (_, i) => ({ id: `chief${i}`, o: "chief" })),
			{ id: "model-down", o: null },
		];
		const { shown, rest } = homeUnread(unread as never, ((m: { o: string | null }) => m.o) as never);
		expect(shown.map((m: { id: string }) => m.id)).toEqual(["ops0", "ops1", "ops2", "ops3", "deploy", "chief0", "model-down"]);
		expect(rest).toEqual({ chief: 2 });
	});

	test("with nothing in any group home says Nothing needs you right now., with a check and no line under it", async () => {
		const s = await home();
		await s.draw();
		expect(heads(s)).toEqual([]);
		const empty = s.root.querySelectorAll(".needs-empty");
		expect(empty.length).toBe(1);
		expect(words(empty[0])).toBe("Nothing needs you right now.");
		expect(empty[0].querySelectorAll("svg").length, "the check icon").toBe(1);
	});

	test("a persona.md that does not load is on Home once: its row under To fix, not also the system's message under Messages", async () => {
		const s = await home();
		s.S.errors = { ops: "bad front matter" };
		s.S.messages = [notice("load-ops-ab12", { about: "ops", body: "ops has an error in persona.md: bad front matter. It does not run until the file loads; its messages wait." }), msg("m1", { from: "chief" })];
		await s.draw();
		expect(heads(s), "only chief's message is in Messages").toEqual(["To fix 1", "Messages 1"]);
		expect((s.text().match(/persona\.md has an error/g) ?? []).length, "the To fix row says it").toBe(1);
		expect(s.text()).not.toMatch(/It does not run until the file loads/);
		// Fixed: the persona is out of the errors list, and the message (still unread) is a message about it again.
		s.S.errors = {};
		await s.draw();
		expect(heads(s)).toEqual(["Messages 2"]);
		// An ordinary notice about a persona that has an error is not that message.
		s.S.errors = { ops: "bad front matter" };
		s.S.messages = [notice("deploy-1", { about: "ops", body: "A build finished." })];
		await s.draw();
		expect(heads(s)).toEqual(["To fix 1", "Messages 1"]);
	});

	test("a persona's answer in an agent's thread the owner has not joined is not on Home (the badge is the server's count, src/unread.ts); a notice of its daily digest links into the page", async () => {
		const s = await home();
		s.S.messages = [msg("m1", { agent_thread: "Claude Code", body: "It is four." }), notice("digest-day-2026-11-21", { body: "The day in the house, Nov 21.\n\n[Ops](#/p/ops)\n- Needs you: A card waits for your answer. [Approvals](#/approvals)" })];
		await s.draw();
		expect(heads(s)).toEqual(["Notices 1"]);
		const link = s.root.querySelector("section.needs-group a[href='#/approvals']");
		expect(link?.textContent).toBe("Approvals");
		expect(link?.getAttribute("target"), "a link into the page opens in place").toBe(null);
	});

	test("a build's notice stays an ordinary row under Messages", async () => {
		const s = await home();
		s.S.messages = [notice("build-B1", { about: "ops", body: "The build failed." })];
		await s.draw();
		expect(heads(s)).toEqual(["Messages 1"]);
		expect(dismissIds(s), "read in the chat, like any message about a persona").toEqual([]);
	});

	test("home lists the open surfaces from the files, once, and not as unread text", async () => {
		const s = await home();
		s.S.messages = [msg("q1", { kind: "question", surface: "s_1", body: "Which day works for the dentist? fallback text", surface_view: { id: "s_1", state: "open" } })];
		s.S.surfaces = [
			{ id: "s_1", persona: "ops", kind: "choice", title: "Which day works for the dentist?", created: "2026-11-21T18:00:00.000Z", expires: "2026-11-28T18:00:00.000Z" },
			{ id: "s_2", persona: "ops", kind: "form", title: "Dinner on Friday", created: "2026-11-21T18:01:00.000Z", expires: "x" },
		];
		await s.draw();
		const main = s.root.querySelector("main.home")!;
		const text = words(main);
		expect(text).toMatch(/asks you/);
		expect(text).toMatch(/has a form for you/);
		expect((text.match(/Which day works for the dentist\?/g) ?? []).length, "the title once: the unread fallback is not listed too").toBe(1);
		expect(text).not.toMatch(/fallback text/);
		expect(main.querySelectorAll('a[href="#/p/ops"]').length).toBeGreaterThanOrEqual(2);
		s.S.surfaces = [];
		await s.draw();
		expect(words(s.root.querySelector("main.home"))).not.toMatch(/asks you/);
	});

	test("a question on Home shows what it was made after, links to its message, and has no line repeating where to answer it", async () => {
		const s = await home();
		const chat = await s.mod("chat");
		s.S.surfaces = [
			{ id: "s1", persona: "ops", kind: "choice", title: "Which day?", created: "2026-11-21T10:00:00", message: "M1", origin: { trusted: false, browsed: true, tainted: true, by: "chief" } },
			{ id: "s2", persona: "chief", kind: "form", title: "Dinner", created: "2026-11-21T09:00:00", message: "M2", origin: { trusted: true, browsed: false, tainted: false } },
		];
		await s.draw();
		const rows = [...s.root.querySelectorAll("a.item")].filter((n) => /Which day|Dinner/.test(words(n)));
		expect(rows.length).toBe(2);
		expect(words(rows[0])).toMatch(/Made in a run that read the web/);
		expect(words(rows[0])).toMatch(/Made while working on\s+Chief’s message/);
		expect(words(rows[1]), "a question from the owner's own run has no mark line").not.toMatch(/Made /);
		for (const r of rows) expect(words(r)).not.toMatch(/Answer in/);
		expect(rows[0].getAttribute("href")).toBe("#/p/ops");
		// The link's own navigation is not what is tested: the press records where the chat opens.
		const stop = (e: Event) => e.preventDefault();
		s.root.addEventListener("click", stop, { capture: true });
		await click(rows[0]);
		s.root.removeEventListener("click", stop, { capture: true });
		expect(chat.takeScrollTarget(), "it opens the chat at that message").toBe("M1");
		expect(chat.takeScrollTarget(), "once").toBeNull();
	});
});

describe("Dismiss", () => {
	test("a notice's Dismiss posts /done once, the notice goes, the persona's message stays, and the persona badge is asked for again", async () => {
		const s = await home();
		s.S.messages = [notice("deploy"), msg("m1")];
		await s.draw();
		s.calls.length = 0;
		const btn = byId(s, "dismiss-deploy")!;
		expect(btn.getAttribute("aria-label")).toBe("Dismiss the notice: Deployed deploy");
		expect(dismissIds(s), "the persona's message has no Dismiss").toEqual(["dismiss-deploy"]);
		expect(s.calls.length, "showing it reads nothing").toBe(0);
		await press(btn);
		expect(doneCalls(s)).toEqual(["/api/messages/deploy/done"]);
		expect(s.S.messages[0].done).toBe(true);
		expect(s.S.messages[1].done).toBe(false);
		expect(heads(s), "the Notices group is gone with its last notice").toEqual(["Messages 1"]);
		// Messages and personas are reloaded a moment later, so the persona's badge follows.
		await act(async () => { await new Promise((r) => setTimeout(r, 450)); });
		await settle();
		expect(s.calls.some((c) => c.path === "/api/personas")).toBe(true);
		expect(doneCalls(s).length, "nothing is read twice").toBe(1);
	});

	test("a second press while the first is in flight does nothing, and the button stays on the page, marked aria-disabled, still holding the focus", async () => {
		const s = await home();
		s.S.messages = [notice("a"), notice("b")];
		let release!: () => void;
		const gate = new Promise<void>((r) => { release = r; });
		s.on("POST", /\/done$/, async () => { await gate; return { ok: true }; });
		await s.draw();
		byId(s, "dismiss-a")!.focus();
		await click(byId(s, "dismiss-a"));
		await settle();
		const now = byId(s, "dismiss-a")!;
		expect(now.getAttribute("aria-disabled")).toBe("true");
		expect(now.hasAttribute("disabled"), "not disabled: a browser would drop the focus from a disabled button").toBe(false);
		expect(words(now)).toBe("Dismissing…");
		expect(active(), "the focus is where it was while the request runs").toBe("dismiss-a");
		await click(now);
		await click(byId(s, "dismiss-all"));
		release();
		await settle();
		expect(doneCalls(s), "one request, not three").toEqual(["/api/messages/a/done"]);
	});

	test("Tab to a Dismiss and Enter: the focus moves to the next Dismiss, then back, then to the Needs you heading, and is never lost", async () => {
		const s = await home();
		s.S.messages = [notice("a"), notice("b"), failedNote("F1")];
		await s.draw();
		expect(dismissIds(s)).toEqual(["dismiss-run-failed-F1", "dismiss-a", "dismiss-b"]);
		byId(s, "dismiss-a")!.focus();
		await press(byId(s, "dismiss-a"));
		expect(active(), "the next Dismiss").toBe("dismiss-b");
		byId(s, "dismiss-b")!.focus();
		await press(byId(s, "dismiss-b"));
		expect(active(), "the one before when there is no next").toBe("dismiss-run-failed-F1");
		await press(byId(s, "dismiss-run-failed-F1"));
		expect(active(), "the heading when nothing is left to dismiss").toBe("needs-h");
		expect(s.text()).toMatch(/Nothing needs you right now\./);
	});

	test("a refused Dismiss keeps the row and says why, and the focus stays on its button; a notice read elsewhere meanwhile (404) goes", async () => {
		const s = await home();
		s.S.messages = [notice("a"), notice("b")];
		s.on("POST", /\/done$/, (c) => (c.path.includes("/a/") ? { status: 500, json: { error: "down" } } : { status: 404, json: { error: "no unread message b" } }));
		await s.draw();
		byId(s, "dismiss-a")!.focus();
		await press(byId(s, "dismiss-a"));
		expect(s.S.messages[0].done).toBe(false);
		expect(s.text()).toMatch(/Could not dismiss it: down/);
		expect([...s.root.querySelectorAll('[role="status"]')].filter((n) => /down/.test(words(n))).length).toBe(1);
		expect(active(), "the focus stays on the button that did not work").toBe("dismiss-a");
		await press(byId(s, "dismiss-b"));
		expect(s.S.messages[1].done, "a 404 is a notice that is already read").toBe(true);
		expect(byId(s, "dismiss-b")).toBeNull();
	});

	test("a notice is marked done only when the server took its Dismiss; one the server no longer has (404) goes too", async () => {
		const s = await home();
		s.S.personas = [persona()];
		s.S.messages = [{ id: "a", from: "bots", to: "alex", done: false, body: "A", created: "2026-11-13T10:00:00" }, { id: "b", from: "bots", to: "alex", done: false, body: "B", created: "2026-11-13T10:01:00" }];
		s.on("POST", /\/done$/, (c) => (c.path.includes("/a/") ? { status: 500, json: { error: "down" } } : c.path.includes("/c/") ? { status: 404, json: { error: "no unread message c" } } : {}));
		await s.draw();
		await press(byId(s, "dismiss-all"));
		expect(s.S.messages.map((m: { done: boolean }) => m.done)).toEqual([false, true]);
		expect(words(s.root.querySelector("main.home"))).toMatch(/Could not dismiss 1 of 2: down/);
		s.S.messages = [{ id: "c", from: "bots", to: "alex", done: false, body: "C", created: "2026-11-13T10:02:00" }];
		await s.draw();
		await press(byId(s, "dismiss-c"));
		expect(s.S.messages[0].done).toBe(true);
	});

	test("Dismiss all is offered for two or more notices, posts /done once for each, and says how many it could not", async () => {
		const s = await home();
		s.S.messages = [notice("a")];
		s.on("POST", /\/done$/, (c) => (c.path.includes("/b/") ? { status: 500, json: { error: "down" } } : { ok: true }));
		await s.draw();
		expect(byId(s, "dismiss-all"), "one notice has its own Dismiss").toBeNull();
		s.S.messages = [notice("a"), notice("b"), notice("c"), msg("m1")];
		await s.draw();
		const all = byId(s, "dismiss-all")!;
		expect(all.getAttribute("aria-label")).toBe("Dismiss all 3 notices");
		await press(all);
		expect(doneCalls(s)).toEqual(["/api/messages/a/done", "/api/messages/b/done", "/api/messages/c/done"]);
		expect(s.S.messages.map((m: Any) => m.done)).toEqual([true, false, true, false]);
		expect(s.text()).toMatch(/Could not dismiss 1 of 3: down/);
		expect(dismissIds(s), "the one that failed is still there with its Dismiss").toEqual(["dismiss-b"]);
	});

	test("Dismiss all that leaves one notice puts the focus on that notice's Dismiss: the Dismiss all button is gone, and the focus is never left on a node a render removed", async () => {
		const s = await home();
		s.S.messages = [notice("a"), notice("b"), notice("c")];
		s.on("POST", /\/done$/, (c) => (c.path.includes("/b/") ? { status: 500, json: { error: "down" } } : { ok: true }));
		await s.draw();
		byId(s, "dismiss-all")!.focus();
		await press(byId(s, "dismiss-all"));
		expect(byId(s, "dismiss-all")).toBeNull();
		expect(active(), "the first row that could not be dismissed holds the focus").toBe("dismiss-b");
		expect(document.activeElement!.isConnected).toBe(true);
	});

	test("two single Dismisses that finish out of order: the focus ends on a Dismiss that is still on the page", async () => {
		const s = await home();
		s.S.messages = [notice("a"), notice("b"), notice("c")];
		const gates: Record<string, () => void> = {};
		s.on("POST", /\/done$/, (c) => new Promise((r) => { gates[c.path.split("/")[3]] = () => r({ ok: true }); }));
		await s.draw();
		byId(s, "dismiss-a")!.focus();
		await click(byId(s, "dismiss-a"));
		await settle();
		await click(byId(s, "dismiss-b"));
		await settle();
		gates.b(); await settle();
		gates.a(); await settle();
		expect(dismissIds(s)).toEqual(["dismiss-c"]);
		expect(active(), "not the button of a row that has gone").toBe("dismiss-c");
	});

	test("leaving home reads nothing and home is still the same when the owner comes back", async () => {
		const s = await home();
		s.S.messages = [notice("deploy"), failedNote("F1"), msg("m1")];
		await s.draw();
		const before = heads(s);
		s.calls.length = 0;
		await s.go("#/feed/runs");
		await s.go("#/");
		expect(s.calls.filter((c) => c.method === "POST"), "no message was read by going away").toEqual([]);
		expect(s.S.messages.map((m: Any) => m.done)).toEqual([false, false, false]);
		expect(heads(s)).toEqual(before);
	});
});

describe("Failed runs", () => {
	test("a failed run is its failure notice: who, why in the words of the run's status, a link to the run and a Dismiss; two failures of one persona on one day are both listed, and neither is repeated under Messages", async () => {
		const s = await home();
		s.S.messages = [failedNote("F0"), failedNote("F1"), failedNote("T1", "chief"), failedNote("I1", "ops"), failedNote("U1", "ops", { created: "2026-11-20T23:30:00" }), msg("m1")];
		s.S.runs = [run("F0", "failed", { started: "2026-11-21T08:00:00+01:00" }), run("F1", "failed", { started: "2026-11-21T09:00:00+01:00" }),
			run("T1", "timeout", { persona: "chief" }), run("I1", "interrupted"), run("W1", "failed", { worker: { parent: "ops" } })];
		await s.draw();
		expect(heads(s)).toEqual(["Messages 1", "Failed runs 5"]);
		await click(byId(s, "failed-more-ops")); // four of ops: one line until it is opened
		const rows = items(sections(s)[1]);
		expect(rows.map((r) => words(r.querySelector(".why"))), "an unknown run is not described by a status nobody knows").toEqual(["run failed", "run failed", "run interrupted", "run did not succeed", "run timed out"]);
		const hrefs = rows.map((r) => [...r.querySelectorAll("a")].find((a) => /^See the run/.test(words(a)))!.getAttribute("href"));
		expect(hrefs, "the day is the run's, else the notice's own").toEqual(["#/runs/F0/2026-11-21", "#/runs/F1/2026-11-21", "#/runs/I1/2026-11-21", "#/runs/U1/2026-11-20", "#/runs/T1/2026-11-21"]);
		expect(words(rows[4])).toMatch(/Chief/);
		expect(words(rows[0]), "the notice's own words say what happened").toMatch(/ops's run failed \(turn_limit\)/);
		expect(words(sections(s)[0])).not.toMatch(/run failed/);
		expect([...s.root.querySelectorAll("button")].filter((b) => b.getAttribute("aria-label") === "Dismiss Ops: run failed").length).toBe(2);
	});

	test("a failed run's Dismiss posts /done for its notice, and the row goes; the run's record is not touched", async () => {
		const s = await home();
		s.S.messages = [failedNote("F1")];
		s.S.runs = [run("F1", "failed")];
		await s.draw();
		s.calls.length = 0;
		await press(byId(s, "dismiss-run-failed-F1"));
		expect(s.calls.filter((c) => c.method === "POST").map((c) => c.path), "the existing route, nothing new").toEqual(["/api/messages/run-failed-F1/done"]);
		expect(heads(s)).toEqual([]);
		expect(s.S.runs.length).toBe(1);
	});

	test("a failure read in the persona's chat leaves home, as it leaves the badge; a failure of a persona since removed is still a Failed runs row", async () => {
		const s = await home();
		s.S.messages = [failedNote("F0"), failedNote("F1"), failedNote("G1", "gone")];
		s.S.runs = [run("F0", "failed"), run("F1", "failed")];
		s.on("POST", "/api/personas/ops/read", () => ({ ok: true, unread: 0 }));
		await s.draw();
		expect(heads(s)).toEqual(["Failed runs 3"]);
		const { markPersonaRead } = await s.mod("data");
		await act(async () => { await markPersonaRead("ops"); });
		await s.draw();
		expect(heads(s), "both of ops's failures are read with its chat").toEqual(["Failed runs 1"]);
		expect(s.text()).toMatch(/gone/);
	});

	test("Dismiss all reads every one; a persona with more than two has one line that says how many and since when and opens its rows; its Dismiss reads only its own", async () => {
		const s = await home();
		s.S.messages = [...["A", "B", "C", "D", "E"].map((r, i) => failedNote(r, "ops", { created: "2026-11-21T09:0" + i + ":00" })), failedNote("X", "chief"), msg("m1")];
		s.S.runs = [];
		await s.draw();
		expect(heads(s)).toEqual(["Messages 1", "Failed runs 6"]);
		expect(dismissIds(s), "chief's one failure has its row; ops' five are one line").toEqual(["dismiss-run-failed-X"]);
		const line = s.root.querySelector(".item.collapsed")!;
		expect(words(line)).toMatch(/Ops 5 failed runs since \d{1,2}:09? ?(AM|PM)?/i);
		expect(byId(s, "failed-more-ops")!.getAttribute("aria-expanded")).toBe("false");
		await click(byId(s, "failed-more-ops"));
		expect(byId(s, "failed-more-ops")!.getAttribute("aria-expanded"), "the rows open under the line").toBe("true");
		expect(active(), "and the focus stays on the button that opened them").toBe("failed-more-ops");
		expect(dismissIds(s).length).toBe(6);
		await click(byId(s, "failed-more-ops"));
		await press(byId(s, "dismiss-failed-ops"));
		expect(doneCalls(s).map((c) => c.split("/")[3]), "five requests, chief's untouched").toEqual(["run-failed-A", "run-failed-B", "run-failed-C", "run-failed-D", "run-failed-E"]);
		expect(heads(s)).toEqual(["Messages 1", "Failed runs 1"]);
		s.S.messages.push(failedNote("Y", "chief"));
		await s.draw();
		byId(s, "dismiss-failed--all")!.focus();
		await press(byId(s, "dismiss-failed--all"));
		expect(doneCalls(s).length, "Dismiss all of the Failed runs reads both that were left").toBe(7);
		expect(heads(s)).toEqual(["Messages 1"]);
		expect(active(), "nothing left to press: the heading").toBe("needs-h");
	});

	test("Dismiss all of one group does not block the other group's buttons, and a Notices Dismiss all does not touch the failed ones", async () => {
		const s = await home();
		let release!: () => void;
		const gate = new Promise<void>((r) => { release = r; });
		s.on("POST", /\/done$/, async () => { await gate; return { ok: true }; });
		s.S.messages = [notice("n1"), notice("n2"), failedNote("F1"), failedNote("F2")];
		s.S.runs = [];
		await s.draw();
		await click(byId(s, "dismiss-all"));
		await settle();
		expect(byId(s, "dismiss-run-failed-F1")!.getAttribute("aria-disabled"), "a failed run's Dismiss is not marked busy").toBeNull();
		expect(byId(s, "dismiss-n1")!.getAttribute("aria-disabled")).toBe("true");
		release();
		await settle();
		expect(doneCalls(s)).toEqual(["/api/messages/n1/done", "/api/messages/n2/done"]);
	});

	test("See the run: an unknown run's day comes from its ULID (when it started), not from when the failure was written", async () => {
		const s = await home();
		const id = "01KA5Y0000" + "0".repeat(16); // a start time encoded in the id
		const time = await s.mod("time");
		const day = time.ulidDay(id);
		expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		expect(time.ulidDay("F1"), "an id that is not a ULID has no day").toBeNull();
		s.S.messages = [failedNote(id, "ops", { created: "2030-01-01T00:10:00" })];
		s.S.runs = [];
		await s.draw();
		const link = [...s.root.querySelectorAll("a")].find((a) => /^See the run/.test(words(a)))!;
		expect(link.getAttribute("href")).toBe("#/runs/" + id + "/" + day);
	});

	test("Dismiss all of the Failed runs, with a persona's folded line among them, puts the focus on the heading, not on the folded line's button that went with them", async () => {
		const s = await home();
		s.S.messages = [...["A", "B", "C"].map((r) => failedNote(r, "ops")), failedNote("X", "chief")];
		s.S.runs = [];
		await s.draw();
		expect(dismissIds(s)).toEqual(["dismiss-run-failed-X"]);
		byId(s, "dismiss-failed--all")!.focus();
		await press(byId(s, "dismiss-failed--all"));
		expect(heads(s)).toEqual([]);
		expect(active()).toBe("needs-h");
	});

	test("a failed run's row keeps the run id out of its sentence, and puts Dismiss and See the run on one line under the text", async () => {
		const s = await home();
		s.S.messages = [failedNote("F1")];
		s.S.runs = [run("F1", "failed")];
		await s.draw();
		const row = items(s.root.querySelector("main.home")!).find((n) => /failed/.test(words(n)))!;
		expect(words(row), "no run id in the row").not.toMatch(/\(run /);
		expect(words(row), "the sentence is whole").toMatch(/ops's run failed \(turn_limit\)\./);
		const actions = row.querySelector(".actions")!;
		expect([...actions.querySelectorAll("button, a")].map((n) => words(n))).toEqual(["Dismiss", "See the run"]);
		expect(row.querySelector(".head")!.querySelectorAll("button").length, "the head line holds no buttons").toBe(0);
	});

	test("a persona named all has a folded Dismiss whose id is not the Failed runs group's Dismiss all", async () => {
		const s = await home();
		s.S.personas = [persona({ id: "all", name: "All" }), persona({ id: "chief", name: "Chief" })];
		s.S.messages = [...["A", "B", "C"].map((r) => failedNote(r, "all")), failedNote("X", "chief")];
		s.S.runs = [];
		await s.draw();
		const ids = [...s.root.querySelectorAll("button")].map((b) => b.id).filter((id) => id.startsWith("dismiss"));
		expect([...ids].sort(), "three buttons, three ids").toEqual(["dismiss-failed--all", "dismiss-failed-all", "dismiss-run-failed-X"]);
		expect(new Set(ids).size).toBe(ids.length);
	});

	test("a folded Dismiss that fails in part leaves two rows or fewer, and its reason is still shown under them", async () => {
		const s = await home();
		s.S.messages = ["A", "B", "C"].map((r) => failedNote(r, "ops"));
		s.S.runs = [];
		s.on("POST", /\/done$/, (c) => (c.path.includes("run-failed-C") ? Promise.reject(Object.assign(new Error("the disk is full"), { status: 500 })) : { ok: true }));
		await s.draw();
		await press(byId(s, "dismiss-failed-ops"));
		expect(s.root.querySelectorAll(".item.collapsed").length, "one row is left, so the folded line is gone").toBe(0);
		expect(s.text()).toMatch(/Could not dismiss 1 of 3: the disk is full/);
	});

	test("a refusal told for a persona's folded line is forgotten once those rows are gone: a later failure of that persona does not show it", async () => {
		const s = await home();
		s.S.messages = ["A", "B", "C"].map((r) => failedNote(r, "ops"));
		s.S.runs = [];
		s.on("POST", /\/done$/, (c) => (c.path.includes("run-failed-C") ? Promise.reject(Object.assign(new Error("the disk is full"), { status: 500 })) : { ok: true }));
		await s.draw();
		await press(byId(s, "dismiss-failed-ops"));
		expect(s.text()).toMatch(/Could not dismiss 1 of 3: the disk is full/);
		// The row that was left is read elsewhere: nothing of that persona is on the page.
		s.S.messages = [];
		await s.draw();
		expect(s.text()).not.toMatch(/Could not dismiss/);
		// Three new failures of the same persona are new rows, and the old refusal does not belong to them.
		s.S.messages = ["D", "E", "F"].map((r) => failedNote(r, "ops"));
		await s.draw();
		expect(s.text(), "the refusal of earlier rows is not carried to new ones").not.toMatch(/Could not dismiss/);
	});

	test("a failure whose Continue card hides it does not count as left in the group: the focus never goes to the group's Dismiss all once it is gone", async () => {
		const s = await home();
		s.S.personas = [persona(), persona({ id: "chief", name: "Chief" }), persona({ id: "zed", name: "Zed" })];
		s.S.messages = [failedNote("A", "ops"), failedNote("B", "chief"), failedNote("H", "zed")];
		s.S.approvals = [{ ...limitCard("H"), persona: "zed" }];
		s.S.runs = [];
		const gates: Record<string, () => void> = {};
		s.on("POST", /\/done$/, (c) => (c.path.includes("run-failed-B") ? new Promise((r) => { gates.b = () => r({ ok: true }); }) : { ok: true }));
		await s.draw();
		expect(byId(s, "dismiss-failed--all"), "two visible failures: the group has a Dismiss all").not.toBeNull();
		await click(byId(s, "dismiss-run-failed-B"));
		await settle();
		byId(s, "dismiss-run-failed-A")!.focus();
		await press(byId(s, "dismiss-run-failed-A"));
		expect(byId(s, "dismiss-failed--all"), "one visible failure is left, in flight: no Dismiss all").toBeNull();
		expect(active(), "the focus goes to the heading, not to a button that is not drawn").toBe("needs-h");
		gates.b();
		await settle();
	});
});

describe("the first run", () => {
	test("a house nobody has written to and no run has happened in says what to do first by its own persona names, and the composer is for Anyone", async () => {
		const s = await home();
		s.S.personas = [persona({ id: "admin", name: "Norman" }), persona({ id: "example", name: "Example" })];
		s.S.messages = [];
		s.S.runs = [];
		await s.draw();
		const text = s.text().replace(/\s+/g, " ");
		expect(text).not.toMatch(/Nothing needs you/);
		expect(text).toMatch(/Make my first bot\s*Norman asks what you want help with/);
		expect(text).toMatch(/Say hello\s*Write to Example/);
		expect((s.root.querySelector('select[aria-label="Send to"]') as HTMLSelectElement).value, "Anyone, which is the example until the text says otherwise").toBe("*");
		await click([...s.root.querySelectorAll("button.starter")][0]);
		await settle();
		expect((s.root.querySelector('select[aria-label="Send to"]') as HTMLSelectElement).value, "a starter picks who it is for").toBe("admin");
		expect((s.root.querySelector(".composer.big textarea") as HTMLTextAreaElement).value).toMatch(/^I'm new here\./);
		expect(s.calls.filter((c) => c.method === "POST" && c.path === "/api/messages").length, "and sends nothing by itself").toBe(0);
	});

	test("with no model Home asks for one in place of the composer, with no banner and no all-clear; each choice opens the Model form on its provider", async () => {
		const s = await home();
		s.S.personas = [persona({ id: "admin", name: "Admin" }), persona({ id: "example", name: "Example" })];
		s.S.messages = [];
		s.S.runs = [];
		s.S.status = { running: [], pending: [], model: "unreachable", model_configured: false, model_error: "no model configured: choose one" };
		await s.draw();
		expect(s.text()).toMatch(/Choose how your bots think/);
		expect(s.text()).not.toMatch(/Nothing needs you|runs wait/);
		expect(s.root.querySelector(".composer.big")).toBeNull();
		const choices = [...s.root.querySelectorAll("a.starter")];
		expect(choices.map((c) => c.querySelector("b")!.textContent)).toEqual(["ChatGPT plan", "Claude", "On this computer", "Another service"]);
		expect(choices.every((c) => c.getAttribute("href") === "#/settings/model")).toBe(true);
	});

	test("the first-run line and the example preset are gone once the owner has written or a run has happened, and a house without them says nothing extra", async () => {
		for (const used of [{ messages: [msg("m1", { from: "alex", to: "example" })], runs: [] }, { messages: [], runs: [run("R1", "succeeded", { persona: "example" })] }]) {
			const s = await home();
			s.S.personas = [persona({ id: "admin", name: "Norman" }), persona({ id: "example", name: "Example" })];
			Object.assign(s.S, used);
			await s.draw();
			expect(s.text()).not.toMatch(/Make my first bot/);
			expect((s.root.querySelector('select[aria-label="Send to"]') as HTMLSelectElement).value, "Anyone, not the admin").toBe("*");
		}
		const s = await home();
		s.S.personas = [persona({ id: "ops", name: "Ops" })];
		s.S.messages = [];
		s.S.runs = [];
		await s.draw();
		expect(s.text()).toMatch(/Nothing needs you right now\./);
		expect(s.text()).not.toMatch(/Make my first bot/);
	});

	test("the first-run line is gone when the page loaded a run of another day, a run now going, or a persona that ran in the last hour, though today has none", async () => {
		for (const used of [{ dayRuns: [run("R1", "succeeded", { persona: "example" })] }, { status: { running: [{ persona: "example" }], pending: [], model: "ok" } }, { personasRan: true }] as Any[]) {
			const s = await home();
			s.S.personas = [persona({ id: "admin", name: "Norman" }), persona({ id: "example", name: "Example", ...(used.personasRan ? { runs_last_hour: 1 } : {}) })];
			s.S.messages = [];
			s.S.runs = [];
			if (used.dayRuns) s.S.dayRuns = used.dayRuns;
			if (used.status) s.S.status = used.status;
			await s.draw();
			expect(s.text(), JSON.stringify(used)).not.toMatch(/Make my first bot/);
		}
	});

	test("the page shows the owner as you by the id the server names, and greets by name only when there is one", async () => {
		const s = await home();
		const { who } = await s.mod("people");
		// The page's own copy of Home, over the state this page reads.
		const { greeting } = await import("./Home.tsx");
		s.S.personas = [persona({ id: "ops", name: "Ops Desk" })];
		s.S.owner = { id: "owner", name: "Sam" };
		expect(who("owner")).toBe("you");
		expect(who("alex"), "alex is no one in a new house").toBe("alex");
		expect(who("ops")).toBe("Ops Desk");
		expect(greeting()).toMatch(/^(Still up|Good (morning|afternoon|evening)), Sam$/);
		s.S.owner = { id: "owner", name: null };
		expect(greeting()).toMatch(/^(Still up|Good (morning|afternoon|evening))$/);
		s.S.owner = { id: "alex", name: "Alex" };
		expect(who("alex")).toBe("you");
	});
});

describe("the composer and a pass", () => {
	const real = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
	afterEach(() => { URL.createObjectURL = real.create; URL.revokeObjectURL = real.revoke; });

	test("the home page's send path includes its attachments, like the chat's, and goes to the conversation", async () => {
		URL.createObjectURL = () => "blob:x";
		URL.revokeObjectURL = () => {};
		const s = await shellPage();
		s.S.personas = [persona()];
		s.at("#/");
		const uploaded = ["work/a b.png", "work/notes.md"];
		let up = 0;
		s.on("POST", "/api/files", () => ({ path: uploaded[up++ % 2] }));
		s.on("POST", "/api/messages", () => ({ id: "m-" + up, from: "alex", to: "ops", body: "", created: "2026-11-21T10:00:00" }));
		const send = async (text: string, files: File[]) => {
			s.at("#/");
			await s.draw();
			const box = s.root.querySelector(".composer.big")!;
			if (files.length) await act(() => { fireEvent.change(box.querySelector('input[type="file"]')!, { target: { files } }); });
			await act(() => { fireEvent.change(box.querySelector("textarea")!, { target: { value: text } }); });
			await press(box.querySelector(".send"));
		};
		await send("look", [new File(["x"], "a b.png", { type: "image/png" }), new File(["y"], "notes.md", { type: "text/markdown" })]);
		const sent = () => s.calls.filter((c) => c.method === "POST" && c.path === "/api/messages").map((c) => c.body);
		expect(sent()[0].thread, "home sends no thread").toBeUndefined();
		expect(sent()[0], "the uploaded paths go to the message, in the order they were attached").toEqual({ to: "ops", text: "look", attachments: ["work/a b.png", "work/notes.md"] });
		expect(location.hash, "and the page goes to the conversation").toBe("#/p/ops");
		await send("plain", []);
		expect(sent()[1].attachments, "a message without files carries no attachments field").toBeUndefined();
	});

	test("a pass made from home stays there as Passed on until the owner leaves", async () => {
		const s = await home();
		const { passedHere } = await s.mod("messages");
		s.S.personas = [persona({ id: "chief", name: "Chief" }), persona({ id: "ops", name: "Ops" })];
		s.S.messages = [{ id: "p1", from: "chief", to: "alex", rerouted_from: "ops", done: false, body: "Please look", created: "2026-11-13T10:00:00" }];
		s.on("POST", "/api/messages/p1/pass", () => ({ ok: true }));
		await s.draw();
		const pass = [...s.root.querySelectorAll("button")].find((b) => words(b) === "Pass it on to Ops")!;
		await press(pass);
		expect(location.hash, "home is the route").toBe("#/");
		expect(passedHere.has("p1"), "a pass made from home is remembered there").toBe(true);
		await s.draw();
		expect(words(s.root.querySelector("main.home")), "it stays on home as Passed on, though it is done").toMatch(/Passed on to Ops/);
		passedHere.clear();
		await s.draw();
		expect(words(s.root.querySelector("main.home")), "once the owner leaves, it is gone").not.toMatch(/Passed on to Ops/);
	});
});

describe("a plugin's section on Home", () => {
	const PAGES = [
		{ plugin: "tasks", id: "board", label: "Board", module: "board.js", styles: [], place: "sidebar", alias: "board", icon: "board" },
		{ plugin: "tasks", id: "home", label: "Tasks", query: "home", styles: [], place: "home" },
		{ plugin: "tasks", id: "chat", label: "Open tasks", query: "chat", styles: [], place: "chat" },
	];
	const task = (id: string, state: string, over: Record<string, unknown> = {}) => ({ id, title: "Task " + id, state, assignee: "ops", creator: "alex", reviewer: null, message: null, question: null, ...over });
	async function withTasks(tasks: unknown[]) {
		const s = await shellPage();
		// The plugin's own view (plugins/tasks/views.ts), answered through the core's view route as the server checks it.
		const { homeView } = await import("../../plugins/tasks/views.ts");
		const { checkPluginView } = await import("../../src/block.ts");
		let reads = 0;
		s.on("GET", /^\/api\/plugins\/tasks\/views\/home/, () => (reads++, { view: checkPluginView(homeView({ tasks: () => tasks as Any, owner: "alex", name: (id) => (id === "ops" ? "Ops" : id) })) }));
		s.S.personas = [persona(), persona({ id: "news", name: "News" })];
		s.S.pages = PAGES;
		return { s, reads: () => reads, section: () => s.root.querySelector('section[aria-label="Tasks"]') };
	}

	test("Home shows the tasks waiting on you under the page's label, linked to the Board", async () => {
		const { s, reads, section } = await withTasks([task("a", "blocked", { question: "which repo?" }), task("b", "review", { reviewer: "alex", message: "m1" }), task("c", "running"), task("d", "review", { reviewer: "news", message: "m2" })]);
		await s.go("#/");
		await settle(6);
		expect(section(), s.text().slice(0, 400)).not.toBeNull();
		expect([...section()!.querySelectorAll("a.bk-list-title")].map((n) => n.getAttribute("href")), "only what waits on you").toEqual(["#/board/a", "#/board/b"]);
		expect(section()!.querySelectorAll(".bk-list li.with-who > span[aria-hidden]").length, "each with the persona it is with").toBeGreaterThan(0);
		expect(words(section())).toMatch(/Blocked: which repo\?/);
		expect(s.text(), "a section with something in it is something that needs you").not.toMatch(/Nothing needs you/);
		expect(reads(), "opening Home loads the section").toBeGreaterThanOrEqual(1);
	});

	test("with nothing waiting, Home draws no section for the plugin", async () => {
		const { s, section } = await withTasks([task("a", "ready")]);
		await s.go("#/");
		await settle(6);
		expect(section()).toBeNull();
		expect(s.text()).toMatch(/Nothing needs you right now/);
	});
});

describe("the Bots place", () => {
	test("lists every bot with its state, description and unread count, and asks to pick one", async () => {
		const s = await home();
		s.S.personas = [persona({ unread: 2, description: "Runs the house." }), persona({ id: "chief", name: "Chief", unread: 0 })];
		s.at("#/bots");
		await s.draw();
		const rows = [...s.root.querySelectorAll("main.bots .list a")];
		expect(rows.map((a) => a.getAttribute("href"))).toEqual(["#/p/ops", "#/p/chief"]);
		expect(words(rows[0])).toMatch(/Runs the house\./);
		expect(words(rows[0])).toMatch(/2/);
		expect(s.root.querySelector("main.bots .bots-pick"), "the page asks to pick one; the list under it is for a phone").not.toBeNull();
	});

	test("the pane keeps a count on a persona while one of its questions is open, and does not count the question twice while its message is unread", async () => {
		const s = await home();
		const badge = (id: string) => words(s.root.querySelector(`a[href="#/p/${id}"]`)?.querySelector(".unread"));
		s.S.surfaces = [{ id: "s1", persona: "ops", kind: "choice", title: "Which day?", created: "2026-11-21T10:00:00", message: "M1", origin: {} }];
		s.S.personas = [persona({ unread: 0 }), persona({ id: "chief", name: "Chief", unread: 0 })];
		s.at("#/bots");
		await s.draw();
		expect(badge("ops"), "the chat was opened, the question still waits").toBe("1");
		expect(badge("chief")).toBe("");
		s.S.personas = [persona({ unread: 3 }), persona({ id: "chief", name: "Chief", unread: 0 })];
		await s.draw();
		expect(badge("ops"), "the unread count already holds its message").toBe("3");
		s.S.surfaces = [];
		s.S.personas = [persona({ unread: 0 }), persona({ id: "chief", name: "Chief" })];
		await s.draw();
		expect(badge("ops")).toBe("");
	});
});

describe("the owner's pause", () => {
	test("Pause every bot sits at the foot and asks first; only Pause all in the dialog sends it", async () => {
		const s = await home();
		s.on("POST", "/api/pause", () => ({ ok: true }));
		await s.draw();
		const link = [...s.root.querySelectorAll(".pause-all button")];
		expect(link.map(words)).toEqual(["Pause every bot"]);
		await press(link[0]);
		expect(s.calls.some((c) => c.path === "/api/pause"), "nothing sent before the confirm").toBe(false);
		expect(words(document.querySelector(".dlg"))).toMatch(/Pause every bot\?/);
		await press(document.getElementById("dlg-go"));
		expect(s.calls.filter((c) => c.path === "/api/pause").map((c) => c.body)).toEqual([{ all: true }]);
	});

	test("paused, Home says so first with Resume all and hides Pause every bot; a bot paused alone is listed under Paused", async () => {
		const s = await home();
		s.on("POST", "/api/resume", () => ({ ok: true }));
		s.S.personas = [persona({ owner_paused: "2026-12-04T09:30:00+01:00" }), persona({ id: "chief", name: "Chief", next_fire: "2099-01-01T08:00:00Z" })];
		await s.draw();
		const h2 = [...s.root.querySelectorAll(".needs h2")].map(words);
		expect(h2).toContain("Paused");
		expect(h2, "chief still comes up").toContain("Coming up");
		expect(words(s.root.querySelector(".needs .list .item .name"))).toBeTruthy();
		expect(s.root.querySelector(".needs > .paused-note")).toBeNull();
		s.S.housePaused = "2026-12-04T09:30:00+01:00";
		await s.draw();
		expect(words(s.root.querySelector(".needs > .paused-note"))).toMatch(/^Every bot is paused/);
		expect(s.root.querySelector(".pause-all")).toBeNull();
		expect([...s.root.querySelectorAll(".needs h2")].map(words), "nothing comes up while all wait").not.toContain("Coming up");
		await press([...s.root.querySelectorAll(".paused-note button")].find((b) => words(b) === "Resume all"));
		expect(s.calls.filter((c) => c.path === "/api/resume").map((c) => c.body)).toEqual([{ all: true }]);
	});
});

describe("the failure mute on Home", () => {
	test("a muted bot is a Needs you row with how many runs failed and Unmute, which asks the server for it", async () => {
		const s = await home();
		s.on("POST", "/api/unmute", () => ({ ok: true }));
		s.S.personas = [persona({ muted: { at: "2026-12-04T09:30:00+01:00", runs: ["a", "b", "c", "d", "e"] } })];
		await s.draw();
		expect(heads(s)).toContain("Muted 1");
		const group = sections(s).find((g) => words(g.querySelector("h3")) === "Muted 1")!;
		expect(words(group)).toMatch(/5 failed runs in an hour\. Its schedule and jobs are skipped; your messages still run\./);
		await press([...group.querySelectorAll("button")].find((b) => words(b) === "Unmute"));
		expect(s.calls.filter((c) => c.path === "/api/unmute").map((c) => c.body)).toEqual([{ persona: "ops" }]);
	});
});

describe("the token caps on Home", () => {
	const line = (tokens: number, cap: number | null, level: string) => ({ tokens, cost: 0, cap, level });
	test("say nothing under 80%; near is a soft note, reached the warm one, each line linking where its cap is set", async () => {
		const s = await home();
		s.S.spend = { today: line(1000, 5_000_000, "ok"), month: line(1000, null, "ok") } as Any;
		await s.draw();
		expect(s.root.querySelector(".spend-note")).toBe(null);
		s.S.spend = { today: line(4_200_000, 5_000_000, "near"), month: line(4_200_000, null, "ok") } as Any;
		await s.draw();
		const near = s.root.querySelector(".spend-note")!;
		expect(near.className).toBe("spend-note");
		expect(words(near)).toMatch(/^The house is near its tokens for today: 4\.2M of 5M tokens/);
		expect(near.querySelector("a")!.getAttribute("href")).toBe("#/settings/general");
		s.S.personas = [persona({ spend: line(60_000, 50_000, "reached") }), persona({ id: "chief", name: "Chief" })];
		await s.draw();
		const reached = s.root.querySelector(".spend-note")!;
		expect(reached.className).toBe("spend-note reached");
		const links = [...reached.querySelectorAll("a")];
		expect(links.map(words)).toEqual(["The house is near its tokens for today: 4.2M of 5M tokens", "Ops used its tokens for today: 60k of 50k tokens"]);
		expect(links[1].getAttribute("href")).toBe("#/p/ops/setup");
		expect(words(reached)).toMatch(/Your own messages still run\.$/);
	});
});
