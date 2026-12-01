// The Approvals page: one row per kind of card, and what counts as waiting on you.

import { S } from "./state.js";
import { disclose, h } from "./dom.js";
import { runLink, scrollPage } from "./router.js";
import { api } from "./net.js";
import { ago, clock, time } from "./time.js";
import { avatar, who } from "./people.js";
import { plural } from "./status.js";
import { md } from "./markdown.js";
import { soon } from "./data.js";
import { barView, withBar } from "./widgets.js";
import { addFromCard, addGitFromCard, secretField } from "./apps.js";
import { rerender as render } from "./late.js";

// What woke it, as a card shows the owner. An answer on a question or form keeps its words as encoded data (the model reads that line). The persona wrote both the
// question and the button's words, so the card draws each as its own labelled, quoted element and builds no sentence from them: a question that holds closing
// quotes stays inside its own box. Any other quote is shown as it is.
export function surfaceWords(o) {
  const data = o.via === "surface" ? /quoted as data: (\{.*\})$/s.exec(o.quote || "") : null;
  if (data) {
    try {
      const d = JSON.parse(data[1]);
      // Every run of whitespace is one space, so a line break in an older surface file cannot lay out a label of the card inside the quoted block.
      const flat = x => x.replace(/\s+/g, " ").trim();
      if (typeof d.asked === "string" && typeof d.pressed === "string") return { asked: flat(d.asked), pressed: flat(d.pressed) };
    } catch { /* shown as it is */ }
  }
  return null;
}
export function wokeView(o, persona) {
  const w = surfaceWords(o);
  if (!w) return h("pre", {}, o.quote);
  return h("div", { class: "origin" },
    h("div", { class: "origin-label" }, who(persona) + " asked:"),
    h("blockquote", { class: "origin-words" }, w.asked),
    h("div", { class: "origin-label" }, "You pressed:"),
    h("blockquote", { class: "origin-words" }, w.pressed));
}

// ---- approvals ----
// A delete proposal: who asks to delete which persona, why, the warnings, what goes to the
// archive (read from its files when the list loaded), and the persona.md that goes. Approving
// sends the hash of that persona.md.
function deleteRow(a, answer) {
  const l = a.loses || {};
  const last = S.runs.find(r => r.persona === a.target);
  const senders = a.requested_by || [];
  const goes = [
    h("div", {}, "memory.md, " + plural(l.memory_lines || 0, "line")),
    ...(l.own_schedules || []).map(sc => h("div", {}, "its schedule ", h("span", { class: "mono" }, sc.id), ", " + sc.what + ": ",
      h("span", { class: "muted" }, sc.note))),
    l.alex_schedules ? h("div", {}, plural(l.alex_schedules, "schedule") + " of yours in persona.md") : null,
    h("div", {}, plural(l.inbox_waiting || 0, "message") + " waiting unread"),
  ];
  return h("section", { class: "prop" },
    h("div", { class: "title" }, avatar(a.persona), h("span", {}, who(a.persona) + " wants to ", h("span", { class: "verb" }, "delete"), " " + who(a.target))),
    h("div", { class: "facts" },
      h("span", {}, "asked ", time(a.asked_at)),
      h("span", {}, senders.length ? "requested by " + senders.map(who).join(", ") : "no message asked for it"),
      last ? h("a", { class: "link", href: runLink(last.id, last.started) }, who(a.target) + " last ran " + ago(last.started)) : null),
    md(a.reason, "reason"),
    (a.warnings || []).map(w => h("div", { class: "error-line" }, w)),
    a.approved ? h("div", { class: "error-line" }, "Approved. " + who(a.target) + " is deleted when its current run ends.")
      : a.running ? h("div", { class: "error-line" }, who(a.target) + " is running now; approving deletes it when that run ends.") : null,
    h("h3", {}, "What goes"),
    h("div", { class: "goes" }, goes),
    h("p", { class: "muted", style: "font-size:14px" }, "Its folder moves to archive/personas/; nothing is erased."),
    disclose("base:" + a.id, "", "The persona.md that goes", h("pre", {}, a.base || "")),
    // An approved delete waits for the run to end; rejecting it still keeps the persona.
    a.approved ? h("div", { class: "actions" },
      h("button", { class: "btn", onclick: e => answer("reject", e) }, "Cancel, keep " + who(a.target)),
      h("a", { href: runLink(a.run, a.asked_at), class: "link" }, "See the run")) :
    h("div", { class: "actions" },
      h("button", { class: "btn danger", onclick: e => answer("once", e) }, "Delete " + who(a.target)),
      h("button", { class: "btn", onclick: e => answer("reject", e) }, "Keep it"),
      h("a", { href: runLink(a.run, a.asked_at), class: "link" }, "See the run")));
}

// A persona proposal: who asks for which file, why, the warnings, the diff line by line, and
// the whole new file. Approving sends the hash of the content shown here.
export function proposalRow(a) {
  const answer = async (decision, e) => {
    // Cancel in the reason prompt (null) rejects nothing; OK with no text rejects without one.
    const reason = decision === "reject" ? prompt("Reason to give " + who(a.persona) + " (optional)") : "";
    if (reason === null) return;
    e.currentTarget.disabled = true;
    const message = reason || undefined;
    const body = { decision, message, hash: decision === "once" ? a.hash : undefined };
    try { await api("/api/approvals/" + encodeURIComponent(a.id), { method: "POST", body: JSON.stringify(body) }); S.flash = ""; }
    catch (err) { S.flash = "Could not answer " + who(a.persona) + "’s proposal for " + who(a.target) + ": " + err.message; }
    soon("approvals", "status", "personas");
  };
  if (a.action === "delete") return deleteRow(a, answer);
  const lineClass = l => l.startsWith("+") ? "a" : l.startsWith("-") ? "d" : l.startsWith("@@") ? "h" : "";
  const senders = a.requested_by || [];
  return h("section", { class: "prop" },
    h("div", { class: "title" }, avatar(a.persona), h("span", {}, who(a.persona) + " wants to " + (a.new ? "create " + a.target : "change " + who(a.target) + "’s persona"))),
    h("div", { class: "facts" },
      h("span", {}, "asked ", time(a.asked_at)),
      h("span", {}, senders.length ? "requested by " + senders.map(who).join(", ") : "no message asked for it"),
      h("span", { class: "mono" }, h("span", { class: "ok" }, "+" + a.additions), " ", h("span", { class: "accent" }, "−" + a.deletions)),
      h("span", { class: "mono" }, a.resources[0])),
    md(a.reason, "reason"),
    (a.warnings || []).map(w => h("div", { class: "error-line" }, w)),
    h("div", { class: "diff", role: "figure", "aria-label": "Changes" },
      (a.diff || "").replace(/\n$/, "").split("\n").map(l => h("span", { class: lineClass(l) }, l))),
    disclose("content:" + a.id, "", "The whole new file", h("pre", {}, a.content)),
    h("div", { class: "actions" },
      h("button", { class: "btn primary", onclick: e => answer("once", e) }, "Approve"),
      h("button", { class: "btn", onclick: e => answer("reject", e) }, "Reject"),
      h("a", { href: runLink(a.run, a.asked_at), class: "link" }, "See the run")));
}

