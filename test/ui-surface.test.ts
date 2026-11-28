// The page's renderer for a question or form a persona made (ui/js/surface.js), driven through the fake document: what it draws, what pressing does,
// what survives a render, and that nothing a persona wrote reaches the page but as a text node.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { LEGACY_OWNER } from "../src/owner.ts";
import { checkChoice, checkForm, expandChoice, expandForm, type ChoiceSpec, type FormSpec } from "../src/surface.ts";
import { uiCss } from "./ui-source.ts";
import { byTag, event, findAll, fire, mod, pageText, persona, settle, startPage } from "./ui-dom.ts";

const SID = "s_01JDZK8Q2M0000000000000000";
const choice = checkChoice({ question: "Which day works for the dentist?", options: ["Tuesday", "Wednesday", "x".repeat(80)] }, LEGACY_OWNER) as ChoiceSpec;
const form = checkForm({ title: "Dinner on Friday", fields: [{ label: "Where", type: "choice", options: ["Le Bistro", "Chez Paul"], required: true }, { label: "Party size", type: "number", required: true }, { label: "Day", type: "date" }, { label: "Notes", type: "text" }], submit: "Book it" }, LEGACY_OWNER) as FormSpec;

type V = Record<string, any>;
const view = (spec: ChoiceSpec | FormSpec, over: V = {}): V => ({
	id: SID, persona: "ops", kind: spec.kind, rev: 1, state: "open", title: "t", created: "2026-11-21T18:00:00.000Z", expires: "2026-11-28T18:00:00.000Z",
	origin: { trusted: true, tainted: false, browsed: false }, a2ui: spec.kind === "choice" ? expandChoice(spec, SID) : expandForm(spec, SID), actions: [], ...over,
});
const msg = (v: V, over: V = {}): V => ({ id: "01JDZK8Q2N0000000000000000", from: "ops", to: "alex", thread: "01JDZK8Q2N0000000000000000", hop: 1, created: "2026-11-21T18:00:02.000Z", kind: "question", surface: SID, body: "fallback text", done: false, surface_view: v, ...over });

async function page(t: Parameters<typeof startPage>[0]) {
	const p = await startPage(t);
	const { S } = await mod("state");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona({ id: "ops", name: "Ops" })];
	const { surfaceView } = await mod("surface");
	return { ...p, S, surfaceView: (m: V) => surfaceView(m, "ops") as any };
}
const button = (root: any, label: string) => byTag(root, "button").find((b: any) => pageText(b).replace("✓ ", "").trim() === label);
const inputs = (root: any) => byTag(root, "input");

test("a choice draws the question, one button for each option, its attribution and the footer, labelled by the question", async (t) => {
	const { surfaceView } = await page(t);
	const root = surfaceView(msg(view(choice)));
	assert.equal(root.attrs.role, "group");
	const labelled = findAll(root, (n) => n.attrs?.id === root.attrs["aria-labelledby"]);
	assert.equal(labelled.length, 1, "the group is labelled by the question");
	assert.match(pageText(labelled[0]), /Which day works for the dentist\?/);
	assert.equal(root.attrs["aria-describedby"], undefined, "with no mark there is no attribution line to describe it: the chat's own header says who");
	assert.doesNotMatch(pageText(root), /made this/);
	assert.deepEqual(byTag(root, "button").map((b: any) => pageText(b).trim()), ["Tuesday", "Wednesday", "x".repeat(80)]);
	assert.match(pageText(root), /Goes to Ops as a message\. It can’t approve anything\./);
	assert.doesNotMatch(pageText(root), /password/, "a choice takes no typing, so no word about passwords");
	assert.ok(byTag(root, "button").every((b: any) => /\bsf-btn\b/.test(b.attrs.class) && !b.attrs.disabled));
	assert.equal(byTag(root, "a").length, 0);
});

test("pressing an option sends the persona, the revision and the button, nothing typed, and then asks for the messages again", async (t) => {
	const { page: pg, timers, surfaceView } = await page(t);
	pg.on("POST", `/api/surfaces/${SID}/action`, () => ({ ok: true }));
	const root = surfaceView(msg(view(choice)));
	await fire(button(root, "Wednesday"), "click");
	await timers.run();
	const post = pg.calls.find((c) => c.method === "POST")!;
	assert.deepEqual(post.body, { persona: "ops", rev: 1, component: "o2", values: {} });
	assert.equal(post.headers["Content-Type"], "application/json");
	assert.ok(timers.pending() > 0, "soon() queued a reload of the messages and surfaces");
});

test("a form draws a label for every input, a fieldset for the choice, a text field that is never autocompleted, and its own submit that is not the card's pill", async (t) => {
	const { surfaceView } = await page(t);
	const root = surfaceView(msg(view(form, { persona: "ops" })));
	const ins = inputs(root);
	const text = ins.filter((i: any) => i.attrs.type === "text");
	const radios = ins.filter((i: any) => i.attrs.type === "radio");
	const date = ins.filter((i: any) => i.attrs.type === "date");
	assert.equal(text.length, 2);
	assert.equal(radios.length, 2);
	assert.equal(date.length, 1);
	for (const i of [...text, ...date]) {
		assert.ok(i.attrs.id, "an id");
		const label = findAll(root, (n) => n.tag === "label" && n.attrs.for === i.attrs.id);
		assert.equal(label.length, 1, "exactly one label for " + i.attrs.id);
		assert.equal(i.attrs.autocomplete, "off");
		assert.match(i.attrs["data-key"], /^sf:s_01JDZK8Q2M0000000000000000:f\d$/);
	}
	assert.equal(radios[0].attrs.name, radios[1].attrs.name, "radios share a name");
	assert.equal(radios[0].attrs.name.includes(SID), true);
	assert.equal(byTag(root, "fieldset").length, 1);
	assert.equal(byTag(root, "legend").length, 1);
	assert.equal(text[0].attrs["inputmode"], "decimal", "a number field asks for a decimal keypad");
	assert.equal(text[0].attrs["aria-required"], "true");
	assert.equal(text[1].attrs["aria-required"], undefined);
	assert.equal(ins.filter((i: any) => i.attrs.autocomplete && i.attrs.autocomplete !== "off").length, 0, "no autocomplete hint but off");
	const submit = button(root, "Book it");
	assert.match(submit.attrs.class, /\bsf-go\b/);
	assert.doesNotMatch(submit.attrs.class, /\b(btn|primary)\b/, "not the approval card's primary pill");
});

