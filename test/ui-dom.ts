// A stand-in for the browser, small enough to read, for tests that import the page's plain modules (web/lib, web/data) and the plugins' page modules, and call them.
// The real h() builds the elements; this file only gives it a `document` and the other globals the modules reach for.
//
// installPage() puts the stand-ins on globalThis (each saved with its own property descriptor, so navigator and
// the like, which are getters on globalThis, are put back as they were) and returns the handle a test works with.
// Every test installs its own and calls restore() when it is done, so nothing leaks from one test to the next.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import path from "node:path";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
type Listener = (e: Any) => unknown;

// ---- nodes ----

export class FNode {
	parentNode: FEl | null = null;
	/** Computed from the parent chain, as a browser does: connected when the chain ends at the document's <html>. */
	get isConnected(): boolean {
		let n: Any = this;
		while (n.parentNode) n = n.parentNode;
		return !!n.doc && n === n.doc.documentElement;
	}
	/** A browser moves the focus to the body when the node that holds it leaves the document: so does this. */
	loseFocus(): void {
		const doc = (this as Any).doc as FDoc | undefined;
		if (!doc) return;
		for (let n: Any = doc.activeElement; n; n = n.parentNode) if (n === this) { doc.activeElement = doc.body; return; }
	}
	remove(): void {
		const p = this.parentNode;
		if (p) this.loseFocus();
		if (p) p.kids.splice(p.kids.indexOf(this as Any), 1);
		this.parentNode = null;
	}
	replaceWith(...nodes: Any[]): void {
		const p = this.parentNode;
		if (!p) return;
		const at = p.kids.indexOf(this as Any);
		this.loseFocus();
		this.parentNode = null;
		p.kids.splice(at, 1);
		const made = nodes.map((n) => (n instanceof FNode ? n : new FText(String(n))));
		for (const n of made) { n.remove(); n.parentNode = p; }
		p.kids.splice(at, 0, ...(made as Any[]));
	}
	after(...nodes: Any[]): void {
		const p = this.parentNode;
		if (!p) return;
		const at = p.kids.indexOf(this as Any) + 1;
		const made = nodes.map((n) => (n instanceof FNode ? n : new FText(String(n))));
		for (const n of made) { n.remove(); n.parentNode = p; }
		p.kids.splice(at, 0, ...(made as Any[]));
	}
}

export class FText extends FNode {
	/** The shape the tests read: a text node has .text and no children. */
	text: string;
	attrs: Record<string, Any> = {};
	kids: Any[] = [];
	constructor(text: string) { super(); this.text = text; }
	get textContent(): string { return this.text; }
	set textContent(v: string) { this.text = String(v); }
	get nodeValue(): string { return this.text; }
	addEventListener(): void {}
	append(): void {}
}

const BOOLEAN = new Set(["disabled", "checked", "hidden", "open", "selected", "multiple", "required", "readonly", "autofocus", "controls"]);
const REFLECT = new Set(["id", "title", "href", "src", "alt", "placeholder", "type", "name"]);