// "Always allow" on a card: which of the call's arguments must keep the value they have here. Every one is kept until he frees it, so a grant is
// never wider than he chose. What is ticked lives in S.always, so a re-render while he decides keeps it.
// A freed argument can still refuse values: "but never TRASH, SPAM". Gmail's label lists start with those two filled in.
const NEVER_FIRST = k => /labelids$/i.test(k) ? "TRASH, SPAM" : "";
const neverOf = (st, k) => (st.never[k] ?? NEVER_FIRST(k)).split(",").map(x => x.trim()).filter(Boolean).slice(0, 20);
export function alwaysBody(a) {
  const st = S.always[a.id];
  if (!st || !st.on) return undefined;
  const keys = Object.keys(a.args || {});
  const deny = Object.fromEntries(st.free.filter(k => keys.includes(k)).map(k => [k, neverOf(st, k)]).filter(([, v]) => v.length));
  return { keys: keys.filter(k => !st.free.includes(k)), ...(Object.keys(deny).length ? { deny } : {}) };
}

function alwaysView(a) {
  const st = S.always[a.id] || (S.always[a.id] = { on: false, free: [], never: {} });
  const keys = Object.keys(a.args || {});
  const toggle = h("label", { class: "check" },
    h("input", { type: "checkbox", checked: st.on, onchange: e => { st.on = e.currentTarget.checked; render(); } }),
    " Always allow " + who(a.persona) + " this call, without asking");
  if (!st.on) return h("div", { class: "always" }, toggle);
  const short = v => { const t = JSON.stringify(v); return t.length > 80 ? t.slice(0, 77) + "…" : t; };
  return h("div", { class: "always" }, toggle,
    h("p", { class: "muted" }, "Ticked arguments must have exactly this value; untick the ones that may change from call to call, and name any values an unticked one may never hold. It also runs in runs you did not start and after it read outside text, never after it opened a web page, and at most " + GRANT_HOUR + " times an hour. You can revoke it under Allowed without asking, on this page."),
    keys.length ? h("ul", { class: "pins" }, keys.map(k => h("li", {}, h("label", { class: "check" },
      h("input", { type: "checkbox", checked: !st.free.includes(k), onchange: e => { st.free = e.currentTarget.checked ? st.free.filter(x => x !== k) : [...st.free, k]; render(); } }),
      " ", h("span", { class: "mono" }, k), " = ", h("span", { class: "mono" }, short(a.args[k]))),
      st.free.includes(k) ? h("label", { class: "never" }, "but never ",
        h("input", { type: "text", class: "mono", value: st.never[k] ?? NEVER_FIRST(k), placeholder: "values, comma-separated", "aria-label": "Values " + k + " may never hold", oninput: e => { st.never[k] = e.currentTarget.value; } })) : null))) : h("p", { class: "muted" }, "This call takes no arguments."));
}

// How often a grant runs in an hour before asking again: the server's GRANT_PER_HOUR.
const GRANT_HOUR = 30;

// The standing grants: what runs without asking, and Revoke.
export function grantsView() {
  if (!S.grants.length) return null;
  const revoke = async (g, e) => {
    e.currentTarget.disabled = true;
    try { await api("/api/grants/" + encodeURIComponent(g.id), { method: "DELETE" }); S.flash = ""; }
    catch (err) { S.flash = "Could not revoke: " + err.message; }
    soon("grants");
  };
  return h("section", { class: "prop grants" },
    h("h3", {}, "Allowed without asking"),
    h("ul", {}, S.grants.map(g => h("li", {},
      avatar(g.persona), " ", who(g.persona), " may ", g.via === "connection" ? "call " : "run ", h("span", { class: "mono" }, g.server + "/" + g.tool),
      g.pinned.length ? [" when ", g.pinned.map((p, i) => [i ? ", " : "", h("span", { class: "mono" }, p.key + " = " + p.value)])] : " with any arguments",
      (g.deny || []).length ? g.deny.map(d => [", and ", h("span", { class: "mono" }, d.key), " never holds ", h("span", { class: "mono" }, d.values.join(", "))]) : null,
      h("span", { class: "muted" }, " · " + (g.uses_today ? plural(g.uses_today, "use") + " today" : "not used today")),
      " ", h("button", { class: "btn", onclick: e => revoke(g, e) }, "Revoke")))));
}

