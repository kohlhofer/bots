// The rail's places and the pane beside them, over the real legacy pages: the Home count against the Notices group it counts, the Bots place,
// Activity's and Settings' sections in the pane, and a plugin's sidebar page (ported from test/ui-home, ui-settings, ui-plugin-sections and ui-voice).
import { act } from "react";
import { describe, expect, test } from "vitest";
import { persona, settle, shellPage } from "../test/page.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
type Page = Awaited<ReturnType<typeof shellPage>>;

const msg = (id: string, over: Record<string, Any> = {}) => ({ id, from: "ops", to: "alex", done: false, kind: "message", body: "Hello " + id, created: "2026-11-21T10:00:00", ...over });
const notice = (id: string, over: Record<string, Any> = {}) => msg(id, { from: "bots", kind: "notice", body: "Deployed " + id, ...over });
const failedNote = (run: string, who = "ops", over: Record<string, Any> = {}) => notice("run-failed-" + run, { about: who, body: `${who}'s run failed (turn_limit). (run ${run})`, ...over });
const run = (id: string, status: string, over: Record<string, Any> = {}) => ({ id, persona: "ops", status, started: "2026-11-21T09:00:00+01:00", triggers: [], consumed: [], ...over });
const limitCard = (r: string) => ({ id: "limit_" + r, kind: "limit", limit: "continue", persona: "ops", run: r, stopped: "timeout", summary: "ran out of time", asked_at: "2026-11-21T10:00:00" });

// The text as the old harness read it: each text node apart, so a heading's words and its count read "Notices 2".
const words = (el: Element | null) => {
	if (!el) return "";
	const parts: string[] = [];
	const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
	while (walker.nextNode()) parts.push(walker.currentNode.nodeValue ?? "");
	return parts.join(" ").replace(/\s+/g, " ").trim();
};
const heads = (s: Page) => [...s.root.querySelectorAll(".group-head > h3")].map(words);
const dismissIds = (s: Page) => [...s.root.querySelectorAll("button[data-dismiss]")].map((b) => b.id);
const homeRow = (s: Page) => [...s.root.querySelectorAll('.rail a[href="#/"]')].find((a) => words(a).startsWith("Home"))!;
const homeCount = (s: Page) => { const n = homeRow(s).querySelector(".n"); return n ? words(n) : null; };
const click = (el: Element | null | undefined) => act(() => { (el as HTMLElement).click(); });

/** Home with two personas, as the old home tests had it. */
async function home() {
	const s = await shellPage();
	s.S.personas = [persona(), persona({ id: "chief", name: "Chief" })];
	s.at("#/");
	return s;
}

