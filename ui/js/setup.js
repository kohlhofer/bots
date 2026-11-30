// A persona's Setup page, in tabs of cards like Settings, where its schedule, limits, instructions and tools are changed: Overview (now, limits, the danger zone), Schedule, Tools (with its apps and MCP servers) and Knowledge (instructions, memory, skills, corrections). It imports apps.js for the app rows.

import { focusOnRender, rerender as render, takeFocusNext } from "./late.js";
import { opened, S } from "./state.js";
import { h } from "./dom.js";
import { route, runLink } from "./router.js";
import { api } from "./net.js";
import { ago, clock, fullDate, shortDay, soonAt, time } from "./time.js";
import { avatar, who } from "./people.js";
import { plural, runStatus } from "./status.js";
import { archivedBody, load, loadSetup, soon } from "./data.js";
import { barView, card, kTokens, row, tabsNav, withBar } from "./widgets.js";
import { appPanel, appTab, atHome, connectionStatus, startConnect } from "./apps.js";

const archivedAsked = new Set();
let confirmSkill = null;     // "persona/name" whose Delete confirm is open
let confirmNew = null; // the persona whose New session confirm is open
const toolBusy = {};  // persona -> true while one of its tools is being changed and read back
export const toolUi = {};    // "persona/tool" -> {confirm, busy, msg, err} for a tool switch
const runsOnUi = {};  // persona -> {pick, busy, msg, err} for the Where it works row
const wsUi = {};  // persona -> {form, busy, msg, err} for the Workspace card
export const editUi = {};    // persona -> {open: "schedule" | "limits" | "instructions" | "", form, busy, err, msg} for the Setup page's own forms

// ---- persona chat ----
function scheduleRow(p, sc) {
  const own = sc.source === "own";
  return h("div", { class: "sched" },
    h("div", { class: "head" },
      h("span", { class: "name" }, own ? sc.id : "Yours"),
      h("span", {}, sc.kind === "cron" ? "repeats" : "once"),
      h("span", { class: "mono" }, sc.kind === "cron" ? sc.cron : fullDate(sc.at) || sc.at),
      sc.fired ? h("span", {}, "already fired") : sc.next_fire ? h("span", {}, "next ", time(sc.next_fire, soonAt)) : null),
    h("div", { class: "text" + (own ? "" : " muted") }, own ? sc.note : "Set in persona.md."));
}

// An archived skill's text, fetched when its block is opened; the setup JSON carries only the active ones.
async function askArchived(id, name) {
  const key = id + "/" + name;
  if (archivedAsked.has(key)) return;
  archivedAsked.add(key);
  try { const r = await api("/api/personas/" + encodeURIComponent(id) + "/skills/" + encodeURIComponent(name)); archivedBody[key] = r.body || "(empty)"; }
  catch (e) { archivedBody[key] = "Could not read it: " + e.message; }
  archivedAsked.delete(key);
  if (route().view === "setup") render();
}

// ---- skills: the playbooks a persona saved for itself, on its setup page; Delete asks first ----
async function deleteSkill(id, name, e) {
  e.currentTarget.disabled = true;
  try { await api("/api/personas/" + encodeURIComponent(id) + "/skills/" + encodeURIComponent(name), { method: "DELETE" }); }
  catch (err) { alert(err.message); }
  confirmSkill = null;
  soon("skills");
}

async function restoreSkill(id, name, e) {
  e.currentTarget.disabled = true;
  try { await api("/api/personas/" + encodeURIComponent(id) + "/skills/" + encodeURIComponent(name) + "/restore", { method: "POST" }); }
  catch (err) { alert(err.message); }
  soon("skills");
}

const SKILL_STATE = { active: "Active", stale: "Stale", archived: "Archived" };
function skillUse(sk) {
  const reads = plural(sk.reads, "read") + " in 30 days";
  return [SKILL_STATE[sk.state] || sk.state, ", " + reads + ", ", sk.last_read ? ["last read ", time(sk.last_read)] : "never read"];
}

async function sessionAction(id, action, e) {
  if (e) e.currentTarget.disabled = true;
  try { await api("/api/personas/" + encodeURIComponent(id) + "/session", { method: "POST", body: JSON.stringify({ action }) }); }
  catch (err) { alert(err.message); }
  confirmNew = null;
  soon("personas", "sessions", "status");
}

// What a new session keeps and what it does not, before it starts.
function confirmView(id) {
  if (confirmNew !== id) return null;
  return h("div", { class: "confirm", role: "group", "aria-label": "Start a new session" },
    h("p", {}, h("b", {}, "Start a new session for " + who(id) + "?")),
    h("p", { class: "muted" }, who(id) + " first gets one turn to save what matters to its memory. Then it starts over with its memory and persona.md; nothing else of this conversation comes along. The conversation stays readable here."),
    h("div", { class: "actions" },
      h("button", { class: "btn primary", onclick: e => sessionAction(id, "new", e) }, "Start new session"),
      h("button", { class: "link", onclick: () => { confirmNew = null; render(); } }, "Cancel")));
}

// ---- how a persona is set up: to read; changes go through the admin ----
const spanOf = s => (s % 3600 === 0 ? plural(s / 3600, "hour") : s % 60 === 0 ? plural(s / 60, "minute") : plural(s, "second"));

let delDraft = null;   // null, or { id, text, busy, err }
// What the page calls the record of what it was corrected on (personas/<id>/problems.jsonl); one place to change it.
const CORRECTIONS = "Corrections";
const PROBLEM_STATE = { waiting: "Waiting to see", helped: "It says helped", "did not help": "It says did not help", "came back": "Came back" };
// The page's tabs: [id, label, the line under the bar].
const SETUP_TABS = [
  ["overview", "Overview"],
  ["schedule", "Schedule"],
  ["tools", "Tools"],
  ["knowledge", "Knowledge"],
];
const setupHref = (id, tab) => "#/p/" + encodeURIComponent(id) + "/setup" + (tab === "overview" ? "" : "/" + tab);

// ---- the Setup page's own forms: when it runs, its limits and its instructions ----
// One form open per persona, kept here and not in the DOM: a refresh rebuilds the page under it. The values come from the setup JSON's
// `edit` block (persona.md as written); a save sends only what changed, with the hash the page loaded, and reads the setup back.
const canEditSetup = c => !!(c && c.edit && c.edit.hash && !c.edit.blocked);
export function openEdit(id, which) {
  const c = S.setup[id], e = c && c.edit;
  if (!e) return;
  const form = which === "schedule" ? { schedule: e.schedule.join("\n") }
    : which === "limits" ? { runs_per_hour: e.runs_per_hour == null ? "" : String(e.runs_per_hour), turns: e.turns == null ? "" : String(e.turns), timeout: e.timeout || "", session: e.session }
    : { instructions: e.instructions };
  editUi[id] = { open: which, form, busy: false, err: "", msg: "" };
  focusOnRender("setup-edit-" + which);
  render();
}
function closeEdit(id) { const st = editUi[id]; if (st) { st.open = ""; st.err = ""; } render(); }
const editLinkFor = (id, c, which, label) => canEditSetup(c) && !(editUi[id] && editUi[id].open === which)
  ? h("button", { class: "link", "aria-label": label, onclick: () => openEdit(id, which) }, "Edit") : null;

