// The Board, the tasks plugin's page, written with the page SDK (docs/plugins.md, Pages written with the SDK): the boards (one per project,
// say) as tabs, then the chosen board's columns, the task view, and the new-task form. A React component drawn with the page's own React
// (`h` is createElement, so no build step); what it shows comes from the plugin's own routes (/api/plugins/tasks/...), read again on the
// plugin's `changed` event. The chosen board is kept in this browser; a task opened by its link shows its own board. The page's address is
// #/board, and #/board/<task id> opens a task over it.
import { Avatar, confirm, h, Icon, Markdown, Page, plural, Time, useApi, useCall, useEscape, useHouse, usePage, useRef, useState, who } from "/ui/app/sdk-v1.js";

export const sdk = 1;
// The page wants the whole width of the column: the columns scroll sideways.
export const wide = true;

const BOARD = [["todo", "Waiting on another task"], ["ready", "Ready"], ["running", "Under way"], ["review", "In review"], ["blocked", "Blocked"], ["done", "Done"], ["cancelled", "Cancelled"]];
const BLOCK_WHY = { question: "It needs your answer.", attempts: "It ended without being finished, three times.", reviews: "Too many rounds of changes.", dependency: "A task it depends on was cancelled.", assignee: "Its assignee is gone or lost the tasks tool.", stopped: "You stopped its run." };
const BLOCK_ACT = { question: "Answer", dependency: "Go without it", attempts: "Try again", stopped: "Try again" };
const BOARD_KEY = "bots.board";
const COLD_SHOWN = 12;
const COMMENTS_SHOWN = 4;

/** What waits on the owner: a blocked task, or one in review that is the owner's to decide. */
export const needsYou = (owner, t) => t.state === "blocked" || (t.state === "review" && (t.reviewer === owner || !t.message));

/** When a comment reaches whoever works on the task: the line beside the Comment button. */
export function commentReach(t) {
  if (t.state === "todo") return who(t.assignee) + " reads it when the task starts.";
  if (t.state === "ready") return who(t.assignee) + " reads it with the task.";
  const by = who(t.state === "review" ? t.reviewer : t.assignee);
  return t.waiting ? by + " reads it with the task." : by + " sees it before the task can be closed.";
}

function stateLine(owner, t) {
  if (t.state === "running") return t.waiting ? "in " + who(t.assignee) + "’s inbox" : who(t.assignee) + " is on it";
  if (t.state === "review") return t.reviewer === owner || !t.message ? "waiting for you" : t.waiting ? "in " + who(t.reviewer) + "’s inbox" : who(t.reviewer) + " is reviewing";
  if (t.state === "blocked") return BLOCK_WHY[t.block] || "blocked";
  return who(t.assignee);
}

const readChosen = () => { try { return localStorage.getItem(BOARD_KEY) || "main"; } catch { return "main"; } };
const keepChosen = id => { try { localStorage.setItem(BOARD_KEY, id); } catch { /* private mode */ } };

/** A select inside the page's picker, with its chevron. */
const picker = (label, value, options, onChange) => h("label", { className: "picker" }, label,
  h("select", { "aria-label": label, value, onChange: e => onChange(e.target.value) }, options.map(([v, text]) => h("option", { key: v, value: v }, text))),
  h("span", { className: "chev" }, h(Icon, { name: "chev", size: 14 })));

