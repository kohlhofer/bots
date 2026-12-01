// Where the page is (the hash), whether it sits at the end of the chat, and the link to a run.

import { S } from "./state.js";

// ---- routing ----
// The Settings tabs that are views of their own (#/settings/<view>).
export const OWN_VIEW_TABS = ["apps", "about", "review"];
export const inSettings = r => r.view === "settings" || OWN_VIEW_TABS.includes(r.view);
const rest = parts => parts.filter(Boolean).map(x => { try { return decodeURIComponent(x); } catch (_) { return x; } });
export function route() {
  const p = location.hash.replace(/^#\/?/, "").split("/");
  // A persona's Setup page has tabs (setup.js SETUP_TABS); an unknown one is Overview.
  if (p[0] === "p" && p[1] && p[2] === "setup") return { view: "setup", id: decodeURIComponent(p[1]), tab: ["schedule", "tools", "knowledge"].includes(p[3]) ? p[3] : "overview" };
  if (p[0] === "p" && p[1]) return { view: "persona", id: decodeURIComponent(p[1]) };
  if (p[0] === "runs" && p[1]) return { view: "run", id: decodeURIComponent(p[1]), date: /^\d{4}-\d{2}-\d{2}$/.test(p[2] || "") ? p[2] : "" };
  if (p[0] === "search") return { view: "search", q: decodeURIComponent(p.slice(1).join("/")) };
  // Settings is the house's page, in tabs. Apps, About you and Review are tabs of it that keep their own view, so what loads and refreshes them is unchanged.
  // Settings once had one section, Connections, which became Apps; Apps, About you and Review were pages of their own: those old addresses still land there.
  if (p[0] === "settings" && p[1] === "connections") { location.replace("#/settings/apps"); return { view: "apps" }; }
  // A plugin that adds apps has a tab of its own (plugins.js appsTabs), as has a page placed in Settings (settingsTabs): the Apps view, for the plugin's apps and its page.
  if (p[0] === "settings" && p[1] === "plugin" && p[2] && p[3]) return { view: "apps", plugin: decodeURIComponent(p[2]), page: decodeURIComponent(p[3]) };
  if (p[0] === "settings" && OWN_VIEW_TABS.includes(p[1])) return { view: p[1] };
  if (p[0] === "settings") return { view: "settings", tab: ["model", "plugins", "system"].includes(p[1]) ? p[1] : "general" };
  if (OWN_VIEW_TABS.includes(p[0])) { location.replace("#/settings/" + p[0]); return { view: p[0] }; }
  // A plugin's page (ui/js/plugins.js). Voice was the core's own page at #/voice before it was a plugin: that old address still lands there.
  // The rest of the path is the page's own (a task on the Board: #/plugin/tasks/board/<id>).
  // A page that became a Settings tab (Agents was a sidebar page in 0.5.0) is opened there from its old address.
  if (p[0] === "plugin" && p[1] && p[2] && (S.pages || []).some(x => (x.place === "settings" || x.place === "apps") && x.plugin === decodeURIComponent(p[1]) && x.id === decodeURIComponent(p[2]))) {
    location.replace("#/settings/plugin/" + p[1] + "/" + p[2]);
    return { view: "apps", plugin: decodeURIComponent(p[1]), page: decodeURIComponent(p[2]) };
  }
  if (p[0] === "plugin" && p[1] && p[2]) return { view: "plugin", plugin: decodeURIComponent(p[1]), page: decodeURIComponent(p[2]), path: rest(p.slice(3)) };
  if (p[0] === "voice") { location.replace("#/plugin/voice/talk"); return { view: "plugin", plugin: "voice", page: "talk" }; }
  if (p[0] === "feed") return { view: "feed", kind: p[1] || "all" };
  // A page's short address (its alias): the Board, the core's own page before it was the tasks plugin's, is still #/board.
  const aliased = p[0] ? (S.pages || []).find(x => x.alias === p[0] && (!x.place || x.place === "sidebar")) : null;
  if (aliased) return { view: "plugin", plugin: aliased.plugin, page: aliased.id, path: rest(p.slice(1)) };
  if (["approvals", "runs", "bots"].includes(p[0])) return { view: p[0] };
  return { view: "home" };
}

// At desktop width the page scrolls inside its sheet, so the sheet keeps its rounded corners; on a phone the window scrolls (pages.css).
// The sheet is the scroller when its style says it scrolls; a page without styles (a test's) scrolls the window.
const sheet = () => {
  const c = document.querySelector("#app .col");
  return c && typeof window.getComputedStyle === "function" && window.getComputedStyle(c).overflowY === "auto" ? c : null;
};
export const pageY = () => { const c = sheet(); return c ? c.scrollTop : window.scrollY; };
export function scrollPage(y) { const c = sheet(); if (c) c.scrollTop = y; else window.scrollTo(0, y); }
const nearBottom = () => {
  const c = sheet();
  return c ? c.clientHeight + c.scrollTop >= c.scrollHeight - 120 : window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 120;
};
export const keepBottom = () => route().view === "persona" && nearBottom();
export const toBottom = () => { const c = sheet(); scrollPage(c ? c.scrollHeight : document.documentElement.scrollHeight); };

// A run's page; the date is the run's day (its records live in runs/<date>/), from a local timestamp.
export function runLink(id, at) {
  const day = /^\d{4}-\d{2}-\d{2}/.exec(at || "");
  return "#/runs/" + encodeURIComponent(id) + (day ? "/" + day[0] : "");
}
