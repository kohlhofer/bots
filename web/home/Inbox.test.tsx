// Home as the one inbox: approvals, questions and stacks answered in place, the one count, reports gathered per bot, the digest and starter
// offers, "Anyone" as the default recipient, what did not run, and what a house without a model does not show.
import { act } from "react";
import { fireEvent } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import { LEGACY_OWNER } from "../../src/owner.ts";
import { checkChoice, expandChoice, type ChoiceSpec } from "../../src/surface.ts";
import { persona, settle, shellPage, words } from "../test/page.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
type Page = Awaited<ReturnType<typeof shellPage>>;

const OWNER = LEGACY_OWNER.id;
const msg = (id: string, over: Record<string, Any> = {}) => ({ id, from: "ops", to: OWNER, done: false, kind: "message", body: "Hello " + id, created: "2026-11-21T10:00:00", ...over });
const card = (n: number, over: Record<string, Any> = {}) => ({ kind: "mcp", id: "mcp_01J0000000000000000000000" + n, persona: "ops", run: "r" + n, asked: "Scheduled.", server: "gmail", tool: "label_mail", args: { id: "m" + n, label: "Later" }, args_text: "{}", origin: { from: "bots", hop: 0, quote: "q", via: "schedule" }, details: null, unknown: null, hash: "h" + n, asked_at: "2026-11-26T09:00:00", approved: false, ...over });
const press = async (el: Element | null | undefined) => { await act(async () => { (el as HTMLElement).click(); }); await settle(); };
const button = (el: Element | null | undefined, label: string) => [...(el?.querySelectorAll("button") ?? [])].find((b) => words(b) === label);
const main = (s: Page) => s.root.querySelector("main")!;
const posts = (s: Page) => s.calls.filter((c) => c.method === "POST");

async function home(over: Record<string, Any> = {}) {
	const s = await shellPage();
	s.S.personas = [persona(), persona({ id: "admin", name: "Admin", description: "Creates and changes the house's personas." }), persona({ id: "gardener", name: "Gardener", description: "Looks after the plants: when to water and prune." })];
	s.S.messages = [msg("old", { from: OWNER, to: "ops", done: true })];
	Object.assign(s.S, over);
	s.at("#/");
	await s.draw();
	return s;
}

describe("answered on Home", () => {
	test("an approval is its own card, folded, and Approve sends the hash of what is shown", async () => {
		const s = await home({ approvals: [card(1)] });
		const c = main(s).querySelector(".needs-group .ask")!;
		expect(c.classList.contains("open"), "folded, as on the Approvals page").toBe(false);
		await press([...c.querySelectorAll("button")].find((b) => /^(Run it|Approve)$/.test(words(b))));
		expect(posts(s).find((x) => x.path === "/api/approvals/mcp_01J00000000000000000000001")!.body).toEqual({ decision: "once", hash: "h1" });
	});

	test("the note that a call waits is no message row beside its card, nor after it is answered; how the call ended is", async () => {
		const note = (id: string, body: string) => msg(id, { from: "bots", kind: "notice", about: "ops", body });
		const s = await home({ approvals: [card(1)], messages: [note("card-" + card(1).id, "ops asks to run gmail/label_mail."), note("card-" + card(2).id, "ops asks to run gmail/label_mail."), note("card-end-" + card(2).id, "the call failed")] });
		expect(words(main(s))).not.toMatch(/asks to run/);
		expect(words(main(s))).toMatch(/the call failed/);
	});

	test("a question is drawn with its answers, and a press answers it; one whose message is not loaded links to the chat", async () => {
		const SID = "s_01JDZK8Q2M0000000000000000";
		const spec = checkChoice({ question: "Which day works?", options: ["Tuesday", "Wednesday"] }, LEGACY_OWNER) as ChoiceSpec;
		const view = { id: SID, persona: "ops", kind: "choice", rev: 1, state: "open", title: "Which day works?", created: "2026-11-21T18:00:00.000Z", expires: "2099-11-28T18:00:00.000Z", origin: { trusted: true, tainted: false, browsed: false }, a2ui: expandChoice(spec, SID), actions: [] };
		const row = { id: SID, persona: "ops", kind: "choice", title: "Which day works?", created: "2026-11-21T18:00:00.000Z", message: "q1" };
		const s = await home({ messages: [msg("q1", { kind: "question", surface: SID, surface_view: view })], surfaces: [row] });
		const q = main(s).querySelector(".item.asked");
		expect(button(q, "Tuesday"), "the answer is one press").toBeTruthy();
		await press(button(q, "Tuesday"));
		await vi.waitFor(() => expect(posts(s).some((c) => c.path === `/api/surfaces/${SID}/action`)).toBe(true), 8000);
		const bare = await home({ messages: [], surfaces: [row] });
		expect(main(bare).querySelector(".item.asked")).toBeNull();
		expect(words(main(bare))).toMatch(/Which day works\?/);
	});

	test("what waits is one number: Home, the tab's title; no other place in the rail has one, and Bots keeps a dot for what is unread", async () => {
		const s = await home({
			approvals: [card(1)], pages: [{ plugin: "tasks", id: "board", label: "Board", module: "b.js", styles: [], place: "sidebar", icon: "board", badge: 2 }, { plugin: "tasks", id: "home", label: "Tasks", query: "home", styles: [], place: "home" }],
			personas: [persona({ unread: 3 }), persona({ id: "chief" })],
		});
		const numbers = [...s.root.querySelectorAll(".rail a")].map((a) => [a.getAttribute("href"), words(a.querySelector(".n"))]).filter(([, n]) => n);
		expect(numbers).toEqual([["#/", "3"]]);
		expect(document.title).toBe("(3) Bots");
		expect(s.root.querySelector('.rail a[href="#/bots"] .n.dot')).not.toBeNull();
	});
});

