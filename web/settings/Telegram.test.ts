// The Telegram tab of Settings (plugins/telegram/ui/telegram.js), drawn by the real page over a fake plugin route: from no token to a paired account,
// what another device may not do, and a token that never comes back to the page.
import assert from "node:assert/strict";
import path from "node:path";
import { act } from "react";
import { test } from "vitest";
import { settle, shellPage, words } from "../test/page.ts";

type Status = { token: boolean; bot: string | null; paired: { name: string; at: string } | null; code: { value: string; expires: string; link: string } | null; to: string | null; forward: boolean; problem: string | null; bots: { id: string; name: string }[]; local: boolean };

async function tab(start: Partial<Status>) {
	const s = await shellPage();
	const mod = await import(/* @vite-ignore */ path.join(import.meta.dirname, "..", "..", "plugins", "telegram", "ui", "telegram.js"));
	(await import("../plugins/host.ts")).setImporter(async () => mod);
	let status: Status = { token: false, bot: null, paired: null, code: null, to: null, forward: false, problem: null, bots: [{ id: "chief", name: "Chief" }, { id: "gardener", name: "Gardener" }], local: true, ...start };
	const set = (x: Partial<Status>) => (status = { ...status, ...x });
	s.on("GET", "/api/settings", () => ({ model: { configured: false, state: "unreachable" }, plugins: { key: "listed", items: [], missing: [] }, computer: { house: "~", secrets: { kind: "keychain" } } }));
	s.on("GET", "/api/plugins/telegram/status", () => status);
	s.on("POST", "/api/plugins/telegram/token", () => set({ token: true, bot: "my_house_bot" }));
	s.on("POST", "/api/plugins/telegram/pair", () => set({ code: { value: "ABCD-2345", expires: new Date(Date.now() + 600_000).toISOString(), link: "https://t.me/my_house_bot?start=ABCD2345" } }));
	s.on("POST", "/api/plugins/telegram/forward", (c) => set({ forward: c.body.on }));
	s.on("POST", "/api/plugins/telegram/to", (c) => set({ to: c.body.bot }));
	s.on("POST", "/api/plugins/telegram/unpair", () => set({ paired: null, forward: false }));
	s.S.pages = [{ plugin: "telegram", id: "telegram", label: "Telegram", module: "telegram.js", styles: [], place: "settings" }];
	await s.go("#/settings/plugin/telegram/telegram");
	await settle(8);
	const page = () => s.root.querySelector(".tg-page")!;
	const button = (t: string, at: ParentNode = page()) => [...at.querySelectorAll("button")].find((b) => b.textContent!.trim() === t) as HTMLButtonElement | undefined;
	const press = async (b: HTMLElement) => { await act(async () => b.click()); await settle(8); };
	const type = async (el: HTMLInputElement | HTMLSelectElement, v: string) => {
		await act(async () => {
			Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, v);
			el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
		});
		await settle(4);
	};
	const posts = () => s.calls.filter((c) => c.method === "POST" && c.path.startsWith("/api/plugins/telegram/")).map((c) => [c.path.split("/").pop(), c.body]);
	return { s, page, button, press, type, posts };
}

test("from nothing: the page says Telegram can read it, takes the token in a password field, and shows a code with a link that carries it", async () => {
	const t = await tab({});
	assert.match(words(t.page()), /Telegram can read these messages\. ?Chats with a Telegram bot are not end-to-end encrypted/);
	const input = t.page().querySelector('input[data-key="telegram:token"]') as HTMLInputElement;
	assert.equal(input.type, "password");
	assert.equal(t.button("Save")!.disabled, true);
	await t.type(input, " 123:abc ");
	await t.press(t.button("Save")!);
	assert.deepEqual(t.posts(), [["token", { token: "123:abc" }]]);
	assert.equal(t.page().querySelector("input"), null, "the token's field is gone, and the token with it");
	await t.press(t.button("Get a code")!);
	assert.equal(t.page().querySelector(".tg-code")!.textContent, "ABCD-2345");
	assert.ok(t.page().querySelector('a[href="https://t.me/my_house_bot?start=ABCD2345"]'));
});

test("paired: the bot that gets the messages, the switch that is off, and Unpair that asks first", async () => {
	const t = await tab({ token: true, bot: "my_house_bot", paired: { name: "Al (@al_x)", at: "2026-12-25T10:00:00Z" } });
	assert.match(words(t.page()), /Al \(@al_x\)/);
	await t.type(t.page().querySelector("select")!, "gardener");
	const sw = () => t.page().querySelector('[role="switch"]') as HTMLButtonElement;
	assert.equal(sw().getAttribute("aria-checked"), "false");
	await t.press(sw());
	assert.equal(sw().getAttribute("aria-checked"), "true");
	await t.press(t.button("Unpair")!);
	assert.deepEqual(t.posts().map(([p]) => p), ["to", "forward"], "asked first");
	await t.press(t.button("Unpair", document.querySelector('[role="dialog"], [role="alertdialog"], dialog')!)!);
	assert.deepEqual(t.posts(), [["to", { bot: "gardener" }], ["forward", { on: true }], ["unpair", {}]]);
	assert.match(words(t.page()), /2\. Pair your account/);
});

test("on another device nothing can be set up, and turning things off still can", async () => {
	const t = await tab({ token: true, bot: "my_house_bot", local: false });
	assert.equal(t.button("Get a code"), undefined);
	assert.equal(t.button("Replace the token"), undefined);
	assert.ok(t.button("Turn off"));
	assert.match(words(t.page()), /from the computer bots runs on/);
});
