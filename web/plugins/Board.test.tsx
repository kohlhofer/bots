// The Board, the tasks plugin's page written with the SDK (plugins/tasks/ui/board.js), over the real page: its module imported through the
// host, drawn as a component at its alias #/board from what its route answers, a task opened at #/board/<id>, Escape, the boards' tabs, the
// comment thread, and one task made for a double click (ported from test/ui-board.test.ts).
import fs from "node:fs";
import path from "node:path";
import { act } from "react";
import { describe, expect, test } from "vitest";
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
		expect([...s.root.querySelectorAll("section.kb-col h2")].map((h) => words(h).replace(/\s*\d+$/, ""))).toEqual(["Waiting on another task", "Ready", "Under way", "In review", "Blocked", "Done", "Cancelled"]);
		expect(cards(s).find((a) => words(a).startsWith("Task t 0"))!.getAttribute("href"), "the page's address with the task's id, encoded").toBe("#/board/t%200");
		expect(s.root.querySelector(".tk-modal")).toBeNull();
		await view(s, "#/board/t%202");
		const modal = s.root.querySelector(".tk-modal")!;
		expect(modal.getAttribute("aria-label")).toBe("Task t 2");
		expect(modal.hasAttribute("data-keep-scroll")).toBe(true);
		expect(s.board.wide).toBe(true);
		expect(s.root.querySelector("main.plugin-page.board.wide"), "its main takes the whole column").not.toBeNull();
	});

	test("boards are tabs; a board shows only its tasks, the choice is kept, and a task's link opens its own board", async () => {
		const s = await boardPage({ boards: [{ id: "main", name: "Main" }, { id: "g1", name: "Garden" }], tasks: [task("a", "ready", { board: "main" }), task("b", "ready", { board: "g1" }), task("c", "blocked", { board: "g1", block: "question", question: "why?" })] });
		await view(s, "#/board");
		const tabs = () => [...s.root.querySelectorAll("button.set-tab")] as HTMLButtonElement[];
		expect(tabs().map((b) => words(b))).toEqual(["Main", "Garden 1"]);
		await act(async () => { tabs()[1].click(); });
		await settle(4);
		expect(words(s.root.querySelector(".bar h1"))).toBe("Garden");
		expect(cards(s).map((a) => words(a).slice(0, 6)).sort()).toEqual(["Task b", "Task c"]);
		expect(localStorage.getItem("bots.board")).toBe("g1");
		await act(async () => { tabs()[0].click(); });
		await view(s, "#/board/b");
		expect(words(s.root.querySelector(".bar h1")), "a task opened by its link shows its own board").toBe("Garden");
		expect(s.root.querySelector('select[aria-label="Board"]'), "an open task can move to another board").not.toBeNull();
	});

	test("Escape closes an open task and goes back to the board", async () => {
		const s = await boardPage({ tasks: [task("t1", "ready")], boards: [{ id: "main", name: "Main" }] });
		await view(s, "#/board/t1");
		await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
		await settle(4);
		expect(location.hash).toBe("#/board");
	});

	test("an open task takes your comment; the thread sets yours apart and folds all but the newest four", async () => {
		const c = (i: number, by: string) => ({ id: "c" + i, at: "2026-11-13T10:0" + i + ":00", by, text: "note " + i });
		const s = await boardPage({ boards: [{ id: "main", name: "Main" }], tasks: [
			task("a", "running", { waiting: false, comments: [c(1, "ops"), c(2, "alex"), c(3, "ops"), c(4, "ops"), c(5, "alex"), c(6, "ops")] }),
			task("b", "blocked", { block: "question", question: "which?" }),
			task("d", "done"),
		] });
		await view(s, "#/board/a");
		const boxes = () => [...s.root.querySelectorAll(".tk-modal textarea")].map((n) => n.getAttribute("placeholder"));
		expect(boxes()).toEqual(["A comment for Ops"]);
		expect(words(s.root.querySelector(".tk-modal"))).toMatch(/Ops sees it before the task can be closed\./);
		expect([...s.root.querySelectorAll(".tk-comment")].map((n) => n.className)).toEqual(["tk-comment", "tk-comment", "tk-comment mine", "tk-comment"]);
		const more = [...s.root.querySelectorAll(".tk-modal button")].find((b) => /Show 2 earlier comments/.test(b.textContent!)) as HTMLButtonElement;
		await act(async () => { more.click(); });
		expect(s.root.querySelectorAll(".tk-comment").length).toBe(6);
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
		const title = s.root.querySelector('input[aria-label="Title"]') as HTMLInputElement;
		await act(async () => {
			const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
			set.call(title, "Water the plants");
			title.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const before = reads();
		const create = [...s.root.querySelectorAll("button")].find((b) => b.textContent === "Create task") as HTMLButtonElement;
		await act(async () => { create.click(); create.click(); });
		await settle(6);
		const made = s.posts.filter((c) => c.path === "/api/plugins/tasks/tasks");
		expect(made).toHaveLength(1);
		expect(made[0].body).toMatchObject({ title: "Water the plants", assignee: "ops", board: "main", depends_on: [] });
		expect(reads(), "a change reads the board again").toBeGreaterThan(before);
	});

	test("the page imports only the SDK, by its URL, and reads only its own routes", () => {
		const src = fs.readFileSync(BOARD_JS, "utf8");
		expect(src.match(/^import .* from "(.*)";$/gm)).toEqual([expect.stringContaining('from "/ui/app/sdk-v1.js"')]);
		expect(src).not.toMatch(/\/api\/(tasks|boards)/);
	});
});