// A memory note a run could not write itself (src/notes.ts): the exact line, what the run had read, who asked. Keep appends it to memory.md.
const NOTE_WHY = {
  browsed: n => n + " had opened a web page in that run.",
  tainted: n => n + " had read text from outside in that run.",
  untrusted: () => "You did not start that run alone."
};
// The held notes whose "from now on" box is ticked, by card id: kept across renders.
const noteAlways = {};
export function noteRow(a) {
  const answer = async (decision, e) => {
    e.currentTarget.disabled = true;
    try { await api("/api/approvals/" + encodeURIComponent(a.id), { method: "POST", body: JSON.stringify({ decision, hash: decision === "once" ? a.hash : undefined, ...(decision === "once" && noteAlways[a.id] ? { always: true } : {}) }) }); S.flash = ""; }
    catch (err) { S.flash = "Could not answer " + who(a.persona) + "’s note: " + err.message; }
    soon("approvals", "status", "personas");
  };
  const o = a.origin;
  return h("section", { class: "prop" },
    h("div", { class: "title" }, avatar(a.persona), h("span", {}, who(a.persona) + " wants to remember")),
    h("div", { class: "facts" },
      h("span", {}, "asked ", time(a.asked_at)),
      h("span", {}, a.asked),
      h("span", {}, (NOTE_WHY[a.why] || NOTE_WHY.untrusted)(who(a.persona)))),
    h("pre", {}, a.line),
    o.via === "hand" || o.via === "none" ? null : disclose("note-" + a.id, "", "What started that run", wokeView(o, a.persona)),
    a.why === "browsed" ? null : h("label", { class: "check" }, h("input", { type: "checkbox", checked: !!noteAlways[a.id], onchange: e => { noteAlways[a.id] = e.target.checked; } }),
      " Keep " + who(a.persona) + "’s notes from now on without asking"),
    h("div", { class: "actions" },
      h("button", { class: "btn primary", onclick: e => answer("once", e) }, "Keep"),
      h("button", { class: "btn", onclick: e => answer("reject", e) }, "Drop"),
      a.run ? h("a", { href: runLink(a.run, a.asked_at), class: "link" }, "See the run") : null));
}

// A gated MCP call: who wants what, on whose request, the exact arguments, and for a workflow what it is.
function mcpRow(a) {
  const answer = async (decision, e) => {
    const reason = decision === "reject" ? prompt("Reason to give " + who(a.persona) + " (optional)") : "";
    if (reason === null) return;
    e.currentTarget.disabled = true;
    const always = decision === "once" ? alwaysBody(a) : undefined;
    const body = { decision, message: reason || undefined, hash: decision === "once" ? a.hash : undefined, unknown: decision === "once" && a.unknown ? true : undefined, always };
    try { await api("/api/approvals/" + encodeURIComponent(a.id), { method: "POST", body: JSON.stringify(body) }); S.flash = ""; delete S.always[a.id]; }
    catch (err) { S.flash = "Could not answer " + who(a.persona) + "’s call: " + err.message; }
    soon("approvals", "status", "personas");
  };
  const d = a.details, o = a.origin;
  const quoted = o.via === "schedule" ? "What the schedule said" : o.inherited ? "The earlier request this comes from" : o.senders ? "What they wrote" : o.from === "bots" ? "What woke it" : "What " + who(o.from) + " wrote";
  return h("section", { class: "prop" },
    h("div", { class: "title" }, avatar(a.persona), h("span", {}, who(a.persona) + (a.via === "connection" ? " wants to call " : " wants to run "), h("span", { class: "mono" }, a.server + "/" + a.tool))),
    h("div", { class: "facts" },
      h("span", {}, "asked ", time(a.asked_at)),
      h("span", {}, a.asked),
      o.thread ? h("span", { class: "mono" }, o.thread) : null),
    a.request ? h("div", { class: "goes" }, h("div", {}, "Sends ", h("span", { class: "mono" }, a.request))) : null,
    d ? h("div", { class: "goes" },
      h("div", {}, "Workflow “" + d.name + "”, last changed ", time(d.updatedAt)),
      h("div", { class: "muted" }, d.nodes.length ? d.nodes.join(", ") : "no nodes listed")) : null,
    a.unknown ? h("div", { class: "error-line" }, "What this runs could not be read: " + a.unknown + ". Approving runs it without knowing what it does.") : null,
    h("h3", {}, "The arguments it runs with"),
    h("pre", {}, a.args_text),
    o.via === "hand" || o.via === "none" ? null : [h("h3", {}, quoted), wokeView(o, a.persona)],
    a.approved || a.unknown ? null : alwaysView(a),
    h("div", { class: "actions" },
      a.approved ? h("span", { class: "muted" }, "Approved, running.") : h("button", { class: "btn primary", onclick: e => answer("once", e) }, a.unknown ? "Run it without knowing" : S.always[a.id]?.on ? "Run it and always allow" : "Run it"),
      a.approved ? null : h("button", { class: "btn", onclick: e => answer("reject", e) }, "Refuse"),
      h("a", { href: runLink(a.run, a.asked_at), class: "link" }, "See the run")));
}

