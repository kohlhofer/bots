// A plugin's declarative page (web/plugins/View.tsx) over the real page: a sidebar page drawn from the view the plugin's service answers, a
// Button that runs its action and reads the view again, the view read again on the plugin's own event, an error shown, and a Settings tab.
import { act } from "react";
import { fireEvent } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { settle, shellPage, words } from "../test/page.ts";

const PAGE = { plugin: "dv", id: "main", label: "Desk", query: "main", styles: [], place: "sidebar" };
const card = (n: number) => ({ c: "Card", title: "Today", children: [{ c: "EntityList", items: [{ c: "Item", title: "Done " + n, href: "#/plugin/dv/main/t1" }] }, { c: "Button", label: "One more", action: "more", args: { by: 1 } }] });

async function desk() {
	const s = await shellPage();
	let n = 0;
	let reads = 0;
	s.on("GET", /^\/api\/plugins\/dv\/views\/main/, () => (reads++, { view: card(n) }));
	s.on("POST", "/api/plugins/dv/actions/more", (c) => (c.body.args.by === 1 ? ((n += 1), { ok: true, notice: "Added one." }) : { ok: false, error: "No." }));
	s.S.pages = [PAGE];
	return { ...s, reads: () => reads, bump: () => (n += 1) };
}

describe("a declarative page", () => {
	test("is drawn from its view under the page's bar, with the rest of the address passed on", async () => {
		const s = await desk();
		await s.go("#/plugin/dv/main/t1");
		await settle(6);
		expect(words(s.root.querySelector(".bar h1"))).toBe("Desk");
		expect(words(s.root.querySelector("main.plugin-page .bk-card"))).toMatch(/Today.*Done 0/);
		expect(s.calls.some((c) => c.path === "/api/plugins/dv/views/main?path=t1"), "the path after the page goes with the read").toBe(true);
		expect(s.root.querySelector("main.plugin-page a.bk-list-title")!.getAttribute("href")).toBe("#/plugin/dv/main/t1");
	});

	test("a Button runs the plugin's action, says the line it answered, and the view is read again", async () => {
		const s = await desk();
		await s.go("#/plugin/dv/main");
		await settle(6);
		const button = [...s.root.querySelectorAll("main.plugin-page button")].find((b) => b.textContent === "One more") as HTMLButtonElement;
		await act(async () => { button.click(); });
		await settle(6);
		expect(s.calls.find((c) => c.path === "/api/plugins/dv/actions/more")!.body).toEqual({ args: { by: 1 }, persona: null, path: [] });
		expect(words(s.root.querySelector("main.plugin-page"))).toMatch(/Done 1/);
		expect(words(s.root.querySelector("main.plugin-page [role=status]"))).toBe("Added one.");
	});

	test("a Reply sends the line the owner typed as text beside the action's arguments, keeps it when it is refused, and sends nothing empty", async () => {
		const s = await desk();
		s.on("GET", /views\/main/, () => ({ view: { c: "Card", children: [{ c: "Reply", label: "Answer", action: "answer", args: { id: "t1" }, placeholder: "Your answer" }] } }));
		let ok = false;
		s.on("POST", "/api/plugins/dv/actions/answer", () => (ok ? { ok: true } : { ok: false, error: "Not now." }));
		await s.go("#/plugin/dv/main");
		await settle(6);
		const input = () => s.root.querySelector(".bk-reply input") as HTMLInputElement;
		const send = async () => { await act(async () => { (s.root.querySelector(".bk-reply button") as HTMLButtonElement).click(); }); await settle(6); };
		const sent = () => s.calls.filter((c) => c.path === "/api/plugins/dv/actions/answer");
		await send();
		expect(sent().length).toBe(0);
		await act(async () => { fireEvent.change(input(), { target: { value: "the blue one" } }); });
		await send();
		expect(sent()[0].body).toEqual({ args: { id: "t1" }, persona: null, path: [], text: "the blue one" });
		expect(input().value).toBe("the blue one");
		expect(words(s.root.querySelector("main.plugin-page"))).toMatch(/Not now\./);
		ok = true;
		await send();
		expect(input().value).toBe("");
	});

	test("the plugin's own event reads the view again; an error from the server is shown on the page", async () => {
		const s = await desk();
		await s.go("#/plugin/dv/main");
		await settle(6);
		const before = s.reads();
		s.bump();
		const { onEvent } = await s.mod("events");
		await act(() => { onEvent({ source: "bots", type: "dv.changed", data: {} }); });
		await settle(6);
		expect(s.reads()).toBe(before + 1);
		expect(words(s.root.querySelector("main.plugin-page"))).toMatch(/Done 1/);
		s.on("GET", /^\/api\/plugins\/dv\/views\/main/, () => ({ status: 500, json: { error: "dv's view main could not be shown: /view: must be one of Card" } }));
		await act(() => { onEvent({ source: "bots", type: "dv.changed", data: {} }); });
		await settle(6);
		expect(words(s.root.querySelector("main.plugin-page .error-line"))).toMatch(/could not be shown/);
	});

	test("a Settings tab of its own draws its view, and says so when it has nothing", async () => {
		const s = await shellPage();
		s.S.pages = [{ ...PAGE, id: "prefs", label: "Desk settings", place: "settings", query: "prefs" }];
		s.on("GET", /^\/api\/plugins\/dv\/views\/prefs/, () => ({ view: null }));
		await s.go("#/settings/plugin/dv/prefs");
		await settle(6);
		expect(s.text()).toMatch(/Nothing here right now/);
	});
});
