// The Board, the tasks plugin's page, written with the page SDK (docs/plugins.md, Pages written with the SDK): the boards (one per project,
// say) as tabs, then the chosen board's columns, the task view, and the new-task form. A React component drawn with the page's own React
// (`h` is createElement, so no build step); what it shows comes from the plugin's own routes (/api/plugins/tasks/...), read again on the
// plugin's `changed` event. The boards' tabs, Boards and New task sit in the page's bar. The chosen board is kept in this browser; a task
// opened by its link shows its own board. The page's address is #/board, and #/board/<task id> opens a task in a side panel over it; New
// task and Boards open side panels of their own. A card dragged onto a lane does what the task's panel would there, and nothing else.
import { Avatar, confirm, h, Icon, Markdown, Page, Panel, plural, Time, useApi, useCall, useEffect, useHouse, usePage, useRef, useState, who } from "/ui/app/sdk-v1.js";

export const sdk = 1;
// The page wants the whole width of the column: the columns scroll sideways.
export const wide = true;

const BOARD = [["todo", "Waiting on another task"], ["ready", "Ready"], ["running", "Under way"], ["review", "In review"], ["blocked", "Blocked"], ["done", "Done"], ["cancelled", "Cancelled"]];
const BLOCK_WHY = { question: "It needs your answer.", attempts: "It ended without being finished, three times.", reviews: "Too many rounds of changes.", dependency: "A task it depends on was cancelled.", assignee: "Its assignee is gone or lost the tasks tool.", stopped: "You stopped its run." };
const BLOCK_ACT = { question: "Answer", dependency: "Go without it", attempts: "Try again", stopped: "Try again" };
const BOARD_KEY = "bots.board";
const BOT_KEY = "bots.board.bot";
const COLD_SHOWN = 12;
const COMMENTS_SHOWN = 4;
// A phone drags nothing: a touch scrolls the board, and the panel's buttons do the rest, as they do for the keyboard.
const PHONE = "(max-width: 760px)";
const onPhone = () => typeof matchMedia === "function" && matchMedia(PHONE).matches;

/**
 * What dropping a card on a lane does: one of the owner's own actions on the task, or null where a drop is not allowed. Onto Cancelled
 * an open task is cancelled; onto Ready a done or cancelled one is reopened, and a blocked one goes on as its panel's button would, or
 * opens its panel when it needs words (an answer).
 */
export function dropAction(t, lane) {
  const closed = t.state === "done" || t.state === "cancelled";
  if (lane === "cancelled") return closed ? null : "cancel";
  if (lane !== "ready") return null;
  if (closed) return "reopen";
  if (t.state === "blocked" && BLOCK_ACT[t.block]) return t.block === "question" ? "open" : "answer";
  return null;
}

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

