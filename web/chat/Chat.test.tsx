// The chat over the real legacy controller: the thread, the bar, the goal, feedback, the working and Retry lines, the cards and the surfaces in it
// (ported from test/state-ui, state2-ui, ui-thread, ui-surface, ui-main, ui-approvals, ui-markdown, ui-review, ui-setup and ui-plugin-sections).
import { act, fireEvent } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import { LEGACY_OWNER } from "../../src/owner.ts";
import { checkChoice, expandChoice, type ChoiceSpec } from "../../src/surface.ts";
import { persona, settle, shellPage, words } from "../test/page.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
type Page = Awaited<ReturnType<typeof shellPage>>;

const click = (el: Element | null | undefined) => act(() => { (el as HTMLElement).click(); });
const buttons = (el: Element | null | undefined) => [...(el?.querySelectorAll("button") ?? [])];
const button = (el: Element | null | undefined, label: string) => buttons(el).find((b) => words(b) === label);
const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));

/** The chat of a persona, drawn: the page at #/p/<id> and one render, as the old tests' personaView(id) was. */
async function chat(id = "ops", s?: Page) {
	const page = s ?? (await shellPage());
	page.S.feedback = page.S.feedback ?? {};
	page.at("#/p/" + id);
	await page.draw();
	return page;
}
const main = (s: Page) => s.root.querySelector("main")!;
const bar = (s: Page) => s.root.querySelector(".bar")!;

describe("the goal", () => {
	test("the goal form keeps its text and rounds in the draft, under keys of its own, and shows them again", async () => {
		const s = await shellPage();
		s.S.personas = [persona(), persona({ id: "chief", name: "Chief" })];
		await chat("ops", s);
		await click(button(main(s), "Set a goal"));
		const ta = () => main(s).querySelector(".goal textarea") as HTMLTextAreaElement;
		const n = () => main(s).querySelector(".goal input") as HTMLInputElement;
		expect(ta().getAttribute("data-key")).toBe("goal:text:ops");
		expect(n().getAttribute("data-key")).toBe("goal:rounds:ops");
		fireEvent.change(ta(), { target: { value: "ship the thing" } });
		fireEvent.change(n(), { target: { value: "9" } });
		const { draft } = await s.mod("state");
		expect(draft["goal:text:ops"]).toBe("ship the thing");
		await s.draw();
		expect(ta().value).toBe("ship the thing");
		// Another persona's chat: its own form, empty, with the default rounds.
		await chat("chief", s);
		expect(main(s).querySelector(".goal textarea")).toBeNull();
		await click(button(main(s), "Set a goal"));
		expect(ta().value).toBe("");
		expect(n().value).toBe("5");
		// Back to the first: its form shows the draft again.
		await chat("ops", s);
		await click(button(main(s), "Set a goal"));
		expect(ta().value).toBe("ship the thing");
		expect(n().value).toBe("9");
	});

	test("a started goal and Cancel clear the drafts; a refused start keeps them", async () => {
		const s = await chat();
		const alerts: string[] = [];
		vi.stubGlobal("alert", (m: string) => { alerts.push(m); });
		const { draft } = await s.mod("state");
		let refuse = true;
		s.on("POST", /\/goal/, () => (refuse ? { status: 500, json: { error: "refused" } } : {}));
		await click(button(main(s), "Set a goal"));
		fireEvent.change(main(s).querySelector(".goal textarea")!, { target: { value: "x" } });
		fireEvent.change(main(s).querySelector(".goal input")!, { target: { value: "3" } });
		await click(button(main(s), "Start"));
		await settle();
		expect(alerts.length).toBe(1);
		expect(draft["goal:text:ops"]).toBe("x");
		refuse = false;
		await click(button(main(s), "Start"));
		await settle();
		expect({ ...draft }).toEqual({});
		await click(button(main(s), "Set a goal"));
		fireEvent.change(main(s).querySelector(".goal textarea")!, { target: { value: "y" } });
		fireEvent.change(main(s).querySelector(".goal input")!, { target: { value: "4" } });
		await click(button(main(s), "Cancel"));
		expect({ ...draft }).toEqual({});
	});

	test("a goal that opens by other means clears the open form, so its end does not bring the form back", async () => {
		const s = await chat();
		const form = () => main(s).querySelectorAll('[aria-label="Set a goal"]').length;
		const goal = (state: string) => { s.S.personas[0].goal = { state, round: 1, max_rounds: 3, text: "t" }; return s.draw(); };
		await click(button(main(s), "Set a goal"));
		expect(form()).toBe(1);
		await goal("active");
		expect(form()).toBe(0);
		await goal("done");
		expect(form()).toBe(0);
		await click(button(main(s), "Set a new goal"));
		expect(form()).toBe(1);
	});

	test("a refused goal action or feedback re-enables its button and carries on: the refresh still runs, and a failure draws nothing", async () => {
		const s = await chat();
		vi.stubGlobal("alert", () => {});
		s.S.personas[0].goal = { state: "paused", round: 1, max_rounds: 3, text: "t" };
		await s.draw();
		let release!: () => void;
		s.on("POST", /\/goal\/resume$/, () => new Promise((r) => { release = () => r({ status: 500, json: { error: "refused" } }); }));
		const judge = () => button(main(s), "Judge again")!;
		await click(judge());
		expect(judge().disabled).toBe(true);
		s.calls.length = 0;
		await act(async () => { release(); });
		await settle();
		expect(judge().disabled).toBe(false);
		await wait(450);
		await settle();
		expect(s.calls.some((c) => c.method === "GET" && c.path === "/api/personas")).toBe(true);
		// Feedback refused: the button works again and the reply is not marked. (The refresh above read the fake server's empty lists.)
		s.S.personas = [persona()];
		s.S.feedback.ops = [];
		s.S.messages = [{ id: "m", from: "ops", to: "alex", body: "Hi", kind: "message", created: "2026-11-13T10:00:00" }];
		await s.draw();
		s.on("POST", "/api/feedback", () => ({ status: 500, json: { error: "refused" } }));
		await click(button(main(s), "Good"));
		await settle();
		expect(button(main(s), "Good")!.disabled).toBe(false);
		expect(s.S.feedback.ops).toEqual([]);
		expect(words(main(s))).not.toMatch(/noted/);
	});
});

