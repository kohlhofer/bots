// A run's steps: what each tool call did, in words.

import { disclose, h } from "./dom.js";
import { who } from "./people.js";

// ---- tools, in plain words ----
export function stepText(name, a, done) {
  a = a && typeof a === "object" ? a : {};
  const w = p => "work/" + String(p || "").replace(/^\/+/, "");
  const q = s => "“" + String(s).slice(0, 80) + "”";
  const both = (past, now) => done ? past : now;
  switch (name) {
    case "check": return both("checked ", "checking ") + (a.what ? a.what + (a.arg ? " " + a.arg : "") : "the computer bots runs on");
    case "read_file": return both("read ", "reading ") + (a.path ? w(a.path) : "a file");
    case "write_file": return both("wrote ", "writing ") + (a.path ? w(a.path) : "a file");
    case "edit_file": return both("edited ", "editing ") + (a.path ? w(a.path) : "a file");
    case "list_files": return both("looked in ", "looking in ") + (a.path ? w(a.path) : "work/");
    case "bots_send": return a.to ? both("wrote to ", "writing to ") + who(String(a.to)) : both("sent a message", "writing a message");
    case "bots_ask": return both("asked you a question", "asking you a question");
    case "bots_ui_choice": return both("asked you a question with buttons", "asking you a question with buttons");
    case "bots_ui_form": return both("showed you a form", "showing you a form");
    case "bots_remember": return both("saved a note", "saving a note");
    case "bots_rewrite_memory": return both("tidied its memory", "tidying its memory");
    case "bots_schedule_set": return both("set schedule ", "setting schedule ") + (a.id || "");
    case "bots_schedule_remove": return both("removed schedule ", "removing schedule ") + (a.id || "");
    case "bots_spawn": return both("started a worker", "starting a worker");
    case "bots_persona_read": return both("read ", "reading ") + (a.persona ? who(String(a.persona)) + "’s persona" : "the personas");
    case "bots_persona_propose": return both("proposed a change to ", "proposing a change to ") + (a.persona ? who(String(a.persona)) : "a persona");
    case "bots_persona_delete": return both("proposed deleting ", "proposing to delete ") + (a.persona ? who(String(a.persona)) : "a persona");
    case "oc": return both("browsed", "browsing") + (a.command ? ": " + a.command : " the web");
    case "kb_search": return a.path ? both("read ", "reading ") + a.path.split("/").pop() : both("searched the notes", "searching the notes") + (a.query ? " for " + q(a.query) : "");
    case "vox": return both("spoke", "speaking") + (a.line ? ": " + q(a.line) : "");
    default: return both("used ", "using ") + name;
  }
}
function stepRow(c, key) {
  const st = c.state || {};
  const out = st.output != null ? (typeof st.output === "string" ? st.output : JSON.stringify(st.output, null, 2)) : (st.error ? String(st.error) : "");
  const input = st.input && Object.keys(st.input).length ? JSON.stringify(st.input, null, 2) : "";
  return disclose(key, "step",
    [h("span", { class: "what" }, stepText(c.name, st.input, st.status !== "running")),
     st.status === "error" ? h("span", { class: "st" }, "failed") : st.status === "running" ? h("span", { class: "st" }, "…") : null],
    input ? [h("div", { class: "lbl" }, c.name), h("pre", {}, input)] : null,
    out ? [h("div", { class: "lbl" }, st.status === "error" ? "error" : "result"), h("pre", {}, out)] : null);
}
// The steps of a run: the last few in view, the earlier ones folded.
export function stepsView(parts, keyBase, liveTools) {
  const rows = parts.map((c, i) => stepRow(c, keyBase + ":" + (c.id || i)));
  const running = (liveTools || []).filter(t => t.status !== "done" && t.status !== "completed")
    .map(t => h("div", { class: "step plain" }, h("span", { class: "what" }, stepText(t.name, null, false)), h("span", { class: "st" }, "…")));
  const all = rows.concat(running);
  if (!all.length) return null;
  const keep = 4;
  if (all.length <= keep + 1) return h("div", { class: "steps" }, all);
  const early = all.slice(0, all.length - keep);
  return h("div", { class: "steps" },
    disclose(keyBase + ":earlier", "earlier", early.length + " earlier steps", early),
    all.slice(-keep));
}
