// The page in a test: the controller (web/app/controller.ts) and the React shell, fresh for each test, over jsdom and a fake fetch.
// What the old node harness (test/ui-dom.ts) did for the whole page, this does for the parts that run in React.
import { act } from "react";
import { afterEach, vi } from "vitest";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
export type Call = { method: string; path: string; body: Any };
type Handler = (call: Call) => Any;

/** What /api/* answers when a test says nothing else: every list empty. */
export const everything = { weeks: [], personas: [], runs: [], messages: [], approvals: [], tasks: [], sessions: [], feedback: [], skills: [], archived: [], running: [], pending: [], connections: [], invalid: {} };

/** A persona as /api/personas lists it, with every field a page reads set to its quiet value. */
export const persona = (over: Record<string, Any> = {}): Record<string, Any> => ({
	id: "ops", name: "Ops", description: "", paused: null, next_fire: null, runs_last_hour: 0, schedules: [], schedule_errors: [], session: null, warnings: [], running: false, pending: false, unread: 0,
	bots: { tools: [], runs_per_hour: 6, turns: 20, timeout_secs: 600, workers: null }, ...over,
});

const undo: (() => void)[] = [];
let unmount: (() => void) | null = null;
/** Takes the page down: its React root, its listeners and stubs, its DOM, storage and address. After each test, and before a second page in one. */
function teardown() {
	if (unmount) act(() => unmount!());
	unmount = null;
	while (undo.length) undo.pop()!();
	document.body.replaceChildren();
	localStorage.clear();
	history.replaceState(null, "", "/");
}
afterEach(teardown);

/** Records every listener the page adds to window and document, and takes them off after the test, so one test's controller never hears the next test's events. */
function trackListeners() {
	for (const target of [window, document] as EventTarget[]) {
		const own = Object.getOwnPropertyDescriptor(target, "addEventListener");
		const add = target.addEventListener.bind(target);
		const added: [string, Any, Any][] = [];
		Object.defineProperty(target, "addEventListener", { configurable: true, writable: true, value: (type: string, f: Any, o?: Any) => { added.push([type, f, o]); add(type, f, o); } });
		undo.push(() => {
			for (const [type, f, o] of added) target.removeEventListener(type, f, o);
			if (own) Object.defineProperty(target, "addEventListener", own);
			else delete (target as Any).addEventListener;
		});
	}
}

/** The text as the old harness read it: each text node apart, joined by a space, so "Last run failed" and "Retry" read "Last run failed · Retry". */
export const words = (el: Element | null | undefined): string => {
	if (!el) return "";
	const parts: string[] = [];
	const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
	while (walker.nextNode()) parts.push(walker.currentNode.nodeValue ?? "");
	return parts.join(" ").replace(/\s+/g, " ").trim();
};

/** Lets promise callbacks and zero-delay timers run. */
export const settle = async (rounds = 5) => { for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

/** A part of the page by the short name the tests use ("router", "events", "state" ...), as the page itself loaded it. */
async function moduleOf(name: string): Promise<Any> {
	switch (name) {
		case "state": return { ...(await import("../data/server.ts")), ...(await import("../state/ui.ts")) };
		case "data": return import("../data/server.ts");
		case "composer": return import("../state/ui.ts");
		case "late": return import("../lib/late.ts");
		case "net": return import("../lib/net.ts");
		case "router": return import("../lib/router.ts");
		case "time": return import("../lib/time.ts");
		case "people": return import("../lib/people.ts");
		case "status": return import("../lib/status.ts");
		case "messages": return import("../lib/messages.ts");
		case "chat": return import("../lib/chat.ts");
		case "conn": return import("../lib/conn.ts");
		case "events": return import("../lib/events.ts");
		case "dialog": return import("../lib/dialog.ts");
		case "files": return import("../lib/files.ts");
		default: throw new Error("no page module " + name);
	}
}

/**
 * Starts the page: the shell mounted, then the controller, as web/main.tsx does. With a token the page is signed in and has drawn once;
 * without one it shows the gate. Every module is a fresh copy, so no state is left from the test before.
 */
export async function startPage({ token = "t" }: { token?: string } = {}) {
	teardown();
	vi.resetModules();
	trackListeners();
	vi.stubGlobal("setInterval", () => 0);
	const calls: Call[] = [];
	const routes: { method: string | null; path: string | RegExp; handler: Handler }[] = [];
	const on = (method: string | null, path: string | RegExp, handler: Handler) => { routes.push({ method, path, handler }); };
	on("GET", /^\/api\//, () => everything);
	on("POST", /^\/api\//, () => ({ ok: true }));
	on("GET", "/api/events", () => new Promise(() => {}));
	vi.stubGlobal("fetch", async (input: Any, init: Any = {}) => {
		const path = String(input);
		const method = String(init.method || "GET").toUpperCase();
		let body = init.body;
		if (typeof body === "string") { try { body = JSON.parse(body); } catch { /* text */ } }
		const call = { method, path, body };
		calls.push(call);
		const r = routes.findLast((x) => (x.method === null || x.method === method) && (typeof x.path === "string" ? x.path === path : x.path.test(path)));
		if (!r) throw new Error(`no route for ${method} ${path}`);
		const out = await r.handler(call);
		if (out instanceof Response) return out;
		const reply = out && typeof out === "object" && (typeof out.status === "number" || "json" in out) ? out : { json: out };
		return new Response(JSON.stringify(reply.json ?? {}), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
	});
	if (token) localStorage.setItem("bots.token", token);
	const root = document.createElement("div");
	root.id = "root";
	document.body.append(root);
	const mount = await import("../shell/mount.tsx");
	unmount = () => mount.root.unmount();
	await act(async () => { await import("../app/controller.ts"); });
	await settle();
	const S = (await import("../data/server.ts")).S as Any;
	const net = await import("../lib/net.ts");
	const late = await import("../lib/late.ts");
	const mod = (name: string): Promise<Any> => moduleOf(name);
	return {
		root, S, net, calls, on, mod,
		/** render() as the page calls it. */
		draw: (...a: unknown[]) => act(() => { (late.rerender as Any)(...a); }),
		/** Sets the address without the hashchange (the old tests' location.hash = ...; draw()). */
		at: (hash: string) => history.replaceState(null, "", hash),
		/** Sets the address and runs the page's hashchange, as the browser does. */
		go: async (hash: string) => { await act(async () => { history.replaceState(null, "", hash); window.dispatchEvent(new HashChangeEvent("hashchange")); }); await settle(); },
		text: () => root.textContent ?? "",
	};
}

/** The page signed in with one persona and a model that answers, as the old shell() helper set it up. */
export async function shellPage(token = "t") {
	const s = await startPage({ token });
	s.S.owner = { id: "alex", name: "Alex" };
	s.S.personas = [persona()];
	s.S.status = { running: [], pending: [], model: "ok" };
	return s;
}
