// The task board: columns, the task view, and the new-task form.

import { rerender as render } from "./late.js";
import { S } from "./state.js";
import { h, icon } from "./dom.js";
import { ask } from "./dialog.js";
import { api } from "./net.js";
import { time } from "./time.js";
import { avatar, who } from "./people.js";
import { plural } from "./status.js";
import { md } from "./markdown.js";
import { load } from "./data.js";
import { barView, withBar } from "./widgets.js";

// ---- the board ----
const BOARD = [["todo", "Waiting on another task"], ["ready", "Ready"], ["running", "Under way"], ["review", "In review"], ["blocked", "Blocked"], ["done", "Done"], ["cancelled", "Cancelled"]];
const BLOCK_WHY = { question: "It needs your answer.", attempts: "It ended without being finished, three times.", reviews: "Too many rounds of changes.", dependency: "A task it depends on was cancelled.", assignee: "Its assignee is gone or lost the tasks tool.", stopped: "You stopped its run." };
const BLOCK_ACT = { question: "Answer", dependency: "Go without it", attempts: "Try again", stopped: "Try again" };
export const needsYou = t => t.state === "blocked" || (t.state === "review" && (t.reviewer === S.owner.id || !t.message));
let boardNew = false;
let taskErr = null;          // {id, text}: a failed action, shown where it was taken ("new" for the form)
export function clearTaskErr() { taskErr = null; }
let taskBusy = null;         // the task id (or "new") with a request in flight: its buttons stay disabled across renders
const boardPick = new Set(); // dependencies ticked in the new-task form
const taskDraft = {};        // typed text, kept across renders
const draftArea = (key, placeholder, rows = 2) => h("textarea", { rows, "data-key": key, placeholder, "aria-label": placeholder, oninput: e => { taskDraft[key] = e.target.value; } }, taskDraft[key] || "");
// One action at a time: the button stays disabled until it settles, so a double click makes one task.
async function taskPost(key, path, body, done) {
  if (taskBusy) return;
  taskBusy = key;
  render();
  try { await api(path, { method: "POST", body: JSON.stringify(body || {}) }); taskErr = null; if (done) done(); }
  catch (err) { taskErr = { id: key, text: err.message }; }
  taskBusy = null;
  await load(new Set(["tasks"]));
  render();
}
const taskAct = (t, action, body, done) => taskPost(t.id, "/api/tasks/" + encodeURIComponent(t.id) + "/" + action, body, done);
const taskErrLine = key => taskErr && taskErr.id === key ? h("div", { class: "error-line", role: "alert" }, taskErr.text) : null;
const takesTasks = () => S.personas.filter(p => p.id !== "admin" && (p.bots.tools || []).includes("tasks"));
function taskStateLine(t) {
  if (t.state === "running") return t.waiting ? "in " + who(t.assignee) + "’s inbox" : who(t.assignee) + " is on it";
  if (t.state === "review") return t.reviewer === S.owner.id || !t.message ? "waiting for you" : t.waiting ? "in " + who(t.reviewer) + "’s inbox" : who(t.reviewer) + " is reviewing";
  if (t.state === "blocked") return BLOCK_WHY[t.block] || "blocked";
  return who(t.assignee);
}
function taskActions(t) {
  const out = [];
  // A lost assignee has one way on: someone else. Out of review rounds, Alex decides the result itself.
  if (t.state === "blocked" && t.block === "assignee") out.push(h("p", { class: "muted" }, "Give it to someone else, or cancel it."));
  else if (t.state === "blocked" && t.block !== "reviews") {
    const key = "answer:" + t.id;
    out.push(draftArea(key, t.block === "question" ? "Your answer" : "A note for the next attempt (optional)"));
    out.push(h("div", { class: "actions" }, h("button", { class: "btn primary", disabled: taskBusy === t.id, onclick: () => taskAct(t, "answer", { text: taskDraft[key] || "" }, () => { delete taskDraft[key]; }) }, BLOCK_ACT[t.block] || "Try again")));
  }
  if (t.state === "review" || (t.state === "blocked" && t.block === "reviews")) {
    const key = "note:" + t.id;
    out.push(draftArea(key, "A note: what to change, or why it is good"));
    out.push(h("div", { class: "actions" },
      h("button", { class: "btn primary", disabled: taskBusy === t.id, onclick: () => taskAct(t, "review", { verdict: "approve", note: taskDraft[key] || "" }, () => { delete taskDraft[key]; }) }, "Approve"),
      h("button", { class: "btn", disabled: taskBusy === t.id, onclick: () => taskAct(t, "review", { verdict: "changes", note: taskDraft[key] || "" }, () => { delete taskDraft[key]; }) }, "Ask for changes")));
  }
  const canAssign = t.state === "todo" || t.state === "ready" || t.state === "blocked";
  const cancelable = t.state !== "done" && t.state !== "cancelled";
  if (canAssign || cancelable) out.push(h("div", { class: "actions" },
    canAssign ? h("label", { class: "picker" }, "Assign to",
      h("select", { "aria-label": "Assign to", onchange: e => taskAct(t, "assign", { assignee: e.target.value }) },
        takesTasks().map(p => h("option", { value: p.id, selected: p.id === t.assignee }, who(p.id)))),
      h("span", { class: "chev" }, icon("chev", 14))) : null,
    cancelable ? h("button", { class: "link", title: "A run already going ends its turn and finds it cancelled.", disabled: taskBusy === t.id, onclick: () => ask({ title: "Cancel this task?", body: "A run already on it finishes its turn first.", confirm: "Cancel task", cancel: "Keep it", danger: true, run: () => taskAct(t, "cancel", {}) }) }, "Cancel task") : null));
  out.push(taskErrLine(t.id));
  return out;
}
function taskDetail(t) {
  const title = id => (S.tasks.find(x => x.id === id) || { title: id }).title;
  // The open question shows above; its copy among the comments is history for later.
  const comments = t.state === "blocked" && t.question ? t.comments.filter(c => !(c.by === t.assignee && c.text === t.question)) : t.comments;
  return h("div", { class: "tk-detail" },
    md(t.body),
    h("div", { class: "tk-facts" },
      h("span", {}, "for " + who(t.assignee)),
      h("span", {}, "made by " + who(t.creator)),
      t.reviewer ? h("span", {}, "reviewer " + who(t.reviewer)) : null,
      t.attempts ? h("span", {}, plural(t.attempts, "attempt")) : null,
      h("span", {}, time(t.created))),
    t.depends_on.length ? h("div", { class: "tk-facts" }, "Depends on ", t.depends_on.map(id => h("a", { href: "#/board/" + encodeURIComponent(id) }, title(id)))) : null,
    t.state === "blocked" && t.question ? [h("div", { class: "about-h" }, who(t.assignee) + " asks"), md(t.question)] : null,
    t.result ? [h("div", { class: "about-h" }, "Result"), md(t.result)] : null,
    comments.length ? [h("div", { class: "about-h" }, "Comments"), comments.map(c => h("div", { class: "tk-comment" }, h("div", { class: "faint" }, who(c.by), " · ", time(c.at)), md(c.text)))] : null,
    taskActions(t));
}
function taskCard(t, open) {
  const person = t.state === "review" && t.reviewer ? t.reviewer : t.assignee;
  return h("a", { class: "tk-card" + (open ? " on" : "") + (t.state === "done" || t.state === "cancelled" ? " cold" : ""), href: "#/board/" + encodeURIComponent(t.id) },
    h("span", { class: "tt" }, t.title),
    h("span", { class: "foot" }, avatar(person, "sm"),
      h("span", { class: "meta" + (needsYou(t) ? " hot" : "") }, taskStateLine(t))));
}
// The task in a full view over the board. The route stays #/board/<id>, so a link from a chat opens it too.
function taskModal(t) {
  return h("div", { class: "tk-modal", role: "dialog", "aria-modal": "true", "aria-label": t.title },
    h("div", { class: "in" },
      h("div", { class: "top-row" },
        h("span", { class: needsYou(t) ? "hot" : "" }, (BOARD.find(b => b[0] === t.state) || [0, t.state])[1] + " · " + taskStateLine(t)),
        h("a", { class: "link", href: "#/board" }, "Close")),
      h("h1", {}, t.title),
      taskDetail(t)));
}
function newTaskForm() {
  const people = takesTasks();
  if (!people.length) return h("div", { class: "tk-form" }, h("div", { class: "empty" }, "No persona can take tasks yet. Ask Admin to give one the tasks tool."));
  // Kept in the draft: a live re-render must not quietly put the choice back.
  const pick = (key, label, options) => h("select", { "aria-label": label, onchange: e => { taskDraft[key] = e.target.value; } },
    options.map(([v, text]) => h("option", { value: v, selected: (taskDraft[key] || "") === v }, text)));
  if (!people.some(p => p.id === taskDraft.newFor)) taskDraft.newFor = people[0].id;
  const assignee = pick("newFor", "Assignee", people.map(p => [p.id, who(p.id)]));
  const reviewer = pick("newReviewer", "Reviewer", [["", "no review"], [S.owner.id, "you"], ...people.map(p => [p.id, who(p.id)])]);
  const titleBox = h("input", { type: "text", maxlength: 120, placeholder: "Title", "aria-label": "Title", "data-key": "new-title", value: taskDraft.newTitle || "", oninput: e => { taskDraft.newTitle = e.target.value; } });
  const open = S.tasks.filter(t => t.state !== "done" && t.state !== "cancelled");
  return h("div", { class: "tk-form" },
    titleBox,
    draftArea("newBody", "What to do, with files by path and what to deliver", 4),
    h("div", { class: "actions" },
      h("label", { class: "picker" }, "For", assignee, h("span", { class: "chev" }, icon("chev", 14))),
      h("label", { class: "picker" }, "Review by", reviewer, h("span", { class: "chev" }, icon("chev", 14)))),
    open.length ? h("div", { class: "tk-deps" }, h("div", { class: "faint" }, "Start after"),
      open.map(t => h("label", {}, h("input", { type: "checkbox", checked: boardPick.has(t.id), onchange: e => { if (e.target.checked) boardPick.add(t.id); else boardPick.delete(t.id); } }), " ", t.title))) : null,
    h("div", { class: "actions" },
      h("button", { class: "btn primary", disabled: taskBusy === "new", onclick: () => taskPost("new", "/api/tasks", { title: titleBox.value, body: taskDraft.newBody || "", assignee: assignee.value, reviewer: reviewer.value || undefined, depends_on: [...boardPick] }, () => { boardNew = false; taskDraft.newTitle = ""; taskDraft.newBody = ""; boardPick.clear(); }) }, "Create task"),
      h("button", { class: "link", onclick: () => { boardNew = false; taskErr = null; render(); } }, "Close")),
    taskErrLine("new"));
}
const COLD_SHOWN = 12;
export function boardView(r) {
  const open = r.id;
  const mine = S.tasks;
  const newest = (a, b) => (a.id < b.id ? 1 : -1);
  const counts = S.tasks.filter(needsYou).length;
  const current = open ? mine.find(t => t.id === open) : null;
  const column = ([state, label]) => {
    const here = mine.filter(t => t.state === state).sort(newest);
    const cold = state === "done" || state === "cancelled";
    // Ready and Under way always show, so the board reads as a board; the rest appear when they hold something.
    if (!here.length && state !== "ready" && state !== "running") return null;
    return h("section", { class: "kb-col" + (!cold && state === "blocked" && here.length ? " hot" : "") },
      h("h2", {}, label, h("span", { class: "n" }, here.length)),
      h("div", { class: "kb-stack" },
        here.slice(0, cold ? COLD_SHOWN : here.length).map(t => taskCard(t, open === t.id)),
        here.length > COLD_SHOWN && cold ? h("div", { class: "kb-more" }, plural(here.length - COLD_SHOWN, "older task") + " not shown") : null,
        !here.length ? h("div", { class: "kb-empty" }, "None") : null));
  };
  return withBar(barView({ title: "Board",
    line: h("span", {}, counts ? plural(counts, "task waits", "tasks wait") + " for you." : mine.length ? "Tasks by state, newest first." : "Nothing on the board."),
    acts: h("button", { class: "link", "aria-expanded": boardNew ? "true" : "false", onclick: () => { boardNew = !boardNew; taskErr = null; render(); } }, "New task") }),
    h("main", { class: "board" },
      S.tasksError ? h("div", { class: "error-line" }, "Could not load the board: " + S.tasksError) : null,
      boardNew ? h("div", { style: "max-width:820px" }, newTaskForm()) : null,
      !mine.length && !boardNew ? h("div", { class: "empty" }, S.tasksLoaded ? "No tasks yet. Start one with New task." : S.tasksError ? null : "Loading…") : null,
      open && S.tasksLoaded && !current ? h("div", { class: "empty" }, "No such task.") : null,
      mine.length ? h("div", { class: "kb" }, BOARD.map(column)) : null,
      current ? taskModal(current) : null));
}

// For tests: no form open, no failure shown, nothing in flight, nothing typed.
export function resetForTest() {
  boardNew = false; taskErr = null; taskBusy = null;
  boardPick.clear();
  for (const k of Object.keys(taskDraft)) delete taskDraft[k];
}