export class FEl extends FNode {
	tag: string;
	tagName: string;
	namespace: string;
	/** What was set on it: the attribute's value, true for a bare one (h's `true`), and on<type> for the first listener. */
	attrs: Record<string, Any> = {};
	kids: Any[] = [];
	listeners: Record<string, Listener[]> = {};
	style: Record<string, Any> = {};
	value = "";
	scrollTop = 0;
	scrollHeight = 0;
	selectionStart = 0;
	selectionEnd = 0;
	files: Any[] = [];
	focused = 0;
	clicked = 0;
	doc: FDoc;
	constructor(doc: FDoc, tag: string, namespace = "http://www.w3.org/1999/xhtml") {
		super();
		this.doc = doc;
		this.namespace = namespace;
		this.tag = namespace.endsWith("svg") ? tag : tag.toLowerCase();
		this.tagName = namespace.endsWith("svg") ? tag : tag.toUpperCase();
		for (const k of BOOLEAN) {
			Object.defineProperty(this, k, {
				get: () => !!this.attrs[k],
				set: (v: unknown) => { if (v) this.attrs[k] = true; else delete this.attrs[k]; },
				enumerable: false, configurable: true,
			});
		}
		for (const k of REFLECT) {
			if (k === "type" || k === "name") continue;
			Object.defineProperty(this, k, {
				get: () => (this.attrs[k] === true ? "" : (this.attrs[k] ?? "")),
				set: (v: unknown) => { this.attrs[k] = String(v); },
				enumerable: false, configurable: true,
			});
		}
	}
	get className(): string { return this.attrs.class ?? ""; }
	set className(v: string) { this.attrs.class = String(v); }
	get classList() {
		const tokens = () => String(this.attrs.class ?? "").split(/\s+/).filter(Boolean);
		const put = (t: string[]) => { this.attrs.class = t.join(" "); };
		return {
			add: (...c: string[]) => put([...new Set([...tokens(), ...c])]),
			remove: (...c: string[]) => put(tokens().filter((x) => !c.includes(x))),
			contains: (c: string) => tokens().includes(c),
			toggle: (c: string, force?: boolean) => { const on = force ?? !tokens().includes(c); put(on ? [...new Set([...tokens(), c])] : tokens().filter((x) => x !== c)); return on; },
		};
	}
	get textContent(): string { return this.kids.map((k) => k.textContent).join(""); }
	set textContent(v: string) { this.replaceChildren(String(v)); }
	get children(): FEl[] { return this.kids.filter((k) => k instanceof FEl); }
	append(...nodes: Any[]): void {
		// As the real DOM does: an array is one argument and becomes its text ("[object HTMLDivElement],..."), so a page that appends a list without spreading it fails here too.
		for (const x of nodes) {
			// null, undefined and false become the text "null", "undefined" and "false", as in a browser: a page that appends one shows it.
			const n = x instanceof FNode ? x : new FText(String(x));
			n.remove();
			n.parentNode = this;
			this.kids.push(n);
		}
	}
	replaceChildren(...nodes: Any[]): void {
		for (const k of this.kids) { k.loseFocus?.(); k.parentNode = null; }
		this.kids = [];
		this.append(...nodes);
	}
	setAttribute(k: string, v: Any): void {
		this.attrs[k] = v === "" ? true : String(v);
		if (k === "value") this.value = String(v);
	}
	getAttribute(k: string): string | null { const v = this.attrs[k]; return v === undefined ? null : v === true ? "" : String(v); }
	hasAttribute(k: string): boolean { return k in this.attrs; }
	removeAttribute(k: string): void { delete this.attrs[k]; }
	addEventListener(type: string, f: Listener): void {
		(this.listeners[type] ||= []).push(f);
		if (!("on" + type in this.attrs)) this.attrs["on" + type] = f;
	}
	removeEventListener(type: string, f: Listener): void {
		this.listeners[type] = (this.listeners[type] || []).filter((x) => x !== f);
	}
	dispatchEvent(e: Any): boolean {
		for (const f of [...(this.listeners[e.type] || [])]) f(e);
		return !e.defaultPrevented;
	}
	click(): void { this.clicked++; this.dispatchEvent(event("click", this)); }
	/** A browser does not focus a disabled control, so neither does this: a test cannot pass where the page would lose its focus. */
	focus(): void { if (this.attrs.disabled) return; this.focused++; this.doc.activeElement = this; }
	blur(): void { if (this.doc.activeElement === this) this.doc.activeElement = this.doc.body; }
	setSelectionRange(a: number, b: number): void { this.selectionStart = a; this.selectionEnd = b; }
	scrollIntoView(): void {}
	contains(n: FNode): boolean { for (let x: FNode | null = n; x; x = x.parentNode) if (x === this) return true; return false; }
	matches(sel: string): boolean { return matchesSel(this, sel); }
	closest(sel: string): FEl | null { for (let x: FEl | null = this; x; x = x.parentNode) if (x.matches(sel)) return x; return null; }
	querySelectorAll(sel: string): FEl[] {
		const parts = sel.trim().split(/\s+/);
		const out: FEl[] = [];
		const walk = (n: FEl) => {
			for (const k of n.kids) {
				if (!(k instanceof FEl)) continue;
				if (k.matches(parts[parts.length - 1]) && ancestorsMatch(k, parts.slice(0, -1), this)) out.push(k);
				walk(k);
			}
		};
		walk(this);
		return out;
	}
	querySelector(sel: string): FEl | null { return this.querySelectorAll(sel)[0] ?? null; }
}

