// Sending from the chat and Home over the real controller, with the settings shared by the two composers.
import { act, fireEvent } from "@testing-library/react";
import { expect, test } from "vitest";
import { persona, settle, shellPage } from "../test/page.ts";

async function page() {
	const s = await shellPage();
	const mod = await import("../../plugins/follow-ups/ui/follow-ups.js");
	(await import("../plugins/host.ts")).setImporter(async () => mod);
	s.S.pages = ["general", "setup-section", "composer", "message-status"].map((place) => ({
		id: place, plugin: "follow-ups", module: "follow-ups.js", label: "Follow-ups", place,
	}));
	let modes = { default: "steer", overrides: {} };
	s.on("GET", "/api/plugins/follow-ups/defaults", () => modes);
	s.on("POST", "/api/plugins/follow-ups/defaults", ({ body }) => modes = { default: "queue", overrides: body.persona && body.mode ? { ops: body.mode } : {} });
	s.S.personas = [persona({ running: true }), persona({ id: "desk", name: "Desk" })];
	s.on("GET", "/api/personas/ops/setup", () => ({ session: "fresh", skills: [], jobs: [], instructions: "", memory: "" }));
	s.on("POST", "/api/messages", ({ body }) => ({ id: body.text, to: body.to, from: s.S.owner.id, body: body.text, created: new Date().toISOString(), steered: body.mode === "steer" }));
	const mode = () => s.root.querySelector<HTMLSelectElement>('select[aria-label="Follow-up mode"]')!;
	const set = async (value: string) => {
		fireEvent.change(mode(), { target: { value } });
		await settle();
		expect(mode().value).toBe(value);
	};
	const sent = () => s.calls.filter((c) => c.method === "POST" && c.path === "/api/messages").map((c) => c.body);
	const type = (text: string) => {
		const ta = s.root.querySelector(".composer textarea")!;
		fireEvent.change(ta, { target: { value: text } });
		return ta;
	};
	return { ...s, mode, set, sent, type };
}

test("Enter follows the global setting, Setup can override it or inherit again, and Command+Enter only reverses one send", async () => {
	const s = await page();

	await s.go("#/settings");
	expect(s.mode().value).toBe("steer");
	await s.set("queue");
	const send = async (text: string, metaKey = false) => {
		const ta = s.type(text);
		await act(async () => { fireEvent.keyDown(ta, { key: "Enter", metaKey }); });
	};
	await s.go("#/p/ops");
	await send("first");
	await send("second", true);
	await send("third");
	expect(s.sent().map((b) => b.mode)).toEqual(["queue", "steer", "queue"]);
	expect(s.text()).toContain("Queued");
	expect(s.text()).toContain("Steered");
	await s.go("#/p/ops/setup");
	expect(s.mode().value).toBe("");
	expect(s.mode().options[0].text).toContain("Queue");
	await s.set("steer");
	await s.go("#/p/ops");
	await send("fourth");
	await send("fifth", true);
	expect(s.sent().slice(-2).map((b) => b.mode)).toEqual(["steer", "queue"]);
	await s.go("#/p/ops/setup");
	await s.set("");
	expect(s.calls.filter((c) => c.method === "POST" && c.path === "/api/plugins/follow-ups/defaults").map((c) => c.body)).toEqual([{ mode: "queue" }, { persona: "ops", mode: "steer" }, { persona: "ops", mode: null }]);
	await s.go("#/p/ops");
	expect(s.root.querySelector(".follow-ups .primary")?.getAttribute("aria-label")).toBe("Queue");
});

test("Home follows the selected bot, leaves newlines and IME alone, and can queue by button", async () => {
	const s = await page();
	await s.go("#/");
	const pick = (value: string) => fireEvent.change(s.root.querySelector('select[aria-label="Send to"]')!, { target: { value } });
	pick("desk");
	expect(s.root.querySelector(".composer .send")).toBeTruthy();
	pick("ops");
	expect(s.root.querySelector(".follow-ups .primary")?.getAttribute("aria-label")).toBe("Steer");
	const ta = s.type("later");
	fireEvent.keyDown(ta, { key: "Enter", shiftKey: true, metaKey: true });
	fireEvent.keyDown(ta, { key: "Enter", isComposing: true });
	expect(s.sent()).toEqual([]);
	await act(async () => { fireEvent.click(s.root.querySelector('button[aria-label="Queue"]')!); });
	expect(s.sent()).toEqual([{ to: "ops", text: "later", mode: "queue" }]);
});

test("a busy bot without a composer plugin keeps Send and makes no preference request", async () => {
	const s = await shellPage();
	s.S.personas = [persona({ running: true })];
	await s.go("#/p/ops");
	expect(s.root.querySelector(".composer .send")).toBeTruthy();
	expect(s.root.querySelector(".follow-ups")).toBeNull();
	expect(s.calls.some((c) => c.path.includes("follow-ups"))).toBe(false);
});
