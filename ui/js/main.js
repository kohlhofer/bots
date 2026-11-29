// The shell: the sidebar, the top bar, the token gate and render(), and the only module with effects of its own (the listeners, the timer and the start).

import { takeFocusNext, wire } from "./late.js";
import { draft, S } from "./state.js";
import { clearSecretFields } from "./conn.js";
import { h, icon } from "./dom.js";
import { ask, closeDialog, dialogOpen, dialogView } from "./dialog.js";
import { inSettings, keepBottom, pageY, route, scrollPage, toBottom } from "./router.js";
import { api, setToken, signInFromLink, token, TOKEN_KEY } from "./net.js";
import { avatar, who } from "./people.js";
import { modelWords, ownerOf, plural, stateOf, unreadBadge, unreadMessages, unreadNotices } from "./status.js";
import { media } from "./files.js";
import { load, loadAbout, loadCast, loadConnections, loadFeedback, loadOutcomes, loadPersonaTx, loadReview, loadSessions, loadSettings, loadSetup, loadSkills, loadTranscript, markPersonaRead, soon } from "./data.js";
import { forget, setPluginEvents, stream } from "./events.js";
import { passedHere } from "./messages.js";
import { leaveApps } from "./apps.js";
import { escapeSetup, leaveSetup, setupView } from "./setup.js";
import { approvalsView, needsApproval } from "./approvals.js";
import { runSearch, searchView } from "./search.js";
import { feedNav, feedView } from "./feed.js";
import { runsView, runView } from "./runs.js";
import { settingsNav, settingsView } from "./settings.js";
import { leavePluginPages, loadAppsTab, loadPluginPage, loadPluginSections, pageHref, pageOf, pluginBack, pluginEscape, pluginEvent, pluginsHidden, pluginView, pluginWide, sidebarPages } from "./plugins.js";
import { focusComposer, keepReplyFor, personaView, reply, takeScrollTarget } from "./chat.js";
import { botsView, homeView } from "./home.js";
import { sfFlush } from "./surface.js";
import { picked } from "./composer.js";

// The one place the late binding is filled in: everything below draws and forgets through these.
wire(render, forget);
setPluginEvents(pluginEvent);

try { setToken(localStorage.getItem(TOKEN_KEY) || ""); } catch (_) {}

// The page the last address showed: a move inside one plugin page (a task opened on the Board) keeps it where it is and loads nothing.
let lastPage = "";
window.addEventListener("hashchange", async () => {
  const was = lastPage;
  const now = route();
  lastPage = now.view === "plugin" ? now.plugin + "/" + now.page : "";
  if (was && was === lastPage) { menuOpen = false; closeDialog(); render(); return; }
  menuOpen = false;
  closeDialog();
  media.clear();
  // Each tab of Apps (the core's and a plugin's) opens with its forms closed.
  if (route().view !== "apps" || route().plugin) leaveApps();
  leavePluginPages(route());
  leaveSetup();
  if (route().view !== "approvals") { S.flash = ""; S.note = ""; }
  if (!token) { render(); return; }
  const r = route();
  if (r.view !== "home") passedHere.clear();
  if (r.view === "run") { S.tx = null; render(); await loadTranscript(r.id, r.date); }
  if (r.view === "feed") { render(); await load(new Set(["feed"])); }
  if (r.view === "approvals") { render(); await load(new Set(["grants"])); }
  if (r.view === "search") { render(); await runSearch(r.q); }
  if (r.view === "setup") { render(); scrollPage(0); await Promise.all([loadSetup(r.id), loadSkills(r.id), loadConnections()]); render(); return; }
  // A Settings tab with a view of its own also loads the settings once, for the tabs' marks and a change that waits.
  const settingsOnce = () => S.settings ? null : loadSettings();
  if (r.view === "apps") { render(); scrollPage(0); await Promise.all([loadConnections(), settingsOnce(), loadAppsTab(r)]); render(); return; }
  if (r.view === "settings") { render(); scrollPage(0); await loadSettings(); render(); return; }
  if (r.view === "plugin") { render(); scrollPage(0); await loadPluginPage(r); render(); return; }
  if (r.view === "about") { render(); scrollPage(0); await Promise.all([loadAbout(), settingsOnce()]); render(); return; }
  if (r.view === "review") { render(); scrollPage(0); await Promise.all([loadReview(), loadCast(), settingsOnce()]); render(); return; }
  if (r.view === "persona") {
    keepReplyFor(r.id);
    render(); toBottom();
    await Promise.all([loadPersonaTx(r.id), loadSessions(r.id), loadFeedback(r.id), loadOutcomes(r.id), markPersonaRead(r.id), loadPluginSections("chat", r.id)]);
    render(keepBottom());   // the first jump to the bottom happened above; not forced again if he scrolled up since
    // Reached from a link to one message (Home's question rows): the chat opens at it.
    const to = takeScrollTarget();
    const at = to && document.getElementById("m-" + to);
    if (at) at.scrollIntoView({ block: "center" });
    if (reply && reply.persona === r.id) focusComposer();
    return;
  }
  render();
  scrollPage(0);
  if (r.view === "home") { await loadPluginSections("home"); render(); }
});

