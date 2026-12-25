// The Board, the tasks plugin's page written with the SDK (plugins/tasks/ui/board.js), over the real page: its module imported through the
// host, drawn as a component at its alias #/board from what its route answers, a task opened at #/board/<id>, Escape, the boards' tabs, the
// comment thread, and one task made for a double click (ported from test/ui-board.test.ts). An open task is the SDK's side panel, drawn into
// the document's body outside the sheet, so it is looked for in the document.
import fs from "node:fs";
import path from "node:path";
import { act } from "react";
import { describe, expect, test, vi } from "vitest";
import { persona, settle, shellPage, words } from "../test/page.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
const BOARD_JS = path.join(import.meta.dirname, "..", "..", "plugins", "tasks", "ui", "board.js");
const PAGE = { plugin: "tasks", id: "board", label: "Board", module: "board.js", styles: [], place: "sidebar", alias: "board", icon: "board" };
const task = (id: string, state: string, over: Record<string, unknown> = {}) => ({ id, title: "Task " + id, state, assignee: "ops", creator: "alex", reviewer: null, depends_on: [], comments: [], body: "b", attempts: 0, created: "2026-11-13T10:00:00", message: null, ...over });

async function boardPage(data: { tasks: unknown[]; boards: unknown[] }) {
	const s = await shellPage();
	const board = await import(/* @vite-ignore */ BOARD_JS);
	(await import("./host.ts")).setImporter(async () => board);
	s.S.personas = [persona({ bots: { tools: ["tasks"], runs_per_hour: 6, turns: 20, timeout_secs: 600, workers: null } })];
	s.S.pages = [PAGE];
	let current = data;
	s.on("GET", "/api/plugins/tasks/tasks", () => current);
	const posts: Any[] = [];
	s.on("POST", /^\/api\/plugins\/tasks\//, (c) => (posts.push(c), { id: "new1" }));
	return { ...s, board, posts, set: (d: typeof data) => { current = d; } };
}
const view = async (s: Any, hash: string) => { await s.go(hash); await settle(8); };
const cards = (s: Any) => [...s.root.querySelectorAll("a.tk-card")] as HTMLAnchorElement[];

describe("the Board", () => {
	test("is a plugin page at #/board: columns by state, a card opens its task over the board at #/board/<id>, and it asks for the whole column", async () => {
		const states = ["todo", "ready", "running", "review", "blocked", "done", "cancelled"];
		const s = await boardPage({ tasks: states.map((st, i) => task("t " + i, st)), boards: [{ id: "main", name: "Main" }] });
		await view(s, "#/board");
		expect([...s.root.querySelectorAll("section.kb-col h2")].map((h) => words(h).replace(/\s*(Delete all\s*)?\d+$/, ""))).toEqual(["Waiting on another task", "Ready", "Under way", "In review", "Blocked", "Done", "Cancelled"]);
		expect(cards(s).find((a) => words(a).startsWith("Task t 0"))!.getAttribute("href"), "the page's address with the task's id, encoded").toBe("#/board/t%200");
		expect(document.querySelector(".side-panel")).toBeNull();
		await view(s, "#/board/t%202");
		const panel = document.querySelector(".side-panel")!;
		expect(panel.getAttribute("aria-label")).toBe("Task t 2");
		expect(panel.getAttribute("role")).toBe("dialog");
		expect(panel.hasAttribute("data-keep-scroll")).toBe(true);
		expect(panel.closest(".col"), "drawn outside the sheet, so the page's arrival never moves it").toBeNull();
		expect(document.activeElement, "the panel takes the focus").toBe(panel);
		expect(s.board.wide).toBe(true);
		expect(s.root.querySelector("main.plugin-page.board.wide"), "its main takes the whole column").not.toBeNull();
	});

	test("on a phone the board opens on the first lane that needs the owner; on a wide screen it stays where it is", async () => {
		const wide = window.innerWidth;
		const lane = vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) { return this.dataset.state === "blocked" ? 1200 : 0; });
		try {
			for (const [width, left] of [[390, 1200], [1280, 0]]) {
				vi.stubGlobal("innerWidth", width);
				vi.stubGlobal("matchMedia", (q: string) => ({ matches: /max-width/.test(q) && width < 700, addEventListener() {}, removeEventListener() {} }));
				const s = await boardPage({ tasks: [task("a", "ready"), task("b", "blocked", { block: "question" })], boards: [{ id: "main", name: "Main" }] });
				await view(s, "#/board");
				expect(s.root.querySelector(".kb")!.scrollLeft, width + " wide").toBe(left);
			}
		} finally {
			lane.mockRestore();
			vi.stubGlobal("innerWidth", wide);
		}
	});

	test("boards are tabs; a board shows only its tasks, the choice is kept, and a task's link opens its own board", async () => {
		const s = await boardPage({ boards: [{ id: "main", name: "Main" }, { id: "g1", name: "Garden" }], tasks: [task("a", "ready", { board: "main" }), task("b", "ready", { board: "g1" }), task("c", "blocked", { board: "g1", block: "question", question: "why?" })] });
		await view(s, "#/board");
		const tabs = () => [...s.root.querySelectorAll("button.set-tab")] as HTMLButtonElement[];
		expect(tabs().map((b) => words(b))).toEqual(["Main", "Garden 1"]);
		await act(async () => { tabs()[1].click(); });
		await settle(4);
		expect(s.root.querySelector('.bar button.set-tab[aria-current="page"]')!.textContent, "the tabs sit in the bar").toBe("Garden1");
		expect(cards(s).map((a) => words(a).slice(0, 6)).sort()).toEqual(["Task b", "Task c"]);
		expect(localStorage.getItem("bots.board")).toBe("g1");
		await act(async () => { tabs()[0].click(); });
		await view(s, "#/board/b");
		expect(s.root.querySelector('.bar button.set-tab[aria-current="page"]')!.textContent, "a task opened by its link shows its own board").toBe("Garden1");
		expect(document.querySelector('select[aria-label="Board"]'), "an open task can move to another board").not.toBeNull();
	});

	test("Escape closes an open task and goes back to the board", async () => {
		const s = await boardPage({ tasks: [task("t1", "ready")], boards: [{ id: "main", name: "Main" }] });
		await view(s, "#/board/t1");
		await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
		await settle(4);
		expect(location.hash).toBe("#/board");
	});

	test("the panel's close button and its scrim go back to the board, and nothing of the panel is left", async () => {
		const s = await boardPage({ tasks: [task("t1", "ready")], boards: [{ id: "main", name: "Main" }] });
		for (const press of [() => (document.querySelector('.side-panel button[aria-label="Close"]') as HTMLButtonElement).click(), () => (document.querySelector(".side-scrim") as HTMLElement).click()]) {
			await view(s, "#/board/t1");
			expect(document.querySelector(".side-panel")).not.toBeNull();
			await act(async () => { press(); });
			await settle(4);
			expect(location.hash).toBe("#/board");
			expect(document.querySelector(".side-panel, .side-scrim")).toBeNull();
		}
	});

	test("opening and closing a task does not settle the board into the sheet again; another page does", async () => {
		const animate = vi.fn();
		const had = Element.prototype.animate;
		Element.prototype.animate = animate as never;
		// jsdom has neither: motion runs only where the page can animate and the reader has not asked for less.
		window.matchMedia = (() => ({ matches: false })) as never;
		try {
			const s = await boardPage({ tasks: [task("t1", "ready")], boards: [{ id: "main", name: "Main" }] });
			await view(s, "#/board");
			const onMain = () => animate.mock.contexts.filter((el) => (el as Element).matches(".col > main")).length;
			const before = onMain();
			await view(s, "#/board/t1");
			await view(s, "#/board");
			expect(onMain(), "the same page: its own path changed").toBe(before);
			await view(s, "#/activity");
			expect(onMain()).toBeGreaterThan(before);
		} finally {
			Element.prototype.animate = had;
			delete (window as Any).matchMedia;
		}
	});

	test("an open task takes your comment; the thread sets yours apart and folds all but the newest four", async () => {
		const c = (i: number, by: string) => ({ id: "c" + i, at: "2026-11-13T10:0" + i + ":00", by, text: "note " + i });
		const s = await boardPage({ boards: [{ id: "main", name: "Main" }], tasks: [
			task("a", "running", { waiting: false, comments: [c(1, "ops"), c(2, "alex"), c(3, "ops"), c(4, "ops"), c(5, "alex"), c(6, "ops")] }),
			task("b", "blocked", { block: "question", question: "which?" }),
			task("d", "done"),
		] });
		await view(s, "#/board/a");
		const boxes = () => [...document.querySelectorAll(".side-panel textarea")].map((n) => n.getAttribute("placeholder"));
		expect(boxes()).toEqual(["A comment for Ops"]);
		expect(words(document.querySelector(".side-panel"))).toMatch(/Ops sees it before the task can be closed\./);
		expect([...document.querySelectorAll(".tk-comment")].map((n) => n.className)).toEqual(["tk-comment", "tk-comment", "tk-comment mine", "tk-comment"]);
		const more = [...document.querySelectorAll(".side-panel button")].find((b) => /Show 2 earlier comments/.test(b.textContent!)) as HTMLButtonElement;
		await act(async () => { more.click(); });
		expect(document.querySelectorAll(".tk-comment").length).toBe(6);
		for (const [id, why] of [["b", "a blocked task takes an answer"], ["d", "a done task takes nothing"]]) {
			await view(s, "#/board/" + id);
			expect(boxes().some((p) => p!.startsWith("A comment")), why).toBe(false);
		}
	});

	test("New task makes one task for a double click, sends what was typed, and the board is read again", async () => {
		const s = await boardPage({ tasks: [], boards: [{ id: "main", name: "Main" }] });
		await view(s, "#/board");
		const reads = () => s.calls.filter((c: Any) => c.path === "/api/plugins/tasks/tasks" && c.method === "GET").length;
		await act(async () => { ([...s.root.querySelectorAll(".bar button")].find((b) => b.textContent === "New task") as HTMLButtonElement).click(); });
		expect(document.querySelector(".side-panel")!.getAttribute("aria-label"), "New task opens a side panel").toBe("New task");
		const title = document.querySelector('input[aria-label="Title"]') as HTMLInputElement;
		await act(async () => {
			const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
			set.call(title, "Water the plants");
			title.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const before = reads();
		const create = [...document.querySelectorAll(".side-panel button")].find((b) => b.textContent === "Create task") as HTMLButtonElement;
		await act(async () => { create.click(); create.click(); });
		await settle(6);
		const made = s.posts.filter((c) => c.path === "/api/plugins/tasks/tasks");
		expect(made).toHaveLength(1);
		expect(made[0].body).toMatchObject({ title: "Water the plants", assignee: "ops", board: "main", depends_on: [] });
		expect(reads(), "a change reads the board again").toBeGreaterThan(before);
		expect(document.querySelector(".side-panel"), "a task made closes the panel").toBeNull();
	});

	test("New task says only bots with the Tasks tool can take one, links the others' Setup, and closes an open task first", async () => {
		const s = await boardPage({ tasks: [task("t1", "ready")], boards: [{ id: "main", name: "Main" }] });
		s.S.personas = [...s.S.personas, persona({ id: "web", name: "web", bots: { tools: [], runs_per_hour: 6, turns: 20, timeout_secs: 600, workers: null } })];
		await view(s, "#/board/t1");
		await act(async () => { ([...s.root.querySelectorAll(".bar button")].find((b) => b.textContent === "New task") as HTMLButtonElement).click(); });
		await settle(4);
		expect(location.hash, "the open task closes").toBe("#/board");
		const panel = document.querySelector(".side-panel")!;
		expect(panel.getAttribute("aria-label")).toBe("New task");
		expect(words(panel)).toMatch(/Only bots with the Tasks tool can take a task, so only they are listed\./);
		expect([...panel.querySelectorAll(".tk-who a")].map((a) => a.getAttribute("href"))).toEqual(["#/p/web/setup/tools"]);
		expect([...panel.querySelectorAll('select[aria-label="For"] option')].map((o) => o.getAttribute("value")), "only a bot with the tool is offered").toEqual(["ops"]);
	});

	test("Boards in the bar opens a side panel that makes a board and shows it", async () => {
		const s = await boardPage({ tasks: [task("t1", "ready")], boards: [{ id: "main", name: "Main" }] });
		s.on("POST", "/api/plugins/tasks/boards", () => ({ id: "g1", name: "Garden" }));
		await view(s, "#/board");
		await act(async () => { ([...s.root.querySelectorAll(".bar button")].find((b) => b.textContent === "New board") as HTMLButtonElement).click(); });
		const name = document.querySelector('.side-panel input[aria-label="Name, like a project"]') as HTMLInputElement;
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Garden");
			name.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => { ([...document.querySelectorAll(".side-panel button")].find((b) => b.textContent === "Make board") as HTMLButtonElement).click(); });
		await settle(6);
		expect(s.calls.find((c: Any) => c.path === "/api/plugins/tasks/boards" && c.method === "POST")!.body).toEqual({ name: "Garden" });
		expect(localStorage.getItem("bots.board"), "the new board is the one shown").toBe("g1");
		expect(document.querySelector(".side-panel")).toBeNull();
	});

	test("the page imports only the SDK, by its URL, and reads only its own routes", () => {
		const src = fs.readFileSync(BOARD_JS, "utf8");
		expect(src.match(/^import .* from "(.*)";$/gm)).toEqual([expect.stringContaining('from "/ui/app/sdk-v1.js"')]);
		expect(src).not.toMatch(/\/api\/(tasks|boards)/);
	});

	test("a done task opens with Reopen and Delete task; Reopen sends the note, Delete asks first and closes the panel", async () => {
		const s = await boardPage({ tasks: [task("t1", "done", { result: "the draft" })], boards: [{ id: "main", name: "Main" }] });
		s.on("POST", "/api/plugins/tasks/tasks/t1/reopen", () => task("t1", "ready"));
		s.on("POST", "/api/plugins/tasks/tasks/t1/delete", () => ({ deleted: true }));
		await view(s, "#/board/t1");
		const panel = document.querySelector(".side-panel")!;
		const note = panel.querySelector('textarea[aria-label="What to change or add (optional)"]') as HTMLTextAreaElement;
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "shorter please");
			note.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const button = (text: string) => [...document.querySelectorAll(".side-panel button")].find((b) => b.textContent === text) as HTMLButtonElement;
		await act(async () => { button("Reopen").click(); });
		await settle(4);
		expect(s.calls.find((c: Any) => c.path === "/api/plugins/tasks/tasks/t1/reopen")!.body).toEqual({ note: "shorter please" });
		await act(async () => { button("Delete task").click(); });
		expect(s.calls.some((c: Any) => c.path.endsWith("/delete")), "nothing is deleted before the dialog").toBe(false);
		await act(async () => { (document.getElementById("dlg-go") as HTMLButtonElement).click(); });
		await settle(6);
		expect(s.calls.some((c: Any) => c.path === "/api/plugins/tasks/tasks/t1/delete" && c.method === "POST")).toBe(true);
		expect(location.hash).toBe("#/board");
	});

	test("an open task has no Reopen or Delete task, and the Done lane offers Delete all", async () => {
		const s = await boardPage({ tasks: [task("t1", "ready"), task("t2", "done"), task("t3", "done")], boards: [{ id: "main", name: "Main" }] });
		await view(s, "#/board/t1");
		const labels = [...document.querySelectorAll(".side-panel button")].map((b) => b.textContent);
		expect(labels).not.toContain("Reopen");
		expect(labels).not.toContain("Delete task");
		expect(labels).toContain("Cancel task");
		expect([...s.root.querySelectorAll(".kb-clear")].length, "only the Done lane has tasks to clear").toBe(1);
	});

	test("the bar filters the lanes to one bot's tasks, as assignee or reviewer; the counts follow, the choice is kept, and one assignee shows no picker", async () => {
		const s = await boardPage({ boards: [{ id: "main", name: "Main" }], tasks: [
			task("a", "ready"), task("b", "ready", { assignee: "web" }), task("c", "review", { assignee: "web", reviewer: "ops" }), task("d", "done", { assignee: "web" }),
		] });
		await view(s, "#/board");
		const pick = () => s.root.querySelector('.bar select[aria-label="Show the tasks of"]') as HTMLSelectElement;
		const lanes = () => Object.fromEntries([...s.root.querySelectorAll("section.kb-col")].map((c) => [c.getAttribute("data-state"), c.querySelector("h2 .n")!.textContent!.replace("Delete all", "")]));
		expect([...pick().options].map((o) => o.textContent)).toEqual(["All bots", "Ops", "web"]);
		expect(lanes()).toEqual({ ready: "2", running: "0", review: "1", done: "1" });
		await act(async () => {
			pick().value = "ops";
			pick().dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(cards(s).map((a) => a.getAttribute("href")).sort(), "its own task and the one it reviews").toEqual(["#/board/a", "#/board/c"]);
		expect(lanes()).toEqual({ ready: "1", running: "0", review: "1" });
		expect(localStorage.getItem("bots.board.bot")).toBe("ops");
		s.set({ boards: [{ id: "main", name: "Main" }], tasks: [task("a", "ready"), task("e", "ready")] });
		await view(s, "#/activity");
		await view(s, "#/board");
		expect(pick(), "one assignee: no picker").toBeNull();
		expect(cards(s)).toHaveLength(2);
	});

	test("a card dragged onto a lane does the owner's own action there: Cancelled cancels after the dialog, Ready reopens or goes on, or opens a task that needs an answer", async () => {
		const s = await boardPage({ boards: [{ id: "main", name: "Main" }], tasks: [
			task("run", "running"), task("fin", "done", { result: "r" }), task("stuck", "blocked", { block: "attempts" }), task("ask", "blocked", { block: "question", question: "which?" }),
		] });
		await view(s, "#/board");
		const posted = () => s.posts.map((c) => [c.path.replace("/api/plugins/tasks/tasks/", ""), c.body]);
		expect(s.root.querySelector('section[data-state="cancelled"]'), "no Cancelled lane before a drag").toBeNull();
		await drag(s, "run", "cancelled");
		expect(s.calls.some((c: Any) => c.path.endsWith("/cancel")), "nothing is cancelled before the dialog").toBe(false);
		await act(async () => { (document.getElementById("dlg-go") as HTMLButtonElement).click(); });
		await settle(4);
		await drag(s, "fin", "ready");
		await drag(s, "stuck", "ready");
		expect(posted()).toEqual([["run/cancel", {}], ["fin/reopen", {}], ["stuck/answer", {}]]);
		await drag(s, "ask", "ready");
		expect(location.hash, "an answer needs words: its panel opens instead").toBe("#/board/ask");
		expect(posted()).toHaveLength(3);
	});

	test("a drop the panel does not offer is not taken: the lane is not marked and nothing is sent; a phone drags nothing", async () => {
		const s = await boardPage({ boards: [{ id: "main", name: "Main" }], tasks: [task("run", "running"), task("rdy", "ready"), task("fin", "done"), task("lost", "blocked", { block: "assignee" })] });
		await view(s, "#/board");
		for (const [id, lane] of [["rdy", "done"], ["run", "ready"], ["fin", "cancelled"], ["lost", "ready"], ["fin", "running"]]) {
			await act(async () => { fire(cardOf(s, id), "dragstart"); });
			const section = s.root.querySelector(`section[data-state="${lane}"]`);
			if (section) {
				fire(section, "dragover");
				expect(section.className, `${id} onto ${lane}`).not.toMatch(/kb-drop|over/);
				await act(async () => { fire(section, "drop"); });
			}
			await act(async () => { fire(cardOf(s, id), "dragend"); });
		}
		await settle(4);
		expect(s.posts).toEqual([]);
		expect(document.getElementById("dlg-go")).toBeNull();
		await act(async () => { fire(cardOf(s, "run"), "dragstart"); });
		const cancelled = s.root.querySelector('section[data-state="cancelled"]')!;
		await act(async () => { fire(cancelled, "dragover"); });
		expect(cancelled.className, "a lane that takes it is marked while the card is over it").toMatch(/kb-drop over/);
		await act(async () => { fire(cardOf(s, "run"), "dragend"); });
		expect(cardOf(s, "rdy").getAttribute("draggable")).toBe("true");
		window.matchMedia = ((q: string) => ({ matches: q === "(max-width: 760px)" })) as never;
		try {
			await view(s, "#/board/rdy");
			await view(s, "#/board");
			expect(cardOf(s, "rdy").hasAttribute("draggable"), "a phone keeps the panel's buttons").toBe(false);
		} finally {
			delete (window as Any).matchMedia;
		}
	});
});

const fire = (el: Element, type: string) => el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
const cardOf = (s: Any, id: string) => s.root.querySelector(`a.tk-card[href="#/board/${id}"]`) as HTMLAnchorElement;
/** Drags a card onto a lane, as the browser fires it: dragstart, dragover, drop, dragend. */
async function drag(s: Any, id: string, lane: string) {
	await act(async () => { fire(cardOf(s, id), "dragstart"); });
	const section = s.root.querySelector(`section[data-state="${lane}"]`)!;
	await act(async () => { fire(section, "dragover"); });
	await act(async () => { fire(section, "drop"); fire(cardOf(s, id) ?? section, "dragend"); });
	await settle(4);
}
