// The Board, the tasks plugin's page (docs/plugins.md, the page's context): the boards (one per project, say) as tabs, then the chosen board's
// columns, the task view, and the new-task form. It imports nothing of the core: everything it draws with comes in `ctx`, and what it shows comes
// from the plugin's own routes (ctx.api: /api/plugins/tasks/...). The chosen board is kept in this browser; a task opened by its link shows its
// own board. The page's address is #/board, and #/board/<task id> opens a task over it.

// ---- what the page holds ----
let C = null;                // the context of the last call: the drawing helpers and the house
const data = { tasks: [], boards: [], loaded: false, error: "" };
const BOARD = [["todo", "Waiting on another task"], ["ready", "Ready"], ["running", "Under way"], ["review", "In review"], ["blocked", "Blocked"], ["done", "Done"], ["cancelled", "Cancelled"]];
const BLOCK_WHY = { question: "It needs your answer.", attempts: "It ended without being finished, three times.", reviews: "Too many rounds of changes.", dependency: "A task it depends on was cancelled.", assignee: "Its assignee is gone or lost the tasks tool.", stopped: "You stopped its run." };
const BLOCK_ACT = { question: "Answer", dependency: "Go without it", attempts: "Try again", stopped: "Try again" };
const BOARD_KEY = "bots.board";
const COLD_SHOWN = 12;
const COMMENTS_SHOWN = 4;
const shownAll = new Set(); // tasks whose earlier comments are open
let boardNew = false;
let chosen = null;           // the board shown; read once from this browser, then kept here
let boardForm = null;        // null, "new", or "rename": the one-line form under the tabs
let taskErr = null;          // {id, text}: a failed action, shown where it was taken ("new" for the form, "board" for the boards)
let taskBusy = null;         // the task id (or "new", "board") with a request in flight: its buttons stay disabled across renders
const boardPick = new Set(); // dependencies ticked in the new-task form
const taskDraft = {};        // typed text, kept across renders

// The page wants the whole width of the column: the columns scroll sideways.
export const wide = true;

export const needsYou = t => t.state === "blocked" || (t.state === "review" && (t.reviewer === C.owner().id || !t.message));

async function reload() {
  try {
    const d = await C.api("tasks");
    data.tasks = d.tasks; data.boards = d.boards; data.error = ""; data.loaded = true;
  } catch (e) { data.error = e.message; }
}

// ---- the page's hooks ----
export async function load(ctx) { C = ctx; await reload(); }
// The plugin's own event: a task or a board changed (HouseEnv.emit "changed").
export async function event(ctx, e) { C = ctx; if (e.type === "changed") { await reload(); ctx.rerender(); } }
// Escape closes an open task.
export function escape(ctx) { if (!ctx.path.length) return false; location.hash = ctx.href(); return true; }
export function leave() { boardNew = false; boardForm = null; taskErr = null; }

// ---- boards ----
function chosenBoard() {
  if (chosen === null) { try { chosen = localStorage.getItem(BOARD_KEY) || "main"; } catch (_) { chosen = "main"; } }
  return data.boards.some(b => b.id === chosen) ? chosen : "main";
}
export function chooseBoard(id) {
  chosen = id; boardForm = null; taskErr = null;
  try { localStorage.setItem(BOARD_KEY, id); } catch (_) {}
  if (C) C.rerender();
}
const boardName = id => (data.boards.find(b => b.id === id) || { name: "Main" }).name;

// One action at a time: the button stays disabled until it settles, so a double click makes one task.
async function post(key, path, body, done) {
  if (taskBusy) return;
  taskBusy = key;
  C.rerender();
  try { const out = await C.api(path, { method: "POST", body: JSON.stringify(body || {}) }); taskErr = null; if (done) done(out); }
  catch (err) { taskErr = { id: key, text: err.message }; }
  taskBusy = null;
  await reload();
  C.rerender();
}
const taskAct = (t, action, body, done) => post(t.id, "tasks/" + encodeURIComponent(t.id) + "/" + action, body, done);
const errLine = key => taskErr && taskErr.id === key ? C.h("div", { class: "error-line", role: "alert" }, taskErr.text) : null;
const draftArea = (key, placeholder, rows = 2) => C.h("textarea", { rows, "data-key": key, placeholder, "aria-label": placeholder, oninput: e => { taskDraft[key] = e.target.value; } }, taskDraft[key] || "");
// Who can take a task: a persona (not Admin) that holds the plugin's opt-in.
const takesTasks = () => C.personas().filter(p => p.id !== "admin" && p.tools.includes("tasks"));

