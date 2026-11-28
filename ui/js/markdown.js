// A message's text as markdown, as text nodes only, and the clamp that folds a long one.

import { rerender as render } from "./late.js";
import { expanded } from "./state.js";
import { h } from "./dom.js";

// ---- a little Markdown, built from text nodes ----
function inline(text) {
  const out = [];
  const re = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'")\]])/g;
  let at = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > at) out.push(text.slice(at, m.index));
    if (m[1]) out.push(h("code", {}, m[1].slice(1, -1)));
    else if (m[2]) out.push(h("strong", {}, m[2].slice(2, -2)));
    else if (m[3]) out.push(h("em", {}, m[3].slice(1, -1)));
    else out.push(h("a", { href: m[4], target: "_blank", rel: "noopener noreferrer" }, m[4]));
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}
export function md(text, cls) {
  const root = h("div", { class: "md" + (cls ? " " + cls : "") });
  const lines = String(text || "").replace(/\s+$/, "").split("\n");
  let para = [], list = null;
  const flush = () => {
    if (para.length) root.append(h("p", {}, inline(para.join("\n"))));
    para = [];
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flush();
      const code = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i]);
      root.append(h("pre", {}, h("code", {}, code.join("\n"))));
      continue;
    }
    const item = /^\s*(?:[-*•]|(\d+)[.)])\s+(.*)$/.exec(line);
    if (item) {
      if (para.length) { root.append(h("p", {}, inline(para.join("\n")))); para = []; }
      const tag = item[1] ? "ol" : "ul";
      if (!list || list.tagName.toLowerCase() !== tag) { list = h(tag, {}); root.append(list); }
      list.append(h("li", {}, inline(item[2])));
      continue;
    }
    // A GFM table: a row of pipes followed by a row of dashes. Built from text nodes like the
    // rest of the renderer, so cell text and stray HTML stay inert.
    if (line.includes("|") && i + 1 < lines.length) {
      const cells = r => r.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map(c => c.trim());
      const sep = cells(lines[i + 1]);
      if (lines[i + 1].includes("|") && sep.every(c => /^:?-+:?$/.test(c))) {
        flush();
        const head = cells(line);
        const tbody = h("tbody", {});
        const table = h("table", {}, h("thead", {}, h("tr", {}, head.map(c => h("th", {}, inline(c))))), tbody);
        for (i += 2; i < lines.length && lines[i].includes("|"); i++) {
          const row = cells(lines[i]);
          tbody.append(h("tr", {}, head.map((_, j) => h("td", {}, inline(row[j] ?? "")))));
        }
        root.append(table);
        continue;
      }
    }
    const head = /^\s*#{1,6}\s+(.*)$/.exec(line);
    if (head) { flush(); root.append(h("p", { class: "hd" }, inline(head[1]))); continue; }
    if (!line.trim()) { flush(); continue; }
    list = null;
    para.push(line);
  }
  flush();
  return root;
}
// A long text shows its first lines; a tap shows the rest (and not while selecting text).
export function clamped(id, text, lines, cls) {
  const open = expanded.has(id);
  const el = md(text, (cls || "") + (open ? "" : " clamp" + (lines === 2 ? " c2" : lines === 1 ? " c1" : "")));
  if ((text || "").split("\n").length > lines || (text || "").length > lines * 90) {
    el.classList.add("more");
    el.title = open ? "" : "Show all";
    el.addEventListener("click", e => {
      if (e.target.closest("a") || window.getSelection().toString()) return;
      if (open) expanded.delete(id); else expanded.add(id);
      render();
    });
  }
  return el;
}
