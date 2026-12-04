// Composio's tab (plugins/composio/ui/composio.js, written with the page SDK) over the real page: a second account of an app already added
// takes a short name, Connect opens the sign-in in the page's dialog that polling turns into the result, the table's Remove goes through the
// plugin for one of its apps, and the API key is never kept by the page (ported from test/ui-composio.test.ts).
import path from "node:path";
import { act } from "react";
import { describe, expect, test, vi } from "vitest";
import { settle, shellPage, words } from "../test/page.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
const CX_JS = path.join(import.meta.dirname, "..", "..", "plugins", "composio", "ui", "composio.js");
const PAGE = { plugin: "composio", id: "catalogue", label: "Composio", module: "composio.js", styles: [], place: "apps" };
const GMAIL = { slug: "gmail", name: "Gmail", logo: "", description: "", categories: [], managed: true, noAuth: false, tools: 3, app: "composio-gmail" };
const SHEETS = { ...GMAIL, slug: "googlesheets", name: "Google Sheets", app: "composio-googlesheets" };

async function composio(status: () => Any, kits: Any[]) {
	const s = await shellPage();
	const cx = await import(/* @vite-ignore */ CX_JS);
	cx.resetForTest();
	const host = await import("../plugins/host.ts");
	host.setImporter(async () => cx);
	s.on("GET", "/api/plugins/composio/status", () => status());
	s.on("GET", /^\/api\/plugins\/composio\/toolkits/, () => ({ items: kits, next: "" }));
	s.S.pages = [PAGE];
	await s.go("#/settings/plugin/composio/catalogue");
	await settle(10);
	return { ...s, cx, host };
}
const button = (root: ParentNode, text: string) => [...root.querySelectorAll("button")].find((b) => b.textContent!.trim() === text) as HTMLButtonElement | undefined;
const type = async (input: HTMLInputElement, value: string) => act(async () => {
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
});