// A form a persona wants to send that Alex's words do not cover: exactly what the browser would send, every value, and who put it there.
// Every string on it comes from the page or the persona and is escaped by the server; it is drawn as text, never as Markdown.
// Times come from the server in the 24-hour form the notices use; a persona's name is a parameter of every sentence.
const BROWSER_LATER = {
  away: n => n + " did not wait: you were not in this run.",
  time: n => n + " had no time left to wait.",
  timeout: (n, a) => n + " waited until " + a.wait_at + ", then went on.",
  steer: n => "You wrote to " + n + " while it waited.",
  closed: () => "The browser closed while it waited.",
  stopped: () => "The run was stopped while it waited.",
  restart: n => "bots restarted while " + n + " waited; nothing was sent."
};
export function browserRow(a) {
  const name = who(a.persona);
  const answer = async (decision, e) => {
    const reason = decision === "reject" && a.state !== "allowed" ? prompt("Reason to give " + name + " (optional)") : "";
    if (reason === null) return;
    e.currentTarget.disabled = true;
    const body = { decision, message: reason || undefined, hash: decision === "once" ? a.hash : undefined, sends: decision === "once" ? a.sends : undefined };
    try { const out = await api("/api/approvals/" + encodeURIComponent(a.id), { method: "POST", body: JSON.stringify(body) }); S.flash = ""; S.note = (out && out.message) || ""; }
    catch (err) { S.flash = "Could not answer " + name + "’s form: " + err.message; }
    soon("approvals", "status", "personas");
  };
  const by = f => f.by === "persona" ? "typed by " + name : f.by === "chosen" ? "chosen by " + name : f.hidden ? "hidden, filled by the page" : "filled by the page";
  const sending = a.state === "pressing" || a.state === "live";
  const state = sending ? "Sending now."
    : a.state === "allowed" ? "Allowed until " + a.allowed_until + ". " + name + " sends it when it redoes the form."
    : a.state === "waiting" ? name + " waits for you until " + a.wait_at + ", then goes on without it."
    : BROWSER_LATER[a.why_later] ? BROWSER_LATER[a.why_later](name, a) : "";
  const click = a.click || null;
  const consequence = a.state === "allowed" || sending ? null
    : a.sendable === false ? name + " is gone or has no browser any more; this card cannot be sent."
    : a.state === "waiting" ? (click ? "Lets " + name + " take this step, once, now." : "Sends exactly this, once, now.")
    : name + " gets a message and does it again; if anything differs, you are asked again.";
  return h("section", { class: "prop" },
    h("div", { class: "title" }, avatar(a.persona), h("span", {}, name + (click ? " wants to take a step on " : " wants to send a form on "), h("span", { class: "mono" }, a.site))),
    h("div", { class: "facts" },
      h("span", {}, "asked ", time(a.asked_at)),
      a.asked_line ? h("span", {}, a.asked_line) : null),
    state ? h("p", { class: "reason" }, state) : null,
    a.older ? h("p", { class: "muted", style: "font-size:14px" }, "Asked " + a.asked_day + "; prices and dates may have changed.") : null,
    a.site_ascii ? h("div", { class: "error-line" }, "Lookalike letters: the address is " + a.site_ascii + ". Check it is the site you mean.") : null,
    click ? browserClickView(a, name, by) : [h("h3", {}, "What it sends, exactly"),
    h("div", { class: "goes" },
      h("div", {}, "Button “" + a.control.label + "”"),
      a.form.fields.map(f => h("div", {},
        h("span", { class: "muted" }, f.label + "  "),
        h("span", { class: "mono val" }, f.value === "" ? "(empty)" : f.value),
        f.shown != null && f.shown !== f.value ? h("span", { class: "muted" }, " (“" + f.shown + "”)") : null,
        h("span", { class: "mono" }, "  (" + f.name + ")"),
        h("span", { class: "muted" }, " · " + by(f)))),
      h("div", {}, "Goes to ", h("span", { class: "mono" }, a.form.to), " (" + a.form.method + ")"))],
    h("h3", {}, "Why you are asked"),
    h("p", { class: "reason" }, a.reason),
    a.words ? [h("h3", {}, "What you asked"), h("pre", {}, a.words)] : null,
    h("p", { class: "muted", style: "font-size:14px" }, "Labels come from the page. The site may already have what " + name + " typed."),
    consequence ? h("p", { class: "muted", style: "font-size:14px" }, consequence) : null,
    h("div", { class: "actions" },
      sending ? null
        : a.state === "allowed" ? h("button", { class: "btn", onclick: e => answer("reject", e) }, "Cancel")
        : [a.sendable === false ? null : h("button", { class: "btn primary", onclick: e => answer("once", e) }, a.state === "waiting" ? (click ? "Allow now" : "Send now") : "Allow once"), h("button", { class: "btn", onclick: e => answer("reject", e) }, "Refuse")],
      h("a", { href: runLink(a.run, a.asked_at), class: "link" }, "See the run")));
}

// A step on a control the page's scripts handle: what it presses, where, and what the persona entered on the site. What goes out is the scripts' to choose, and the card says so.
function browserClickView(a, name, by) {
  const step = a.click.action === "select" ? "Choose “" + (a.click.option || "") + "” in “" + a.control.label + "”"
    : a.click.action === "press" ? "Press the key " + a.control.label
    : "Press “" + a.control.label + "”";
  return [
    h("h3", {}, "The step"),
    h("div", { class: "goes" },
      h("div", {}, step, h("span", { class: "muted" }, " (" + a.control.role + ")")),
      h("div", {}, "On ", h("span", { class: "mono" }, a.form.to)),
      a.form.fields.length ? [h("div", { class: "muted" }, "What " + name + " entered on " + a.site + ":"),
        a.form.fields.map(f => h("div", {},
          h("span", { class: "muted" }, f.label + "  "),
          h("span", { class: "mono val" }, f.value === "" ? "(empty)" : f.value),
          f.name ? h("span", { class: "mono" }, "  (" + f.name + ")") : null,
          h("span", { class: "muted" }, " · " + by(f))))] : h("div", { class: "muted" }, name + " entered nothing on " + a.site + ".")),
    h("p", { class: "reason" }, "The page’s own scripts decide what this sends, and bots cannot show it. Allow lets " + name + " take exactly this step once, with exactly these values; a form the page then sends may go to " + a.site + " only.")];
}

