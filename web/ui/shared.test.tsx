// The pieces more than one page draws: the composer, a message's attachments, and Pass it on (ported from the node tests of the legacy
// composer, files and messages modules).
import { act, fireEvent, render } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { persona, settle, shellPage } from "../test/page.ts";

const enter = (el: Element) => act(() => { fireEvent.keyDown(el, { key: "Enter" }); });

describe("the composer", () => {
	test("a send in flight keeps the composer off, so a second Enter or press cannot send twice; once it is done the draft and files are cleared", async () => {
		const s = await shellPage();
		const { Composer } = await import("../chat/Composer.tsx");
		const ui = await import("../state/ui.ts");
		let release!: () => void;
		const gate = new Promise<void>((r) => { release = r; });
		const sent: string[] = [];
		const { container } = render(<Composer id="ops" placeholder="Message" onSend={async (text) => { sent.push(text); await gate; }} />);
		const ta = container.querySelector("textarea")!;
		await act(() => { fireEvent.change(ta, { target: { value: "hello" } }); });
		await enter(ta);
		await settle();
		expect(ui.sending.has("ops")).toBe(true);
		expect(ta.disabled).toBe(true);
		expect((container.querySelector(".send") as HTMLButtonElement).disabled).toBe(true);
		expect((container.querySelector(".attach") as HTMLButtonElement).disabled).toBe(true);
		await enter(ta);
		await act(() => { (container.querySelector(".send") as HTMLButtonElement).click(); });
		expect(sent).toEqual(["hello"]);
		release();
		await settle();
		expect(ui.sending.has("ops")).toBe(false);
		expect(ui.draft.ops).toBe("");
		expect(ta.value).toBe("");
		expect(ta.disabled).toBe(false);
		void s;
	});

	test("a failed send says why and leaves the text and the files, with the composer on again", async () => {
		await shellPage();
		const { Composer } = await import("../chat/Composer.tsx");
		const ui = await import("../state/ui.ts");
		const alerts: string[] = [];
		window.alert = (m?: unknown) => { alerts.push(String(m)); };
		ui.picked.ops = [{ file: new File(["x"], "a.txt"), thumb: "" }];
		const { container } = render(<Composer id="ops" placeholder="Message" onSend={async () => { throw new Error("down"); }} />);
		const ta = container.querySelector("textarea")!;
		await act(() => { fireEvent.change(ta, { target: { value: "keep me" } }); });
		await enter(ta);
		await settle();
		expect(alerts).toEqual(["down"]);
		expect(ui.draft.ops).toBe("keep me");
		expect(ui.picked.ops.length).toBe(1);
		expect(ui.sending.has("ops")).toBe(false);
		expect(ta.disabled).toBe(false);
		expect(ta.value).toBe("keep me");
	});
});

describe("attachments", () => {
	test("a picture and a video keep their node through a draw; another message gets its own; a file is a link", async () => {
		const s = await shellPage();
		s.on("GET", /^\/api\/files\?path=/, () => new Promise(() => {}));
		const { Files } = await import("./Files.tsx");
		const m = { id: "m1", from: "ops", to: "alex", created: "", body: "", attachments: ["a/pic.png", "a/clip.mp4", "a/notes.txt"] };
		const { container, rerender } = render(<Files m={m} />);
		const img = container.querySelector("img");
		const video = container.querySelector("video");
		expect(img && video).toBeTruthy();
		expect(container.querySelector("a.file")!.textContent).toBe("notes.txt");
		rerender(<Files m={{ ...m }} />);
		expect(container.querySelector("img")).toBe(img);
		expect(container.querySelector("video")).toBe(video);
		expect(img!.getAttribute("loading")).toBeNull();
	});

	test("a file that is gone says so and is fetched once across draws; a server error is fetched again by the next message that shows it", async () => {
		const s = await shellPage();
		let status = 404;
		s.on("GET", /^\/api\/files\?/, () => ({ status, json: {} }));
		const { Files } = await import("./Files.tsx");
		const fetches = () => s.calls.filter((c) => c.path.startsWith("/api/files")).length;
		const m = { id: "m1", from: "ops", to: "alex", created: "", body: "", attachments: ["x/a.png"] };
		const { container, rerender, unmount } = render(<Files m={m} />);
		await settle();
		rerender(<Files m={{ ...m }} />);
		await settle();
		expect(fetches()).toBe(1);
		expect(container.querySelector(".missing")!.textContent).toBe("a.png is no longer there");
		unmount();
		status = 503;
		(await import("../lib/net.ts")).resetForTest();
		s.calls.length = 0;
		const a = render(<Files m={m} />);
		await settle();
		a.unmount();
		render(<Files m={m} />);
		await settle();
		expect(fetches()).toBe(2);
	});
});

describe("Pass it on", () => {
	test("is offered for a known recipient only, POSTs to the message's pass route, and says Passing on… while it goes", async () => {
		const s = await shellPage();
		s.S.personas = [persona()];
		const { PassButton } = await import("./Actions.tsx");
		expect(render(<PassButton m={{ id: "a", from: "x", to: "alex", created: "", body: "", rerouted_from: "gone" }} />).container.textContent).toBe("");
		expect(render(<PassButton m={{ id: "a", from: "x", to: "alex", created: "", body: "", rerouted_from: "ops", passed_on: "x" }} />).container.textContent).toBe("");
		let release!: () => void;
		const gate = new Promise<void>((r) => { release = r; });
		s.on("POST", "/api/messages/a%20b/pass", async () => { await gate; return { ok: true }; });
		const m = { id: "a b", from: "x", to: "alex", created: "", body: "", rerouted_from: "ops" };
		const { container, rerender } = render(<PassButton m={m} />);
		const button = () => container.querySelector("button")!;
		expect(button().textContent).toBe("Pass it on to Ops");
		await act(() => { button().click(); });
		rerender(<PassButton m={{ ...m }} />);
		expect(button().textContent).toBe("Passing on…");
		expect(button().disabled).toBe(true);
		release();
		await settle();
		expect(s.calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual(["/api/messages/a%20b/pass"]);
	});
});