function ancestorsMatch(el: FEl, parts: string[], within: FEl): boolean {
	let at: FEl | null = el.parentNode;
	for (let i = parts.length - 1; i >= 0; i--) {
		while (at && at !== within.parentNode && !at.matches(parts[i])) at = at.parentNode;
		if (!at || at === within.parentNode) return false;
		at = at.parentNode;
	}
	return true;
}

/** One compound selector: tag, #id, .class and [attr] or [attr="v"], in any mix. */
function matchesSel(el: FEl, sel: string): boolean {
	const re = /([\w-]+|\*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/y;
	let at = 0, ok = true;
	while (at < sel.length) {
		re.lastIndex = at;
		const m = re.exec(sel);
		if (!m) throw new Error("the fake document does not understand the selector " + sel);
		if (m[1] && at === 0 && m[1] !== "*" && el.tag !== m[1].toLowerCase()) ok = false;
		if (m[2] && el.attrs.id !== m[2]) ok = false;
		if (m[3] && !el.classList.contains(m[3])) ok = false;
		if (m[4]) {
			const want = m[5] ?? m[6] ?? m[7];
			const got = el.getAttribute(m[4]);
			if (got === null || (want !== undefined && got !== want)) ok = false;
		}
		at = re.lastIndex;
	}
	return ok;
}

export class FDoc {
	activeElement: FEl;
	body: FEl;
	documentElement: FEl;
	title = "";
	hidden = false;
	listeners: Record<string, Listener[]> = {};
	constructor() {
		this.documentElement = new FEl(this, "html");
		this.body = new FEl(this, "body");
		this.documentElement.append(this.body);
		this.activeElement = this.body;
	}
	createElement(tag: string): FEl { return new FEl(this, tag); }
	createElementNS(ns: string, tag: string): FEl { return new FEl(this, tag, ns); }
	createTextNode(t: string): FText { return new FText(String(t)); }
	getElementById(id: string): FEl | null { return this.documentElement.querySelector("#" + id); }
	querySelector(sel: string): FEl | null { return this.documentElement.querySelector(sel); }
	querySelectorAll(sel: string): FEl[] { return this.documentElement.querySelectorAll(sel); }
	addEventListener(type: string, f: Listener): void { (this.listeners[type] ||= []).push(f); }
	removeEventListener(type: string, f: Listener): void { this.listeners[type] = (this.listeners[type] || []).filter((x) => x !== f); }
	dispatchEvent(e: Any): boolean { for (const f of [...(this.listeners[e.type] || [])]) f(e); return !e.defaultPrevented; }
}

/** An event as a handler sees it: what a test names, plus a working preventDefault. */
export function event(type: string, target: Any, extra: Record<string, unknown> = {}): Any {
	return { type, target, currentTarget: target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extra };
}

// ---- reading what was built ----

export const pageText = (n: Any): string => (n.text ?? "") + (n.kids ?? []).map(pageText).join(" ");
export const walk = (n: Any, f: (n: Any) => void): void => { f(n); for (const k of n.kids ?? []) walk(k, f); };
export const findAll = (n: Any, pick: (n: Any) => boolean): Any[] => { const out: Any[] = []; walk(n, (x) => { if (pick(x)) out.push(x); }); return out; };
export const byTag = (n: Any, tag: string): Any[] => findAll(n, (x) => x.tag === tag);
/** Runs the first listener of a type on an element, as the browser would, and returns what it returned. */
export function fire(n: Any, type: string, e: Any = event(type, n)): Any {
	const fs = n.listeners?.[type];
	if (!fs?.length) throw new Error(`no ${type} listener on <${n.tag}>`);
	let first: Any;
	fs.forEach((f: Listener, i: number) => { const r = f(e); if (i === 0) first = r; });
	return first;
}
/** Lets promise callbacks and zero-delay timers run: what a test awaits after starting an async handler. */
export const settle = async (rounds = 3): Promise<void> => { for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r)); };