// A line a persona wants added to the profile every persona sees: the exact line, why, who asked and
// whether that can be trusted. Shown as plain text, never rendered, so nothing is hidden by Markdown.
function aboutRow(a) {
  const answer = async (decision, e) => {
    const reason = decision === "reject" ? prompt("Reason to give " + who(a.persona) + " (optional)") : "";
    if (reason === null) return;
    e.currentTarget.disabled = true;
    const body = { decision, message: reason || undefined, hash: decision === "once" ? a.hash : undefined };
    try { await api("/api/approvals/" + encodeURIComponent(a.id), { method: "POST", body: JSON.stringify(body) }); S.flash = ""; }
    catch (err) { S.flash = "Could not answer " + who(a.persona) + "’s line: " + err.message; }
    soon("approvals", "status", "personas");
  };
  const o = a.origin;
  const quoted = o.via === "schedule" ? "What the schedule said" : o.inherited ? "The earlier request this comes from" : o.senders ? "What they wrote" : o.from === "bots" ? "What woke it" : "What " + who(o.from) + " wrote";
  return h("section", { class: "prop" },
    h("div", { class: "title" }, avatar(a.persona), h("span", {}, who(a.persona) + " wants to add a line to ", h("a", { href: "#/settings/about" }, "About you"))),
    h("div", { class: "facts" },
      h("span", {}, "asked ", time(a.asked_at)),
      h("span", {}, a.asked)),
    a.untrusted ? h("div", { class: "error-line" }, a.untrusted) : null,
    h("h3", {}, "The exact line every persona would see"),
    h("pre", {}, a.line),
    h("h3", {}, "Why"),
    h("p", { class: "reason" }, a.reason),
    o.via === "hand" || o.via === "none" ? null : [h("h3", {}, quoted), wokeView(o, a.persona)],
    h("div", { class: "actions" },
      h("button", { class: "btn primary", onclick: e => answer("once", e) }, "Add it"),
      h("button", { class: "btn", onclick: e => answer("reject", e) }, "Refuse"),
      a.run ? h("a", { href: runLink(a.run, a.asked_at), class: "link" }, "See the run") : null));
}

// A persona asks to open a port of its workspace (a dev server) on this Mac. Approving serves it on a loopback address until the workspace stops.
function portRow(a) {
  const answer = async (decision, e) => {
    const reason = decision === "reject" ? prompt("Reason to give " + who(a.from) + " (optional)") : "";
    if (reason === null) return;
    e.currentTarget.disabled = true;
    try {
      const r = await api("/api/approvals/" + encodeURIComponent(a.id), { method: "POST", body: JSON.stringify({ decision, message: reason || undefined, hash: decision === "once" ? a.hash : undefined }) });
      S.flash = "";
      if (r && r.url) S.note = "Port " + a.port + " of " + who(a.from) + "’s workspace is at " + r.url;
    } catch (err) { S.flash = "Could not answer " + who(a.from) + "’s card: " + err.message; }
    soon("approvals", "status", "personas");
  };
  return h("section", { class: "prop" },
    h("div", { class: "title" }, avatar(a.from), h("span", {}, who(a.from) + " asks to open port ", h("b", {}, String(a.port)), " of its workspace on this Mac")),
    h("div", { class: "facts" }, h("span", {}, "asked ", time(a.asked_at))),
    h("h3", {}, "Why"),
    h("p", { class: "reason" }, a.why),
    h("p", { class: "muted" }, "Open serves that port on an address on this Mac only (127.0.0.1), until its workspace stops or you close it on its Setup page. Whatever runs there is the bot’s own code: open it in your browser like any site you do not know."),
    h("div", { class: "actions" },
      h("button", { class: "btn primary", onclick: e => answer("once", e) }, "Open it"),
      h("button", { class: "btn", onclick: e => answer("reject", e) }, "Refuse"),
      a.run ? h("a", { href: runLink(a.run, a.asked_at), class: "link" }, "See the run") : null));
}

// Admin asks to add an MCP server. Add does what the MCP & APIs tab's Add does, from this card, then approves it; nothing of a credential is on it.
function appCardRow(a) {
  const answer = async (decision, e) => {
    const reason = decision === "reject" ? prompt("Reason to give " + who(a.from) + " (optional)") : "";
    if (reason === null) return;
    e.currentTarget.disabled = true;
    if (decision === "once") {
      const out = await addFromCard(a);
      if (!out.ok) { S.flash = "Could not add " + a.name + ": " + out.msg; soon("approvals"); return; }
      S.note = out.msg ? a.name + " is added. " + out.msg : a.name + " is added.";
    }
    try { await api("/api/approvals/" + encodeURIComponent(a.id), { method: "POST", body: JSON.stringify({ decision, message: reason || undefined, hash: decision === "once" ? a.hash : undefined }) }); S.flash = ""; }
    catch (err) { S.flash = "Could not answer " + who(a.from) + "’s card: " + err.message; }
    soon("approvals", "status", "connections");
  };
  let host = a.url;
  try { host = new URL(a.url).host; } catch {}
  return h("section", { class: "prop" },
    h("div", { class: "title" }, avatar(a.from), h("span", {}, who(a.from) + " asks to add the MCP server ", h("b", {}, a.name))),
    h("div", { class: "facts" }, h("span", {}, "asked ", time(a.asked_at)), h("span", {}, host)),
    h("h3", {}, "Server"),
    h("p", {}, h("span", { class: "mono" }, a.url), a.description ? h("span", { class: "sub" }, a.description) : null),
    h("h3", {}, "Given to"),
    h("p", {}, a.give.length ? a.give.map(p => p.name).join(", ") : "No bot yet: you turn it on per bot on the MCP & APIs tab of Settings."),
    h("h3", {}, "Why"),
    h("p", { class: "reason" }, a.why),
    h("p", { class: "muted" }, "Add asks the server what sign-in it needs. Where it has one, bots registers itself and opens the provider's page for you to approve; a token is typed on the MCP & APIs tab of Settings. Tools that change something ask you first."),
    h("div", { class: "actions" },
      h("button", { class: "btn primary", onclick: e => answer("once", e) }, "Add it"),
      h("button", { class: "btn", onclick: e => answer("reject", e) }, "Refuse"),
      a.run ? h("a", { href: runLink(a.run, a.asked_at), class: "link" }, "See the run") : null));
}