describe("the Home place counts the notices Home lists", () => {
	test("the sidebar's Home row counts what needs the owner, has a dot while only notices wait, and says both to a screen reader", async () => {
		const s = await home();
		s.S.messages = [notice("d1"), notice("d2"), msg("m1"), msg("m2"), msg("m3"), failedNote("F1"), notice("build-B1", { about: "ops" })];
		s.S.approvals = [{ id: "a1", kind: "mcp", persona: "ops", server: "gh", tool: "create", args: { t: 1 }, args_text: "{}", origin: { from: "alex", hop: 0, quote: "q" }, details: null, unknown: null, hash: "h1", asked: "x", asked_at: "2026-11-21T10:00:00" }];
		await s.draw();
		expect(homeRow(s).getAttribute("aria-label")).toBe("Home, 1 needs you, 2 notices");
		expect(homeRow(s).getAttribute("title")).toBe("Home, 1 needs you, 2 notices");
		expect(document.title, "the tab says the same number").toBe("(1) Bots");
		expect(s.root.querySelector("#dismiss-d1")!.parentElement!.className).toBe("head");
		expect(homeCount(s)).toBe("1");
		expect(heads(s).filter((h) => h.startsWith("Notices"))).toEqual(["Notices 2"]);
		expect(s.root.querySelector(".rail nav > a"), "the first place, after the selection pill").toBe(homeRow(s));
		s.S.messages = [notice("d1")];
		s.S.approvals = [];
		await s.draw();
		expect(homeRow(s).getAttribute("aria-label")).toBe("Home, 1 notice");
		expect(homeCount(s), "a dot, no number").toBe("");
		expect(document.title).toBe("Bots");
		s.S.messages = [msg("m1"), failedNote("F1")];
		await s.draw();
		expect(homeCount(s)).toBeNull();
		expect(homeRow(s).hasAttribute("aria-label")).toBe(false);
	});

	test("what Home says follows a dismissal and the stream: a notice that arrives adds to it, one read in another tab takes from it", async () => {
		const s = await home();
		const { onEvent } = await s.mod("events");
		s.S.messages = [notice("d1"), notice("d2")];
		s.on("POST", /\/done$/, () => ({ ok: true }));
		s.on("GET", "/api/personas", () => ({ personas: [persona()], owner: { id: "alex", name: "Alex" } }));
		await s.draw();
		expect(homeRow(s).getAttribute("aria-label")).toBe("Home, 2 notices");
		await click(s.root.querySelector("#dismiss-d1"));
		await settle();
		expect(homeRow(s).getAttribute("aria-label")).toBe("Home, 1 notice");
		let server = [notice("d2"), notice("d3"), notice("d4")];
		s.on("GET", /^\/api\/messages/, () => ({ messages: server }));
		s.on("GET", "/api/surfaces", () => ({ surfaces: [] }));
		const refresh = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 450)); }); await settle(); };
		await act(() => { onEvent({ source: "bots", type: "message.created", persona: null, data: { id: "d3", from: "bots", to: "alex", kind: "notice" } }); });
		await refresh();
		expect(homeRow(s).getAttribute("aria-label")).toBe("Home, 3 notices");
		server = [notice("d2")];
		await act(() => { onEvent({ source: "bots", type: "messages.read", persona: null, data: { count: 2 } }); });
		await refresh();
		expect(homeRow(s).getAttribute("aria-label")).toBe("Home, 1 notice");
	});

	test("a thing shows once, where its action is: an approval's note is not also a message, a timed-out run with a Continue card is not also a failed run, and the model notice is not repeated under the banner", async () => {
		const s = await home();
		s.S.approvals = [{ id: "about_X1", kind: "about", persona: "ops", line: "Alex lives in Berlin", reason: "he said so", origin: { from: "alex", hop: 0, quote: "q" }, asked_at: "2026-11-21T10:00:00" }, limitCard("R1")];
		s.S.messages = [notice("about-card-about_X1", { from: "bots", about: "ops", body: "ops asks to note a line about you" }), failedNote("R1"), failedNote("R2"), msg("m1")];
		s.S.runs = [run("R1", "timeout"), run("R2", "failed")];
		await s.draw();
		expect(heads(s)).toEqual(["Approvals 2", "Messages 1", "Failed runs 1"]);
		expect(s.text()).not.toMatch(/asks to note a line about you/);
		expect(dismissIds(s)).toEqual(["dismiss-run-failed-R2"]);
		s.S.approvals = [];
		await s.draw();
		expect(heads(s)).toEqual(["Messages 2", "Failed runs 2"]);
		s.S.messages = [notice("model-none-1", { body: "No model is configured, so runs wait." })];
		s.S.status = { running: [], pending: [], model: "unreachable", model_configured: false, model_error: "no model configured: add a model block" };
		await s.draw();
		expect(heads(s)).toEqual([]);
		expect([...s.root.querySelectorAll("*")].filter((n) => /^health( |$)/.test(n.getAttribute("class") ?? "")).length, "Home asks for the model itself, so no banner either").toBe(0);
		expect(s.text()).toMatch(/Choose how your bots think/);
		expect(homeCount(s)).toBeNull();
		s.S.status = { running: [], pending: [], model: "ok" };
		await s.draw();
		expect(heads(s)).toEqual(["Notices 1"]);
	});

	test("a message from a persona since removed is a Messages row with its own Dismiss, not a notice; the sidebar's Home row says as many notices as the group", async () => {
		const s = await home();
		s.S.messages = [notice("deploy"), failedNote("G1", "gone"), msg("x", { from: "gone" })];
		await s.draw();
		expect(heads(s)).toEqual(["Messages 1", "Failed runs 1", "Notices 1"]);
		const messages = s.root.querySelector("section")!;
		expect(messages.textContent).toMatch(/Hello x/);
		expect(messages.querySelectorAll("button#dismiss-x").length).toBe(1);
		expect(homeRow(s).getAttribute("aria-label")).toBe("Home, 1 notice");
	});
});

describe("the Bots place", () => {
	test("the rail marks it, with the unread count, also from a bot's chat; the pane lists the bots before one is picked", async () => {
		const s = await home();
		s.S.personas = [persona({ unread: 2, description: "Runs the house." }), persona({ id: "chief", name: "Chief", unread: 0 })];
		s.at("#/bots");
		await s.draw();
		const railBots = () => s.root.querySelector('.rail a[href="#/bots"]')!;
		expect(railBots().getAttribute("aria-current")).toBe("page");
		expect(railBots().getAttribute("aria-label")).toBe("Bots, 2 unread messages");
		const pane = s.root.querySelector(".side .pane")!;
		expect([...pane.querySelectorAll('a[href^="#/p/"]')].map((a) => a.getAttribute("href"))).toEqual(["#/p/ops", "#/p/chief"]);
		s.at("#/p/chief");
		await s.draw();
		expect(railBots().getAttribute("aria-current")).toBe("page");
	});
});

