// Pieces more than one page draws: the title bar, a divider, a compaction, the Stop button and a row.

import { rerender as render } from "./late.js";
import { expanded } from "./state.js";
import { h } from "./dom.js";
import { api } from "./net.js";
import { time } from "./time.js";
import { md } from "./markdown.js";
import { soon } from "./data.js";

// ---- the bar over every section ----
export function barView({ lead, title, line, acts, live }) {
  return h("div", { class: "bar" + (live ? " live" : "") + (line || acts ? "" : " plain") },
    h("div", { class: "row" },
      lead ? h("span", { class: "bar-who" }, lead) : null,
      h("div", { class: "t" }, h("h1", {}, title), line ? h("div", { class: "line" }, line) : null),
      acts ? h("div", { class: "acts" }, acts) : null));
}
// A row of tabs, each a link: [id, label, href, mark]. A persona's Setup draws its sections with it; Settings and Activity list theirs in the pane.
export function tabsNav(label, tabs, on) {
  return h("nav", { class: "set-tabs", "aria-label": label },
    tabs.map(([id, text, href, mark]) => h("a", { href, class: "set-tab" + (on === id ? " on" : ""), ...(on === id ? { "aria-current": "page" } : {}) }, text, mark || null)));
}
// A card: a titled panel, with a word or an action at the right of its title.
export function card(title, aside, ...body) {
  return h("section", { class: "set-card", "aria-label": title }, h("div", { class: "set-card-h" }, h("h2", {}, title), typeof aside === "string" ? h("span", { class: "sub" }, aside) : aside || null), ...body);
}
// A section's page with its bar; render puts the bar across the whole column, outside the page's width.
export const withBar = (bar, main) => { main.bar = bar; return main; };

export const kTokens = n => (n < 1000 ? String(n) : Math.round(n / 1000) + "k");

// A rule across the thread with a line of small text on it.
export function divider(...kids) { return h("div", { class: "divider", role: "separator" }, h("span", {}, kids)); }

export function compactionItem(c) {
  const key = "sum:" + c.entry;
  const open = expanded.has(key);
  const toggle = h("button", { class: "link", "aria-expanded": open ? "true" : "false",
    onclick: () => { if (open) expanded.delete(key); else expanded.add(key); render(); } }, open ? "hide summary" : "show summary");
  return [
    divider(c.reason === "manual" ? "Compacted" : "Compacted to fit", " · ", time(c.at), " · ", toggle),
    open ? h("div", { class: "divider-summary" }, md(c.summary || "(no summary)")) : null,
  ];
}

const stopping = new Set();  // run ids Alex stopped: a render before the run ends must not offer Stop again
export function stopButton(r) {
  if (r.build) return null;
  if (stopping.has(r.id)) return h("span", { class: "muted" }, "Stopping…");
  return h("button", { class: "link", onclick: async () => {
    stopping.add(r.id); render();
    try { await api("/api/runs/" + encodeURIComponent(r.id) + "/stop", { method: "POST" }); }
    catch (err) { stopping.delete(r.id); alert(err.message); render(); }
    soon("status", "personas", "runs");
  } }, "Stop");
}

// The delete dialog's state lives here, not in the DOM: a live refresh rebuilds the page under it.
export const row = (k, ...v) => h("div", { class: "set-row" }, h("div", { class: "k" }, k), h("div", { class: "v" }, v));

// For tests: no run being stopped.
export function resetForTest() { stopping.clear(); }
