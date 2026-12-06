// The controller (web/app/controller.ts): what each address loads and clears, Escape's order, the secret fields on leaving, the events that
// reload Settings, and the chat's end kept through a refresh. Over the real page in jsdom with a fake fetch (web/test/page.ts).
import { act } from "react";
import { describe, expect, test, vi } from "vitest";
import { everything, persona, settle, shellPage, startPage } from "../test/page.ts";

const settings = () => ({
	model: { configured: false, state: "unreachable", why: "no model" },
	plugins: { key: "absent", items: [], missing: [] },
	computer: { version: "1.2.0", sha: null, house: "~/Bots", started_at: "a", secrets: { kind: "keychain" } },
});

describe("an address", () => {
	test("the route: #/settings and its tabs, an unknown tab is General, and the old #/settings/connections opens Apps in place", async () => {
		const s = await startPage();
		const { route } = await s.mod("router");
		const at = (h: string) => { history.replaceState(null, "", h); return route(); };
		expect(at("#/settings")).toEqual({ view: "settings", tab: "general" });
		for (const tab of ["model", "plugins", "system"]) expect(at("#/settings/" + tab)).toEqual({ view: "settings", tab });
		expect(at("#/settings/nowhere")).toEqual({ view: "settings", tab: "general" });
		expect(at("#/settings/connections")).toEqual({ view: "apps" });
		// Replaced, not pushed: back does not return to the old address.
		expect(location.hash).toBe("#/settings/apps");
	});

	test("the Approvals flash and note stay on Approvals and go when the owner leaves; leaving Home forgets its passes", async () => {
		const s = await shellPage();
		const { passedHere } = await s.mod("messages");
		s.S.flash = "x";
		s.S.note = "y";
		await s.go("#/approvals");
		expect([s.S.flash, s.S.note]).toEqual(["x", "y"]);
		passedHere.add("p1");
		await s.go("#/feed");
		expect([s.S.flash, s.S.note]).toEqual(["", ""]);
		expect(passedHere.size).toBe(0);
	});

	test("each page loads what it shows: Setup its setup, skills and the apps; Apps the apps, keeping typed fields while it stays on Apps", async () => {
		const s = await shellPage();
		const { secretFields } = await s.mod("conn");
		s.on("GET", "/api/about", () => ({ text: "", hash: "h", max: 4000 }));
		s.on("GET", "/api/personas/ops/setup", () => ({ session: "fresh", connections: [], mcp: [], skills: [], instructions: "", memory: "", jobs: [], reflect: "off", delete: null }));
		await s.go("#/p/ops/setup");
		const paths = s.calls.map((c) => c.path);
		for (const p of ["/api/personas/ops/setup", "/api/personas/ops/skills", "/api/connections"]) expect(paths).toContain(p);
		s.calls.length = 0;
		await s.go("#/settings/apps");
		expect(s.calls.some((c) => c.path === "/api/connections")).toBe(true);
		secretFields.set("gh.secret", { value: "typed" });
		await s.go("#/settings/apps");
		expect(secretFields.size).toBe(1);
		await s.go("#/settings/about");
		expect(secretFields.size).toBe(0);
	});

	test("Settings and Activity list their sections only in the pane: no tab strip in the page", async () => {
		const s = await shellPage();
		s.on("GET", "/api/settings", () => settings());
		await s.go("#/settings");
		expect(s.root.querySelectorAll("main .set-tabs").length).toBe(0);
		await s.go("#/feed");
		expect(s.root.querySelectorAll("main .set-tabs").length).toBe(0);
	});
});

describe("a plugin's part of an address", () => {
	const PAGE = { plugin: "p", id: "x", label: "Xpage", module: "x.js", styles: [] };
	/** The page with one plugin page listed, its host's loads replaced: each load of a page waits for the test, or fails. */
	async function withLoads(load: () => Promise<void>) {
		const s = await shellPage();
		s.S.pages = [PAGE];
		const late = await s.mod("late");
		late.setPluginHost({ ...late.pluginHost(), loadPage: load, loadSections: async () => {} });
		return { ...s, late };
	}

	test("a plugin page whose load fails throws nothing, as at the start: the page is drawn, and the next address draws too", async () => {
		const s = await withLoads(async () => { throw new Error("boom"); });
		await s.go("#/plugin/p/x");
		expect(s.root.querySelector("main")).not.toBeNull();
		await s.go("#/feed");
		expect(s.root.querySelector("main")).not.toBeNull();
	});

	test("a load that ends after the owner moved on draws nothing: the newer address draws", async () => {
		let finish = () => {};
		const s = await withLoads(() => new Promise<void>((r) => { finish = r; }));
		await s.go("#/plugin/p/x");
		await s.go("#/feed");
		const b = document.createElement("button");
		b.id = "later";
		document.body.append(b);
		s.late.focusOnRender("later");
		await act(async () => { finish(); });
		await settle();
		expect(document.activeElement, "the old load did not draw, so the focus waits for the next draw").not.toBe(b);
		// The edge: the load of the address still shown draws when it ends.
		await s.go("#/plugin/p/x");
		s.late.focusOnRender("later");
		await act(async () => { finish(); });
		await settle();
		expect(document.activeElement).toBe(b);
	});
});

