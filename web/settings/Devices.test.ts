// The Devices card on Settings, System: the list, a link with its QR code, Remove and Sign out everywhere.
import assert from "node:assert/strict";
import { test } from "vitest";
import { findAll, fire, pageText } from "../test/legacy-dom.ts";
import { persona } from "../test/page.ts";
import { settingsShell } from "./test-shell.ts";

const settings = () => ({ model: { configured: false, state: "unreachable", why: "no model" }, plugins: { key: "absent", items: [], missing: [] }, computer: { version: "1.2.0", sha: null, house: "~/Bots", started_at: "a", secrets: { kind: "keychain" } }, update: null });
const PHONE = { id: "aaaaaaaaaaaa", name: "My phone", added: "2026-12-01T10:00:00.000Z", seen: "2026-12-20" };
const view = (over: Record<string, unknown> = {}) => ({ devices: [PHONE], current: null, can: true, where: "http://127.0.0.1:7766/#/settings", origins: ["https://bots.tail.ts.net", "http://127.0.0.1:7766"], ...over });

async function shell(devices: () => unknown) {
	const s = await settingsShell(settings, "#/", [persona()]);
	s.page.on("GET", "/api/devices", () => ({ json: devices() }));
	await s.page.go("#/settings/system");
	const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); await s.draw(); };
	await settle();
	const button = (label: string) => findAll(s.root, (n) => n.tag === "button" && pageText(n).trim() === label)[0];
	const posts = () => s.page.calls.filter((c) => c.method === "POST");
	return { ...s, text: () => pageText(s.root), button, settle, posts };
}

test("Devices: the list, and a link for a new device with its QR code and address", async () => {
	const s = await shell(() => view());
	assert.match(s.text(), /Devices.*My phone\s*Let in .*2026, last used .*2026\./s);
	assert.equal(s.button("Make a link").attrs.disabled, true, "a name first");
	const input = findAll(s.root, (n) => n.tag === "input" && n.attrs["aria-label"] === "Name of the device")[0];
	fire(input, "change", { target: { value: "Tablet" } });
	await s.settle();
	s.page.on("POST", "/api/devices/link", () => ({ json: { code: "c".repeat(32), expires_in: 120, links: [{ origin: "https://bots.tail.ts.net", url: "https://bots.tail.ts.net/#/signin/" + "c".repeat(32) }, { origin: "http://127.0.0.1:7766", url: "http://127.0.0.1:7766/#/signin/" + "c".repeat(32) }] } }));
	fire(s.button("Make a link"), "click");
	await s.settle();
	assert.deepEqual(s.posts()[0].body, { name: "Tablet" });
	assert.match(s.text(), /Open this on Tablet: scan the code with its camera, or send it the link\. It works once, for two minutes\./);
	assert.match(s.text(), /https:\/\/bots\.tail\.ts\.net\/#\/signin\/c{32}/, "the address another device can reach is the one shown");
	assert.equal(findAll(s.root, (n) => n.tag === "svg" && n.attrs["aria-label"] === "QR code of the link for Tablet").length, 1);
});

test("Devices: Remove asks first; Sign out everywhere shows the server's sentence, then keeps the new token it is handed", async () => {
	let list = [PHONE];
	const s = await shell(() => view({ devices: list }));
	fire(s.button("Remove"), "click");
	await s.settle();
	assert.match(s.text(), /Remove My phone\?\s*It is signed out at once, and its notifications stop\./);
	assert.equal(s.posts().length, 0);
	s.page.on("POST", "/api/devices/aaaaaaaaaaaa/revoke", () => { list = []; return { json: { removed: true, self: false } }; });
	fire(s.button("Remove My phone"), "click");
	await s.settle();
	assert.match(s.text(), /No other device yet\./);
	let asked = 0;
	s.page.on("POST", "/api/devices/signout", (c: { body?: { confirm?: boolean } }) => (c.body?.confirm ? { json: { signed_out: true, devices: 0, token: "f".repeat(64) } } : (asked++, { json: { needs_confirm: true, error: "Every browser is signed out." } })));
	fire(s.button("Sign out everywhere"), "click");
	await s.settle();
	assert.equal(asked, 1);
	assert.match(s.text(), /Sign out everywhere\?\s*Every browser is signed out\./);
	fire(s.button("Sign out everywhere"), "click");
	await s.settle();
	assert.equal(localStorage.getItem("bots.token"), "f".repeat(64));
	assert.match(s.text(), /This browser keeps working\./);
});

test("Devices: a browser that is not the owner's own device reads the list and may only sign itself out", async () => {
	const s = await shell(() => view({ can: false, current: "aaaaaaaaaaaa" }));
	assert.match(s.text(), /My phone\s*This browser\.\s+Let in/);
	assert.match(s.text(), /Devices are let in and removed on the computer bots runs on/);
	assert.equal(s.button("Make a link"), undefined);
	assert.equal(s.button("Sign out everywhere"), undefined);
	assert.ok(s.button("Sign out this browser"));
});

test("Devices: agents are listed with who let them in; removing a device names what goes with it and what stays, and an agent is removed alone", async () => {
	let agents = [{ plugin: "mcp-server", id: "A1", name: "Claude Code", kind: "agent", added: "2026-12-02T10:00:00.000Z", last_used: null, by: PHONE.id, stays: false }, { plugin: "companion", id: "C1", name: "Desk", kind: "companion", added: "2026-12-03T10:00:00.000Z", last_used: "2026-12-20T10:00:00.000Z", stays: true }];
	const s = await shell(() => view({ devices: [PHONE, { ...PHONE, id: "bbbbbbbbbbbb", name: "Tablet", by: PHONE.id }], access: agents }));
	assert.match(s.text(), /Claude Code\s*Agent\. Let in .*2026 from My phone, not used yet\./);
	assert.match(s.text(), /Desk\s*Companion\. Let in .*2026, last used .*2026\./);
	assert.match(s.text(), /Tablet\s*Let in .*2026 from My phone/);
	fire(s.button("Remove"), "click");
	await s.settle();
	assert.match(s.text(), /Claude Code, which it let in, is shut out too\. It also let in Tablet, which stays: remove what you do not know\./);
	fire(s.button("Cancel"), "click");
	await s.settle();
	const removes = findAll(s.root, (n) => n.tag === "button" && pageText(n).trim() === "Remove");
	fire(removes[2], "click");
	await s.settle();
	s.page.on("POST", "/api/devices/access/mcp-server/A1/revoke", () => { agents = agents.slice(1); return { json: { removed: true } }; });
	fire(s.button("Remove Claude Code"), "click");
	await s.settle();
	assert.equal(s.posts().length, 1);
	assert.doesNotMatch(s.text(), /Claude Code/);
});
