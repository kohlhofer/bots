// Building elements: h(), the icons and the disclosure that stays open across renders.

import { opened } from "./state.js";

// Everything a persona or the model wrote is untrusted: it only ever reaches the page as text nodes.
export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "style") el.style.cssText = v;   // through the CSSOM: a style attribute written as markup is what a style-src without 'unsafe-inline' refuses
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const ICONS = {
  up: "M12 19V5M5 12l7-7 7 7",
  menu: "M4 7h16M4 12h16M4 17h16",
  compose: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z",
  x: "M6 6l12 12M18 6 6 18",
  chev: "M6 9l6 6 6-6",
  clip: "M21.4 11.1l-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5",
  check: "M5 12.5l4.5 4.5L19 7",
  plug: "M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0V8ZM12 17v4",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14ZM20 20l-4-4",
  // The rail's places.
  home: "M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5.5h-5V20H5a1 1 0 0 1-1-1Z",
  approvals: "M12 3.5 5 6.2v5.3c0 4.2 2.9 7.6 7 9 4.1-1.4 7-4.8 7-9V6.2ZM9 12l2.2 2.2L15.5 10",
  board: "M5 4.5h3.5a.5.5 0 0 1 .5.5v14a.5.5 0 0 1-.5.5H5a.5.5 0 0 1-.5-.5V5a.5.5 0 0 1 .5-.5ZM10.25 4.5h3.5a.5.5 0 0 1 .5.5v9a.5.5 0 0 1-.5.5h-3.5a.5.5 0 0 1-.5-.5V5a.5.5 0 0 1 .5-.5ZM15.5 4.5H19a.5.5 0 0 1 .5.5v5.5a.5.5 0 0 1-.5.5h-3.5a.5.5 0 0 1-.5-.5V5a.5.5 0 0 1 .5-.5Z",
  bots: "M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7ZM3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5M16 4.3a3.5 3.5 0 0 1 0 6.4M18 14.8c1.8.7 3 2.6 3 5.2",
  back: "M15 5l-7 7 7 7",
  activity: "M3.5 12h3.5l2.5-6.5 5 13 2.5-6.5h3.5",
  runs: "M8 5.5v13l10.5-6.5Z",
  page: "M5 4.5h5.5v5.5H5ZM13.5 4.5H19V10h-5.5ZM5 14h5.5v5.5H5ZM13.5 14H19v5.5h-5.5Z",
  settings: "M4 7h9M17 7h3M4 17h3M11 17h9M15 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM9 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z",
};
export function icon(name, size = 20) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  for (const [k, v] of Object.entries({ width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
    "stroke-width": name === "up" ? 2.4 : 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(k, v);
  const p = document.createElementNS(NS, "path");
  p.setAttribute("d", ICONS[name]);
  svg.append(p);
  return svg;
}

// A <details> whose open state survives a render.
export function disclose(key, cls, summary, ...content) {
  const d = h("details", { class: cls, open: opened.has(key) }, h("summary", {}, summary), ...content);
  d.addEventListener("toggle", () => { if (d.open) opened.add(key); else opened.delete(key); });
  return d;
}
