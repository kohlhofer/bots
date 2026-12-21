// A question or form a persona made, drawn in its chat from the A2UI message the server stored (web/surface, docs/surfaces.md): what it draws,
// what pressing does, what survives a render, and that nothing a persona wrote reaches the page but as text (ported from test/ui-surface.test.ts;
// the stylesheet checks stay there).
import fs from "node:fs";
import path from "node:path";
import { act } from "react";
import { fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { LEGACY_OWNER } from "../../src/owner.ts";
import { checkChoice, checkForm, expandChoice, expandForm, type ChoiceSpec, type FormSpec } from "../../src/surface.ts";
import { persona, settle, shellPage } from "../test/page.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type V = Record<string, any>;
const SID = "s_01JDZK8Q2M0000000000000000";
const choice = checkChoice({ question: "Which day works for the dentist?", options: ["Tuesday", "Wednesday", "x".repeat(80)] }, LEGACY_OWNER) as ChoiceSpec;
const form = checkForm({ title: "Dinner on Friday", fields: [{ label: "Where", type: "choice", options: ["Le Bistro", "Chez Paul"], required: true }, { label: "Party size", type: "number", required: true }, { label: "Day", type: "date" }, { label: "Notes", type: "text" }], submit: "Book it" }, LEGACY_OWNER) as FormSpec;
const view = (spec: ChoiceSpec | FormSpec, over: V = {}): V => ({
	id: SID, persona: "ops", kind: spec.kind, rev: 1, state: "open", title: "t", created: "2026-11-21T18:00:00.000Z", expires: "2026-11-28T18:00:00.000Z",
	origin: { trusted: true, tainted: false, browsed: false }, a2ui: spec.kind === "choice" ? expandChoice(spec, over.id ?? SID) : expandForm(spec, over.id ?? SID), actions: [], ...over,
});
const msg = (v: V | undefined, over: V = {}): V => ({ id: "01JDZK8Q2N0000000000000000", from: "ops", to: "alex", thread: "01JDZK8Q2N0000000000000000", hop: 1, created: "2026-11-21T18:00:02.000Z", kind: "question", surface: v?.id ?? SID, body: "fallback text", done: false, surface_view: v, ...over });

// ---- timers: a press is held with setTimeout, and a test runs the held ones by hand. A zero delay (a settle, React's own) runs as usual. ----
const realSet = globalThis.setTimeout;
const realClear = globalThis.clearTimeout;
afterEach(() => { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; });
function holdTimers() {
	const queue = new Map<number, () => unknown>();
	const delays: number[] = [];
	let next = 1;
	globalThis.setTimeout = ((f: (...a: unknown[]) => unknown, ms = 0, ...a: unknown[]) => {
		delays.push(ms);
		if (!ms) return realSet(f, 0, ...a);
		const id = 1_000_000 + next++;
		queue.set(id, () => f(...a));
		return id;
	}) as typeof setTimeout;
	globalThis.clearTimeout = ((id: number) => { if (queue.has(id)) queue.delete(id); else realClear(id); }) as typeof clearTimeout;
	return {
		delays,
		pending: () => queue.size,
		async run() {
			const due = [...queue.values()];
			queue.clear();
			for (const f of due) await act(async () => { await f(); });
			await settle();
		},
	};
}

/** The chat of `ops` with one message that shows the surface; `show(v)` puts a newer state of it on the page, as the messages coming back would. */
async function chat(v: V | undefined, over: V = {}) {
	const s = await shellPage();
	s.S.personas = [persona({ id: "ops", name: "Ops" }), persona({ id: "chief", name: "chief" })];
	s.S.feedback = { ops: [] };
	const timers = holdTimers();
	const show = async (next: V | undefined, o: V = over) => { s.S.messages = [msg(next, o)]; await s.draw(); };
	s.at("#/p/ops");
	await show(v);
	const panel = () => s.root.querySelector(".sf-wrap") as HTMLElement | null;
	const button = (label: string) => [...(panel()?.querySelectorAll("button") ?? [])].find((b) => b.textContent!.replace("✓ ", "").trim() === label) as HTMLButtonElement | undefined;
	const field = (id: string) => panel()!.querySelector(`[data-key$=":${id}"]`) as HTMLInputElement;
	const radios = () => [...panel()!.querySelectorAll('input[type="radio"]')] as HTMLInputElement[];
	const press = (label: string) => act(() => { button(label)!.click(); });
	const type = (id: string, value: string) => act(() => { fireEvent.change(field(id), { target: { value } }); });
	const pick = (value: string) => act(() => { fireEvent.click(radios().find((r) => r.value === value)!); });
	const posts = () => s.calls.filter((c) => c.method === "POST" && c.path.startsWith("/api/surfaces/"));
	const live = (urgent = false) => document.getElementById(urgent ? "sf-live-alert" : "sf-live-status");
	const text = () => (panel()?.textContent ?? "").replace(/\s+/g, " ");
	return { ...s, timers, show, panel, button, field, radios, press, type, pick, posts, live, text };
}

describe("what a surface draws", () => {
	test("a choice draws the question, one button for each option and the footer, labelled by the question", async () => {
		const c = await chat(view(choice));
		const root = c.panel()!;
		expect(root.getAttribute("role")).toBe("group");
		const labelled = document.getElementById(root.getAttribute("aria-labelledby")!);
		expect(labelled?.textContent).toMatch(/Which day works for the dentist\?/);
		expect(root.getAttribute("aria-describedby"), "no mark: the chat's own header says who").toBeNull();
		expect(c.text()).not.toMatch(/made this/);
		expect([...root.querySelectorAll("button")].map((b) => b.textContent!.trim())).toEqual(["Tuesday", "Wednesday", "x".repeat(80)]);
		expect(c.text()).toMatch(/Goes to Ops as a message\. It can’t approve anything\./);
		expect(c.text(), "a choice takes no typing").not.toMatch(/password/);
		expect([...root.querySelectorAll("button")].every((b) => /\bsf-btn\b/.test(b.className) && !b.disabled)).toBe(true);
		expect(root.querySelectorAll("a").length).toBe(0);
	});

	test("a form draws a label for every input, a fieldset for the choice, a text field never autocompleted, and its own submit that is not the card's pill", async () => {
		const c = await chat(view(form));
		const root = c.panel()!;
		const ins = [...root.querySelectorAll("input")];
		const text = ins.filter((i) => i.type === "text");
		const date = ins.filter((i) => i.type === "date");
		expect(text.length).toBe(2);
		expect(c.radios().length).toBe(2);
		expect(date.length).toBe(1);
		for (const i of [...text, ...date]) {
			expect(root.querySelectorAll(`label[for="${i.id}"]`).length, "one label for " + i.id).toBe(1);
			expect(i.getAttribute("autocomplete")).toBe("off");
			expect(i.getAttribute("data-key")).toMatch(/^sf:s_01JDZK8Q2M0000000000000000:f\d$/);
		}
		const [r0, r1] = c.radios();
		expect(r0.name).toBe(r1.name);
		expect(r0.name).toContain(SID);
		expect(root.querySelectorAll("fieldset").length).toBe(1);
		expect(root.querySelectorAll("legend").length).toBe(1);
		expect(text[0].getAttribute("inputmode"), "a number asks for a decimal keypad").toBe("decimal");
		expect(text[0].getAttribute("aria-required")).toBe("true");
		expect(text[1].getAttribute("aria-required")).toBeNull();
		expect(ins.filter((i) => i.getAttribute("autocomplete") && i.getAttribute("autocomplete") !== "off").length).toBe(0);
		const submit = c.button("Book it")!;
		expect(submit.className).toMatch(/\bsf-go\b/);
		expect(submit.className, "not the approval card's primary pill").not.toMatch(/\b(btn|primary)\b/);
		expect(c.text()).toMatch(/bots never asks for a password or key here\./);
	});

	test("an answered surface stays visible and disabled: the pressed button ticked, the values shown, the status saying how to change it", async () => {
		const c = await chat(view(choice, { state: "answered", rev: 2, actions: [{ at: "2026-11-21T18:02:11.000Z", component: "o2", pressed: "Wednesday", values: {}, message: "ui-x" }] }));
		const bs = [...c.panel()!.querySelectorAll("button")];
		expect(bs.every((b) => b.disabled)).toBe(true);
		const picked = bs.find((b) => b.getAttribute("aria-pressed") === "true")!;
		expect(picked.textContent!.replace(/\s+/g, " ").trim()).toBe("✓ Wednesday");
		expect(picked.className).toMatch(/sf-picked/);
		expect(bs.filter((b) => b.getAttribute("aria-pressed") === "false").length).toBe(2);
		expect(c.text()).toMatch(/You answered · .*\. Reply in your own words to change it\./);
		await c.show(view(form, { state: "answered", rev: 2, actions: [{ at: "2026-11-21T18:02:11.000Z", component: "submit", pressed: "Book it", values: { f1: ["2"], f2: "2", f3: "2026-12-24", f4: "window seat" }, message: "ui-x" }] }));
		const ins = [...c.panel()!.querySelectorAll("input")];
		expect(ins.every((i) => i.disabled)).toBe(true);
		expect(c.field("f4").value).toBe("window seat");
		expect(ins.find((i) => i.type === "date")!.value).toBe("2026-12-24");
		expect(c.radios().find((r) => r.value === "2")!.checked).toBe(true);
		expect([...c.panel()!.querySelectorAll("button")].every((b) => b.disabled)).toBe(true);
	});

	test("an expired, a closed and a gone surface are disabled and say so in words, with no footer", async () => {
		const c = await chat(view(choice));
		for (const [state, re] of [["expired", /This expired on .*\. Reply in your own words\./], ["closed", /This is closed: the conversation moved on\. Reply in your own words\./], ["gone", /Ops is gone\./]] as const) {
			await c.show(view(choice, { state }));
			expect([...c.panel()!.querySelectorAll("button")].every((b) => b.disabled), state).toBe(true);
			expect(c.text(), state).toMatch(re);
			expect(c.text(), "no footer under a surface that takes no answer").not.toMatch(/oes to Ops/);
		}
	});

	test("a surface made in a run that read the web or outside text, or for another sender, says so beside its attribution", async () => {
		const c = await chat(view(choice));
		const text = async (origin: V) => { await c.show(view(choice, { origin: { trusted: false, tainted: false, browsed: false, ...origin } })); return c.text(); };
		expect(await text({ browsed: true, tainted: true })).toMatch(/Made in a run that read the web/);
		expect(await text({ tainted: true })).toMatch(/Made after reading text from outside/);
		expect(await text({ tainted: true })).not.toMatch(/read the web/);
		expect(await text({ by: "chief" })).toMatch(/Made while working on\s*chief’s message/);
		expect(await text({ by: "bots" })).toMatch(/Made while working on\s*a message from bots/);
		expect(await text({})).not.toMatch(/Made (in|after|while)/);
	});

	test("the attribution line is drawn only with a mark, with its time, and describes the group", async () => {
		const c = await chat(view(choice, { origin: { trusted: false, browsed: true, tainted: true, by: "chief" } }));
		expect(c.text()).toMatch(/Ops made this · /);
		expect(c.text()).toMatch(/Made in a run that read the web/);
		expect(c.text()).toMatch(/Made while working on .* message/);
		const by = c.panel()!.getAttribute("aria-describedby")!;
		expect(c.panel()!.querySelectorAll("#" + by).length, "described by its attribution when there is one").toBe(1);
		await c.show(view(choice, { origin: { trusted: false, browsed: false, tainted: true } }));
		expect(c.text()).toMatch(/Made after reading text from outside/);
	});

	test("what a persona wrote is only ever text: markup in a label, a link in a text, a hand-edited address and a bad message all stay inert", async () => {
		const v = view(choice);
		v.a2ui.createSurface.components[1].text = "See <b>this</b> and [a link](https://example.com) or https://example.com/x";
		const c = await chat(v);
		expect(c.panel()!.querySelectorAll("a").length, "a web address that got into a file is plain text").toBe(0);
		expect(c.panel()!.querySelectorAll("b").length).toBe(0);
		expect(c.text()).toMatch(/<b>this<\/b>/);
		// A component the catalog does not have draws nothing; a message with no root draws nothing at all, and the chat shows the body.
		const odd = view(choice);
		odd.a2ui.createSurface.components.push({ id: "m", component: "Image", url: "https://x.example/a.png" });
		odd.a2ui.createSurface.components[0].children.push("m");
		await c.show(odd);
		expect(c.panel()!.querySelectorAll("img").length).toBe(0);
		const none = view(choice);
		none.a2ui.createSurface.components = [];
		for (const bad of [none, { ...view(choice), a2ui: null }, view(choice, { persona: "chief" })]) {
			await c.show(bad);
			expect(c.panel(), "drawn as the message's own text").toBeNull();
			expect(c.root.querySelector(".msg.them")!.textContent).toMatch(/fallback text/);
		}
	});

	test("the accessible names are the words and nothing else: the required mark and the tick are hidden, and a group's error reaches each option", async () => {
		const c = await chat(view(form));
		const req = [...c.panel()!.querySelectorAll(".sf-req")];
		expect(req.length).toBeGreaterThanOrEqual(2);
		expect(req.every((n) => n.getAttribute("aria-hidden") === "true")).toBe(true);
		await c.press("Book it");
		const err = c.panel()!.querySelector("fieldset .sf-err")!;
		expect(c.radios().every((r) => r.getAttribute("aria-describedby") === err.id), "each radio is described by the group's error").toBe(true);
		expect(c.panel()!.querySelector("fieldset")!.getAttribute("aria-describedby")).toBe(err.id);
		await c.show(view(choice, { state: "answered", rev: 2, actions: [{ at: "2026-11-21T18:02:11.000Z", component: "o2", pressed: "Wednesday", values: {}, message: "ui-x" }] }));
		const picked = [...c.panel()!.querySelectorAll("button")].find((b) => b.getAttribute("aria-pressed") === "true")!;
		const tick = [...picked.querySelectorAll("span")].filter((n) => n.textContent!.trim() === "✓");
		expect(tick.length).toBe(1);
		expect(tick[0].getAttribute("aria-hidden")).toBe("true");
	});
});

describe("pressing", () => {
	test("pressing an option sends the persona, the revision and the button, nothing typed, and then asks for the messages again", async () => {
		const c = await chat(view(choice));
		await c.press("Wednesday");
		await c.timers.run();
		expect(c.posts().map((p) => p.body)).toEqual([{ persona: "ops", rev: 1, component: "o2", values: {} }]);
		expect(c.calls.some((x) => x.method === "GET" && /^\/api\/(messages|surfaces)/.test(x.path)), "soon() read the messages and surfaces again").toBe(true);
	});

	test("a press is held four seconds with an Undo: nothing is sent until then, and Undo sends nothing at all", async () => {
		const c = await chat(view(choice));
		await c.press("Wednesday");
		expect(c.posts().length, "held, not sent").toBe(0);
		expect(c.timers.delays).toContain(4000);
		expect(c.text()).toMatch(/Sending Wednesday · Undo/);
		expect([...c.panel()!.querySelectorAll(".sf-btn")].every((b) => (b as HTMLButtonElement).disabled), "no second press while it is held").toBe(true);
		await c.press("Undo");
		expect([...c.panel()!.querySelectorAll("button")].every((b) => !b.disabled)).toBe(true);
		expect(c.text()).not.toMatch(/Sending/);
		await c.timers.run();
		expect(c.posts().length, "nothing was sent").toBe(0);
		await c.press("Tuesday");
		expect(c.posts().length).toBe(0);
		await c.timers.run();
		expect(c.posts().map((p) => p.body)).toEqual([{ persona: "ops", rev: 1, component: "o1", values: {} }]);
	});

	test("a press while one is going is ignored, and the buttons are disabled while it is", async () => {
		const c = await chat(view(choice));
		let release!: () => void;
		c.on("POST", `/api/surfaces/${SID}/action`, () => new Promise((r) => (release = () => r({ ok: true }))));
		await c.press("Tuesday");
		const first = c.timers.run();
		await settle();
		expect([...c.panel()!.querySelectorAll("button")].every((b) => b.disabled), "disabled while sending").toBe(true);
		expect(c.text()).toMatch(/Sending…/);
		await act(() => { c.button("Wednesday")!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
		release();
		await first;
		expect(c.posts().length).toBe(1);
	});

	test("a submit with a required field empty or a number that is not one shows the words on the field, focuses it, and sends nothing", async () => {
		const c = await chat(view(form));
		await c.press("Book it");
		expect(c.posts().length, "nothing sent").toBe(0);
		expect([...c.panel()!.querySelectorAll(".sf-err")].map((n) => n.textContent!.trim())).toEqual(["Pick one.", "Fill this in."]);
		const bad = [...c.panel()!.querySelectorAll("input")].filter((i) => i.getAttribute("aria-invalid") === "true");
		expect(bad.length, "the number field").toBe(1);
		expect(bad[0].getAttribute("aria-describedby")).toBeTruthy();
		expect(c.panel()!.querySelectorAll('fieldset[aria-invalid="true"]').length).toBe(1);
		expect(document.activeElement, "the first field in error has the focus").toBe(c.radios()[0]);
		await c.type("f2", "abc");
		await c.pick("1");
		await c.press("Book it");
		expect([...c.panel()!.querySelectorAll(".sf-err")].map((n) => n.textContent!.trim())).toEqual(["A number, like 12 or 3.5."]);
		expect(document.activeElement).toBe(c.field("f2"));
		expect(c.posts().length).toBe(0);
	});

	test("a valid submit sends only the values that changed, by input id, and what was typed survives a render", async () => {
		const c = await chat(view(form));
		await c.type("f2", "2");
		await c.type("f4", "window seat");
		await c.pick("2");
		await c.draw();
		await c.show(view(form));
		expect(c.field("f2").value).toBe("2");
		expect(c.field("f4").value).toBe("window seat");
		expect(c.radios().find((r) => r.value === "2")!.checked).toBe(true);
		await c.press("Book it");
		await c.timers.run();
		expect(c.posts()[0].body, "the date was left alone, so it is not sent").toEqual({ persona: "ops", rev: 1, component: "submit", values: { f1: ["2"], f2: "2", f4: "window seat" } });
	});

	test("a form's submit is held the same way, with the problems checked first and the typed values kept through an Undo", async () => {
		const c = await chat(view(form));
		await c.press("Book it");
		expect(c.timers.delays.filter((d) => d === 4000).length, "an invalid form is not held: it shows its words").toBe(0);
		await c.type("f2", "2");
		await c.pick("1");
		await c.press("Book it");
		expect(c.text()).toMatch(/Sending Book it · Undo/);
		expect([...c.panel()!.querySelectorAll("input")].every((i) => i.disabled), "the fields are held too").toBe(true);
		await c.press("Undo");
		expect(c.field("f2").value, "what was typed is still there").toBe("2");
		expect(c.posts().length).toBe(0);
	});

	test("a number takes one decimal comma, as an iOS keypad in a comma-decimal locale offers: it is checked and sent with a point", async () => {
		const c = await chat(view(form));
		await c.type("f2", "3,5");
		await c.pick("1");
		await c.press("Book it");
		await c.timers.run();
		expect(c.posts()[0].body.values).toEqual({ f1: ["1"], f2: "3.5" });
	});

	test("a 409 or 410 drops the draft and asks for the latest; any other failure stays in words; a 400 with a field puts the server's words on that field", async () => {
		const c = await chat(view(choice));
		const send = async (reply: V) => {
			c.on("POST", `/api/surfaces/${SID}/action`, () => reply);
			await c.show(view(choice));
			await c.press("Tuesday");
			await c.timers.run();
			// The reload a failure asks for comes back with the surface as the server has it now: still open here.
			await c.show(view(choice));
			return c.text();
		};
		// A 409 or 410 drops what was held and lets the status come from the server's state, so no red note stays over an answer that went through.
		expect(await send({ status: 409, json: { error: "stale" } })).not.toMatch(/This changed|already answered/);
		expect(c.live(true)?.textContent, "said once, as an alert").toMatch(/This changed or was already answered; here is the latest\./);
		expect(c.calls.some((x) => x.method === "GET" && x.path.startsWith("/api/surfaces"))).toBe(true);
		await c.show(view(choice, { state: "answered", rev: 2, actions: [{ at: "2026-11-21T18:02:11.000Z", component: "o1", pressed: "Tuesday", values: {}, message: "ui-x" }] }));
		expect(c.text()).toMatch(/You answered · /);
		expect(c.text()).not.toMatch(/This changed/);
		expect(await send({ status: 410, json: { error: "expired" } })).not.toMatch(/This one is closed\./);
		expect(c.live(true)?.textContent).toMatch(/This one is closed\./);
		expect(await send({ status: 500, json: { error: "boom" } }), "any other failure stays on the surface in words").toMatch(/boom/);
		c.on("POST", `/api/surfaces/${SID}/action`, () => ({ status: 400, json: { error: "“Party size” must be a number, like 12 or 3.5.", field: "f2" } }));
		await c.show(view(form));
		await c.type("f2", "2");
		await c.pick("1");
		await c.press("Book it");
		await c.timers.run();
		expect(c.panel()!.querySelector(`#sf-${SID}-f2-err`)?.textContent).toMatch(/“Party size” must be a number/);
	});

	test("a press held when the tab closes is sent at once with keepalive, and a held press whose surface the server says is closed is dropped, not left Sending", async () => {
		const c = await chat(view(choice));
		const keepalive: boolean[] = [];
		const fetchStub = globalThis.fetch;
		vi.stubGlobal("fetch", (input: any, init: any = {}) => { if (String(input).includes("/action")) keepalive.push(init.keepalive === true); return fetchStub(input, init); });
		await c.press("Wednesday");
		expect(c.posts().length, "held").toBe(0);
		await act(async () => { window.dispatchEvent(new Event("pagehide")); });
		await settle();
		expect(c.posts().length, "sent at once").toBe(1);
		expect(keepalive, "so that it outlives the page").toEqual([true]);
		await c.timers.run();
		expect(c.posts().length, "and not sent again when the hold's time ends").toBe(1);
		// A different surface: held, then the server's state says it moved on.
		const other = "s_01JDZK8Q2M0000000000000009";
		await c.show(view(choice, { id: other }));
		await c.press("Wednesday");
		expect(c.text()).toMatch(/Sending Wednesday · Undo/);
		await c.show(view(choice, { id: other, state: "closed" }));
		expect(c.text()).toMatch(/This is closed: the conversation moved on/);
		expect(c.text()).not.toMatch(/Sending/);
		await c.timers.run();
		expect(c.posts().filter((p) => p.path.includes("0000000009")).length, "the dropped press is never sent").toBe(0);
	});

	test("the tab going to the background sends a held press at once, and becoming visible sends nothing", async () => {
		const c = await chat(view(choice));
		await c.press("Wednesday");
		const hidden = (v: boolean) => Object.defineProperty(document, "hidden", { configurable: true, get: () => v });
		try {
			hidden(false);
			await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
			await settle();
			expect(c.posts().length, "becoming visible sends nothing").toBe(0);
			hidden(true);
			await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
			await settle();
			expect(c.posts().length, "going to the background sends it at once").toBe(1);
		} finally {
			delete (document as any).hidden;
		}
	});
});

describe("what is said aloud, focus and Enter", () => {
	test("progress and the answer are announced from one live region outside the page's root, and a refusal from an alert region", async () => {
		const c = await chat(view(choice));
		expect(c.live(), "nothing until something is said").toBeNull();
		await c.press("Wednesday");
		const status = c.live()!;
		expect(c.root.contains(status), "outside the root React draws").toBe(false);
		expect(status.getAttribute("role")).toBe("status");
		expect(status.textContent).toMatch(/Sending Wednesday\. Undo is available for 4 seconds; leaving this tab sends it now\./);
		await c.draw();
		expect(c.live(), "a render leaves the same node").toBe(status);
		expect(status.textContent).toMatch(/Sending Wednesday/);
		const line = document.getElementById(`sf-${SID}-status`)!;
		expect(line.getAttribute("role"), "the visible status line is not a second live region").toBeNull();
		expect(line.getAttribute("aria-live")).toBeNull();
		await c.timers.run();
		expect(status.textContent).toMatch(/You answered: Wednesday/);
		expect(c.live(true)?.textContent ?? "", "no alert for a success").toBe("");
	});

	test("a refusal is said from an alert region: the problems of a form, and it is cleared when the hold is announced", async () => {
		const c = await chat(view(form));
		await c.press("Book it");
		const alert = c.live(true)!;
		expect(c.root.contains(alert)).toBe(false);
		expect(alert.getAttribute("role")).toBe("alert");
		expect(alert.textContent).toMatch(/Not sent\. Where: Pick one\. Party size: Fill this in\./);
		expect(c.live()?.textContent ?? "", "the polite region says nothing of it").toBe("");
		await c.pick("1");
		await c.type("f2", "2");
		await c.type("f3", "2026-12-24");
		await c.press("Book it");
		expect(c.live(true)!.textContent, "a stale refusal is not left to be found").toBe("");
		expect(c.live()!.textContent).toMatch(/Sending Book it/);
	});

	test("after a press, focus is on the status line, and Undo puts it back on the button that was pressed", async () => {
		const c = await chat(view(choice));
		await c.press("Wednesday");
		expect(document.activeElement?.id).toBe(`sf-${SID}-status`);
		expect(document.activeElement?.getAttribute("tabindex")).toBe("-1");
		await c.press("Undo");
		expect(document.activeElement?.id).toBe(`sf-${SID}-o2`);
		await c.press("Wednesday");
		await c.timers.run();
		expect(document.activeElement?.id, "and it stays there once it is sent").toBe(`sf-${SID}-status`);
	});

	test("Enter in a text, number or date field submits the form, and does nothing in a composing input; it is not a <form>", async () => {
		const c = await chat(view(form));
		const enter = (el: HTMLElement, init: KeyboardEventInit = {}) => { let kept = true; act(() => { kept = fireEvent.keyDown(el, { key: "Enter", ...init }); }); return !kept; };
		expect(enter(c.field("f4")), "Enter is taken").toBe(true);
		expect(c.live(true)!.textContent, "an incomplete form says what is missing").toMatch(/Not sent\./);
		await c.type("f2", "2");
		await c.pick("1");
		enter(c.field("f2"), { isComposing: true });
		expect(c.timers.delays.filter((d) => d === 4000).length, "an IME's Enter only commits the composition").toBe(0);
		enter(c.field("f2"));
		expect(c.timers.delays.filter((d) => d === 4000).length, "held, as the button would hold it").toBe(1);
		expect(c.text()).toMatch(/Sending Book it · Undo/);
		expect(c.field("f2").type).toBe("text");
		expect(c.panel()!.querySelectorAll("form").length, "the CSP refuses form posts").toBe(0);
	});
});

describe("the model, and what the files keep true", () => {
	test("changed, problems, defaults and answered", async () => {
		await shellPage();
		const { answered, changed, defaults, problems, inputs } = await import("./model.ts");
		const v = view(form) as any;
		expect(inputs(v).map((i) => i.id)).toEqual(["f1", "f2", "f3", "f4"]);
		expect(defaults(v)).toEqual({ f1: [], f2: "", f3: "", f4: "" });
		expect(changed(v, { f1: [], f2: "3", f3: "", f4: "x", nope: "y" })).toEqual({ f2: "3", f4: "x" });
		expect(changed(v, { f1: ["1"] })).toEqual({ f1: ["1"] });
		expect(problems(v, {})).toEqual({ f1: "Pick one.", f2: "Fill this in." });
		expect(problems(v, { f1: ["1"], f2: "1e5" })).toEqual({ f2: "A number, like 12 or 3.5." });
		expect(problems(v, { f1: ["9"], f2: "1" })).toEqual({ f1: "Pick one of the options." });
		expect(problems(v, { f1: ["1"], f2: "1.5", f3: "2026-02-30" })).toEqual({ f3: "A date, like 2026-12-24." });
		expect(problems(v, { f1: ["1"], f2: "1.5", f3: "2026-12-24", f4: "a\nb" })).toEqual({ f4: "One line only." });
		expect(problems(v, { f1: ["1"], f2: "-0.5", f3: "", f4: "" })).toEqual({});
		expect(problems(v, { f1: ["1"], f2: "3,5" })).toEqual({});
		expect(problems(v, { f1: ["1"], f2: "-0,25" })).toEqual({});
		for (const bad of ["3,5,6", "1.234,5", "3,", ",5", "1,2.3"]) expect(problems(v, { f1: ["1"], f2: bad }), bad).toEqual({ f2: "A number, like 12 or 3.5." });
		expect(answered(v)).toBe(false);
		expect(answered(view(choice, { state: "answered", actions: [{ component: "o1" }] }) as any)).toBe(true);
		expect(answered(view(choice, { state: "answered", actions: [] }) as any)).toBe(false);
	});

	test("the stream: a surface event reloads the messages and the surfaces", async () => {
		const s = await shellPage();
		const timers = holdTimers();
		const { onEvent } = await s.mod("events");
		s.calls.length = 0;
		await act(async () => { onEvent({ source: "bots", type: "surface.changed", persona: "ops", data: { id: SID } }); });
		await timers.run();
		expect(s.calls.some((c) => c.path.startsWith("/api/surfaces"))).toBe(true);
		expect(s.calls.some((c) => c.path.startsWith("/api/messages"))).toBe(true);
	});

	test("the chat is the surface's one caller, and the renderer builds no markup from text: no HTML sinks, no URL attributes, no style but the persona's hue", () => {
		const root = path.join(import.meta.dirname, "..", "..");
		const read = (f: string) => fs.readFileSync(path.join(root, f), "utf8");
		const web = (fs.readdirSync(path.join(root, "web"), { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f));
		const callers = web.filter((f) => /<Surface\b/.test(read("web/" + f))).map((f) => "web/" + f);
		expect(callers).toEqual(["web/chat/Chat.tsx"]);
		for (const f of ["web/surface/Surface.tsx", "web/surface/model.ts"]) {
			const src = read(f);
			for (const bad of ["innerHTML", "outerHTML", "insertAdjacentHTML", "dangerouslySetInnerHTML", "document.write", "eval(", "new Function", "createContextualFragment", "srcdoc", "setAttribute(\"style", "setAttribute(\"href", "setAttribute(\"src"]) expect(src.includes(bad), `${f} has ${bad}`).toBe(false);
			expect(/\b(href|src|action|formAction)\s*=\s*\{/.test(src), `${f}: no URL attribute of any kind`).toBe(false);
			expect(/<img|<video|<iframe|window\.open|location\./.test(src), `${f}: nothing that loads or opens`).toBe(false);
		}
		// The only style the surface sets is the hue of the persona, from its id.
		expect([...read("web/surface/Surface.tsx").matchAll(/style=\{([^}]*\})/g)].map((m) => m[1])).toEqual(['{ "--h": String(hue(persona)) }']);
	});
});