describe("Activity's pane", () => {
	test("the pane lists its kinds with counts, marks the open one, and an unknown kind is All", async () => {
		const s = await shellPage();
		s.S.feed = [
			msg("m1"),
			{ id: "sk1", kind: "skill", persona: "ops", action: "updated", name: "triage", diff: "+a\n", created: "2026-11-21T11:00:00" },
			{ id: "tl1", kind: "tools", persona: "ops", tool: "oc", label: "Web reading", action: "on", created: "2026-11-21T12:00:00" },
			{ id: "gr1", kind: "grant", persona: "ops", grant: "grant_1", server: "gmail", tool: "GMAIL_BATCH_MODIFY_MESSAGES", run: "r1", args: '{"addLabelIds":["Later"]}', use: "use_01J00000000000000000000000", undo: "can", created: "2026-11-21T13:00:00" },
		];
		s.on("GET", "/api/feed", () => ({ messages: s.S.feed })); // the page reads the feed when it opens
		const kinds = () => [...s.root.querySelector(".side .pane")!.querySelector("nav")!.querySelectorAll("a")];
		s.at("#/feed");
		await s.draw();
		expect(kinds().map(words)).toEqual(["All 4", "Messages 1", "Skills 1", "Memory", "Tools 1", "Allowed 1", "Runs"]);
		expect(kinds()[0].getAttribute("aria-current")).toBe("page");
		s.at("#/feed/grant");
		await s.draw();
		expect(kinds()[5].getAttribute("aria-current")).toBe("page");
		s.at("#/feed/nope");
		await s.draw();
		expect(kinds()[0].getAttribute("aria-current")).toBe("page");
	});

	test("Runs is a section of Activity set apart from the kinds: the old address lands there, All leaves runs out, a run keeps the pane", async () => {
		const s = await shellPage();
		s.S.feed = [msg("m1")];
		s.S.runs = [{ id: "r1", persona: "ops", status: "succeeded", started: new Date().toISOString(), duration_ms: 1000, triggers: ["cron"], consumed: [] }];
		s.on("GET", "/api/feed", () => ({ messages: s.S.feed }));
		s.S.tx = { run: s.S.runs[0], messages: [] };
		const pane = () => s.root.querySelector(".side .pane nav")!;
		const runsLink = () => pane().querySelector('a[href="#/feed/runs"]')!;
		s.at("#/runs");
		await s.draw();
		expect(location.hash, "the old address is replaced").toBe("#/feed/runs");
		expect(s.root.querySelector('.rail a[href="#/runs"]'), "Runs has no place of its own in the rail").toBeNull();
		expect(s.root.querySelector('.rail a[href="#/feed"]')!.getAttribute("aria-current")).toBe("page");
		expect(runsLink().getAttribute("aria-current")).toBe("page");
		expect(words(runsLink())).toBe("Runs 1");
		expect(words(pane().querySelector("#runs-apart")), "the pane says Runs works differently").toBe("By day, and not in All");
		expect(runsLink().previousElementSibling!.className, "a rule sets it apart from the kinds").toBe("nav-apart");
		expect(words(s.root.querySelector(".col .bar"))).toMatch(/1 run on this day\. Runs are not part of All/);
		s.at("#/feed");
		await s.draw();
		expect(words(pane().querySelector('a[href="#/feed"]')), "All counts the message, not the run").toBe("All 1");
		s.at("#/runs/r1");
		await s.draw();
		expect(runsLink().getAttribute("aria-current"), "a run's page keeps Activity's pane with Runs marked").toBe("page");
		expect(s.root.querySelector('.rail a[href="#/feed"]')!.getAttribute("aria-current")).toBe("page");
	});
});

const settingsData = {
	model: { configured: true, state: "ok", why: null, provider: "house", id: "qwen3-30b", base_url: "http://127.0.0.1:11434/v1", thinking: "off", context_window: 131072, max_tokens: 16384, images: false, key: { source: "file", file: "model_key", found: true }, run_stops_at_tokens: 81920, session_compact_tokens: 65536 },
	plugins: { key: "listed", items: [], missing: [] },
	computer: { sha: "7f9adf2e1c", house: "/Users/sam/Bots", secrets: { kind: "keychain" } },
};
const SECTIONS = [["#/settings", "General"], ["#/settings/model", "Model"], ["#/settings/plugins", "Plugins"], ["#/settings/apps", "MCP & APIs"], ["#/settings/about", "About you"], ["#/settings/review", "Review"], ["#/settings/system", "System"]];

