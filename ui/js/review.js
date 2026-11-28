// The Review tab of Settings: the cast's scorecards and the ask for a report. Each part is a card of its own.

import { rerender as render } from "./late.js";
import { opened, S } from "./state.js";
import { h } from "./dom.js";
import { runLink } from "./router.js";
import { api } from "./net.js";
import { fullDate, shortDay } from "./time.js";
import { who } from "./people.js";
import { plural } from "./status.js";
import { loadCast } from "./data.js";

// The cast: who looks idle, failing, alike or overloaded, from the last 28 days. A button asks the admin, in one message
// from bots, to look at that persona; nothing changes by itself.
const castBusy = new Set();
async function castAsk(id) {
  if (castBusy.has(id)) return;
  castBusy.add(id);
  render();
  let err = "";
  try { await api("/api/cast/ask", { method: "POST", body: JSON.stringify({ persona: id }) }); }
  catch (e) { err = e.message; }
  castBusy.delete(id);
  await loadCast();   // a good reload clears the error line, so the failure is set after it
  S.castError = err || S.castError;
  render();
}
// A card's heading, with a word at its right.
const head = (title, aside) => h("div", { class: "set-card-h" }, h("h2", {}, title), aside ? h("span", { class: "sub" }, aside) : null);
function castView() {
  const rows = S.cast;
  const flagged = (rows || []).filter(r => r.flagged);
  const lines = r => {
    const e = r.evidence, out = [];
    if (r.flags.idle) out.push("Idle: no run in 28 days other than its own schedule" + (e.cron_runs ? " (" + plural(e.cron_runs, "schedule run") + ")" : "") + ".");
    if (r.flags.failing) out.push("Failing: " + e.bad_or_wrong + " of " + e.runs + " runs this week and " + e.prev_bad_or_wrong + " of " + e.prev_runs + " the week before went wrong or were Not right.");
    for (const o of e.overlap) out.push("Alike: " + who(o.persona) + ", " + Math.round(o.jaccard * 100) + "% of its terms" + (o.dup_skills.length ? "; skills that match: " + o.dup_skills.join(", ") : "") + ".");
    for (const why of r.flags.overloaded || []) out.push("Overloaded: " + why + ".");
    return out;
  };
  const row = r => h("tr", {},
    h("td", {}, h("a", { href: "#/p/" + encodeURIComponent(r.persona) }, who(r.persona)), h("span", { class: "sub" }, Object.keys(r.flags).join(", "))),
    h("td", {}, lines(r).map(t => h("div", {}, t)),
      h("div", { class: "ask" }, h("button", { class: "btn", disabled: r.asked || castBusy.has(r.persona), onclick: () => castAsk(r.persona) }, r.asked ? "Admin asked this week" : "Ask Admin to look"))));
  return [
    head("Cast", rows ? flagged.length + " flagged" : ""),
    h("p", { class: "muted" }, "Worked out from the last 28 days each time this page opens; nothing is saved. It says where to look, and proves nothing."),
    S.castError ? h("div", { class: "error-line", role: "alert" }, S.castError) : null,
    !rows ? (S.castError ? null : h("p", { class: "muted" }, "Loading."))
      : !flagged.length ? h("p", { class: "muted" }, rows.length ? "Nothing flagged for " + plural(rows.length, "persona") + "." : "No personas.")
      : h("div", { class: "rev-wrap" }, h("table", { class: "rev cast" },
        h("thead", {}, h("tr", {}, ...["Persona", "Why"].map(t => h("th", { scope: "col" }, t)))),
        h("tbody", {}, flagged.map(row)))),
  ];
}
// The tab's line under the title.
export const REVIEW_LINE = "How each persona's week went, and who in the cast needs a look";
const WEEKS_NOTE = "Written when each persona's weekly review starts. Bad runs failed or timed out; runs the host or the model broke are left out. Worse needs 5 runs in both weeks, 15 points more and 2 more runs.";
// The tab's parts, one card each: the cast, then a card per week (or the one line that says why there is none).
export function reviewSection() {
  const weeks = S.review;
  const verdictCell = l => h("td", {}, h("span", { class: l.verdict === "worse" ? "worse" : "" }, l.verdict === "too few runs to say" ? "too few runs" : l.verdict),
    !l.held ? h("span", { class: "sub" }, "quiet week") : null);
  const weekRow = l => {
    const reviewLink = l.review ? h("a", { class: "sub", href: runLink(l.review.run, l.review.date) }, "its review") : null;
    const rows = [h("tr", {},
      h("td", {}, h("a", { href: "#/p/" + encodeURIComponent(l.persona) }, who(l.persona)), reviewLink),
      verdictCell(l),
      h("td", {}, l.runs), h("td", {}, l.bad), h("td", {}, l.wrong), h("td", {}, l.good),
      h("td", {}, l.changes.length ? h("a", { href: "#/feed" }, l.changes.length) : "0"))];
    const notes = [
      ...(l.repeats || []).map(r => h("div", {}, "Keeps happening: " + plural(r.count, "run") + " over " + plural(r.weeks, "week") + " ended with ", h("code", {}, "\u201c" + r.signature + "\u201d"), ".")),
      ...(l.probation || []).filter(p => p.watch).map(p => h("div", {}, "On watch: " + p.name + " (updated " + shortDay(p.updated) + "): " + p.bad_or_wrong + " of " + p.n + " runs that read it went wrong or were Not right, against " + p.other_bad_or_wrong + " of " + p.other_n + " other runs. That compares with this persona\u2019s other runs; it is not proof.")),
    ];
    if (notes.length) rows.push(h("tr", { class: "rev-note" }, h("td", { colspan: 7 }, ...notes)));
    if (l.skills.length) {
      const key = "review:" + l.id;
      const d = h("details", { class: "rev-skills", open: opened.has(key) }, h("summary", {}, plural(l.skills.length, "skill") + " read by its runs"),
        ...l.skills.map(sk => h("div", {}, sk.name + ": " + plural(sk.runs, "run") + ", " + sk.bad_or_wrong + " bad or Not right")));
      d.addEventListener("toggle", () => { if (d.open) opened.add(key); else opened.delete(key); });
      rows.push(h("tr", {}, h("td", { colspan: 7, style: "text-align:left;padding:0;border-top:0" }, d)));
    }
    return rows;
  };
  const week = (w, i) => [
    head("Week of " + fullDate(w.at), plural(w.lines.length, "persona")),
    i ? null : h("p", { class: "muted" }, WEEKS_NOTE),
    h("div", { class: "rev-wrap" }, h("table", { class: "rev" },
      h("thead", {}, h("tr", {}, ...["Persona", "Verdict", "Runs", "Bad", "Not right", "Good", "Changes"].map(t => h("th", { scope: "col" }, t)))),
      h("tbody", {}, w.lines.flatMap(weekRow))))];
  const weeksPart = !weeks ? (S.reviewError ? [] : [h("p", { class: "muted" }, "Loading.")])
    : !weeks.length ? [h("p", { class: "muted" }, "Nothing yet: a line is written for each persona when its weekly review starts.")]
    : null;
  return [
    castView(),
    ...(weeksPart ? [[head("Weeks"), h("p", { class: "muted" }, WEEKS_NOTE), S.reviewError ? h("div", { class: "error-line" }, S.reviewError) : null, ...weeksPart]]
      : [...(S.reviewError ? [[h("div", { class: "error-line" }, S.reviewError)]] : []), ...weeks.map(week)]),
  ];
}

// For tests: no Ask Admin request in flight.
export function resetForTest() { castBusy.clear(); }