// ---- the globals ----

type Reply = { status?: number; json?: unknown } | Response;
export type Call = { method: string; path: string; body: Any; headers: Record<string, string>; keepalive?: boolean };
type Route = { method: string | null; path: string | RegExp; handler: (call: Call) => Reply | unknown | Promise<Reply | unknown> };

export type Page = {
	document: FDoc;
	window: Any;
	location: { hash: string; protocol: string; host: string; replaced: string[]; replace(to: string): void };
	storage: Map<string, string>;
	/** Every request that left through fetch, in order. */
	calls: Call[];
	/** The requests no route answered: the fake throws for them, but a caller's catch can swallow that, so a test that ends with any left fails. */
	unrouted: string[];
	alerts: string[];
	confirms: string[];
	/** What prompt() answers; `prompted` is what it was asked. */
	promptAnswer: string | null;
	prompted: string[];
	/** Answer a path (and optionally a method); the latest answer given for a request wins. The handler gets the call and returns a JSON body, a {status, json}, a Response, or throws. */
	on(method: string | null, path: string | RegExp, handler: Route["handler"]): void;
	/** Mount the page's <div id="root">. */
	mountRoot(): FEl;
	/** Turn setTimeout and clearTimeout into a queue the test runs by hand. */
	fakeTimers(): { run(): Promise<void>; pending(): number; /** The delay of every setTimeout call, in order. */ delays: number[] };
	/** Set the address and run the page's hashchange listeners, as the browser does. */
	go(hash: string): Promise<void>;
	restore(): void;
};

/** The pages installed and not yet restored, oldest first: a page saved the globals the one before it put, so they are given back last in, first out. */
const installed: Page[] = [];