function boardTabs(current) {
  const { h } = C;
  const waiting = id => data.tasks.filter(t => (t.board || "main") === id && needsYou(t)).length;
  return h("div", { class: "kb-boards" },
    h("nav", { class: "set-tabs", "aria-label": "Boards" },
      data.boards.map(b => h("button", { class: "set-tab" + (b.id === current ? " on" : ""), ...(b.id === current ? { "aria-current": "page" } : {}), onclick: () => { if (C.path.length) location.hash = C.href(); chooseBoard(b.id); } },
        b.name, waiting(b.id) ? h("span", { class: "count" }, waiting(b.id)) : null))),
    h("button", { class: "link", "aria-expanded": boardForm === "new" ? "true" : "false", onclick: () => { boardForm = boardForm === "new" ? null : "new"; taskErr = null; taskDraft.boardName = ""; C.rerender(); } }, "New board"),
    h("button", { class: "link", onclick: () => { boardForm = boardForm === "rename" ? null : "rename"; taskErr = null; taskDraft.boardName = boardName(current); C.rerender(); } }, "Rename"),
    current !== "main" ? h("button", { class: "link", onclick: () => C.confirm({ title: "Delete the board " + boardName(current) + "?", body: "Only a board with no open task can go. Its done and cancelled tasks move to " + boardName("main") + ".", confirm: "Delete board", cancel: "Keep it", danger: true,
      run: async () => { await C.api("boards/" + encodeURIComponent(current) + "/delete", { method: "POST", body: "{}" }); chooseBoard("main"); await reload(); } }) }, "Delete") : null);
}
function boardNameForm(current) {
  if (!boardForm) return null;
  const { h } = C;
  const isNew = boardForm === "new";
  const submit = () => isNew
    ? post("board", "boards", { name: box.value }, b => { boardForm = null; taskDraft.boardName = ""; if (b && b.id) chooseBoard(b.id); })
    : post("board", "boards/" + encodeURIComponent(current), { name: box.value }, () => { boardForm = null; taskDraft.boardName = ""; });
  const box = h("input", { type: "text", maxlength: 60, placeholder: isNew ? "Name, like a project" : "Name", "aria-label": "Board name", "data-key": "board-name", value: taskDraft.boardName || "", oninput: e => { taskDraft.boardName = e.target.value; },
    onkeydown: e => { if (e.key === "Enter") submit(); } });
  return h("div", { class: "tk-form kb-board-form" },
    box,
    h("div", { class: "actions" },
      h("button", { class: "btn primary", disabled: taskBusy === "board", onclick: submit }, isNew ? "Make board" : "Rename board"),
      h("button", { class: "link", onclick: () => { boardForm = null; taskErr = null; C.rerender(); } }, "Close")),
    errLine("board"));
}

