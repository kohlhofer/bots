// The shell over the real legacy controller: the rail, the pane, the top bar, the banners and the gate (ported from test/ui-main.test.ts).
import { act } from "react";
import { describe, expect, test } from "vitest";
import { everything, settle, shellPage, startPage } from "../test/page.ts";

const q = (root: Element, sel: string) => root.querySelector(sel);
const links = (el: Element | null) => [...(el?.querySelectorAll("a") ?? [])];
const click = (el: Element | null) => act(() => { (el as HTMLElement).click(); });

describe("the gate", () => {
	test("a refused gate shows the message and has no token; a good token signs in, keeps it and starts the stream", async () => {
		const s = await startPage({ token: "" });
		const gate = () => q(s.root, ".gate")!;
		expect(gate()).toBeTruthy();
		expect(gate().textContent).toMatch(/On the computer bots runs on, type\s*bots open\s*in Terminal to sign in, or paste the token from\s*~\/\.config\/bots\/token\s*\. This browser keeps it\./);
		const submit = async (value: string) => {
			(gate().querySelector("input") as HTMLInputElement).value = value;
			await click(gate().querySelector("button"));
			await settle();
		};
		s.on("GET", "/api/personas", () => ({ status: 503, json: { error: "503 down" } }));
		await submit("tok");
		expect(s.net.token).toBe("");
		expect(gate().textContent).toMatch(/503 down/);
		expect(s.calls.some((c) => c.path === "/api/events")).toBe(false);
		s.on("GET", "/api/personas", () => everything);
		await submit("tok");
		expect(s.net.token).toBe("tok");
		expect(localStorage.getItem("bots.token")).toBe("tok");
		expect(s.calls.filter((c) => c.path === "/api/events").length).toBe(1);
		expect(q(s.root, ".gate")).toBeNull();
	});
});

describe("the rail and the pane", () => {
	test("Settings is one place: no link to the old addresses of its tabs", async () => {
		const s = await shellPage();
		s.at("#/");
		await s.draw();
		const side = links(q(s.root, ".side")).map((a) => [a.getAttribute("href"), a.textContent!.trim()]);
		expect(side.some(([h, l]) => h === "#/settings" && l === "Settings")).toBe(true);
		expect(side.some(([h]) => h === "#/settings/connections")).toBe(false);
	});

	test("the rail always has Approvals, and what waits is counted on Home alone", async () => {
		const s = await shellPage();
		const approvals = () => links(q(s.root, ".side")).find((a) => a.getAttribute("href") === "#/approvals")!;
		s.S.approvals = [];
		s.at("#/");
		await s.draw();
		expect(approvals().textContent!.trim()).toBe("Approvals");
		s.S.approvals = [{ kind: "browser", state: "done", id: "b1", persona: "ops" }];
		await s.draw();
		expect(approvals().textContent!.trim()).toBe("Approvals");
		s.S.approvals = [{ kind: "script", id: "s1", persona: "ops", name: "job.sh", jobs_using: [], mentioned_by: [], lines: 1, new: true, content: "echo hi\n", asked_at: "2026-11-21T10:00:00", origin: { from: "alex", hop: 0, quote: "q" } }];
		await s.draw();
		expect(approvals().textContent).toBe("Approvals");
		expect(links(q(s.root, ".rail")).find((a) => a.getAttribute("aria-label") === "Home, 1 needs you")?.textContent).toMatch(/1\s*Home|Home\s*1/);
		s.S.approvals = [];
		s.at("#/approvals");
		await s.draw();
		expect(approvals().className).toBe("on");
	});

	test("the pane keeps its scroll across a render: it is the same element", async () => {
		const s = await shellPage();
		s.at("#/p/ops");
		await s.draw();
		const before = q(s.root, ".side .pane") as HTMLElement;
		before.scrollTop = 321;
		await s.draw();
		expect(q(s.root, ".side .pane")).toBe(before);
		expect(before.scrollTop).toBe(321);
	});
});

test("the first control of the page skips to the page itself, without changing the address", async () => {
	const s = await shellPage();
	s.at("#/bots");
	await s.draw();
	const skip = s.root.querySelector<HTMLElement>("button, a")!;
	expect(skip.textContent).toBe("Skip to the page");
	await act(async () => { skip.click(); });
	expect(document.activeElement).toBe(s.root.querySelector("main"));
	expect(location.hash).toBe("#/bots");
});