export function installPage(): Page {
	const saved = new Map<PropertyKey, PropertyDescriptor | undefined>();
	const put = (k: PropertyKey, value: unknown) => {
		if (!saved.has(k)) saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
		Object.defineProperty(globalThis, k, { value, writable: true, configurable: true, enumerable: true });
	};
	const document = new FDoc();
	const storage = new Map<string, string>();
	const location = { hash: "", protocol: "http:", host: "127.0.0.1:7766", replaced: [] as string[], replace(to: string) { this.replaced.push(to); this.hash = to; } };
	const winListeners: Record<string, Listener[]> = {};
	const window: Any = {
		innerHeight: 800, scrollY: 0, scrolled: [] as [number, number][],
		scrollTo(x: number, y: number) { this.scrolled.push([x, y]); this.scrollY = y; },
		addEventListener(type: string, f: Listener) { (winListeners[type] ||= []).push(f); },
		removeEventListener(type: string, f: Listener) { winListeners[type] = (winListeners[type] || []).filter((x) => x !== f); },
		dispatch: async (type: string, e: Any = event(type, window)) => { for (const f of [...(winListeners[type] || [])]) await f(e); },
		listeners: winListeners,
		getSelection: () => ({ toString: () => "" }),
		location,
	};
	const calls: Call[] = [];
	const unrouted: string[] = [];
	const routes: Route[] = [];
	const page: Page = {
		document, window, location, storage, calls, unrouted,
		alerts: [], confirms: [], promptAnswer: null, prompted: [],
		on: (method, p, handler) => { routes.push({ method, path: p, handler }); },
		mountRoot() { const r = document.createElement("div"); r.setAttribute("id", "root"); document.body.append(r); return r; },
		fakeTimers() {
			let next = 1;
			const queue = new Map<number, () => unknown>();
			const delays: number[] = [];
			put("setTimeout", (f: () => unknown, ms?: number) => { delays.push(ms ?? 0); queue.set(next, f); return next++; });
			put("clearTimeout", (id: number) => { queue.delete(id); });
			return {
				pending: () => queue.size,
				delays,
				async run() { const due = [...queue]; queue.clear(); for (const [, f] of due) await f(); },
			};
		},
		async go(hash) { location.hash = hash; await window.dispatch("hashchange"); },
		restore() {
			const at = installed.indexOf(page);
			if (at >= 0) installed.splice(at, 1);
			for (const [k, d] of saved) { if (d) Object.defineProperty(globalThis, k, d); else delete (globalThis as Any)[k]; }
			saved.clear();
		},
	};
	installed.push(page);
	put("document", document);
	put("window", window);
	put("location", location);
	put("Node", FNode);
	put("localStorage", { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => { storage.set(k, String(v)); }, removeItem: (k: string) => { storage.delete(k); } });
	put("alert", (m: string) => { page.alerts.push(String(m)); });
	put("confirm", (m: string) => { page.confirms.push(String(m)); return true; });
	put("prompt", (m: string) => { page.prompted.push(String(m)); return page.promptAnswer; });
	put("requestAnimationFrame", () => 0);
	// The page's one minute timer must not keep the process alive.
	put("setInterval", () => 0);
	put("fetch", async (input: Any, init: Any = {}) => {
		const url = String(input);
		const method = String(init.method || "GET").toUpperCase();
		let body: Any = init.body;
		if (typeof body === "string") { try { body = JSON.parse(body); } catch { /* left as text */ } }
		const call: Call = { method, path: url, body, headers: { ...(init.headers || {}) }, ...(init.keepalive ? { keepalive: true } : {}) };
		calls.push(call);
		const r = routes.findLast((x) => (x.method === null || x.method === method) && (typeof x.path === "string" ? x.path === url : x.path.test(url)));
		if (!r) {
			unrouted.push(`${method} ${url}`);
			throw new Error(`the fake fetch has no route for ${method} ${url}`);
		}
		const out = (await r.handler(call)) as Any;
		if (out instanceof Response) return out;
		const reply = out && typeof out === "object" && (typeof out.status === "number" || "json" in out) ? out : { json: out };
		const status = reply.status ?? 200;
		return new Response(JSON.stringify(reply.json ?? {}), { status, headers: { "content-type": "application/json" } });
	});
	return page;
}

// ---- the page's modules ----

// The page's plain modules (web/lib, web/data, web/state, and the DOM helpers a plugin's page draws with, web/plugins/dom.ts), by the short
// names the tests use. None draws with React, so node loads them as they are; the React pages are tested in Vitest (web/**/*.test.tsx).
const WEB = path.join(import.meta.dirname, "..", "web");
const MODULES: Record<string, string> = {
	late: "lib/late.ts", net: "lib/net.ts", router: "lib/router.ts", time: "lib/time.ts", people: "lib/people.ts", status: "lib/status.ts", messages: "lib/messages.ts",
	chat: "lib/chat.ts", conn: "lib/conn.ts", events: "lib/events.ts", dialog: "lib/dialog.ts", files: "lib/files.ts", data: "data/server.ts", queries: "data/queries.ts", ui: "state/ui.ts", dom: "plugins/dom.ts",
};
type Mod = Record<string, Any>;
const cache = new Map<string, Promise<Mod>>();
const load = (rel: string): Promise<Mod> => {
	if (!cache.has(rel)) cache.set(rel, import(pathToFileURL(path.join(WEB, rel)).href));
	return cache.get(rel)!;
};
/** A page module by its short name. "state" is the cache's view and the page's own state together; "composer" and "markdown" are where those moved. Typed as any: the tests poke at them. */
export async function mod(name: string): Promise<Mod> {
	if (name === "state") return { ...(await load(MODULES.data)), ...(await load(MODULES.ui)) };
	if (name === "composer") return load(MODULES.ui);
	if (name === "markdown") return load(MODULES.dom);
	if (!MODULES[name]) throw new Error("no page module " + name);
	return load(MODULES[name]);
}

