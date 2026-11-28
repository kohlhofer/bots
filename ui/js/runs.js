// The runs list and one run's page.

import { rerender as render } from "./late.js";
import { S } from "./state.js";
import { disclose, h } from "./dom.js";
import { runLink } from "./router.js";
import { clock, dur, time, today } from "./time.js";
import { avatar, who } from "./people.js";
import { firstLine, plural, runOwner, runStatus, runWho, TRIGGER } from "./status.js";
import { md } from "./markdown.js";
import { stepsView, stepText } from "./steps.js";
import { load, shownRuns } from "./data.js";
import { barView, compactionItem, divider, stopButton, withBar } from "./widgets.js";

// ---- runs ----
export function runsView() {
  const dateInput = h("input", { type: "date", value: S.runsDate || today(), max: today(), "aria-label": "Day" });
  dateInput.addEventListener("change", async () => {
    S.runsDate = dateInput.value === today() ? "" : dateInput.value; S.dayRuns = null;
    await load(new Set(["runs"])); render();
  });
  const runs = shownRuns();
  return withBar(barView({ title: "Runs", line: h("span", {}, plural(runs.length, "run")), acts: h("div", { class: "datebar" }, dateInput) }), h("main", {},
    runs.length ? h("div", { class: "list" }, runs.map(r => h("a", { class: "item", href: runLink(r.id, r.started) },
      avatar(runOwner(r), null, r.status === "running"),
      h("div", {},
        h("div", { class: "head" },
          h("span", { class: "name" }, runWho(r)),
          h("span", { class: runStatus(r).cls }, runStatus(r).text),
          h("span", {}, clock(new Date(r.started))),
          r.duration_ms != null ? h("span", {}, dur(r.duration_ms)) : null,
          r.worker ? null : h("span", {}, "for " + r.triggers.map(t => TRIGGER[t] || t).join(", "))),
        r.worker ? h("div", { class: "muted clamp c1" }, firstLine(r.worker.brief)) : null,
        r.error && r.status !== "stopped" ? h("div", { class: "accent clamp c2" }, r.error) : r.summary && !r.worker ? h("div", { class: "clamp c2" }, r.summary) : null))))
      : h("div", { class: "empty" }, "No runs on this day.")));
}

const kb = bytes => Math.max(1, Math.round((bytes || 0) / 1024)) + " KB";

function txTurn(m, i, r) {
  const runId = r.id;
  if (m.type === "user") return h("div", { class: "turn" }, disclose("prompt:" + runId + ":" + i, "", "What bots sent", h("pre", {}, m.text || "")));
  if (m.type === "assistant") {
    const out = [];
    let tools = [];
    const flush = () => { if (tools.length) out.push(stepsView(tools, "tx:" + runId + ":" + i + ":" + out.length)); tools = []; };
    (m.content || []).forEach((c, j) => {
      if (c.type === "tool") { tools.push(c); return; }
      flush();
      if (c.type === "text") out.push(md(c.text, "said"));
      else if (c.type === "reasoning") out.push(disclose("think:" + runId + ":" + i + ":" + j, "think", "Thinking", h("div", {}, c.text)));
      else out.push(h("div", { class: "faint mono" }, c.type));
    });
    flush();
    return h("div", { class: "turn" }, out);
  }
  if (m.type === "idle") return h("div", { class: "turn muted" }, "Ended: " + runStatus({ status: m.outcome || "", context_stopped: r.context_stopped }).text);
  if (m.type === "marker" && m.kind === "clear") return divider(plural(m.results || 0, "older tool result") + " (" + kb(m.bytes) + ") left the model’s context");
  if (m.type === "marker") return m.kind === "compaction" ? compactionItem({ entry: runId + ":" + i, at: m.at ? new Date(m.at).toISOString() : null, reason: m.reason, summary: m.summary }) : divider("Context reset");
  return null;
}

