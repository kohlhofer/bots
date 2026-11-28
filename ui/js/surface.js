// A question with buttons or a form a persona made, drawn in its chat from the A2UI v1.0 message the server stored, and the owner's answer.

import { rerender as render } from "./late.js";
import { h } from "./dom.js";
import { hue, who } from "./people.js";
import { time } from "./time.js";
import { api } from "./net.js";
import { md } from "./markdown.js";
import { soon } from "./data.js";

// What the person typed and has not sent, by surface id: {values, errors, busy, note, hold}, where hold is a press waiting out its Undo. The page rebuilds its DOM on every render, so the typing lives here.
const sfDraft = new Map();
// For tests: nothing typed.
export function resetForTest() { sfDraft.clear(); }

const SF_CAPS = { depth: 12, nodes: 200 };
const SF_NUMBER = /^-?\d{1,15}(\.\d{1,6})?$/;
const SF_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
// A web address: the server refuses one in a surface, so this only holds if a file was changed by hand.
const SF_URLISH = /[a-z][a-z0-9+.-]*:\/\/|\bwww\./i;

// ---- what is said aloud: two regions that stay, outside the root every render rebuilds, so a screen reader hears a change of their words ----
function sfRegion(urgent) {
  const id = urgent ? "sf-live-alert" : "sf-live-status";
  let el = document.getElementById(id);
  if (!el) { el = h("div", { id, class: "sr-only", role: urgent ? "alert" : "status" }); document.body.append(el); }
  return el;
}
// Progress and the answer are polite; a refusal is an alert. Cleared first, so the same words said twice are heard twice.
// What the other region said before is over, so it is not left to be found by a reader that walks the page.
function sfSay(text, urgent) { sfRegion(!urgent).textContent = ""; const el = sfRegion(urgent); el.textContent = ""; el.textContent = text; }
const sfFocus = id => { const el = document.getElementById(id); if (el) el.focus(); };

