// A persona's chat: its thread, the reply dock, feedback on a reply, the goal, and the live working line.

import { rerender as render } from "./late.js";
import { draft, S } from "./state.js";
import { h, icon } from "./dom.js";
import { runLink, toBottom } from "./router.js";
import { api } from "./net.js";
import { ago, clock, dayLabel, time } from "./time.js";
import { avatar, nameLink, who } from "./people.js";
import { firstLine, modelWords, plural, runningRun, runsPaused, runTask, stateOf, statusWord, taskName, taskVerb, workingOn, kindLabel } from "./status.js";
import { clamped, md } from "./markdown.js";
import { stepsView, stepText } from "./steps.js";
import { filesView } from "./files.js";
import { sfMarked, surfaceView } from "./surface.js";
import { soon } from "./data.js";
import { composer } from "./composer.js";
import { hopLine, passButton, sendTo } from "./messages.js";
import { barView, compactionItem, divider, kTokens, stopButton, withBar } from "./widgets.js";
import { pluginSections } from "./plugins.js";
import { cardView, needsApproval } from "./approvals.js";

let fbOpen = null;           // the reply whose "Not right…" field is open

let goalForm = null;   // the persona whose Set a goal form is open
let goalEnd = null;    // the persona whose End goal confirm is open

export let reply = null;    // {persona, thread, preview}

export function replyTo(m) {
  reply = { persona: m.from, thread: m.thread, preview: firstLine(m.body) };
  draft[m.from] = draft[m.from] || "";
  location.hash = "#/p/" + encodeURIComponent(m.from);
}
// The message the chat opens at when it was reached from a link to one (Home's question rows): taken once, by the page after it draws the chat.
let scrollTarget = null;
export function scrollToMessage(id) { scrollTarget = id; }
export function takeScrollTarget() { const id = scrollTarget; scrollTarget = null; return id; }
export function keepReplyFor(id) { if (reply && reply.persona !== id) reply = null; }

// Why the session before this one ended, as the "New session" divider says it.
const ENDED = { alex: "you started it", recovery: "the last one kept failing", upgrade: "sessions began", deleted: "the persona was made again", mode: "it went from fresh to continuous", browsed: "its last run used the browser" };

// One line per round of a goal, linking to its run.
function goalRunItem(r) {
  const g = r.goal;
  const how = r.status === "running" ? " under way" : r.status === "succeeded" ? "" : " " + statusWord(r.status);
  return h("div", { class: "msg house sys" }, h("a", { href: runLink(r.id, r.started) }, "Goal round " + g.round + " of " + g.of + how), " · ", time(r.started));
}

function upkeepItem(r) {
  const u = r.upkeep;
  const n = u.saved || 0;
  const saved = n ? "Saved " + n + (n === 1 ? " note" : " notes") : "Nothing new to save";
  return h("div", { class: "msg house sys" },
    h("a", { href: runLink(r.id, r.started) }, saved, u.action === "new" ? " before a new session" : " before compacting"),
    " · ", time(r.started), u.error ? " · the compaction failed" : u.action === "compact" && !(r.compactions || []).length ? " · nothing to compact yet" : "");
}