export function runView(id) {
  const tx = S.tx && (!S.tx.run || S.tx.run.id === id) ? S.tx : null;
  const r = (tx && tx.run) || shownRuns().find(x => x.id === id) || S.runs.find(x => x.id === id);
  if (!r) return withBar(barView({ title: "Run" }), h("main", {}, h("p", { class: "sub" }, tx && tx.error ? tx.error : "Loading…")));
  const msgs = (tx && tx.messages) || [];
  const w = r.worker;
  const owner = runOwner(r);
  const live = r.status === "running" && S.live[r.persona] && S.live[r.persona].run === r.id ? S.live[r.persona] : { text: "", tools: [] };
  return withBar(barView({ lead: avatar(owner, null, r.status === "running"), title: runWho(r) + "’s run", line: h("span", { class: runStatus(r).cls }, runStatus(r).text),
    acts: [r.status === "running" ? stopButton(r) : null, h("a", { class: "link", href: "#/runs" }, "All runs"), h("a", { class: "link", href: "#/p/" + encodeURIComponent(owner) }, "Chat with " + who(owner))] }), h("main", {},
    h("div", { class: "facts-line" },
      h("span", {}, "started ", h("b", {}, time(r.started))),
      r.duration_ms != null ? h("span", {}, "took ", h("b", {}, dur(r.duration_ms))) : null,
      w ? h("span", {}, "started by ", h("a", { href: runLink(w.parent_run, r.started) }, who(w.parent) + "’s run"))
        : h("span", {}, "for ", h("b", {}, r.triggers.map(t => TRIGGER[t] || t).join(", "))),
      r.consumed.length ? h("span", {}, plural(r.consumed.length, "message")) : null,
      r.tokens ? h("span", {}, (r.tokens.input || 0).toLocaleString() + " in · " + (r.tokens.output || 0).toLocaleString() + " out tokens") : null),
    r.error && r.status !== "stopped" ? h("div", { class: "error-line" }, r.error) : null,
    r.summary && !w ? h("p", {}, r.summary) : null,
    r.context_stopped && r.status === "succeeded" ? h("div", { class: "error-line" }, "This run's tools were stopped: its context was nearly full, so it may not have finished.") : null,
    r.cleared ? h("div", { class: "muted" }, "To make room, " + who(owner) + " stopped seeing " + plural(r.cleared.results, "older tool result") + " (" + kb(r.cleared.bytes) + "); the transcript below still has them.") : null,
    (r.cut_results || []).map(c => h("div", { class: "error-line" }, c.tool + "’s result was cut: the model saw " + c.kept.toLocaleString() + " of " + c.total.toLocaleString() + " bytes (" + (c.why === "context" ? "the run's context was nearly full" : "the size cap") + ").")),
    w ? [h("h2", {}, "Brief"), md(w.brief)] : null,
    h("h2", {}, "Transcript"),
    tx && tx.error ? h("div", { class: "error-line" }, "The transcript did not load: " + tx.error) : null,
    tx && tx.opencode ? h("p", { class: "muted" }, "This run used opencode; its transcript was not kept.") : null,
    h("div", { class: "tx" }, msgs.map((m, i) => txTurn(m, i, r)),
      r.status === "running" ? h("div", { class: "turn" },
        h("div", { class: "muted" }, h("span", { class: "dots" }, "working")),
        h("div", { class: "steps", id: "live-tools" }, live.tools.filter(t => t.status !== "done" && t.status !== "completed")
          .map(t => h("div", { class: "step plain" }, h("span", { class: "what" }, stepText(t.name, null, false)), h("span", { class: "st" }, "…")))),
        h("div", { class: "live-text", id: "live-text" }, live.text)) : null,
      !msgs.length && !(tx && (tx.error || tx.opencode)) && r.status !== "running" ? h("div", { class: "empty" }, tx ? "Nothing in the transcript." : "Loading…") : null),
    h("div", { class: "ids" },
      h("div", {}, "run " + r.id),
      r.started ? h("div", {}, "day " + r.started.slice(0, 10)) : null,
      r.consumed.length ? h("div", {}, "messages " + r.consumed.join(", ")) : null,
      w ? h("div", {}, "worker " + w.id + " · parent run " + w.parent_run) : null)));
}