// Admin asks to change settings. Stage it does what the Settings page's Save does, from this card (only from your own device), then the
// change waits on the Settings page for Apply and restart like any other; Refuse answers the card.
const settingWord = v => v === null || v === undefined ? "not set" : v === true ? "yes" : v === false ? "no" : String(v);
function settingsCardRow(a) {
  const stageIt = async (btn, confirm) => {
    btn.disabled = true;
    try {
      await api("/api/settings/card", { method: "POST", body: JSON.stringify({ id: a.id, hash: a.hash, ...(confirm ? { confirm: true } : {}) }) });
      S.flash = ""; S.note = "Staged. It waits on the Settings page until you apply it with a restart.";
    } catch (err) {
      if (err.data && err.data.needs_confirm && !confirm) {
        if (window.confirm("This removes a line of bots.yaml that has a comment on it: " + (err.data.comments_lost || []).join(" ") + "\nStage it anyway?")) return stageIt(btn, true);
      } else S.flash = "Could not stage " + who(a.from) + "’s card: " + err.message;
    }
    soon("approvals", "status");
  };
  const refuse = async e => {
    const reason = prompt("Reason to give " + who(a.from) + " (optional)");
    if (reason === null) return;
    e.currentTarget.disabled = true;
    try { await api("/api/approvals/" + encodeURIComponent(a.id), { method: "POST", body: JSON.stringify({ decision: "reject", message: reason || undefined }) }); S.flash = ""; }
    catch (err) { S.flash = "Could not answer " + who(a.from) + "’s card: " + err.message; }
    soon("approvals", "status");
  };
  return h("section", { class: "prop" },
    h("div", { class: "title" }, avatar(a.from), h("span", {}, who(a.from) + " asks to change ", h("b", {}, a.lines.length === 1 ? a.lines[0].label : a.lines.length + " settings"))),
    h("div", { class: "facts" }, h("span", {}, "asked ", time(a.asked_at))),
    h("h3", {}, "The change"),
    h("ul", {}, a.lines.map(l => h("li", {}, h("b", {}, l.label + ":"), " ", h("span", { class: "mono" }, settingWord(l.from)), " → ", h("span", { class: "mono" }, settingWord(l.to))))),
    a.warnings.map(w => h("div", { class: "error-line" }, w)),
    h("h3", {}, "Why"),
    h("p", { class: "reason" }, a.why),
    h("p", { class: "muted" }, "Stage it puts the change on the Settings page, as your own Save there would; nothing runs differently until you apply it there with a restart. It works from this computer or your own devices on your tailnet."),
    h("div", { class: "actions" },
      h("button", { class: "btn primary", onclick: e => stageIt(e.currentTarget, false) }, "Stage it"),
      h("button", { class: "btn", onclick: refuse }, "Refuse"),
      h("a", { href: "#/settings", class: "link" }, "Open Settings"),
      a.run ? h("a", { href: runLink(a.run, a.asked_at), class: "link" }, "See the run") : null));
}

// Admin asks for a git connection a shell can use. The card shows what a shell could reach; Add writes it and stores the token typed here.
function gitCardRow(a) {
  const field = secretField("Token for " + a.name, "git-card:" + a.id);
  const answer = async (decision, e) => {
    const reason = decision === "reject" ? prompt("Reason to give " + who(a.from) + " (optional)") : "";
    if (reason === null) return;
    e.currentTarget.disabled = true;
    if (decision === "once") {
      const out = await addGitFromCard(a, field);
      if (!out.ok) { S.flash = "Could not add " + a.name + ": " + out.msg; soon("approvals"); return; }
      S.note = a.name + " is added and its token is stored.";
    }
    try { await api("/api/approvals/" + encodeURIComponent(a.id), { method: "POST", body: JSON.stringify({ decision, message: reason || undefined, hash: decision === "once" ? a.hash : undefined }) }); S.flash = ""; }
    catch (err) { S.flash = "Could not answer " + who(a.from) + "’s card: " + err.message; }
    soon("approvals", "status", "connections");
  };
  return h("section", { class: "prop" },
    h("div", { class: "title" }, avatar(a.from), h("span", {}, who(a.from) + " asks for the git connection ", h("b", {}, a.name))),
    h("div", { class: "facts" }, h("span", {}, "asked ", time(a.asked_at)), h("span", {}, "github.com")),
    h("h3", {}, "What a shell could reach"),
    h("p", {}, h("span", { class: "mono" }, a.url)),
    h("p", {}, a.reach[0].toUpperCase() + a.reach.slice(1) + "."),
    h("h3", {}, "What it is for"),
    h("p", {}, a.description),
    h("h3", {}, "Why"),
    h("p", { class: "reason" }, a.why),
    h("h3", {}, "Token"),
    h("p", {}, field, h("span", { class: "sub" }, "A GitHub fine-grained token with Contents read and write, limited to the repositories it is for: the token is what decides which ones a push can reach. It goes to this Mac's Keychain; no bot sees it.")),
    h("p", { class: "muted" }, "Adding it gives no bot anything yet: Admin proposes the bots that get it on a card of its own."),
    h("div", { class: "actions" },
      h("button", { class: "btn primary", onclick: e => answer("once", e) }, "Add it"),
      h("button", { class: "btn", onclick: e => answer("reject", e) }, "Refuse"),
      a.run ? h("a", { href: runLink(a.run, a.asked_at), class: "link" }, "See the run") : null));
}