// ---- feedback: Good (noted, no run) and Not right… (a note to the persona, in the reply's thread) ----
function verdictOf(id, m) {
  const f = (S.feedback[id] || []).filter(x => x.message === m.id);
  return f.length ? f[f.length - 1].verdict : null;
}
export async function giveFeedback(id, m, verdict, note, e) {
  const btn = e && e.currentTarget;  // null once the event has finished dispatching, so read it before the await
  if (btn) btn.disabled = true;
  try {
    await api("/api/feedback", { method: "POST", body: JSON.stringify({ persona: id, message: m.id, verdict, note: note || undefined }) });
    (S.feedback[id] = S.feedback[id] || []).push({ message: m.id, verdict });
    if (verdict === "wrong") { fbOpen = null; delete draft["fb:" + m.id]; }
  } catch (err) { alert(err.message); if (btn) btn.disabled = false; return; }
  render();
  soon("feedback", "messages", "status", "personas");
}
// A feedback message as Alex sees it: the reply's start (the "> " lines) set off by a rule, his note as text.
function feedbackBody(body) {
  const lines = String(body || "").replace(/\s+$/, "").split("\n");
  const first = lines.findIndex(l => l.startsWith(">"));
  if (first < 0) return md(body);
  let end = first;
  while (end < lines.length && (lines[end].startsWith(">") || (!lines[end].trim() && lines[end + 1] && lines[end + 1].startsWith(">")))) end++;
  return [
    md(lines.slice(0, first).join("\n")),
    h("div", { class: "fbquote" }, md(lines.slice(first, end).map(l => l.replace(/^> ?/, "")).join("\n"))),
    md(lines.slice(end).join("\n")),
  ];
}
function feedbackActions(id, m) {
  if (!S.feedback[id]) return null;   // not loaded yet: an already judged reply would offer its buttons again
  const v = verdictOf(id, m);
  if (v === "good") return h("span", { class: "noted" }, "noted");
  if (v === "wrong") return h("span", { class: "noted" }, "feedback sent");
  return [
    h("button", { class: "link", onclick: e => giveFeedback(id, m, "good", "", e) }, "Good"),
    h("button", { class: "link", "aria-expanded": fbOpen === m.id ? "true" : "false",
      onclick: () => { fbOpen = fbOpen === m.id ? null : m.id; render(); const ta = document.querySelector('textarea[data-key="fb:' + m.id + '"]'); if (ta) ta.focus(); } }, "Not right…"),
  ];
}
function feedbackField(id, m) {
  const key = "fb:" + m.id;
  const ta = h("textarea", { rows: 2, "data-key": key, placeholder: "What should it have done?", "aria-label": "What should it have done? (optional)" });
  ta.value = draft[key] || "";
  const grow = () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight + 2, 240) + "px"; };
  ta.addEventListener("input", () => { draft[key] = ta.value; grow(); });
  requestAnimationFrame(grow);
  const send = h("button", { class: "btn primary", onclick: e => giveFeedback(id, m, "wrong", ta.value.trim(), e) }, "Send to " + who(id));
  ta.addEventListener("keydown", e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send.click(); } });
  return h("div", { class: "fb", role: "group", "aria-label": "Not right" },
    ta,
    h("div", { class: "actions" }, send,
      h("button", { class: "link", onclick: () => { fbOpen = null; render(); } }, "Cancel"),
      h("span", { class: "hint" }, who(id) + " gets your note in this thread and answers.")));
}

// The weekly review as one line: what it changed and how the week went, linking to its run. The run is found in
// the scorecard when today's records no longer have it.
const VERDICT_WORDS = { worse: "the week went worse", better: "the week went better", same: "the week was about the same" };
function reflectItem(m) {
  const o = (S.outcomes[m.to] || []).find(x => x.id === "outcome_" + m.id);
  const verdict = o && VERDICT_WORDS[o.verdict] ? [" · ", h("span", { class: o.verdict === "worse" ? "accent" : "" }, VERDICT_WORDS[o.verdict])] : [];
  const live = S.runs.find(x => (x.consumed || []).includes(m.id));
  const r = live || (o && o.review ? { id: o.review.run, started: o.review.date, status: o.review.status, reflect: o.review.reflect } : null);
  if (!r && String(m.note || "").startsWith("skipped:")) return h("div", { class: "msg house sys" }, "Weekly review skipped: a quiet week · ", time(m.created), ...verdict);
  if (!r) return h("div", { class: "msg house sys" }, "Weekly review · ", time(m.created), ...verdict);
  const at = live ? live.started : m.created;
  if (r.status === "running") return h("div", { class: "msg house sys" }, h("a", { href: runLink(r.id, r.started) }, "Weekly review under way"), " · ", time(at));
  if (r.status !== "succeeded") return h("div", { class: "msg house sys" }, h("a", { href: runLink(r.id, r.started) }, "Weekly review " + statusWord(r.status)), " · ", time(at), ...verdict);
  const x = r.reflect || {};
  const parts = [];
  if (x.skills_saved) parts.push("updated " + plural(x.skills_saved, "skill"));
  if (x.skills_deleted) parts.push("deleted " + plural(x.skills_deleted, "skill"));
  if (x.memory_rewritten) parts.push("tidied memory");
  if (x.notes) parts.push("saved " + plural(x.notes, "note"));
  return h("div", { class: "msg house sys" },
    h("a", { href: runLink(r.id, r.started) }, "Weekly review: " + (parts.length ? parts.join(", ") : "nothing to change")), " · ", time(at), ...verdict);
}

