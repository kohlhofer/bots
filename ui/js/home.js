// The home page: the greeting, what needs you in groups that each say why a row is there and how it leaves, what is coming up.

import { S } from "./state.js";
import { h, icon } from "./dom.js";
import { runLink } from "./router.js";
import { api } from "./net.js";
import { soon } from "./data.js";
import { focusOnRender, rerender as render } from "./late.js";
import { clock, soonAt, time, today, ulidDay } from "./time.js";
import { avatar, who } from "./people.js";
import { canReply, FAILED_PREFIX, firstLine, isFailedNotice, ownerOf, plural, runOwner, runWho, stateOf, statusWord, unreadFailures, unreadNotices, kindLabel } from "./status.js";
import { clamped } from "./markdown.js";
import { filesView } from "./files.js";
import { composer } from "./composer.js";
import { hopLine, passButton, passedHere, sendTo } from "./messages.js";
import { approvalLine, needsApproval } from "./approvals.js";
import { replyTo, scrollToMessage } from "./chat.js";
import { barView, withBar } from "./widgets.js";
import { pluginSections } from "./plugins.js";

let homeTo = "";

// The system's "<id> has an error in persona.md" message while that persona is still in the errors list: its To fix row says the same, so it is not also a message.
const loadError = m => m.from === "bots" && m.id.startsWith("load-") && !!m.about && m.about in S.errors;

// A card's note ("<persona> asks for ... on your approval") while the card waits: its Approvals row is where it is answered.
const ABOUT_CARD = "about-card-";
const cardNote = m => m.from === "bots" && m.id.startsWith(ABOUT_CARD) && S.approvals.some(a => needsApproval(a) && a.id === m.id.slice(ABOUT_CARD.length));
// A run that stopped at its timeout or turn cap while its Continue card waits: that card, under Approvals, is where it is dealt with.
const continueCard = m => S.approvals.some(a => needsApproval(a) && a.kind === "limit" && a.run && a.run === m.id.slice(FAILED_PREFIX.length));

// Home lists every message about no persona (it leaves by its Dismiss) and the five newest persona messages; the
// rest wait in their conversations. The notices of Bots itself are their own group and are filtered out before this.
export function homeUnread(unread, owner) {
  let owned = 0;
  const shown = [], rest = {};
  for (const m of unread) {
    const o = owner(m);
    if (!o) shown.push(m);
    else if (owned++ < 5) shown.push(m);
    else rest[o] = (rest[o] || 0) + 1;
  }
  return { shown, rest };
}

// ---- home ----
export function greeting() {
  const hr = new Date().getHours();
  const to = S.owner.name ? ", " + S.owner.name : "";
  return (hr < 5 ? "Still up" : hr < 12 ? "Good morning" : hr < 18 ? "Good afternoon" : "Good evening") + to;
}
// A Dismiss in flight, by message id, or by a bulk key: "*" (Dismiss all of the Notices), "failed*" (all Failed runs), "failed:<persona>" (one persona's).
// Its button stays on the page, marked aria-disabled, so it keeps its focus.
const dismissing = new Set();
const dismissErr = {};   // the same keys -> why the server refused
let order = [];          // the ids of the Dismiss buttons as the last render drew them: where the focus goes when one leaves
const expanded = new Set();   // the personas whose collapsed Failed runs are open

const failedOwner = m => { const run = S.runs.find(r => r.id === m.id.slice(FAILED_PREFIX.length)); return run ? runOwner(run) : m.about || m.from; };
// The bulk key a row belongs to, and what it is doing now: its own Dismiss or a Dismiss all that covers it is in flight.
const busyFor = m => dismissing.has(m.id) || (isFailedNotice(m) ? dismissing.has("failed*") || dismissing.has("failed:" + failedOwner(m)) : m.from === "bots" && dismissing.has("*"));
// The Failed runs group's own button has a double hyphen in its id: a persona id starts with a letter or digit, so no persona has it (a persona named `all` has `dismiss-failed-all` for its folded line).
const buttonOf = key => key === "*" ? "dismiss-all" : key === "failed*" ? "dismiss-failed--all" : key.startsWith("failed:") ? "dismiss-failed-" + key.slice(7) : "dismiss-" + key;