// What the form asks the server to set: only what differs from the file, and a sentence when a value is not one the page can send.
export function editChanges(e, which, form) {
  if (which === "schedule") {
    const list = form.schedule.split("\n").map(l => l.trim().replace(/\s+/g, " ")).filter(Boolean);
    return JSON.stringify(list) === JSON.stringify(e.schedule) ? {} : { schedule: list };
  }
  if (which === "instructions") {
    if (!form.instructions.trim()) return "The instructions cannot be empty: they are what it is told it is.";
    return form.instructions.replace(/\s+$/, "") === e.instructions.replace(/\s+$/, "") ? {} : { instructions: form.instructions };
  }
  const set = {};
  const num = (k, label, eff) => {
    const t = String(form[k]).trim();
    if (t === "" || t === String(e[k] == null ? eff : e[k])) return null;
    if (!/^\d+$/.test(t) || Number(t) < 1) return label + " must be a whole number of 1 or more.";
    set[k] = Number(t); return null;
  };
  const bad = num("runs_per_hour", "Runs per hour", e.runs_per_hour == null ? null : e.runs_per_hour) || num("turns", "Tool rounds", e.turns == null ? null : e.turns);
  if (bad) return bad;
  const t = String(form.timeout).trim();
  if (t !== "" && t !== (e.timeout || "")) {
    if (!/^\d+[smh]$/.test(t) || /^0+[smh]$/.test(t)) return "The longest run is a number and a unit: 90s, 25m or 2h.";
    set.timeout = t;
  }
  if (form.session !== e.session) set.session = form.session;
  return set;
}

export async function saveEdit(id) {
  const st = editUi[id], c = S.setup[id];
  if (!st || st.busy || !c || !c.edit) return;
  const set = editChanges(c.edit, st.open, st.form);
  if (typeof set === "string") { st.err = set; render(); return; }
  if (!Object.keys(set).length) { closeEdit(id); return; }
  st.busy = true; st.err = ""; render();
  try {
    await api("/api/personas/" + encodeURIComponent(id) + "/settings", { method: "POST", body: JSON.stringify({ hash: c.edit.hash, set }) });
    st.open = ""; st.msg = "Saved. It applies from " + who(id) + "’s next run.";
  } catch (err) {
    st.err = err.status ? err.message : "Bots did not answer, so this page cannot tell whether it was saved. Reload the page to see.";
  } finally {
    st.busy = false;
    await Promise.all([loadSetup(id), load(new Set(["personas"])).catch(() => {})]);
    render();
  }
}

function editForm(id, which, ...fields) {
  const st = editUi[id];
  return h("div", { class: "set-edit", role: "group", "aria-label": "Edit " + which },
    ...fields,
    st.err ? h("div", { class: "error-line", role: "alert" }, st.err) : null,
    h("div", { class: "actions" },
      h("button", { class: "btn primary", disabled: st.busy, onclick: () => saveEdit(id) }, st.busy ? "Saving…" : "Save"),
      h("button", { class: "link", disabled: st.busy, onclick: () => closeEdit(id) }, "Cancel")));
}
const editInput = (id, k, attrs = {}) => h("input", { type: "text", class: "app-in", value: editUi[id].form[k], autocomplete: "off", spellcheck: "false", "data-key": "setup-edit:" + id + ":" + k, oninput: ev => { editUi[id].form[k] = ev.target.value; }, ...attrs });
const editArea = (id, k, attrs = {}) => h("textarea", { class: "app-in", "data-key": "setup-edit:" + id + ":" + k, oninput: ev => { editUi[id].form[k] = ev.target.value; }, ...attrs }, editUi[id].form[k]);
const savedLine = id => editUi[id] && !editUi[id].open && editUi[id].msg ? h("span", { class: "sub", role: "status" }, editUi[id].msg) : null;

function scheduleForm(id) {
  return editForm(id, "schedule",
    row("Schedule", editArea(id, "schedule", { id: "setup-edit-schedule", rows: 4, placeholder: "45 6 * * *", "aria-label": "Schedule, one cron line per line" }),
      h("span", { class: "sub" }, "One line per time it runs: minute, hour, day of month, month, day of week. 45 6 * * * is 6:45 every day; 0 9 * * 1-5 is 9:00 on weekdays. Leave it empty and it wakes only for messages.")));
}

const shortSpan = s => (s % 3600 === 0 ? s / 3600 + "h" : s % 60 === 0 ? s / 60 + "m" : s + "s");
function limitsForm(id, c) {
  const d = c.edit.defaults;
  return editForm(id, "limits",
    row("Runs per hour", editInput(id, "runs_per_hour", { id: "setup-edit-limits", inputmode: "numeric", placeholder: String(d.runs_per_hour), "aria-label": "Runs per hour" }), h("span", { class: "sub" }, "It pauses and asks you past this. The house uses " + d.runs_per_hour + ".")),
    row("Tool rounds", editInput(id, "turns", { inputmode: "numeric", placeholder: String(d.turns), "aria-label": "Tool rounds per run" }), h("span", { class: "sub" }, "Per run. The house uses " + d.turns + ".")),
    row("Longest run", editInput(id, "timeout", { placeholder: shortSpan(d.timeout_secs), "aria-label": "Longest run" }), h("span", { class: "sub" }, "Like 90s, 25m or 2h. The house uses " + spanOf(d.timeout_secs) + ".")),
    row("Conversation", h("select", { class: "app-in", "aria-label": "Conversation", "data-key": "setup-edit:" + id + ":session", onchange: ev => { editUi[id].form.session = ev.target.value; } },
      [["continuous", "Keeps one conversation from run to run"], ["fresh", "Starts each run fresh"]].map(([v, l]) => h("option", { value: v, selected: v === editUi[id].form.session }, l)))));
}

function instructionsForm(id) {
  return editForm(id, "instructions",
    editArea(id, "instructions", { id: "setup-edit-instructions", rows: 18, spellcheck: "true", "aria-label": "Instructions" }),
    h("span", { class: "sub" }, "What it is told it is, in every run's prompt. A change applies from its next run."));
}