// ---- a task ----
function taskStateLine(t) {
  const { who } = C;
  if (t.state === "running") return t.waiting ? "in " + who(t.assignee) + "’s inbox" : who(t.assignee) + " is on it";
  if (t.state === "review") return t.reviewer === C.owner().id || !t.message ? "waiting for you" : t.waiting ? "in " + who(t.reviewer) + "’s inbox" : who(t.reviewer) + " is reviewing";
  if (t.state === "blocked") return BLOCK_WHY[t.block] || "blocked";
  return who(t.assignee);
}
function taskActions(t) {
  const { h, icon, who } = C;
  const out = [];
  // A lost assignee has one way on: someone else. Out of review rounds, the owner decides the result.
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
  // A comment on an open task that is not blocked (that one takes an answer) and not waiting on your own review (that one takes a note).
  const ownReview = t.state === "review" && (t.reviewer === C.owner().id || !t.message);
  if (["todo", "ready", "running", "review"].includes(t.state) && !ownReview) {
    const key = "comment:" + t.id;
    out.push(draftArea(key, "A comment for " + who(t.state === "review" ? t.reviewer : t.assignee)));
    out.push(h("div", { class: "actions" },
      h("button", { class: "btn", disabled: taskBusy === t.id, onclick: () => taskAct(t, "comment", { text: taskDraft[key] || "" }, () => { delete taskDraft[key]; }) }, "Comment"),
      h("span", { class: "faint" }, commentReach(t))));
  }
  const canAssign = t.state === "todo" || t.state === "ready" || t.state === "blocked";
  const cancelable = t.state !== "done" && t.state !== "cancelled";
  if (canAssign || cancelable || data.boards.length > 1) out.push(h("div", { class: "actions" },
    canAssign ? h("label", { class: "picker" }, "Assign to",
      h("select", { "aria-label": "Assign to", onchange: e => taskAct(t, "assign", { assignee: e.target.value }) },
        takesTasks().map(p => h("option", { value: p.id, selected: p.id === t.assignee }, who(p.id)))),
      h("span", { class: "chev" }, icon("chev", 14))) : null,
    data.boards.length > 1 ? h("label", { class: "picker" }, "Board",
      h("select", { "aria-label": "Board", onchange: e => taskAct(t, "board", { board: e.target.value }) },
        data.boards.map(b => h("option", { value: b.id, selected: b.id === (t.board || "main") }, b.name))),
      h("span", { class: "chev" }, icon("chev", 14))) : null,
    cancelable ? h("button", { class: "link", title: "A run already going ends its turn and finds it cancelled.", disabled: taskBusy === t.id, onclick: () => C.confirm({ title: "Cancel this task?", body: "A run already on it finishes its turn first.", confirm: "Cancel task", cancel: "Keep it", danger: true, run: () => taskAct(t, "cancel", {}) }) }, "Cancel task") : null));
  out.push(errLine(t.id));
  return out;
}
// When a comment reaches whoever works on the task: the line beside the Comment button.
export function commentReach(t) {
  const { who } = C;
  if (t.state === "todo") return who(t.assignee) + " reads it when the task starts.";
  if (t.state === "ready") return who(t.assignee) + " reads it with the task.";
  const by = who(t.state === "review" ? t.reviewer : t.assignee);
  return t.waiting ? by + " reads it with the task." : by + " sees it before the task can be closed.";
}
// The thread: yours set apart, the newest few shown and the rest behind one link.
function commentList(t, comments) {
  const { h, md, who, time } = C;
  const hidden = shownAll.has(t.id) ? 0 : Math.max(0, comments.length - COMMENTS_SHOWN);
  return h("div", { class: "tk-thread" },
    hidden ? h("button", { class: "link", onclick: () => { shownAll.add(t.id); C.rerender(); } }, "Show " + C.plural(hidden, "earlier comment")) : null,
    comments.slice(hidden).map(c => h("div", { class: "tk-comment" + (c.by === C.owner().id ? " mine" : "") },
      h("div", { class: "faint" }, c.by === C.owner().id ? "You" : who(c.by), " · ", time(c.at)), md(c.text))));
}
function taskDetail(t) {
  const { h, md, who, time, plural } = C;
  const title = id => (data.tasks.find(x => x.id === id) || { title: id }).title;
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
    t.depends_on.length ? h("div", { class: "tk-facts" }, "Depends on ", t.depends_on.map(id => h("a", { href: C.href(id) }, title(id)))) : null,
    t.state === "blocked" && t.question ? [h("div", { class: "about-h" }, who(t.assignee) + " asks"), md(t.question)] : null,
    t.result ? [h("div", { class: "about-h" }, "Result"), md(t.result)] : null,
    comments.length ? [h("div", { class: "about-h" }, "Comments"), commentList(t, comments)] : null,
    taskActions(t));
}
function taskCard(t, open) {
  const { h, avatar } = C;
  const person = t.state === "review" && t.reviewer ? t.reviewer : t.assignee;
  return h("a", { class: "tk-card" + (open ? " on" : "") + (t.state === "done" || t.state === "cancelled" ? " cold" : ""), href: C.href(t.id) },
    h("span", { class: "tt" }, t.title),
    h("span", { class: "foot" }, avatar(person, "sm"),
      h("span", { class: "meta" + (needsYou(t) ? " hot" : "") }, taskStateLine(t))));
}
// The task in a full view over the board. Its address is the page's with the task's id, so a link from a chat opens it too.
function taskModal(t) {
  const { h } = C;
  return h("div", { class: "tk-modal", role: "dialog", "aria-modal": "true", "aria-label": t.title, "data-keep-scroll": "" },
    h("div", { class: "in" },
      h("div", { class: "top-row" },
        h("span", { class: needsYou(t) ? "hot" : "" }, (BOARD.find(b => b[0] === t.state) || [0, t.state])[1] + " · " + taskStateLine(t)),
        h("a", { class: "link", href: C.href() }, "Close")),
      h("h1", {}, t.title),
      taskDetail(t)));
}
function newTaskForm(board) {
  const { h, icon, who } = C;
  const people = takesTasks();
  if (!people.length) return h("div", { class: "tk-form" }, h("div", { class: "empty" }, "No persona can take tasks yet. Ask Admin to give one the tasks tool."));
  // Kept in the draft: a live re-render must not quietly put the choice back.
  const pick = (key, label, options) => h("select", { "aria-label": label, onchange: e => { taskDraft[key] = e.target.value; } },
    options.map(([v, text]) => h("option", { value: v, selected: (taskDraft[key] || "") === v }, text)));
  if (!people.some(p => p.id === taskDraft.newFor)) taskDraft.newFor = people[0].id;
  const assignee = pick("newFor", "Assignee", people.map(p => [p.id, who(p.id)]));
  const reviewer = pick("newReviewer", "Reviewer", [["", "no review"], [C.owner().id, "you"], ...people.map(p => [p.id, who(p.id)])]);
  const titleBox = h("input", { type: "text", maxlength: 120, placeholder: "Title", "aria-label": "Title", "data-key": "new-title", value: taskDraft.newTitle || "", oninput: e => { taskDraft.newTitle = e.target.value; } });
  const open = data.tasks.filter(t => t.state !== "done" && t.state !== "cancelled");
  return h("div", { class: "tk-form" },
    titleBox,
    draftArea("newBody", "What to do, with files by path and what to deliver", 4),
    h("div", { class: "actions" },
      h("label", { class: "picker" }, "For", assignee, h("span", { class: "chev" }, icon("chev", 14))),
      h("label", { class: "picker" }, "Review by", reviewer, h("span", { class: "chev" }, icon("chev", 14)))),
    open.length ? h("div", { class: "tk-deps" }, h("div", { class: "faint" }, "Start after"),
      open.map(t => h("label", {}, h("input", { type: "checkbox", checked: boardPick.has(t.id), onchange: e => { if (e.target.checked) boardPick.add(t.id); else boardPick.delete(t.id); } }), " ", t.title))) : null,
    h("div", { class: "actions" },
      h("button", { class: "btn primary", disabled: taskBusy === "new", onclick: () => post("new", "tasks", { title: titleBox.value, body: taskDraft.newBody || "", assignee: assignee.value, reviewer: reviewer.value || undefined, depends_on: [...boardPick], board }, () => { boardNew = false; taskDraft.newTitle = ""; taskDraft.newBody = ""; boardPick.clear(); }) }, "Create task"),
      h("button", { class: "link", onclick: () => { boardNew = false; taskErr = null; C.rerender(); } }, "Close")),
    errLine("new"));
}