// The bulk buttons that go with these rows: a persona's folded line when none of its failed runs is left, and the Failed runs' Dismiss all when fewer than two are.
function goneBulk(ms) {
  // The failures a Continue card hides are not drawn in the group, so they are not left in it.
  const left = unreadFailures().filter(m => !continueCard(m)).filter(m => !ms.includes(m) || !m.done);
  const owners = new Set(left.map(failedOwner));
  return [...new Set(ms.filter(isFailedNotice).map(failedOwner))].filter(o => !owners.has(o)).map(o => buttonOf("failed:" + o)).concat(left.length < 2 ? [buttonOf("failed*")] : []);
}
// Where the focus goes when these Dismiss buttons are gone: the next one, else the one before, else the heading. A button still working
// (another Dismiss in flight) is not a place to go, because its row may be the next to leave.
function focusTarget(gone) {
  const at = Math.max(0, Math.min(...gone.map(id => order.indexOf(id)).filter(i => i >= 0)));
  const keep = id => !gone.includes(id) && ![...dismissing].some(k => buttonOf(k) === id);
  return order.slice(at + 1).find(keep) || order.slice(0, at).reverse().find(keep) || "needs-h";
}
// Reads each message (POST /done, the one read state). A 404 is a message read elsewhere meanwhile. A refusal keeps the row and says why.
async function dismissMessages(ms, key) {
  if (dismissing.has(key) || ms.some(busyFor)) return;
  dismissing.add(key);
  delete dismissErr[key];
  render();
  const failed = [];
  for (const m of ms) {
    try { await api("/api/messages/" + encodeURIComponent(m.id) + "/done", { method: "POST" }); m.done = true; }
    catch (e) { if (e.status === 404) m.done = true; else failed.push(e.message); }
  }
  dismissing.delete(key);
  // Computed now, after the awaits: the page has been redrawn since the press, and other Dismisses may have finished first.
  const first = ms.find(m => !m.done);
  const gone = [buttonOf(key), ...ms.map(m => "dismiss-" + m.id), ...goneBulk(ms)];
  const holder = document.activeElement;
  if (!holder || holder === document.body || gone.includes(holder.id)) focusOnRender(first ? "dismiss-" + first.id : focusTarget(gone));
  if (failed.length) dismissErr[key] = ms.length === 1 ? "Could not dismiss it: " + failed[0] : "Could not dismiss " + failed.length + " of " + ms.length + ": " + failed[0];
  soon("messages", "personas");
  render();
}
function dismissButton(m, name) {
  const id = "dismiss-" + m.id, busy = busyFor(m);
  order.push(id);
  return h("button", { class: "btn sm", id, "data-dismiss": m.id, "aria-label": name, "aria-disabled": busy ? "true" : null, onclick: () => dismissMessages([m], m.id) }, busy ? "Dismissing…" : "Dismiss");
}
// A Dismiss all over several rows: the same button wherever it is, with the number in its label for a screen reader.
function dismissAll(ms, key, label) {
  const id = buttonOf(key), busy = dismissing.has(key);
  order.push(id);
  return h("button", { class: "link", id, "aria-label": label, "aria-disabled": busy ? "true" : null, onclick: () => dismissMessages(ms, key) }, busy ? "Dismissing…" : "Dismiss all");
}
const errorLine = key => dismissErr[key] ? h("div", { class: "error-line", role: "status" }, dismissErr[key]) : null;

