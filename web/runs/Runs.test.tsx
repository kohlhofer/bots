// The Runs list, a run's page, the steps in words, and the live line a run.live event draws (ported from test/state2-ui and ui-surface).
import { act } from "react";
import { describe, expect, test } from "vitest";
import { persona, shellPage, words } from "../test/page.ts";
import { stepText } from "./Steps.tsx";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
type Page = Awaited<ReturnType<typeof shellPage>>;

const run = (id: string, extra: Record<string, unknown> = {}) => ({ id, persona: "ops", status: "succeeded", started: "2026-11-20T09:00:00", duration_ms: 1000, triggers: ["alex"], consumed: [], ...extra });
const statusCls = (root: Element | null, word: RegExp) => [...(root?.querySelectorAll('[class^="status-"]') ?? [])].filter((n) => word.test(words(n))).map((n) => n.className);
const bar = (s: Page) => s.root.querySelector(".col .bar");
const main = (s: Page) => s.root.querySelector(".col main");
const at = async (s: Page, hash: string) => { s.at(hash); await s.draw(); };

describe("a run's page", () => {
	test("uses the transcript it holds only for its own run", async () => {
		const s = await shellPage();
		s.S.tx = { run: run("A"), messages: [] };
		await at(s, "#/runs/B");
		expect(words(main(s)), "another run's transcript is not shown").toMatch(/Loading…/);
		await at(s, "#/runs/A");
		expect(words(main(s))).not.toMatch(/Loading…/);
	});

	test("a run that stopped partway with its context full says so on the list and the run bar in the warn class; a failed one says context full", async () => {
		const s = await shellPage();
		const { statusWord } = await s.mod("status");
		expect(statusWord("context_full")).toBe("context full");
		s.S.runsDate = "";
		s.S.runs = [run("A", { context_stopped: true }), run("B")];
		s.S.dayRuns = null;
		await at(s, "#/feed/runs");
		const text = words(main(s));
		expect(text).toMatch(/stopped partway \(context full\)/);
		expect(text).not.toMatch(/finished early/);
		expect(text.match(/finished/g)!.length, "the other run is plain finished").toBe(1);
		expect(statusCls(main(s), /partway/), "the warn class, not the green one").toEqual(["status-partial"]);
		s.S.tx = { run: run("A", { context_stopped: true }), messages: [] };
		await at(s, "#/runs/A");
		expect(statusCls(bar(s), /partway/), "the run bar says the same").toEqual(["status-partial"]);
		expect(words(main(s))).toMatch(/may not have finished/);
		// A run that failed with its context full says so once: no "may not have finished" under it.
		s.S.tx = { run: run("C", { status: "failed", outcome: "context_full", context_stopped: true, error: "the run's context filled before it saved or sent anything" }), messages: [] };
		await at(s, "#/runs/C");
		const failed = words(s.root.querySelector(".col"));
		expect(failed).toMatch(/the run's context filled before it saved or sent anything/);
		expect(failed).not.toMatch(/may not have finished/);
	});

	test("lists the run's decisions in plain words, and no Decisions heading for a run with none", async () => {
		const s = await shellPage();
		s.on("GET", /^\/api\/runs\/A\/decisions/, () => ({ decisions: [{ at: "2026-11-20T09:00:05", kind: "card", source: "card", persona: "ops", run: "A", op: "github/create_issue", reason: "", card: "mcp_1", text: "github/create_issue asked on card mcp_1: Alex did not start this run alone." }] }));
		s.on("GET", /^\/api\/runs\/B\/decisions/, () => ({ decisions: [] }));
		s.S.tx = { run: run("A"), messages: [] };
		await s.go("#/runs/A");
		const text = words(main(s));
		expect(text).toMatch(/Decisions/);
		expect(text).toMatch(/asked on card mcp_1: Alex did not start this run alone\./);
		expect(s.calls.some((c) => c.path.startsWith("/api/runs/A/decisions?date=2026-11-20")), "the run's own day").toBe(true);
		s.S.tx = { run: run("B"), messages: [] };
		await s.go("#/runs/B");
		expect(words(main(s))).not.toMatch(/Decisions/);
	});

	test("says how many tool results the model stopped seeing, and the transcript marks where", async () => {
		const s = await shellPage();
		const r = run("A", { cleared: { results: 12, bytes: 150_000 } });
		s.S.tx = { run: r, messages: [{ type: "marker", kind: "clear", results: 12, bytes: 150_000 }] };
		await at(s, "#/runs/A");
		const text = words(main(s));
		expect(text).toMatch(/To make room, .* stopped seeing 12 older tool results \(146 KB\); the transcript below still has them\./);
		expect(text).toMatch(/12 older tool results \(146 KB\) left the model’s context/);
		s.S.tx = { run: { ...r, cleared: undefined }, messages: [] };
		await s.draw();
		expect(words(main(s))).not.toMatch(/To make room/);
	});

	test("a run whose session was pruned says so and shows what recall keeps, or that nothing was kept", async () => {
		const s = await shellPage();
		s.S.tx = { run: run("A"), messages: [], pruned: { days: 90, text: "Run: You woke for: 1 new message.\n\nbots_send returned: sent" } };
		await at(s, "#/runs/A");
		const text = words(main(s));
		expect(text).toMatch(/ended more than 90 days ago, so its full transcript was removed\. What recall keeps of it:/);
		expect(main(s)!.querySelector(".md pre")!.textContent).toMatch(/bots_send returned: sent/);
		expect(text).not.toMatch(/Nothing in the transcript/);
		s.S.tx = { run: run("A"), messages: [], pruned: { days: 90 } };
		await s.draw();
		expect(words(main(s))).toMatch(/Nothing of it was kept\./);
		expect(main(s)!.querySelector(".md pre")).toBeNull();
	});

	test("a run that stopped partway reads so in the transcript's end line, not finished (Setup's last run: test/state2-ui.test.ts)", async () => {
		const s = await shellPage();
		s.S.tx = { run: run("A", { context_stopped: true }), messages: [{ type: "idle", outcome: "succeeded" }] };
		await at(s, "#/runs/A");
		expect(words(main(s))).toMatch(/Ended: stopped partway \(context full\)/);
		s.S.tx = { run: run("A"), messages: [{ type: "idle", outcome: "succeeded" }] };
		await s.draw();
		expect(words(main(s))).toMatch(/Ended: finished/);
	});
});

describe("steps", () => {
	test("say what the surface tools and bots_show did, in plain words", () => {
		expect(stepText("bots_ui_choice", {}, true)).toBe("asked you a question with buttons");
		expect(stepText("bots_ui_form", {}, false)).toBe("showing you a form");
		expect(stepText("bots_show", {}, true)).toBe("showed you a block");
		expect(stepText("bots_show", {}, false)).toBe("showing you a block");
	});
});

describe("the live line", () => {
	const live = { source: "bots", type: "run.live", persona: "ops", run: "R1", data: { text: "Hello wor", tools: [{ name: "read_file", status: "running" }, { name: "bots_send", status: "done" }] } };
	async function running() {
		const s = await shellPage();
		s.S.personas = [persona({ running: true }), persona({ id: "chief", name: "Chief" })];
		s.S.status = { running: [{ persona: "ops", run: "R1" }], pending: [], model: "ok" };
		s.S.runs = [run("R1", { status: "running" })];
		return s;
	}
	const fire = async (s: Page, ev: Any) => { const { onEvent } = await s.mod("events"); await act(() => { onEvent(ev); }); };

	test("a run.live for the chat on screen draws the answer being written and the tools still running", async () => {
		const s = await running();
		await at(s, "#/p/ops");
		expect(words(s.root.querySelector("#live-text"))).toBe("");
		await fire(s, live);
		expect(words(s.root.querySelector("#live-text"))).toBe("Hello wor");
		expect(words(s.root.querySelector("#live-tools")), "a running tool, not one that is done").toBe("reading a file …");
		await fire(s, { ...live, data: { text: "Hello world", tools: [] } });
		expect(words(s.root.querySelector("#live-text"))).toBe("Hello world");
		expect(words(s.root.querySelector("#live-tools"))).toBe("");
	});

	test("a run.live for the run on screen draws it on the run's page", async () => {
		const s = await running();
		s.S.tx = { run: run("R1", { status: "running" }), messages: [] };
		await at(s, "#/runs/R1");
		await fire(s, live);
		expect(words(s.root.querySelector("#live-text"))).toBe("Hello wor");
		expect(words(s.root.querySelector("#live-tools"))).toBe("reading a file …");
	});

	test("a run.live for another page draws nothing: it is kept for when its chat opens", async () => {
		const s = await running();
		await at(s, "#/p/chief");
		await fire(s, live);
		expect(s.root.querySelector("#live-text")).toBeNull();
		await at(s, "#/feed/runs");
		await fire(s, live);
		expect(s.root.querySelector("#live-text")).toBeNull();
		// Kept: the chat shows it once it opens.
		await at(s, "#/p/ops");
		expect(words(s.root.querySelector("#live-text"))).toBe("Hello wor");
	});
});