describe("the foot and the model banner", () => {
	test("the foot and the banner say when no model is configured, is not ready or is unreachable, with one verb for the pause", async () => {
		const s = await shellPage();
		const health = async (st: object) => {
			s.S.status = { running: [], pending: [], ...st };
			s.at("#/p/ops");
			await s.draw();
			return { foot: q(s.root, ".foot")!.textContent!, line: q(s.root, ".health .line")?.textContent, why: q(s.root, ".health .why")?.textContent };
		};
		const none = await health({ model: "unreachable", model_configured: false, model_error: "no model configured: choose one in Settings, Model (or add a model block to bots.yaml), then restart bots" });
		expect(none.foot).toContain("No model yet");
		expect(none.line).toBe("No model yet · runs wait");
		expect(none.why).toBe("Choose the model your bots think with. Messages wait until then.");
		expect((await health({ model: "unreachable", model_configured: true, model_error: "the model's server does not list the configured model: check model.id in bots.yaml, then restart bots" })).line).toBe("Model not ready · runs wait");
		expect((await health({ model: "unreachable", model_configured: true, model_error: "no model key: ~/.config/bots/k is missing or empty" })).foot).toContain("Model not ready");
		expect((await health({ model: "unreachable", model_configured: true, model_error: "the model's server refused the key (401)" })).foot).toContain("Model not ready");
		expect((await health({ model: "unreachable", model_configured: true, model_error: "the model's server is unreachable: ECONNREFUSED" })).line).toBe("Model unreachable · runs wait");
	});

	test("the foot names the model from the token-gated route and keeps its host in the hover of a link to the Model tab", async () => {
		const s = await shellPage();
		const foot = async (model: object) => {
			s.S.model = model;
			s.at("#/p/ops");
			await s.draw();
			const a = links(q(s.root, ".foot"))[0];
			return { text: q(s.root, ".foot")!.textContent!, href: a.getAttribute("href"), title: a.getAttribute("title")! };
		};
		const local = await foot({ id: "qwen3:30b", provider: "house", base_url: "http://127.0.0.1:11434/v1" });
		expect(local.text).toContain("Model ready");
		expect(local.text).toContain("qwen3:30b");
		expect(local.text).not.toContain("127.0.0.1");
		expect(local.href).toBe("#/settings/model");
		expect(local.title).toMatch(/^qwen3:30b on 127\.0\.0\.1:11434/);
		expect((await foot({ id: "m", provider: "omlx", base_url: "https://openrouter.ai/api/v1" })).title).toMatch(/^m on openrouter\.ai/);
		const bare = await foot({ id: "m", provider: "omlx", base_url: "nonsense" });
		expect(bare.title).not.toContain("nonsense");
		expect(bare.text).not.toContain("omlx");
		const { load } = await s.mod("data");
		s.calls.length = 0;
		await act(async () => { await load(); });
		expect(s.calls.some((c) => c.path === "/api/model")).toBe(true);
	});

	test("the model banner is one link to the Model tab, is not drawn on that tab, and takes the column of the page under it", async () => {
		const s = await shellPage();
		s.S.status = { running: [], pending: [], model: "unreachable", model_configured: true, model_error: "the model's server is unreachable: ECONNREFUSED" };
		s.on("GET", "/api/settings", () => ({ status: 503, json: { error: "not now" } })); // the Settings page under the banner says so
		const banner = async (hash: string) => { s.at(hash); await s.draw(); return q(s.root, ".health"); };
		const home = (await banner("#/"))!;
		expect(home.className).toBe("health at-home");
		expect(links(home).map((a) => a.getAttribute("href"))).toEqual(["#/settings/model"]);
		expect(links(home)[0].textContent).toMatch(/Model unreachable · runs wait[\s\S]*ECONNREFUSED[\s\S]*Model settings/);
		expect((await banner("#/p/ops"))!.className).toBe("health");
		expect(await banner("#/settings/model")).toBeNull();
		expect(await banner("#/settings")).toBeTruthy();
	});

	test("the banner sits between the page's bar and the page, where the page's CSS expects its siblings", async () => {
		const s = await shellPage();
		s.S.status = { running: [], pending: [], model: "unreachable", model_configured: true, model_error: "x" };
		s.at("#/p/ops");
		await s.draw();
		const col = q(s.root, ".col")!;
		const order = [...col.querySelectorAll(".top, .bar, .health, main")].map((e) => e.className.split(" ")[0] || e.tagName.toLowerCase());
		expect(order.indexOf("top")).toBeLessThan(order.indexOf("bar"));
		expect(order.indexOf("bar")).toBeLessThan(order.indexOf("health"));
		expect(order.indexOf("health")).toBeLessThan(order.findIndex((x) => x === "main" || x === "chat"));
		expect(q(s.root, ".bar")!.parentElement).toBe(col.querySelector("main")!.parentElement);
	});
});