export function setupView(id) {
  const p = S.personas.find(x => x.id === id);
  if (!p) return withBar(barView({ title: id }), h("main", {}, h("p", { class: "sub" }, "There is no persona by that name.")));
  const c = S.setup[id];
  const asks = c && c.session === "fresh" ? "asks you first, unless you started the run" : "asks you first";
  const tab = route().tab || "overview";
  const block = (key, title, note, ...content) => {
    const d = h("details", { class: "set-block", open: opened.has(key) }, h("summary", {}, h("span", { class: "k" }, title), h("span", { class: "n" }, note)), ...content);
    d.addEventListener("toggle", () => { if (d.open) opened.add(key); else opened.delete(key); });
    return d;
  };
  const kb = n => n < 1024 ? n + " bytes" : (n / 1024).toFixed(1) + " KB";
  const lineCount = t => (t.trim() ? t.replace(/\n$/, "").split("\n").length : 0);
  const sub = (t, nest) => h("span", { class: "sub" + (nest ? " nest" : "") }, t);
  // One row per connection this persona holds (its REST grants and its MCP servers that are connections): its state in the words
  // the apps tabs use, what the persona may do with it, Connect where consent is due, and the way to the Settings tab that lists it.
  const connectionRows = c => {
    const names = [...new Set([...c.connections.map(x => x.connection), ...c.mcp.map(m => m.entry.split("/")[0])])];
    const listed = new Map((S.connections || []).map(x => [x.name, x]));
    const info = S.connInfo || {};
    const invalid = info.invalid || {};
    return names.filter(n => listed.has(n) || invalid[n] || c.connections.some(x => x.connection === n)).map(n => {
      const x = listed.get(n);
      const ops = c.connections.filter(o => o.connection === n);
      const reads = ops.filter(o => !o.write).map(o => o.operation);
      const asksFor = ops.filter(o => o.write).map(o => o.operation);
      const state = x ? connectionStatus(x) : { text: invalid[n] ? "Invalid: " + invalid[n] : "Not usable: its definition is missing", tone: "accent" };
      const can = x && x.auth === "oauth2_code" && ["ready", "needs_connect", "needs_reconnect"].includes(x.status);
      const here = !can || x.connect === "anywhere" || (x.connect === "home" ? atHome(info) : info.local);
      return [row("Connection", h("span", { class: "mono" }, n), " · ", h("span", { class: "tone-" + state.tone }, state.text),
        reads.length ? sub("Reads: " + reads.join(", ")) : null,
        asksFor.length ? sub("Asks you first: " + asksFor.join(", ")) : null,
        can && !here ? sub("Connect from the computer bots runs on: its sign-in comes back to that address.") : null,
        h("span", { class: "acts" }, can && here ? h("button", { class: "link", onclick: () => startConnect(n) }, x.status === "ready" ? "Reconnect" : "Connect") : null, h("a", { class: "link", href: appTab(n)[0] }, appTab(n)[1]))),
        x ? appPanel(x, info) : null];
    });
  };
  // The MCP tools it holds, one closed disclosure per server: the count in the summary, the names by what they may do inside.
  // A pattern keeps its own row, because what it matches can change.
  const mcpBlocks = c => {
    const by = new Map();
    for (const m of c.mcp) { const [server, ...rest] = m.entry.split("/"); if (!by.has(server)) by.set(server, []); by.get(server).push({ ...m, tool: rest.join("/") }); }
    const names = list => h("span", { class: "mono" }, list.map(m => m.tool).join(", "));
    const cap = t => t[0].toUpperCase() + t.slice(1);
    return [...by].map(([server, list]) => {
      const exact = list.filter(m => !m.tool.includes("*")), patterns = list.filter(m => m.tool.includes("*"));
      const reads = exact.filter(m => !m.gated), gated = exact.filter(m => m.gated);
      const note = [exact.length ? plural(exact.length, "tool") : "", reads.length && gated.length ? reads.length + " read only, " + gated.length + " ask you first" : reads.length ? "read only" : gated.length ? "each asks you first" : "",
        patterns.length ? plural(patterns.length, "pattern") : ""].filter(Boolean).join(" · ");
      return block("setup:" + id + ":mcp:" + server, "MCP tools: " + server, note,
        reads.length ? row("Reads only", names(reads)) : null,
        gated.length ? row(cap(asks), names(gated)) : null,
        patterns.map(m => row(h("span", { class: "mono" }, m.tool), mcpValue(m))));
    });
  };
  const mcpValue = m => [
    !m.entry.includes("*") ? (m.gated ? "Asks you first" : "Reads only") : !m.matches ? "Cannot list its matches: the server is not connected" : m.matches.length ? "Any tool the server adds later " + asks + ". Matches now:" : "Matches nothing now; any tool the server adds later " + asks,
    ...(m.matches || []).map(t => sub(t.tool + ": " + (t.gated ? asks : "reads only"), true)),
  ];
  const toolsText = p.bots.tools.length ? p.bots.tools.join(", ") : "Memory, skills, files and messages";
  const del = c && c.delete;
  const last = S.runs.find(r => r.persona === id);
  const canSession = p.session && p.session.mode === "continuous" && p.session.conv != null && !p.session.upkeep && !p.session.compacting;
  // Its skills with their state; the archived ones are not in the setup, so the list comes from the skills call.
  const skills = S.skills[id] || (c ? c.skills : []);
  const skill = sk => {
    const key = id + "/" + sk.name;
    const archived = sk.state === "archived";
    let body = c && (c.skills.find(x => x.name === sk.name) || {}).body;
    if (archived) {
      body = archivedBody[key];
      if (body === undefined && opened.has("setup:" + id + ":skill:" + sk.name)) askArchived(id, sk.name);
    }
    const blk = block("setup:" + id + ":skill:" + sk.name, "Skill: " + sk.name + (sk.state && sk.state !== "active" ? ", " + sk.state : ""), sk.summary,
      sk.state ? h("div", { class: "set-row" }, h("div", { class: "k" }, "Use"), h("div", { class: "v" }, skillUse(sk))) : null,
      body ? h("pre", { class: "setup-text" }, body) : null,
      archived ? h("p", { class: "muted" }, archivedBody[key] === undefined ? "Archived: out of its prompt until you restore it. Reading it…" : "Archived: out of its prompt until you restore it.") : null,
      archived ? h("div", { class: "actions" }, h("button", { class: "link", onclick: e => restoreSkill(id, sk.name, e) }, "Restore"))
        : confirmSkill === key ? h("div", { class: "confirm", role: "group", "aria-label": "Delete " + sk.name },
          h("p", {}, h("b", {}, "Delete " + sk.name + "?")),
          h("p", { class: "muted" }, who(id) + " loses this playbook from its next context on. The change shows in Activity."),
          h("div", { class: "actions" },
            h("button", { class: "btn primary", onclick: e => deleteSkill(id, sk.name, e) }, "Delete skill"),
            h("button", { class: "link", onclick: () => { confirmSkill = null; render(); } }, "Cancel")))
        : h("div", { class: "actions" }, h("button", { class: "link", onclick: () => { confirmSkill = key; render(); } }, "Delete")));
    if (archived) blk.addEventListener("toggle", () => { if (blk.open && archivedBody[key] === undefined) askArchived(id, sk.name); });
    return blk;
  };
  // The record of what Alex corrected and what it changed for it: read-only, one disclosure, the persona's words as it wrote them.
  const corrections = () => {
    const list = c.problems || [];
    if (!list.length) return [h("p", {}, "None recorded yet."), h("p", { class: "muted" }, "When it fixes something you marked Not right, it records what went wrong, what it changed and what it expected, and later what happened.")];
    // A quiet problem is counted under its own words, not as waiting.
    const kind = x => x.quiet ? "quiet" : x.state;
    const count = st => list.filter(x => kind(x) === st).length;
    const WORDS = { helped: "helped", "did not help": "did not help", "came back": "came back", waiting: "waiting", quiet: "no sign since" };
    const note = list.length + " recorded: " + ["helped", "did not help", "came back", "waiting", "quiet"].filter(st => count(st)).map(st => count(st) + " " + WORDS[st]).join(", ");
    const change = a => a.change.tool === "bots_remember" ? "Added a memory line: " + a.change.line
      : a.change.action === "created" ? "Saved a new skill " + a.change.skill : a.change.action === "updated" ? "Changed skill " + a.change.skill : "Kept skill " + a.change.skill + " as it was";
    const outcome = o => h("span", { class: "sub" }, shortDay(o.at) + " · " + (o.result === "later not right" ? "a later reply that used this skill was marked Not right (not counted: it may be about something else)" : o.by === "bots" ? "came back (its fix for a later Not right named this problem)" : "it says: " + o.result + " — " + o.seen));
    const entry = pr => h("div", { class: "pr" },
      h("div", {}, h("b", {}, pr.text), h("span", { class: "pid" }, pr.id)),
      h("div", { class: "st" }, pr.quiet ? "No sign of it since " + shortDay(pr.quiet) : PROBLEM_STATE[pr.state]),
      h("ol", { class: "attempts" }, pr.attempts.map(a => h("li", {},
        shortDay(a.at) + " · " + change(a) + (a.model !== c.model ? " · under " + a.model : ""),
        h("span", { class: "sub" }, "Why: " + a.why),
        h("span", { class: "sub" }, "Expected: " + a.expect),
        a.outcomes.length ? null : h("span", { class: "sub" }, "No outcome yet"),
        a.outcomes.map(outcome)))));
    return block("setup:" + id + ":problems", CORRECTIONS, note, h("div", { class: "problems" }, list.map(entry)));
  };
  const count = n => n ? h("span", { class: "count" }, String(n)) : null;
  const marks = {
    schedule: p.schedule_errors.length ? h("span", { class: "dot warn", "aria-label": "not firing" }) : count(p.schedules.length + (c ? c.jobs.length : 0)),
    knowledge: count(skills.length),
  };
  const nav = tabsNav("Setup sections", SETUP_TABS.map(([t, label]) => [t, label, setupHref(id, t), marks[t]]), tab);
  let body;
  if (tab === "schedule") body = [
    card("When it runs", editLinkFor(id, c, "schedule", "Edit when it runs"),
      editUi[id] && editUi[id].open === "schedule" && c && c.edit ? scheduleForm(id) : null,
      savedLine(id),
      p.schedules.length ? row("Schedule", p.schedules.map(sc => scheduleRow(p, sc))) : row("Schedule", "Wakes only for messages"),
      p.schedule_errors.map(e => h("div", { class: "error-line" }, "Not firing: " + e)),
      row("Next run", p.next_fire ? h("b", {}, time(p.next_fire, soonAt)) : "Wakes only for messages"),
      c ? row("Weekly review", c.reflect === "weekly" ? "Reviews its own week once a week" : "Off") : null),
    c && c.jobs.length ? card("Scripts", plural(c.jobs.length, "script"), c.jobs.map(j => row("Script", h("span", { class: "mono" }, j.script),
      sub(j.cron + ", " + (j.to === "persona" ? "its output comes here" : "its output goes to you") + ", stops after " + spanOf(j.timeout_secs)),
      j.problem ? h("span", { class: "sub", style: "color:var(--accent)" }, "Not running: " + j.problem) : null))) : null,
  ];
  else if (tab === "tools") {
    const apps = c ? [...mcpBlocks(c), ...connectionRows(c)] : [];
    body = [
      card("Tools", null,
        c && c.tools ? toolsSection(id, p, c) : row("Tools", toolsText, c && c.mcp_deferred ? sub("Finds its MCP tools with a search rather than holding them all") : null),
        p.bots.workers ? row("Helpers", "Can start " + plural(p.bots.workers.daily, "helper") + " a day") : null),
      c && (c.browser || c.runs_on) ? card("Where it works", null,
        c.runs_on ? runsOnRow(id, c) : null,
        c.browser ? row("Browser", c.browser.state === "ready" ? h("span", { class: "tone-ok" }, "Ready") : c.browser.state === "checking" ? "Checking" : h("span", { class: "tone-accent" }, "Not ready"),
          c.browser.state === "not_ready" ? sub(c.browser.why) : null,
          // The runs-on row has its own Start button; a persona with the browser and no shell gets it here.
          c.browser.state === "not_ready" && c.browser.startable && !c.runs_on ? startButton(id) : null,
          c.browser.state === "ready" && c.browser.check ? sub("Steps that could send or change something are checked by " + c.browser.check.model + " (thinking " + c.browser.check.level + "), the model every persona uses. It reads your words, the persona.md and the step as the browser read it: the control's label, the form's fields and where it goes, never the rest of the page. A form your words do not cover can be put to you on Approvals, with exactly what it sends.") : null) : null) : null,
      c && c.workspace ? workspaceCard(id, c.workspace) : null,
      apps.length ? card("Apps and MCP servers", null, ...apps) : null,
    ];
  } else if (tab === "knowledge") body = !c ? [h("p", { class: "muted" }, "Loading.")] : [
    card("Instructions and memory", null,
      editUi[id] && editUi[id].open === "instructions" ? row("Instructions", instructionsForm(id))
        : block("setup:" + id + ":instructions", "Instructions", plural(lineCount(c.instructions), "line"), h("pre", { class: "setup-text" }, c.instructions),
          canEditSetup(c) ? h("div", { class: "actions" }, h("button", { class: "link", onclick: () => { opened.add("setup:" + id + ":instructions"); openEdit(id, "instructions"); } }, "Edit instructions")) : null),
      savedLine(id),
      c.memory.trim()
        ? block("setup:" + id + ":memory", "Memory", plural(lineCount(c.memory), "line") + ", " + kb(new Blob([c.memory]).size), h("pre", { class: "setup-text" }, c.memory))
        : row("Memory", "Nothing saved yet"),
      c.keep_notes && c.keep_notes.applies ? keepNotesRow(id, c.keep_notes) : null,
      row("About you", "Your profile applies to it too, and it can only add to that through a card you approve. ", h("a", { class: "link", href: "#/settings/about" }, "Open About you"))),
    card("Skills", skills.length ? plural(skills.length, "skill") : "", skills.length ? skills.map(skill) : h("p", { class: "muted" }, "None yet.")),
    card(CORRECTIONS, null, corrections()),
  ];
  else body = [
    card("Now", null,
      p.name ? row("Id", h("span", { class: "mono" }, id)) : null,
      row("This hour", h("b", {}, p.runs_last_hour), " of " + p.bots.runs_per_hour + " runs"),
      p.paused ? row("Paused", h("span", { class: "accent" }, "until " + clock(new Date(p.paused)))) : null,
      row("Next run", p.next_fire ? h("b", {}, time(p.next_fire, soonAt)) : "Wakes only for messages"),
      last ? row("Last run", h("a", { class: "link", href: runLink(last.id, last.started) }, runStatus(last).text + " " + ago(last.started))) : null,
      c ? row("Conversation", c.session === "fresh" ? "Starts each run fresh, with only its memory, skills and files" : "Keeps one conversation from run to run, and summarizes it when it gets long") : null,
      p.session && (p.session.mode === "fresh" || (p.session.mode === "continuous" && p.session.tokens != null) || canSession)
        ? row("Session",
            p.session.mode === "fresh" ? "Starts every run afresh"
              : p.session.tokens != null ? ["Context ", h("b", {}, kTokens(p.session.tokens)), " of " + kTokens(p.session.window) + ", compacts past " + kTokens(p.session.compact_at)] : null,
            canSession ? h("span", { class: "sub" },
              h("button", { class: "link", onclick: e => sessionAction(id, "compact", e) }, "Compact now"), " ",
              h("button", { class: "link", "aria-expanded": confirmNew === id ? "true" : "false", onclick: () => { confirmNew = confirmNew === id ? null : id; render(); } }, "New session")) : null) : null,
      confirmView(id)),
    card("Limits", editLinkFor(id, c, "limits", "Edit limits"),
      ...(editUi[id] && editUi[id].open === "limits" && c && c.edit ? [limitsForm(id, c)] : [
        savedLine(id),
        row("Runs per hour", "Pauses and asks you past " + p.bots.runs_per_hour),
        row("Each run", "Up to " + plural(p.bots.turns, "tool round") + " and " + spanOf(p.bots.timeout_secs))])),
    del && (del.allowed || /running/.test(del.why || "")) ? h("section", { class: "set-danger" },
      h("h2", {}, "Danger zone"),
      del.allowed
        ? [h("p", {}, "Delete " + who(id) + " and everything it keeps. Its folder moves to the archive, and nothing can bring it back from this page."),
           h("button", { class: "btn danger", onclick: () => { delDraft = { id, text: "", busy: false, err: "" }; render(); } }, "Delete " + who(id) + "…")]
        : h("p", { class: "muted" }, del.why + ".")) : null,
  ];
  return withBar(barView({ lead: avatar(id), title: "How " + who(id) + " is set up", line: p.description ? h("span", {}, p.description) : null,
    acts: [h("a", { class: "link", href: "#/p/" + encodeURIComponent(id) }, "Back to chat"),
      S.personas.some(x => x.id === "admin") ? h("a", { class: "btn primary", style: "text-decoration:none", href: "#/p/admin" }, "Ask " + who("admin")) : null] }), h("main", { class: "set-page" },
    S.setupError ? h("div", { class: "error-line" }, S.setupError) : null,
    nav,
    h("p", { class: "set-lede" }, c && c.edit && c.edit.blocked ? c.edit.blocked : "Its schedule, limits, instructions and tools are changed here, and the session and skill actions work here too; for anything else, ask " + who("admin") + "."),
    ...body.filter(Boolean),
    delDraft && delDraft.id === id && del && del.allowed ? deleteDialog(p, c, del) : null));
}