// One message of a persona, or a notice about no persona, which has its Dismiss.
function messageRow(m, owner) {
  const notice = !owner;
  return h("div", { class: "item" },
    avatar(m.from),
    h("div", {},
      h("div", { class: "head" }, m.done ? null : h("span", { class: "dot" }),
        h("span", { class: "name" }, owner && m.from !== "bots" ? h("a", { href: "#/p/" + encodeURIComponent(owner) }, who(m.from)) : who(m.from)),
        m.from === "bots" && owner ? h("span", {}, "about ", h("a", { href: "#/p/" + encodeURIComponent(owner) }, who(owner))) : kindLabel(m) ? h("span", {}, kindLabel(m)) : null, time(m.created),
        notice ? dismissButton(m, "Dismiss the notice: " + firstLine(m.body).slice(0, 80)) : null),
      hopLine(m) ? h("div", { class: "muted" }, hopLine(m)) : null,
      clamped(m.id, m.body, 2),
      filesView(m),
      canReply(m) && owner ? h("div", { class: "actions" }, h("button", { class: "btn", onclick: () => replyTo(m) }, "Reply"), passButton(m)) : null,
      notice ? errorLine(m.id) : null));
}
// A failure notice (`run-failed-<run id>`): which run, why, and the two ways out. The run is in today's records when it started today.
function failedRow(m) {
  const id = m.id.slice(FAILED_PREFIX.length);
  const run = S.runs.find(r => r.id === id);
  const about = m.about || m.from;
  const name = run ? runWho(run) : who(about);
  const why = run && ["failed", "timeout", "interrupted"].includes(run.status) ? "run " + statusWord(run.status) : "run did not succeed";
  return h("div", { class: "item" },
    avatar(run ? runOwner(run) : about),
    h("div", {},
      h("div", { class: "head" }, h("span", { class: "dot" }), h("span", { class: "name" }, h("a", { href: "#/p/" + encodeURIComponent(failedOwner(m)) }, name)), h("span", { class: "why" }, why), time(m.created)),
      // The run's id is in the link, not in the sentence: a clamp could cut the sentence inside its parenthesis.
      clamped(m.id, m.body.replace(/\s*\(run [0-9A-Za-z_-]+\)\s*$/, ""), 2),
      h("div", { class: "actions" },
        dismissButton(m, "Dismiss " + name + ": " + why),
        h("a", { class: "link", href: runLink(id, run ? run.started : ulidDay(id) || today(m.created)) }, "See the run")),
      errorLine(m.id)));
}
// Failed runs, a persona's own rows while it has two or fewer; with more, one line that says how many and since when, which opens the rows.
const FAILED_SHOWN = 2;
function failedRows(failed) {
  const byOwner = new Map();
  for (const m of failed) { const o = failedOwner(m); byOwner.set(o, [...(byOwner.get(o) || []), m]); }
  return [...byOwner].flatMap(([owner, ms]) => {
    // A folded line's Dismiss that failed in part leaves two rows or fewer, and the line with its error is gone: the reason is drawn under the rows.
    if (ms.length <= FAILED_SHOWN) return [...ms.map(failedRow), errorLine("failed:" + owner)];
    const open = expanded.has(owner), key = "failed:" + owner, since = ms.map(m => m.created).sort()[0];
    const toggleId = "failed-more-" + owner;
    order.push(buttonOf(key));
    const line = h("div", { class: "item collapsed" },
      avatar(owner),
      h("div", {},
        h("div", { class: "head" }, h("span", { class: "name" }, h("a", { href: "#/p/" + encodeURIComponent(owner) }, who(owner))), h("span", { class: "why" }, plural(ms.length, "failed run") + " since " + clock(new Date(since))),
          h("button", { class: "btn sm", id: buttonOf(key), "aria-label": "Dismiss the " + ms.length + " failed runs of " + who(owner), "aria-disabled": dismissing.has(key) ? "true" : null, onclick: () => dismissMessages(ms, key) }, dismissing.has(key) ? "Dismissing…" : "Dismiss"),
          h("button", { class: "link", id: toggleId, "aria-expanded": open ? "true" : "false", onclick: () => { if (open) expanded.delete(owner); else expanded.add(owner); focusOnRender(toggleId); render(); } }, open ? "Hide them" : "Show them"),
          h("a", { class: "link", href: "#/runs" }, "Runs")),
        errorLine(key)));
    return [line, ...(open ? ms.map(failedRow) : [])];
  });
}
// A question that waits: who, which, and what it was made after (the same lines the surface carries); a tap opens the chat at its message.
function surfaceRow(s) {
  const o = s.origin || {};
  return h("a", { class: "item", href: "#/p/" + encodeURIComponent(s.persona), onclick: () => { if (s.message) scrollToMessage(s.message); } },
    avatar(s.persona),
    h("div", {},
      h("div", { class: "head" }, h("span", { class: "name" }, who(s.persona)), h("span", {}, s.kind === "form" ? "has a form for you" : "asks you"), time(s.created)),
      h("div", { class: "clamp c1" }, s.title),
      o.browsed ? h("div", { class: "muted warn" }, "Made in a run that read the web") : o.tainted ? h("div", { class: "muted warn" }, "Made after reading text from outside") : null,
      o.by ? h("div", { class: "muted" }, "Made while working on ", o.by === "bots" ? "a message from bots" : who(o.by) + "’s message") : null));
}
function approvalRow(a) {
  return h("a", { class: "item", href: "#/approvals" },
    avatar(a.persona),
    h("div", {},
      h("div", { class: "head" }, h("span", { class: "name" }, who(a.persona)), h("span", {}, "needs your approval"), time(a.asked_at)),
      h("div", {}, approvalLine(a)),
      h("div", { class: "muted clamp c1" }, a.kind === "mcp" || a.kind === "script" || a.kind === "browser" ? a.asked : a.kind === "limit" ? a.summary : a.kind === "note" ? a.line : a.reason)));
}
const fixRow = (id, name, what, text) => h("a", { class: "item", href: "#/p/" + encodeURIComponent(id) },
  avatar(id),
  h("div", {}, h("div", { class: "head" }, h("span", { class: "name" }, name), h("span", { class: "accent" }, what)),
    h("div", { class: "muted clamp c2" }, text)));