// ---- shell ----
// On a phone the pane is a drawer the top bar's menu button opens from the right; a new place closes it.
let menuOpen = false;
function setMenu(open) { menuOpen = open; render(); if (open) { const first = document.querySelector(".side .pane a"); if (first) first.focus(); } }

// The rail: the house's places, one icon each with its word, and what waits on each as a count. Beside it, only in a place that has
// one, the pane: the bots in the Bots place and beside a bot's chat, the kinds of activity, the sections inside Settings. On a phone the rail is the tab bar
// at the bottom and the pane a drawer behind the top bar's menu button (mobile.css).
const paneOf = r => r.view === "bots" || r.view === "persona" || r.view === "setup" ? "bots" : inSettings(r) ? "settings" : r.view === "feed" ? "feed" : null;

function railView(r) {
  const waiting = S.approvals.filter(needsApproval).length;
  const notices = unreadNotices().length;   // what home's Notices group lists
  const place = (href, name, ic, on, n, hot, says) =>
    // The word comes first, so it is what a screen reader and a search read; the icon is drawn above it (pages.css).
    h("a", { href, class: on ? "on" : "", "aria-label": says || null, title: says || name, ...(on ? { "aria-current": "page" } : {}) },
      h("span", { class: "w" }, name),
      h("span", { class: "ic" }, icon(ic, 21), n ? h("span", { class: "n" + (hot ? " hot" : "") }, n > 99 ? "99+" : String(n)) : null));
  return h("div", { class: "rail" },
    h("a", { href: "#/", class: "rail-mark", "aria-label": "Bots, home", title: "Bots" }, "B"),
    h("nav", { class: "rail-nav", "aria-label": "Places" },
    place("#/", "Home", "home", r.view === "home", notices, false, notices ? "Home, " + plural(notices, "notice") : null),
    // Approvals is always a place on the rail; its count shows only while something waits on you.
    place("#/approvals", "Approvals", "approvals", r.view === "approvals", waiting, true, waiting ? "Approvals, " + waiting + " waiting" : null),
    place("#/bots", "Bots", "bots", r.view === "bots" || r.view === "persona" || r.view === "setup", unreadBots(), true, unreadBots() ? "Bots, " + plural(unreadBots(), "unread message") : null),
    place("#/feed", "Activity", "activity", r.view === "feed"),
    place("#/runs", "Runs", "runs", r.view === "runs" || r.view === "run"),
    place("#/search", "Search", "search", r.view === "search"),
    // A plugin's pages, each with its icon and what waits on it there (HouseHooks.badge).
    ...sidebarPages().map(p => place(p.alias ? "#/" + p.alias : pageHref(p), p.label, p.icon || "page", r.view === "plugin" && r.plugin === p.plugin && r.page === p.id, p.badge || 0, true, p.badge ? p.label + ", " + p.badge + " for you" : null)),
    h("span", { class: "rail-gap" }),
    place("#/settings", "Settings", "settings", inSettings(r))));
}

// What the bots have unread, as the rail counts it: the same numbers as their rows.
const unreadBots = () => S.personas.reduce((n, p) => n + Math.max(p.unread, S.surfaces.filter(x => x.persona === p.id).length), 0);

function foot() {
  const st = S.status;
  const busy = st ? st.running.length : 0;
  return h("div", { class: "foot" },
    h("div", { class: "foot-state" + (!st || st.model === "checking" ? "" : st.model === "ok" ? " ok" : " down") },
      !st ? "Connecting…" : st.model === "ok" ? "Model ready" + (busy ? " · " + busy + " working" : "")
        : st.model === "checking" ? "Checking the model…" : modelWords(st).title),
    st && st.model_configured !== false && S.model && S.model.id
      ? h("a", { class: "foot-model", href: "#/settings/model", title: modelFoot(S.model) }, S.model.id) : null,
    h("div", {}, h("button", { onclick: () => ask({ title: "Forget the token?", body: "This browser asks for it again next time.", confirm: "Forget token", danger: true, run: forget }) }, "Forget token")));
}

