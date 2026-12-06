// Activity: its kinds filter the page, a grant's use and a kept note offer Undo, a tool switch reads as a sentence, a pass after the hop limit
// says the owner passed it on, and a turned-around message shows why it is with the owner, never its stored note beside that (ported from
// test/ui-home, ui-setup and ui-thread; the pane's kinds: web/shell/Places.test.tsx).
import { act } from "react";
import { describe, expect, test } from "vitest";
import { voiceBody } from "../../src/voice-ask.ts";
import { persona, settle, shellPage, words } from "../test/page.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
type Page = Awaited<ReturnType<typeof shellPage>>;

const msg = (id: string, over: Record<string, Any> = {}) => ({ id, from: "ops", to: "alex", done: false, kind: "message", body: "Hello " + id, created: "2026-11-21T10:00:00", ...over });
const main = (s: Page) => s.root.querySelector("main.feed-page")!;
const items = (s: Page) => [...(s.root.querySelector("main.feed-page .list") ?? s.root).querySelectorAll(".item")].filter((n) => n.className === "item").length;
const at = async (s: Page, hash: string) => { s.at(hash); await s.draw(); };
const click = (el: Element | null | undefined) => act(() => { (el as HTMLElement).click(); });
const button = (s: Page, label: string) => [...main(s).querySelectorAll("button")].find((b) => words(b) === label);

async function feed(list: Any[]) {
	const s = await shellPage();
	s.S.personas = [persona(), persona({ id: "chief", name: "Chief" })];
	s.S.feed = list;
	// The page reads the feed when it opens: the server answers with what the test holds.
	s.on("GET", "/api/feed", () => ({ messages: s.S.feed }));
	return s;
}