// The rest wait in their conversations: a link to each, by how many.
const moreUnread = rest => h("div", { class: "more-unread" }, "More unread from ",
  Object.keys(rest).flatMap((id, i) => [i ? ", " : "", h("a", { class: "link", href: "#/p/" + encodeURIComponent(id) }, who(id) + " (" + rest[id] + ")")]));

// A group of the Needs you section: its heading with the count, one muted line saying why its rows are there and how they leave, its rows.
function groupView(g) {
  return h("section", { class: "needs-group", "aria-labelledby": "needs-" + g.key },
    h("div", { class: "group-head" }, h("h3", { id: "needs-" + g.key, tabindex: "-1" }, g.label, h("span", { class: "count" }, g.n)), g.extra || null),
    g.note ? h("p", { class: "group-note" }, g.note) : null,
    g.error ? errorLine(g.error) : null,
    h("div", { class: "list" }, g.rows));
}

// The first thing to do in a house that has not been used: the example persona and the admin, by the names this house gave them.
function firstRunLine(ids) {
  const hello = ids.includes("example") ? "say hello to " + who("example") + " in the box above" : "";
  const ask = ids.includes("admin") ? "ask " + who("admin") + " for a new persona" : "";
  const text = [hello, ask].filter(Boolean).join(", or ");
  return text ? h("div", { class: "first-run muted" }, "To start, " + text + ".") : null;
}