// ---- the page ----
export function view(ctx) {
  C = ctx;
  const { h, plural } = ctx;
  const open = ctx.path[0] || null;
  // A task opened by its link shows on its own board.
  const linked = open ? data.tasks.find(t => t.id === open) : null;
  if (linked && (linked.board || "main") !== chosenBoard()) { chosen = linked.board || "main"; try { localStorage.setItem(BOARD_KEY, chosen); } catch (_) {} }
  const board = chosenBoard();
  const mine = data.tasks.filter(t => (t.board || "main") === board);
  const newest = (a, b) => (a.id < b.id ? 1 : -1);
  const counts = mine.filter(needsYou).length;
  const current = linked;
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
  const many = data.boards.length > 1;
  return ctx.withBar(ctx.barView({ title: many ? boardName(board) : "Board",
    line: h("span", {}, counts ? plural(counts, "task waits", "tasks wait") + " for you." : mine.length ? "Tasks by state, newest first." : "Nothing on the board."),
    acts: h("button", { class: "link", "aria-expanded": boardNew ? "true" : "false", onclick: () => { boardNew = !boardNew; taskErr = null; ctx.rerender(); } }, "New task") }),
    h("main", { class: "board wide" },
      data.error ? h("div", { class: "error-line" }, "Could not load the board: " + data.error) : null,
      data.loaded ? boardTabs(board) : null,
      boardNameForm(board),
      boardNew ? h("div", { style: "max-width:820px" }, newTaskForm(board)) : null,
      !mine.length && !boardNew ? h("div", { class: "empty" }, data.loaded ? (many ? "Nothing on this board yet. Start one with New task." : "No tasks yet. Start one with New task.") : data.error ? null : "Loading…") : null,
      open && data.loaded && !current ? h("div", { class: "empty" }, "No such task.") : null,
      mine.length ? h("div", { class: "kb" }, BOARD.map(column)) : null,
      current ? taskModal(current) : null));
}

// For tests: no form open, no failure shown, nothing in flight, nothing typed, nothing loaded.
export function resetForTest() {
  boardNew = false; taskErr = null; taskBusy = null; chosen = null; boardForm = null; C = null;
  data.tasks = []; data.boards = []; data.loaded = false; data.error = "";
  boardPick.clear(); shownAll.clear();
  for (const k of Object.keys(taskDraft)) delete taskDraft[k];
}
// For tests: what the page shows, as the routes would give it.
export function setDataForTest(d) { Object.assign(data, { loaded: true, error: "" }, d); }