// ---- the message, read: components by id, the inputs in order, and the defaults of the data model ----
function sfModel(view) {
  const cs = view && view.a2ui && view.a2ui.createSurface;
  if (!cs || !Array.isArray(cs.components)) return null;
  const byId = new Map();
  for (const c of cs.components) if (c && typeof c === "object" && typeof c.id === "string") byId.set(c.id, c);
  if (!byId.has("root")) return null;
  return { byId, dm: cs.dataModel && typeof cs.dataModel === "object" ? cs.dataModel : {} };
}
const sfKey = ptr => String(ptr).replace(/^\//, "");
const sfText = (model, id) => { const c = model.byId.get(id); return c && typeof c.text === "string" ? c.text : ""; };
const sfRequired = c => (c["@checks"] || []).some(k => k && k.condition && k.condition["@call"] === "required");
const sfInput = c => ({
  id: c.id, key: sfKey(c.value && c.value["@path"]), label: String(c.label || ""), required: sfRequired(c),
  type: c.component === "ChoicePicker" ? "choice" : c.component === "DateTimeInput" ? "date" : c.variant === "number" ? "number" : "text",
  options: c.component === "ChoicePicker" && Array.isArray(c.options) ? c.options : [],
});
// The inputs of a surface, in the order of the message.
export function sfInputs(view) {
  const model = sfModel(view);
  if (!model) return [];
  return [...model.byId.values()].filter(c => c.component === "TextField" || c.component === "DateTimeInput" || c.component === "ChoicePicker").map(sfInput);
}
// What each input holds before anyone touches it, by input id.
export function sfDefaults(view) {
  const out = {};
  for (const i of sfInputs(view)) out[i.id] = i.type === "choice" ? [] : "";
  return out;
}
// A keypad in a comma-decimal locale offers only a comma: one of them and no point is a decimal comma, read as a point (the server does the same).
const sfPoint = v => /^-?\d+,\d+$/.test(v) ? v.replace(",", ".") : v;
// Only the values that differ from the default: what is sent. The rest keep the default on the server.
export function sfChanged(view, values) {
  const out = {}, base = sfDefaults(view), numbers = new Set(sfInputs(view).filter(i => i.type === "number").map(i => i.id));
  for (const [id, v] of Object.entries(values || {})) {
    if (!(id in base)) continue;
    if (Array.isArray(v) ? v.length : v !== base[id]) out[id] = numbers.has(id) ? sfPoint(v) : v;
  }
  return out;
}
// What the server would refuse, said first: {input id: words}. The server checks again.
export function sfProblems(view, values) {
  const out = {};
  for (const i of sfInputs(view)) {
    const v = (values || {})[i.id] ?? (i.type === "choice" ? [] : "");
    const empty = Array.isArray(v) ? v.length === 0 : String(v).trim() === "";
    if (empty) { if (i.required) out[i.id] = i.type === "choice" ? "Pick one." : i.type === "date" ? "Pick a date." : "Fill this in."; continue; }
    if (i.type === "number" && !SF_NUMBER.test(sfPoint(v))) out[i.id] = "A number, like 12 or 3.5.";
    else if (i.type === "date" && !sfRealDate(v)) out[i.id] = "A date, like 2026-12-24.";
    else if (i.type === "text" && String(v).length > 2000) out[i.id] = "That is too long.";
    else if (i.type === "choice" && (v.length > 1 || !i.options.some(o => o.value === v[0]))) out[i.id] = "Pick one of the options.";
    else if (i.type !== "choice" && /[\r\n]/.test(v)) out[i.id] = "One line only.";
  }
  return out;
}
function sfRealDate(s) {
  const m = SF_DATE.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}
// Whether the owner has answered it: its action is in the file (a choice or a form has exactly one, and the server holds the file to that).
export const sfAnswered = view => !!view && view.state === "answered" && Array.isArray(view.actions) && view.actions.length > 0;

function sfDraftOf(view) {
  let d = sfDraft.get(view.id);
  if (!d) { d = { values: sfDefaults(view), errors: {}, busy: false, note: "", hold: null }; sfDraft.set(view.id, d); }
  // A server state that says it is closed, expired or answered (it moved on while the press was held) is what to show: the press is dropped, not left "Sending" until the 409.
  if (d.hold && view.state !== "open") { clearTimeout(d.hold.timer); d.hold = null; d.busy = false; d.note = ""; }
  return d;
}

// ---- drawing ----
function sfDraw(ctx, id, depth) {
  const c = ctx.model.byId.get(id);
  if (!c || depth > SF_CAPS.depth || ctx.nodes++ > SF_CAPS.nodes) return null;
  const kids = () => (Array.isArray(c.children) ? c.children : []).map(k => sfDraw(ctx, k, depth + 1)).filter(Boolean);
  if (c.component === "Column") return h("div", { class: "sf-col" }, kids());
  if (c.component === "Row") return h("div", { class: "sf-row" }, kids());
  if (c.component === "Text") {
    const text = typeof c.text === "string" ? c.text : "";
    const first = !ctx.titleId;
    if (first) ctx.titleId = "sf-" + ctx.view.id + "-q";
    // Persona text, as Markdown built from text nodes; a web address that got in anyway is shown as plain text, never a link.
    const body = SF_URLISH.test(text) ? h("p", {}, text) : md(text);
    return h("div", { class: "sf-text" + (c.variant === "caption" ? " sf-caption" : ""), id: first ? ctx.titleId : null }, body);
  }
  if (c.component === "Button") return sfButton(ctx, c);
  if (c.component === "TextField" || c.component === "DateTimeInput") return sfField(ctx, c);
  if (c.component === "ChoicePicker") return sfPicker(ctx, c);
  return null;
}

function sfButton(ctx, c) {
  const { view, draft, off } = ctx;
  const label = sfText(ctx.model, c.child);
  const event = c.action && c.action.event && typeof c.action.event.name === "string" ? c.action.event.name : "";
  const action = sfAnswered(view) ? view.actions[0] : null;
  const picked = !!action && action.component === c.id;
  const go = c.variant === "primary";
  return h("button", { type: "button", id: "sf-" + view.id + "-" + c.id, class: (go ? "sf-go" : "btn sf-btn") + (picked ? " sf-picked" : ""), disabled: off || draft.busy,
    "aria-pressed": action ? (picked ? "true" : "false") : null, onclick: () => sfPress(view, c.id, event, label) }, picked ? h("span", { "aria-hidden": "true" }, "✓ ") : null, label);
}

function sfLabel(ctx, i, tag, forId) {
  return h(tag, { class: "sf-label", for: tag === "label" ? forId : null }, i.label, i.required ? h("span", { class: "sf-req", "aria-hidden": "true" }, "required") : null);
}
function sfError(ctx, i) {
  const err = ctx.draft.errors[i.id];
  return err ? h("div", { class: "sf-err", id: "sf-" + ctx.view.id + "-" + i.id + "-err" }, err) : null;
}

function sfField(ctx, c) {
  const { view, draft, off } = ctx;
  const i = sfInput(c);
  const iid = "sf-" + view.id + "-" + c.id;
  const action = sfAnswered(view) ? view.actions[0] : null;
  const value = action ? (action.values && typeof action.values[c.id] === "string" ? action.values[c.id] : "") : draft.values[c.id] ?? "";
  const err = draft.errors[c.id];
  const input = h("input", {
    id: iid, class: "sf-in", type: i.type === "date" ? "date" : "text", inputmode: i.type === "number" ? "decimal" : null, autocomplete: "off",
    "data-key": "sf:" + view.id + ":" + c.id, value, disabled: off || draft.busy, "aria-required": i.required ? "true" : null,
    "aria-invalid": err ? "true" : null, "aria-describedby": err ? iid + "-err" : null,
    oninput: e => { draft.values[c.id] = e.target.value; if (draft.errors[c.id]) delete draft.errors[c.id]; },
    // Enter sends the form as its button does (not a <form>: the CSP refuses form posts); an input method's Enter only commits what is being composed.
    onkeydown: e => {
      if (e.key !== "Enter" || e.isComposing) return;
      const go = [...ctx.model.byId.values()].find(b => b.component === "Button" && b.action && b.action.event && b.action.event.name === "submit");
      if (!go) return;
      e.preventDefault();
      sfPress(view, go.id, "submit", sfText(ctx.model, go.child));
    },
  });
  return h("div", { class: "sf-field" }, sfLabel(ctx, i, "label", iid), input, sfError(ctx, i));
}

function sfPicker(ctx, c) {
  const { view, draft, off } = ctx;
  const i = sfInput(c);
  const base = "sf-" + view.id + "-" + c.id;
  const action = sfAnswered(view) ? view.actions[0] : null;
  const chosen = action ? (action.values && Array.isArray(action.values[c.id]) ? action.values[c.id] : []) : draft.values[c.id] || [];
  const err = draft.errors[c.id];
  return h("fieldset", { class: "sf-set", "aria-required": i.required ? "true" : null, "aria-invalid": err ? "true" : null, "aria-describedby": err ? base + "-err" : null },
    sfLabel(ctx, i, "legend"),
    h("div", { class: "sf-opts" }, i.options.map((o, n) => h("label", { class: "sf-opt" },
      h("input", { type: "radio", id: base + "-" + n, name: base, value: o.value, checked: chosen.includes(o.value), disabled: off || draft.busy, "aria-describedby": err ? base + "-err" : null,
        onchange: () => { draft.values[c.id] = [o.value]; if (draft.errors[c.id]) delete draft.errors[c.id]; } }),
      h("span", {}, o.label)))),
    sfError(ctx, i));
}

// ---- pressing ----
// A press is held this long before it is sent, with an Undo: a mis-tap on a phone costs nothing, and the persona is woken at the owner's priority the moment it goes.
const SF_HOLD_MS = 4000;
function sfPress(view, component, event, label) {
  const d = sfDraftOf(view);
  if (d.busy || view.state !== "open") return;
  if (event === "submit") {
    const problems = sfProblems(view, d.values);
    if (Object.keys(problems).length) {
      d.errors = problems; d.note = "";
      render();
      sfSay("Not sent. " + sfInputs(view).filter(i => problems[i.id]).map(i => i.label + ": " + problems[i.id]).join(" "), true);
      const first = sfInputs(view).find(i => problems[i.id]);
      const el = first && document.getElementById("sf-" + view.id + "-" + first.id + (first.type === "choice" ? "-0" : ""));
      if (el) el.focus();
      return;
    }
  }
  d.busy = true; d.errors = {}; d.note = "";
  d.hold = { label, component, view, timer: setTimeout(() => sfSend(view, component, d, label), SF_HOLD_MS) };
  render();
  sfSay("Sending " + label + ". Undo is available for " + SF_HOLD_MS / 1000 + " seconds; leaving this tab sends it now.");
  sfFocus(sfStatusId(view));
}
// Undo: nothing was sent, so nothing changes but the controls coming back, with what was typed still in them.
function sfUndo(view, component) {
  const d = sfDraftOf(view);
  if (!d.hold) return;
  clearTimeout(d.hold.timer);
  d.hold = null; d.busy = false; d.note = "";
  render();
  sfSay("Cancelled. Nothing was sent.");
  sfFocus("sf-" + view.id + "-" + component);
}
// A tab that is closing or going to the background sends what it holds at once: a backgrounded tab on a phone stops its timers, so the press would otherwise come minutes late or never, though the status said "Sending". `keepalive` lets the request outlive the page.
export function sfFlush() {
  for (const d of sfDraft.values()) {
    if (!d.hold || !d.hold.view) continue;
    clearTimeout(d.hold.timer);
    const { view, component, label } = d.hold;
    void sfSend(view, component, d, label, true);
  }
}
async function sfSend(view, component, d, label, keepalive = false) {
  d.hold = null; d.note = "Sending…";
  render();
  sfFocus(sfStatusId(view));
  try {
    await api("/api/surfaces/" + encodeURIComponent(view.id) + "/action", { method: "POST", ...(keepalive ? { keepalive: true } : {}), body: JSON.stringify({ persona: view.persona, rev: view.rev, component, values: sfChanged(view, d.values) }) });
    // It stays disabled until the messages come back with the answer in the file; the status line is what holds focus until then.
    d.note = "Sent.";
    sfSay("You answered: " + label);
    soon("messages", "surfaces");
  } catch (e) {
    d.busy = false;
    if (e.status === 409 || e.status === 410) {
      // What he held no longer applies: drop it and let the status come from the server's state once the messages come back. The words are said, not left over an answer that did go through.
      sfDraft.delete(view.id); d.note = "";
      sfSay(e.status === 410 ? "This one is closed." : "This changed or was already answered; here is the latest.", true);
      soon("messages", "surfaces");
      render();
      return;
    }
    else if (e.status === 400 && e.data && e.data.field && sfInputs(view).some(i => i.id === e.data.field)) { d.errors = { [e.data.field]: e.message }; d.note = ""; }
    else d.note = e.message || "That did not go through.";
    sfSay(d.note || (e.message || "That did not go through."), true);
  }
  render();
  sfFocus(sfStatusId(view));
}

// ---- the whole thing: who made it, the panel, what state it is in, and what pressing it does ----
const sfStatusId = view => "sf-" + view.id + "-status";
function sfStatus(view, d) {
  if (d.hold) return { text: "Sending " + d.hold.label + " · ", undo: d.hold, cls: "" };
  if (view.state === "answered") return { text: ["You answered · ", time(view.actions[0].at), ". Reply in your own words to change it."], cls: "ok" };
  if (d.note) return { text: d.note, cls: d.busy ? "" : "err" };
  if (view.state === "expired") return { text: "This expired on " + new Date(view.expires).toLocaleDateString([], { month: "short", day: "numeric" }) + ". Reply in your own words.", cls: "" };
  if (view.state === "closed") return { text: "This is closed: the conversation moved on. Reply in your own words.", cls: "" };
  if (view.state === "gone") return { text: who(view.persona) + " is gone.", cls: "" };
  return { text: "", cls: "" };
}

// Whether there is anything to say about where it came from.
export const sfMarked = view => { const o = (view && view.origin) || {}; return !!(o.browsed || o.tainted || o.by); };
// What the owner should know about where it came from, each on its own line: a warning for a run that read outside text, a neutral note for one that worked on someone else's message.
function sfMarks(view) {
  const o = (view && view.origin) || {};
  const marks = [];
  if (o.browsed) marks.push(h("div", { class: "sf-mark" }, "Made in a run that read the web"));
  else if (o.tainted) marks.push(h("div", { class: "sf-mark" }, "Made after reading text from outside"));
  if (o.by) marks.push(h("div", { class: "sf-note" }, "Made while working on ", o.by === "bots" ? "a message from bots" : who(o.by) + "’s message"));
  return marks;
}

// The surface of a message, or null when the page cannot draw it (the caller shows the message's own text then).
export function surfaceView(m, persona) {
  const view = m.surface_view;
  const model = sfModel(view);
  if (!model || view.persona !== persona) return null;
  const d = sfDraftOf(view);
  const ctx = { view, model, draft: d, off: view.state !== "open", nodes: 0, titleId: "" };
  const tree = sfDraw(ctx, "root", 1);
  if (!tree) return null;
  const marks = sfMarks(view);
  const st = sfStatus(view, d);
  const by = "sf-" + view.id + "-by";
  // The chat's own header says who asks, so the attribution line is only there to carry a mark, and the time goes with it.
  return h("div", { class: "sf-wrap" + (view.state === "open" ? "" : " done"), style: "--h:" + hue(persona), role: "group", "aria-labelledby": ctx.titleId || null, "aria-describedby": marks.length ? by : null },
    marks.length ? h("div", { class: "sf-who", id: by }, h("div", { class: "sf-by" }, h("span", { class: "sf-dot", "aria-hidden": "true" }), who(persona) + " made this · ", time(m.created)), marks) : null,
    h("div", { class: "sf" + (view.state === "open" ? "" : " done") }, tree, h("div", { class: "sf-status " + st.cls, id: sfStatusId(view), tabindex: "-1" }, st.text, st.undo ? h("button", { type: "button", class: "sf-undo", onclick: () => sfUndo(view, st.undo.component) }, "Undo") : null)),
    view.state === "open" ? h("p", { class: "sf-foot" }, "Goes to " + who(persona) + " as a message. It can’t approve anything." + (view.kind === "form" ? " bots never asks for a password or key here." : "")) : null);
}
