// The Settings page in a test, with the helpers its node tests had (the page's text, a button by its words, a field by its label, press,
// type, the posts to a path, a tab), over the real controller and the React page (web/test/page.ts), and the page's own timers
// (a restart's poll, an update's, a sign-in's) held in a queue the test runs by hand, as the node harness held them.
import assert from "node:assert/strict";
import { vi } from "vitest";
import { persona, startPage } from "../test/page.ts";
import { findAll, fire, pageText } from "../test/legacy-dom.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** setTimeout calls of a second or more (the page's polls) wait in a queue, and clearTimeout takes them out; shorter ones (React's, the test's own settling) run. */
export function holdTimers() {
	const real = globalThis.setTimeout;
	const realClear = globalThis.clearTimeout;
	const queue = new Map<number, () => unknown>();
	const delays: number[] = [];
	let next = 1;
	vi.stubGlobal("setTimeout", (f: () => unknown, ms?: number, ...rest: unknown[]) => {
		if ((ms ?? 0) < 1000) return real(f as any, ms, ...rest);
		delays.push(ms ?? 0);
		queue.set(next, f);
		return next++;
	});
	vi.stubGlobal("clearTimeout", (id: unknown) => { if (!queue.delete(id as number)) realClear(id as any); });
	return {
		delays,
		pending: () => queue.size,
		async run() {
			const due = [...queue];
			queue.clear();
			for (const [, f] of due) await f();
			await settleSoon();
		},
	};
}
const settleSoon = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

export async function settingsShell(data: () => unknown, hash = "#/settings", personas = [persona(), persona({ id: "news", name: "News" })]) {
	const s = await startPage();
	const timers = holdTimers();
	s.S.owner = { id: "alex", name: "Alex" };
	s.S.personas = personas;
	s.S.status = { running: [], pending: [], model: "ok" };
	s.on("GET", "/api/settings", () => data());
	await s.go(hash);
	const root = s.root;
	const text = () => pageText(root).replace(/\s+/g, " ");
	const button = (label: string) => findAll(root, (n) => n.tag === "button" && pageText(n).trim() === label)[0];
	const input = (label: string) => findAll(root, (n) => n.tag === "input" && n.attrs["aria-label"] === label)[0];
	const select = (label: string) => findAll(root, (n) => n.tag === "select" && n.attrs["aria-label"] === label)[0];
	const press = async (label: string) => { const b = button(label); assert.ok(b, `a button ${label}: ${text().slice(0, 300)}`); await fire(b, "click"); };
	const type = (label: string, value: string) => { const el = input(label); assert.ok(el, `a field ${label}`); return fire(el, "input", { target: { value } }); };
	const post = (path: string) => s.calls.filter((c) => c.method === "POST" && c.path === path);
	const tab = async (name: string) => { await s.go(name === "general" ? "#/settings" : "#/settings/" + name); };
	const page = {
		on: s.on,
		calls: s.calls,
		go: s.go,
		location: { get hash() { return location.hash; }, set hash(v: string) { history.replaceState(null, "", v); } },
	};
	return { ...s, page, timers, root, text, button, input, press, type, post, select, tab };
}