test("a submit with a required field empty or a number that is not one shows the words on the field, focuses it, and sends nothing", async (t) => {
	const { page: pg, rec, surfaceView, S } = await page(t);
	const v = view(form);
	let root = surfaceView(msg(v));
	await fire(button(root, "Book it"), "click");
	assert.equal(pg.calls.filter((c) => c.method === "POST").length, 0, "nothing sent");
	assert.ok(rec.renders.length > 0, "it re-rendered to show the words");
	root = surfaceView(msg(v));
	const errs = findAll(root, (n) => n.attrs?.class === "sf-err").map((n: any) => pageText(n).trim());
	assert.deepEqual(errs, ["Pick one.", "Fill this in."]);
	const bad = inputs(root).filter((i: any) => i.attrs["aria-invalid"] === "true");
	assert.equal(bad.length, 1, "the number field");
	assert.ok(bad[0].attrs["aria-describedby"], "points at its error");
	assert.equal(findAll(root, (n) => n.tag === "fieldset" && n.attrs["aria-invalid"] === "true").length, 1);
	// A number that is not one.
	const num = inputs(root).find((i: any) => i.attrs["data-key"]?.endsWith(":f2"));
	num.value = "abc";
	fire(num, "input", event("input", num, { target: num }));
	const radio = inputs(root).find((i: any) => i.attrs.type === "radio");
	fire(radio, "change");
	root = surfaceView(msg(v));
	await fire(button(root, "Book it"), "click");
	root = surfaceView(msg(v));
	assert.deepEqual(findAll(root, (n) => n.attrs?.class === "sf-err").map((n: any) => pageText(n).trim()), ["A number, like 12 or 3.5."]);
	assert.equal(pg.calls.filter((c) => c.method === "POST").length, 0);
	void S;
});

test("a valid submit sends only the values that changed, by input id, and what was typed survives a render", async (t) => {
	const { page: pg, timers, surfaceView } = await page(t);
	pg.on("POST", `/api/surfaces/${SID}/action`, () => ({ ok: true }));
	const v = view(form);
	let root = surfaceView(msg(v));
	const type = (id: string, value: string) => {
		const el = inputs(root).find((i: any) => i.attrs["data-key"]?.endsWith(":" + id));
		el.value = value;
		fire(el, "input", event("input", el, { target: el }));
	};
	type("f2", "2");
	type("f4", "window seat");
	fire(inputs(root).find((i: any) => i.attrs.type === "radio" && i.attrs.value === "2"), "change");
	// A render rebuilds the DOM: the draft comes back into the new inputs.
	root = surfaceView(msg(v));
	assert.equal(inputs(root).find((i: any) => i.attrs["data-key"]?.endsWith(":f2")).attrs.value, "2");
	assert.equal(inputs(root).find((i: any) => i.attrs["data-key"]?.endsWith(":f4")).attrs.value, "window seat");
	assert.equal(inputs(root).find((i: any) => i.attrs.type === "radio" && i.attrs.value === "2").attrs.checked, true);
	await fire(button(root, "Book it"), "click");
	await timers.run();
	const post = pg.calls.find((c) => c.method === "POST")!;
	assert.deepEqual(post.body, { persona: "ops", rev: 1, component: "submit", values: { f1: ["2"], f2: "2", f4: "window seat" } }, "the date was left alone, so it is not sent");
});