// The tool switches. A switch shows what the server says and is never flipped by the click itself: a tool with a sentence to read
// opens a confirmation under its row, and the rest send at once. The answer is read back from the server.
const TOOL_GROUP = { helpers: "helpers", connections: "apps", mcp: "MCP tools" };
const joinWords = ws => ws.length > 1 ? ws.slice(0, -1).join(", ") + " and " + ws[ws.length - 1] : ws[0];
export function toolsSection(id, p, c) {
  const t = c.tools;
  const sub = (txt, attrs) => h("span", { class: "sub", ...attrs }, txt);
  if (t.fixed_note) return [row("Tools", t.fixed_note)];
  if (t.blocked) return [row("Tools", h("span", { class: "tone-accent" }, t.blocked))];
  const asked = S.personas.some(x => x.id === "admin");
  return [
    row("Always on", "Messages, memory, recall, its own schedules, skills and problem record, About you proposals, and files in its work folder", sub("Every persona has these, and they cannot be turned off.")),
    t.rows.map(r => toolRow(id, r)),
    t.by_admin.length ? row("Set by " + who("admin"),
      (w => w[0].toUpperCase() + w.slice(1))(joinWords(t.by_admin.map(g => TOOL_GROUP[g.group]))) + " are given by " + who("admin") + " on a card you approve, so they have no switch here.",
      c.mcp_deferred ? sub("Its MCP tools are found with a search rather than all held.") : null,
      asked ? h("span", { class: "acts" }, h("a", { class: "link", href: "#/p/admin" }, "Ask " + who("admin"))) : null) : null,
  ];
}
// A server sentence as the page shows it: the tool's id in mono where it leads, a capital where it does not, and a closing period. The ledger keeps the server's text.
function toolSentence(w, tool) {
  const t = /[.!?]$/.test(w) ? w : w + ".";
  return t.startsWith(tool + " ") ? [h("span", { class: "mono" }, tool), t.slice(tool.length)] : t[0].toUpperCase() + t.slice(1);
}
// Keep its notes without asking: a run you did not start alone, or one that read outside text, saves to memory at once instead of
// holding the note on Approvals. A run that opened a web page is still held. Each note kept this way is in Activity with Undo.
let keepBusy = false;
function keepNotesRow(id, k) {
  const sw = "keep-notes-sw";
  const flip = async e => {
    e.preventDefault();
    if (keepBusy) return;
    keepBusy = true;
    try { await api("/api/personas/" + encodeURIComponent(id) + "/keep-notes", { method: "POST", body: JSON.stringify({ on: !k.on }) }); S.setupError = ""; }
    catch (err) { S.setupError = "Could not change it: " + err.message; }
    keepBusy = false;
    await loadSetup(id);
    render();
  };
  return h("div", { class: "set-row" },
    h("label", { class: "k", for: sw }, "Keep its notes"),
    h("div", { class: "v tool-v" },
      h("input", { type: "checkbox", id: sw, role: "switch", switch: true, checked: k.on, "aria-describedby": "keep-notes-d", onclick: flip }),
      h("div", { class: "tool-body" },
        h("span", { id: "keep-notes-d", class: "sub" }, k.on
          ? "Its notes go into memory at once, also from scheduled runs and runs others started. Each one is in Activity, where Undo takes it out. Notes from a run that opened a web page still wait for you."
          : "Notes from scheduled runs and runs others started wait for you on Approvals, because " + who(id) + " holds tools that act outside bots."))));
}
export function toolRow(id, r) {
  const st = toolUi[id + "/" + r.tool] || {};
  const kid = "tool-k-" + r.tool, did = "tool-d-" + r.tool, wid = "tool-w-" + r.tool, sw = "tool-sw-" + r.tool, pid = "tool-p-" + r.tool;
  const sub = (txt, attrs) => h("span", { class: "sub", ...attrs }, txt);
  // The panel is for the change it was opened for: if the tool flipped meanwhile, it is gone.
  const open = st.confirm === (r.on ? "off" : "on");
  const fresh = canGoFresh(id, r);
  const input = h("input", { type: "checkbox", id: sw, role: "switch", switch: true, checked: r.on, disabled: !r.can,
    ...(toolBusy[id] ? { "aria-disabled": "true" } : {}), "aria-expanded": open ? "true" : "false", ...(open ? { "aria-controls": pid } : {}),
    "aria-labelledby": kid, "aria-describedby": did + (r.can ? "" : " " + wid), onclick: e => { e.preventDefault(); toolClick(id, r); } });
  // A plugin's tool says where it comes from and what its plugin declares; Bots cannot check that, and the core enforces it.
  const from = r.plugin ? "From the plugin " + r.plugin.name + " · " + (r.plugin.effect === "read" ? "says it only reads" : "acts outside the house") + (r.plugin.taints ? " · brings in outside text" : "") : null;
  const verb = r.on ? "Turn off " : "Turn on ";
  const sentences = [...r.warnings.map(w => [w, false]), ...r.notes.map(w => [w, true])];
  const says = sentences.map(([w, note], i) => h("p", { id: "tool-c-" + r.tool + "-" + i, ...(note ? { class: "muted" } : {}) }, toolSentence(w, r.tool)));
  const ask = open ? h("div", { class: "confirm", id: pid, role: "group", "aria-label": verb + r.label, "aria-describedby": sentences.map((_, i) => "tool-c-" + r.tool + "-" + i).join(" ") },
    h("p", { id: "tool-q-" + r.tool, tabindex: "-1" }, h("b", {}, verb + r.label + " for " + who(id) + "?")),
    says,
    h("div", { class: "actions" },
      h("button", { class: "btn primary", id: "tool-go-" + r.tool, onclick: () => toolSend(id, r, !r.on, true) }, verb + r.label),
      h("button", { class: "link", onclick: () => { st.confirm = false; focusOnRender(sw); render(); } }, "Cancel"))) : null;
  return h("div", { class: "set-row" },
    h("label", { class: "k", id: kid, for: sw }, r.label),
    h("div", { class: "v tool-v" }, input,
      h("div", { class: "tool-body" },
        h("label", { for: sw }, h("span", { class: "tool-state" }, r.on ? "On" : "Off"), " ", h("span", { id: did }, r.line)), " ", h("span", { class: "muted mono" }, r.tool),
        r.can ? null : sub(fresh ? r.why.replace(ASK_FRESH, "") : r.why, { id: wid }),
        fresh ? h("div", { class: "tool-fresh" },
          h("button", { class: "btn sm", id: "tool-fresh-" + r.tool, disabled: !!st.busy, onclick: () => goFresh(id, r) }, "Start each run fresh"),
          h("span", { class: "muted" }, "Then it begins every run with only its memory, skills and files.")) : null,
        r.unavailable ? sub("On, but it cannot run here: " + r.unavailable) : null,
        from ? sub(from) : null,
        st.busy ? sub(st.busy === "fresh" ? "Saving…" : st.busy === "on" ? "Turning on…" : "Turning off…", { role: "status" }) : st.err ? h("span", { class: "sub tone-accent", role: "alert" }, st.err) : st.msg ? sub(st.msg, { role: "status" }) : null,
        ask)));
}
// A tool the persona's one long conversation keeps off: the owner makes it start each run fresh from here, with the save the Limits form's
// Conversation choice uses, instead of asking Admin. The server's sentence loses its "Ask Admin" ending where the button stands in for it.
const ASK_FRESH = /\s*Ask Admin to make it start each run fresh first\.$/;
export const canGoFresh = (id, r) => !r.can && !r.on && ASK_FRESH.test(r.why || "") && canEditSetup(S.setup[id]) && S.setup[id].edit.session !== "fresh";
async function goFresh(id, r) {
  const st = toolUi[id + "/" + r.tool] ||= {};
  const c = S.setup[id];
  if (toolBusy[id] || st.busy || !canEditSetup(c)) return;
  toolBusy[id] = true;
  st.busy = "fresh"; st.err = ""; st.msg = ""; render();
  try {
    await api("/api/personas/" + encodeURIComponent(id) + "/settings", { method: "POST", body: JSON.stringify({ hash: c.edit.hash, set: { session: "fresh" } }) });
    st.msg = who(id) + " now starts each run fresh, so " + r.label + " can be turned on.";
  } catch (e) {
    st.err = e.status ? e.message : "Bots did not answer, so this page cannot tell whether it was saved. Reload the page to see.";
  } finally {
    await Promise.all([loadSetup(id), load(new Set(["personas"])).catch(() => {})]);
    st.busy = null;
    delete toolBusy[id];
    focusOnRender("tool-sw-" + r.tool);
    render();
  }
}
function toolClick(id, r) {
  const st = toolUi[id + "/" + r.tool] ||= {};
  if (toolBusy[id] || st.busy) return;
  st.msg = ""; st.err = "";
  if (r.confirm) { st.confirm = r.on ? "off" : "on"; focusOnRender("tool-q-" + r.tool); render(); return; }
  toolSend(id, r, !r.on, false);
}
export async function toolSend(id, r, want, confirm) {
  const st = toolUi[id + "/" + r.tool] ||= {};
  const t = S.setup[id] && S.setup[id].tools;
  if (toolBusy[id] || st.busy || !t) return;
  toolBusy[id] = true;
  st.confirm = false; st.err = ""; st.busy = want ? "on" : "off"; render();
  let reopen = false;
  try {
    await api("/api/personas/" + encodeURIComponent(id) + "/tools", { method: "POST", body: JSON.stringify({ tool: r.tool, on: want, hash: t.hash, ...(confirm ? { confirm: true } : {}) }) });
    st.msg = want ? r.label + " is on for " + who(id) + " from its next run." : r.label + " is off for " + who(id) + ". A run going now can no longer call it." + (r.tool === "build" ? " A build that is queued fails with a notice; one that is running finishes." : "");
  } catch (e) {
    if (e.status === 409 && e.data && (e.data.warnings || e.data.notes)) reopen = true;
    else st.err = e.status ? e.message : "Bots did not answer, so this page cannot tell whether " + r.label + " changed. Reload the page to see.";
  } finally {
    // Whatever the answer, what is shown is what the server holds now; a reload that fails leaves the row usable.
    await Promise.all([loadSetup(id), load(new Set(["personas"])).catch(() => {})]);
    st.busy = null;
    delete toolBusy[id];
    if (reopen) { st.confirm = want ? "on" : "off"; st.err = ""; }
    focusOnRender(reopen ? "tool-q-" + r.tool : "tool-sw-" + r.tool);
    render();
  }
}