describe("leaving and forgetting", () => {
	test("closing the tab empties every secret field, and Forget token empties them, drops the token and the browser's copy", async () => {
		const s = await shellPage();
		const { secretFields } = await s.mod("conn");
		const { forget } = await s.mod("events");
		secretFields.set("gh.secret", { value: "typed" });
		window.dispatchEvent(new Event("pagehide"));
		expect(secretFields.size).toBe(0);
		const field = { value: "typed" };
		secretFields.set("gh.secret", field);
		localStorage.setItem("bots.token", "t");
		await act(() => { forget(); });
		expect(field.value).toBe("");
		expect(s.net.token).toBe("");
		expect(localStorage.getItem("bots.token")).toBeNull();
		expect(s.root.querySelector(".gate")).not.toBeNull();
	});
});

describe("Escape", () => {
	test("closes the dialog first, then the phone's menu", async () => {
		const s = await shellPage();
		s.at("#/p/ops");
		await s.draw();
		const { ask } = await s.mod("dialog");
		await act(() => { (s.root.querySelector(".top .menu-btn") as HTMLElement).click(); });
		await act(() => { ask({ title: "Sure?", run: () => {} }); });
		expect(s.root.querySelector(".dlg")).not.toBeNull();
		const esc = () => act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
		await esc();
		expect(s.root.querySelector(".dlg")).toBeNull();
		expect(s.root.querySelector("#app")!.className).toMatch(/menu-open/);
		await esc();
		expect(s.root.querySelector("#app")!.className).not.toMatch(/menu-open/);
	});
});