test("a 409 or 410 drops the draft and asks for the latest; a 400 with a field puts the server's words on that field", async (t) => {
	const { page: pg, timers, surfaceView } = await page(t);
	const page_ = pg;
	const { sfInputs } = await mod("surface");
	// "Asks for the latest": the refresh a 409 or 410 schedules reads both lists.
	pg.on("GET", /^\/api\/messages/, () => ({ messages: [] }));
	pg.on("GET", "/api/surfaces", () => ({ surfaces: [] }));
	const send = async (reply: V) => {
		pg.on("POST", `/api/surfaces/${SID}/action`, () => reply);
		const v = view(choice);
		const root = surfaceView(msg(v));
		await fire(button(root, "Tuesday"), "click");
		await timers.run();
		return pageText(surfaceView(msg(v)));
	};
	// A 409 or 410 drops what was held and lets the status come from the server's state, so no red note stays over an answer that went through.
	assert.doesNotMatch(await send({ status: 409, json: { error: "stale" } }), /This changed|already answered/);
	assert.match(page_.document.getElementById("sf-live-alert")?.textContent ?? "", /This changed or was already answered; here is the latest\./, "it is said once, as an alert");
	assert.ok(timers.pending() > 0);
	const answeredNow = view(choice, { state: "answered", rev: 2, actions: [{ at: "2026-11-21T18:02:11.000Z", component: "o1", pressed: "Tuesday", values: {}, message: "ui-x" }] });
	assert.match(pageText(surfaceView(msg(answeredNow))), /You answered · /);
	assert.doesNotMatch(pageText(surfaceView(msg(answeredNow))), /This changed/);
	assert.doesNotMatch(await send({ status: 410, json: { error: "expired" } }), /This one is closed\./);
	assert.match(page_.document.getElementById("sf-live-alert")?.textContent ?? "", /This one is closed\./);
	assert.match(await send({ status: 500, json: { error: "boom" } }), /boom/, "any other failure stays on the surface in words");
	const fv = view(form);
	pg.on("POST", `/api/surfaces/${SID}/action`, () => ({ status: 400, json: { error: "“Party size” must be a number, like 12 or 3.5.", field: "f2" } }));
	const root = surfaceView(msg(fv));
	const d = inputs(root).find((i: any) => i.attrs["data-key"]?.endsWith(":f2"));
	d.value = "2";
	fire(d, "input", event("input", d, { target: d }));
	fire(inputs(root).find((i: any) => i.attrs.type === "radio"), "change");
	await fire(button(root, "Book it"), "click");
	await timers.run();
	assert.match(pageText(surfaceView(msg(fv))), /“Party size” must be a number/);
	assert.deepEqual(sfInputs(fv).map((i: any) => i.id), ["f1", "f2", "f3", "f4"]);
});

test("a press while one is going is ignored, and the buttons are disabled while it is", async (t) => {
	const { page: pg, timers, surfaceView } = await page(t);
	let release!: () => void;
	pg.on("POST", `/api/surfaces/${SID}/action`, () => new Promise((r) => (release = () => r({ ok: true }))));
	const v = view(choice);
	const root = surfaceView(msg(v));
	await fire(button(root, "Tuesday"), "click");
	const first = timers.run();
	await settle();
	assert.ok(byTag(surfaceView(msg(v)), "button").every((b: any) => b.attrs.disabled), "disabled while sending");
	assert.match(pageText(surfaceView(msg(v))), /Sending…/);
	await fire(button(root, "Wednesday"), "click");
	release();
	await first;
	assert.equal(pg.calls.filter((c) => c.method === "POST").length, 1);
});

test("an answered surface stays visible and disabled: the pressed button ticked, the values shown, and the status says how to change it", async (t) => {
	const { surfaceView } = await page(t);
	const answered = view(choice, { state: "answered", rev: 2, actions: [{ at: "2026-11-21T18:02:11.000Z", component: "o2", pressed: "Wednesday", values: {}, message: "ui-x" }] });
	const root = surfaceView(msg(answered));
	const bs = byTag(root, "button");
	assert.ok(bs.every((b: any) => b.attrs.disabled));
	const picked = bs.find((b: any) => b.attrs["aria-pressed"] === "true");
	assert.equal(pageText(picked).replace(/\s+/g, " ").trim(), "✓ Wednesday");
	assert.match(picked.attrs.class, /sf-picked/);
	assert.equal(bs.filter((b: any) => b.attrs["aria-pressed"] === "false").length, 2);
	assert.match(pageText(root), /You answered · .*\. Reply in your own words to change it\./);
	// A form: every control disabled, the values in them.
	const done = view(form, { state: "answered", rev: 2, actions: [{ at: "2026-11-21T18:02:11.000Z", component: "submit", pressed: "Book it", values: { f1: ["2"], f2: "2", f3: "2026-12-24", f4: "window seat" }, message: "ui-x" }] });
	const f = surfaceView(msg(done));
	const ins = inputs(f);
	assert.ok(ins.every((i: any) => i.attrs.disabled));
	assert.equal(ins.find((i: any) => i.attrs["data-key"]?.endsWith(":f4")).attrs.value, "window seat");
	assert.equal(ins.find((i: any) => i.attrs.type === "date").attrs.value, "2026-12-24");
	assert.equal(ins.find((i: any) => i.attrs.type === "radio" && i.attrs.value === "2").attrs.checked, true);
	assert.ok(byTag(f, "button").every((b: any) => b.attrs.disabled));
});

test("an expired, a closed and a gone surface are disabled and say so in words", async (t) => {
	const { surfaceView } = await page(t);
	for (const [state, re] of [["expired", /This expired on .*\. Reply in your own words\./], ["closed", /This is closed: the conversation moved on\. Reply in your own words\./], ["gone", /Ops is gone\./]] as const) {
		const root = surfaceView(msg(view(choice, { state })));
		assert.ok(byTag(root, "button").every((b: any) => b.attrs.disabled), state);
		assert.match(pageText(root), re, state);
		assert.doesNotMatch(pageText(root), /oes to Ops/, "no footer under a surface that takes no answer: it only repeats itself");
	}
});

test("a surface made in a run that read the web or outside text, or for another sender, says so beside its attribution", async (t) => {
	const { surfaceView } = await page(t);
	const text = (origin: V) => pageText(surfaceView(msg(view(choice, { origin: { trusted: false, tainted: false, browsed: false, ...origin } }))));
	assert.match(text({ browsed: true, tainted: true }), /Made in a run that read the web/);
	assert.match(text({ tainted: true }), /Made after reading text from outside/);
	assert.doesNotMatch(text({ tainted: true }), /read the web/);
	assert.match(text({ by: "chief" }), /Made while working on\s+chief’s message/);
	assert.match(text({ by: "bots" }), /Made while working on\s+a message from bots/);
	assert.doesNotMatch(text({}), /Made (in|after|while)/);
});