// A script a persona asks to install, as the program it would be. Everything here is what Alex approves, down to the
// script itself, in full, above the buttons: Approve is enabled only after the end of the script has been on screen.
// Approving posts the hash of the card this row was built from.
function scriptRow(a) {
  // A stale card is dismissed without a reason: the persona hears it went stale, not that it was refused.
  const answer = async (decision, e) => {
    const reason = decision === "reject" && !a.stale ? prompt("Reason to give " + who(a.persona) + " (optional)") : "";
    if (reason === null) return;
    e.currentTarget.disabled = true;
    const body = { decision, message: reason || undefined, hash: decision === "once" ? a.hash : undefined };
    S.note = "";
    try {
      const out = await api("/api/approvals/" + encodeURIComponent(a.id), { method: "POST", body: JSON.stringify(body) });
      S.flash = "";
      // From the server's answer, not the page's: the card may have gone stale between the two.
      S.note = decision === "once" ? "Installed scripts/" + a.name + (a.job ? " and added job " + a.job.id + "." : ".") + (out.note ? " " + out.note + "." : "") : out.stale ? "The card for " + a.name + " was out of date; " + who(a.persona) + " is told it went stale." : "Refused " + a.name + "; " + who(a.persona) + " is told.";
    }
    catch (err) { S.flash = "Could not answer " + who(a.persona) + "’s script " + a.name + ": " + err.message; }
    // Back to the top, where the outcome shows: the next card must not land, already scrolled to its end, under the pointer.
    scrollPage(0);
    soon("approvals", "status", "personas");
  };
  const o = a.origin;
  const verb = a.job_only ? "add a job for" : a.new ? "install" : "replace";
  const quoted = o.via === "schedule" ? "What the schedule said" : o.inherited ? "The earlier request this comes from" : o.senders ? "What they wrote" : o.from === "bots" ? "What woke it" : "What " + who(o.from) + " wrote";
  const lines = a.content.replace(/\n$/, "").split("\n");
  const seen = S.scriptSeen[a.id] === a.hash;
  const approve = h("button", { class: "btn primary", disabled: !seen, onclick: e => answer("once", e) }, a.job_only ? "Add the job" : (a.new ? "Install" : "Replace") + (a.job ? " and schedule" : " it"));
  const hint = h("span", { class: "muted" }, seen ? "" : "Read to the end of the script to approve.");
  const end = h("div", { "aria-hidden": "true" });
  if (!seen && !a.stale) {
    const io = new IntersectionObserver(es => {
      if (!es.some(e => e.isIntersecting)) return;
      S.scriptSeen[a.id] = a.hash;
      approve.disabled = false;
      hint.textContent = "";
      io.disconnect();
    });
    io.observe(end);
  }
  const lineClass = l => l.startsWith("+") ? "a" : l.startsWith("-") ? "d" : l.startsWith("@@") ? "h" : "";
  return h("section", { class: "prop" },
    h("div", { class: "title" }, avatar(a.persona), h("span", {}, who(a.persona) + " wants to ", h("span", { class: "verb" }, verb), " script ", h("span", { class: "mono" }, a.name))),
    h("div", { class: "facts" },
      h("span", {}, "asked ", time(a.asked_at)),
      h("span", {}, a.asked),
      o.thread ? h("span", { class: "mono" }, o.thread) : null),
    h("div", { class: "error-line" }, "This runs as you, with no sandbox. It can read and change your files, including the token that approves these cards."),
    a.untrusted ? h("div", { class: "error-line" }, "This run was untrusted: you did not start it. Read every line as if an attacker wrote it.")
      : h("p", { class: "muted", style: "font-size:14px" }, a.continuous ? "You started this run, but its conversation carries earlier text it may have read from others. Read every line as if an attacker wrote it." : "You started this run, but it may have read text from the web, files or other personas. Read every line as if an attacker wrote it."),
    a.not_executable_now ? h("p", { class: "muted", style: "font-size:14px" }, "scripts/" + a.name + " is not executable now; approving makes it executable.") : null,
    a.stale ? h("div", { class: "error-line" }, "Out of date: " + a.stale + ". Dismiss it; " + who(a.persona) + " can propose again.") : null,
    a.job ? [h("h3", {}, "The job it adds to " + who(a.persona)),
      h("div", { class: "goes" },
        h("div", {}, "Job ", h("span", { class: "mono" }, a.job.id), " on cron ", h("span", { class: "mono" }, a.job.cron)),
        h("div", {}, a.job.next_run ? ["Next run ", time(a.job.next_run)] : "No next run"),
        h("div", {}, "Output goes to " + who(a.job.to)),
        h("div", {}, "Timeout " + a.job.timeout))] : null,
    a.jobs_using.length ? [h("h3", {}, "Jobs that already name this script, and would run this text"),
      h("div", { class: "goes" }, a.jobs_using.map(j => h("div", {}, who(j.persona) + ", job ", h("span", { class: "mono" }, j.job), ", cron ", h("span", { class: "mono" }, j.cron))))] : null,
    a.mentioned_by.length ? [h("h3", {}, "Other scripts that name it, and may load or run this text"),
      h("div", { class: "goes" }, a.mentioned_by.map(n => h("div", { class: "mono" }, "scripts/" + n)))] : null,
    !a.job && !a.jobs_using.length && !a.mentioned_by.length ? h("p", { class: "muted", style: "font-size:14px" }, "No job runs it yet: it only runs once a job names it.") : null,
    a.new ? null : [h("h3", {}, "What changes in scripts/" + a.name),
      h("div", { class: "diff", role: "figure", "aria-label": "Changes" }, a.diff ? a.diff.replace(/\n$/, "").split("\n").map(l => h("span", { class: lineClass(l) }, l)) : h("span", {}, "No change to the text."))],
    h("h3", {}, a.new ? "The script" : "The whole new script"),
    h("div", { class: "script", role: "figure", "aria-label": "The script" }, lines.map(l => h("span", {}, l))),
    end,
    h("div", { class: "script-sum" }, plural(a.lines, "line") + ", " + plural(a.bytes, "byte") + " · sha256 " + a.sha256),
    h("h3", {}, "Why " + who(a.persona) + " says it needs this"),
    h("p", { class: "reason" }, a.why),
    o.via === "hand" || o.via === "none" ? null : [h("h3", {}, quoted), wokeView(o, a.persona)],
    h("div", { class: "actions" },
      a.approved ? h("span", { class: "muted" }, "Approved, finishing.") : a.stale ? null : approve,
      a.approved ? null : h("button", { class: "btn", onclick: e => answer("reject", e) }, a.stale ? "Dismiss" : "Refuse"),
      a.approved || a.stale ? null : hint,
      h("a", { href: runLink(a.run, a.asked_at), class: "link" }, "See the run")));
}