describe("Settings in the rail and the pane", () => {
	async function settings() {
		const s = await shellPage();
		s.S.personas = [persona(), persona({ id: "news", name: "News" })];
		s.on("GET", "/api/settings", () => settingsData);
		return s;
	}

	test("the sidebar links to Settings, not to the pages that became its tabs, and the top bar says Settings on each tab", async () => {
		const s = await settings();
		s.at("#/");
		await s.draw();
		const links = [...s.root.querySelector(".side")!.querySelectorAll("a")].map((a) => [a.getAttribute("href"), words(a)]);
		const at = links.findIndex(([h]) => h === "#/settings");
		expect(at).toBeGreaterThan(0);
		expect(links[at][1]).toBe("Settings");
		for (const gone of ["#/apps", "#/about", "#/review"]) expect(links.some(([h]) => h === gone), gone).toBe(false);
		await s.go("#/settings");
		expect(words(s.root.querySelector(".top"))).toMatch(/Settings/);
		s.S.about = { text: "", hash: "h", max: 4000 };
		s.at("#/settings/about");
		await s.draw();
		expect(words(s.root.querySelector(".top"))).toMatch(/Settings/);
		expect(s.root.querySelector('.side a[href="#/settings"]')!.className).toBe("on");
	});

	test("the pane lists the Settings sections, General marked on #/settings", async () => {
		const s = await settings();
		await s.go("#/settings");
		expect(s.calls.filter((c) => c.method === "GET" && c.path === "/api/settings").length).toBe(1);
		const tabs = [...s.root.querySelector(".side .pane nav")!.querySelectorAll("a")];
		expect(tabs.map((a) => [a.getAttribute("href"), words(a).replace(/\d+/g, "").trim()])).toEqual(SECTIONS);
		expect(tabs[0].getAttribute("aria-current")).toBe("page");
	});

	test("the sidebar shows only the open place's context: the bots beside a chat, the sections in Settings, nothing on Home", async () => {
		const s = await settings();
		const app = () => s.root.querySelector("#app")!;
		s.at("#/");
		await s.draw();
		expect(s.root.querySelector(".side .pane")).toBeNull();
		expect(app().classList.contains("has-pane")).toBe(false);
		s.at("#/p/ops");
		await s.draw();
		const pane = () => s.root.querySelector(".side .pane")!;
		expect(pane().querySelectorAll('a[href="#/p/ops"]').length).toBeGreaterThan(0);
		expect(app().classList.contains("has-pane")).toBe(true);
		await s.go("#/settings/model");
		const rows = [...pane().querySelectorAll('a[href^="#/settings"]')];
		expect(rows.map((a) => words(a).replace(/\d+/g, "").trim())).toEqual(SECTIONS.map(([, l]) => l));
		expect(rows[1].getAttribute("aria-current")).toBe("page");
		expect(pane().querySelectorAll('a[href="#/p/ops"]').length).toBe(0);
		expect(words(s.root.querySelector(".bar h1"))).toBe("Model");
		// The chat's bar left with its page: one bar, the page's.
		expect(s.root.querySelectorAll(".col > .bar").length).toBe(1);
		expect(s.root.querySelector('.rail a[href="#/settings"]')!.getAttribute("aria-current")).toBe("page");
	});
});

describe("a plugin's sidebar pages", () => {
	test("a page placed in the sidebar is a rail entry; pages placed on Home or in a chat are not", async () => {
		const s = await shellPage();
		s.S.pages = [
			{ plugin: "tasks", id: "board", label: "Board", module: "board.js", styles: [], place: "sidebar", alias: "board", icon: "board" },
			{ plugin: "tasks", id: "home", label: "Tasks", query: "home", styles: [], place: "home" },
			{ plugin: "tasks", id: "chat", label: "Open tasks", query: "chat", styles: [], place: "chat" },
		];
		s.at("#/");
		await s.draw();
		const side = [...s.root.querySelectorAll(".rail a")].map((a) => a.getAttribute("href")!).filter((h) => /^#\/(plugin\/tasks|board)/.test(h));
		expect(side).toEqual(["#/board"]);
	});

	test("Voice has a rail entry only when the house lists its page", async () => {
		const s = await shellPage();
		const entry = () => s.root.querySelectorAll('a[href="#/plugin/voice/talk"]');
		s.at("#/");
		await s.draw();
		expect(entry().length).toBe(0);
		s.S.pages = [{ plugin: "voice", id: "talk", label: "Voice", module: "voice.js", styles: ["voice.css"] }];
		await s.draw();
		expect(entry().length).toBe(1);
	});
});
