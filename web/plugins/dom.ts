// What a plugin's page draws with (its context, web/plugins/host.ts): h(), the icons, a little Markdown, a time, an avatar and a page's bar,
// all as DOM nodes, since a plugin's module builds its own DOM. Everything a persona or the model wrote reaches the page only as text nodes.
import { ICONS } from "../shell/icons.ts";
import { hue, who } from "../lib/people.ts";
import { S } from "../data/cache.ts";
import { ago, fullDate } from "../lib/time.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Kid = Node | string | number | null | undefined | false | Kid[];

export function h(tag: string, attrs?: Record<string, any> | null, ...kids: Kid[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "style") el.style.cssText = v; // through the CSSOM: a style attribute written as markup is what the page's policy refuses
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of (kids as any[]).flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

export function icon(name: string, size = 20): SVGSVGElement {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  for (const [k, v] of Object.entries({ width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": name === "up" ? 2.4 : 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(k, String(v));
  const p = document.createElementNS(NS, "path");
  p.setAttribute("d", ICONS[name]);
  svg.append(p);
  return svg;
}

// ---- a little Markdown, built from text nodes ----
function inline(text: string): (Node | string)[] {
  const out: (Node | string)[] = [];
  const re = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'")\]])|\[([^[\]\n]+)\]\((#\/[^\s()<>]*)\)/g;
  let at = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > at) out.push(text.slice(at, m.index));
    if (m[1]) out.push(h("code", {}, m[1].slice(1, -1)));
    else if (m[2]) out.push(h("strong", {}, m[2].slice(2, -2)));
    else if (m[3]) out.push(h("em", {}, m[3].slice(1, -1)));
    else if (m[4]) out.push(h("a", { href: m[4], target: "_blank", rel: "noopener noreferrer" }, m[4]));
    else out.push(h("a", { href: m[6] }, m[5]));
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

export function md(text: string, cls?: string): HTMLElement {
  const root = h("div", { class: "md" + (cls ? " " + cls : "") });
  const lines = String(text || "").replace(/\s+$/, "").split("\n");
  let para: string[] = [];
  let list: HTMLElement | null = null;
  const flush = () => {
    if (para.length) root.append(h("p", {}, inline(para.join("\n"))));
    para = [];
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flush();
      const code: string[] = [];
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
      const cells = (r: string) => r.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((c) => c.trim());
      const sep = cells(lines[i + 1]);
      if (lines[i + 1].includes("|") && sep.every((c) => /^:?-+:?$/.test(c))) {
        flush();
        const head = cells(line);
        const tbody = h("tbody", {});
        const table = h("table", {}, h("thead", {}, h("tr", {}, head.map((c) => h("th", {}, inline(c))))), tbody);
        for (i += 2; i < lines.length && lines[i].includes("|"); i++) {
          const row = cells(lines[i]);
          tbody.append(h("tr", {}, head.map((_: string, j: number) => h("td", {}, inline(row[j] ?? "")))));
        }
        root.append(table);
        continue;
      }
    }
    if (/^\s*>/.test(line)) {
      flush();
      const quoted: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) quoted.push(lines[i].replace(/^\s*(?:>\s?)+/, "").replace(/^\[![\w-]+\][+-]?\s*/, ""));
      i--;
      root.append(h("blockquote", {}, md(quoted.join("\n"))));
      continue;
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

/** A time in words with the full date on hover. */
export const time = (iso: string, f: (iso: string) => string = ago) => h("time", { datetime: iso || null, title: fullDate(iso) }, f(iso));

/** A persona's round letter in its own hue; the owner, bots and a worker are plain. */
export function avatar(id: string, size?: string | null, busy?: boolean) {
  const plain = id === S.owner.id || id === "bots" || id.startsWith("worker:");
  const letter = id.startsWith("worker:") ? "w" : plain ? id.slice(0, 1) : Array.from(who(id))[0] || "";
  return h("span", { class: "av" + (size ? " " + size : "") + (plain ? " plain" : "") + (busy ? " busy" : ""), style: plain ? null : "--h:" + hue(id), "aria-hidden": "true" }, letter);
}

/** A page's bar: its title, a line under it and its actions. */
export function barView({ lead, title, line, acts, live }: { lead?: Kid; title: Kid; line?: Kid; acts?: Kid; live?: boolean }) {
  return h("div", { class: "bar" + (live ? " live" : "") + (line || acts ? "" : " plain") },
    h("div", { class: "row" },
      lead ? h("span", { class: "bar-who" }, lead) : null,
      h("div", { class: "t" }, h("h1", {}, title), line ? h("div", { class: "line" }, line) : null),
      acts ? h("div", { class: "acts" }, acts) : null));
}
/** A page with its bar: the shell puts the bar across the whole column, outside the page's width. */
export const withBar = (bar: HTMLElement, main: HTMLElement & { bar?: HTMLElement }) => { main.bar = bar; return main; };