function threadItems(id) {
  // Messages, the persona's session changes and its upkeep runs, in time order.
  const items = S.messages.filter(m => m.to === id || m.from === id || (m.from === "bots" && m.to === S.owner.id && m.about === id)).map(m => ({ t: Date.parse(m.created) || 0, k: m.id, m }));
  const sessions = S.sessions[id] || [];
  sessions.forEach((s, i) => {
    // At the moment the last session ended: Alex's message that started the new one comes after it.
    const at = i > 0 ? sessions[i - 1].ended || s.started : null;
    if (at) items.push({ t: Date.parse(at), k: "s" + s.conv, at, session: s, prev: sessions[i - 1] });
    for (const c of s.compactions || []) if (c.at) items.push({ t: Date.parse(c.at), k: "c" + c.entry, compaction: c });
  });
  for (const r of S.runs) if (r.persona === id && r.upkeep && r.status !== "running") items.push({ t: Date.parse(r.started) || 0, k: r.id, upkeep: r });
  for (const r of S.runs) if (r.persona === id && r.goal) items.push({ t: Date.parse(r.started) || 0, k: "g" + r.id, goalRun: r });
  items.sort((a, b) => a.t - b.t || a.k.localeCompare(b.k));
  const out = [];
  let lastDay = "", lastWho = "";
  for (const it of items) {
    const d = new Date(it.t);
    const dk = it.t ? d.toDateString() : "";
    if (dk && dk !== lastDay) { out.push(h("div", { class: "day" }, dayLabel(d))); lastDay = dk; lastWho = ""; }
    if (it.session) {
      out.push(divider("New session · ", time(it.at), " · ", ENDED[it.prev.reason] || "the last one ended"));
      lastWho = "";
      continue;
    }
    if (it.compaction) { out.push(compactionItem(it.compaction)); lastWho = ""; continue; }
    if (it.upkeep) { out.push(upkeepItem(it.upkeep)); lastWho = ""; continue; }
    if (it.goalRun) { out.push(goalRunItem(it.goalRun)); lastWho = ""; continue; }
    const m = it.m;
    if (m.from === "bots" && m.kind === "reflect") { out.push(reflectItem(m)); lastWho = ""; continue; }
    // His answer on a surface shows on the surface itself, answered, not as a line of its own.
    if (m.from === "bots" && m.kind === "ui-action") continue;
    if (m.from === "bots" && m.to === S.owner.id) {
      out.push(h("div", { class: "msg house sys" }, h("div", {}, "Notice · ", time(m.created)), clamped(m.id, m.body, 2)));
      lastWho = "";
      continue;
    }
    if (m.from === S.owner.id && m.to === id) {
      out.push(h("div", { class: "msg me" }, m.kind === "feedback" || m.kind === "goal" ? h("div", { class: "label" }, m.kind) : null,
        h("div", { class: "bubble" }, m.kind === "feedback" ? feedbackBody(m.body) : md(m.body)), filesView(m), h("div", { class: "when" }, time(m.created))));
      lastWho = S.owner.id;
    } else if (m.from === id && m.to === S.owner.id) {
      // A question or form it made: drawn from its file in place of the text; the text stays for a page that cannot draw it.
      const surface = m.surface_view ? surfaceView(m, id) : null;
      out.push(h("div", { class: "msg them", id: m.surface_view ? "m-" + m.id : null },
        lastWho === id ? h("span") : avatar(id),
        h("div", {},
          h("div", { class: "who" }, lastWho === id ? null : h("span", {}, who(id)), kindLabel(m) ? h("span", { class: "k" }, kindLabel(m)) : null),
          m.rerouted_from ? h("div", { class: m.passed_on ? "note muted" : "note accent" }, hopLine(m))
            : m.note ? h("div", { class: "note accent" }, m.note) : null,
          surface || md(m.body),
          filesView(m),
          surface && sfMarked(m.surface_view) ? null : h("div", { class: "when" }, time(m.created)),
          h("div", { class: "actions" },
            h("button", { class: "link", onclick: () => { reply = { persona: id, thread: m.thread, preview: firstLine(m.body) }; render(); focusComposer(); } }, "Reply to this"),
            passButton(m),
            feedbackActions(id, m)),
          fbOpen === m.id ? feedbackField(id, m) : null)));
      lastWho = id;
    } else if (m.from === "bots") {
      out.push(h("div", { class: "msg house sys" }, h("div", { class: "clamp c2" },
        m.kind === "schedule" ? "Scheduled run · " : m.kind === "job" ? "Script output · " : "", time(m.created), " · ", firstLine(m.body))));
      lastWho = "";
    } else {
      // The persona's traffic with the rest of the house: small, folded, a tap away.
      const other = m.from === id ? m.to : m.from;
      out.push(h("div", { class: "msg house" },
        avatar(m.from, "sm"),
        h("div", {},
          h("div", { class: "who" }, m.from === id ? [who(id), " wrote to ", h("b", {}, nameLink(other))] : [h("b", {}, nameLink(other)), " wrote to " + who(id)],
            kindLabel(m) ? " · " + kindLabel(m) : "", " · ", time(m.created)),
          clamped(m.id, m.body, 2),
          filesView(m))));
      lastWho = "";
    }
  }
  return out;
}

