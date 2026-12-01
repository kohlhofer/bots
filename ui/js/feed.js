// The Activity page: what the personas did and changed, newest first.

import { S } from "./state.js";
import { disclose, h } from "./dom.js";
import { time } from "./time.js";
import { avatar, nameLink, who } from "./people.js";
import { kindLabel, plural } from "./status.js";
import { clamped } from "./markdown.js";
import { filesView } from "./files.js";
import { hopLine } from "./messages.js";
import { route } from "./router.js";
import { barView, withBar } from "./widgets.js";
import { api } from "./net.js";
import { soon } from "./data.js";

// ---- activity: the house's whole traffic, newest first ----
const SKILL_VERB = { created: "saved a new skill", updated: "updated its skill", deleted: "deleted its skill" };
function skillFeedItem(m) {
  const lines = (m.diff || "").replace(/\n$/, "").split("\n");
  const adds = lines.filter(l => l.startsWith("+")).length, dels = lines.filter(l => l.startsWith("-")).length;
  const lineClass = l => l.startsWith("+") ? "a" : l.startsWith("-") ? "d" : l.startsWith("@@") ? "h" : "";
  const what = m.by === S.owner.id ? [m.action === "restored" ? "You restored " : "You deleted ", nameLink(m.persona), "’s skill "]
    : m.by === "bots" ? ["Archived ", nameLink(m.persona), "’s unused skill "]
    : [nameLink(m.persona), " " + (SKILL_VERB[m.action] || m.action) + " "];
  return h("div", { class: "item" },
    avatar(m.by === S.owner.id ? S.owner.id : m.persona),
    h("div", {},
      h("div", { class: "head" },
        h("span", { class: "name" }, what, h("span", { class: "mono" }, m.name)),
        time(m.created)),
      disclose("skilldiff:" + m.id, "change", h("span", { class: "mono" }, h("span", { class: "ok" }, "+" + adds), " ", h("span", { class: "accent" }, "−" + dels)),
        h("div", { class: "diff", role: "figure", "aria-label": "Changes to " + m.name }, lines.map(l => h("span", { class: lineClass(l) }, l)))),
      m.sent_in ? h("div", { class: "actions" }, h("a", { class: "link", href: "#/runs/" + encodeURIComponent(m.sent_in.run) + "/" + encodeURIComponent(m.sent_in.date) }, "In " + who(m.persona) + "’s run")) : null));
}
function memoryFeedItem(m) {
  const lines = (m.diff || "").replace(/\n$/, "").split("\n");
  const lineClass = l => l.startsWith("+") ? "a" : l.startsWith("-") ? "d" : l.startsWith("@@") ? "h" : "";
  return h("div", { class: "item" },
    avatar(m.persona),
    h("div", {},
      h("div", { class: "head" },
        h("span", { class: "name" }, nameLink(m.persona), " rewrote its memory (" + m.before_chars + " to " + m.after_chars + " characters)"),
        m.shrink ? h("span", { class: "accent" }, "· shrank a lot") : null,
        time(m.created)),
      disclose("memdiff:" + m.id, "change", h("span", {}, plural(m.dropped_total ?? m.dropped, "line") + " dropped", m.kept ? h("span", { class: "accent" }, " · " + m.kept + " worth keeping") : null),
        h("div", { class: "diff", role: "figure", "aria-label": "Changes to " + who(m.persona) + "’s memory" }, lines.map(l => h("span", { class: lineClass(l) }, l)))),
      m.sent_in ? h("div", { class: "actions" }, h("a", { class: "link", href: "#/runs/" + encodeURIComponent(m.sent_in.run) + "/" + encodeURIComponent(m.sent_in.date) }, "In " + who(m.persona) + "’s run")) : null));
}
// A note a persona kept without asking, because you keep its notes: the line, and Undo while it is in memory.
function keptNoteFeedItem(m) {
  return h("div", { class: "item" },
    avatar(m.persona),
    h("div", {},
      h("div", { class: "head" },
        h("span", { class: "name" }, nameLink(m.persona), " saved a note to its memory without asking"),
        time(m.created)),
      h("pre", { class: "diff" }, m.line),
      h("div", { class: "actions" },
        m.undo === "can" ? h("button", { class: "btn", title: "Takes exactly this line out of its memory", onclick: e => undoNote(m, e) }, "Undo") : h("span", { class: "muted" }, "Taken out"),
        m.sent_in ? h("a", { class: "link", href: "#/runs/" + encodeURIComponent(m.sent_in.run) + "/" + encodeURIComponent(m.sent_in.date) }, "In " + who(m.persona) + "’s run") : null,
        h("a", { class: "link", href: "#/p/" + encodeURIComponent(m.persona) + "/setup/knowledge" }, "Kept because you allowed it"))));
}
async function undoNote(m, e) {
  e.currentTarget.disabled = true;
  try { await api("/api/notes/" + encodeURIComponent(m.id) + "/undo", { method: "POST", body: "{}" }); S.feedError = ""; }
  catch (err) { S.feedError = "Could not undo: " + err.message; }
  soon("feed");
}
// A tool the owner turned on or off on a persona's Setup page.
function toolsFeedItem(m) {
  return h("div", { class: "item" },
    avatar(S.owner.id),
    h("div", {},
      h("div", { class: "head" },
        h("span", { class: "name" }, m.tool === "runs_on"
          ? ["You moved ", nameLink(m.persona), "’s shell ", m.after && m.after[0] === "container" ? "into a container" : m.after && m.after[0] === "workspace" ? "into a workspace of its own" : "back to this Mac"]
          : String(m.tool).startsWith("app:") ? [m.action === "on" ? "You gave the app " : "You took the app ", h("span", { class: "mono" }, m.tool.slice(4)), m.action === "on" ? " to " : " from ", nameLink(m.persona)]
          : ["You turned " + m.action + " " + m.label + " (", h("span", { class: "mono" }, m.tool), ") for ", nameLink(m.persona)]),
        time(m.created))));
}
// A call a standing grant let run without asking you: what it ran with, and its run.
function grantFeedItem(m) {
  return h("div", { class: "item" },
    avatar(m.persona),
    h("div", {},
      h("div", { class: "head" },
        h("span", { class: "name" }, nameLink(m.persona), " ran ", h("span", { class: "mono" }, m.server + "/" + m.tool), " without asking"),
        time(m.created)),
      m.because ? h("div", { class: "note muted" }, "Your words in that run: “" + m.because + "”") : null,
      m.args ? disclose("grantargs:" + m.id, "change", h("span", {}, "What it ran with"), h("pre", { class: "diff" }, m.args)) : null,
      h("div", { class: "actions" },
        m.undo === "can" ? h("button", { class: "btn", title: "Takes back exactly this change; a label a message already had is removed too", onclick: e => undoUse(m, e) }, "Undo") : null,
        m.undo === "done" ? h("span", { class: "muted" }, "Undone") : m.undo === "unknown" ? h("span", { class: "accent" }, "Undo pressed; it is not known whether it went through") : null,
        m.sent_in ? h("a", { class: "link", href: "#/runs/" + encodeURIComponent(m.sent_in.run) + "/" + encodeURIComponent(m.sent_in.date) }, "In " + who(m.persona) + "’s run") : null,
        m.because ? null : h("a", { class: "link", href: "#/approvals" }, "Allowed by you"))));
}
// Undo: the server makes the opposite call once, as you.
async function undoUse(m, e) {
  e.currentTarget.disabled = true;
  try { await api("/api/grants/uses/" + encodeURIComponent(m.use) + "/undo", { method: "POST", body: "{}" }); S.feedError = ""; }
  catch (err) { S.feedError = "Could not undo: " + err.message; }
  soon("feed");
}
function feedItem(m) {
  if (m.kind === "grant") return grantFeedItem(m);
  if (m.kind === "tools") return toolsFeedItem(m);
  if (m.kind === "skill") return skillFeedItem(m);
  if (m.kind === "memory" && m.note) return keptNoteFeedItem(m);
  if (m.kind === "memory") return memoryFeedItem(m);
  const runs = [];
  if (m.sent_in) runs.push(h("a", { class: "link", href: "#/runs/" + encodeURIComponent(m.sent_in.run) + "/" + encodeURIComponent(m.sent_in.date) }, "Sent in " + who(m.from) + "’s run"));
  if (m.handled_in) runs.push(h("a", { class: "link", href: "#/runs/" + encodeURIComponent(m.handled_in.run) + "/" + encodeURIComponent(m.handled_in.date) }, "Read in " + who(m.to) + "’s run"));
  return h("div", { class: "item" },
    avatar(m.from),
    h("div", {},
      h("div", { class: "head" },
        h("span", { class: "name" }, m.from === S.owner.id ? "You" : nameLink(m.from)),
        h("span", {}, "to ", m.to === S.owner.id ? "you" : nameLink(m.to)),
        kindLabel(m) ? h("span", {}, "· " + kindLabel(m)) : null,
        time(m.created)),
      m.to !== S.owner.id && m.passed_on ? h("div", { class: "note muted" }, "You passed it on after the hop limit")
        : m.rerouted_from ? h("div", { class: "note" }, hopLine(m))
        : m.note ? h("div", { class: "note" }, m.note) : null,
      clamped(m.id, m.body, 3),
      filesView(m),
      runs.length ? h("div", { class: "actions" }, runs) : null));
}
// The kinds of activity, each a filter of the page (#/feed/<kind>): the pane lists them at desktop width, tabs on a phone.
const FEED_KINDS = [["all", "All"], ["messages", "Messages"], ["skill", "Skills"], ["memory", "Memory"], ["tools", "Tools"], ["grant", "Allowed"]];
const kindOf = m => m.kind === "skill" || m.kind === "memory" || m.kind === "tools" || m.kind === "grant" ? m.kind : "messages";
const LINE = {
  all: "Every message in the house, every skill and memory the personas changed, every tool you turned on or off and every call you allowed always, newest first.",
  messages: "Every message in the house, newest first.",
  skill: "Every skill the personas saved, changed or deleted, newest first.",
  memory: "Every time a persona rewrote its memory, newest first.",
  tools: "Every tool you turned on or off for a persona, newest first.",
  grant: "Every call a persona made without asking, because you allowed it always or your own words in that run asked for it, newest first.",
};
const EMPTY = { all: "Nothing yet.", messages: "No messages yet.", skill: "No skill changes yet.", memory: "No memory rewrites yet.", tools: "No tool changes yet.", grant: "Nothing ran on a standing permission yet." };
function feedKind() {
  const k = route().kind;
  return FEED_KINDS.some(([id]) => id === k) ? k : "all";
}
const kindHref = id => id === "all" ? "#/feed" : "#/feed/" + id;
export function feedNav() {
  const on = feedKind();
  const count = id => (S.feed || []).filter(m => id === "all" || kindOf(m) === id).length;
  return h("nav", { class: "nav sections", "aria-label": "Kinds of activity" },
    FEED_KINDS.map(([id, label]) => h("a", { href: kindHref(id), class: on === id ? "on" : "", ...(on === id ? { "aria-current": "page" } : {}) },
      h("span", {}, label), S.feed && count(id) ? h("span", { class: "n" }, String(count(id))) : null)));
}
export function feedView() {
  const kind = feedKind();
  const items = (S.feed || []).filter(m => kind === "all" || kindOf(m) === kind);
  const title = kind === "all" ? "Activity" : FEED_KINDS.find(([id]) => id === kind)[1];
  return withBar(barView({ title, line: h("span", {}, LINE[kind]) }), h("main", { class: "feed-page" },
    S.feedError ? h("div", { class: "error-line" }, "The activity did not load: " + S.feedError) : null,
    items.length ? h("div", { class: "list" }, items.map(feedItem))
      : S.feed ? h("div", { class: "empty" }, EMPTY[kind])
      : S.feedError ? null : h("div", { class: "empty" }, "Loading…")));
}