describe("Composio's tab", () => {
	test("Add account: the name field turns Connect on as it is typed, says what the name is for, and Connect sends it as the label", async () => {
		const s = await composio(() => ({ key: true, local: true, apps: [{ slug: "gmail", name: "Gmail", app: "composio-gmail", here: true }], pending: [] }), [GMAIL]);
		const sent: Any[] = [];
		s.on("POST", "/api/plugins/composio/connect", (c) => (sent.push(c.body), { url: "https://connect.composio.dev/link/x", account: "ca_1" }));
		const cx = () => s.root.querySelector(".cx")!;
		await act(async () => { button(cx(), "Add account")!.click(); });
		const connect = () => button(cx(), "Connect")!;
		const input = cx().querySelector('input[data-key="composio:label:gmail"]') as HTMLInputElement;
		expect(connect().disabled, "nothing typed yet").toBe(true);
		expect(words(cx())).toMatch(/A name for this account, such as work, or its email/);
		expect(words(cx())).toMatch(/composio-gmail- and the letters and digits before any @\. You pick which Gmail account at its sign-in/);
		expect(input.maxLength, "long enough for an email").toBe(100);
		await type(input, "work");
		expect(connect().disabled).toBe(false);
		await type(input, "  ");
		expect(connect().disabled).toBe(true);
		await type(input, "work");
		await act(async () => { connect().click(); });
		await settle(4);
		expect(sent[0]).toMatchObject({ toolkit: "gmail", label: "work" });
	});

	test("Connect opens the sign-in in the page's dialog, which waits once the link is pressed and turns into what polling found; Cancel sign-in ends it", async () => {
		let pending: Any[] = [];
		const s = await composio(() => ({ key: true, local: true, apps: [], pending }), [SHEETS]);
		let polled: Any = { state: "waiting" };
		const forgot: string[] = [];
		s.on("POST", "/api/plugins/composio/connect", () => ((pending = [{ account: "ca_9", slug: "googlesheets", name: "Google Sheets", app: "composio-googlesheets" }]), { url: "https://connect.composio.dev/link/abc", account: "ca_9" }));
		s.on("GET", /^\/api\/plugins\/composio\/poll/, () => polled);
		s.on("POST", "/api/plugins/composio/forget", (c) => (forgot.push(c.body.account), (pending = []), { ok: true }));
		const dialog = () => document.querySelector(".dlg") as HTMLElement | null;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await act(async () => { button(s.root, "Connect")!.click(); });
			await act(async () => { await vi.advanceTimersByTimeAsync(50); });
			expect(words(dialog())).toMatch(/Sign in to Google Sheets/);
			const link = document.getElementById("dlg-go") as HTMLAnchorElement;
			expect(link.getAttribute("href"), "the main action is a link to the provider, in a new tab").toBe("https://connect.composio.dev/link/abc");
			expect(words(dialog())).not.toMatch(/Waiting for you/);
			await act(async () => { link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
			expect(words(dialog())).toMatch(/Waiting for you to finish in the other tab/);
			expect(button(s.root.querySelector(".cx")!, "Continue signing in to Google Sheets"), "the pending row is a way back to the dialog").toBeTruthy();
			polled = { state: "ready", app: "composio-googlesheets", tools: 40, reads: 12 };
			await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
			expect(words(dialog())).toMatch(/Google Sheets is connected/);
			expect(words(dialog())).toMatch(/composio-googlesheets is added with 40 tools, 12 of them read-only/);
			expect(document.getElementById("dlg-cancel"), "the result has only Done").toBeNull();
		} finally {
			vi.useRealTimers();
		}
		await act(async () => { (document.getElementById("dlg-go") as HTMLButtonElement).click(); });
		await settle(4);
		// A second sign-in, cancelled: the server is told, and the dialog goes.
		polled = { state: "waiting" };
		await act(async () => { button(s.root, "Connect")!.click(); });
		await settle(6);
		await act(async () => { (document.getElementById("dlg-cancel") as HTMLButtonElement).click(); });
		await settle(6);
		expect(forgot).toEqual(["ca_9"]);
		expect(dialog()).toBeNull();
	});

	test("the table's Remove on one of its apps asks through the plugin and removes it there; a name it does not list goes to the core", async () => {
		const s = await composio(() => ({ key: true, local: true, apps: [{ slug: "gmail", name: "Gmail", app: "composio-gmail", here: true }], pending: [] }), [GMAIL]);
		const removed: Any[] = [];
		s.on("POST", "/api/plugins/composio/remove", (c) => (removed.push(c.body), { ok: true }));
		expect(s.host.pluginRemovesApp("composio", "composio-other"), "not one Composio lists").toBe(false);
		let took = false;
		await act(async () => { took = s.host.pluginRemovesApp("composio", "composio-gmail"); });
		expect(took).toBe(true);
		expect(words(document.querySelector(".dlg"))).toMatch(/Remove composio-gmail\?.*deleted here and at Composio \(Gmail\)/);
		expect(removed, "nothing before the dialog's Remove").toEqual([]);
		await act(async () => { (document.getElementById("dlg-go") as HTMLButtonElement).click(); });
		await settle(6);
		expect(removed).toEqual([{ app: "composio-gmail", release: true }]);
		expect(s.calls.some((c: Any) => c.method === "GET" && c.path === "/api/connections"), "the core's table is read again").toBe(true);
	});

	test("the API key goes from the field to the server and the field is emptied; the page keeps no copy", async () => {
		let key = false;
		const s = await composio(() => ({ key, local: true, apps: [], pending: [] }), []);
		const sent: Any[] = [];
		s.on("POST", "/api/plugins/composio/key", (c) => (sent.push(c.body), (key = true), {}));
		const box = s.root.querySelector('input[aria-label="Composio API key"]') as HTMLInputElement;
		box.value = "ak_secret_value";
		await act(async () => { button(s.root, "Save key")!.click(); });
		await settle(6);
		expect(sent).toEqual([{ value: "ak_secret_value" }]);
		expect(box.value, "the field is emptied before the request leaves").toBe("");
		expect(document.body.innerHTML).not.toMatch(/ak_secret_value/);
		expect(s.root.querySelector('input[aria-label="Composio API key"]'), "with a key, the catalogue shows instead").toBeNull();
	});
});