// What a run button says on hover while the model does not answer: it is off, since a run would only wait.
const WAIT_TITLE = "Runs wait for the model, which is not answering. Messages wait too, and nothing is lost.";

// The persona's latest run, when it did not finish and nobody has picked it up.
function retryLine(p) {
  const r = S.runs.find(x => x.persona === p.id && !x.build && !x.triggers.some(t => t === "upkeep" || t === "reflect"));
  if (!r || !["failed", "timeout", "interrupted", "stopped"].includes(r.status) || (r.limit && r.limit.decision)) return null;
  // A goal still going owns its next round; Retry would run outside its round cap.
  if (r.goal && p.goal && (p.goal.state === "active" || p.goal.state === "paused")) return null;
  const head = h("a", { href: runLink(r.id, r.started) }, r.outcome === "context_full" ? "Last run filled its context" : "Last run " + statusWord(r.status));
  // A task's run that filled its context is not retried from here (the server refuses it): the Board has the task.
  const task = r.outcome === "context_full" ? runTask(r) : null;
  if (task && task.href) return h("div", { class: "msg house sys" }, head, " · ", h("a", { href: task.href }, "See " + taskName(task) + " on the " + task.label));
  return h("div", { class: "msg house sys" }, head, " · ",
    h("button", { class: "link", disabled: runsPaused(), title: runsPaused() ? WAIT_TITLE : null, onclick: async e => {
      e.currentTarget.disabled = true;
      try { await api("/api/runs/" + encodeURIComponent(r.id) + "/retry", { method: "POST" }); } catch (err) { alert(err.message); }
      soon("status", "personas", "runs", "approvals");
    } }, "Retry"));
}

function workingView(p) {
  const id = p.id;
  if (p.running) {
    const r = runningRun(id);
    const live = S.live[id] && (!r || S.live[id].run === r.id) ? S.live[id] : { text: "", tools: [] };
    const tx = S.ptx[id] && r && S.ptx[id].run === r.id ? S.ptx[id].messages : [];
    const parts = tx.filter(m => m.type === "assistant").flatMap(m => (m.content || []).filter(c => c.type === "tool"));
    return h("div", { class: "working", "aria-live": "polite" },
      avatar(id, null, true),
      h("div", {},
        h("div", { class: "who" }, h("b", {}, who(id)), " is ", h("span", { class: "dots" }, runTask(r)
          ? [taskVerb(runTask(r)), runTask(r).href ? h("a", { href: runTask(r).href }, taskName(runTask(r))) : taskName(runTask(r))]
          : workingOn(r))),
        stepsView(parts, "ptx:" + (r ? r.id : id)),
        h("div", { class: "steps", id: "live-tools" }, live.tools.filter(t => t.status !== "done" && t.status !== "completed")
          .map(t => h("div", { class: "step plain" }, h("span", { class: "what" }, stepText(t.name, null, false)), h("span", { class: "st" }, "…")))),
        h("div", { class: "live-text muted", id: "live-text" }, live.text),
        r ? h("div", { class: "actions", style: "margin-top:4px" }, h("a", { class: "link", href: runLink(r.id, r.started) }, "Open the run"), stopButton(r)) : null));
  }
  if (p.pending) {
    return h("div", { class: "working" }, avatar(id),
      h("div", { class: "who" }, runsPaused()
        ? [h("b", {}, who(id)), " is waiting for the model (" + modelWords(S.status).title.toLowerCase() + ")."]
        : [h("b", {}, who(id)), " is about to start", h("span", { class: "dots" })]));
  }
  return null;
}