// Where its shell works. The select shows what the server says and a choice never moves it by itself: the choice opens a confirmation under
// the row with the server's sentence, and only its button sends. The answer is read back from the server.
const RUNS_ON_WORDS = { mac: "Directly on this Mac, in a sandbox", container: "In a throwaway container with its listed folders", workspace: "In its own workspace, which keeps its files" };
const RUNS_ON_GO = { mac: "Move to this Mac", container: "Move to a container", workspace: "Move to a workspace" };
const RUNS_ON_ASK = { mac: "’s shell on this Mac?", container: "’s shell in a container?", workspace: "’s shell in a workspace of its own?" };
const RUNS_ON_DONE = { mac: "works on this Mac", container: "works in a container", workspace: "works in its own workspace" };
function runsOnRow(id, c) {
  const r = c.runs_on;
  const st = runsOnUi[id] ||= {};
  const sub = (txt, attrs) => h("span", { class: "sub", ...attrs }, txt);
  if (r.blocked) return row("Where it works", h("span", { class: "tone-accent" }, r.blocked));
  const sel = h("select", { class: "app-in", id: "runs-on-sel", "aria-label": "Where " + who(id) + " works", disabled: !!st.busy,
    onchange: e => { st.msg = ""; st.err = ""; st.pick = e.target.value === r.value ? null : e.target.value; focusOnRender(st.pick ? "runs-on-q" : "runs-on-sel"); render(); } },
    (r.offer || ["mac", "workspace", "container"]).map(v => h("option", { value: v, selected: v === (st.pick || r.value) }, RUNS_ON_WORDS[v])));
  const cs = r.container;
  const open = !!st.pick && st.pick !== r.value;
  const go = RUNS_ON_GO[st.pick] || "";
  const ask = open ? h("div", { class: "confirm", role: "group", "aria-label": go, "aria-describedby": "runs-on-s" },
    h("p", { id: "runs-on-q", tabindex: "-1" }, h("b", {}, "Run " + who(id) + RUNS_ON_ASK[st.pick])),
    h("p", { id: "runs-on-s" }, r.confirm[st.pick]),
    h("div", { class: "actions" },
      h("button", { class: "btn primary", id: "runs-on-go", onclick: () => runsOnSend(id, st.pick) }, go),
      h("button", { class: "link", onclick: () => { st.pick = null; focusOnRender("runs-on-sel"); render(); } }, "Cancel"))) : null;
  return row("Where it works", sel,
    sub(["Container: ", cs.state === "ready" ? h("span", { class: "tone-ok" }, "Ready") : cs.state === "checking" ? "Checking" : h("span", { class: "tone-accent" }, "Not ready"), cs.state === "not_ready" ? ": " + cs.why : ""]),
    cs.state === "not_ready" && cs.startable ? startButton(id) : null,
    st.busy ? sub("Moving…", { role: "status" }) : st.err ? h("span", { class: "sub tone-accent", role: "alert" }, st.err) : st.msg ? sub(st.msg, { role: "status" }) : null,
    ask);
}
function startButton(id) {
  const st = runsOnUi[id] ||= {};
  return h("div", { class: "actions" }, h("button", { class: "btn", disabled: !!st.starting, onclick: () => startContainers(id) }, st.starting ? "Starting…" : "Start it"),
    st.startMsg ? h("span", { class: "sub", role: "status" }, st.startMsg) : null);
}
// The container system is only stopped (after a reboot): bots starts it, and the row shows what the probe then finds.
async function startContainers(id) {
  const st = runsOnUi[id] ||= {};
  if (st.starting) return;
  st.starting = true; st.startMsg = ""; render();
  try {
    const r = await api("/api/container/start", { method: "POST", body: "{}" });
    st.startMsg = r && r.container && r.container.state === "ready" ? "The container system is running." : "It did not start: " + ((r && r.container && r.container.why) || "no answer");
  } catch (e) { st.startMsg = e.status ? e.message : "Bots did not answer. Reload the page to see."; }
  finally { st.starting = false; await loadSetup(id).catch(() => {}); render(); }
}
async function runsOnSend(id, value) {
  const st = runsOnUi[id] ||= {};
  const r = S.setup[id] && S.setup[id].runs_on;
  if (st.busy || !r) return;
  st.busy = true; st.err = ""; render();
  try {
    await api("/api/personas/" + encodeURIComponent(id) + "/runs-on", { method: "POST", body: JSON.stringify({ value, hash: r.hash, confirm: true }) });
    st.msg = who(id) + "’s shell " + RUNS_ON_DONE[value] + " from its next command.";
  } catch (e) {
    st.err = e.status ? e.message : "Bots did not answer, so this page cannot tell whether it moved. Reload the page to see.";
  } finally {
    st.pick = null; st.busy = false;
    await Promise.all([loadSetup(id), load(new Set(["personas"])).catch(() => {})]);
    focusOnRender("runs-on-sel");
    render();
  }
}