describe("the thread", () => {
	test("the verdict buttons wait for the persona's feedback list; a judged reply never shows them", async () => {
		const s = await shellPage();
		s.S.messages = [{ id: "m", from: "ops", to: "alex", body: "Hi", kind: "message", created: "2026-11-13T10:00:00" }];
		const actions = () => [...main(s).querySelectorAll(".actions")].find((n) => words(n).includes("Reply to this"));
		const labels = () => buttons(actions()).map(words);
		s.S.feedback = {};
		s.on("GET", /^\/api\/feedback/, () => new Promise(() => {})); // the list has not answered yet
		s.at("#/p/ops");
		await s.draw();
		expect(labels()).toEqual(["Reply to this"]);
		s.S.feedback = { ops: [] };
		await s.draw();
		expect(labels()).toEqual(["Reply to this", "Good", "Not right…"]);
		s.S.feedback = { ops: [{ message: "m", verdict: "good" }] };
		await s.draw();
		expect(labels()).toEqual(["Reply to this"]);
		expect(words(actions())).toMatch(/noted/);
	});

	test("the actions stay in the markup, so the tab order is unchanged", async () => {
		const s = await shellPage();
		s.S.feedback = { ops: [] };
		s.S.messages = [{ id: "m1", from: "ops", to: "alex", body: "Here you go", kind: "message", created: "2026-11-13T10:00:00" }];
		await chat("ops", s);
		const labels = buttons(main(s)).map(words);
		for (const label of ["Reply to this", "Good", "Not right…"]) expect(labels).toContain(label);
	});

	test("both chat directions render their bodies through markdown, a feedback note with its quote set off", async () => {
		const s = await shellPage();
		s.S.feedback = { ops: [] };
		s.S.messages = [
			{ id: "a", from: "alex", to: "ops", body: "**mine**", kind: "message", created: "2026-11-13T10:00:00" },
			{ id: "b", from: "ops", to: "alex", body: "**theirs**", kind: "message", created: "2026-11-13T10:01:00" },
			{ id: "c", from: "alex", to: "ops", body: "> what it said\n\nnote **x**", kind: "feedback", created: "2026-11-13T10:02:00" },
		];
		await chat("ops", s);
		const strong = (sel: string) => [...main(s).querySelectorAll(sel)].flatMap((b) => [...b.querySelectorAll("strong")]).map((x) => x.textContent);
		expect(strong(".bubble")).toEqual(["mine", "x"]);
		expect(main(s).querySelectorAll(".fbquote").length).toBe(1);
		expect(strong(".msg.them")).toEqual(["theirs"]);
	});

	test("another bot's message says which run read it and whether it answered; one no run took yet says nothing", async () => {
		const s = await shellPage();
		s.S.feedback = { chief: [] };
		s.S.personas = [persona({ id: "chief", name: "Chief" }), persona({ id: "knowledge", name: "Knowledge" })];
		s.S.messages = [
			{ id: "k1", from: "knowledge", to: "chief", body: "OWUI moved to 0.14.3", kind: "message", created: "2026-11-13T10:00:00" },
			{ id: "k2", from: "knowledge", to: "chief", body: "Another note", kind: "message", created: "2026-11-13T10:05:00" },
			{ id: "k3", from: "knowledge", to: "chief", body: "A third", kind: "message", created: "2026-11-13T10:06:00" },
			{ id: "c1", from: "chief", to: "knowledge", body: "Thanks", kind: "message", run: "R2", created: "2026-11-13T10:07:00" },
		];
		s.S.runs = [
			{ id: "R1", persona: "chief", status: "succeeded", triggers: ["message"], consumed: ["k1"], started: "2026-11-13T10:01:00" },
			{ id: "R2", persona: "chief", status: "succeeded", triggers: ["message"], consumed: ["k2"], started: "2026-11-13T10:06:30" },
		];
		await chat("chief", s);
		const lines = [...main(s).querySelectorAll(".msg.house .read-in")].map(words);
		expect(lines).toEqual(["Read in its run · no reply", "Read in its run"]);
		expect(main(s).querySelector('.read-in a[href*="R1"]')).not.toBeNull();
		s.S.runs = [{ id: "R3", persona: "chief", status: "running", triggers: ["message"], consumed: ["k3"], started: "2026-11-13T10:08:00" }];
		await s.draw();
		expect([...main(s).querySelectorAll(".msg.house .read-in")].map(words)).toEqual(["Reading it now"]);
		// A full page of newer messages: a reply could be past it, so the line does not claim there was none.
		const filler = Array.from({ length: 500 }, (_, i) => ({ id: "f" + i, from: "ops", to: "alex", body: "x", kind: "message", created: "2026-11-13T11:00:00" }));
		s.S.messages = [...filler.slice(0, 499), { id: "k1", from: "knowledge", to: "chief", body: "OWUI moved to 0.14.3", kind: "message", created: "2026-11-13T12:00:00" }];
		s.S.runs = [{ id: "R1", persona: "chief", status: "succeeded", triggers: ["message"], consumed: ["k1"], started: "2026-11-13T10:01:00" }];
		await s.draw();
		expect([...main(s).querySelectorAll(".msg.house .read-in")].map(words)).toEqual(["Read in its run"]);
	});

	test("a receipt of the persona's own change is one line with Undo; an undone one says so, and a plain notice keeps its look", async () => {
		const s = await shellPage();
		s.S.feedback = { ops: [] };
		s.S.messages = [
			{ id: "rcpt-skill_01J00000000000000000000007", from: "bots", to: "alex", about: "ops", kind: "notice", done: true, receipt: "skill_01J00000000000000000000007", receipt_undo: "can", body: "ops changed its skill digest.", created: "2026-11-13T10:00:00" },
			{ id: "rcpt-sched_01J00000000000000000000008", from: "bots", to: "alex", about: "ops", kind: "notice", done: true, receipt: "sched_01J00000000000000000000008", receipt_undo: "done", body: "ops removed its schedule weekly.", created: "2026-11-13T10:01:00" },
			{ id: "n1", from: "bots", to: "alex", about: "ops", kind: "notice", done: true, body: "Something else.", created: "2026-11-13T10:02:00" },
		];
		await chat("ops", s);
		const lines = [...main(s).querySelectorAll(".msg.sys .receipt")].map(words);
		expect(lines[0]).toMatch(/^ops changed its skill digest\. · .* Undo$/);
		expect(lines[1]).toMatch(/^ops removed its schedule weekly\. · .* Undone$/);
		expect(words(main(s))).toMatch(/Notice · .*Something else\./);
		s.on("POST", "/api/receipts/skill_01J00000000000000000000007/undo", () => ({ ok: true }));
		await click(button(main(s), "Undo"));
		await settle();
		expect(s.calls.some((c) => c.method === "POST" && c.path === "/api/receipts/skill_01J00000000000000000000007/undo")).toBe(true);
	});

	test("a weekly-review line reads its verdict from the scorecard and links the review run when today's records no longer hold it", async () => {
		const s = await shellPage();
		s.S.feedback = { ops: [] };
		s.S.messages = [{ id: "m9", from: "bots", to: "ops", kind: "reflect", created: "2026-11-09T09:00:00" }];
		s.S.outcomes.ops = [{ id: "outcome_m9", verdict: "worse", review: { run: "R9", date: "2026-11-09", status: "succeeded", reflect: { skills_saved: 1 } } }];
		await chat("ops", s);
		const link = main(s).querySelector('a[href="#/runs/R9/2026-11-09"]');
		expect(link).toBeTruthy();
		expect(words(link)).toBe("Weekly review: updated 1 skill");
		expect(words(main(s))).toMatch(/the week went worse/);
	});
});

