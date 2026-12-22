// Both menus in the real shell, including the Bots list a phone shows instead of the pane.
import { act } from "react";
import { fireEvent } from "@testing-library/dom";
import { expect, test, vi, onTestFinished } from "vitest";
import { persona, shellPage, settle } from "../test/page.ts";

const page = { plugin: "menu-order", id: "menus", module: "menus.js", place: "navigation", label: "Menus" };
async function menus(token = "t") {
	const s = await shellPage(token);
	const mod = await import("../../plugins/menu-order/ui/menus.js");
	(await import("../plugins/host.ts")).setImporter(async () => mod);
	s.S.pages = [page];
	const saved: Record<string, string[]> = {};
	s.on("GET", "/api/plugins/menu-order/order", () => ({ ...saved }));
	s.on("POST", "/api/plugins/menu-order/order", ({ body }) => {
		saved[body.menu] = body.ids;
		return { ...saved };
	});
	await s.draw();
	await settle(8);
	return s;
}

test("the default shell does not load preferences or install controls", async () => {
	const s = await shellPage();
	s.at("#/bots");
	await s.draw();
	expect(s.root.querySelector(".reorder")).toBeNull();
	expect(s.calls.some((c) => c.path.includes("menu-order"))).toBe(false);
});

const pane = ".pane .who a", phone = ".bots .bot-row", rail = ".rail-nav a";
const links = (selector: string) => [...document.querySelectorAll<HTMLAnchorElement>(selector)].map((a) => a.hash);
const bot = (id: string) => persona({ id, name: id.toUpperCase() });

async function drag(from: string, to: string) {
	const source = document.querySelector(from)!, target = document.querySelector(to)!;
	const dataTransfer = { setData: vi.fn() };
	await act(() => {
		fireEvent.dragStart(source, { dataTransfer });
		fireEvent.dragOver(target, { dataTransfer });
		fireEvent.drop(target, { dataTransfer });
		fireEvent.dragEnd(source, { dataTransfer });
	});
}

test("dragging a bot updates both lists, survives a rename and keeps the server order and selection intact", async () => {
	const s = await menus();
	s.S.personas = [bot("ops"), bot("sales")];
	s.S.errors = { broken: "invalid", ops: "warning" };
	s.at("#/bots");
	await s.draw();
	await drag(pane + ":last-child", pane + ":first-of-type");
	const expected = ["#/p/broken", "#/p/ops", "#/p/sales"];
	expect(links(pane)).toEqual(expected);
	expect(links(phone)).toEqual(expected);
	expect(links(rail + ".on")).toEqual(["#/bots"]);
	expect(s.S.personas.map((p: { id: string }) => p.id)).toEqual(["ops", "sales"]);
	expect(s.calls.find((c) => c.path === "/api/plugins/menu-order/order" && c.method === "POST")?.body).toMatchObject({ menu: "bots", ids: ["broken", "ops", "sales"] });
	s.S.personas = [bot("new"), persona({ id: "sales", name: "Renamed" }), bot("broken")];
	s.S.errors = {};
	s.at("#/p/sales");
	await s.draw();
	expect(links(pane)).toEqual(["#/p/broken", "#/p/sales", "#/p/new"]);
	expect(links(pane + ".on")).toEqual(["#/p/sales"]);
	expect(document.querySelector(pane + ".on .name")?.textContent).toBe("Renamed");
});

test("sidebar order uses plugin identity, keeps badges and allows Settings to move", async () => {
	const s = await menus();
	const board = { plugin: "tasks", id: "board", label: "Board", module: "board.js", alias: "board", badge: 3 };
	s.S.pages = [page, board];
	s.at("#/bots");
	await s.draw();
	await drag(rail + '[href="#/board"]', rail + ":first-of-type");
	await drag(rail + '[href="#/settings"]', rail + '[href="#/bots"]');
	expect(links(rail)).toEqual(["#/board", "#/", "#/approvals", "#/settings", "#/bots", "#/feed", "#/search"]);
	expect(document.querySelector(rail + ":first-of-type .n")?.textContent).toBe("3");
	expect(s.calls.filter((c) => c.path === "/api/plugins/menu-order/order" && c.method === "POST").map((c) => c.body.menu)).toEqual(["places", "places"]);
	s.S.pages = [page, ];
	await s.draw();
	expect(links(rail)[0]).toBe("#/");
	s.S.pages = [page, { ...board, alias: "kanban" }];
	await s.draw();
	expect(links(rail)[0]).toBe("#/kanban");
});