const readKept = (key, none) => () => { try { return localStorage.getItem(key) || none; } catch { return none; } };
const keep = (key, id) => { try { localStorage.setItem(key, id); } catch { /* private mode */ } };
const readChosen = readKept(BOARD_KEY, "main");
const keepChosen = id => keep(BOARD_KEY, id);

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
  const [bot, setBot] = useState(readKept(BOT_KEY, ""));  // the bot the lanes are filtered to, "" for all
  const [side, setSide] = useState(null);              // null, "new" (New task) or "boards" (Boards): the side panel open over the board
  const [err, setErr] = useState(null);                // {id, text}: a failed action, shown where it was taken
  const [busy, setBusy] = useState(null);              // the task id (or "new", "board") with a request in flight: its buttons disabled
  const flight = useRef(null);                         // the same, read at once: a second click in the same moment finds it set
  const [draft, setDraft] = useState({});              // typed text
  const [deps, setDeps] = useState([]);                // dependencies ticked in the new-task form
  const [shownAll, setShownAll] = useState([]);        // tasks whose earlier comments are open
  const [dragging, setDragging] = useState(null);      // the id of the card being dragged
  const [over, setOver] = useState(null);              // the lane it is over, when that lane takes it
  const tasks = read.data ? read.data.tasks : [];
  const boards = read.data ? read.data.boards : [];
  const open = page.path[0] || null;

  const typed = key => draft[key] || "";
  const type = (key, value) => setDraft(d => ({ ...d, [key]: value }));
  const choose = id => { setChosen(id); keepChosen(id); setErr(null); };
  // One side panel at a time: opening New task or Boards closes an open task, and closing goes back to the board.
  const openSide = which => { if (page.path.length) location.hash = page.href(); setErr(null); setSide(which); };
  const closeSide = () => { setSide(null); setErr(null); };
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
  // The boards as tabs in the bar, each with how many of its tasks wait for you; one board needs none.
  function tabs() {
    if (boards.length < 2) return null;
    const waiting = id => tasks.filter(t => (t.board || "main") === id && hot(t)).length;
    return h("nav", { className: "set-tabs kb-tabs", "aria-label": "Boards" },
      boards.map(b => h("button", { key: b.id, className: "set-tab" + (b.id === board ? " on" : ""), "aria-current": b.id === board ? "page" : undefined, onClick: () => { if (page.path.length) location.hash = page.href(); choose(b.id); } },
        b.name, waiting(b.id) ? h("span", { className: "count" }, waiting(b.id)) : null)));
  }
  // Boards, in a side panel: make one, rename the one shown, delete it.
  function boardsPanel() {
    const make = () => post("board", "boards", { name: typed("boardName") }, b => { type("boardName", ""); if (b && b.id) { choose(b.id); closeSide(); } });
    const rename = () => post("rename", "boards/" + encodeURIComponent(board), { name: typed("boardRename") || boardName(board) }, clear("boardRename"));
    const field = (key, label, value, onEnter) => h("input", { type: "text", maxLength: 60, placeholder: label, "aria-label": label, "data-key": key, value, onChange: e => type(key, e.target.value), onKeyDown: e => { if (e.key === "Enter") onEnter(); } });
    return h(Panel, { label: "Boards", onClose: closeSide },
      h("h1", { className: "tk-title" }, "Boards"),
      h("p", { className: "muted" }, "A board for each project keeps its tasks apart. The tabs in the bar switch between them."),
      h("div", { className: "about-h" }, "New board"),
      h("div", { className: "tk-form" }, field("boardName", "Name, like a project", typed("boardName"), make),
        h("div", { className: "actions" }, h("button", { className: "btn primary", disabled: busy === "board", onClick: make }, "Make board")),
        errLine("board")),
      h("div", { className: "about-h" }, "This board, " + boardName(board)),
      h("div", { className: "tk-form" }, field("boardRename", "Name", draft.boardRename === undefined ? boardName(board) : draft.boardRename, rename),
        h("div", { className: "actions" },
          h("button", { className: "btn", disabled: busy === "rename", onClick: rename }, "Rename"),
          board !== "main" ? h("button", { className: "link", onClick: () => confirm({ title: "Delete the board " + boardName(board) + "?", body: "Only a board with no open task can go. Its done and cancelled tasks move to " + boardName("main") + ".", confirm: "Delete board", cancel: "Keep it", danger: true,
            run: async () => { await call("boards/" + encodeURIComponent(board) + "/delete", { body: {} }); choose("main"); } }) }, "Delete board") : h("span", { className: "faint" }, "The first board stays.")),
        errLine("rename")));
  }

  // ---- a task ----
  const cancelTask = t => confirm({ title: "Cancel this task?", body: "A run already on it finishes its turn first.", confirm: "Cancel task", cancel: "Keep it", danger: true, run: () => act(t, "cancel", {}) });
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
    // A done or cancelled task: take it up again with a note on what to change, or delete it.
    if (t.state === "done" || t.state === "cancelled") {
      const key = "reopen:" + t.id;
      out.push(h("div", { key: "reopen" }, area(key, t.state === "done" ? "What to change or add (optional)" : "A note for " + who(t.assignee) + " (optional)"),
        h("div", { className: "actions" },
          h("button", { className: "btn primary", disabled: busy === t.id, onClick: () => act(t, "reopen", { note: typed(key) }, clear(key)) }, "Reopen"),
          h("span", { className: "faint" }, who(t.assignee) + " takes it up again" + (t.result ? ", with its last result." : ".")))));
    }
    const canAssign = t.state === "todo" || t.state === "ready" || t.state === "blocked";
    const cancelable = t.state !== "done" && t.state !== "cancelled";
    const deletable = !cancelable;
    if (canAssign || cancelable || deletable || boards.length > 1) out.push(h("div", { key: "more", className: "actions" },
      canAssign ? picker("Assign to", t.assignee, takesTasks.map(p => [p.id, who(p.id)]), v => act(t, "assign", { assignee: v })) : null,
      boards.length > 1 ? picker("Board", t.board || "main", boards.map(b => [b.id, b.name]), v => act(t, "board", { board: v })) : null,
      cancelable ? h("button", { className: "link", title: "A run already going ends its turn and finds it cancelled.", disabled: busy === t.id, onClick: () => cancelTask(t) }, "Cancel task") : null,
      deletable ? h("button", { className: "link", disabled: busy === t.id, onClick: () => confirm({ title: "Delete this task?", body: "It leaves the board for good, with its comments and result.", confirm: "Delete task", cancel: "Keep it", danger: true,
        run: async () => { await call("tasks/" + encodeURIComponent(t.id) + "/delete", { body: {} }); location.hash = page.href(); } }) }, "Delete task") : null));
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
  // A card drags (not on a phone); the drag only marks which, and a lane's drop does the rest.
  const phone = onPhone();
  const endDrag = () => { setDragging(null); setOver(null); };
  const drags = t => (phone ? {} : {
    draggable: true,
    onDragStart: e => { if (e.dataTransfer) { e.dataTransfer.setData("text/plain", t.id); e.dataTransfer.effectAllowed = "move"; } setErr(null); setDragging(t.id); },
    onDragEnd: endDrag,
  });
  const card = t => {
    const person = t.state === "review" && t.reviewer ? t.reviewer : t.assignee;
    return h("a", { key: t.id, className: "tk-card" + (open === t.id ? " on" : "") + (t.state === "done" || t.state === "cancelled" ? " cold" : "") + (dragging === t.id ? " dragging" : ""), href: page.href(t.id), ...drags(t) },
      h("span", { className: "tt" }, t.title),
      h("span", { className: "foot" }, h(Avatar, { id: person, size: "sm" }), h("span", { className: "meta" + (hot(t) ? " hot" : "") }, stateLine(owner.id, t))));
  };
  // The task in a side panel over the board. Its address is the page's with the task's id, so a link from a chat opens it too; the scrim,
  // the close button and Escape go back to the board.
  const panel = t => h(Panel, { label: t.title, onClose: () => { location.hash = page.href(); },
    top: h("span", { className: hot(t) ? "hot" : "" }, (BOARD.find(b => b[0] === t.state) || [0, t.state])[1] + " · " + stateLine(owner.id, t)) },
    h("h1", { className: "tk-title" }, t.title),
    detail(t));
  // New task, in a side panel. Only a bot holding the Tasks tool can take one, so only those are offered, and the panel says how to add one.
  function newPanel() {
    const others = personas.filter(p => p.id !== "admin" && !p.tools.includes("tasks"));
    const setupLink = p => h("a", { key: p.id, href: "#/p/" + encodeURIComponent(p.id) + "/setup/tools" }, who(p.id));
    const how = others.length
      ? h("p", { className: "muted tk-who" }, "Only bots with the Tasks tool can take a task, so only they are listed. To add one, turn the tool on in its Setup: ",
        others.flatMap((p, i) => (i ? [", ", setupLink(p)] : [setupLink(p)])), ".")
      : null;
    const body = () => {
      if (!takesTasks.length) return h("div", { className: "tk-form" }, h("p", { className: "muted" }, "No bot can take a task yet: only bots with the Tasks tool can. Turn it on in a bot's Setup, under Tools."), how);
      const assignee = takesTasks.some(p => p.id === draft.newFor) ? draft.newFor : takesTasks[0].id;
      const reviewer = draft.newReviewer || "";
      const openTasks = tasks.filter(t => t.state !== "done" && t.state !== "cancelled");
      const done = () => { closeSide(); setDraft(d => ({ ...d, newTitle: "", newBody: "" })); setDeps([]); };
      return h("div", { className: "tk-form" },
        h("input", { type: "text", maxLength: 120, placeholder: "Title", "aria-label": "Title", "data-key": "new-title", value: typed("newTitle"), onChange: e => type("newTitle", e.target.value) }),
        area("newBody", "What to do, with files by path and what to deliver", 5),
        h("div", { className: "actions" },
          picker("For", assignee, takesTasks.map(p => [p.id, who(p.id)]), v => type("newFor", v)),
          picker("Review by", reviewer, [["", "no review"], [owner.id, "you"], ...takesTasks.map(p => [p.id, who(p.id)])], v => type("newReviewer", v))),
        how,
        openTasks.length ? h("div", { className: "tk-deps" }, h("div", { className: "faint" }, "Start after"),
          openTasks.map(t => h("label", { key: t.id }, h("input", { type: "checkbox", checked: deps.includes(t.id), onChange: e => setDeps(d => (e.target.checked ? [...d, t.id] : d.filter(x => x !== t.id))) }), " ", t.title))) : null,
        h("div", { className: "actions" },
          h("button", { className: "btn primary", disabled: busy === "new", onClick: () => post("new", "tasks", { title: typed("newTitle"), body: typed("newBody"), assignee, reviewer: reviewer || undefined, depends_on: deps, board }, done) }, "Create task"),
          h("button", { className: "link", onClick: closeSide }, "Cancel")),
        errLine("new"));
    };
    return h(Panel, { label: "New task", onClose: closeSide, top: boards.length > 1 ? "On " + boardName(board) : null },
      h("h1", { className: "tk-title" }, "New task"),
      body());
  }

  // ---- the page ----
  const dragged = dragging ? tasks.find(t => t.id === dragging) : null;
  function drop(t, what) {
    endDrag();
    if (what === "cancel") cancelTask(t);
    else if (what === "open") location.hash = page.href(t.id);
    else post("drop", "tasks/" + encodeURIComponent(t.id) + "/" + what, {});
  }
  // A lane that takes the dragged card says so, and more while the card is over it; one that does not stays as it is.
  const dropping = state => {
    const what = dragged ? dropAction(dragged, state) : null;
    if (!what) return {};
    return {
      onDragOver: e => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = "move"; if (over !== state) setOver(state); },
      onDragLeave: e => { if (!e.currentTarget.contains(e.relatedTarget)) setOver(o => (o === state ? null : o)); },
      onDrop: e => { e.preventDefault(); drop(dragged, what); },
    };
  };
  const onBoard = tasks.filter(t => (t.board || "main") === board);
  // Filtered to one bot, the lanes hold the tasks it is assigned or reviews. The choice is kept in the browser; a board where that bot
  // has no task, or with fewer than two assignees, shows them all.
  const assignees = [...new Set(onBoard.map(t => t.assignee))].sort((a, b) => who(a).localeCompare(who(b)));
  const only = assignees.length > 1 && assignees.includes(bot) ? bot : "";
  const mine = only ? onBoard.filter(t => t.assignee === only || t.reviewer === only) : onBoard;
  const chooseBot = id => { setBot(id); keep(BOT_KEY, id); };
  const botPicker = () => (assignees.length < 2 ? null : h("label", { className: "picker kb-bot" },
    h("select", { "aria-label": "Show the tasks of", value: only, onChange: e => chooseBot(e.target.value) }, [["", "All bots"], ...assignees.map(id => [id, who(id)])].map(([v, text]) => h("option", { key: v, value: v }, text))),
    h("span", { className: "chev" }, h(Icon, { name: "chev", size: 14 }))));
  const newest = (a, b) => (a.id < b.id ? 1 : -1);
  const counts = mine.filter(hot).length;
  const column = ([state, label]) => {
    const here = mine.filter(t => t.state === state).sort(newest);
    const cold = state === "done" || state === "cancelled";
    const takes = !!dragged && !!dropAction(dragged, state);
    // Ready and Under way always show, so the board reads as a board; the rest appear when they hold something, or take the card dragged.
    if (!here.length && state !== "ready" && state !== "running" && !takes) return null;
    // Done and Cancelled can be cleared at once; a task an open task still depends on stays, and the dialog says so.
    const clearAll = () => confirm({ title: "Delete " + plural(here.length, (state === "done" ? "done" : "cancelled") + " task") + "?", body: "They leave " + boardName(board) + " for good, with their comments and results.", confirm: "Delete all", cancel: "Keep them", danger: true,
      run: async () => {
        const kept = [];
        for (const t of here) await call("tasks/" + encodeURIComponent(t.id) + "/delete", { body: {} }).catch(e => kept.push(t.title + ": " + e.message));
        if (kept.length) throw new Error(plural(kept.length, "task") + " stayed. " + kept.join(" "));
      } });
    return h("section", { key: state, "data-state": state, className: "kb-col" + (!cold && state === "blocked" && here.length ? " hot" : "") + (takes ? " kb-drop" : "") + (takes && over === state ? " over" : ""), ...dropping(state) },
      h("h2", null, label, h("span", { className: "n" }, cold && here.length ? h("button", { className: "link kb-clear", onClick: clearAll }, "Delete all") : null, here.length)),
      h("div", { className: "kb-stack" },
        here.slice(0, cold ? COLD_SHOWN : here.length).map(card),
        here.length > COLD_SHOWN && cold ? h("div", { className: "kb-more" }, plural(here.length - COLD_SHOWN, "older task") + " not shown") : null,
        !here.length ? h("div", { className: "kb-empty" }, "None") : null));
  };
  const many = boards.length > 1;
  const loaded = read.ready;
  // A phone shows one lane at a time: it opens on the first that needs the owner, once, and is where he leaves it after that.
  const lanes = useRef(null);
  const placed = useRef(false);
  const first = BOARD.map(([state]) => state).find(state => mine.some(t => t.state === state && needsYou(owner.id, t)));
  useEffect(() => {
    if (placed.current || !loaded || !lanes.current) return;
    placed.current = true;
    const lane = onPhone() && first ? lanes.current.querySelector("[data-state=\"" + first + "\"]") : null;
    if (lane) lanes.current.scrollLeft = lane.offsetLeft - lanes.current.offsetLeft;
  }, [loaded, mine.length > 0]);
  return h(Page, {
    title: "Board",
    line: h("span", null, counts ? plural(counts, "task waits", "tasks wait") + " for you." : mine.length ? "Tasks by state, newest first." : "Nothing on the board."),
    acts: h("div", { className: "kb-acts" },
      loaded ? tabs() : null,
      loaded ? botPicker() : null,
      h("button", { className: "link", "aria-expanded": side === "boards", onClick: () => (side === "boards" ? closeSide() : openSide("boards")) }, many ? "Boards" : "New board"),
      h("button", { className: "btn primary kb-new", "aria-expanded": side === "new", onClick: () => openSide("new") }, h(Icon, { name: "compose", size: 16 }), "New task")),
    className: "board wide",
  },
    read.error ? h("div", { className: "error-line" }, "Could not load the board: " + read.error) : null,
    errLine("drop"),
    !mine.length ? h("div", { className: "empty" }, loaded ? (many ? "Nothing on " + boardName(board) + " yet. Start one with New task." : "No tasks yet. Start one with New task.") : read.error ? null : "Loading…") : null,
    open && loaded && !linked ? h("div", { className: "empty" }, "No such task.") : null,
    mine.length ? h("div", { className: "kb", ref: lanes }, BOARD.map(column)) : null,
    linked ? panel(linked) : side === "new" ? newPanel() : side === "boards" ? boardsPanel() : null);
}