describe("the bar and the run lines", () => {
	test("the bar links to Setup, and only to it", async () => {
		const s = await chat();
		expect([...bar(s).querySelectorAll('a[href="#/p/ops/setup"]')].map(words)).toEqual(["Setup"]);
	});

	test("Run now and Retry are off while the model does not answer, and say why on hover", async () => {
		const s = await shellPage();
		s.S.runs = [{ id: "R1", persona: "ops", status: "failed", triggers: ["alex"], consumed: [], started: "2026-11-24T10:00:00" }];
		const pick = async () => { await chat("ops", s); return { run: button(s.root, "Run now")!, retry: button(s.root, "Retry")! }; };
		const up = await pick();
		expect(up.run.disabled).toBe(false);
		expect(up.retry.disabled).toBe(false);
		s.S.status = { running: [], pending: [], model: "unreachable", model_configured: true, model_error: "the model's server is unreachable: ECONNREFUSED" };
		const down = await pick();
		for (const b of [down.run, down.retry]) {
			expect(b.disabled).toBe(true);
			expect(b.title).toMatch(/^Runs wait for the model, which is not answering\./);
		}
	});

	test("a persona waiting for an unreachable model says so in one phrase in its chat", async () => {
		const s = await shellPage();
		s.S.status = { running: [], pending: ["p"], model: "unreachable", model_configured: true, model_error: "the model's server refused the key (401): fix the key file or the account, then restart bots" };
		s.S.personas = [persona({ id: "p", pending: true })];
		await chat("p", s);
		const text = words(s.root.querySelector(".working"));
		expect(text).toMatch(/is waiting for the model \(model not ready\)\./);
		expect(text).not.toMatch(/answers again|runs wait/);
	});

	test("the chat's Retry line for a run that filled its context says so", async () => {
		const s = await shellPage();
		s.S.messages = [];
		const run = { id: "A", persona: "ops", status: "failed", started: "2026-11-20T09:00:00", triggers: ["alex"], consumed: [] };
		s.S.runs = [{ ...run, outcome: "context_full" }];
		await chat("ops", s);
		expect(words(main(s))).toMatch(/Last run filled its context · Retry/);
		s.S.runs = [{ ...run, outcome: "model_error" }];
		await s.draw();
		expect(words(main(s))).toMatch(/Last run failed · Retry/);
	});

	test("the line for a task's run that filled its context links the Board and offers no Retry; another run keeps it", async () => {
		const s = await shellPage();
		s.S.pages = [{ plugin: "tasks", id: "board", label: "Board", module: "board.js", styles: [], place: "sidebar", alias: "board" }];
		s.S.messages = [{ id: "m1", from: "bots", to: "ops", kind: "task", plugin: "tasks", data: { id: "T1", title: "Tidy", what: "task", verb: "working on" }, body: "work", created: "2026-11-20T09:00:00" }];
		const run = { id: "A", persona: "ops", status: "failed", outcome: "context_full", started: "2026-11-20T09:00:00", triggers: ["message"], consumed: ["m1"] };
		s.S.runs = [run];
		await chat("ops", s);
		expect(words(main(s))).toMatch(/Last run filled its context · See the task “Tidy” on the Board/);
		expect(words(main(s))).not.toMatch(/Retry/);
		expect(main(s).querySelectorAll('a[href="#/board/T1"]').length).toBeGreaterThanOrEqual(1);
		s.S.runs = [{ ...run, consumed: [], triggers: ["alex"] }];
		await s.draw();
		expect(words(main(s))).toMatch(/Last run filled its context · Retry/);
	});

	test("a run on a plugin's work links to the plugin's page at the task, its id encoded", async () => {
		const s = await shellPage();
		s.S.pages = [{ plugin: "tasks", id: "board", label: "Board", module: "board.js", styles: [], place: "sidebar", alias: "board" }];
		s.S.messages = [{ id: "m1", from: "bots", kind: "task", plugin: "tasks", data: { id: "t 1", title: "Weekly GA4 check", what: "task", verb: "working on" } }];
		s.S.personas = [persona({ running: true })];
		s.S.status = { running: [{ persona: "ops", run: "r1" }], pending: [], model: "ok" };
		s.S.runs = [{ id: "r1", persona: "ops", status: "running", started: "2026-11-13T10:00:00", triggers: ["message"], consumed: ["m1"] }];
		await chat("ops", s);
		const links = [...main(s).querySelectorAll('a[href="#/board/t%201"]')];
		expect(links.length).toBe(1);
		expect(links[0].textContent).toBe("the task “Weekly GA4 check”");
	});
});