describe("Activity", () => {
	test("a kind filters the page; an unknown kind is All", async () => {
		const s = await feed([
			msg("m1"),
			{ id: "sk1", kind: "skill", persona: "ops", action: "updated", name: "triage", diff: "+a\n", created: "2026-11-21T11:00:00" },
			{ id: "tl1", kind: "tools", persona: "ops", tool: "oc", label: "Web reading", action: "on", created: "2026-11-21T12:00:00" },
			{ id: "gr1", kind: "grant", persona: "ops", grant: "grant_1", server: "gmail", tool: "GMAIL_BATCH_MODIFY_MESSAGES", run: "r1", args: '{"addLabelIds":["Later"]}', use: "use_01J00000000000000000000000", undo: "can", created: "2026-11-21T13:00:00" },
		]);
		await at(s, "#/feed");
		expect(items(s)).toBe(4);
		await at(s, "#/feed/grant");
		expect(items(s), "Allowed shows only the call a grant let through").toBe(1);
		expect(words(main(s))).toMatch(/Ops\s+ran\s+gmail\/GMAIL_BATCH_MODIFY_MESSAGES\s+without asking/);
		expect(words(main(s))).toMatch(/What it ran with/);
		expect([...main(s).querySelectorAll("button")].filter((b) => words(b) === "Undo").length, "a use whose call can be taken back offers Undo").toBe(1);
		s.on("POST", "/api/grants/uses/use_01J00000000000000000000000/undo", () => ({ ok: true }));
		await click(button(s, "Undo"));
		await settle();
		expect(s.calls.some((c) => c.method === "POST" && c.path === "/api/grants/uses/use_01J00000000000000000000000/undo")).toBe(true);
		await at(s, "#/feed/skill");
		expect(items(s), "Skills shows only the skill change").toBe(1);
		expect(words(s.root.querySelector(".col .bar h1"))).toBe("Skills");
		await at(s, "#/feed/memory");
		expect(words(main(s))).toMatch(/No memory rewrites yet\./);
		await at(s, "#/feed/nope");
		expect(items(s), "an unknown kind shows everything").toBe(4);
	});

	test("Allowed: a use from the decision log shows its argument names, and one the owner's words let through says so", async () => {
		const s = await feed([
			{ id: "gr2", kind: "grant", persona: "ops", grant: "words", server: "gmail", tool: "GMAIL_BATCH_MODIFY_MESSAGES", run: "r1", args: "", keys: ["addLabelIds", "messageIds"], source: "m:1", use: "use_01J00000000000000000000001", undo: "done", created: "2026-11-21T13:00:00" },
		]);
		await at(s, "#/feed/grant");
		expect(words(main(s))).toMatch(/Your own words in that run asked for it/);
		expect(words(main(s))).toMatch(/With addLabelIds, messageIds; its run shows the values/);
		expect(words(main(s))).not.toMatch(/What it ran with|Allowed by you/);
		expect(words(main(s))).toMatch(/Undone/);
	});

	test("a persona's own changes: a skill change and a schedule notice offer Undo of their receipt, and say when it is too late", async () => {
		const s = await feed([
			{ id: "skill_01J00000000000000000000004", kind: "skill", persona: "ops", by: "ops", action: "updated", name: "triage", diff: "+a\n", undo: "can", created: "2026-11-21T13:00:00" },
			{ id: "skill_01J00000000000000000000005", kind: "skill", persona: "ops", by: "ops", action: "created", name: "old", diff: "+a\n", undo: "changed", created: "2026-11-21T12:00:00" },
			msg("rcpt-sched_01J00000000000000000000006", { from: "bots", kind: "notice", about: "ops", receipt: "sched_01J00000000000000000000006", receipt_undo: "can", body: "ops set itself a schedule, weekly (recurring, cron 0 9 * * 1): \"Look back\"." }),
		]);
		await at(s, "#/feed");
		expect([...main(s).querySelectorAll("button")].filter((b) => words(b) === "Undo").length).toBe(2);
		expect(words(main(s))).toMatch(/Changed again since/);
		s.on("POST", "/api/receipts/skill_01J00000000000000000000004/undo", () => ({ ok: true }));
		s.on("POST", "/api/receipts/sched_01J00000000000000000000006/undo", () => ({ ok: true }));
		for (const b of [...main(s).querySelectorAll("button")].filter((x) => words(x) === "Undo")) await click(b);
		await settle();
		expect(s.calls.filter((c) => c.method === "POST" && c.path.startsWith("/api/receipts/")).map((c) => c.path).sort()).toEqual(["/api/receipts/sched_01J00000000000000000000006/undo", "/api/receipts/skill_01J00000000000000000000004/undo"]);
	});

	test("Memory: lines bots moved to a persona's archive say how many and why, beside a rewrite", async () => {
		const s = await feed([
			{ id: "mem_2", kind: "memory", persona: "ops", by: "bots", archived: true, moved_full: 3, moved_expired: 1, before_chars: 900, after_chars: 300, dropped: 0, dropped_total: 0, kept: 0, diff: "-old\n", created: "2026-11-21T13:00:00" },
			{ id: "mem_1", kind: "memory", persona: "ops", by: "ops", before_chars: 500, after_chars: 400, dropped: 1, dropped_total: 1, kept: 0, diff: "-x\n", created: "2026-11-21T12:00:00" },
		]);
		await at(s, "#/feed/memory");
		expect(items(s)).toBe(2);
		expect(words(main(s))).toMatch(/Ops\s*:\s+3 older notes \(memory was full\) and 1 note past its until date moved to its memory archive/);
		expect(words(main(s))).toMatch(/4 lines moved/);
		expect(words(main(s))).toMatch(/Ops\s+rewrote its memory \(500 to 400 characters\)/);
	});

	test("Memory: the owner's own edit on the Setup page says You edited it, with the diff", async () => {
		const s = await feed([{ id: "mem_3", kind: "memory", persona: "ops", by: "alex", from: "alex", action: "edited", before_chars: 40, after_chars: 52, dropped: 1, dropped_total: 1, kept: 0, diff: "-old line\n+new line\n", created: "2026-11-21T14:00:00" }]);
		await at(s, "#/feed/memory");
		expect(words(main(s))).toMatch(/You edited\s+Ops\s*’s memory \(40 to 52 characters\)/);
		expect(words(main(s))).toMatch(/1 line taken out/);
		expect(words(main(s))).not.toMatch(/rewrote/);
	});

	test("Memory: a note a persona kept without asking shows its line with Undo, which takes it out", async () => {
		const s = await feed([{ id: "note_01J00000000000000000000003", kind: "memory", note: true, persona: "ops", line: "Ana prefers mornings", why: "untrusted", run: "r1", undo: "can", created: "2026-11-21T13:00:00" }]);
		await at(s, "#/feed/memory");
		expect(words(main(s))).toMatch(/Ops\s+saved a note to its memory without asking[\s\S]*Ana prefers mornings/);
		expect(main(s).querySelectorAll('a[href="#/p/ops/setup/knowledge"]').length, "it links to the switch that allowed it").toBeGreaterThan(0);
		s.on("POST", "/api/notes/note_01J00000000000000000000003/undo", () => ({ ok: true }));
		await click(button(s, "Undo"));
		await settle();
		expect(s.calls.some((c) => c.method === "POST" && c.path === "/api/notes/note_01J00000000000000000000003/undo")).toBe(true);
	});

	test("a tool the owner turned on or off is an item that says so, with the label and the id (the refresh on events: test/ui-setup.test.ts)", async () => {
		const s = await feed([
			{ id: "tools_1", kind: "tools", persona: "ops", tool: "oc", label: "Web reading", action: "on", created: "2026-11-17T10:00:00Z" },
			{ kind: "tools", persona: "ops", tool: "shell", label: "Shell", action: "off" },
		]);
		await at(s, "#/feed");
		const text = words(main(s));
		expect(text).toMatch(/You turned on Web reading \(\s*oc\s*\) for\s+Ops/);
		expect(text).toMatch(/You turned off Shell/);
	});

	test("the feed says the owner passed on a message that stopped at the hop limit", async () => {
		const s = await feed([{ id: "p1", from: "chief", to: "ops", passed_on: "2026-11-13T10:05:00Z", rerouted_from: "ops", body: "Please look", created: "2026-11-13T10:00:00" }]);
		await at(s, "#/feed");
		expect(words(main(s))).toMatch(/You passed it on after the hop limit/);
	});
});