export function homeView() {
  order = [];
  const ids = S.personas.map(p => p.id);
  // A house nobody has written to and no run has happened in yet, by everything the page loaded: the messages, today's runs, the day the Runs page shows,
  // a run going now, and a persona's runs in the last hour (which reaches back past midnight).
  const ran = S.runs.length || (S.dayRuns && S.dayRuns.length) || (S.status && S.status.running && S.status.running.length) || S.personas.some(p => p.runs_last_hour > 0);
  const firstRun = S.owner.id !== "" && !S.messages.some(m => m.from === S.owner.id) && !ran;
  if (!ids.includes(homeTo)) homeTo = firstRun && ids.includes("example") ? "example" : ids.includes("chief") ? "chief" : ids[0] || "";
  const select = h("select", { "aria-label": "Send to" }, ids.map(id => h("option", { value: id, selected: id === homeTo }, who(id))));
  const pickAv = h("span", {}, homeTo ? avatar(homeTo, "sm") : null);
  select.addEventListener("change", () => { homeTo = select.value; pickAv.replaceChildren(avatar(homeTo, "sm")); });
  const picker = h("label", { class: "picker" }, "To", pickAv, select, h("span", { class: "chev" }, icon("chev", 14)));
  const box = composer({ key: "home", placeholder: "What should happen?", big: true, picker: ids.length ? picker : null,
    onSend: async (text, files) => { await sendTo(homeTo, text, null, files); location.hash = "#/p/" + encodeURIComponent(homeTo); } });

  // A message that shows a surface is listed from the surface files below (while it waits), and read in the chat. A failure notice is a Failed runs row.
  const unread = S.messages.filter(m => m.to === S.owner.id && (!m.done || passedHere.has(m.id)) && !m.surface_view && !isFailedNotice(m) && !loadError(m) && !cardNote(m) && !(m.from === "bots" && !ownerOf(m)));
  const split = homeUnread(unread, ownerOf);
    const restN = Object.values(split.rest).reduce((a, b) => a + b, 0);
  const notices = unreadNotices();
  const failed = unreadFailures().filter(m => !continueCard(m));
  // A refusal told for a persona's folded line belongs to rows that are still there.
  for (const k of Object.keys(dismissErr)) if (k.startsWith("failed:") && !failed.some(m => failedOwner(m) === k.slice(7))) delete dismissErr[k];
  const approvals = S.approvals.filter(needsApproval);
  const fix = [
    ...Object.keys(S.errors).map(id => fixRow(id, id, "persona.md has an error", S.errors[id])),
    ...S.personas.filter(p => p.schedule_errors && p.schedule_errors.length).map(p => fixRow(p.id, who(p.id), "a schedule is not firing", p.schedule_errors.join("; "))),
  ];
  // One more kind of thing that waits on him is one more entry here, where it should show.
  const groups = [
    { key: "approvals", label: "Approvals", n: approvals.length, note: null, rows: approvals.map(approvalRow) },
    { key: "questions", label: "Questions", n: S.surfaces.length, note: "They close when you answer, or after 7 days.", rows: S.surfaces.map(surfaceRow) },
    { key: "fix", label: "To fix", n: fix.length, note: "Clears once it is fixed.", rows: fix },
    { key: "messages", label: "Messages", n: split.shown.length + restN, note: "Read when you open the chat.", rows: [split.shown.map(m => messageRow(m, ownerOf(m))), Object.keys(split.rest).length ? moreUnread(split.rest) : null] },
    { key: "failed", label: "Failed runs", n: failed.length, note: "Runs that went wrong. Opening the chat or Dismiss clears them.", error: "failed*",
      extra: failed.length > 1 ? dismissAll(failed, "failed*", "Dismiss all " + failed.length + " failed runs") : null,
      rows: failedRows(failed) },
    { key: "notices", label: "Notices", n: notices.length, note: "From Bots itself. They stay until you dismiss them; dismissed ones stay in Activity.", error: "*",
      extra: notices.length > 1 ? dismissAll(notices, "*", "Dismiss all " + notices.length + " notices") : null,
      rows: notices.map(m => messageRow(m, null)) },
  ].filter(g => g.n > 0);

  // The plugins' sections (plugins.js pluginSections): each is drawn only when it has something waiting, so it counts against "Nothing needs you".
  const plugged = pluginSections("home");
  const now = S.personas.filter(p => p.running || p.pending).map(p => {
    const st = stateOf(p);
    return h("a", { class: "item", href: "#/p/" + encodeURIComponent(p.id) },
      avatar(p.id, null, st.busy),
      h("div", {}, h("div", { class: "head" }, h("span", { class: "name" }, who(p.id))), h("div", { class: st.hot ? "accent" : "muted" }, st.text)));
  });
  const next = S.personas.filter(p => p.next_fire && !p.running && !p.pending)
    .sort((a, b) => a.next_fire.localeCompare(b.next_fire)).slice(0, 3)
    .map(p => h("a", { class: "item", href: "#/p/" + encodeURIComponent(p.id) },
      avatar(p.id),
      h("div", {}, h("div", { class: "head" }, h("span", { class: "name" }, who(p.id)), h("span", {}, soonAt(p.next_fire))),
        h("div", { class: "muted clamp c1" }, p.description || ""))));

  return h("main", { class: "home" },
    h("div", { class: "hero" },
      h("h1", {}, greeting()),
      box,
      h("div", { class: "hint" }, "Enter sends · Shift+Enter for a new line")),
    h("div", { class: "needs" },
      h("h2", { id: "needs-h", tabindex: "-1" }, "Needs you"),
      groups.length || plugged.length ? [groups.map(groupView), plugged] : h("div", { class: "needs-empty" }, icon("check", 20), h("div", {}, h("div", { class: "lead" }, "Nothing needs you right now."), firstRun ? firstRunLine(ids) : null)),
      now.length ? [h("h2", {}, "Working now"), h("div", { class: "list" }, now)] : null,
      next.length ? [h("h2", {}, "Coming up"), h("div", { class: "list" }, next)] : null));
}

