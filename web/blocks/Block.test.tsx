// The display block as the chat draws it: every component, text only, numbers right-aligned, Stats and Tags grouped, and in the chat in
// place of the message's plain text.
import { render } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { readBlock, type Block as BlockData } from "../../src/block.ts";
import { persona, shellPage } from "../test/page.ts";
import { Block } from "./Block.tsx";

const block = (src: string, words?: string) => {
	const b = readBlock(src, words);
	if ("path" in b) throw new Error(JSON.stringify(b));
	return b as BlockData;
};

const ALL = block(`root = Card("Week", [Stat("Runs", "19", "+3", "good"), Stat("Failed", "2", "+2", "bad"), Callout("warn", "Tuesday missed", "disk full"), plan, files, t, chart, Tag("draft"), Tag("ok", "good")])
plan = Steps([Step("Export", "142 posts", "done"), Step("Convert", null, "now"), Step("Publish")])
files = EntityList([Item("taxes.pdf", "2.1 MB"), Item("notes.md")])
t = Table(["Folder", "Files", "Size"], [["Documents", "214", "1.2 GB"], ["Desktop", "12", "31 MB"]])
chart = BarChart("Minutes", [Bar("Mon", 12), Bar("Tue", 6)], "min")`, "Here is the week.");

describe("a block", () => {
	test("draws every component as text, with nothing to press and no link", () => {
		const { container } = render(<Block block={ALL} persona="ops" />);
		const text = container.textContent!;
		for (const s of ["Here is the week.", "Week", "Runs", "19", "+3", "Tuesday missed", "disk full", "Export", "142 posts", "Convert", "Publish", "taxes.pdf", "2.1 MB", "Documents", "1.2 GB", "Minutes", "12 min", "draft"]) expect(text).toContain(s);
		expect(container.querySelectorAll("a, button, input, img, script").length).toBe(0);
		expect(container.querySelector(".bk")!.getAttribute("style")).toMatch(/--h:/);
	});

	test("Stats next to each other share one row, and so do Tags", () => {
		const { container } = render(<Block block={ALL} persona="ops" />);
		expect(container.querySelectorAll(".bk-stats").length).toBe(1);
		expect(container.querySelectorAll(".bk-stats .bk-stat").length).toBe(2);
		expect(container.querySelectorAll(".bk-tags").length).toBe(1);
		expect(container.querySelector(".bk-stat.t-bad .bk-stat-value")!.textContent).toBe("2");
	});

	test("a step says its state to a screen reader; a column of numbers is right-aligned, one of words is not", () => {
		const { container } = render(<Block block={ALL} persona="ops" />);
		const steps = [...container.querySelectorAll(".bk-step")];
		expect(steps.map((s) => s.className)).toEqual(["bk-step s-done", "bk-step s-now", "bk-step s-todo"]);
		expect(steps[0].textContent).toContain(", done");
		const head = [...container.querySelectorAll(".bk-table th")].map((th) => th.className);
		expect(head).toEqual(["", "num", "num"]);
		expect(container.querySelector(".bk-bar")!.getAttribute("aria-label")).toBe("Mon: 12 min");
	});

	test("text that looks like markup stays text", () => {
		const b = block(`root = Card("<b>x</b>", [Stat("<img src=x>", "1"), Stat("b", "2")])`);
		const { container } = render(<Block block={b} persona="ops" />);
		expect(container.querySelector("b, img")).toBeNull();
		expect(container.textContent).toContain("<img src=x>");
	});
});

describe("in the chat", () => {
	test("a persona's message with a block shows the block, not its plain text; one without shows its text", async () => {
		const s = await shellPage();
		s.S.personas = [persona()];
		const b = block(`root = Card("Disk", [Stat("Free", "85%"), Stat("Used", "15%")])`, "Space is fine.");
		s.S.messages = [
			{ id: "m1", from: "ops", to: "alex", thread: "m1", created: "2026-12-01T10:00:00Z", kind: "message", body: "Space is fine.\n\n**Disk**\n\n- Free: 85%\n- Used: 15%", block: b },
			{ id: "m2", from: "ops", to: "alex", thread: "m2", created: "2026-12-01T10:01:00Z", kind: "message", body: "Plain words." },
		];
		s.at("#/p/ops");
		await s.draw();
		const msgs = [...s.root.querySelectorAll(".msg.them")];
		expect(msgs[0].querySelector(".bk")).not.toBeNull();
		expect(msgs[0].textContent).not.toContain("- Free: 85%");
		expect(msgs[0].textContent).toContain("Space is fine.");
		expect(msgs[1].querySelector(".bk")).toBeNull();
		expect(msgs[1].textContent).toContain("Plain words.");
	});
});