test("what a persona wrote is only ever a text node: markup in a label, a link in a text, a hand-edited address and a bad message all stay inert", async (t) => {
	const { surfaceView } = await page(t);
	const v = view(choice);
	v.a2ui.createSurface.components[1].text = "See <b>this</b> and [a link](https://example.com) or https://example.com/x";
	const root = surfaceView(msg(v));
	assert.equal(byTag(root, "a").length, 0, "a web address that got into a file is plain text");
	assert.equal(byTag(root, "b").length, 0);
	assert.match(pageText(root), /<b>this<\/b>/);
	// A component the catalog does not have draws nothing; a message with no root draws nothing at all, and the chat shows the body.
	const odd = view(choice);
	odd.a2ui.createSurface.components.push({ id: "m", component: "Image", url: "https://x.example/a.png" });
	odd.a2ui.createSurface.components[0].children.push("m");
	assert.equal(byTag(surfaceView(msg(odd)), "img").length, 0);
	const none = view(choice);
	none.a2ui.createSurface.components = [];
	assert.equal(surfaceView(msg(none)), null);
	assert.equal(surfaceView(msg({ ...view(choice), a2ui: null })), null);
	assert.equal(surfaceView(msg(view(choice, { persona: "chief" }))), null, "a view that is another persona's is not drawn here");
});

test("sfChanged, sfProblems, sfDefaults and sfAnswered", async (t) => {
	await page(t);
	const { sfAnswered, sfChanged, sfDefaults, sfProblems } = await mod("surface");
	const v = view(form);
	assert.deepEqual(sfDefaults(v), { f1: [], f2: "", f3: "", f4: "" });
	assert.deepEqual(sfChanged(v, { f1: [], f2: "3", f3: "", f4: "x", nope: "y" }), { f2: "3", f4: "x" });
	assert.deepEqual(sfChanged(v, { f1: ["1"] }), { f1: ["1"] });
	assert.deepEqual(sfProblems(v, {}), { f1: "Pick one.", f2: "Fill this in." });
	assert.deepEqual(sfProblems(v, { f1: ["1"], f2: "1e5" }), { f2: "A number, like 12 or 3.5." });
	assert.deepEqual(sfProblems(v, { f1: ["9"], f2: "1" }), { f1: "Pick one of the options." });
	assert.deepEqual(sfProblems(v, { f1: ["1"], f2: "1.5", f3: "2026-02-30" }), { f3: "A date, like 2026-12-24." });
	assert.deepEqual(sfProblems(v, { f1: ["1"], f2: "1.5", f3: "2026-12-24", f4: "a\nb" }), { f4: "One line only." });
	assert.deepEqual(sfProblems(v, { f1: ["1"], f2: "-0.5", f3: "", f4: "" }), {});
	assert.equal(sfAnswered(v), false);
	assert.equal(sfAnswered(view(choice, { state: "answered", actions: [{ component: "o1" }] })), true);
	assert.equal(sfAnswered(view(choice, { state: "answered", actions: [] })), false);
});

test("the chat draws a surface in place of the message text, skips the answer message, and shows the body when the surface cannot be drawn", async (t) => {
	const { S } = await page(t);
	const { personaView } = await mod("chat");
	S.feedback.ops = [];
	const v = view(choice);
	S.messages = [msg(v), { id: "ui-x", from: "bots", to: "ops", thread: "t", hop: 0, created: "2026-11-21T18:03:00.000Z", kind: "ui-action", body: "On your question “Which day works for the dentist?”, Alex pressed “Wednesday”.", done: false }];
	let text = pageText(personaView("ops"));
	assert.doesNotMatch(text, /made this/, "no second attribution: the chat's header says who asks");
	assert.match(text, /Goes to Ops as a message\./);
	assert.doesNotMatch(text, /fallback text/, "the fallback is not shown beside the surface");
	assert.doesNotMatch(text, /pressed “Wednesday”/, "his answer shows on the surface, not as a line of its own");
	S.messages = [msg({ ...v, a2ui: { version: "1.0", createSurface: { components: [] } } })];
	text = pageText(personaView("ops"));
	assert.match(text, /fallback text/);
	assert.doesNotMatch(text, /made this|Goes to Ops/);
	// A message of an older server has no view at all.
	S.messages = [msg(undefined as never, { surface_view: undefined })];
	assert.match(pageText(personaView("ops")), /fallback text/);
});

test("home lists the open surfaces from the files, once, and not as unread text", async (t) => {
	const { S } = await page(t);
	const { homeView } = await mod("home");
	S.messages = [msg(view(choice))];
	S.surfaces = [{ id: SID, persona: "ops", kind: "choice", title: "Which day works for the dentist?", created: "2026-11-21T18:00:00.000Z", expires: "2026-11-28T18:00:00.000Z" }, { id: "s_2", persona: "ops", kind: "form", title: "Dinner on Friday", created: "2026-11-21T18:01:00.000Z", expires: "x" }];
	const root = homeView();
	const text = pageText(root);
	assert.match(text, /asks you/);
	assert.match(text, /has a form for you/);
	assert.equal((text.match(/Which day works for the dentist\?/g) ?? []).length, 1, "the title once: the unread fallback is not listed too");
	assert.doesNotMatch(text, /fallback text/);
	const links = findAll(root, (n) => n.tag === "a" && n.attrs.href === "#/p/ops");
	assert.ok(links.length >= 2);
	S.surfaces = [];
	assert.doesNotMatch(pageText(homeView()), /asks you/);
});