test("a bad preference is harmless, and arrows and reset work even when storage refuses writes", async () => {
	const s = await menus();
	// jsdom has no native modal implementation.
	Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
	try {
		const { pluginEvent } = await import("../plugins/host.ts");
		localStorage.setItem("bots.order.bots", "{");
		localStorage.setItem("bots.order.places", '["bots","tasks/board","bots","home"]');

		await act(async () => { pluginEvent({ type: "menu-order.changed" }); await new Promise((resolve) => setTimeout(resolve, 20)); });
		expect(s.calls.find((c) => c.path === "/api/plugins/menu-order/order" && c.method === "POST")?.body).toEqual({ menu: "places", ids: ["bots", "tasks/board", "home"], initial: true });
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage disabled"); });
		s.S.personas = [bot("ops"), bot("sales")];
		s.at("#/bots");
		await s.draw();
		expect(links(rail).slice(0, 3)).toEqual(["#/bots", "#/", "#/approvals"]);
		expect(links(phone)).toEqual(["#/p/ops", "#/p/sales"]);
		await act(() => { fireEvent.click(document.querySelector(".bar .reorder")!); });
		const up = document.querySelector<HTMLButtonElement>('dialog [aria-label="Move SALES up"]')!;
		await act(() => { up.click(); });
		expect(links(phone)).toEqual(["#/p/sales", "#/p/ops"]);
		expect(document.activeElement).toBe(up);
		expect(up.getAttribute("aria-disabled")).toBe("true");
		await act(() => { fireEvent.click(document.querySelector("dialog .actions button")!); });
		expect(links(phone)).toEqual(["#/p/ops", "#/p/sales"]);
		expect(links(rail)[0]).toBe("#/bots");
	} finally {
		Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
	}
});

test("another device's changes update both lists, and a reset wins over an old browser order", async () => {
	const s = await menus();
	s.S.personas = [bot("ops"), bot("sales")];
	s.at("#/bots");
	await s.draw();
	const { onEvent } = await s.mod("events");
	s.on("GET", "/api/personas", () => ({ personas: [bot("ops"), bot("sales")], pages: [page] }));
	localStorage.setItem("bots.order.places", '["settings","home"]');
	s.on("GET", "/api/plugins/menu-order/order", () => ({ bots: ["sales", "ops"], places: [] }));
	await act(async () => {
		onEvent({ source: "bots", type: "menu-order.changed" });
		await new Promise((resolve) => setTimeout(resolve, 450));
	});
	expect(links(pane)).toEqual(["#/p/sales", "#/p/ops"]);
	expect(links(phone)).toEqual(links(pane));
	expect(links(rail)[0]).toBe("#/");
	expect(s.calls.filter((c) => c.path === "/api/plugins/menu-order/order" && c.method === "POST")).toHaveLength(0);
});

test("a slow save cannot overtake a later drag, and a refused save restores the last shared order", async () => {
	const s = await menus();
	let finish!: () => void;
	const writes: string[][] = [];
	s.on("GET", "/api/plugins/menu-order/order", () => ({ places: writes[Math.min(writes.length, 2) - 1] }));
	s.on("POST", "/api/plugins/menu-order/order", async ({ body }) => {
		writes.push(body.ids);
		if (writes.length === 1) await new Promise<void>((resolve) => { finish = resolve; });
		if (writes.length === 3) return { status: 500, json: { error: "disk full" } };
		return { places: body.ids };
	});
	await drag(rail + '[href="#/settings"]', rail + ":first-of-type");
	await drag(rail + '[href="#/bots"]', rail + ":first-of-type");
	expect(links(rail)[0]).toBe("#/bots");
	expect(writes).toHaveLength(1);
	await act(async () => { finish(); });
	await settle();
	expect(writes.map((ids) => ids[0])).toEqual(["settings", "bots"]);
	await drag(rail + '[href="#/search"]', rail + ":first-of-type");
	await settle();
	expect(links(rail)[0]).toBe("#/bots");
	expect(document.querySelector(".order-error")?.textContent).toContain("Could not save");
});

