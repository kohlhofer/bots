// The server's event stream, what an event refreshes, and forget(), which drops the token and stops the stream.

import { rerender as render } from "./late.js";
import { S } from "./state.js";
import { clearSecretFields } from "./conn.js";
import { h } from "./dom.js";
import { keepBottom, route, toBottom } from "./router.js";
import { setToken, token, TOKEN_KEY } from "./net.js";
import { stepText } from "./steps.js";
import { archivedBody, soon } from "./data.js";

export function forget() {
  setToken("");
  clearSecretFields();
  streamGen++;   // the running event loop stops after its next read
  if (streamReader) { streamReader.cancel().catch(() => {}); streamReader = null; }
  try { localStorage.removeItem(TOKEN_KEY); } catch (_) {}
  render();
}

function onFeed() { return route().view === "feed" ? ["feed"] : []; }

// A plugin's own event (`<plugin>.<type>`, HouseEnv.emit) goes to its pages (plugins.js pluginEvent, wired in by main.js), and the sidebar's
// badges are read again.
let toPlugins = () => {};
export function setPluginEvents(fn) { toPlugins = fn; }
const pluginOf = type => { const dot = type.indexOf("."); return dot > 0 && (S.pages || []).some(p => p.plugin === type.slice(0, dot)) ? type.slice(0, dot) : null; };

export function onEvent(ev) {
  if (ev.source !== "bots") return;
  if (pluginOf(ev.type)) { soon("personas"); toPlugins(ev); return; }
  if (ev.type.startsWith("run.")) soon("status", "personas", "runs", "tx", "approvals", ...onFeed());
  // Only mail to Alex moves a badge; the conversation open in this tab already marked its own read.
  if (ev.type === "message.created") soon("messages", "surfaces", ...(ev.data && ev.data.to === S.owner.id ? ["personas"] : []), ...onFeed());
  if (ev.type === "surface.changed") soon("messages", "surfaces");
  if (ev.type === "messages.read" && !(route().view === "persona" && route().id === ev.persona)) soon("messages", "personas");
  if (ev.type.startsWith("approval.")) soon("approvals", "status");
  if (ev.type === "grant.changed") soon("grants", ...onFeed());
  if (ev.type === "schedule.changed") soon("personas");
  if (ev.type === "personas.changed") soon("personas", "status", "settings", ...onFeed());
  if (ev.type === "model.changed") soon("status", "settings");
  if (ev.type === "connection.changed") soon("connections");
  if (ev.type === "session.changed") soon("personas", "sessions", "runs");
  if (ev.type === "feedback.added") soon("feedback");
  if (ev.type === "problem.changed") soon("skills");
  if (ev.type === "skill.changed") { for (const k of Object.keys(archivedBody)) delete archivedBody[k]; soon("skills", ...onFeed()); }
  if (ev.type === "memory.changed") soon(...onFeed());
  if (ev.type === "reflect.skipped") soon("messages", "outcomes", ...onFeed());
  if (ev.type === "run.started") soon("outcomes");
  if (ev.type === "run.started" && ev.persona) S.live[ev.persona] = { run: ev.run, text: "", tools: [] };
  if (ev.type === "run.finished") { soon("messages", "outcomes"); if (ev.persona) { delete S.live[ev.persona]; delete S.ptx[ev.persona]; } }
  if (ev.type === "run.live") onLive(ev);
}

// The answer being written and the tools running: drawn in place when the chat or the run is on screen.
function onLive(ev) {
  const d = ev.data || {};
  if (!ev.persona) return;
  S.live[ev.persona] = { run: ev.run, text: d.text || "", tools: d.tools || [] };
  const r = route();
  const here = (r.view === "persona" && r.id === ev.persona) || (r.view === "run" && S.tx && S.tx.run && S.tx.run.id === ev.run);
  if (!here) return;
  const keep = keepBottom();
  const text = document.getElementById("live-text");
  const tools = document.getElementById("live-tools");
  if (!text || !tools) { render(keep); return; }
  text.textContent = d.text || "";
  tools.replaceChildren(...(d.tools || []).filter(t => t.status !== "done" && t.status !== "completed")
    .map(t => h("div", { class: "step plain" }, h("span", { class: "what" }, stepText(t.name, null, false)), h("span", { class: "st" }, "…"))));
  if (keep) toBottom();
}

// Each call is a generation: forget() or a newer stream() makes an older loop stop after its next read.
let streamGen = 0, streamReader = null;
export async function stream() {
  const gen = ++streamGen;
  for (;;) {
    if (!token || gen !== streamGen) return;
    try {
      const res = await fetch("/api/events", { headers: { "Authorization": "Bearer " + token } });
      if (gen !== streamGen) return;
      if (res.status === 401) { forget(); return; }
      if (!res.ok || !res.body) throw new Error("events " + res.status);
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      streamReader = reader;
      let buf = "";
      soon("status", "personas", "messages", "approvals", "runs", "outcomes", "sessions", "feedback", "skills", "connections", ...onFeed());
      for (;;) {
        const { value, done } = await reader.read();
        if (gen !== streamGen) return;
        if (done) break;
        buf += value;
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          const data = frame.split("\n").filter(l => l.startsWith("data:")).map(l => l.slice(5).trimStart()).join("\n");
          if (data) { try { onEvent(JSON.parse(data)); } catch (_) {} }
        }
      }
    } catch (_) {}
    if (gen !== streamGen) return;
    // Down and retrying: the sidebar says so; the reconnect's refresh brings the status back.
    if (S.status) { S.status = null; render(keepBottom()); }
    await new Promise(r => setTimeout(r, 3000));
  }
}

// For tests: the stream stops after its next read and none is held.
export function resetForTest() { streamGen++; streamReader = null; }
