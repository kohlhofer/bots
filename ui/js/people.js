// Who a message or run is from: names, the colour a name gets, avatars and links.

import { S } from "./state.js";
import { h } from "./dom.js";

// ---- people ----
// A hue that follows the id: FNV-1a with a final mix (so ids that differ in one letter land far apart), stepped round the wheel by the
// golden angle, and laid on the wheel without the olive and mustard band (40° to 100°), which reads muddy in both schemes. The seed is
// the one that puts the starter house's admin, builder and example far apart.
export function hue(id) {
  let x = (0x811c9dc5 ^ 1) >>> 0;
  for (const c of id) { x ^= c.codePointAt(0); x = Math.imul(x, 0x01000193) >>> 0; }
  x ^= x >>> 16; x = Math.imul(x, 0x45d9f3b) >>> 0; x ^= x >>> 16;
  const t = (((x >>> 0) % 360) * 137.508) % 360 * 300 / 360;
  return Math.round(t < 40 ? t : t + 60);
}
// How a persona is shown: the name from its persona.md, else its id; the owner (S.owner, from /api/personas) is "you". Links and API calls keep the id.
export function who(id) {
  if (id === S.owner.id) return "you";
  const p = S.personas.find(x => x.id === id);
  return p && p.name ? p.name : id;
}
export function avatar(id, size, busy) {
  const plain = id === S.owner.id || id === "bots" || id.startsWith("worker:");
  // The colour follows the id, the letter the name.
  const letter = id.startsWith("worker:") ? "w" : plain ? id.slice(0, 1) : Array.from(who(id))[0] || "";
  return h("span", { class: "av" + (size ? " " + size : "") + (plain ? " plain" : "") + (busy ? " busy" : ""),
    style: plain ? null : "--h:" + hue(id), "aria-hidden": "true" }, letter);
}
const isPersona = id => S.personas.some(p => p.id === id) || id in S.errors;
export function nameLink(id) {
  if (id === S.owner.id) return "you";
  if (!isPersona(id)) return id;
  return h("a", { href: "#/p/" + encodeURIComponent(id) }, who(id));
}