describe("what other pages draw into the chat", () => {
	test("the chat shows its persona's cards, folded, and none with nothing waiting", async () => {
		const s = await shellPage();
		s.S.messages = [];
		const script = { kind: "limit", id: "s1", persona: "ops", limit: "hour", until: "2026-11-30T11:00:00Z", runs: 9, run: "r1", run_started: "2026-11-30T10:00:00Z", asked_at: "2026-11-30T10:00:00Z" };
		const other = { kind: "limit", id: "n1", persona: "chief", limit: "hour", until: "2026-11-30T11:00:00Z", runs: 9, run: "r2", run_started: "2026-11-30T10:00:00Z", asked_at: "2026-11-30T10:00:00Z" };
		s.S.approvals = [script, other];
		await chat("ops", s);
		const cards = main(s).querySelector(".chat-cards");
		expect(cards).toBeTruthy();
		expect(words(cards)).toMatch(/1 card waiting on you/);
		expect(words(cards)).toMatch(/Paused until/);
		const asks = cards!.querySelectorAll("article.ask");
		expect(asks.length).toBe(1);
		expect(asks[0].classList.contains("open"), "folded").toBe(false);
		expect(asks[0].textContent, "its answer is on it while folded").toContain("Keep going");
		s.S.approvals = [];
		await s.draw();
		expect(main(s).querySelectorAll(".chat-cards").length).toBe(0);
	});

	test("a persona's chat shows its open tasks, assigned or to review, and a persona with none shows no section", async () => {
		const s = await shellPage();
		const task = (id: string, state: string, over: Record<string, unknown> = {}) => ({ id, title: "Task " + id, state, assignee: "ops", creator: "alex", reviewer: null, message: null, question: null, ...over });
		const tasks = [task("a", "ready"), task("b", "done"), task("c", "review", { assignee: "news", reviewer: "ops" })];
		s.S.personas = [persona(), persona({ id: "news", name: "News" })];
		s.S.pages = [
			{ plugin: "tasks", id: "board", label: "Board", module: "board.js", styles: [], place: "sidebar", alias: "board", icon: "board" },
			{ plugin: "tasks", id: "home", label: "Tasks", query: "home", styles: [], place: "home" },
			{ plugin: "tasks", id: "chat", label: "Open tasks", query: "chat", styles: [], place: "chat" },
		];
		const { chatView } = await import("../../plugins/tasks/views.ts");
		const { checkPluginView } = await import("../../src/block.ts");
		s.on("GET", /^\/api\/plugins\/tasks\/views\/chat/, (c) => ({ view: checkPluginView(chatView({ tasks: () => tasks as Any, owner: "alex", name: (id) => id }, { persona: new URL(c.path, "http://x").searchParams.get("persona"), path: [], local: true, host: "" })) }));
		s.on("GET", /^\/api\/(personas\/[^/]+\/sessions|feedback|outcomes)/, () => ({ sessions: [], feedback: [], weeks: [] }));
		s.on("POST", /^\/api\/personas\/[^/]+\/read$/, () => ({ ok: true }));
		const section = () => s.root.querySelector('section[aria-label="Open tasks"]');
		await s.go("#/p/ops");
		await settle(6);
		expect(section()).toBeTruthy();
		expect([...section()!.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["#/board/a", "#/board/c"]);
		expect(words(section())).toMatch(/to review, in review/);
		await s.go("#/p/news");
		await settle(6);
		expect(section()).toBeTruthy();
		s.S.personas = [...s.S.personas, persona({ id: "idle", name: "Idle" })];
		await s.go("#/p/idle");
		await settle(6);
		expect(section()).toBeNull();
	});
});

describe("a question or form in the chat", () => {
	const SID = "s_01JDZK8Q2M0000000000000000";
	const choice = checkChoice({ question: "Which day works for the dentist?", options: ["Tuesday", "Wednesday", "x".repeat(80)] }, LEGACY_OWNER) as ChoiceSpec;
	const view = (over: Record<string, Any> = {}) => ({
		id: SID, persona: "ops", kind: "choice", rev: 1, state: "open", title: "t", created: "2026-11-21T18:00:00.000Z", expires: "2026-11-28T18:00:00.000Z",
		origin: { trusted: true, tainted: false, browsed: false }, a2ui: expandChoice(choice, SID), actions: [], ...over,
	});
	const msg = (v: Any, over: Record<string, Any> = {}) => ({ id: "01JDZK8Q2N0000000000000000", from: "ops", to: "alex", thread: "01JDZK8Q2N0000000000000000", hop: 1, created: "2026-11-21T18:00:02.000Z", kind: "question", surface: SID, body: "fallback text", done: false, surface_view: v, ...over });

	test("the chat draws a surface in place of the message text, skips the answer message, and shows the body when the surface cannot be drawn", async () => {
		const s = await shellPage();
		s.S.feedback = { ops: [] };
		s.S.messages = [msg(view()), { id: "ui-x", from: "bots", to: "ops", thread: "t", hop: 0, created: "2026-11-21T18:03:00.000Z", kind: "ui-action", body: "On your question “Which day works for the dentist?”, Alex pressed “Wednesday”.", done: false }];
		await chat("ops", s);
		let text = words(main(s));
		expect(text).not.toMatch(/made this/);
		expect(text).toMatch(/Goes to Ops as a message\./);
		expect(text).not.toMatch(/fallback text/);
		expect(text).not.toMatch(/pressed “Wednesday”/);
		s.S.messages = [msg({ ...view(), a2ui: { version: "1.0", createSurface: { components: [] } } })];
		await s.draw();
		text = words(main(s));
		expect(text).toMatch(/fallback text/);
		expect(text).not.toMatch(/made this|Goes to Ops/);
		s.S.messages = [msg(undefined, { surface_view: undefined })];
		await s.draw();
		expect(words(main(s))).toMatch(/fallback text/);
	});

	test("the chat shows the usual time row under a surface with no mark, and none when the mark's line carries the time", async () => {
		const s = await shellPage();
		s.S.feedback = { ops: [] };
		const whens = async (v: Any) => { s.S.messages = [msg(v)]; await chat("ops", s); return main(s).querySelectorAll(".when").length; };
		expect(await whens(view())).toBe(1);
		expect(await whens(view({ origin: { trusted: false, tainted: true, browsed: false } }))).toBe(0);
	});
});

describe("the owner's pause", () => {
	test("Pause in the bar asks the server for this persona alone; paused, the chat says so, Run now is off and Resume lifts it", async () => {
		const s = await shellPage();
		s.on("POST", "/api/pause", () => ({ ok: true }));
		s.on("POST", "/api/resume", () => ({ ok: true }));
		await chat("ops", s);
		expect(main(s).querySelector(".paused-note")).toBeNull();
		await click(button(bar(s), "Pause"));
		await settle();
		expect(s.calls.filter((c) => c.path === "/api/pause").map((c) => c.body)).toEqual([{ persona: "ops" }]);
		s.S.personas = [persona({ owner_paused: "2026-12-04T09:30:00+01:00" })];
		await chat("ops", s);
		expect(words(main(s).querySelector(".paused-note"))).toMatch(/^Ops is paused Since .+ Messages to it wait, and run when you resume\./);
		expect(button(bar(s), "Pause"), "no Pause while it is paused").toBeUndefined();
		expect(button(bar(s), "Run now")!.disabled).toBe(true);
		expect(button(bar(s), "Run now")!.title).toBe("It is paused; resume it first");
		expect(words(bar(s).querySelector(".state"))).toBe("paused by you");
		await click(button(main(s), "Resume"));
		await settle();
		expect(s.calls.filter((c) => c.path === "/api/resume").map((c) => c.body)).toEqual([{ persona: "ops" }]);
	});

	test("while every bot is paused the chat says it of the house and offers Resume all; the bot sleeps", async () => {
		const s = await shellPage();
		s.on("POST", "/api/resume", () => ({ ok: true }));
		s.S.housePaused = "2026-12-04T09:30:00+01:00";
		await chat("ops", s);
		const notes = [...main(s).querySelectorAll(".paused-note")].map(words);
		expect(notes.length).toBe(1);
		expect(notes[0]).toMatch(/^Every bot is paused/);
		expect(bar(s).querySelector(".bot.s-asleep"), "the face in the bar sleeps").not.toBeNull();
		await click(button(main(s), "Resume all"));
		await settle();
		expect(s.calls.filter((c) => c.path === "/api/resume").map((c) => c.body)).toEqual([{ all: true }]);
	});
});

describe("the failure mute and a stalled goal", () => {
	test("muted, the chat says why with Unmute, the state line names it, and Unmute asks the server for this persona", async () => {
		const s = await shellPage();
		s.on("POST", "/api/unmute", () => ({ ok: true }));
		s.S.personas = [persona({ muted: { at: "2026-12-04T09:30:00+01:00", runs: ["a", "b", "c", "d", "e"] } })];
		await chat("ops", s);
		const note = words(main(s).querySelector(".paused-note"));
		expect(note).toMatch(/^Ops is muted after 5 failures in an hour Since .+ Yours still run\./);
		expect(words(bar(s).querySelector(".state"))).toBe("muted after 5 failures in an hour");
		await click(button(main(s), "Unmute"));
		await settle();
		expect(s.calls.filter((c) => c.path === "/api/unmute").map((c) => c.body)).toEqual([{ persona: "ops" }]);
	});

	test("a stalled goal says why and offers Continue, which resumes it", async () => {
		const s = await shellPage();
		s.on("POST", /\/goal\/resume$/, () => ({ ok: true }));
		s.S.personas = [persona({ goal: { state: "stalled", round: 3, max_rounds: 5, text: "Find the numbers", stalled: "2 rounds in a row made no successful tool call", ended_at: "2026-12-04T09:30:00+01:00" } })];
		await chat("ops", s);
		const g = main(s).querySelector(".goal")!;
		expect(words(g)).toMatch(/Stalled/);
		expect(words(g)).toMatch(/Why it stopped: 2 rounds in a row made no successful tool call\. Continue gives it another round\./);
		await click(button(g, "Continue"));
		await settle();
		expect(s.calls.some((c) => c.path === "/api/personas/ops/goal/resume")).toBe(true);
	});
});

describe("reading a chat", () => {
	const unread = { id: "01JDZK8Q2N0000000000000001", from: "ops", to: "alex", thread: "01JDZK8Q2N0000000000000001", hop: 1, created: "2026-11-21T18:00:02.000Z", kind: "answer", body: "the report is done", done: false };

	test("a chat in a window without focus, or in a hidden tab, reads nothing; it reads when the owner comes back to it", async () => {
		const s = await shellPage();
		s.S.personas = [persona()];
		s.S.messages = [unread];
		const reads: string[] = [];
		s.on("POST", /^\/api\/personas\/[^/]+\/read$/, (c) => { reads.push(c.path); return { ok: true, unread: 0 }; });
		const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
		let shown: DocumentVisibilityState = "visible";
		const vis = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => shown);
		try {
			await chat("ops", s);
			await settle(4);
			expect(reads).toEqual([]);
			// In front again, but the tab hidden: still nothing.
			focus.mockReturnValue(true);
			shown = "hidden";
			await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
			await settle(4);
			expect(reads).toEqual([]);
			shown = "visible";
			await act(async () => { window.dispatchEvent(new Event("focus")); });
			await settle(4);
			expect(reads).toEqual(["/api/personas/ops/read"]);
		} finally {
			focus.mockRestore();
			vis.mockRestore();
		}
	});
});

