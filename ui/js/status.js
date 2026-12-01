// State in plain words: who owes a reply, what a persona is doing, a run's status, and the small helpers those use.

import { S } from "./state.js";
import { h } from "./dom.js";
import { clock, soonAt } from "./time.js";
import { who } from "./people.js";

// One read state: a message is unread while it is in alex/inbox. Opening a persona's conversation reads what it sent
// and the notices about it, the failure notices of its runs among them; a notice about no persona is read by its Dismiss
// on the home page, and leaving that page reads nothing.
export const ownerOf = m => {
  const id = m.from === "bots" ? m.about : canReply(m) ? m.from : null;
  return id && (S.personas.some(p => p.id === id) || id in S.errors) ? id : null;
};
export const unreadMessages = () => S.messages.filter(m => m.to === S.owner.id && !m.done);
// The runtime's note that a run did not succeed: its id is `run-failed-<run id>`, its body says why.
export const FAILED_PREFIX = "run-failed-";
export const isFailedNotice = m => m.from === "bots" && m.id.startsWith(FAILED_PREFIX);
// The system's notice that no model answers (`model-none-*`, `model-down-*`): while the health banner says the same, it is not also a notice.
const isModelNotice = m => m.from === "bots" && /^model-(none|down)-/.test(m.id);
const bannerShown = () => !!S.status && S.status.model === "unreachable";
// What the home page's Notices group lists and the sidebar's Home row counts, so the two cannot disagree: unread notices from Bots itself
// about no persona. A failure notice is a Failed runs row, never a notice; a message from a persona since removed is a Messages row.
export const unreadNotices = () => unreadMessages().filter(m => m.from === "bots" && !isFailedNotice(m) && !ownerOf(m) && !(isModelNotice(m) && bannerShown()));
export const unreadFailures = () => unreadMessages().filter(isFailedNotice);
export const unreadBadge = n => n > 0 ? h("span", { class: "unread" }, n > 99 ? "99+" : n) : null;

// The running run of a persona, from the status and today's records.
export function runningRun(id) {
  const st = S.status;
  const a = st && st.running.find(x => x.persona === id);
  if (!a) return null;
  return S.runs.find(r => r.id === a.run) || { id: a.run, persona: id, status: "running", started: null, triggers: [], consumed: [] };
}

// ---- state in plain words ----
export function runsPaused() {
  const st = S.status;
  return !!st && st.model === "unreachable";
}
// What the page says of a model that is not answering: its title (a server that answered but is not ready: "not ready"; one that does not answer: "unreachable"), the health line and why.
export function modelWords(st) {
  const none = st.model_configured === false;
  const ready = /^(no model key|the model's server (does not list|answered|refused))/.test(st.model_error || "");
  const title = none ? "No model configured" : ready ? "Model not ready" : "Model unreachable";
  const why = none ? (st.model_error || "").replace(/^no model configured: /, "").replace(/^./, c => c.toUpperCase()) : st.model_error || "";
  return { title, line: title + " · runs wait", why };
}
export const TRIGGER = { alex: "your message", message: "a message", cron: "its schedule", manual: "Run now", worker: "a brief", reflect: "its weekly review" };
// The plugin work a run is on: its batch has a plugin's message from bots (a task's dispatch, say) whose data names it: `id`, and `title`, `verb`
// and `what` when the plugin gives them. `href` is the plugin's sidebar page at that id (its alias when it has one), when it has a page.
export function runTask(r) {
  if (!r || (r.triggers || [])[0] !== "message") return null;
  const m = S.messages.find(x => (r.consumed || []).includes(x.id) && x.from === "bots" && x.plugin && x.data && typeof x.data.id === "string");
  if (!m) return null;
  const page = (S.pages || []).find(p => p.plugin === m.plugin && (!p.place || p.place === "sidebar"));
  const d = m.data;
  return {
    id: d.id,
    title: typeof d.title === "string" ? d.title : null,
    verb: typeof d.verb === "string" ? d.verb : "working on",
    what: typeof d.what === "string" ? d.what : "item",
    href: page ? (page.alias ? "#/" + page.alias : "#/plugin/" + page.plugin + "/" + page.id) + "/" + encodeURIComponent(d.id) : null,
    label: page ? page.label : null,
  };
}
export const taskVerb = task => task.verb + " ";
export const taskName = task => task.title ? "the " + task.what + " “" + task.title + "”" : (/^[aeiou]/i.test(task.what) ? "an " : "a ") + task.what;
export function workingOn(r) {
  if (!r) return "working";
  if (r.goal) return "on its goal, round " + r.goal.round + " of " + r.goal.of;
  const t = (r.triggers || [])[0];
  if (t === "alex") return "working on your message";
  const task = runTask(r);
  if (task) return taskVerb(task) + taskName(task);
  if (t === "message") {
    const m = S.messages.find(x => (r.consumed || []).includes(x.id) && x.from !== "bots");
    return m ? (m.from === S.owner.id ? "working on your message" : "working on " + who(m.from) + "’s message") : "working on a message";
  }
  if (t === "cron") return "on its scheduled run";
  if (t === "manual") return "working (you pressed Run now)";
  if (t === "reflect") return "on its weekly review";
  return "working";
}
export function stateOf(p) {
  if (S.errors[p.id] && !p.bots) return { text: "persona.md has an error", hot: true };
  if (p.running) return { text: workingOn(runningRun(p.id)), hot: true, busy: true };
  if (p.pending) return runsPaused() ? { text: "waiting for the model", hot: true } : { text: "about to start" };
  if (p.paused) return { text: "paused until " + clock(new Date(p.paused)), hot: true };
  if (p.next_fire) return { text: "next run " + soonAt(p.next_fire) };
  return { text: "idle" };
}
const STATUS = { running: "running", succeeded: "finished", failed: "failed", timeout: "timed out", interrupted: "interrupted", stopped: "stopped", context_full: "context full" };
export const statusWord = s => STATUS[s] || s;
// A run's status as the runs list and the run bar show it: a run that stopped with its context full but kept work is partway, not finished.
export const runStatus = r => r.status === "succeeded" && r.context_stopped ? { text: "stopped partway (context full)", cls: "status-partial" } : { text: statusWord(r.status), cls: "status-" + r.status };
// Whose run it is: a worker's and a build's belong to the persona that started them.
export const runOwner = r => r.worker ? r.worker.parent : r.build && r.build.persona ? r.build.persona : r.persona;
export function runWho(r) { return r.worker ? who(r.worker.parent) + "’s worker" : r.build && r.build.persona ? who(r.build.persona) + "’s build" : who(r.persona); }
export function firstLine(s) { return (s || "").split("\n").map(x => x.trim()).find(Boolean) || ""; }
export const plural = (n, one, many) => n + " " + (n === 1 ? one : (many || one + "s"));

export const canReply = m => m.from !== "bots" && m.from !== S.owner.id && !m.from.startsWith("worker:");
const KIND = { goal: "goal", question: "asks you", notice: "notice", "worker-report": "worker report", "build-report": "build report", "workspace-job": "background command", schedule: "schedule", feedback: "feedback", job: "script output", voice: "asked by voice" };
// What kind of message it is, in a few words, or nothing: a request an agent passed on over MCP comes as a voice message that names the agent.
export const kindLabel = m => (m.kind === "voice" && m.voice && typeof m.voice.agent === "string" ? "asked by " + m.voice.agent : KIND[m.kind]);