describe("the sheet", () => {
	test("at desktop width the page scrolls in its sheet, not the window, and a render leaves it where it was", async () => {
		const s = await shellPage();
		const real = window.getComputedStyle;
		window.getComputedStyle = ((el: Element) => ({ overflowY: el.classList.contains("col") ? "auto" : "visible" })) as unknown as typeof window.getComputedStyle;
		let scrolled = 0;
		const scrollTo = window.scrollTo;
		window.scrollTo = (() => { scrolled++; }) as typeof window.scrollTo;
		try {
			s.at("#/feed/runs");
			await s.draw();
			(q(s.root, "#app .col") as HTMLElement).scrollTop = 420;
			await s.draw();
			expect((q(s.root, "#app .col") as HTMLElement).scrollTop).toBe(420);
			expect(scrolled).toBe(0);
			const { scrollPage, pageY } = await s.mod("router");
			scrollPage(0);
			expect(pageY()).toBe(0);
		} finally {
			window.getComputedStyle = real;
			window.scrollTo = scrollTo;
		}
	});
});

describe("the top bar and the drawer", () => {
	test("on a phone the menu button opens the pane as a drawer where the place has one; a new place, the scrim or Escape closes it", async () => {
		const s = await shellPage();
		const menu = () => q(s.root, ".top .menu-btn");
		const open = () => /\bmenu-open\b/.test(q(s.root, "#app")!.className);
		for (const [hash, has] of [["#/", false], ["#/board", false], ["#/bots", false], ["#/p/ops", true], ["#/feed", true], ["#/settings", true]] as const) {
			s.at(hash);
			await s.draw();
			expect(!!menu(), hash).toBe(has);
		}
		await click(menu());
		expect(open()).toBe(true);
		expect(menu()!.getAttribute("aria-expanded")).toBe("true");
		await click(q(s.root, ".scrim"));
		expect(open()).toBe(false);
		expect(q(s.root, ".scrim")).toBeNull();
		await click(menu());
		await act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
		expect(open()).toBe(false);
		await click(menu());
		await s.go("#/p/ops");
		expect(open()).toBe(false);
	});
});

describe("after an update", () => {
	test("a page on screen offers Reload; one in the background with nothing typed reloads by itself", async () => {
		const s = await shellPage();
		const { noteBuild } = await s.mod("data");
		const { draft } = await s.mod("state");
		const { picked } = await s.mod("composer");
		let reloads = 0;
		const real = window.location;
		Object.defineProperty(window, "location", { configurable: true, value: { ...real, hash: real.hash, reload: () => { reloads++; } } });
		try {
			s.at("#/");
			noteBuild("aaaa");
			noteBuild("aaaa");
			await s.draw();
			expect(s.S.stale).toBe(false);
			expect(q(s.root, ".health.update")).toBeNull();
			noteBuild(undefined);
			expect(s.S.stale).toBe(false);
			noteBuild("bbbb");
			expect(s.S.stale).toBe(true);
			await s.draw();
			const banner = q(s.root, ".health.update")!;
			expect(banner.textContent).toMatch(/bots was updated/);
			expect(reloads).toBe(0);
			await click(banner.querySelector("button"));
			expect(reloads).toBe(1);
			Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
			draft["ops"] = "half a message";
			document.dispatchEvent(new Event("visibilitychange"));
			expect(reloads).toBe(1);
			draft["ops"] = "";
			picked["ops"] = [{ name: "a.png" }];
			document.dispatchEvent(new Event("visibilitychange"));
			expect(reloads).toBe(1);
			picked["ops"] = [];
			document.dispatchEvent(new Event("visibilitychange"));
			expect(reloads).toBe(2);
		} finally {
			Object.defineProperty(window, "location", { configurable: true, value: real });
			delete (document as unknown as { hidden?: boolean }).hidden;
		}
	});
	test("a page in the background waits while a form holds edits in its own state: an add-app form open, a surface's typed values; it reloads once they are closed or sent", async () => {
		const s = await shellPage();
		const { noteBuild } = await s.mod("data");
		const { markEditing } = await s.mod("state");
		s.on("GET", "/api/connections", () => ({ connections: [], store: "", invalid: {}, local: true, here: true, writable: true, version: "v1", reserved: [] }));
		const button = (label: string) => [...s.root.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === label) ?? null;
		s.at("#/settings/apps");
		await s.draw();
		await settle();
		let reloads = 0;
		const real = window.location;
		Object.defineProperty(window, "location", { configurable: true, value: { ...real, hash: real.hash, reload: () => { reloads++; } } });
		try {
			noteBuild("aaaa");
			noteBuild("bbbb");
			await click(button("Add MCP server"));
			Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
			document.dispatchEvent(new Event("visibilitychange"));
			expect(reloads, "the open form holds it").toBe(0);
			await click(button("Cancel"));
			markEditing("surface:sf1", true);
			document.dispatchEvent(new Event("visibilitychange"));
			expect(reloads, "a surface's typed values hold it").toBe(0);
			markEditing("surface:sf1", false);
			document.dispatchEvent(new Event("visibilitychange"));
			expect(reloads, "nothing held: it reloads").toBe(1);
		} finally {
			Object.defineProperty(window, "location", { configurable: true, value: real });
			delete (document as unknown as { hidden?: boolean }).hidden;
		}
	});
});