describe("refreshes", () => {
	const reads = (s: Awaited<ReturnType<typeof shellPage>>) => s.calls.filter((c) => c.method === "GET" && c.path === "/api/settings").length;
	const fire = async (s: Awaited<ReturnType<typeof shellPage>>, ev: object) => {
		const { onEvent } = await s.mod("events");
		await act(() => { onEvent({ source: "bots", ...ev }); });
		await act(async () => { await new Promise((r) => setTimeout(r, 450)); });
		await settle();
	};

	test("Settings reloads on model.changed and personas.changed, not on an approval alone", async () => {
		const s = await shellPage();
		s.on("GET", "/api/settings", () => settings());
		s.on("GET", "/api/personas", () => ({ personas: [persona()], errors: {}, owner: { id: "alex", name: "Alex" } }));
		await s.go("#/settings");
		const first = reads(s);
		await fire(s, { type: "approval.created" });
		expect(reads(s)).toBe(first);
		await fire(s, { type: "model.changed", data: { ok: false } });
		expect(reads(s)).toBe(first + 1);
		await fire(s, { type: "personas.changed" });
		expect(reads(s)).toBe(first + 2);
	});

	test("an event reads again only what a component on screen shows; a page opened later reads what went stale meanwhile", async () => {
		const s = await shellPage();
		s.at("#/p/ops");
		await s.draw();
		await settle();
		const gets = () => s.calls.filter((c) => c.method === "GET").map((c) => c.path.split("?")[0]);
		s.calls.length = 0;
		const { soon } = await s.mod("data");
		await act(() => { soon("messages", "feed", "settings", "connections"); });
		await act(async () => { await new Promise((r) => setTimeout(r, 450)); });
		await settle();
		expect(gets(), "the chat shows the messages").toContain("/api/messages");
		expect(gets(), "nothing on screen shows these").not.toEqual(expect.arrayContaining(["/api/feed"]));
		expect(gets()).not.toContain("/api/settings");
		expect(gets()).not.toContain("/api/connections");
		// No component of the chat asked for the feed, so it is read only when Activity opens.
		s.calls.length = 0;
		await s.go("#/feed");
		expect(gets()).toContain("/api/feed");
	});

	// Moved from the node tests (test/ui-review.test.ts, test/ui-setup.test.ts): with the pages mounted, what each event reads again.
	const paths = (s: Awaited<ReturnType<typeof shellPage>>, pick: (p: string) => boolean) => s.calls.filter((c) => c.method === "GET" && pick(c.path)).map((c) => c.path);

	test("on the Review page a live step reads no scorecard and no cast; a run's start or end and a skipped review read the scorecard, never the cast", async () => {
		const s = await shellPage();
		s.on("GET", "/api/personas", () => ({ personas: [persona()], errors: {}, owner: { id: "alex", name: "Alex" } }));
		await s.go("#/settings/review");
		const scored = () => paths(s, (p) => p.startsWith("/api/outcomes") || p.startsWith("/api/cast"));
		expect(scored(), "opening the page reads both").toEqual(expect.arrayContaining(["/api/outcomes?weeks=8", "/api/cast"]));
		for (const [ev, want] of [[{ type: "run.live", persona: "ops", data: {} }, []], [{ type: "run.finished", persona: "ops" }, ["/api/outcomes?weeks=8"]], [{ type: "run.started", persona: "ops" }, ["/api/outcomes?weeks=8"]], [{ type: "reflect.skipped", persona: "ops" }, ["/api/outcomes?weeks=8"]]] as const) {
			s.calls.length = 0;
			await fire(s, ev);
			expect(scored(), ev.type).toEqual(want);
		}
	});

	test("the apps are read again on connection.changed where a page shows them, never on a persona refresh or a run", async () => {
		const s = await shellPage();
		s.on("GET", "/api/personas/ops/setup", () => ({ status: 503, json: { error: "not now" } })); // the Setup page says so; its apps still load
		const listed = () => paths(s, (p) => p === "/api/connections").length;
		const after = async (hash: string, ev: object) => {
			await s.go(hash);
			s.calls.length = 0;
			await fire(s, ev);
			return listed();
		};
		expect(await after("#/settings/apps", { type: "connection.changed", persona: null, data: {} }), "a connection changed while Apps is open").toBe(1);
		expect(await after("#/p/ops/setup", { type: "connection.changed", persona: null, data: {} }), "and while a Setup page is").toBe(1);
		expect(await after("#/", { type: "connection.changed", persona: null, data: {} }), "a page that does not show apps does not ask").toBe(0);
		expect(await after("#/settings/apps", { type: "personas.changed", persona: null }), "never on a persona refresh").toBe(0);
		expect(await after("#/p/ops/setup", { type: "run.finished", persona: "ops" }), "nor on a run").toBe(0);
	});

	test("Activity reads the feed again on the event that follows a write; a Setup page reads its skills again on a problem change, and the chat does not", async () => {
		const s = await shellPage();
		await s.go("#/feed");
		s.calls.length = 0;
		await fire(s, { type: "personas.changed" });
		expect(paths(s, (p) => p === "/api/feed"), "the feed refreshes on the event that follows a write").toHaveLength(1);
		await s.go("#/p/ops/setup");
		s.calls.length = 0;
		await fire(s, { type: "problem.changed" });
		expect(paths(s, (p) => p === "/api/personas/ops/skills"), "the setup and skills, as for a skill").toHaveLength(1);
		await s.go("#/p/ops");
		s.calls.length = 0;
		await fire(s, { type: "problem.changed" });
		expect(paths(s, (p) => p.includes("/skills")), "the chat page does not read the skills").toEqual([]);
	});

	test("Approvals reads the cards again on a run event, so an open continue card does not keep a stale promise", async () => {
		const s = await shellPage();
		await s.go("#/approvals");
		s.calls.length = 0;
		await fire(s, { type: "run.started", persona: "ops", run: "R" });
		expect(paths(s, (p) => p === "/api/approvals")).toHaveLength(1);
	});

	test("a dropped stream is down, not unloaded: the last status stays, so a running run keeps its Stop, Run now is off and the foot says Reconnecting…; the reconnect reads every query on screen again and drops a live line whose end it missed", async () => {
		const s = await shellPage();
		s.S.personas = [persona({ running: true })];
		s.S.status = { running: [{ persona: "ops", run: "R1" }], pending: [], model: "ok" };
		await s.go("#/p/ops");
		const events = await s.mod("events");
		const state = await s.mod("state");
		const button = (label: string) => [...s.root.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === label) as HTMLButtonElement | undefined;
		let opened = 0;
		s.on("GET", "/api/events", () => (++opened === 1 ? { status: 503, json: {} } : new Response(new ReadableStream())));
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const running = events.stream();
			await act(async () => { await vi.advanceTimersByTimeAsync(10); });
			expect(state.connection()).toBe("down");
			expect(s.S.status?.running, "the last status stays").toHaveLength(1);
			expect(button("Stop"), "the running run keeps its Stop").toBeTruthy();
			expect(s.text()).toContain("Reconnecting…");
			// Not running: Run now is off while the page cannot reach bots, and says why.
			s.S.personas = [persona()];
			s.S.status = { running: [], pending: [], model: "ok" };
			await act(async () => { await vi.advanceTimersByTimeAsync(10); });
			expect(button("Run now")?.disabled).toBe(true);
			expect(button("Run now")?.title).toMatch(/reconnecting/);
			state.live.ops = { run: "R1", text: "half", tools: [] };
			s.on("GET", "/api/personas", () => ({ personas: [persona()], errors: {}, owner: { id: "alex", name: "Alex" } }));
			s.calls.length = 0;
			await act(async () => { await vi.advanceTimersByTimeAsync(3000); });   // the wait before the reconnect
			expect(opened, "it reconnected").toBe(2);
			expect(state.connection()).toBe("up");
			expect(state.live.ops, "a live line whose run.finished may have been lost goes").toBeUndefined();
			await act(async () => { await vi.advanceTimersByTimeAsync(450); });    // the refresh it schedules
			for (const path of ["/api/model", "/api/surfaces", "/api/status"]) expect(paths(s, (p) => p === path), `the reconnect reads ${path}`).toHaveLength(1);
			expect(button("Run now")?.disabled, "Run now is back").toBe(false);
			events.forget();
			expect(state.connection()).toBe("out");
			await act(async () => { await vi.advanceTimersByTimeAsync(10); });
			await running;
		} finally {
			vi.useRealTimers();
		}
	});

	test("a dropped stream reads Reconnecting…; the reconnect reads again what the open page shows: a chat its sessions and messages, a Setup page its skills and the apps", async () => {
		for (const [hash, want] of [["#/p/ops", ["/api/personas/ops/sessions", "/api/messages?limit=500"]], ["#/p/ops/setup", ["/api/personas/ops/skills", "/api/connections"]]] as const) {
			const s = await shellPage();
			s.on("GET", "/api/personas/ops/setup", () => ({ status: 503, json: { error: "not now" } })); // the Setup page says so; its skills and apps still load
			await s.go(hash);
			const events = await s.mod("events");
			let opened = 0;
			s.on("GET", "/api/events", () => (++opened === 1 ? { status: 503, json: {} } : new Response(new ReadableStream())));
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				const running = events.stream();
				await act(async () => { await vi.advanceTimersByTimeAsync(10); });
				expect(s.text(), "the foot reads Reconnecting…").toContain("Reconnecting…");
				s.calls.length = 0;
				await act(async () => { await vi.advanceTimersByTimeAsync(3000); });   // the wait before the reconnect
				expect(opened, "it reconnected").toBe(2);
				await act(async () => { await vi.advanceTimersByTimeAsync(450); });    // the refresh it schedules
				for (const path of want) expect(paths(s, (p) => p === path), `${hash}: the reconnect reads ${path}`).toHaveLength(1);
				events.forget();
				await act(async () => { await vi.advanceTimersByTimeAsync(10); });
				await running;
			} finally {
				vi.useRealTimers();
			}
		}
	});

	test("a run's events change who is busy, not the settings", async () => {
		const s = await shellPage();
		s.on("GET", "/api/settings", () => settings());
		s.on("GET", "/api/personas", () => ({ personas: [persona()], errors: {}, owner: { id: "alex", name: "Alex" } }));
		await s.go("#/settings");
		const first = reads(s);
		for (const type of ["run.started", "run.step", "run.live", "run.finished"]) await fire(s, { type, persona: "ops", run: "r1", data: {} });
		expect(reads(s)).toBe(first);
	});

	test("a refresh keeps the chat at its end when it was there, and leaves it where the owner scrolled to during the load", async () => {
		const s = await shellPage();
		const doc = document.documentElement;
		let height = 800;
		Object.defineProperty(doc, "scrollHeight", { configurable: true, get: () => height });
		Object.defineProperty(window, "innerHeight", { configurable: true, value: 768 });
		const scrolled: number[] = [];
		vi.spyOn(window, "scrollTo").mockImplementation(((_x: number, y: number) => { scrolled.push(y); Object.defineProperty(window, "scrollY", { configurable: true, value: y }); }) as typeof window.scrollTo);
		Object.defineProperty(window, "scrollY", { configurable: true, value: 0 });
		s.at("#/p/ops");
		await s.draw();
		const { soon } = await s.mod("data");
		// At the end: a refresh keeps it there.
		scrolled.length = 0;
		await act(() => { soon("status"); });
		await act(async () => { await new Promise((r) => setTimeout(r, 450)); });
		await settle();
		expect(scrolled.at(-1)).toBe(800);
		// Scrolled up while the refresh loaded (the page grew under it): no jump.
		Object.defineProperty(window, "scrollY", { configurable: true, value: 0 });
		s.on("GET", /^\/api\//, () => { height = 5000; return everything; });
		scrolled.length = 0;
		await act(() => { soon("status"); });
		await act(async () => { await new Promise((r) => setTimeout(r, 450)); });
		await settle();
		expect(scrolled.includes(5000)).toBe(false);
		delete (doc as unknown as { scrollHeight?: number }).scrollHeight;
	});
});