function sideView(r) {
  const pane = paneOf(r);
  if (!pane) return h("aside", { class: "side", "aria-label": "Navigation" }, railView(r));
  if (pane === "feed")
    return h("aside", { class: "side", "aria-label": "Navigation" }, railView(r),
      h("div", { class: "pane" }, h("div", { class: "brand" }, h("a", { class: "pane-h", href: "#/feed" }, "Activity")), feedNav(), foot()));
  if (pane === "settings")
    return h("aside", { class: "side", "aria-label": "Navigation" }, railView(r),
      h("div", { class: "pane" }, h("div", { class: "brand" }, h("span", { class: "pane-h" }, "Settings")), settingsNav(), foot()));
  const people = S.personas.map(p => {
    const st = stateOf(p);
    return h("a", { href: "#/p/" + encodeURIComponent(p.id), class: r.id === p.id ? "on" : "" },
      avatar(p.id, null, st.busy),
      h("span", { class: "txt" }, h("span", { class: "name" }, who(p.id)), h("span", { class: "state" + (st.hot ? " hot" : "") }, st.text)),
      unreadBadge(Math.max(p.unread, S.surfaces.filter(x => x.persona === p.id).length)));   // a question that waits keeps a count after its chat was opened, and is not counted twice while its message is unread
  });
  const broken = Object.keys(S.errors).filter(id => !S.personas.some(p => p.id === id)).map(id =>
    h("a", { href: "#/p/" + encodeURIComponent(id), class: r.id === id ? "on" : "" },
      avatar(id),
      h("span", { class: "txt" }, h("span", { class: "name" }, id), h("span", { class: "state hot" }, "persona.md has an error")),
      unreadBadge(unreadMessages().filter(m => ownerOf(m) === id).length)));
  return h("aside", { class: "side", "aria-label": "Navigation" }, railView(r),
    h("div", { class: "pane" },
      h("div", { class: "brand" },
        h("a", { class: "pane-h", href: "#/bots" }, "Bots"),
        h("a", { href: "#/", class: "iconbtn", title: "New message", "aria-label": "New message" }, icon("compose", 18))),
      h("div", { class: "who", role: "list", "aria-label": "Bots" }, people, broken),
      foot()));
}

// The foot shows the model's id; its hover names the host it runs on too (the token-gated route has the URL).
function modelFoot(m) {
  try { return m.id + " on " + new URL(m.base_url).host + " · Model settings"; } catch { return m.id + " · Model settings"; }
}

// The banner while the model does not answer: one link to the Model tab, which says the same in its State row and so draws no banner.
// Its class names the page, so it lines up with that page's own column.
function healthView(r) {
  const st = S.status;
  if (!st || st.model !== "unreachable") return null;
  if (r.view === "settings" && r.tab === "model") return null;
  const waiting = st.pending.length ? " · " + st.pending.length + " waiting" : "";
  const running = st.running.length ? " · " + st.running.length + " still running" : "";
  const col = r.view === "home" ? " at-home" : pluginWide(r) ? " at-wide" : "";
  return h("div", { class: "health" + col, role: "status" },
    h("a", { class: "health-in", href: "#/settings/model" },
      h("span", { class: "line" }, modelWords(st).line + waiting + running),
      st.model_error ? h("span", { class: "why" }, modelWords(st).why) : null,
      h("span", { class: "go" }, "Model settings")));
}

// After an update: bots restarted on new page code while this page kept the old modules (S.stale, noteBuild in data.js). A page no
// one is looking at, with nothing typed, nothing attached and no dialog up, reloads by itself; one on screen says so and offers Reload.
function updateView(r) {
  if (!S.stale) return null;
  const col = r.view === "home" ? " at-home" : pluginWide(r) ? " at-wide" : "";
  return h("div", { class: "health update" + col, role: "status" },
    h("button", { class: "health-in", type: "button", onclick: () => location.reload() },
      h("span", { class: "line" }, "bots was updated"),
      h("span", { class: "why" }, "This page still runs the version from before."),
      h("span", { class: "go" }, "Reload")));
}