// A limit a persona hit: a pause has one answer, and it ends by itself.
function limitRow(a) {
  const answer = async (decision, e) => {
    e.currentTarget.disabled = true;
    try { await api("/api/approvals/" + encodeURIComponent(a.id), { method: "POST", body: JSON.stringify({ decision }) }); S.flash = ""; }
    catch (err) { S.flash = "Could not answer for " + who(a.persona) + ": " + err.message; }
    soon("approvals", "status", "personas");
  };
  if (a.limit === "continue") return h("section", { class: "prop" },
    h("div", { class: "title" }, avatar(a.persona), h("span", {}, who(a.persona) + (a.stopped === "timeout" ? " ran out of time" : " used all its tool rounds"))),
    h("div", { class: "facts" },
      h("span", {}, "stopped ", time(a.asked_at)),
      a.attempt > 1 ? h("span", {}, "attempt " + a.attempt) : null),
    a.origin_line ? h("p", { class: "reason clamp c2" }, a.origin_line) : null,
    a.summary ? h("p", { class: "muted clamp c2", style: "font-size:14px" }, a.summary) : null,
    h("p", { class: "reason" }, a.picks_up ? "Picks up where it stopped." : "Starts over; " + plural(a.tool_calls, "tool call") + " already ran."),
    a.asks_for_gated ? h("p", { class: "muted", style: "font-size:14px" }, "Calls that change things still ask you on a card.") : null,
    h("div", { class: "actions" },
      a.approved ? h("span", { class: "muted" }, "Continuing.") : h("button", { class: "btn primary", onclick: e => answer("once", e) }, "Continue"),
      a.approved ? null : h("button", { class: "btn", onclick: e => answer("reject", e) }, "Dismiss"),
      h("a", { href: runLink(a.run, a.run_started), class: "link" }, "See the run")));
  return h("section", { class: "prop" },
    h("div", { class: "title" }, avatar(a.persona), h("span", {}, who(a.persona) + " hit its run limit")),
    h("div", { class: "facts" },
      h("span", {}, "asked ", time(a.asked_at)),
      h("span", {}, plural(a.runs, "run") + " in the last hour")),
    h("p", { class: "reason" }, "Paused until " + clock(new Date(a.until)) + ", resumes by itself."),
    h("p", { class: "muted", style: "font-size:14px" }, "Messages from other personas wait in its inbox. Yours still start runs."),
    h("div", { class: "actions" },
      h("button", { class: "btn primary", onclick: e => answer("once", e) }, "Keep going")));
}

// One line for the home page's list: what the approval is.
// A browser card he already sent waits for a persona, not for him; he can still take it back on the Approvals page.
export function needsApproval(a) { return !(a.kind === "browser" && a.state !== "waiting" && a.state !== "later"); }

export function approvalLine(a) {
  if (a.kind === "about") return "Add a line to About you";
  if (a.kind === "app") return "Add the MCP server " + a.name;
  if (a.kind === "settings") return "Change " + (a.lines.length > 2 ? a.lines.length + " settings" : a.lines.map(l => l.label).join(", "));
  if (a.kind === "git") return "Add the git connection " + a.name;
  if (a.kind === "mcp") return "Run " + a.server + "/" + a.tool;
  if (a.kind === "note") return "Keep a note for " + who(a.persona);
  if (a.kind === "browser") return (a.state === "waiting" ? "Waiting for you until " + a.wait_at + ": " + (a.click ? "a step on " : "a form on ") : a.click ? "Allow a step on " : "Send a form on ") + a.site;
  if (a.kind === "script") return (a.stale ? "Out of date: " : "") + (a.job_only ? "Add a job for" : a.new ? "Install" : "Replace") + " script " + a.name;
  if (a.kind === "limit") return a.limit === "continue" ? "Continue a run that stopped" : "Paused until " + clock(new Date(a.until));
  return a.action === "delete" ? "Delete " + who(a.target) : a.new ? "Create " + a.target : "Change " + who(a.target) + "’s persona";
}

// One card, whatever its kind.
function cardRow(a) {
  return a.kind === "mcp" ? mcpRow(a) : a.kind === "browser" ? browserRow(a) : a.kind === "script" ? scriptRow(a) : a.kind === "limit" ? limitRow(a) : a.kind === "about" ? aboutRow(a) : a.kind === "app" ? appCardRow(a) : a.kind === "git" ? gitCardRow(a) : a.kind === "settings" ? settingsCardRow(a) : a.kind === "port" ? portRow(a) : a.kind === "note" ? noteRow(a) : proposalRow(a);
}

// A card folded to one line (who, what, when) until it is opened: some are long (a diff, a form, a script). A browser card whose run waits for
// the answer now is drawn open, since it has minutes. What is open stays open across renders, on the Approvals page and in the chat alike.
// A few words of what the card is about, so two cards of one kind tell apart while folded: the note, the call's arguments, the reason given.
function cardHint(a) {
  const t = a.kind === "note" || a.kind === "about" ? a.line : a.kind === "mcp" ? a.args_text : a.kind === "limit" ? a.summary : a.kind === "settings" ? a.why : a.reason;
  const one = String(t || "").replace(/\s+/g, " ").trim();
  return one.length > 120 ? one.slice(0, 119) + "…" : one;
}

export function cardView(a, opts = {}) {
  if (a.kind === "browser" && a.state === "waiting") return cardRow(a);
  const hint = cardHint(a);
  const line = h("span", { class: "card-line" },
    a.persona && !opts.inChat ? avatar(a.persona) : null,
    h("span", { class: "card-what" },
      h("span", {}, (a.persona && !opts.inChat ? who(a.persona) + ": " : "") + approvalLine(a)),
      hint ? h("span", { class: "card-hint" }, hint) : null),
    a.asked_at ? h("span", { class: "card-when" }, time(a.asked_at)) : null);
  return disclose("card:" + a.id, "card-fold", line, cardRow(a));
}

export function approvalsView() {
  return withBar(barView({ title: "Approvals", line: h("span", {}, S.approvals.length
    ? "Personas propose changes and ask to run tools that act on real systems; nothing happens until you approve."
    : "Nothing waits on you.") }), h("main", {},
    S.flash ? h("div", { class: "error-line" }, S.flash) : null,
    S.note ? h("p", { class: "muted", style: "font-size:14px" }, S.note) : null,
    S.approvals.map(cardView),
    grantsView()));
}