// For tests: the first recipient and no Dismiss in flight.
export function resetForTest() { homeTo = ""; order = []; expanded.clear(); dismissing.clear(); for (const k of Object.keys(dismissErr)) delete dismissErr[k]; }

// ---- Bots ----
// The Bots place: every bot with what it is doing, its description and what it has unread. A bot's chat keeps this list beside it
// in the sidebar (main.js); this page is where the place opens, and on a phone it is the list itself.
export function botsView() {
  const row = p => {
    const st = stateOf(p);
    const unread = Math.max(p.unread, S.surfaces.filter(x => x.persona === p.id).length);
    return h("a", { class: "item bot-row", href: "#/p/" + encodeURIComponent(p.id) },
      avatar(p.id, "lg", st.busy),
      h("div", {},
        h("div", { class: "head" }, h("span", { class: "name" }, who(p.id)), h("span", { class: st.hot ? "accent" : "" }, st.text)),
        p.description ? h("div", { class: "muted clamp c2" }, p.description) : null),
      unread > 0 ? h("span", { class: "unread", "aria-label": plural(unread, "unread message") }, unread > 99 ? "99+" : String(unread)) : null);
  };
  const broken = Object.keys(S.errors).filter(id => !S.personas.some(p => p.id === id)).map(id =>
    h("a", { class: "item bot-row", href: "#/p/" + encodeURIComponent(id) },
      avatar(id, "lg"),
      h("div", {}, h("div", { class: "head" }, h("span", { class: "name" }, id), h("span", { class: "accent" }, "persona.md has an error")))));
  const n = S.personas.length;
  // At desktop width the pane lists the bots, so the page asks to pick one; a phone has no pane and shows the list (pages.css).
  const pick = h("div", { class: "bots-pick" },
    n ? h("div", { class: "faces", "aria-hidden": "true" }, S.personas.slice(0, 5).map(p => avatar(p.id, "lg"))) : null,
    h("h2", {}, n ? "Pick a bot to talk to" : "No bots yet"),
    h("p", {}, n ? "Choose one from the list, or write to any of them at once." : "Ask admin to make the first one."),
    n ? h("a", { class: "btn soft", href: "#/" }, icon("compose", 16), "New message") : null,
    h("p", { class: "sub" }, "To add a bot, ", h("a", { href: "#/p/admin" }, "ask admin"), "."));
  return withBar(barView({ title: "Bots", line: n ? plural(n, "bot") + " in this house" : "None yet" }), h("main", { class: "bots" },
    pick,
    n || broken.length ? h("div", { class: "list" }, S.personas.map(row), broken) : h("div", { class: "empty" }, "No bots yet."),
    h("p", { class: "sub bots-new" }, "To add a bot, ", h("a", { href: "#/p/admin" }, "ask admin"), ".")));
}