// The session in the bot's bar: its context against the window (amber past the compaction threshold) and what an upkeep is doing.
function meterView(p) {
  const s = p.session;
  if (!s || s.mode === "fresh") return null;
  const parts = [];
  if (s.compacting) parts.push(h("span", { class: "over" }, "compacting", h("span", { class: "dots" })));
  else if (s.upkeep) parts.push(h("span", {}, s.upkeep.action === "new" ? "saving before a new session" : "saving before compacting", h("span", { class: "dots" })));
  if (s.tokens != null && s.window) {
    const over = s.compact_at != null && s.tokens >= s.compact_at;
    parts.push(h("span", { class: over ? "over" : null, title: s.tokens.toLocaleString() + " tokens in context; compacts past " + kTokens(s.compact_at) },
      kTokens(s.tokens) + " of " + kTokens(s.window)));
  }
  return parts.length ? h("div", { class: "meter" }, parts) : null;
}

export function focusComposer() {
  const ta = document.querySelector(".composer-dock textarea");
  if (ta) { ta.focus(); toBottom(); }
}

export function personaView(id) {
  const p = S.personas.find(x => x.id === id);
  const err = S.errors[id];
  if (!p && !err) return withBar(barView({ title: id }), h("main", {}, h("p", { class: "sub" }, "There is no persona by that name.")));
  const st = p ? stateOf(p) : { text: "persona.md has an error", hot: true };
  const runNow = p ? h("button", { class: "btn", onclick: async (e) => {
    e.currentTarget.disabled = true;
    try { await api("/api/runs", { method: "POST", body: JSON.stringify({ persona: id }) }); } catch (err) { alert(err.message); }
    soon("status", "personas", "runs");
  }, disabled: p.running || p.pending || runsPaused(), title: p.running ? "It is running now" : p.pending ? "It is about to start" : runsPaused() ? WAIT_TITLE : null }, "Run now") : null;

  const bar = barView({ live: true, lead: avatar(id, null, st.busy), title: who(id),
    line: [h("span", { class: "state" + (st.hot ? " hot" : "") }, st.text), p ? meterView(p) : null],
    acts: p ? [
      h("a", { class: "link", href: "#/p/" + encodeURIComponent(id) + "/setup" }, "Setup"),
      runNow] : null });

  const items = threadItems(id);
  const working = p ? workingView(p) || retryLine(p) : null;
  const dock = p ? h("div", { class: "composer-dock" },
    reply && reply.persona === id ? h("div", { class: "replying" },
      h("span", {}, "Replying to “" + reply.preview + "”"),
      h("button", { class: "iconbtn", style: "width:28px;height:28px", "aria-label": "Start a new thread instead", title: "New thread instead", onclick: () => { reply = null; render(); } }, icon("x", 16))) : null,
    composer({ key: id, placeholder: "Message " + who(id),
      onSend: async (text, files) => { await sendTo(id, text, reply && reply.persona === id ? reply.thread : null, files); reply = null; render(); toBottom(); } })) : null;

  return withBar(bar, h("main", { class: "chat" },
    p && p.description ? h("p", { class: "desc" }, p.description) : null,
    p ? goalView(p) : null,
    err ? h("div", { class: "error-line" }, "persona.md has an error: " + err) : null,
    p && p.warnings.length ? p.warnings.map(w => h("div", { class: "error-line" }, w)) : null,
    p ? pluginSections("chat", id) : null,
    cardsView(id),
    h("div", { class: "thread" },
      items.length ? items : h("div", { class: "empty", style: "text-align:center;padding:40px 0" }, "No messages yet. Say hello."),
      working),
    dock));
}

// The cards of this persona that wait on the owner, folded as on the Approvals page, above the thread; answered there or here alike.
function cardsView(id) {
  const cards = (S.approvals || []).filter(a => a.persona === id && needsApproval(a));
  if (!cards.length) return null;
  return h("section", { class: "chat-cards", "aria-label": "Waiting on you" },
    h("div", { class: "chat-cards-h" }, plural(cards.length, "card") + " waiting on you", h("a", { class: "link", href: "#/approvals" }, "All approvals")),
    cards.map(a => cardView(a, { inChat: true })));
}

