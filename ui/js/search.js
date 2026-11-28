// Search: the query, the hits, and what a hit opens.

import { rerender as render } from "./late.js";
import { S } from "./state.js";
import { h, icon } from "./dom.js";
import { route, runLink } from "./router.js";
import { api } from "./net.js";
import { who } from "./people.js";
import { download } from "./files.js";
import { barView, withBar } from "./widgets.js";

// ---- search: memory, messages, work/ and run summaries, every persona's ----
export async function runSearch(q) {
  if (!q) return;
  S.search = { q, hits: null, error: "" };
  try { const d = await api("/api/search?q=" + encodeURIComponent(q)); if (S.search.q === q) S.search.hits = d.hits; }
  catch (e) { if (S.search.q === q) S.search.error = e.message; }
  if (route().view === "search") render();
}
const SOURCE = { memory: "Memory", message: "Message", work: "File", run: "Run", skill: "Skill" };
// A hit's label names personas by id ("chief's memory", "message from alex to chief"); shown with their names.
function hitLabel(x) {
  const l = String(x.label || ""), p = x.link && x.link.persona;
  const m = /^message from (\S+) to (\S+)([\s\S]*)$/.exec(l);
  if (x.source === "message" && m) return "message from " + who(m[1]) + " to " + who(m[2]) + m[3];
  if (x.source !== "work" && p && l.startsWith(p + "'s ")) return who(p) + l.slice(p.length);
  return l;
}
export function searchView(q) {
  const s = S.search && S.search.q === q ? S.search : null;
  const hit = x => {
    const l = x.link || {};
    const head = h("div", { class: "head" }, h("span", { class: "src" }, SOURCE[x.source] || x.source), h("span", {}, hitLabel(x)));
    const body = h("div", { class: "snip" }, x.snippet);
    if (x.source === "work" && l.path) return h("a", { class: "item", href: "#", onclick: e => download(l.path, e) }, h("div", {}, head, body));
    const href = x.source === "run" && l.run ? runLink(l.run, l.date) : l.persona ? "#/p/" + encodeURIComponent(l.persona) : "#/feed";
    return h("a", { class: "item", href }, h("div", {}, head, body));
  };
  // The page's own field: the sidebar no longer carries one on every page.
  const field = h("form", { class: "search-field", role: "search", onsubmit: e => {
      e.preventDefault();
      const v = e.currentTarget.q.value.trim();
      if (v) location.hash = "#/search/" + encodeURIComponent(v);
    } },
    icon("search", 18),
    h("input", { type: "search", name: "q", placeholder: "Search memory, messages, work and runs", "aria-label": "Search", value: q, enterkeyhint: "search", autocomplete: "off", "data-key": "search:q", autofocus: !q }));
  return withBar(barView({ title: "Search", line: q ? h("span", {}, "“" + q + "” in every persona’s memory and skills, the messages, work/ and the runs’ summaries.") : "Every persona’s memory and skills, the messages, work/ and the runs’ summaries." }), h("main", {},
    field,
    !q ? null
      : !s || (!s.hits && !s.error) ? h("div", { class: "empty" }, "Searching…")
      : s.error ? h("div", { class: "error-line" }, "The search failed: " + s.error)
      : s.hits.length ? h("div", { class: "list hits" }, s.hits.map(hit))
      : h("div", { class: "empty" }, "Nothing found. Try other words.")));
}
