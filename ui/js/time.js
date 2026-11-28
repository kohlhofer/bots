// Times and days in words.

import { h } from "./dom.js";

// ---- time ----
export const clock = d => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const sameDay = (a, b) => a.toDateString() === b.toDateString();
const dayShift = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
export function fullDate(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  return isNaN(d) ? null : d.toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
// A past time as people say it: "just now", "5 min ago", "3 h ago", "yesterday 5:18 PM", "Tue 9:02 AM", "Oct 30".
export function ago(iso) {
  if (!iso) return "";
  const d = new Date(iso), now = new Date();
  if (isNaN(d)) return "";
  const s = (now - d) / 1000;
  if (s < 0) return soonAt(iso);
  if (s < 45) return "just now";
  if (s < 3600) return Math.max(1, Math.round(s / 60)) + " min ago";
  if (sameDay(d, now) && s < 6 * 3600) return Math.round(s / 3600) + " h ago";
  if (sameDay(d, now)) return clock(d);
  if (sameDay(d, dayShift(now, -1))) return "yesterday " + clock(d);
  if (s < 6 * 86400) return d.toLocaleDateString([], { weekday: "short" }) + " " + clock(d);
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}
// A coming time: "in 20 min", "6:00 PM", "tomorrow 7:40 PM", "Sun 7:10 PM", "Nov 20".
export function soonAt(iso) {
  if (!iso) return "";
  const d = new Date(iso), now = new Date();
  if (isNaN(d)) return "";
  const s = (d - now) / 1000;
  if (s < 0) return ago(iso);
  if (s < 3600) return "in " + Math.max(1, Math.round(s / 60)) + " min";
  if (sameDay(d, now)) return clock(d);
  if (sameDay(d, dayShift(now, 1))) return "tomorrow " + clock(d);
  if (s < 6 * 86400) return d.toLocaleDateString([], { weekday: "short" }) + " " + clock(d);
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}
export const time = (iso, f = ago) => h("time", { datetime: iso || null, title: fullDate(iso) }, f(iso));
export function dur(ms) {
  if (ms == null) return "";
  const s = Math.round(ms / 1000);
  return s < 60 ? s + " s" : Math.floor(s / 60) + " min " + (s % 60 ? (s % 60) + " s" : "");
}
// The local day, today's by default, as it names a run's folder.
export function today(at) {
  const d = at ? new Date(at) : new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
// The local day a run started, from the time its ULID id carries (the run's folder is named by its start, not by when it failed); null for an id that is not one.
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function ulidDay(id) {
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id || "")) return null;
  let ms = 0;
  for (const c of id.slice(0, 10)) ms = ms * 32 + CROCKFORD.indexOf(c);
  return today(new Date(ms));
}
export function dayLabel(d) {
  const now = new Date();
  if (sameDay(d, now)) return "Today";
  if (sameDay(d, dayShift(now, -1))) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
}

// The Review page: each week's scorecard, a plain table per week. Bad is a run that failed or timed out; Not right is a
// run you marked (once); a run that is both counts as bad. The skills a persona's runs read are under its row.
export const shortDay = iso => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
