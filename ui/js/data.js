// Loading what the pages show from the API, and the refresh that follows a server event.

import { rerender as render } from "./late.js";
import { draft, S } from "./state.js";
import { connState } from "./conn.js";
import { inSettings, keepBottom, route } from "./router.js";
import { api } from "./net.js";
import { today } from "./time.js";
import { ownerOf, runningRun } from "./status.js";

export const archivedBody = {};     // "persona/name" -> an archived skill's text (or an error), fetched when its block is opened

export async function markPersonaRead(id) {
  try {
    const d = await api("/api/personas/" + encodeURIComponent(id) + "/read", { method: "POST" });
    for (const m of S.messages) if (m.to === S.owner.id && ownerOf(m) === id) m.done = true;
    const p = S.personas.find(x => x.id === id);
    if (p && typeof d.unread === "number") p.unread = d.unread;
  } catch (_) {}
}

// ---- data ----
// The page's build: the first status names the code this page was loaded from, and a later one that names another means bots
// restarted on new page code (an update, or a checkout that moved) while this page kept running the old modules (docs/ui.md).
export function noteBuild(build) {
  if (!build) return;
  if (!S.build) S.build = build;
  else if (build !== S.build) S.stale = true;
}

export async function load(what) {
  const all = !what;
  const jobs = [];
  const rr = route();
  if (all || what.has("status")) jobs.push(api("/api/status").then(d => { S.status = d; noteBuild(d.build); }));
  // The model is configured at start, so it is read again only when everything is (a page that outlived a restart).
  if (all) jobs.push(api("/api/model").then(d => { S.model = d; }, () => {}));
  if (all || what.has("personas")) jobs.push(api("/api/personas").then(d => {
    S.personas = d.personas.sort((a, b) => a.id.localeCompare(b.id)); S.errors = d.errors || {};
    S.owner = d.owner || S.owner;
    S.pages = Array.isArray(d.pages) ? d.pages : [];
  }));
  if (all || what.has("messages")) jobs.push(api("/api/messages?limit=500").then(d => { S.messages = d.messages; }));
  // The open conversation is what he is looking at: fresh output to it does not badge while it stays on screen.
  if (rr.view === "persona") jobs.push(markPersonaRead(rr.id));
  if (all || what.has("approvals")) jobs.push(api("/api/approvals").then(d => { S.approvals = d.approvals; }));
  if (rr.view === "approvals" && (all || what.has("approvals") || what.has("grants"))) jobs.push(api("/api/grants").then(d => { S.grants = Array.isArray(d.grants) ? d.grants : []; }, () => {}));
  if (all || what.has("surfaces")) jobs.push(api("/api/surfaces").then(d => { S.surfaces = Array.isArray(d.surfaces) ? d.surfaces : []; }, () => {}));
  // The feed reads every inbox in the house: only while it is open.
  if ((all && route().view === "feed") || (what && what.has("feed"))) jobs.push(api("/api/feed").then(
    d => { S.feed = d.messages; S.feedError = ""; },
    e => { S.feedError = e.message; }));
  if (rr.view === "persona" && (all || what.has("sessions"))) jobs.push(loadSessions(rr.id));
  if (rr.view === "persona" && (all || what.has("feedback"))) jobs.push(loadFeedback(rr.id));
  // The scorecard changes when a run starts or finishes or a review is skipped, never on every live step; the cast
  // is computed on each request, so it loads only when the page opens (all, hashchange) and after an Ask.
  if (rr.view === "persona" && (all || what.has("outcomes"))) jobs.push(loadOutcomes(rr.id));
  if (rr.view === "review" && (all || what.has("outcomes"))) jobs.push(loadReview());
  if (rr.view === "review" && all) jobs.push(loadCast());
  if (rr.view === "setup" && (all || what.has("personas") || what.has("skills"))) jobs.push(loadSetup(rr.id));
  if (rr.view === "setup" && (all || what.has("skills"))) jobs.push(loadSkills(rr.id));
  if (rr.view === "about" && (all || what.has("approvals"))) jobs.push(loadAbout());
  // Each read runs the plugins' own checks, so it reloads on its own key, on a persona change and on the model's: not on every status.
  if (inSettings(rr) && (all || what.has("settings"))) jobs.push(loadSettings());
  // Each listing asks the Keychain once per slot, so it loads when the page opens and when a connection changes, not on every run event.
  if ((rr.view === "apps" || rr.view === "setup") && (all || what.has("connections"))) jobs.push(loadConnections());
  if (all || what.has("runs")) {
    jobs.push(api("/api/runs?date=" + today()).then(d => { S.runs = d.runs.sort((a, b) => b.started.localeCompare(a.started)); }));
    if (S.runsDate && S.runsDate !== today()) jobs.push(api("/api/runs?date=" + S.runsDate).then(d => {
      S.dayRuns = d.runs.sort((a, b) => b.started.localeCompare(a.started));
    }));
  }
  await Promise.all(jobs);
}
export const shownRuns = () => (S.runsDate && S.runsDate !== today() ? S.dayRuns || [] : S.runs);