// ---- a persona's goal: set by Alex, judged after each round, ended here ----
const GOAL_END = { done: "Done", exhausted: "Not done after every round", stopped: "Ended by you", failed: "Failed" };
const goalKeys = id => ["goal:text:" + id, "goal:rounds:" + id];
export async function goalAction(id, what, body, e) {
  const btn = e && e.currentTarget;  // null once the event has finished dispatching, so read it before the await
  if (btn) btn.disabled = true;
  try { await api("/api/personas/" + encodeURIComponent(id) + "/goal" + (what ? "/" + what : ""), { method: "POST", body: JSON.stringify(body || {}) }); goalForm = null; goalEnd = null; if (!what) for (const k of goalKeys(id)) delete draft[k]; }
  catch (err) { alert(err.message); if (btn) btn.disabled = false; }
  soon("personas", "status", "runs", "messages");
}
export function goalSetForm(id) {
  const [textKey, roundsKey] = goalKeys(id);
  const ta = h("textarea", { rows: 3, "data-key": textKey, placeholder: "What should " + who(id) + " keep working on until it is done?", "aria-label": "Goal" });
  ta.value = draft[textKey] || "";
  ta.addEventListener("input", () => { draft[textKey] = ta.value; });
  const n = h("input", { type: "number", min: 1, max: 20, value: draft[roundsKey] != null ? draft[roundsKey] : 5, "data-key": roundsKey, "aria-label": "Rounds at most" });
  n.addEventListener("input", () => { draft[roundsKey] = n.value; });
  return h("div", { class: "goal", role: "group", "aria-label": "Set a goal" },
    h("p", { class: "head" }, "Set a goal"),
    h("p", { class: "why" }, "After each run a judge reads the reply and says done or not; until it is done, " + who(id) + " runs again. Rounds count against its hourly runs."),
    ta,
    h("label", { class: "why" }, "At most ", n, " rounds"),
    h("div", { class: "actions" },
      h("button", { class: "btn primary", onclick: e => { const text = ta.value.trim(); if (!text) { ta.focus(); return; } goalAction(id, "", { text, max_rounds: Number(n.value) }, e); } }, "Start"),
      h("button", { class: "link", onclick: () => { goalForm = null; for (const k of goalKeys(id)) delete draft[k]; render(); } }, "Cancel")));
}
export function goalView(p) {
  const g = p.goal;
  const open = g && (g.state === "active" || g.state === "paused");
  if (open && goalForm === p.id) goalForm = null;  // a goal opened by other means: its end must not bring the empty form back
  if (!open && goalForm === p.id) return goalSetForm(p.id);
  const setLink = h("button", { class: "btn sm soft", onclick: () => { goalForm = p.id; render(); } }, g ? "Set a new goal" : "Set a goal");
  if (!g) return h("div", { class: "actions", style: "margin-top:8px" }, setLink);
  let st;
  if (g.state === "paused") st = h("span", { class: "st hot" }, " · paused: the judge's answer could not be read");
  else if (g.state === "active" && runsPaused()) st = h("span", { class: "st hot" }, " · waiting for the model");
  else if (g.state === "active" && g.waiting && p.paused) st = h("span", { class: "st hot" }, " · waiting for its hourly runs, until " + clock(new Date(p.paused)));
  else if (g.state === "active" && g.phase === "judge") st = h("span", { class: "st" }, " · the judge is reading the reply", h("span", { class: "dots" }));
  else if (g.state === "active") st = h("span", { class: "st" }, p.running ? " · working" : " · about to run");
  else st = h("span", { class: "st" }, " · " + GOAL_END[g.state] + (g.ended_at ? ", " + ago(g.ended_at) : ""));
  return h("div", { class: "goal", role: "group", "aria-label": "Goal" },
    h("p", { class: "head" }, open ? "Goal, round " + g.round + " of " + g.max_rounds : "Last goal, " + plural(g.round, "round"), st),
    h("p", { class: "text" }, g.text),
    g.reason ? h("p", { class: "why" }, "The judge said: “" + g.reason + "”") : null,
    g.failure && !open ? h("p", { class: "why" }, "Why it failed: " + g.failure) : null,
    open && goalEnd === p.id
      ? [h("p", { class: "why" }, p.running ? "End the goal? The round going now stops, and the goal cannot be picked up again." : "End the goal? It cannot be picked up again."),
        h("div", { class: "actions" },
          h("button", { class: "btn danger", onclick: e => goalAction(p.id, "end", null, e) }, "End goal"),
          h("button", { class: "link", onclick: () => { goalEnd = null; render(); } }, "Cancel"))]
      : h("div", { class: "actions" },
        g.state === "paused" ? h("button", { class: "link", onclick: e => goalAction(p.id, "resume", null, e) }, "Judge again") : null,
        open ? h("button", { class: "link", onclick: () => { goalEnd = p.id; render(); } }, "End goal") : setLink));
}

// For tests: no feedback field, goal form, goal confirm or reply open.
export function resetForTest() { fbOpen = null; goalForm = null; goalEnd = null; reply = null; }