test("the feed shows a spoken request as 'asked by voice', from bots to the persona (ported from test/voice-trust.test.ts)", async () => {
	const s = await feed([{ id: "v1", from: "bots", to: "chief", kind: "voice", body: voiceBody("ask what two plus two is", { id: "alex", name: "Alex" } as never), created: "2026-11-21T10:00:00" }]);
	s.S.personas = [{ id: "chief", name: "Chief", description: "" }];
	await at(s, "#/feed");
	const text = words(main(s));
	expect(text).toMatch(/bots to .*Chief.* · asked by voice/);
	expect(text).toMatch(/A voice model wrote this from speech/);
});

test("the feed names the agent of a relay, of kind relay or of kind voice as written until the flip; a relay with no agent gets no label", async () => {
	const relay = (id: string, kind: string, voice?: object) => ({ id, from: "bots", to: "chief", kind, ...(voice ? { voice } : {}), body: `${id} passed on`, created: "2026-11-21T10:00:00" });
	const s = await feed([relay("r1", "relay", { session: "s", asked: "x", agent: "Claude Code" }), relay("r2", "voice", { session: "s", asked: "x", agent: "Codex" }), relay("r3", "relay")]);
	s.S.personas = [{ id: "chief", name: "Chief", description: "" }];
	await at(s, "#/feed");
	const text = words(main(s));
	expect(text).toMatch(/asked by Claude Code/);
	expect(text).toMatch(/asked by Codex/);
	expect(text).not.toMatch(/asked by voice/);
});

describe("a message turned around at the hop limit", () => {
	// The hop line says why it is with the owner; the note bots stored on it says the same in other words, so it is never shown beside it.
	const turned = msg("t1", { from: "chief", rerouted_from: "ops", note: "STORED NOTE: rerouted after 4 hops" });

	test("in Activity: the hop line, not the stored note; a message with no hop shows its note", async () => {
		const s = await feed([turned, msg("n1", { note: "a plain note" })]);
		await at(s, "#/feed");
		expect(words(main(s))).toMatch(/Meant for Ops, stopped at the hop limit/);
		expect(words(main(s))).not.toMatch(/STORED NOTE/);
		expect(words(main(s))).toMatch(/a plain note/);
	});

	test("in the chat: the hop line, not the stored note", async () => {
		const s = await feed([]);
		s.S.messages = [{ ...turned, from: "chief" }];
		s.S.feedback = { chief: [] };
		await at(s, "#/p/chief");
		const them = s.root.querySelector(".msg.them")!;
		expect(words(them)).toMatch(/Meant for Ops, stopped at the hop limit/);
		expect(words(them)).not.toMatch(/STORED NOTE/);
	});
});
