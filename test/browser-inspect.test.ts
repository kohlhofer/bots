// INSPECT_FN (src/browser-page.ts) run against a hand-made DOM of a few elements, so that what it classifies for the shapes
// that matter is seen once without a browser. The mock knows only what the function reads; a real page's markup, its
// layout and its scripts are still the real-container test's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FORM_FN, INSPECT_FN, parseFacts, parseForm, route } from "../src/browser-page.ts";

/** Every element made, so that a label finds its control and a form its elements as the DOM's `labels`, `form` and `elements` do. */
let all: El[] = [];
const ids: Record<string, El> = {};
/** Roots whose members are on their prototypes, as a browser's are. */
class ShadowRoot {
	#host: El;
	constructor(h: El) { this.#host = h; }
	get nodeType() { return 11; }
	get host() { return this.#host; }
}
class DocRoot {
	get nodeType() { return 9; }
}
const FIELDS = ["input", "button", "select", "textarea", "x-field"];
class El {
	tag: string;
	a: Record<string, string>;
	p: El | null;
	kids: El[] = [];
	/** Set on the first element of a shadow tree: the host it is in. Such an element has no parent element. */
	host: El | null = null;
	constructor(tag: string, a: Record<string, string> = {}, p: El | null = null) {
		this.tag = tag;
		this.a = a;
		this.p = p;
		p?.kids.push(this);
		all.push(this);
		if (a.id) ids[a.id] = this;
	}
	get localName() { return this.tag; }
	get nodeType() { return 1; }
	get parentElement() { return this.p; }
	get textContent(): string { return this.kids.map((k) => k.textContent).join("") || (this.a.text ?? ""); }
	get type() { return this.a.type ?? (this.tag === "button" ? "submit" : "text"); }
	/** The `form=` attribute names a form by id; otherwise the nearest form around it. */
	get form(): El | null {
		if (!FIELDS.includes(this.tag)) return null;
		if (this.a.form !== undefined) return ids[this.a.form]?.tag === "form" ? ids[this.a.form] : null;
		for (let n = this.p; n; n = n.p) if (n.tag === "form") return n;
		return null;
	}
	get method() { return (this.a.method ?? "get").toLowerCase(); }
	get action() { return this.a.action ?? ""; }
	get elements(): El[] { return all.filter((x) => FIELDS.includes(x.tag) && x.form === this); }
	/** The labels of a control: those that name it with `for`, and a label around it that names nothing. */
	get labels(): El[] { return FIELDS.includes(this.tag) ? all.filter((l) => l.tag === "label" && (l.a.for ? l.a.for === this.a.id : l.contains(this))) : []; }
	get control(): El | null { return this.a.for ? ids[this.a.for] : (this.kids.length ? all.find((x) => FIELDS.includes(x.tag) && this.contains(x)) ?? null : null); }
	get readOnly() { return false; }
	get isContentEditable() { return "contenteditable" in this.a; }
	get checked() { return "checked" in this.a; }
	get value() { return this.a.value ?? (this.tag === "textarea" ? this.textContent : this.type === "checkbox" || this.type === "radio" ? "on" : ""); }
	get options(): El[] { return this.kids.filter((k) => k.tag === "option"); }
	get selected() { return "selected" in this.a; }
	get label() { return this.a.label ?? this.textContent; }
	get enctype() { return this.a.enctype ?? "application/x-www-form-urlencoded"; }
	get shadowRoot(): null { return null; }
	hasAttribute(n: string) { return n in this.a; }
	getAttribute(n: string) { return this.a[n] ?? null; }
	/** Like the DOM's: not shadow-including. */
	contains(o: El | null) { for (let n = o; n; n = n.p) if (n === this) return true; return false; }
	getRootNode() { let n: El = this; while (n.p) n = n.p; return n.host ? new ShadowRoot(n.host) : new DocRoot(); }
	closest(sel: string): El | null { for (let n: El | null = this; n; n = n.p) if (n.matches(sel)) return n; return null; }
	querySelector() { return null; }
	matches(sel: string): boolean {
		return sel.split(",").map((s) => s.trim()).some((s) => {
			const role = /^\[role=(\w+)\]$/.exec(s);
			if (role) return this.a.role === role[1];
			if (s === "a[href]" || s === "area[href]") return this.tag === s.slice(0, -6) && "href" in this.a;
			if (s.startsWith("input:not")) return this.tag === "input" && this.a.type !== "hidden";
			if (s === ":disabled") return "disabled" in this.a;
			return this.tag === s;
		});
	}
}
/** The document, with its members on its prototype as a browser's are. */
class Doc {
	active: El | null = null;
	get activeElement() { return this.active; }
	get body() { return null; }
	get documentElement() { return null; }
	get title() { return "real title"; }
	querySelector(): El | null { return null; }
}
const g = globalThis as unknown as Record<string, unknown>;
const run = (self: El | undefined, target?: El, mode?: boolean | string, doc: Doc = new Doc()) => {
	g.getComputedStyle = () => ({ opacity: "1", visibility: "visible" });
	doc.active = mode === "focus" ? (self ?? null) : null;
	g.document = doc;
	const fn = new Function(`return (${INSPECT_FN})`)() as (this: unknown, t: unknown, m: unknown) => string;
	return JSON.parse(fn.call(self, target, mode));
};

const fresh = () => {
	all = [];
	for (const k of Object.keys(ids)) delete ids[k];
};

test("the element INSPECT classifies is the one the DOM activates: an ARIA span in a submit button is the submit, a submit in the ref's label or a label of another control is not the ref", () => {
	fresh();
	const form = new El("form", { method: "post", action: "https://x.example/p" });
	const btn = new El("button", { type: "submit" }, form);
	const span = new El("span", { role: "checkbox" }, btn);
	const box = new El("input", { type: "checkbox" }, form);
	ids.btn = btn;
	// The ref is the span and the pointer hits it: the button is what the click submits.
	let f = run(span, undefined, true);
	assert.deepEqual([f.tag, f.form.submitter, f.form.method, f.inside], ["button", true, "post", true]);
	// The ref is the checkbox and the pointer hits a submit button: that is covering it, and it is what would be pressed.
	f = run(btn, box, false);
	assert.deepEqual([f.tag, f.inside], ["button", false]);
	// The pointer hits the ref itself.
	f = run(box, box, false);
	assert.deepEqual([f.tag, f.type, f.inside], ["input", "checkbox", true]);
	// A label for the submit button is the submit button, not the checkbox.
	const lab = new El("label", { for: "btn" }, form);
	f = run(new El("span", {}, lab), box, false);
	assert.deepEqual([f.tag, f.inside], ["button", false]);
	// No ref and no hit mode (a field's own facts), and the focused element of the page.
	assert.equal(run(box).tag, "input");
	assert.deepEqual([run(box, undefined, "focus").tag, run(box, undefined, "focus").form.method], ["input", "post"]);
});

test("a form or a document with a member named like a real one (a control called action, elements or method, an image called activeElement) is read through the prototype", () => {
	fresh();
	const form = new El("form", { method: "post", action: "https://x.example/p" });
	const box = new El("input", { type: "checkbox" }, form);
	const submit = new El("button", { type: "submit" }, form);
	// A named element shows up as an own property of a form and of a document, ahead of what the prototype defines.
	const clutter = new El("input", { name: "x" });
	for (const k of ["action", "method", "elements", "form", "parentElement", "localName"]) Object.defineProperty(form, k, { value: clutter });
	const doc = new Doc();
	Object.defineProperty(doc, "activeElement", { value: new El("img") });
	let f = run(submit, box, false, doc);
	assert.deepEqual([f.tag, f.inside, f.form.method, f.form.to, f.form.hasSubmit, f.form.submitter], ["button", false, "post", "https://x.example/p", true, true]);
	f = run(box, undefined, "focus", doc);
	assert.equal(f.tag, "input", "focus is the page's real active element");
});

test("a ref that sits inside a label of another control is not pressed as itself: the click activates the other control, which is not the ref", () => {
	fresh();
	const form = new El("form", { method: "post", action: "https://x.example/p" });
	const other = new El("input", { type: "checkbox" }, form);
	ids.other = other;
	const lab = new El("label", { for: "other" }, form);
	const span = new El("span", { role: "checkbox" }, lab);
	const f = run(span, undefined, true);
	assert.deepEqual([f.tag, f.inside], ["input", false]);
	assert.ok(f.cover, "and it says what is there");
});

/** What a persona's step is read as: the page's facts through the parser, then the route. */
const routed = (facts: object, step: object) => route(step as never, parseFacts(JSON.stringify(facts)), { signedIn: false });

test("a pointer that hits the ref's own label is inside it; a label of the ref that holds a submit is the submit", () => {
	fresh();
	const form = new El("form", { method: "post", action: "https://x.example/p" });
	const box = new El("input", { type: "checkbox", id: "own" }, form);
	const lab = new El("label", { for: "own" }, form);
	const text = new El("span", {}, lab);
	assert.deepEqual(box.labels, [lab], "the mock's labels are real");
	let f = run(text, box, false);
	assert.deepEqual([f.tag, f.type, f.inside], ["input", "checkbox", true], "the click on the label toggles the ref");
	const go = new El("button", { type: "submit" }, lab);
	f = run(go, box, false);
	assert.deepEqual([f.tag, f.inside, f.form.submitter], ["button", false, true], "the submit inside the label is what is pressed");
});

test("a submit button outside its form (form=) and a form whose controls are a select and a textarea are read through the form's elements", () => {
	fresh();
	const form = new El("form", { id: "far", method: "post", action: "https://x.example/p" });
	const sel = new El("select", {}, form);
	const area = new El("textarea", {}, form);
	const away = new El("button", { type: "submit", form: "far" });
	assert.deepEqual(form.elements, [sel, area, away], "the form's elements include a control outside it that names it");
	const f = run(away, undefined, true);
	assert.deepEqual([f.tag, f.form.method, f.form.submitter, f.form.hasSubmit], ["button", "post", true, true]);
	assert.equal(run(sel).form.hasSubmit, true, "the select's form has the outside submit");
	const lone = new El("form", { method: "post", action: "https://x.example/q" });
	const only = new El("select", {}, lone);
	new El("textarea", {}, lone);
	assert.equal(run(only).form.hasSubmit, false, "a form of a select and a textarea has no submit");
});

test("role and contenteditable on a native control: INSPECT reads the control, and route sends a submit, an arrow key on a choice and a script link to the checker", () => {
	fresh();
	const form = new El("form", { method: "post", action: "https://x.example/p" });
	const sub = new El("button", { type: "submit", role: "textbox", contenteditable: "" }, form);
	const img = new El("input", { type: "image", role: "searchbox" }, form);
	const sel = new El("select", { role: "textbox" });
	const radio = new El("input", { type: "radio", role: "textbox" });
	const js = new El("a", { href: "javascript:void(0)", role: "textbox" });
	const post = { kind: "check", effect: { kind: "form", method: "POST", to: "https://x.example/p" } };
	for (const el of [sub, img]) {
		const f = run(el, undefined, true);
		assert.deepEqual([f.form.submitter, f.role], [true, el === sub ? "textbox" : "searchbox"]);
		assert.deepEqual(routed(f, { action: "click" }), post);
		assert.deepEqual(routed(run(el, undefined, "focus"), { action: "press", key: "Space" }), post);
	}
	assert.equal(routed(run(sel, undefined, "focus"), { action: "press", key: "ArrowDown" }).kind, "check");
	assert.equal(routed(run(radio, undefined, "focus"), { action: "press", key: "ArrowRight" }).kind, "check");
	assert.equal(routed(run(js, undefined, true), { action: "click" }).kind, "check");
	// The same attributes on a span are a field: the caret goes in.
	assert.equal(routed(run(new El("span", { role: "textbox" }), undefined, true), { action: "click" }).kind, "prepare");
});

test("a span in a shadow root inside a submit button is the submit button; a focused span in a button, and one in a link, are read as the control around them", () => {
	fresh();
	const form = new El("form", { method: "post", action: "https://x.example/p" });
	const btn = new El("button", { type: "submit" }, form);
	const host = new El("div", {}, btn);
	const inner = new El("span", { role: "textbox", contenteditable: "" });
	inner.host = host;
	assert.equal(btn.contains(inner), false, "contains does not cross a shadow root");
	let f = run(inner, undefined, true);
	assert.deepEqual([f.tag, f.inside, f.form.submitter], ["button", true, true]);
	assert.deepEqual(routed(f, { action: "click" }), { kind: "check", effect: { kind: "form", method: "POST", to: "https://x.example/p" } });
	// The ref is the button and the pointer hits the span in the shadow root: that is the ref itself.
	f = run(inner, btn, false);
	assert.deepEqual([f.tag, f.inside], ["button", true]);
	// A key at a focused span goes to the control around it.
	const k = new El("span", { role: "checkbox", tabindex: "0" }, btn);
	f = run(k, undefined, "focus");
	assert.deepEqual([f.tag, f.form.submitter], ["button", true]);
	assert.equal(routed(f, { action: "press", key: "Space" }).kind, "check");
	const a = new El("a", { href: "https://x.example/next" }, form);
	const inLink = new El("span", { role: "checkbox", tabindex: "0" }, a);
	assert.equal(run(inLink, undefined, "focus").tag, "a");
	// A label is not pressed by a key: a focused span in a label stays itself.
	const lab = new El("label", { for: "x" }, form);
	new El("input", { type: "checkbox", id: "x" }, form);
	assert.equal(run(new El("span", { tabindex: "0" }, lab), undefined, "focus").tag, "span");
	// A text field is itself.
	assert.equal(run(new El("input", { type: "text" }, form), undefined, "focus").tag, "input");
});

const formOf = (submit: El, doc: Doc = new Doc()) => {
	g.getComputedStyle = () => ({ opacity: "1", visibility: "visible" });
	g.location = { href: "https://x.example/page" };
	g.document = doc;
	const fn = new Function(`return (${FORM_FN})`)() as (this: unknown, t: unknown, m: unknown) => string;
	return parseForm(fn.call(submit, undefined, false));
};

test("FORM_FN builds the entry list of the form a submit button sends: its controls in order, no disabled, unnamed, unchecked or other buttons, the submitter's own name and value, a select's selected options", () => {
	fresh();
	const form = new El("form", { method: "POST", action: "https://x.example/book", id: "f" });
	new El("input", { name: "name", value: "Ana" }, form);
	new El("input", { type: "hidden", name: "csrf", value: "t0k" }, form);
	new El("input", { name: "off", value: "x", disabled: "" }, form);
	new El("input", { value: "unnamed" }, form);
	new El("input", { type: "checkbox", name: "on" , checked: "" }, form);
	new El("input", { type: "checkbox", name: "unchecked" }, form);
	new El("textarea", { name: "note", text: "a\nb" }, form);
	const sel = new El("select", { name: "party" }, form);
	new El("option", { value: "1", text: "1 guest" }, sel);
	new El("option", { value: "2", label: "2 guests", selected: "" }, sel);
	new El("button", { type: "button", name: "other", value: "o" }, form);
	new El("input", { type: "submit", name: "plain" }, new El("span", {}, form));
	const go = new El("button", { type: "submit", name: "go", value: "pressed" }, form);
	new El("input", { name: "outside", value: "yes", form: "f" });
	const read = formOf(go);
	assert.ok(read);
	assert.deepEqual([read.method, read.to, read.enctype, read.target, read.url, read.submitter.overrides, read.submitter.image], ["post", "https://x.example/book", "application/x-www-form-urlencoded", "", "https://x.example/page", false, false]);
	assert.deepEqual(
		read.entries.map((e) => [e.name, e.value, e.hidden, e.shown]),
		[["name", "Ana", false, undefined], ["csrf", "t0k", true, undefined], ["on", "on", false, undefined], ["note", "a\r\nb", false, undefined], ["party", "2", false, "2 guests"], ["go", "pressed", false, undefined], ["outside", "yes", false, undefined]],
	);
	assert.deepEqual([read.files, read.dirname, read.unread, read.tooBig, read.payment], [false, false, false, false, ""]);
});

test("FORM_FN reads a form's own accept-charset as the character set to refuse on: one that is not UTF-8 is that, a list of UTF-8 only is UTF-8, and a form with none leaves the document's", () => {
	const charset = (attrs: Record<string, string>) => {
		fresh();
		const form = new El("form", { method: "POST", action: "https://x.example/book", ...attrs });
		new El("input", { name: "name", value: "Zoë" }, form);
		const go = new El("button", { type: "submit" }, form);
		return formOf(go)!.charset;
	};
	assert.equal(charset({ "accept-charset": "iso-8859-1" }), "iso-8859-1");
	assert.equal(charset({ "accept-charset": "utf-8 windows-1252" }), "windows-1252", "a name that is not UTF-8 anywhere in the list is not taken for granted");
	assert.equal(charset({ "accept-charset": "UTF-8" }), "UTF-8");
	assert.equal(charset({ "accept-charset": " , " }), "", "an empty list is the document's");
	assert.equal(charset({}), "", "none: the document's, which this mock document does not give");
});

test("FORM_FN flags what the browser builds in a way it does not read: a file, a dirname, an image submitter, a form-associated custom element, a wrap=hard textarea, a submitter with its own address, a payment field, a form of too many fields", () => {
	const make = (fill: (f: El) => El | void) => {
		fresh();
		const form = new El("form", { method: "post", action: "https://x.example/p" });
		return formOf(fill(form) ?? new El("button", { type: "submit" }, form))!;
	};
	assert.equal(make((f) => void new El("input", { type: "file", name: "up" }, f)).files, true);
	assert.equal(make((f) => void new El("input", { name: "t", dirname: "t.dir" }, f)).dirname, true);
	assert.equal(make((f) => new El("input", { type: "image", name: "im" }, f)).submitter.image, true);
	assert.equal(make((f) => void new El("x-field", { name: "cx" }, f)).unread, true);
	assert.equal(make((f) => void new El("textarea", { name: "t", wrap: "hard" }, f)).unread, true);
	assert.equal(make((f) => new El("button", { type: "submit", formaction: "/elsewhere" }, f)).submitter.overrides, true);
	assert.equal(make((f) => void new El("input", { name: "a", autocomplete: "cc-number", value: "1" }, f)).payment, "a");
	assert.equal(make((f) => void new El("input", { name: "card_no", value: "1" }, f)).payment, "card_no");
	assert.equal(make((f) => void new El("input", { name: "name", value: "1" }, f)).payment, "");
	assert.equal(make((f) => { for (let i = 0; i < 41; i++) new El("input", { name: `f${i}`, value: "v" }, f); }).tooBig, true);
	assert.equal(make((f) => { for (let i = 0; i < 41; i++) new El("input", { type: "hidden", name: `h${i}`, value: "v" }, f); }).tooBig, true);
	assert.equal(make((f) => void new El("input", { name: "long", value: "x".repeat(2001) }, f)).tooBig, true);
	// A submit with no name sends nothing of its own, and a submit button with no value sends the label "Submit" (measured in Chromium).
	const read = make((f) => new El("input", { type: "submit", name: "go" }, f));
	assert.deepEqual(read.entries.map((e) => [e.name, e.value]), [["go", "Submit"]]);
	// The form's target, or else the document's <base target>.
	fresh();
	const form = new El("form", { method: "get", action: "/s", target: "_blank" });
	assert.equal(formOf(new El("button", { type: "submit" }, form))!.target, "_blank");
	class BaseDoc extends Doc {
		querySelector() {
			return new El("base", { target: "other" });
		}
	}
	fresh();
	assert.equal(formOf(new El("button", { type: "submit" }, new El("form", { action: "/s" })), new BaseDoc())!.target, "other");
});

test("parseForm believes nothing about the shape: a missing field, a number for a string, too many entries, a name or value over its bound, an element that is in no form", () => {
	const ok = { url: "https://x.example/", submitter: { tag: "button", type: "submit", image: false, overrides: false }, method: "post", to: "https://x.example/p", enctype: "application/x-www-form-urlencoded", target: "", entries: [{ name: "a", value: "1", label: "A", type: "text", hidden: false }], files: false, dirname: false, unread: false, tooBig: false, payment: "" };
	assert.equal(parseForm(JSON.stringify(ok))?.entries.length, 1);
	assert.equal(parseForm(JSON.stringify({ none: true })), undefined);
	assert.equal(parseForm(undefined), undefined);
	assert.equal(parseForm("not json"), undefined);
	assert.equal(parseForm(JSON.stringify({ ...ok, method: 7 })), undefined);
	assert.equal(parseForm(JSON.stringify({ ...ok, entries: [{ ...ok.entries[0], value: 5 }] })), undefined);
	assert.equal(parseForm(JSON.stringify({ ...ok, entries: [{ ...ok.entries[0], value: "x".repeat(2001) }] })), undefined);
	assert.equal(parseForm(JSON.stringify({ ...ok, entries: Array.from({ length: 101 }, () => ok.entries[0]) })), undefined);
	assert.equal(parseForm("x".repeat(256 * 1024 + 1)), undefined);
	// Over 40 visible or 40 hidden entries the parse says too big, whatever the page said.
	assert.equal(parseForm(JSON.stringify({ ...ok, entries: Array.from({ length: 41 }, () => ok.entries[0]) }))?.tooBig, true);
	assert.equal(parseForm(JSON.stringify({ ...ok, entries: Array.from({ length: 41 }, () => ({ ...ok.entries[0], hidden: true })) }))?.tooBig, true);
	assert.equal(parseForm(JSON.stringify({ ...ok, entries: Array.from({ length: 40 }, () => ok.entries[0]) }))?.tooBig, false);
});