async function openSort(selector: string) {
	Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
	onTestFinished(() => { Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal"); });
	await act(() => { fireEvent.click(document.querySelector(selector + " .reorder")!); });
	const select = document.querySelector<HTMLSelectElement>(selector + " dialog select")!;
	return (value: string) => act(() => { fireEvent.change(select, { target: { value } }); });
}

test("bot sorting weighs volume and age, follows incoming activity and preserves the manual order", async () => {
	const s = await menus();
	s.S.personas = [bot("quiet"), bot("busy"), bot("new"), bot("steady")];
	const now = Date.now();
	const at = (hours: number) => new Date(now - hours * 3600_000).toISOString();
	const message = (from: string, hours: number) => ({ from, to: s.S.owner.id, created: at(hours), done: true, body: "", id: from + hours });
	s.S.messages = [
		message("busy", 70), message("busy", 71), message("busy", 72),
		message("steady", 2), { ...message("quiet", 1), created: "invalid" },
		{ ...message(s.S.owner.id, 1), to: "steady" },
	];
	s.S.runs = [{ id: "r", persona: "new", started: at(0.5), triggers: [], consumed: [], status: "ok" }];
	s.at("#/bots");
	await s.draw();
	await drag(pane + ":last-child", pane + ":first-of-type");
	const manual = links(pane);
	const sort = await openSort(".bar");
	await sort("volume");
	expect(links(pane)).toEqual(["#/p/busy", "#/p/steady", "#/p/new", "#/p/quiet"]);
	expect(links(phone)).toEqual(links(pane));
	expect(document.querySelector(pane)?.getAttribute("draggable")).toBe("false");
	expect(document.querySelector("dialog li button")).toBeNull();
	await sort("balanced");
	expect(links(pane)).toEqual(["#/p/steady", "#/p/new", "#/p/busy", "#/p/quiet"]);
	await sort("recent");
	expect(links(pane)[0]).toBe("#/p/new");
	expect(localStorage.getItem("bots.sort.bots")).toBe("recent");
	expect(localStorage.getItem("bots.sort.places")).toBeNull();
	s.S.messages = [...s.S.messages, message("quiet", 0)];
	await s.draw();
	expect(links(phone)[0]).toBe("#/p/quiet");
	await sort("manual");
	expect(links(pane)).toEqual(manual);
	expect(document.querySelector("dialog li button")).toBeTruthy();
});

test("sidebar sorting counts visits only when enabled, ignores redraws and clears history on reset", async () => {
	const s = await menus();
	s.at("#/bots");
	await s.draw();
	expect(localStorage.getItem("bots.visits")).toBeNull();
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now++);
	const sort = await openSort(".rail-nav");
	await sort("volume");
	await s.draw();
	for (const path of ["#/approvals", "#/bots", "#/search"]) {
		s.at(path);
		await s.draw();
	}
	expect(links(rail)[0]).toBe("#/bots");
	expect(links(rail + ".on")).toEqual(["#/search"]);
	await sort("recent");
	expect(links(rail)[0]).toBe("#/search");
	expect(JSON.parse(localStorage.getItem("bots.visits")!).map((v: { id: string }) => v.id)).toEqual(["bots", "approvals", "bots", "search"]);
	await act(() => { fireEvent.click(document.querySelector("dialog .actions button")!); });
	expect(links(rail)[0]).toBe("#/");
	expect(localStorage.getItem("bots.visits")).toBeNull();
	expect(localStorage.getItem("bots.sort.places")).toBeNull();
});

test("saved sort preferences tolerate invalid history and use manual positions for ties", async () => {
	const s = await menus("");
	s.net.setToken("t");
	localStorage.setItem("bots.sort.places", "volume");
	localStorage.setItem("bots.visits", JSON.stringify([null, { id: "settings", at: 1e30 }, { id: "search", at: 10 }, { id: "search", at: 20 }]));
	localStorage.setItem("bots.sort.bots", "unknown");
	s.on("GET", "/api/plugins/menu-order/order", () => ({ bots: ["sales", "ops"] }));
	s.S.personas = [bot("ops"), bot("sales")];
	s.at("#/bots");
	await s.draw();
	await settle();
	expect(links(rail)[0]).toBe("#/search");
	expect(links(phone)).toEqual(["#/p/sales", "#/p/ops"]);
	const sort = await openSort(".pane");
	await sort("volume");
	expect(links(pane)).toEqual(["#/p/sales", "#/p/ops"]);
	s.S.messages = [{ id: "m", from: "ops", to: s.S.owner.id, created: new Date().toISOString(), done: true, body: "" }];
	await s.draw();
	expect(links(pane)[0]).toBe("#/p/ops");
	await act(() => { fireEvent.click(document.querySelector("dialog .actions button")!); });
	expect(links(pane)[0]).toBe("#/p/sales");
	expect(s.calls.filter((c) => c.path === "/api/plugins/menu-order/order" && c.method === "POST")).toHaveLength(0);
});