const typed = v => typeof v === "string" ? v.trim() !== "" : Array.isArray(v) ? v.some(typed) : v && typeof v === "object" ? Object.values(v).some(typed) : false;
// Nothing the owner would lose to a reload: no text in a draft, no file picked for a composer, no dialog up.
const idle = () => !typed(draft) && !Object.values(picked).some(f => f.length) && !dialogOpen();
function reloadIfAway() {
  if (S.stale && document.hidden && idle()) location.reload();
}

function topView(r) {
  let title = { home: "Home", approvals: "Approvals", bots: "Bots", feed: "Activity", runs: "Runs", run: "Run", search: "Search", settings: "Settings" }[r.view] || "";
  if (inSettings(r)) title = "Settings";
  if (r.view === "plugin") title = (pageOf(r) || { label: "" }).label;
  let lead = null;
  const inBot = r.view === "persona" || r.view === "setup";
  if (inBot) { title = who(r.id); lead = avatar(r.id, "sm"); }
  // A phone's top bar: back to the list from a bot, search, which the tab bar has no room for, and the menu where the place has a pane
  // (the Bots page is its own list, so it has none). A spacer on the left keeps the title centred.
  const menu = paneOf(r) && r.view !== "bots";
  const spacer = () => h("span", { class: "iconbtn", "aria-hidden": "true" });
  return h("header", { class: "top" },
    inBot ? h("a", { href: r.view === "setup" ? "#/p/" + encodeURIComponent(r.id) : "#/bots", class: "iconbtn", "aria-label": r.view === "setup" ? "Back to the chat" : "All bots" }, icon("back", 20)) : spacer(),
    menu ? spacer() : null,
    h("div", { class: "title" }, lead, h("span", {}, title)),
    r.view === "search" ? spacer() : h("a", { href: "#/search", class: "iconbtn", "aria-label": "Search" }, icon("search", 19)),
    menu ? h("button", { class: "iconbtn menu-btn", "aria-label": "Menu", "aria-expanded": menuOpen ? "true" : "false", onclick: () => setMenu(!menuOpen) }, icon("menu", 20)) : null);
}

window.addEventListener("pagehide", clearSecretFields);
window.addEventListener("pagehide", sfFlush);
// A phone's tab sent to the background fires visibilitychange, not always pagehide, and its timers stop: a held press goes now. A desktop tab switched away from fires it too, so the press goes then as well (docs/surfaces.md).
document.addEventListener("visibilitychange", () => { if (document.hidden) sfFlush(); });

// ---- the token ----
function gateView(msg) {
  const input = h("input", { type: "password", placeholder: "token", autocomplete: "off", autofocus: true, "aria-label": "Token" });
  const go = async () => {
    setToken(input.value.trim());
    if (!token) return;
    try {
      await api("/api/personas");
      try { localStorage.setItem(TOKEN_KEY, token); } catch (_) {}
      await load(); render(); stream();
    } catch (e) {
      setToken("");
      try { localStorage.removeItem(TOKEN_KEY); } catch (_) {}
      render(false, e.message);
    }
  };
  input.addEventListener("keydown", e => { if (e.key === "Enter") go(); });
  return h("div", { class: "gate" },
    h("h1", {}, "Bots"),
    h("p", { class: "muted" }, "On the computer bots runs on, type ", h("span", { class: "mono" }, "bots open"), " in Terminal to sign in, or paste the token from ", h("span", { class: "mono" }, "~/.config/bots/token"), ". This browser keeps it."),
    h("div", { class: "field" }, input, h("button", { class: "btn primary", onclick: go }, "Open")),
    msg ? h("div", { class: "error-line" }, msg) : null);
}