test("the stream: a surface event reloads the messages and the surfaces, and a new message reloads the surfaces too", async (t) => {
	const { page: pg, timers } = await page(t);
	const { onEvent } = await mod("events");
	pg.on("GET", /\/api\/(messages|surfaces|personas|feed)/, () => ({ messages: [], surfaces: [], personas: [] }));
	onEvent({ source: "bots", type: "surface.changed", persona: "ops", data: { id: SID } });
	await timers.run();
	await settle();
	assert.ok(pg.calls.some((c) => c.path.startsWith("/api/surfaces")));
	assert.ok(pg.calls.some((c) => c.path.startsWith("/api/messages")));
});

test("steps say what the two tools did, in plain words", async (t) => {
	await page(t);
	const { stepText } = await mod("steps");
	assert.equal(stepText("bots_ui_choice", {}, true), "asked you a question with buttons");
	assert.equal(stepText("bots_ui_form", {}, false), "showing you a form");
});

// ---- what the files must keep true ----
const JS = path.join(import.meta.dirname, "..", "ui", "js");

test("surfaceView is called by the chat only, and the renderer builds no markup from text: no innerHTML, no outerHTML, no insertAdjacentHTML, no eval, no style from a persona", () => {
	const files = fs.readdirSync(JS).filter((f) => f.endsWith(".js"));
	const callers = files.filter((f) => /\bsurfaceView\(/.test(fs.readFileSync(path.join(JS, f), "utf8"))).sort();
	assert.deepEqual(callers, ["chat.js", "surface.js"]);
	const src = fs.readFileSync(path.join(JS, "surface.js"), "utf8");
	for (const bad of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function", "createContextualFragment", "srcdoc", "setAttribute("]) assert.ok(!src.includes(bad), `surface.js has ${bad}`);
	// The only style it sets is the hue of the persona, from its id.
	const styles = [...src.matchAll(/style:\s*([^,}]+)/g)].map((m) => m[1].trim());
	assert.deepEqual(styles, ['"--h:" + hue(persona)']);
	assert.ok(!/\b(href|src|action|formaction)\s*:/.test(src), "no URL attribute of any kind");
	assert.ok(!/\bimg\b|\bvideo\b|\biframe\b|window\.open|location\./.test(src), "nothing that loads or opens");
});

test("the surface styles use no position, so nothing overlays the page or a card, and the submit has its own look", () => {
	const css = uiCss();
	const pages = fs.readFileSync(path.join(JS, "..", "css", "pages.css"), "utf8");
	const block = pages.slice(pages.indexOf("/* ---- surfaces:"));
	assert.ok(block.length > 500);
	const mobile = fs.readFileSync(path.join(JS, "..", "css", "mobile.css"), "utf8");
	assert.doesNotMatch(mobile.split("\n").filter((l) => /\.sf/.test(l)).join("\n"), /\bposition\s*:/);
	assert.doesNotMatch(block, /\bposition\s*:/);
	assert.doesNotMatch(block, /\bz-index\b/);
	assert.match(block, /\.sf-go \{[^}]*box-shadow: inset 0 0 0 2px var\(--sf-ink\)/);
	assert.match(block, /\.sf \.btn \{[^}]*white-space: normal; text-align: start/);
	// The line is the persona's hue at 30% saturation, at 42% lightness on the light page and 58% on the dark: at least 3.5:1 against the page and 3.5:1 against the panel's tint, for every one of the 13 hues.
	assert.ok(css.includes("--sf-line-l: 42%") && css.includes("--sf-line-l: 58%"), "both themes set the line's lightness");
	// The submit's edge is the persona's hue at 36% lightness on the light page and 64% on the dark: at least 3.6:1 against the page for every one of the 13 hues the page can pick.
	assert.ok(css.includes("--sf-ink-l: 36%") && css.includes("--sf-ink-l: 64%"));
});

test("a press is held four seconds with an Undo: nothing is sent until then, and Undo sends nothing at all", async (t) => {
	const { page: pg, timers, surfaceView } = await page(t);
	pg.on("POST", `/api/surfaces/${SID}/action`, () => ({ ok: true }));
	const v = view(choice);
	let root = surfaceView(msg(v));
	await fire(button(root, "Wednesday"), "click");
	assert.equal(pg.calls.filter((c) => c.method === "POST").length, 0, "held, not sent");
	assert.ok(timers.delays.includes(4000), "for four seconds");
	root = surfaceView(msg(v));
	assert.match(pageText(root).replace(/\s+/g, " "), /Sending Wednesday · Undo/);
	assert.ok(byTag(root, "button").filter((b: any) => /sf-btn/.test(b.attrs.class)).every((b: any) => b.attrs.disabled), "no second press while it is held");
	// Undo cancels: the buttons come back, the status is empty, and when the time passes nothing goes.
	await fire(button(root, "Undo"), "click");
	root = surfaceView(msg(v));
	assert.ok(byTag(root, "button").every((b: any) => !b.attrs.disabled));
	assert.doesNotMatch(pageText(root), /Sending/);
	await timers.run();
	assert.equal(pg.calls.filter((c) => c.method === "POST").length, 0, "nothing was sent");
	// Pressed again and left alone, it goes once the hold ends.
	await fire(button(root, "Tuesday"), "click");
	assert.equal(pg.calls.filter((c) => c.method === "POST").length, 0);
	await timers.run();
	assert.deepEqual(pg.calls.filter((c) => c.method === "POST").map((c) => c.body), [{ persona: "ops", rev: 1, component: "o1", values: {} }]);
});

test("a form's submit is held the same way, with the problems checked first and the typed values kept through an Undo", async (t) => {
	const { page: pg, timers, surfaceView } = await page(t);
	pg.on("POST", `/api/surfaces/${SID}/action`, () => ({ ok: true }));
	const v = view(form);
	let root = surfaceView(msg(v));
	await fire(button(root, "Book it"), "click");
	assert.equal(timers.delays.filter((d) => d === 4000).length, 0, "an invalid form is not held: it shows its words");
	const num = inputs(root).find((i: any) => i.attrs["data-key"]?.endsWith(":f2"));
	num.value = "2";
	fire(num, "input", event("input", num, { target: num }));
	fire(inputs(root).find((i: any) => i.attrs.type === "radio"), "change");
	root = surfaceView(msg(v));
	await fire(button(root, "Book it"), "click");
	root = surfaceView(msg(v));
	assert.match(pageText(root).replace(/\s+/g, " "), /Sending Book it · Undo/);
	assert.ok(inputs(root).every((i: any) => i.attrs.disabled), "the fields are held too");
	await fire(button(root, "Undo"), "click");
	root = surfaceView(msg(v));
	assert.equal(inputs(root).find((i: any) => i.attrs["data-key"]?.endsWith(":f2")).attrs.value, "2", "what was typed is still there");
	assert.equal(pg.calls.filter((c) => c.method === "POST").length, 0);
});

// ---- announcements, focus, Enter and names ----
/** A page that draws the surface for real: the root holds it, and every render draws it again, as main.js does. */
async function mounted(t: Parameters<typeof startPage>[0], v: V) {
	const p = await page(t);
	const root = p.page.mountRoot();
	const draw = () => root.replaceChildren(p.surfaceView(msg(v)));
	(await mod("late")).wire(draw, () => {});
	draw();
	p.page.on("POST", `/api/surfaces/${SID}/action`, () => ({ ok: true }));
	return { ...p, root, draw };
}
const live = (p: { page: any }, urgent = false) => p.page.document.getElementById(urgent ? "sf-live-alert" : "sf-live-status");

test("progress and the answer are announced from one live region outside the page's root, and a refusal from an alert region", async (t) => {
	const p = await mounted(t, view(choice));
	assert.equal(live(p), null, "nothing until something is said");
	await fire(button(p.root, "Wednesday"), "click");
	const status = live(p);
	assert.ok(status, "the region exists");
	assert.ok(!p.root.contains(status), "outside the root that every render rebuilds");
	assert.equal(status.attrs.role, "status");
	assert.match(status.textContent, /Sending Wednesday\. Undo is available for 4 seconds; leaving this tab sends it now\./);
	// A render rebuilds the root and the region stays the same node, still holding the words.
	p.draw();
	assert.equal(live(p), status);
	assert.match(status.textContent, /Sending Wednesday/);
	// The visible status line is not a second live region.
	const line = p.page.document.getElementById(`sf-${SID}-status`);
	assert.ok(line);
	assert.equal(line.attrs.role, undefined);
	assert.equal(line.attrs["aria-live"], undefined);
	await p.timers.run();
	assert.match(status.textContent, /You answered: Wednesday/);
	assert.equal(live(p, true)?.textContent ?? "", "", "no alert for a success");
});

test("a refusal is said from an alert region: the problems of a form, and the server's words", async (t) => {
	const p = await mounted(t, view(form));
	await fire(button(p.root, "Book it"), "click");
	const alert = live(p, true);
	assert.ok(alert && !p.root.contains(alert));
	assert.equal(alert.attrs.role, "alert");
	assert.match(alert.textContent, /Not sent\. Where: Pick one\. Party size: Fill this in\./);
	assert.match(live(p)?.textContent ?? "", /^$/, "and the polite region says nothing of it");
	// What the alert said is over once something else is said: a reader that walks the page does not find a stale refusal.
	await fire(inputs(p.root).find((i: any) => i.attrs.type === "radio"), "change");
	const num = inputs(p.root).find((i: any) => i.attrs["data-key"]?.endsWith(":f2"));
	num.value = "2";
	fire(num, "input", event("input", num, { target: num }));
	const day = inputs(p.root).find((i: any) => i.attrs.type === "date");
	day.value = "2026-12-24";
	fire(day, "input", event("input", day, { target: day }));
	p.draw();
	await fire(button(p.root, "Book it"), "click");
	assert.equal(live(p, true)!.textContent, "", "the refusal is cleared when the hold is announced");
	assert.match(live(p)!.textContent, /Sending Book it/);
	// The server refuses.
	p.page.on("POST", `/api/surfaces/${SID}/action`, () => ({ status: 409, json: { error: "stale" } }));
	const v2 = view(choice);
	const c = await mounted(t, v2);
	c.page.on("POST", `/api/surfaces/${SID}/action`, () => ({ status: 409, json: { error: "stale" } }));
	await fire(button(c.root, "Tuesday"), "click");
	await c.timers.run();
	assert.match(live(c, true)!.textContent, /This changed or was already answered/);
});

test("after a press, focus is on the status line, and Undo puts it back on the button that was pressed", async (t) => {
	const p = await mounted(t, view(choice));
	const document = p.page.document;
	await fire(button(p.root, "Wednesday"), "click");
	assert.equal(document.activeElement.attrs.id, `sf-${SID}-status`);
	assert.equal(document.activeElement.attrs.tabindex, "-1");
	await fire(button(p.root, "Undo"), "click");
	assert.equal(document.activeElement.attrs.id, `sf-${SID}-o2`);
	await fire(button(p.root, "Wednesday"), "click");
	await p.timers.run();
	assert.equal(document.activeElement.attrs.id, `sf-${SID}-status`, "and it stays there once it is sent");
});

test("Enter in a text, number or date field submits the form, and does nothing in a composing input or a choice", async (t) => {
	const p = await mounted(t, view(form));
	const enter = (el: any, extra = {}) => { const e = event("keydown", el, { key: "Enter", ...extra }); fire(el, "keydown", e); return e; };
	const field = (id: string) => inputs(p.root).find((i: any) => i.attrs["data-key"]?.endsWith(":" + id));
	const e1 = enter(field("f4"));
	assert.equal(e1.defaultPrevented, true);
	assert.match(live(p, true)!.textContent, /Not sent\./, "an incomplete form says what is missing");
	const num = field("f2");
	num.value = "2";
	fire(num, "input", event("input", num, { target: num }));
	fire(inputs(p.root).find((i: any) => i.attrs.type === "radio"), "change");
	p.draw();
	enter(field("f2"), { isComposing: true });
	assert.equal(p.timers.delays.filter((d) => d === 4000).length, 0, "an IME's Enter only commits the composition");
	enter(field("f2"));
	assert.equal(p.timers.delays.filter((d) => d === 4000).length, 1, "held, as the button would hold it");
	assert.match(pageText(p.root).replace(/\s+/g, " "), /Sending Book it · Undo/);
	assert.equal(field("f2").attrs.type, "text");
	assert.equal(findAll(p.root, (n) => n.tag === "form").length, 0, "not a form element: the CSP refuses form posts");
});

test("the accessible names are the words and nothing else: the required mark and the tick are hidden, and a group's error reaches each option", async (t) => {
	const { surfaceView } = await page(t);
	const v = view(form);
	const root = surfaceView(msg(v));
	const req = findAll(root, (n) => n.attrs?.class === "sf-req");
	assert.ok(req.length >= 2);
	assert.ok(req.every((n: any) => n.attrs["aria-hidden"] === "true"), "the word required is for the eye; aria-required says it");
	// Answered: the tick is hidden from the name, so the button reads as its label with aria-pressed.
	const done = view(choice, { state: "answered", rev: 2, actions: [{ at: "2026-11-21T18:02:11.000Z", component: "o2", pressed: "Wednesday", values: {}, message: "ui-x" }] });
	const picked = byTag(surfaceView(msg(done)), "button").find((b: any) => b.attrs["aria-pressed"] === "true");
	const tick = findAll(picked, (n) => n.tag === "span" && pageText(n).trim() === "✓");
	assert.equal(tick.length, 1);
	assert.equal(tick[0].attrs["aria-hidden"], "true");
	// A choice field in error: the fieldset and every radio point at the error.
	const p = await mounted(t, view(form));
	await fire(button(p.root, "Book it"), "click");
	p.draw();
	const radios = inputs(p.root).filter((i: any) => i.attrs.type === "radio");
	const err = findAll(p.root, (n) => n.attrs?.class === "sf-err")[0];
	assert.ok(radios.length === 2 && radios.every((r: any) => r.attrs["aria-describedby"] === err.attrs.id), "each radio is described by the group's error");
});

test("the radio rows are at least 44px tall on a phone, like the buttons", () => {
	const mobile = fs.readFileSync(path.join(JS, "..", "css", "mobile.css"), "utf8");
	const rule = mobile.split("\n").find((l) => /\.sf \.btn/.test(l)) ?? "";
	assert.match(rule, /\.sf-opt/);
	assert.match(rule, /min-height: 44px/);
});

// ---- the page's smaller things ----
test("the attribution line is drawn only with a mark, with its time, and the chat shows the usual time row when there is none", async (t) => {
	const { surfaceView, S } = await page(t);
	const marked = surfaceView(msg(view(choice, { origin: { trusted: false, browsed: true, tainted: true, by: "chief" } })));
	assert.match(pageText(marked), /Ops made this · /);
	assert.match(pageText(marked), /Made in a run that read the web/);
	assert.match(pageText(marked), /Made while working on .* message/);
	assert.equal(findAll(marked, (n) => n.attrs?.id === marked.attrs["aria-describedby"]).length, 1, "described by its attribution when there is one");
	assert.match(pageText(surfaceView(msg(view(choice, { origin: { trusted: false, browsed: false, tainted: true } })))), /Made after reading text from outside/);
	const { personaView } = await mod("chat");
	S.feedback.ops = [];
	const whens = (v: V) => { S.messages = [msg(v)]; return findAll(personaView("ops"), (n) => n.attrs?.class === "when").length; };
	assert.equal(whens(view(choice)), 1, "no mark: the usual time under it");
	assert.equal(whens(view(choice, { origin: { trusted: false, tainted: true, browsed: false } })), 0, "a mark: the time is on its line");
});

test("an expired or closed surface looks inert: no tint, the pills dimmed; an answered one keeps its picked answer loud", () => {
	const pages = fs.readFileSync(path.join(JS, "..", "css", "pages.css"), "utf8");
	assert.match(pages, /\.sf\.done:not\(:has\(\.sf-picked\)\) \{[^}]*background: transparent/);
	assert.match(pages, /\.sf\.done:not\(:has\(\.sf-picked\)\) \.sf-btn, \.sf\.done:not\(:has\(\.sf-picked\)\) \.sf-opt \{[^}]*opacity: \.55/);
});

test("the controls are warm: lines and focus take the persona's hue, a picked answer is a soft tint with a hue edge, a choice field is one list with dividers, and a phone stacks the buttons", () => {
	const base = fs.readFileSync(path.join(JS, "..", "css", "base.css"), "utf8");
	const pages = fs.readFileSync(path.join(JS, "..", "css", "pages.css"), "utf8");
	const mobile = fs.readFileSync(path.join(JS, "..", "css", "mobile.css"), "utf8");
	assert.doesNotMatch(base, /--sf-line: #/, "the line is no longer a flat grey");
	assert.match(pages, /\.sf-wrap \{[^}]*--sf-line: hsl\(var\(--h\)/);
	assert.match(pages, /\.sf :focus-visible \{ outline: 2px solid var\(--sf-ink\)/);
	assert.match(pages, /\.sf \.btn\.sf-picked \{[^}]*background: hsl\(var\(--h\)[^}]*box-shadow: inset 0 0 0 2px var\(--sf-ink\)/);
	assert.doesNotMatch(pages, /\.sf-picked \{[^}]*background: var\(--fg\)/, "not solid black or white");
	assert.match(pages, /\.sf-opts \{[^}]*gap: 0[^}]*border: 1px solid var\(--sf-line\)[^}]*overflow: hidden/);
	assert.match(pages, /\.sf-opt \+ \.sf-opt \{[^}]*border-top: 1px solid var\(--sf-line\)/);
	assert.match(pages, /\.sf-opt:has\(input:checked\) \{[^}]*background: hsl\(var\(--h\)/);
	assert.match(pages, /accent-color: var\(--sf-ink\)/);
	assert.match(mobile, /\.sf-row:has\(\.sf-btn\) \{[^}]*flex-direction: column[^}]*align-items: stretch/);
	assert.match(mobile, /\.sf-row:has\(\.sf-btn\) > \.sf-btn \{[^}]*justify-content: flex-start/, "more specific than the rule that centres a row's buttons, or a short one is centred while a long one starts at the left");
});

test("a number takes one decimal comma, as an iOS keypad in a comma-decimal locale offers: it is checked and sent with a point", async (t) => {
	const { page: pg, timers, surfaceView } = await page(t);
	const { sfProblems } = await mod("surface");
	const v = view(form);
	assert.deepEqual(sfProblems(v, { f1: ["1"], f2: "3,5" }), {});
	assert.deepEqual(sfProblems(v, { f1: ["1"], f2: "-0,25" }), {});
	for (const bad of ["3,5,6", "1.234,5", "3,", ",5", "1,2.3"]) assert.deepEqual(sfProblems(v, { f1: ["1"], f2: bad }), { f2: "A number, like 12 or 3.5." }, bad);
	pg.on("POST", `/api/surfaces/${SID}/action`, () => ({ ok: true }));
	const root = surfaceView(msg(v));
	const num = inputs(root).find((i: any) => i.attrs["data-key"]?.endsWith(":f2"));
	num.value = "3,5";
	fire(num, "input", event("input", num, { target: num }));
	fire(inputs(root).find((i: any) => i.attrs.type === "radio"), "change");
	await fire(button(surfaceView(msg(v)), "Book it"), "click");
	await timers.run();
	assert.deepEqual(pg.calls.find((c) => c.method === "POST")!.body.values, { f1: ["1"], f2: "3.5" });
});

test("a press held when the tab closes is sent at once with keepalive, and a held press whose surface the server says is closed is dropped, not left Sending", async (t) => {
	const { page: pg, timers, surfaceView } = await page(t);
	const { sfFlush } = await mod("surface");
	pg.on("POST", `/api/surfaces/${SID}/action`, () => ({ ok: true }));
	pg.on("GET", /^\/api\/messages/, () => ({ messages: [] }));
	pg.on("GET", "/api/surfaces", () => ({ surfaces: [] }));
	const v = view(choice);
	let root = surfaceView(msg(v));
	await fire(button(root, "Wednesday"), "click");
	assert.equal(pg.calls.filter((c) => c.method === "POST").length, 0, "held");
	sfFlush();   // pagehide
	await settle(5);
	const posts = pg.calls.filter((c) => c.method === "POST");
	assert.equal(posts.length, 1, "sent at once");
	assert.equal(posts[0].keepalive, true, "so that it outlives the page");
	await timers.run();
	assert.equal(pg.calls.filter((c) => c.method === "POST").length, 1, "and not sent again when the hold's time ends");
	// A different surface: held, then the server's state says it moved on.
	const w = view(choice, { id: "s_01JDZK8Q2M0000000000000009" });
	pg.on("POST", "/api/surfaces/s_01JDZK8Q2M0000000000000009/action", () => ({ ok: true }));
	root = surfaceView(msg(w));
	await fire(button(root, "Wednesday"), "click");
	assert.match(pageText(surfaceView(msg(w))).replace(/\s+/g, " "), /Sending Wednesday · Undo/);
	const closed = pageText(surfaceView(msg(view(choice, { id: "s_01JDZK8Q2M0000000000000009", state: "closed" })))).replace(/\s+/g, " ");
	assert.match(closed, /This is closed: the conversation moved on/);
	assert.doesNotMatch(closed, /Sending/);
	await timers.run();
	assert.equal(pg.calls.filter((c) => c.method === "POST" && c.path.includes("0000000009")).length, 0, "the dropped press is never sent");
});