describe("cards of one call", () => {
	test("are a stack: Approve all is there only once it is open, and sends each card's own hash", async () => {
		const s = await home({ approvals: [card(1), card(2, { tool: "send_mail" }), card(3)] });
		const stack = main(s).querySelector(".stack")!;
		expect(main(s).querySelectorAll(".stack").length).toBe(1);
		expect(words(stack)).toMatch(/2 waiting/);
		expect(stack.querySelectorAll(".ask").length, "nothing to approve on a closed stack").toBe(0);
		expect(button(stack, "Approve all 2")).toBeUndefined();
		await press(button(stack, "Show all 2"));
		expect(main(s).querySelectorAll(".stack .ask").length, "each is still its own card").toBe(2);
		await press(button(main(s).querySelector(".stack"), "Approve all 2"));
		expect(posts(s).map((c) => [c.path.slice(-1), c.body])).toEqual([["1", { decision: "once", hash: "h1" }], ["3", { decision: "once", hash: "h3" }]]);
	});

	test("a call approved three times offers Always allow, with only what was the same each time pinned; nothing is sent until the owner presses", async () => {
		const s = await home({ approvals: [card(1, { approved_before: { times: 3, same: ["label"] } })] });
		expect(words(main(s).querySelector(".allow-offer"))).toMatch(/You approved this call 3 times\./);
		await press(button(main(s), "Always allow it…"));
		expect(posts(s).length).toBe(0);
		const open = main(s).querySelector(".ask")!;
		expect(open.classList.contains("open")).toBe(true);
		await press(button(open, "Run it and always allow"));
		expect(posts(s)[0].body).toEqual({ decision: "once", hash: "h1", always: { keys: ["label"] } });
	});

	test("a call with no history offers nothing", async () => {
		const s = await home({ approvals: [card(1)] });
		expect(main(s).querySelector(".allow-offer")).toBeNull();
	});
});