// Its workspace: whether it runs, what its files take, its background commands and shared ports, what it may use, and Stop and Delete.
// Every change is one POST to /workspace; the card is read back from the server after it.
const WS_FIELDS = [["cpus", "CPUs", 1], ["memory_gb", "Memory (GB)", 1], ["disk_gb", "Disk (GB)", 1], ["idle_hours", "Stops after idle (hours)", 0.25]];
function gb(bytes) { return bytes >= 1024 ** 3 ? (bytes / 1024 ** 3).toFixed(1) + " GB" : Math.max(1, Math.round(bytes / 1024 ** 2)) + " MB"; }
function workspaceCard(id, w) {
  const sub = (txt, attrs) => h("span", { class: "sub", ...attrs }, txt);
  const st = wsUi[id] ||= {};
  st.form ||= { ...w.settings };
  const send = async (body, done) => {
    if (st.busy) return;
    st.busy = true; st.err = ""; st.msg = ""; render();
    try { const r = await api("/api/personas/" + encodeURIComponent(id) + "/workspace", { method: "POST", body: JSON.stringify(body) }); st.msg = done || (r && r.note) || "Done."; if (body.action === "settings") st.form = null; }
    catch (e) { st.err = e.status ? e.message : "Bots did not answer, so this page cannot tell whether it changed. Reload the page to see."; }
    finally { st.busy = false; await loadSetup(id).catch(() => {}); render(); }
  };
  const v = w.volume;
  const files = !v.exists ? "None yet: they are made at its first command" : v.used_bytes !== undefined ? gb(v.used_bytes) + " used of " + (v.size_gb ?? w.settings.disk_gb) + " GB" : "Made";
  const num = ([k, label, step]) => h("label", { class: "ws-field" }, h("span", { class: "sub" }, label),
    h("input", { type: "number", class: "app-in", min: w.bounds[k][0], max: w.bounds[k][1], step, value: st.form[k], "data-key": "ws:" + id + ":" + k, "aria-label": label, oninput: e => { st.form[k] = Number(e.target.value); } }));
  return card("Workspace", w.running ? h("span", { class: "tone-ok" }, "Running") : "Stopped",
    row("Its files", files,
      w.disk_pending ? sub("The disk setting applies when its files are deleted and made again.") : null,
      v.exists ? h("div", { class: "actions" },
        w.running ? h("button", { class: "btn", disabled: st.busy, onclick: () => send({ action: "stop" }, who(id) + "’s workspace is stopped. Its files stay.") }, "Stop now") : null,
        h("button", { class: "btn", disabled: st.busy, onclick: () => { const t = prompt("This removes everything in " + who(id) + "’s workspace: its clones, installed packages and builds. Type " + id + " to delete them."); if (t !== null) send({ action: "delete", confirm: t.trim() }, who(id) + "’s workspace files are deleted."); } }, "Delete its files")) : null),
    w.jobs.length ? row("Running in the background", ...w.jobs.map(j => h("div", {}, h("span", { class: "mono" }, j.command), sub("since " + ago(j.started))))) : null,
    w.ports.length ? row("Open on this Mac", ...w.ports.map(p => h("div", {}, h("a", { href: p.url, target: "_blank", rel: "noopener noreferrer" }, p.url), sub("its port " + p.port + ", since " + ago(p.since)), " ",
      h("button", { class: "link", disabled: st.busy, onclick: () => send({ action: "unshare", port: p.port }, "Port " + p.port + " is closed.") }, "Close")))) : null,
    row("It may use", h("div", { class: "ws-fields" }, ...WS_FIELDS.map(num)),
      h("label", { class: "ws-check" }, h("input", { type: "checkbox", checked: st.form.web !== false, "data-key": "ws:" + id + ":web", onchange: e => { st.form.web = e.target.checked; } }),
        " Reaches any public website"),
      sub("When off, every command reaches only the sites listed for it and the package registries, so it cannot send its files anywhere else."),
      h("label", { class: "ws-check" }, h("input", { type: "checkbox", checked: !!st.form.registries, "data-key": "ws:" + id + ":registries", onchange: e => { st.form.registries = e.target.checked; } }),
        " Package registries stay reachable after it reads untrusted text"),
      sub("npm, PyPI, conda-forge, crates.io, Go, RubyGems and Maven. They serve packages by name; nothing sent there comes back to whoever wrote the text."),
      h("div", { class: "actions" }, h("button", { class: "btn primary", disabled: st.busy, onclick: () => send({ action: "settings", settings: st.form }) }, st.busy ? "Saving…" : "Save"))),
    st.err ? h("div", { class: "error-line", role: "alert" }, st.err) : st.msg ? sub(st.msg, { role: "status" }) : null);
}