export default function Board() {
  const page = usePage();
  const { owner, personas } = useHouse();
  const read = useApi("tasks");
  const call = useCall();
  const [chosen, setChosen] = useState(readChosen);
  const [boardNew, setBoardNew] = useState(false);
  const [boardForm, setBoardForm] = useState(null);    // null, "new" or "rename": the one-line form under the tabs
  const [err, setErr] = useState(null);                // {id, text}: a failed action, shown where it was taken
  const [busy, setBusy] = useState(null);              // the task id (or "new", "board") with a request in flight: its buttons disabled
  const flight = useRef(null);                         // the same, read at once: a second click in the same moment finds it set
  const [draft, setDraft] = useState({});              // typed text
  const [deps, setDeps] = useState([]);                // dependencies ticked in the new-task form
  const [shownAll, setShownAll] = useState([]);        // tasks whose earlier comments are open
  const tasks = read.data ? read.data.tasks : [];
  const boards = read.data ? read.data.boards : [];
  const open = page.path[0] || null;
  useEscape(!!open, () => { location.hash = page.href(); });

  const typed = key => draft[key] || "";
  const type = (key, value) => setDraft(d => ({ ...d, [key]: value }));
  const choose = id => { setChosen(id); keepChosen(id); setBoardForm(null); setErr(null); };
  const boardName = id => (boards.find(b => b.id === id) || { name: "Main" }).name;
  // A task opened by its link shows on its own board.
  const linked = open ? tasks.find(t => t.id === open) : null;
  const board = linked ? linked.board || "main" : boards.some(b => b.id === chosen) ? chosen : "main";
  const takesTasks = personas.filter(p => p.id !== "admin" && p.tools.includes("tasks"));
  const hot = t => needsYou(owner.id, t);

  // One action at a time: the button stays disabled until it settles, so a double click makes one task.
  async function post(key, path, body, done) {
    if (flight.current) return;
    flight.current = key;
    setBusy(key);
    try { const out = await call(path, { body: body || {} }); setErr(null); if (done) done(out); }
    catch (e) { setErr({ id: key, text: e.message }); }
    flight.current = null;
    setBusy(null);
  }
  const act = (t, action, body, done) => post(t.id, "tasks/" + encodeURIComponent(t.id) + "/" + action, body, done);
  const errLine = key => (err && err.id === key ? h("div", { className: "error-line", role: "alert" }, err.text) : null);
  const area = (key, placeholder, rows = 2) => h("textarea", { rows, "data-key": key, placeholder, "aria-label": placeholder, value: typed(key), onChange: e => type(key, e.target.value) });
  const clear = key => () => setDraft(d => { const n = { ...d }; delete n[key]; return n; });

  // ---- boards ----
  function tabs() {
    const waiting = id => tasks.filter(t => (t.board || "main") === id && hot(t)).length;
    return h("div", { className: "kb-boards" },
      h("nav", { className: "set-tabs", "aria-label": "Boards" },
        boards.map(b => h("button", { key: b.id, className: "set-tab" + (b.id === board ? " on" : ""), "aria-current": b.id === board ? "page" : undefined, onClick: () => { if (page.path.length) location.hash = page.href(); choose(b.id); } },
          b.name, waiting(b.id) ? h("span", { className: "count" }, waiting(b.id)) : null))),
      h("button", { className: "link", "aria-expanded": boardForm === "new", onClick: () => { setBoardForm(boardForm === "new" ? null : "new"); setErr(null); type("boardName", ""); } }, "New board"),
      h("button", { className: "link", onClick: () => { setBoardForm(boardForm === "rename" ? null : "rename"); setErr(null); type("boardName", boardName(board)); } }, "Rename"),
      board !== "main" ? h("button", { className: "link", onClick: () => confirm({ title: "Delete the board " + boardName(board) + "?", body: "Only a board with no open task can go. Its done and cancelled tasks move to " + boardName("main") + ".", confirm: "Delete board", cancel: "Keep it", danger: true,
        run: async () => { await call("boards/" + encodeURIComponent(board) + "/delete", { body: {} }); choose("main"); } }) }, "Delete") : null);
  }
  function nameForm() {
    if (!boardForm) return null;
    const isNew = boardForm === "new";
    const submit = () => (isNew
      ? post("board", "boards", { name: typed("boardName") }, b => { setBoardForm(null); type("boardName", ""); if (b && b.id) choose(b.id); })
      : post("board", "boards/" + encodeURIComponent(board), { name: typed("boardName") }, () => { setBoardForm(null); type("boardName", ""); }));
    return h("div", { className: "tk-form kb-board-form" },
      h("input", { type: "text", maxLength: 60, placeholder: isNew ? "Name, like a project" : "Name", "aria-label": "Board name", "data-key": "board-name", value: typed("boardName"), onChange: e => type("boardName", e.target.value), onKeyDown: e => { if (e.key === "Enter") submit(); } }),
      h("div", { className: "actions" },
        h("button", { className: "btn primary", disabled: busy === "board", onClick: submit }, isNew ? "Make board" : "Rename board"),
        h("button", { className: "link", onClick: () => { setBoardForm(null); setErr(null); } }, "Close")),
      errLine("board"));
  }

  // ---- a task ----
  function actions(t) {
    const out = [];
    // A lost assignee has one way on: someone else. Out of review rounds, the owner decides the result.
    if (t.state === "blocked" && t.block === "assignee") out.push(h("p", { key: "lost", className: "muted" }, "Give it to someone else, or cancel it."));
    else if (t.state === "blocked" && t.block !== "reviews") {
      const key = "answer:" + t.id;
      out.push(h("div", { key: "answer" }, area(key, t.block === "question" ? "Your answer" : "A note for the next attempt (optional)"),
        h("div", { className: "actions" }, h("button", { className: "btn primary", disabled: busy === t.id, onClick: () => act(t, "answer", { text: typed(key) }, clear(key)) }, BLOCK_ACT[t.block] || "Try again"))));
    }
    if (t.state === "review" || (t.state === "blocked" && t.block === "reviews")) {
      const key = "note:" + t.id;
      out.push(h("div", { key: "review" }, area(key, "A note: what to change, or why it is good"),
        h("div", { className: "actions" },
          h("button", { className: "btn primary", disabled: busy === t.id, onClick: () => act(t, "review", { verdict: "approve", note: typed(key) }, clear(key)) }, "Approve"),
          h("button", { className: "btn", disabled: busy === t.id, onClick: () => act(t, "review", { verdict: "changes", note: typed(key) }, clear(key)) }, "Ask for changes"))));
    }
    // A comment on an open task that is not blocked (that one takes an answer) and not waiting on your own review (that one takes a note).
    const ownReview = t.state === "review" && (t.reviewer === owner.id || !t.message);
    if (["todo", "ready", "running", "review"].includes(t.state) && !ownReview) {
      const key = "comment:" + t.id;
      out.push(h("div", { key: "comment" }, area(key, "A comment for " + who(t.state === "review" ? t.reviewer : t.assignee)),
        h("div", { className: "actions" },
          h("button", { className: "btn", disabled: busy === t.id, onClick: () => act(t, "comment", { text: typed(key) }, clear(key)) }, "Comment"),
          h("span", { className: "faint" }, commentReach(t)))));
    }
    const canAssign = t.state === "todo" || t.state === "ready" || t.state === "blocked";
    const cancelable = t.state !== "done" && t.state !== "cancelled";
    if (canAssign || cancelable || boards.length > 1) out.push(h("div", { key: "more", className: "actions" },
      canAssign ? picker("Assign to", t.assignee, takesTasks.map(p => [p.id, who(p.id)]), v => act(t, "assign", { assignee: v })) : null,
      boards.length > 1 ? picker("Board", t.board || "main", boards.map(b => [b.id, b.name]), v => act(t, "board", { board: v })) : null,
      cancelable ? h("button", { className: "link", title: "A run already going ends its turn and finds it cancelled.", disabled: busy === t.id, onClick: () => confirm({ title: "Cancel this task?", body: "A run already on it finishes its turn first.", confirm: "Cancel task", cancel: "Keep it", danger: true, run: () => act(t, "cancel", {}) }) }, "Cancel task") : null));
    out.push(h("div", { key: "err" }, errLine(t.id)));
    return out;
  }
  // The thread: yours set apart, the newest few shown and the rest behind one link.
  function thread(t, comments) {
    const hidden = shownAll.includes(t.id) ? 0 : Math.max(0, comments.length - COMMENTS_SHOWN);
    return h("div", { className: "tk-thread" },
      hidden ? h("button", { className: "link", onClick: () => setShownAll(s => [...s, t.id]) }, "Show " + plural(hidden, "earlier comment")) : null,
      comments.slice(hidden).map((c, i) => h("div", { key: i, className: "tk-comment" + (c.by === owner.id ? " mine" : "") },
        h("div", { className: "faint" }, c.by === owner.id ? "You" : who(c.by), " · ", h(Time, { at: c.at })), h(Markdown, { text: c.text }))));
  }
  function detail(t) {
    const title = id => (tasks.find(x => x.id === id) || { title: id }).title;
    // The open question shows above; its copy among the comments is history for later.
    const comments = t.state === "blocked" && t.question ? t.comments.filter(c => !(c.by === t.assignee && c.text === t.question)) : t.comments;
    return h("div", { className: "tk-detail" },
      h(Markdown, { text: t.body }),
      h("div", { className: "tk-facts" },
        h("span", null, "for " + who(t.assignee)),
        h("span", null, "made by " + who(t.creator)),
        t.reviewer ? h("span", null, "reviewer " + who(t.reviewer)) : null,
        t.attempts ? h("span", null, plural(t.attempts, "attempt")) : null,
        h("span", null, h(Time, { at: t.created }))),
      t.depends_on.length ? h("div", { className: "tk-facts" }, "Depends on ", t.depends_on.map(id => h("a", { key: id, href: page.href(id) }, title(id)))) : null,
      t.state === "blocked" && t.question ? [h("div", { key: "qh", className: "about-h" }, who(t.assignee) + " asks"), h(Markdown, { key: "q", text: t.question })] : null,
      t.result ? [h("div", { key: "rh", className: "about-h" }, "Result"), h(Markdown, { key: "r", text: t.result })] : null,
      comments.length ? [h("div", { key: "ch", className: "about-h" }, "Comments"), h("div", { key: "c" }, thread(t, comments))] : null,
      actions(t));
  }
  const card = t => {
    const person = t.state === "review" && t.reviewer ? t.reviewer : t.assignee;
    return h("a", { key: t.id, className: "tk-card" + (open === t.id ? " on" : "") + (t.state === "done" || t.state === "cancelled" ? " cold" : ""), href: page.href(t.id) },
      h("span", { className: "tt" }, t.title),
      h("span", { className: "foot" }, h(Avatar, { id: person, size: "sm" }), h("span", { className: "meta" + (hot(t) ? " hot" : "") }, stateLine(owner.id, t))));
  };
  // The task in a full view over the board. Its address is the page's with the task's id, so a link from a chat opens it too.
  const modal = t => h("div", { className: "tk-modal", role: "dialog", "aria-modal": "true", "aria-label": t.title, "data-keep-scroll": "" },
    h("div", { className: "in" },
      h("div", { className: "top-row" },
        h("span", { className: hot(t) ? "hot" : "" }, (BOARD.find(b => b[0] === t.state) || [0, t.state])[1] + " · " + stateLine(owner.id, t)),
        h("a", { className: "link", href: page.href() }, "Close")),
      h("h1", null, t.title),
      detail(t)));
  function newForm() {
    if (!takesTasks.length) return h("div", { className: "tk-form" }, h("div", { className: "empty" }, "No persona can take tasks yet. Ask Admin to give one the tasks tool."));
    const assignee = takesTasks.some(p => p.id === draft.newFor) ? draft.newFor : takesTasks[0].id;
    const reviewer = draft.newReviewer || "";
    const openTasks = tasks.filter(t => t.state !== "done" && t.state !== "cancelled");
    const done = () => { setBoardNew(false); setDraft(d => ({ ...d, newTitle: "", newBody: "" })); setDeps([]); };
    return h("div", { className: "tk-form" },
      h("input", { type: "text", maxLength: 120, placeholder: "Title", "aria-label": "Title", "data-key": "new-title", value: typed("newTitle"), onChange: e => type("newTitle", e.target.value) }),
      area("newBody", "What to do, with files by path and what to deliver", 4),
      h("div", { className: "actions" },
        picker("For", assignee, takesTasks.map(p => [p.id, who(p.id)]), v => type("newFor", v)),
        picker("Review by", reviewer, [["", "no review"], [owner.id, "you"], ...takesTasks.map(p => [p.id, who(p.id)])], v => type("newReviewer", v))),
      openTasks.length ? h("div", { className: "tk-deps" }, h("div", { className: "faint" }, "Start after"),
        openTasks.map(t => h("label", { key: t.id }, h("input", { type: "checkbox", checked: deps.includes(t.id), onChange: e => setDeps(d => (e.target.checked ? [...d, t.id] : d.filter(x => x !== t.id))) }), " ", t.title))) : null,
      h("div", { className: "actions" },
        h("button", { className: "btn primary", disabled: busy === "new", onClick: () => post("new", "tasks", { title: typed("newTitle"), body: typed("newBody"), assignee, reviewer: reviewer || undefined, depends_on: deps, board }, done) }, "Create task"),
        h("button", { className: "link", onClick: () => { setBoardNew(false); setErr(null); } }, "Close")),
      errLine("new"));
  }

  // ---- the page ----
  const mine = tasks.filter(t => (t.board || "main") === board);
  const newest = (a, b) => (a.id < b.id ? 1 : -1);
  const counts = mine.filter(hot).length;
  const column = ([state, label]) => {
    const here = mine.filter(t => t.state === state).sort(newest);
    const cold = state === "done" || state === "cancelled";
    // Ready and Under way always show, so the board reads as a board; the rest appear when they hold something.
    if (!here.length && state !== "ready" && state !== "running") return null;
    return h("section", { key: state, className: "kb-col" + (!cold && state === "blocked" && here.length ? " hot" : "") },
      h("h2", null, label, h("span", { className: "n" }, here.length)),
      h("div", { className: "kb-stack" },
        here.slice(0, cold ? COLD_SHOWN : here.length).map(card),
        here.length > COLD_SHOWN && cold ? h("div", { className: "kb-more" }, plural(here.length - COLD_SHOWN, "older task") + " not shown") : null,
        !here.length ? h("div", { className: "kb-empty" }, "None") : null));
  };
  const many = boards.length > 1;
  const loaded = read.ready;
  return h(Page, {
    title: many ? boardName(board) : "Board",
    line: h("span", null, counts ? plural(counts, "task waits", "tasks wait") + " for you." : mine.length ? "Tasks by state, newest first." : "Nothing on the board."),
    acts: h("button", { className: "link", "aria-expanded": boardNew, onClick: () => { setBoardNew(!boardNew); setErr(null); } }, "New task"),
    className: "board wide",
  },
    read.error ? h("div", { className: "error-line" }, "Could not load the board: " + read.error) : null,
    loaded ? tabs() : null,
    nameForm(),
    boardNew ? h("div", { style: { maxWidth: 820 } }, newForm()) : null,
    !mine.length && !boardNew ? h("div", { className: "empty" }, loaded ? (many ? "Nothing on this board yet. Start one with New task." : "No tasks yet. Start one with New task.") : read.error ? null : "Loading…") : null,
    open && loaded && !linked ? h("div", { className: "empty" }, "No such task.") : null,
    mine.length ? h("div", { className: "kb" }, BOARD.map(column)) : null,
    linked ? modal(linked) : null);
}