// A run link may carry its date (#/runs/<id>/<date>); without one the run is looked up on the
// date the runs list shows, today by default.
export async function loadTranscript(id, day) {
  const date = day || S.runsDate || today();
  const here = () => { const r = route(); return r.view === "run" && r.id === id; };
  try {
    const tx = await api("/api/runs/" + encodeURIComponent(id) + "/transcript?date=" + date);
    if (here()) S.tx = tx;   // a result for a run he has left is dropped
  } catch (e) {
    if (here()) S.tx = { error: e.message, run: shownRuns().find(r => r.id === id) };
  }
}

// Its sessions and compactions: where the chat shows "New session" and "Compacted".
export async function loadSessions(id) {
  try { S.sessions[id] = (await api("/api/personas/" + encodeURIComponent(id) + "/sessions")).sessions; } catch (_) {}
}
// Its skills with their state, for its setup page.
export async function loadSkills(id) {
  for (const k of Object.keys(archivedBody)) if (k.startsWith(id + "/")) delete archivedBody[k];
  try { const r = await api("/api/personas/" + encodeURIComponent(id) + "/skills"); S.skills[id] = [...r.skills, ...r.archived]; } catch (_) {}
}
// The profile; a draft in progress keeps the hash it started from, so a save over a newer file is refused.
export async function loadAbout() {
  try { const d = await api("/api/about"); if (draft.about === undefined || !S.about) S.about = d; S.aboutError = ""; } catch (e) { S.aboutError = e.message; }
}

// Its whole setup, for the read-only setup page.
export async function loadSetup(id) {
  try { S.setup[id] = await api("/api/personas/" + encodeURIComponent(id) + "/setup"); S.setupError = ""; } catch (e) { S.setupError = e.message; }
}
// The house as it runs, for the Settings page.
export async function loadSettings() {
  try { S.settings = await api("/api/settings"); S.settingsError = ""; } catch (e) { S.settingsError = e.message; }
}
// The apps (connections) and their state, for the apps and setup pages.
export async function loadConnections() {
  try {
    const d = await api("/api/connections");
    // A sign-in link is done with once the app turns ready.
    for (const c of d.connections) {
      const was = S.connections.find(x => x.name === c.name);
      if (c.status === "ready" && was && was.status !== "ready" && connState[c.name]) connState[c.name].url = "";
    }
    S.connections = d.connections;
    S.connInfo = { store: d.store || "", invalid: d.invalid || {}, local: d.local === true, here: d.here === true || d.local === true, port: d.port, machine: d.machine || "", file: d.file || "~/.config/bots/connections.json", error: d.error || "", version: d.version, writable: d.writable === true, read_only: d.read_only || "", reserved: d.reserved || [] };
    S.connectionsError = "";
  } catch (e) { S.connectionsError = e.message; }
}
// The scorecards of every persona, week by week.
export async function loadReview() {
  try { S.review = (await api("/api/outcomes?weeks=8")).weeks; S.reviewError = ""; } catch (e) { S.reviewError = e.message; }
}
// The cast report: computed by the server when asked, nothing stored.
export async function loadCast() {
  try { S.cast = (await api("/api/cast")).personas; S.castError = ""; } catch (e) { S.castError = e.message; }
}
// One persona's scorecard lines, for the verdict on its weekly-review line.
export async function loadOutcomes(id) {
  try { S.outcomes[id] = (await api("/api/outcomes?weeks=8&persona=" + encodeURIComponent(id))).weeks.flatMap(w => w.lines); } catch (_) {}
}
// What Alex said about its replies, so Good and Not right show as given.
export async function loadFeedback(id) {
  try { S.feedback[id] = (await api("/api/feedback?persona=" + encodeURIComponent(id))).feedback; } catch (_) {}
}
// Its transcript, for the steps shown in the chat while it works.
export async function loadPersonaTx(id) {
  const r = runningRun(id);
  if (!r) { delete S.ptx[id]; return; }
  try {
    const day = /^\d{4}-\d{2}-\d{2}/.exec(r.started || "");
    const d = await api("/api/runs/" + encodeURIComponent(r.id) + "/transcript?date=" + (day ? day[0] : today()));
    S.ptx[id] = { run: r.id, messages: d.messages || [] };
  } catch (_) {}
}

// ---- refresh on events, debounced ----
let pending = new Set(), timer = null;
export function soon(...what) {
  what.forEach(w => pending.add(w));
  clearTimeout(timer);
  timer = setTimeout(async () => {
    const w = pending; pending = new Set();
    try {
      await load(w);
      const r = route();
      if (r.view === "run" && (w.has("runs") || w.has("tx"))) await loadTranscript(r.id, r.date);
      if (r.view === "persona" && (w.has("runs") || w.has("tx") || w.has("status"))) await loadPersonaTx(r.id);
    } catch (_) {}
    render(keepBottom());   // sampled now: he may have scrolled up while the loads ran
  }, 400);
}

// For tests: no refresh waiting, no archived skill text kept.
export function resetForTest() {
  clearTimeout(timer);
  pending = new Set(); timer = null;
  for (const k of Object.keys(archivedBody)) delete archivedBody[k];
}
