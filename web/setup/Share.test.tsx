// Sharing a persona on the page: the Export card on a persona's Setup page downloads the zip and says what stayed, and Import a bot on the
// Bots page sends a GitHub address or a zip and points at the card it left on Approvals.
import { expect, test, vi } from "vitest";
import { fire, pageText } from "../test/legacy-dom.ts";
import { persona, settle, startPage } from "../test/page.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
const setupOf = { session: "fresh", connections: [], mcp: [], skills: [], instructions: "", memory: "", jobs: [], reflect: "off", delete: null };

async function page() {
	const s = await startPage();
	s.S.owner = { id: "alex", name: "Alex" };
	s.S.personas = [persona({ id: "admin", name: "Admin" }), persona({})];
	s.on("GET", "/api/personas", () => ({ personas: s.S.personas, owner: s.S.owner }));
	s.on("GET", "/api/personas/ops/setup", () => setupOf);
	s.on("GET", "/api/personas/ops/skills", () => ({ skills: [], archived: [] }));
	s.on("GET", "/api/connections", () => ({ connections: [], invalid: {}, local: true, here: true, version: "v1", writable: true }));
	return s;
}
const button = (root: Element, label: string | RegExp) => [...root.querySelectorAll("button")].find((b) => (typeof label === "string" ? pageText(b).trim() === label : label.test(pageText(b).trim()))) as HTMLButtonElement;
const words = (n: Element) => (n.textContent ?? "").replace(/\s+/g, " ").trim();

test("Export on the Setup page: the zip is handed to the browser, and the card says what stayed here and what to read", async () => {
	const s = await page();
	const made: Blob[] = [];
	vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: (b: Blob) => (made.push(b), "blob:x"), revokeObjectURL: () => {} }));
	s.on("GET", "/api/personas/ops/export", () => ({ file: "ops.zip", zip: btoa("PK fake"), files: ["persona.md", "skills/a.md", "README.md"], left_out: ["its memory (memory.md) and what it learned about you"], scrubbed: 1, warnings: ["persona.md names you once (Alex): read it before you share it"] }));
	s.at("#/p/ops/setup");
	await s.draw();
	expect(pageText(s.root)).toMatch(/Download a copy of .* that someone else can import/);
	await fire(button(s.root, /^Export /), "click");
	await settle(4);
	expect(s.calls.some((c: any) => c.method === "GET" && c.path === "/api/personas/ops/export")).toBe(true);
	expect(made.length).toBe(1);
	expect(made[0].type).toBe("application/zip");
	const text = pageText(s.root);
	expect(text).toMatch(/Downloaded ops\.zip: persona\.md and 1 skill, with a README\./);
	expect(text).toMatch(/persona\.md names you once \(Alex\): read it before you share it\./);
	expect(text).toMatch(/What stayed here/);
});

test("Export is not offered for the admin", async () => {
	const s = await page();
	s.on("GET", "/api/personas/admin/setup", () => setupOf);
	s.on("GET", "/api/personas/admin/skills", () => ({ skills: [], archived: [] }));
	s.at("#/p/admin/setup");
	await s.draw();
	expect(pageText(s.root)).not.toMatch(/Download a copy/);
});

test("Import a bot on the Bots page: a GitHub address is sent, the answer points at Approvals; a refusal is said in the form", async () => {
	const s = await page();
	const posts: any[] = [];
	let refuse = true;
	s.on("POST", "/api/personas/import", (c: any) => {
		posts.push(c.body);
		return refuse ? { status: 400, json: { error: "only an https address is imported" } } : { id: "prop_1", target: "greeter", skills: ["morning"], notes: ["its schedule arrives off (0 9 * * *): turn it on under When it runs on its Setup page"], warnings: [] };
	});
	s.at("#/bots");
	await s.draw();
	const pick = s.root.querySelector(".bots-pick") as Element;
	await fire(button(pick, "import one"), "click");
	const url = pick.querySelector("#import-url") as HTMLInputElement;
	expect(url).not.toBeNull();
	expect(button(pick, "Import").disabled, "nothing to send yet").toBe(true);
	await fire(url, "input", { target: { value: "http://github.com/o/r" } });
	await fire(button(pick, "Import"), "click");
	await settle(4);
	expect(pageText(pick)).toMatch(/only an https address is imported/);
	refuse = false;
	await fire(url, "input", { target: { value: "https://github.com/o/r/tree/main/greeter" } });
	await fire(button(pick, "Import"), "click");
	await settle(4);
	expect(posts.at(-1)).toEqual({ url: "https://github.com/o/r/tree/main/greeter" });
	expect(words(pick)).toMatch(/A card to create greeter with 1 skill waits for you\. Nothing is written until you approve it\./);
	expect(pick.querySelector('a[href="#/approvals"]')).not.toBeNull();
	await fire(button(pick, "Done"), "click");
	expect(words(pick)).toMatch(/To add a bot, ask admin, or import one\./);
});