describe("what is heard and measured", () => {
	test("a message that comes in while the chat is open is said politely, in words; what was there before is not", async () => {
		const s = await shellPage();
		const m = (id: string, body: string, created: string) => ({ id, from: "ops", to: LEGACY_OWNER.id, thread: "t", hop: 0, created, kind: "message", body, done: true });
		s.S.messages = [m("m1", "Old", "2026-11-21T10:00:00Z")];
		await chat("ops", s);
		const live = () => main(s).querySelector('[aria-live="polite"][role="log"]')!;
		expect(live().textContent).toBe("");
		s.S.messages = [m("m1", "Old", "2026-11-21T10:00:00Z"), m("m2", "> **Water** the plants\nand more", "2026-11-21T10:01:00Z")];
		await s.draw();
		await settle();
		expect(live().textContent).toBe("Ops: Water the plants");
	});

	test("how full the conversation is reads as a share of the chat's memory, with the numbers on hover", async () => {
		const s = await shellPage();
		s.S.personas = [persona({ session: { mode: "continuous", tokens: 9200, window: 131072, compact_at: 100000 } })];
		await chat("ops", s);
		const meter = s.root.querySelector(".meter")!;
		expect(words(meter)).toBe("chat memory: 7% full");
		expect(meter.querySelector("span")!.getAttribute("title")).toMatch(/9k of 131k tokens/);
	});
});

describe("a working persona", () => {
	test("moves in the sidebar only: the chat's bar shows its plain face, still, and the working line has a plain spinner", async () => {
		const s = await shellPage();
		s.S.personas = [persona({ running: true })];
		s.on("GET", /^\/api\/(personas\/[^/]+\/sessions|feedback|outcomes)/, () => ({ sessions: [], feedback: [], weeks: [] }));
		await chat("ops", s);
		await settle(4);
		const head = s.root.querySelector(".bar-who .bot")!;
		expect(head.classList.contains("s-awake"), "its plain face, not the working pose made to move").toBe(true);
		expect(head.classList.contains("live")).toBe(false);
		const line = s.root.querySelector(".working")!;
		expect(line.querySelector(".spin")).toBeTruthy();
		expect(line.querySelector(".bot")).toBeNull();
		expect(s.root.querySelector('.who[aria-label="Bots"] .bot.s-working.live'), "the sidebar's figure still moves").toBeTruthy();
	});
});