function render(stick, msg) {
  const root = document.getElementById("root");
  const focused = document.activeElement && (document.activeElement.tagName === "TEXTAREA" || (document.activeElement.tagName === "INPUT" && document.activeElement.hasAttribute("data-key")));
  const activeId = !focused && document.activeElement && document.activeElement.id ? document.activeElement.id : null;
  const focusKey = focused ? document.activeElement.getAttribute("data-key") : null;
  const aboutCaret = focusKey === "about" || (focusKey && (focusKey.startsWith("secret:") || focusKey.startsWith("app:") || focusKey.startsWith("goal:text:") || focusKey.startsWith("sf:"))) ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  const scrollY = pageY();
  // A panel over the page that scrolls on its own (a plugin's task view marks itself data-keep-scroll): kept where it was.
  const modalY = (document.querySelector("[data-keep-scroll]") || {}).scrollTop || 0;
  // The sidebar's list scrolls on its own and is rebuilt on every render: keep it where he left it.
  const sideY = (document.querySelector(".side .pane") || {}).scrollTop || 0;
  if (!token) { root.replaceChildren(gateView(msg)); return; }
  const r = route();
  let main;
  if (r.view === "persona") main = personaView(r.id);
  else if (r.view === "setup") main = setupView(r.id);
  else if (r.view === "approvals") main = approvalsView();
  else if (inSettings(r)) main = settingsView();
  else if (r.view === "plugin") main = pluginView(r);
  else if (r.view === "runs") main = runsView();
  else if (r.view === "run") main = runView(r.id);
  else if (r.view === "feed") main = feedView();
  else if (r.view === "search") main = searchView(r.q);
  else if (r.view === "bots") main = botsView();
  else main = homeView();
  const drawer = menuOpen && paneOf(r) && r.view !== "bots";
  root.replaceChildren(h("div", { id: "app", class: "v-" + r.view + (paneOf(r) ? " has-pane" : "") + (drawer ? " menu-open" : "") },
    sideView(r),
    drawer ? h("button", { class: "scrim", "aria-label": "Close the menu", onclick: () => setMenu(false) }) : null,
    h("div", { class: "col" }, topView(r), main.bar || null, updateView(r), healthView(r), main),
    dialogView()));
  if (stick === true) toBottom(); else scrollPage(scrollY);
  const modal = document.querySelector("[data-keep-scroll]");
  if (modal) modal.scrollTop = modalY;
  const side = document.querySelector(".side .pane");
  if (side) side.scrollTop = sideY;
  if (focused) {
    const ta = (focusKey && root.querySelector('[data-key="' + focusKey + '"]')) || root.querySelector(".composer textarea") || root.querySelector("textarea");
    if (ta) { ta.focus(); try { if (ta.setSelectionRange) ta.setSelectionRange(aboutCaret ? aboutCaret[0] : ta.value.length, aboutCaret ? aboutCaret[1] : ta.value.length); } catch {} }  // a number input refuses a selection
  }
  const next = takeFocusNext();
  const asked = next ? document.getElementById(next) : null;   // an element a render no longer draws (a row that was dismissed meanwhile) must not cost the focus
  if (asked) asked.focus();
  else if (activeId) { const el = document.getElementById(activeId); if (el && el !== document.activeElement) el.focus(); }
  const n = S.approvals.filter(needsApproval).length;
  document.title = n ? "(" + n + ") Bots" : "Bots";
  reloadIfAway();
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) { pluginsHidden(); reloadIfAway(); }
  else if (token && route().view === "plugin") pluginBack(route());
});
document.addEventListener("visibilitychange", () => {
  // Back from the provider's consent: the connection may have changed meanwhile.
  if (!document.hidden && token && ["apps", "setup"].includes(route().view)) soon("connections");
});
document.addEventListener("keydown", e => {
  if (e.key === "Escape" && closeDialog()) return;
  if (e.key === "Escape" && menuOpen) { setMenu(false); return; }
  if (e.key === "Escape" && escapeSetup()) return;
  if (e.key === "Escape" && !e.defaultPrevented && pluginEscape(route())) return;
});
// Relative times move on: redraw each minute, unless someone is selecting or typing.
setInterval(() => {
  if (!token || document.hidden || window.getSelection().toString()) return;
  if (document.activeElement && ["TEXTAREA", "INPUT", "SELECT"].includes(document.activeElement.tagName)) return;
  render(keepBottom());
}, 60_000);

(async () => {
  const signin = await signInFromLink(location.hash, (h) => history.replaceState(null, "", h)).catch(() => ({ error: "The sign-in link did not work. Run bots open again, or paste the token." }));
  if (signin && signin.token) { try { localStorage.setItem(TOKEN_KEY, signin.token); } catch (_) {} }
  if (!token) { render(false, signin && signin.error); return; }
  try {
    await load();
    const r = route();
    if (r.view === "run") await loadTranscript(r.id, r.date);
    if (r.view === "persona") await loadPersonaTx(r.id);
    if (r.view === "search") await runSearch(r.q);
    if (r.view === "plugin") await loadPluginPage(r);
    if (r.view === "home") await loadPluginSections("home");
    if (r.view === "persona") await loadPluginSections("chat", r.id);
  } catch (e) { if (!token) return; }
  render(route().view === "persona");
  stream();
})();
