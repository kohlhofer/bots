// The plugins' host (web/plugins/host.ts) over the real page: a plugin's page drawn through its own module with its stylesheet linked once, the
// old address that lands on it, the tab hidden and back, and Escape (ported from test/ui-voice.test.ts and test/ui-main.test.ts; the plugins'
// modules themselves: Voice.test.tsx and Board.test.tsx beside this file).
import { act } from "react";
import { describe, expect, test } from "vitest";
import { settle, shellPage } from "../test/page.ts";

const PAGE = { plugin: "voice", id: "talk", label: "Voice", module: "voice.js", styles: ["voice.css"] };
const ON = { configured: true, persona: { id: "scout", name: "Scout" }, busy: false, waiting: 0 };

/** The page with the Voice plugin's page listed, its module the real one, imported through the host's importer. */
async function voicePage() {
	const s = await shellPage();
	const voice = await import("../../plugins/voice/ui/voice.js");
	voice.resetForTest();
	const host = await import("./host.ts");
	host.setImporter(async () => voice);
	s.S.pages = [PAGE];
	let checks = 0;
	s.on("GET", "/api/plugins/voice/status?check=1", () => (checks++, ON));
	return { ...s, voice, host, checks: () => checks };
}

describe("a plugin's page", () => {
	test("the old #/voice lands on the Voice page, drawn through the plugin's module, with its stylesheet linked once", async () => {
		const s = await voicePage();
		const { route } = await s.mod("router");
		s.at("#/voice");
		expect(route()).toEqual({ view: "plugin", plugin: "voice", page: "talk" });
		expect(location.hash).toBe("#/plugin/voice/talk");
		await s.go("#/plugin/voice/talk");
		await settle();
		expect(s.voice.V.check, "the shell loaded the page's module, which asked its own route").toEqual(ON);
		expect(s.text()).toMatch(/Requests go to Scout/);
		expect(document.querySelectorAll('link[href="/ui/plugins/voice/voice.css"]').length, "its stylesheet is linked once").toBe(1);
		await s.go("#/");
		await s.go("#/plugin/voice/talk");
		expect(document.querySelectorAll('link[href="/ui/plugins/voice/voice.css"]').length).toBe(1);
		// Its bar and its page are siblings in the column, as the page's own CSS expects, with the banners between them.
		const col = s.root.querySelector(".col")!;
		const main = col.querySelector("main")!;
		expect(col.querySelector(".bar")!.parentElement).toBe(main.parentElement);
	});

	test("the page is told when the tab is hidden and when it is back on that page, and not on another page", async () => {
		const s = await voicePage();
		await s.go("#/plugin/voice/talk");
		await settle(6);
		expect(s.checks(), "opening the page loads it").toBe(1);
		const flip = async () => {
			for (const v of [true, false]) {
				Object.defineProperty(document, "hidden", { configurable: true, get: () => v });
				await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
			}
			delete (document as unknown as { hidden?: boolean }).hidden;
			await settle(6);
		};
		await flip();
		expect(s.checks(), "back on the page: it reads its check again").toBe(2);
		s.at("#/");
		await flip();
		expect(s.checks(), "on another page nothing is asked").toBe(2);
	});

	test("a page not listed, and a module with no view, say so in words", async () => {
		const s = await voicePage();
		await s.go("#/plugin/nope/page");
		expect(s.text()).toMatch(/No page here: the plugin that has it is not loaded, or it is off\./);
		s.host.resetForTest();
		s.host.setImporter(async () => ({}));
		await s.go("#/plugin/voice/talk");
		expect(s.text()).toMatch(/The page did not load: its module has no view\(\), nor sdk = 1 with a default component\./);
	});

	test("Escape on a plugin's page goes to its module before the shell's last step, and a module that takes it keeps it", async () => {
		const s = await shellPage();
		const host = await import("./host.ts");
		let asked = 0;
		host.setImporter(async () => ({ view: (ctx: { h: (t: string, a: object, ...k: unknown[]) => Node }) => ctx.h("main", { class: "plugin-page" }, "hello"), escape: () => (asked++, true) }));
		s.S.pages = [{ plugin: "p", id: "x", label: "X", module: "x.js", styles: [] }];
		await s.go("#/plugin/p/x");
		expect(s.text()).toMatch(/hello/);
		await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
		expect(asked).toBe(1);
	});
});