// Full view, like a task: what goes, what stays, and the persona's id typed before the button works.
function deleteDialog(p, c, del) {
  const id = p.id;
  const l = del.loses || {};
  const name = who(id);
  const n = (k, one, many) => plural(k, one, many);
  const loseRows = [
    ["Memory", l.memory_lines ? n(l.memory_lines, "line") + ", " + n(l.memory_bytes, "byte") : "Empty"],
    ["Instructions", "Its persona.md"],
    ["Skills", c.skills.length ? c.skills.map(s => s.name).join(", ") : "None"],
    [CORRECTIONS, (c.problems || []).length ? n((c.problems || []).length, "correction") + " recorded, with what it changed for each" : "None"],
    ["Its own schedules", (l.own_schedules || []).length ? (l.own_schedules || []).map(sc => sc.id + ", " + sc.what) : "None"],
    ["Your schedules", l.alex_schedules ? n(l.alex_schedules, "schedule") + " in persona.md" : "None"],
    ["Unread messages", l.inbox_waiting ? n(l.inbox_waiting, "message") + " waiting in its inbox" : "None"],
    ["Conversation", "Ends; a persona made later under this id starts a new one"],
  ];
  const close = () => { delDraft = null; render(); };
  const go = h("button", { class: "btn danger", disabled: true, onclick: async () => {
    if (!delDraft || delDraft.text !== id || delDraft.busy) return;
    delDraft.busy = true; delDraft.err = ""; render();
    try {
      await api("/api/personas/" + encodeURIComponent(id), { method: "DELETE", body: JSON.stringify({ confirm: id }) });
      delete S.setup[id];
      await load(new Set(["personas", "status", "approvals", "runs", "messages"]));
      delDraft = null;
      location.hash = "#/";
      render();
    } catch (e) { delDraft.busy = false; delDraft.err = e.message; render(); }
  } }, delDraft.busy ? "Deleting…" : "Delete " + name);
  const input = h("input", { class: "del-in", type: "text", "data-key": "del-confirm", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "aria-label": "Type " + id + " to confirm", value: delDraft.text,
    oninput: e => { delDraft.text = e.target.value; go.disabled = delDraft.busy || delDraft.text !== id; } });
  go.disabled = delDraft.busy || delDraft.text !== id;
  return h("div", { class: "tk-modal", role: "dialog", "aria-modal": "true", "aria-label": "Delete " + name },
    h("div", { class: "in" },
      h("div", { class: "top-row" }, h("span", { class: "hot" }, "Danger zone"), h("button", { class: "link", onclick: close }, "Cancel")),
      h("h1", {}, "Delete " + name + "?"),
      h("p", { class: "muted", style: "margin:4px 0 0" }, "It stops running now. This cannot be undone from the web page."),
      h("h2", { class: "set-h" }, "What is lost"),
      loseRows.map(([k, v]) => row(k, v.map ? v.map(x => h("span", { class: "sub", style: "color:var(--fg);font-size:15px" }, x)) : v)),
      h("h2", { class: "set-h" }, "What stays"),
      row("The files", "Its whole folder moves to archive/personas/ in the house, not erased. Putting it back is a manual step on the machine."),
      row("Run history", "Its past runs stay in the runs list."),
      h("h2", { class: "set-h" }, "Confirm"),
      h("label", { for: "del-confirm" }, "Type ", h("span", { class: "mono" }, id), " to enable the button."),
      input,
      delDraft.err ? h("div", { class: "error-line" }, delDraft.err) : null,
      h("div", { class: "actions" }, go, h("button", { class: "btn", onclick: close }, "Keep " + name))));
}
// Leaving a Setup page closes what it left open, except a delete in flight.
export function leaveSetup() {
  if (!(delDraft && delDraft.busy)) delDraft = null;
  confirmNew = null;
  confirmSkill = null;
  for (const k of Object.keys(toolUi)) if (!k.startsWith(route().id + "/")) delete toolUi[k];
}
// Escape on a Setup page closes its confirm, its tool switch confirm or its delete dialog, one at a time. True when it closed one.
export function escapeSetup() {
  if (route().view === "setup" && (confirmNew || confirmSkill)) { confirmNew = null; confirmSkill = null; render(); return true; }
  if (route().view === "setup") {
    const open = Object.keys(toolUi).find(k => k.startsWith(route().id + "/") && toolUi[k].confirm);
    if (open) { toolUi[open].confirm = false; focusOnRender("tool-sw-" + open.split("/")[1]); render(); return true; }
  }
  if (delDraft && !delDraft.busy) { delDraft = null; render(); return true; }
  return false;
}

// For tests: nothing open, nothing in flight; the state a test names (confirmNew, confirmSkill, delDraft) is put in.
export function resetForTest(init = {}) {
  archivedAsked.clear();
  confirmSkill = init.confirmSkill ?? null;
  confirmNew = init.confirmNew ?? null;
  delDraft = init.delDraft ?? null;
  takeFocusNext();
  for (const o of [toolBusy, toolUi, runsOnUi, editUi]) for (const k of Object.keys(o)) delete o[k];
}