describe("reports", () => {
	const reports = () => Array.from({ length: 4 }, (_, i) => msg("r" + i, { routine: true, body: "> [!note] Today\n> All fine " + i, created: "2026-11-21T1" + i + ":00:00" }));
	const settings = (field: object, over = {}) => ({ edit: { writable: true, staged: null, fields: { plugins: [{ plugin: "digest", fields: [{ id: "digest.daily", file: null, ...field }] }] }, ...over } });

	test("what a schedule sent is one line per bot, not a message each, with its words and no quote marks; Mark all read reads them", async () => {
		const s = await home({ messages: [...reports(), msg("m1"), msg("old", { from: OWNER, to: "ops", done: true })] });
		const sec = main(s).querySelector("section.needs-more")!;
		expect(sec.querySelectorAll("a.item").length).toBe(1);
		expect(words(sec)).toMatch(/Ops 4 reports/);
		expect(words(sec)).not.toMatch(/>|\[!/);
		expect(words(main(s))).toMatch(/Hello m1/);
		expect(words(main(s).querySelector(".needs-empty"))).toBe("Nothing needs you right now.");
		await press(button(sec, "Mark all read"));
		expect(s.calls.filter((c) => /\/done$/.test(c.path)).length).toBe(4);
	});

	test("the daily digest is offered once, when it is off and can be turned on here; the press stages it and opens Plugins", async () => {
		const s = await shellPage();
		s.on("GET", "/api/settings", () => settings({}));
		s.S.messages = reports();
		s.at("#/");
		await s.draw();
		await settle();
		await vi.waitFor(async () => { await settle(1); expect(button(main(s), "Add the daily digest")).toBeTruthy(); });
		const offer = button(main(s), "Add the daily digest");
		s.on("GET", "/api/settings", () => new Promise(() => {}));
		await press(offer);
		expect(posts(s)[0]).toMatchObject({ path: "/api/settings/change", body: { set: { "digest.daily": true } } });
		expect(location.hash).toBe("#/settings/plugins");
		expect(localStorage.getItem("bots.digest-offer")).not.toBeNull();
		for (const d of [settings({ file: true }), settings({}, { writable: false })]) {
			const off = await shellPage();
			off.on("GET", "/api/settings", () => d);
			off.S.messages = reports();
			off.at("#/");
			await off.draw();
			await settle();
			expect(button(main(off), "Add the daily digest")).toBeUndefined();
		}
	});
});

describe("the composer", () => {
	test("goes to Anyone by default, says to whom before it is sent, and sends it there", async () => {
		const s = await home();
		expect((s.root.querySelector('select[aria-label="Send to"]') as HTMLSelectElement).value).toBe("*");
		const ta = () => s.root.querySelector(".composer.big textarea") as HTMLTextAreaElement;
		await act(async () => { fireEvent.change(ta(), { target: { value: "When do I water the tomatoes?" } }); });
		expect(words(s.root.querySelector(".goes-to"))).toBe("Goes to Gardener");
		await act(async () => { fireEvent.keyDown(ta(), { key: "Enter" }); });
		await settle();
		expect(posts(s).find((c) => c.path === "/api/messages")!.body).toMatchObject({ to: "gardener", text: "When do I water the tomatoes?" });
	});
});

test("a starter bot is one press: its file goes through the import, which ends in a card", async () => {
	const s = await home({ messages: [], personas: [persona({ id: "admin", name: "Admin" }), persona({ id: "example", name: "Example" })] });
	s.on("POST", "/api/personas/import", () => ({ id: "prop_1", target: "dinner-planner" }));
	const starters = [...main(s).querySelectorAll(".starter-bots .starter")];
	expect(starters.length).toBe(4);
	await press(starters.find((b) => /Dinner planner/.test(words(b))));
	const sent = posts(s).find((c) => c.path === "/api/personas/import")!.body;
	expect(sent.name).toBe("dinner-planner");
	expect(new TextDecoder().decode(Uint8Array.from(atob(sent.files["persona.md"]), (c) => c.charCodeAt(0)))).toMatch(/^---\nname: Dinner planner\n/);
});

test("Did not run lists what a sleep passed over and nothing made up for, and is not there without it", async () => {
	const missed = (over: Record<string, Any> = {}) => ({ source: "owner", id: null, cron: "0 7 * * *", count: 1, last: new Date(Date.now() - 7_200_000).toISOString(), ran: null, at: new Date(Date.now() - 3_600_000).toISOString(), ...over });
	const s = await home({ personas: [persona({ missed_schedules: [missed({ count: 2 })] })] });
	expect(words(main(s))).toMatch(/Did not run.*Ops.*A schedule did not run 2 times/);
	const late = await home({ personas: [persona({ missed_schedules: [missed({ ran: new Date().toISOString() }), missed({ at: new Date(Date.now() - 3 * 86_400_000).toISOString() })] })] });
	expect(words(main(late)), "caught up on late, or days ago").not.toMatch(/Did not run/);
});

test("a newer release is one line that links to Settings, System", async () => {
	const s = await home({ status: { running: [], pending: [], model: "ok", update: { tag: "v9.9.9", url: "https://example.com" } } });
	expect([...main(s).querySelectorAll("a")].find((a) => /bots 9\.9\.9 is out/.test(words(a)))?.getAttribute("href")).toBe("#/settings/system");
	expect(words(main(await home()))).not.toMatch(/is out/);
});

test("without a model there is nothing to pause", async () => {
	const s = await home({ status: { running: [], pending: [], model: "unreachable", model_configured: false, model_error: "no model configured: x" } });
	expect(button(main(s), "Pause every bot")).toBeUndefined();
	expect(button(main(await home()), "Pause every bot")).toBeTruthy();
});
