// Where the page is (the hash), whether it sits at the end of the chat, and the link to a run.
import { S } from "../data/cache.ts";
import type { Route } from "./types.ts";

/** The Settings tabs that are views of their own (#/settings/<view>). */
export const OWN_VIEW_TABS = ["apps", "about", "review"];
export const inSettings = (r: Route) => r.view === "settings" || OWN_VIEW_TABS.includes(r.view);
const rest = (parts: string[]) => parts.filter(Boolean).map((x) => { try { return decodeURIComponent(x); } catch { return x; } });
const dec = (x: string) => decodeURIComponent(x);

/** The address as the page reads it. Old addresses land where their page went, the address replaced so Back does not return to them. */
export function route(): Route & { path?: string[] } {
	const p = location.hash.replace(/^#\/?/, "").split("/");
	const pages = (S.pages || []) as { plugin: string; id: string; place?: string; alias?: string }[];
	// A persona's Setup page has tabs; an unknown one is Overview.
	if (p[0] === "p" && p[1] && p[2] === "setup") return { view: "setup", id: dec(p[1]), tab: ["schedule", "tools", "knowledge"].includes(p[3]) ? p[3] : "overview" };
	if (p[0] === "p" && p[1]) return { view: "persona", id: dec(p[1]) };
	if (p[0] === "runs" && p[1]) return { view: "run", id: dec(p[1]), date: /^\d{4}-\d{2}-\d{2}$/.test(p[2] || "") ? p[2] : "" };
	if (p[0] === "search") return { view: "search", q: dec(p.slice(1).join("/")) };
	// Settings is the house's page, in tabs. Apps, About you and Review are tabs of it with views of their own; Connections became Apps.
	if (p[0] === "settings" && p[1] === "connections") { location.replace("#/settings/apps"); return { view: "apps" }; }
	// A plugin that adds apps has a tab of its own, as has a page placed in Settings: the Apps view, for the plugin's apps and its page.
	if (p[0] === "settings" && p[1] === "plugin" && p[2] && p[3]) return { view: "apps", plugin: dec(p[2]), page: dec(p[3]) };
	if (p[0] === "settings" && OWN_VIEW_TABS.includes(p[1])) return { view: p[1] };
	if (p[0] === "settings") return { view: "settings", tab: ["model", "plugins", "system"].includes(p[1]) ? p[1] : "general" };
	if (OWN_VIEW_TABS.includes(p[0])) { location.replace("#/settings/" + p[0]); return { view: p[0] }; }
	// A page that became a Settings tab is opened there from its old address.
	if (p[0] === "plugin" && p[1] && p[2] && pages.some((x) => (x.place === "settings" || x.place === "apps") && x.plugin === dec(p[1]) && x.id === dec(p[2]))) {
		location.replace("#/settings/plugin/" + p[1] + "/" + p[2]);
		return { view: "apps", plugin: dec(p[1]), page: dec(p[2]) };
	}
	// A plugin's page; the rest of the path is the page's own (a task on the Board: #/plugin/tasks/board/<id>). Voice was the core's #/voice.
	if (p[0] === "plugin" && p[1] && p[2]) return { view: "plugin", plugin: dec(p[1]), page: dec(p[2]), path: rest(p.slice(3)) };
	if (p[0] === "voice") { location.replace("#/plugin/voice/talk"); return { view: "plugin", plugin: "voice", page: "talk" }; }
	// Runs became a section of Activity, apart from its other kinds.
	if (p[0] === "runs") { location.replace("#/feed/runs"); return { view: "feed", kind: "runs" }; }
	if (p[0] === "feed") return { view: "feed", kind: p[1] || "all" };
	// A page's short address (its alias): the Board is still #/board.
	const aliased = p[0] ? pages.find((x) => x.alias === p[0] && (!x.place || x.place === "sidebar")) : null;
	if (aliased) return { view: "plugin", plugin: aliased.plugin, page: aliased.id, path: rest(p.slice(1)) };
	if (["approvals", "bots"].includes(p[0])) return { view: p[0] };
	return { view: "home" };
}

// At desktop width the page scrolls inside its sheet, so the sheet keeps its rounded corners; on a phone the window scrolls (pages.css).
const sheet = (): HTMLElement | null => {
	const c = document.querySelector("#app .col") as HTMLElement | null;
	return c && typeof window.getComputedStyle === "function" && window.getComputedStyle(c).overflowY === "auto" ? c : null;
};
export const pageY = () => { const c = sheet(); return c ? c.scrollTop : window.scrollY; };
export function scrollPage(y: number) { const c = sheet(); if (c) c.scrollTop = y; else window.scrollTo(0, y); }
const nearBottom = () => {
	const c = sheet();
	return c ? c.clientHeight + c.scrollTop >= c.scrollHeight - 120 : window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 120;
};
/** In a chat, at its end: what a draw keeps. */
export const keepBottom = () => route().view === "persona" && nearBottom();
export const toBottom = () => { const c = sheet(); scrollPage(c ? c.scrollHeight : document.documentElement.scrollHeight); };

/** A run's page; the date is the run's day (its records live in runs/<date>/). */
export function runLink(id: string, at?: string | null) {
	const day = /^\d{4}-\d{2}-\d{2}/.exec(at || "");
	return "#/runs/" + encodeURIComponent(id) + (day ? "/" + day[0] : "");
}