/** The plugins' host (web/plugins/host.ts): the context a plugin's module draws with, and the loader. Imported by URL, as the page's modules are, so the node tests' type checker stays out of web/. */
export function hostMod(): Promise<Mod> {
	return import(pathToFileURL(path.join(import.meta.dirname, "..", "web", "plugins", "host.ts")).href);
}

/** A plugin's page module (plugins/<plugin>/ui/<file>), imported as the page imports it; it is not one of the page's own, so resetPage does not reset it. */
export function pluginMod(plugin: string, file: string): Promise<Mod> {
	const key = `plugin:${plugin}/${file}`;
	if (!cache.has(key)) cache.set(key, import(pathToFileURL(path.join(import.meta.dirname, "..", "plugins", plugin, "ui", file)).href));
	return cache.get(key)!;
}

/** Every plain module with state of its own, reset between tests. */
const ALL = Object.keys(MODULES);

/** Puts every module's own state back to how a fresh page has it (the modules that keep any export a resetForTest) and wires render and forget to recorders. */
export async function resetPage(): Promise<{ renders: unknown[][]; forgets: number }> {
	const rec = { renders: [] as unknown[][], forgets: 0 };
	for (const n of ALL) { const m = await mod(n); if (typeof m.resetForTest === "function") m.resetForTest(); }
	(await mod("late")).wire((...a: unknown[]) => { rec.renders.push(a); }, () => { rec.forgets++; });
	return rec;
}

type Ctx = { after(f: () => unknown): void };
/** What a test of the page starts from: the globals installed, timers held (setTimeout queues, `timers.run()` runs them), every module's state fresh, render and forget wired to recorders; undone when the test ends. */
export async function startPage(t: Ctx): Promise<{ page: Page; timers: ReturnType<Page["fakeTimers"]>; rec: { renders: unknown[][]; forgets: number } }> {
	const base = installed.length;
	const page = installPage();
	const timers = page.fakeTimers();
	// A test may start a second page: node:test runs after-hooks first in, first out, so this one restores every page the test installed, newest first.
	t.after(async () => {
		await resetPage();
		const unrouted = installed.slice(base).flatMap((p) => p.unrouted);
		for (const p of installed.slice(base).reverse()) p.restore();
		assert.deepEqual(unrouted, [], "requests no route answered (an api() caller's catch may have hidden the fake's throw)");
	});
	const rec = await resetPage();
	return { page, timers, rec };
}

/** A persona as /api/personas lists it, with every field a page reads set to its quiet value. */
export const persona = (over: Record<string, Any> = {}): Record<string, Any> => ({
	id: "ops", name: "Ops", description: "", paused: null, next_fire: null, runs_last_hour: 0, schedules: [], schedule_errors: [], session: null, warnings: [], running: false, pending: false, unread: 0,
	bots: { tools: [], runs_per_hour: 6, turns: 20, timeout_secs: 600, workers: null }, ...over,
});


/** A stream the fake fetch can answer /api/events with, and push frames into from the test. */
export function eventStream(): { response: Response; send(frame: object): void; closed(): boolean } {
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	let closed = false;
	const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; }, cancel() { closed = true; } });
	return {
		response: new Response(body, { status: 200 }),
		send: (frame) => { ctrl.enqueue(new TextEncoder().encode("data: " + JSON.stringify(frame) + "\n\n")); },
		closed: () => closed,
	};
}
