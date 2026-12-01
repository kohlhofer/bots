// The Settings page: what this house runs with, and the part of it that is safe to change from here; its Apps, About you and Review tabs draw from their own modules. The model, with a button that asks its server now; your name and the limits; the plugins the house lists, what each tool says it does, whether it works here and who uses it; who can open this page; and a few facts about this computer.
// A change is not written when you save it: the server keeps it beside bots.yaml with the exact difference, and only "Apply and restart" writes the file and restarts bots. Every question the server can answer is answered by the server; this page only asks and shows the answer.

import { rerender as render } from "./late.js";
import { S } from "./state.js";
import { loadSettings } from "./data.js";
import { disclose, h } from "./dom.js";
import { api } from "./net.js";
import { route, OWN_VIEW_TABS } from "./router.js";
import { clock } from "./time.js";
import { hue, who } from "./people.js";
import { barView, card, kTokens, row, withBar } from "./widgets.js";
import { appsSection, pluginAppsSection } from "./apps.js";
import { appsTabHref, appsTabOf, appsTabs, appsTabSection, settingsTabs } from "./plugins.js";
import { REVIEW_LINE, reviewSection } from "./review.js";
import { ABOUT_LINE, aboutSection } from "./about.js";

// What the last "Check now" found, and whether one is on its way. Kept here, not in the DOM: a refresh rebuilds the page under it.
const check = { busy: false, result: null, error: "" };

// Asks the model's server through the one route that does; the answer is kept and drawn.
export async function checkNow() {
  if (check.busy) return;
  check.busy = true; check.error = "";
  render();
  try { check.result = await api("/api/settings/model/check", { method: "POST", body: "{}" }); }
  catch (e) { check.result = null; check.error = e.message; }
  check.busy = false;
  render();
}

const sub = (t, tone) => h("span", { class: "sub" + (tone ? " tone-" + tone : "") }, t);
const mono = t => h("span", { class: "mono" }, t);
const plural = (n, w) => n + " " + w + (n === 1 ? "" : "s");
const list = names => names.length < 3 ? names.join(" and ") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
const cap = t => t.charAt(0).toUpperCase() + t.slice(1);
// The old section heads, inside a card: the first one is the card's own title.
const head = (title, aside) => h("div", { class: "set-card-h" }, h("h2", {}, title), aside || null);
const cardOf = (parts, label) => parts.length ? h("section", { class: "set-card", "aria-label": label }, ...parts) : null;

// The page's tabs: one area of the house each, so a change is found where it belongs and the page is not one long scroll.
// MCP & APIs, a plugin's apps tab, About you and Review keep their own view and their own data (router.js OWN_VIEW_TABS); the rest draw from the settings.
const TABS = [
  ["general", "General", "Your name and the limits every persona works within"],
  ["model", "Model", "The model every persona thinks with"],
  ["plugins", "Plugins", "Code that adds tools, pages and services to the house"],
  ["apps", "MCP & APIs", "The MCP servers and REST APIs the bots use with your credentials"],
  ["about", "About you", ABOUT_LINE],
  ["review", "Review", REVIEW_LINE],
  ["system", "System", "Who can open this page, updates, and this computer"],
];
// A plugin that adds apps (Composio) has a tab of its own after MCP & APIs, and a plugin's page placed in Settings (Agents) one before System,
// while the plugin is loaded: its id is "plugin:<plugin>/<page>".
const tabsNow = () => {
  const out = [...TABS];
  out.splice(out.findIndex(t => t[0] === "apps") + 1, 0, ...appsTabs().map(p => ["plugin:" + p.plugin + "/" + p.id, p.label, "The apps " + p.label + " adds", appsTabHref(p)]));
  out.splice(out.findIndex(t => t[0] === "system"), 0, ...settingsTabs().map(p => ["plugin:" + p.plugin + "/" + p.id, p.label, p.label, appsTabHref(p)]));
  return out;
};
const tabOf = r => {
  if (r.view === "apps" && r.plugin) { const p = appsTabOf(r); return p ? "plugin:" + p.plugin + "/" + p.id : "plugin:"; }
  return OWN_VIEW_TABS.includes(r.view) ? r.view : TABS.some(t => t[0] === r.tab) ? r.tab : "general";
};
const ownView = tab => OWN_VIEW_TABS.includes(tab) || tab.startsWith("plugin:");

// The sections, listed in the pane while Settings is open (main.js), on a phone in the menu's drawer.
export function settingsNav() {
  const d = S.settings && S.settings.plugins ? S.settings : null;
  const on = tabOf(route());
  const off = d ? d.plugins.items.filter(x => x.on === false).length : 0;
  const mark = id => {
    if (!d) return null;
    if (id === "model") return d.model.state === "ok" || d.model.state === "checking" ? null : h("span", { class: "warn-dot", role: "img", "aria-label": "not answering" });
    if (id === "plugins") return d.plugins.items.length - off ? h("span", { class: "n" }, String(d.plugins.items.length - off)) : null;
    return null;
  };
  return h("nav", { class: "nav sections", "aria-label": "Settings sections" },
    tabsNow().map(([id, label, , href]) => h("a", { href: href || "#/settings" + (id === "general" ? "" : "/" + id), class: on === id ? "on" : "", ...(on === id ? { "aria-current": "page" } : {}) }, h("span", {}, label), mark(id))));
}

// A tab with a view of its own, as cards: it does not wait for the settings, and draws only what its own module holds.
function pageBody(tab) {
  if (tab === "apps") return [cardOf([appsSection()].flat(), "MCP & APIs")];
  if (tab.startsWith("plugin:")) {
    const p = appsTabOf(route());
    if (!p) return [h("p", { class: "setup-note" }, "No tab here: the plugin that has it is not loaded, or it is off.")];
    return [cardOf(p.place === "settings" ? [appsTabSection(p)] : pluginAppsSection(p).flat(), p.label)];
  }
  if (tab === "about") return [cardOf(aboutSection(), "About you")];
  return reviewSection().map((part, i) => cardOf(part, i ? "Week" : "Cast"));
}

export function settingsView() {
  const d = S.settings;
  const tab = tabOf(route());
  const at = tabsNow().find(t => t[0] === tab) || [tab, "Not here", ""];
  // A tab with a view of its own opens with the same sentence in its card: the bar says only its name.
  const bar = barView({ title: at[1], line: ownView(tab) ? null : at[2] + "." });
  const e = d && d.edit;
  const top = e ? [...awayNote(e), ...waitingBar(e)] : [];
  if (ownView(tab)) return withBar(bar, h("main", { class: "set-page" }, ...top, ...pageBody(tab).filter(Boolean)));
  if (!d) {
    return withBar(bar, h("main", { class: "set-page" }, S.settingsError ? h("div", { class: "error-line" }, "Could not load the settings: " + S.settingsError) : h("p", { class: "sub" }, "Loading…")));
  }
  let body;
  const placed = where => (e && e.fields && e.fields.plugins || []).filter(p => (p.place || "general") === where);
  if (tab === "model") body = [cardOf(modelSection(d.model, e), "Model"), ...placed("model").map(p => cardOf(pluginSettingsSection(e, p), cap(p.plugin)))];
  else if (tab === "plugins") body = pluginsSection(d.plugins, e);
  else if (tab === "system") body = [e ? cardOf(accessSection(e), "Who can open this page") : null, cardOf(updatesSection(d), "Updates"), cardOf(pushSection(), "Notifications"), cardOf(computerSection(d.computer), "This computer")];
  else body = e && e.fields ? [cardOf(youSection(e), "You"), cardOf(limitsSection(e), "Limits"), ...placed("general").map(p => cardOf(pluginSettingsSection(e, p), cap(p.plugin)))] : [h("p", { class: "setup-note" }, "These settings could not be read: " + plainReason(e && e.why_not))];
  return withBar(bar, h("main", { class: "set-page" },
    ...top,
    h("p", { class: "set-lede" }, "A change waits at the top of this page until you apply it. Everything else lives in bots.yaml in your house folder."),
    ...body.filter(Boolean)));
}

// ---- Model ----
function modelSection(m, e) {
  const out = [head("Model", e && canEdit(e) && ed.open !== "model" ? editLink("model") : null)];
  if (ed.open === "model" && e && e.fields) return [...out, ...modelForm(e)];
  if (!m.configured) {
    out.push(row("Model", "None yet"),
      h("p", { class: "setup-note" }, "bots needs a model to think with. Press Edit to choose one: your ChatGPT plan, Claude with an Anthropic key, a model on this computer through LM Studio or Ollama, or a hosted one through OpenRouter. Until then your messages wait, and nothing is lost."));
    return out;
  }
  const state = m.state === "ok" ? ["Ready", "ok"] : m.state === "checking" ? ["Checking…", ""] : ["Not answering", "accent"];
  out.push(
    row("State", h("span", { class: state[1] ? "tone-" + state[1] : "" }, state[0]), m.why ? sub(m.why) : null,
      m.state === "ok" || m.state === "checking" ? null : sub(m.hosted ? "Press Check now to ask " + (m.kind_label || "the provider") + " again." : "Is the server running at " + m.base_url + "? Press Check now to ask it.")),
    row("Model", mono(m.id), m.name && m.name !== "default" ? sub("The default model, " + m.name + ", in bots.yaml's models: list.") : null),
    row("Provider", m.kind_label || "OpenAI-compatible server"),
    m.hosted ? null : row("Server", mono(m.base_url)),
    keyRow(m.key),
    row("Context window", kTokens(m.context_window) + " tokens", sub("Only describes the server; set its own context length to match.")),
    row("Longest reply", kTokens(m.max_tokens) + " tokens"),
    row("Thinking", cap(m.thinking)),
    row("Pictures", m.images ? "It can look at pictures" : "Text only"),
    // The provider label is a name every saved conversation keeps: shown only when it is not the default, in words, since it never needs changing.
    m.provider && m.provider !== "house" ? row("Conversations saved as", mono(m.provider), sub("A name stored with each saved conversation. Keep it as it is, so the bots go on finding what they talked about.")) : null,
    row("When runs stop", "A run stops at " + kTokens(m.run_stops_at_tokens) + " tokens, and a session compacts past " + kTokens(m.session_compact_tokens) + "."),
    checkRow(m));
  return out;
}

function keyRow(k) {
  if (k.source === "signin") return k.found ? row("Sign-in", "Signed in", sub("Kept in bots' config folder, readable only by you.")) : row("Sign-in", h("span", { class: "tone-accent" }, "Not signed in"), sub("Press Edit, then sign in. Runs wait until then."));
  if (k.source === "none") return row("Key", "None: this server does not ask for one");
  if (k.found) return row("Key", "Key file ", mono(k.file), sub("Found. The key itself is never shown here."));
  return row("Key", h("span", { class: "tone-accent" }, "The key file "), mono(k.file), h("span", { class: "tone-accent" }, " is missing or empty"),
    sub("Put the model's key in that file, in bots' config folder. bots reads it on every call, so no restart is needed."));
}

// The button and what it found, in a live region.
function checkRow(m) {
  const r = check.result;
  const said = [];
  if (check.busy) said.push("Asking the server…");
  else if (check.error) said.push(h("span", { class: "tone-accent" }, check.error));
  else if (r && r.ok) {
    said.push(r.held ? "The server answered, but runs still wait: " + r.held + "." : "The server answered and lists " + m.id + ".",
      sub("Checked at " + clock(new Date(r.checked_at)) + ". This proves the server answers and knows the model. It does not prove that the model can call tools, or that the server was given a context length of at least 98,304 tokens. Set those by hand (docs/model.md)."));
  } else if (r) {
    said.push(h("span", { class: "tone-accent" }, "The server is not ready: " + r.said + "."));
    if (r.listed) said.push(sub(r.listed.length ? "It lists: " + r.listed.join(", ") + " (" + r.listed.length + " of " + r.listed_count + ")." : "It lists no models."));
    said.push(sub(r.kind === "refused" || r.kind === "key"
      ? "bots reads the key file on every call, so fix the file and press Check now again."
      : "bots.yaml itself is fine. The server, its address or the model id needs a look."),
      sub("Checked at " + clock(new Date(r.checked_at)) + "."));
  }
  return row("Check now",
    h("button", { class: "btn", disabled: check.busy, onclick: checkNow }, "Check now"),
    h("div", { role: "status", "aria-live": "polite" }, said));
}

// ---- Plugins ----
// Each plugin is a card with a switch. Off keeps its folder in bots.yaml (plugins_off) and stops its code running from the next restart; Remove takes it out.
function pluginsSection(p, e) {
  const out = [h("p", { class: "set-lede" }, "A plugin runs inside bots as you, with your files and secrets, so add only code you have read. Turning one off stops its code running from the next restart and keeps it here to turn back on.")];
  // The model providers are always there, so "none yet" is about the plugins the owner adds.
  if (p.items.length) out.push(h("div", { class: "plug-list" }, p.items.map(x => pluginCard(x, e))));
  if (!p.items.some(x => x.how !== "always")) out.push(h("section", { class: "set-card set-empty" }, h("p", {}, p.key === "empty" ? "bots.yaml lists no plugins." : p.items.length ? "No other plugins yet." : "No plugins yet."), h("p", { class: "sub" }, "Add one below, or see docs/plugins.md.")));
  if (p.missing.length) out.push(card("Needs a look", null, p.missing.map(m => row(cap(m.name),
    m.name + " names " + list(m.tools) + ", which no plugin gives. It still runs, without " + (m.tools.length === 1 ? "that tool" : "those tools") + ". Turn " + (m.tools.length === 1 ? "it" : "them") + " off on its Setup page, or add the plugin that gives " + (m.tools.length === 1 ? "it" : "them") + ".",
    h("span", { class: "acts" }, h("a", { class: "link", href: "#/p/" + encodeURIComponent(m.persona) + "/setup" }, "Open Setup"))))));
  if (e && e.picker && canEdit(e)) out.push(card("Add a plugin", null, ...addPlugin(e)));
  return out;
}

// Whether the plugin will be on after the next restart: what the staged file (or the file) says, else what runs.
const stagedOn = (x, e) => e && Array.isArray(e.plugins_off) ? !e.plugins_off.includes(x.path) : x.on;

function pluginCard(x, e) {
  const name = x.name || x.spec;
  // Fields only ever get added: a server without the switch has no `on`, `pages` or `how`, and every plugin it lists is on.
  const on = x.on !== false, pages = x.pages || [];
  const will = stagedOn({ ...x, on }, e);
  const failed = on && x.state !== "loaded";
  const chips = [
    x.in_repo ? "Comes with bots" : x.path && x.path.startsWith("./plugins/") ? "In your house" : null,
    x.how === "bundled" ? "Loads because bots.yaml has its block" : null,
    x.how === "kept" ? "On because this house already has tasks" : null,
    x.how === "always" ? "Always on" : null,
    x.provides ? "Gives models: " + x.provides.label : null,
    x.provides && x.provides.used ? "Your model runs through it" : null,
    // An opt-in is one switch for several of its tools: counted as what it is, and its tools as tools.
    on && x.tools.filter(t => !t.gives).length ? plural(x.tools.filter(t => !t.gives).length, "tool") : null,
    on && x.tools.some(t => t.gives) ? x.tools.filter(t => t.gives).map(t => "Switch: " + t.name).join(", ") : null,
    ...pages.map(pg => "Page: " + pg.label),
    x.claims ? "Settings: " + x.claims + ": in bots.yaml" : null,
    x.service ? "Runs while bots runs" : null,
  ].filter(Boolean);
  const pending = will !== on ? h("span", { class: "chip wait" }, will ? "On after restart" : "Off after restart") : null;
  const swId = "plug-sw-" + name.replace(/[^a-z0-9-]/gi, "-");
  // A button drawn as a track and a knob, not a checkbox: Safari draws a checkbox marked as a switch its own way, and styling it left only the knob.
  // It never flips on the click itself: the server stages the change (or asks first), and the page draws what it answered.
  const always = x.how === "always";
  const sw = h("button", { type: "button", role: "switch", class: "switch", id: swId, "aria-checked": will ? "true" : "false",
    disabled: always || !canEdit(e) || plug.busy || failed, "aria-label": (will ? "Turn off " : "Turn on ") + name,
    onclick: () => { will ? turnOff(x) : turnOn(x); } }, h("span", { class: "knob", "aria-hidden": "true" }));
  const ask = plug.off && plug.off.path === x.path ? offConfirm(x, name) : null;
  const details = [];
  if (failed) details.push(row("State", h("span", { class: "tone-accent" }, "Did not load"), x.error ? sub(x.error) : null));
  if (x.path) details.push(row("Folder", mono(x.path)));
  for (const t of x.tools) details.push(toolRow(t));
  if (x.tools.some(t => !t.used_by.length)) details.push(h("p", { class: "set-hint" }, "A tool that is not used yet is turned on from a persona's Setup page."));
  for (const k of x.skipped) details.push(row("Left out", "Not installed: " + k.name + ", because " + k.why + "."));
  if (e && canEdit(e) && x.how !== "bundled" && x.how !== "kept" && !always) details.push(removeRow(x, name));
  if (x.how === "kept") details.push(h("p", { class: "set-hint" }, "It comes with bots. This house had tasks before they became a plugin, so it stays on without a line in bots.yaml. Turn it off here; the tasks stay in the house for when it is on again."));
  if (always) details.push(h("p", { class: "set-hint" }, "It comes with bots and every house has it: a model entry in bots.yaml with no kind: is read by it, so it cannot be turned off or removed. Change the model on the Model tab."));
  if (x.how === "bundled") details.push(h("p", { class: "set-hint" }, "It comes with bots and loads because bots.yaml has its " + (x.claims || name) + ": block. Turn it off here, or take the block out of bots.yaml by hand to remove it."));
  return h("section", { class: "plug" + (will ? "" : " off"), "aria-label": name },
    h("div", { class: "plug-head" },
      h("span", { class: "plug-mark", style: "--h:" + hue(name), "aria-hidden": "true" }, name.charAt(0).toUpperCase()),
      h("div", { class: "plug-main" },
        h("div", { class: "plug-name" }, h("label", { for: swId }, name), pending),
        h("p", { class: "plug-about" }, on ? (x.description || "No description.") : "Off. Its code does not run, so bots knows only its folder."),
        chips.length ? h("div", { class: "chips" }, chips.map(c => h("span", { class: "chip" }, c))) : null),
      h("div", { class: "plug-switch" }, sw)),
    ask,
    plug.msg && plug.at === x.path ? h("div", { class: "error-line", role: "status" }, plug.msg) : null,
    details.length ? disclose("settings:plugin:" + name, "set-more", on ? "Tools and details" : "Its folder", details) : null);
}

function offConfirm(x, name) {
  const r = plug.off;
  return h("div", { class: "confirm", role: "group", "aria-label": "Turn off " + name },
    h("p", {}, h("b", {}, "Turn " + name + " off?")),
    h("p", { class: "muted" }, "From the next restart its code does not run" + ((x.pages || []).length ? ", its page leaves the sidebar" : "") + " and its tools are not offered. It stays in bots.yaml, ready to turn back on."),
    r.holders.length ? h("p", { class: "muted" }, list(r.holders.map(u => cap(u.name))) + (r.holders.length === 1 ? " uses" : " use") + " its tools (" + list([...new Set(r.holders.flatMap(u => u.tools))]) + ") and will work without them.") : null,
    h("div", { class: "actions" },
      h("button", { class: "btn primary", disabled: plug.busy, onclick: () => switchPlugin(x, "off", true) }, "Turn off"),
      h("button", { class: "link", onclick: () => { plug.off = null; render(); } }, "Cancel")));
}

const turnOff = x => switchPlugin(x, "off", false);
const turnOn = x => switchPlugin(x, "on", false);

async function switchPlugin(x, action, confirm) {
  if (plug.busy) return;
  plug.busy = true; plug.msg = ""; plug.at = x.path;
  render();
  try {
    const r = await post("/api/settings/plugins", { action, spec: x.path, ...(confirm ? { confirm: true } : {}) });
    if (r.needs_confirm) plug.off = { path: x.path, holders: r.holders || [] };
    else { plug.off = null; await loadSettings(); }
  } catch (err) { plug.msg = err.message; }
  plug.busy = false;
  render();
}

const people = us => us.map((u, i) => [i ? (i === us.length - 1 ? " and " : ", ") : "", h("a", { class: "link", href: "#/p/" + encodeURIComponent(u.id) + "/setup" }, cap(u.name))]);

// A tool is one group: its name and what it says, what it does, then one line of whether it works here and who uses it.
function toolRow(t) {
  const works = t.available === null ? h("span", { class: "tone-ok" }, "Works on this computer") : h("span", { class: "tone-accent" }, "Not available here: " + t.available);
  const use = t.used_by.length ? ["Used by ", people(t.used_by)] : "Not used yet";
  return row(t.label,
    mono(t.name), " · " + t.says,
    t.line ? sub(t.line) : null,
    h("span", { class: "sub" }, works, " · ", use),
    t.warning ? sub("Its author adds: " + t.warning) : null,
    t.min_timeout ? sub("Needs runs of at least " + t.min_timeout) : null,
    t.helpers_of.length ? h("span", { class: "sub" }, "Helpers of ", people(t.helpers_of), " may use it") : null);
}

// ---- This computer ----
const SECRETS = {
  keychain: "Kept in your login Keychain.",
  file: "Kept in encrypted files in bots' config folder, with their key beside them (or where BOTS_STORE_KEY points). Anything running as you, and root, can read them. Use full-disk encryption.",
  memory: "Kept in memory only, so they are gone when bots stops.",
};
function computerSection(c) {
  const v = c.version ? "bots " + c.version : "Unknown";
  return [head("This computer"),
    row("bots version", c.sha ? h("span", {}, v, " · ", mono(c.sha.slice(0, 7))) : v),
    row("House folder", mono(c.house)),
    row("Secrets", SECRETS[c.secrets.kind] || c.secrets.kind)];
}

// ---- Notifications on this device (Web Push, src/push.ts) ----
// The service worker is /sw.js; a subscription is sent to bots, which pushes when the number of waiting approvals rises.
const push = { state: "", busy: false, msg: "" };
export function resetPushForTest() { Object.assign(push, { state: "", busy: false, msg: "" }); }

async function pushState() {
  if (typeof window === "undefined" || !window.isSecureContext) return "insecure";
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  const reg = await navigator.serviceWorker.getRegistration("/");
  const sub = reg && await reg.pushManager.getSubscription();
  return sub ? "on" : "off";
}

const bytesOf = (b64u) => Uint8Array.from(atob(b64u.replace(/-/g, "+").replace(/_/g, "/") + "==".slice(0, (4 - b64u.length % 4) % 4)), c => c.charCodeAt(0));
const deviceLabel = () => { const u = navigator.userAgent || ""; return /iPhone/.test(u) ? "iPhone" : /iPad/.test(u) ? "iPad" : /Android/.test(u) ? "Android" : /Mac OS X/.test(u) ? "Mac" : /Windows/.test(u) ? "Windows" : "a browser"; };

async function pushOn() {
  push.busy = true; push.msg = ""; render();
  try {
    if ((await Notification.requestPermission()) !== "granted") { push.state = "denied"; return; }
    const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    await navigator.serviceWorker.ready;
    const { key } = await api("/api/push");
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytesOf(key) });
    await post("/api/push/subscribe", { subscription: sub.toJSON(), label: deviceLabel() });
    push.state = "on";
  } catch (e) { push.msg = e.message; }
  finally { push.busy = false; render(); }
}
async function pushOff() {
  push.busy = true; push.msg = ""; render();
  try {
    const reg = await navigator.serviceWorker.getRegistration("/");
    const sub = reg && await reg.pushManager.getSubscription();
    if (sub) { await post("/api/push/unsubscribe", { endpoint: sub.endpoint }); await sub.unsubscribe(); }
    push.state = "off";
  } catch (e) { push.msg = e.message; }
  finally { push.busy = false; render(); }
}
async function pushTest() {
  push.busy = true; push.msg = ""; render();
  try { const r = await post("/api/push/test", {}); push.msg = r.ok ? "Sent. It arrives in a few seconds." : "bots sent it, but the push service did not take it. Turn notifications off and on again."; }
  catch (e) { push.msg = e.message; }
  finally { push.busy = false; render(); }
}

export function pushSection() {
  const out = [head("Notifications")];
  if (!push.state) { pushState().then(st => { push.state = st; render(); }, () => { push.state = "unsupported"; render(); }); return [...out, h("p", { class: "muted" }, "Checking this browser…")]; }
  const words = {
    insecure: "This browser opened bots over plain http from another computer, so it cannot get notifications. Open bots through Tailscale Serve (an https address), or on the computer bots runs on.",
    unsupported: "This browser cannot get notifications from a page. On an iPhone or iPad, add this page to the Home Screen first (Share, Add to Home Screen), open it from there, and come back here.",
    denied: "Notifications for this page are blocked in the browser's settings. Allow them there, then reload.",
    off: "Get a notification on this device when an approval is waiting, even with the page closed. It says how many wait, never what a card holds.",
    on: "This device gets a notification when an approval is waiting.",
  };
  out.push(h("p", { class: push.state === "on" ? "" : "muted" }, words[push.state] || words.unsupported));
  if (push.state === "off") out.push(h("div", { class: "actions" }, h("button", { class: "btn primary", disabled: push.busy, onclick: pushOn }, "Turn on notifications")));
  if (push.state === "on") out.push(h("div", { class: "actions" }, h("button", { class: "btn", disabled: push.busy, onclick: pushTest }, "Send a test"), h("button", { class: "link", disabled: push.busy, onclick: pushOff }, "Turn off on this device")));
  if (push.msg) out.push(h("p", { class: "muted", role: "status" }, push.msg));
  return out;
}

// ---- Updates ----
// The check, the update and the wait for bots to come back on the new version. Kept here: a refresh rebuilds the page under it.
const upd = { view: null, busy: false, msg: "", confirm: "", phase: "", said: "", from: "", since: 0 };
export function resetUpdatesForTest() { Object.assign(upd, { view: null, busy: false, msg: "", confirm: "", phase: "", said: "", from: "", since: 0 }); }

async function checkUpdates() {
  if (upd.busy) return;
  upd.busy = true; upd.msg = ""; render();
  try { upd.view = await api("/api/update?check=1"); } catch (e) { upd.msg = e.message; }
  upd.busy = false; render();
}

async function updateNow(to) {
  if (upd.busy) return;
  upd.busy = true; upd.msg = ""; upd.confirm = ""; upd.phase = "updating"; upd.said = "Downloading and installing… this takes a minute or two. bots waits until nothing is running.";
  render();
  try {
    const r = await post("/api/settings/update", { to: to || null });
    upd.said = r.said || "";
    if (r.restarting) { upd.phase = "restarting"; upd.from = S.settings.computer.started_at; upd.since = Date.now(); setTimeout(updatePoll, 2000); }
    else upd.phase = "written";
  } catch (e) { upd.phase = ""; upd.said = ""; upd.msg = e.message; }
  upd.busy = false; render();
}

async function updatePoll() {
  if (upd.phase !== "restarting") return;
  try {
    const d = await api("/api/settings");
    if (d.computer.started_at !== upd.from) {
      S.settings = d; S.settingsError = ""; upd.view = d.update || null;
      upd.phase = "back"; upd.said = "bots is back, running " + (d.computer.version ? "bots " + d.computer.version : "the new version") + ".";
      render(); return;
    }
  } catch (_) {}
  if (Date.now() - upd.since > 180000) { upd.phase = "back"; upd.said = "bots has not come back yet. If the new version does not start, bots goes back to the one before by itself. Its log is ~/Library/Logs/bots.log."; render(); return; }
  setTimeout(updatePoll, 2000);
}

function updatesSection(d) {
  const v = upd.view || d.update;
  const out = [head("Updates")];
  if (!v) return out;
  if (v.why_not) { out.push(h("p", { class: "muted" }, v.why_not)); return out; }
  const here = v.tag || ("v" + v.version);
  out.push(row("Running", mono(here)));
  if (upd.phase) out.push(h("p", { class: upd.phase === "back" ? "" : "muted", role: "status" }, upd.said));
  if (upd.phase && upd.phase !== "back") return out;
  if (v.latest && v.available) {
    out.push(row("New version", h("span", {}, mono(v.latest.tag), v.latest.url ? h("span", {}, " · ", h("a", { href: v.latest.url, target: "_blank", rel: "noopener" }, "What changed")) : null)));
    out.push(upd.confirm === v.latest.tag
      ? h("div", { class: "confirm", role: "group", "aria-label": "Update" },
          h("p", {}, h("b", {}, "Update to " + v.latest.tag + " now?")),
          h("p", { class: "muted" }, "bots downloads it next to the version you run, waits until nothing is running, and restarts on it. Your house, personas and settings stay as they are. If it does not start, bots goes back to " + here + " by itself."),
          h("div", { class: "actions" },
            h("button", { class: "btn primary", disabled: upd.busy, onclick: () => updateNow(v.latest.tag) }, "Update and restart"),
            h("button", { class: "link", disabled: upd.busy, onclick: () => { upd.confirm = ""; render(); } }, "Not now")))
      : h("div", { class: "actions" }, h("button", { class: "btn primary", onclick: () => { upd.confirm = v.latest.tag; render(); } }, "Update to " + v.latest.tag)));
  } else if (v.latest) out.push(h("p", { class: "muted" }, "This is the newest version" + (v.checked_at ? ", checked " + clock(new Date(v.checked_at)) : "") + "."));
  if (v.error) out.push(h("p", { class: "error-line" }, "Could not check: " + v.error));
  if (upd.msg) out.push(h("p", { class: "error-line" }, upd.msg));
  out.push(h("div", { class: "actions" },
    h("button", { class: "btn", disabled: upd.busy, onclick: checkUpdates }, upd.busy ? "Checking…" : "Check for updates"),
    v.previous && v.previous !== here && !v.previous_blocked ? (upd.confirm === "back:" + v.previous
      ? h("span", {}, h("button", { class: "btn", disabled: upd.busy, onclick: () => updateNow(v.previous) }, "Go back to " + v.previous + " and restart"), " ", h("button", { class: "link", onclick: () => { upd.confirm = ""; render(); } }, "Not now"))
      : h("button", { class: "link", onclick: () => { upd.confirm = "back:" + v.previous; render(); } }, "Go back to " + v.previous)) : null));
  if (v.previous && v.previous !== here && v.previous_blocked) out.push(h("p", { class: "muted" }, "Going back to " + v.previous + " is not offered: " + here + " changed how your house keeps its data, and " + v.previous + " cannot read it."));
  return out;
}

// ---- Changing things ----
// One form open at a time, kept here and not in the DOM: a refresh rebuilds the page under it.
const ed = { open: "", form: {}, busy: false, msg: "", ask: null };
// The plugin being added (a choice from the server's own list, never a path) and the one being removed.
const plug = { choice: "", step: "", look: null, typed: "", busy: false, msg: "", remove: null, off: null, at: "" };
// Apply and restart: the confirmation, the request, and the wait for bots to come back.
const apply = { confirm: false, busy: false, msg: "", phase: "", said: "", from: "", since: 0 };
const post = (path, body) => api(path, { method: "POST", body: JSON.stringify(body) });
const canEdit = e => !!(e && e.writable);
const editLink = which => h("button", { class: "link", onclick: () => openForm(which) }, "Edit");
const key = k => "settings:" + k;
const reload = async () => { await loadSettings(); render(); };

function openForm(which) {
  ed.open = which; ed.msg = ""; ed.ask = null; ed.busy = false; ed.listed = null; ed.listMsg = ""; ed.listing = false;
  const e = S.settings && S.settings.edit, f = e && e.fields;
  if (f && which === "owner") ed.form = { name: f.owner.explicit || "" };
  else if (f && which === "limits") ed.form = Object.fromEntries(f.limits.map(l => [l.key, String(l.file)]));
  else if (f && which === "model") fillModelForm(f.model, modelProvider(f.model));
  else if (f && which.startsWith("plugin:")) {
    const p = (f.plugins || []).find(x => "plugin:" + x.plugin === which);
    ed.form = p ? Object.fromEntries(p.fields.map(x => [x.id, x.kind === "yesno" ? (x.file == null ? x.default === true : x.file === true) : x.file == null ? "" : String(x.file)])) : {};
    // A key file is a choice first (none, or the house model's when there is no server of its own) and a file second.
    // A required persona starts on the first one, as its list shows it.
    for (const x of p ? p.fields : []) if (x.kind === "persona" && x.required && !ed.form[x.id] && S.personas.length) ed.form[x.id] = S.personas[0].id;
    for (const x of p ? p.fields : []) if (x.kind === "key_file") { ed.form["pick:" + x.id] = x.file == null ? "none" : "file"; if (x.file == null) ed.form[x.id] = p.plugin + "_key"; }
  }
  render();
  if (f && which === "model") afterModelOpen(f.model);
}

// The form for one provider: its own fields under their keys (a key file that is not required has a None / In a file choice), and the
// keys every model has. A provider that is not the entry's starts empty: its fields and the model are chosen anew.
function fillModelForm(m, prov) {
  const same = m.configured && prov && m.kind === prov.kind;
  const own = { kind: prov ? prov.kind : "openai" };
  for (const x of prov ? prov.fields : []) {
    const v = same && m.values ? m.values[x.key] : null;
    own[x.key] = v == null ? "" : String(v);
    if (x.kind === "file" && !x.required) { own["pick_" + x.key] = v ? "file" : "none"; if (!v) own[x.key] = "model_key"; }
    if (x.kind === "file" && x.required) { own["pick_" + x.key] = "file"; if (!v) own[x.key] = prov.kind + "_key"; }
  }
  const hosted = !!(prov && prov.catalog);
  const win = !same ? (hosted ? "auto" : "131072") : hosted && !m.explicit.includes("context_window") ? "auto" : [98304, 131072, 262144].includes(m.context_window) ? String(m.context_window) : "other";
  ed.form = same
    ? { ...own, id: m.id, thinking: m.thinking, window: win, window_other: String(m.context_window), max_tokens: m.explicit.includes("max_tokens") ? String(m.max_tokens) : "", images: m.images, explicit_max: m.explicit.includes("max_tokens"), explicit_window: m.explicit.includes("context_window") }
    : { ...own, id: "", thinking: "off", window: win, window_other: "", max_tokens: "", images: hosted, explicit_max: !!(m.configured && m.explicit.includes("max_tokens")), explicit_window: !!(m.configured && m.explicit.includes("context_window")) };
  ed.listed = null; ed.listMsg = ""; ed.found = null; ed.signin = null;
}

// What the form asks the server for as it opens or changes provider: a hosted provider's models, its sign-in, or the servers on this computer.
function afterModelOpen(m) {
  const prov = formProvider(m);
  if (!prov) return;
  if (prov.catalog) listModels();
  if (prov.sign_in) signIn("status");
  if (prov.kind === "openai" && !(m.configured && m.kind === "openai")) detectServers();
}
function formProvider(m) { const all = m.providers || []; return all.find(p => p.kind === ed.form.kind) || modelProvider(m); }
function switchProvider(m, kind) {
  const prov = (m.providers || []).find(p => p.kind === kind);
  if (!prov) return;
  fillModelForm(m, prov);
  render();
  afterModelOpen(m);
}
async function detectServers() {
  try { ed.found = (await post("/api/settings/model/detect", {})).found || []; } catch (_) { ed.found = []; }
  render();
}
async function signIn(action, extra = {}) {
  const kind = ed.form.kind;
  ed.signinBusy = action !== "status";
  if (action !== "status") render();
  try {
    const r = await post("/api/settings/model/signin", { kind, action, ...extra });
    ed.signin = r;
    // The owner opens OpenAI's page from the link the row shows (a page never opens a window itself); this page asks how it went until it is over.
    if (r.state === "waiting" && ed.open === "model") setTimeout(() => { if (ed.open === "model" && ed.signin && ed.signin.state === "waiting") signIn("status"); }, 2000);
  } catch (e) { ed.signin = { state: "failed", said: e.message, signed_in: false }; }
  ed.signinBusy = false;
  render();
}
// The provider plugin whose fields the Model form draws: the default model's, or with none yet the first bots has.
function modelProvider(m) { return m.provider || (m.providers && m.providers[0]) || null; }
function closeForm() { ed.open = ""; ed.msg = ""; ed.ask = null; render(); }

// Stages a change: the server answers with what it staged, or the reason it did not. A refusal that needs a confirmation keeps the form open with the question.
async function stage(path, body) {
  if (ed.busy) return;
  ed.busy = true; ed.msg = "";
  render();
  try {
    await post(path, body);
    ed.open = ""; ed.ask = null;
    await loadSettings();
  } catch (err) {
    if (err.data && err.data.needs_confirm) { ed.ask = { path, body, lost: err.data.comments_lost || [] }; ed.msg = ""; }
    else { ed.msg = err.message; if (err.data && err.data.stale) await loadSettings(); }
  }
  ed.busy = false;
  render();
}

const field = (k, attrs = {}) => h("input", { type: "text", class: "app-in", value: ed.form[k] == null ? "" : ed.form[k], autocomplete: "off", spellcheck: "false", "data-key": key(k), oninput: ev => { ed.form[k] = ev.target.value; }, ...attrs });
const pickOf = (k, opts, then) => h("select", { class: "app-in", "data-key": key(k), onchange: ev => { ed.form[k] = ev.target.value; if (then) then(); render(); } }, opts.map(([v, l]) => h("option", { value: v, selected: v === ed.form[k] }, l)));
const help = t => h("span", { class: "sub" }, t);
const formActions = (save, label) => [
  ed.msg ? h("div", { class: "error-line", role: "status" }, ed.msg) : null,
  ed.ask ? h("div", { class: "confirm", role: "group", "aria-label": "Confirm" },
    h("p", {}, h("b", {}, "This removes a line that has a comment on it.")),
    h("p", { class: "muted" }, ed.ask.lost.map(c => h("span", { class: "mono" }, c + " "))),
    h("div", { class: "actions" }, h("button", { class: "btn primary", disabled: ed.busy, onclick: () => stage(ed.ask.path, { ...ed.ask.body, confirm: true }) }, "Remove it"), h("button", { class: "link", onclick: () => { ed.ask = null; render(); } }, "Keep it"))) : null,
  h("div", { class: "actions" }, h("button", { class: "btn primary", disabled: ed.busy, onclick: save }, ed.busy ? "Saving…" : label || "Save"), h("button", { class: "link", disabled: ed.busy, onclick: closeForm }, "Cancel"))].filter(Boolean);

// What a value waits to become: the running one, then the file's.
// Beside the value, not under it. When the value shown is already the file's, only "after restart" is added.
const waits = (running, file, shown) => String(running) === String(file) ? null : h("span", { class: "sub after" }, shown ? "after restart" : "→ " + file + " after restart");

function awayNote(e) {
  if (e.local) return [];
  return [h("p", { class: "setup-note" }, "Settings are changed on the computer bots runs on, or from your own devices through Tailscale Serve. ", h("a", { class: "link", href: "http://127.0.0.1:" + e.access.port + "/#/settings", target: "_blank", rel: "noopener noreferrer" }, "Open this page there"), " (that address asks you to sign in once, because each address keeps its own copy).")];
}

// ---- Waiting for a restart ----
function waitingBar(e) {
  const out = [];
  // While bots restarts, only that is said. Afterwards the answer stays until dismissed, and whatever waits is still shown under it.
  const going = apply.phase === "restarting" || apply.phase === "slow";
  const told = apply.phase === "back" || apply.phase === "written";
  if (e.reverted && !going && apply.phase !== "back") out.push(h("div", { class: "set-wait", role: "status" },
    h("p", {}, h("b", {}, "That change did not start: "), e.reverted.why + "."),
    h("p", { class: "muted" }, "bots put back the file it last started with, and it is running on that. The file that failed is kept next to it as bots.yaml.rejected."),
    canEdit(e) ? h("button", { class: "link", onclick: dismissReverted }, "Dismiss") : null));
  if (going || told) out.push(h("div", { class: "set-wait", role: "status" }, h("p", {}, apply.said), told ? h("button", { class: "link", onclick: () => { apply.phase = ""; render(); } }, "Dismiss") : null));
  if (going) return out;
  if (e.waiting && apply.phase !== "written") out.push(h("div", { class: "set-wait", role: "status" }, h("p", {}, h("b", {}, "bots.yaml has changes bots is not running yet."), " Restart bots to use them."), e.restart.supervised ? null : h("p", { class: "muted" }, "Stop it in its terminal and start it again.")));
  if (e.staged) out.push(e.fields ? stagedBar(e) : unreadBar(e));
  return out;
}

async function dismissReverted() { try { await post("/api/settings/discard", {}); } catch (_) {} await reload(); }

// The parser's message can run over several lines (the line it stopped at, a caret under it) and ends with the advice to discard: one plain sentence is shown, and the Discard button is the advice.
function plainReason(why) {
  const first = String(why || "").split("\n")[0].replace(/\.?\s*Discard them to go on\.?$/, "").trim();
  if (!first) return "The staged changes do not read as bots.yaml.";
  const clipped = first.length > 160 ? first.slice(0, 157).trimEnd() + "…" : first;
  return /[.…]$/.test(clipped) ? clipped : clipped + ".";
}

// The staged file does not read as bots.yaml, so none of the forms can be built from it: say why, in the server's words, and offer to drop it.
function unreadBar(e) {
  return h("div", { class: "set-wait" },
    h("p", {}, h("b", {}, "Changes are waiting"), e.staged.changes.length ? ": " + e.staged.changes.join(", ") + "." : ", but they do not read as bots.yaml."),
    h("div", { class: "error-line", role: "status" }, plainReason(e.why_not)),
    apply.msg ? h("div", { class: "error-line", role: "status" }, apply.msg) : null,
    e.local ? h("div", { class: "actions" }, h("button", { class: "link", disabled: apply.busy, onclick: discard }, "Discard")) : null);
}

function stagedBar(e) {
  const st = e.staged;
  const body = [h("p", {}, h("b", {}, "Waiting for you: "), st.changes.join(", ") + ".")];
  if (st.stale) {
    body.push(h("div", { class: "error-line", role: "status" }, "bots.yaml was changed by hand after these changes were made, so they cannot be applied."),
      h("div", { class: "actions" }, h("button", { class: "btn", onclick: discard }, "Discard these changes")));
    return h("div", { class: "set-wait" }, body);
  }
  body.push(disclose("settings:diff", "set-more", "Show the change",
    h("pre", { class: "set-diff", "aria-label": "What changes in bots.yaml" }, st.diff ? st.diff.text.split("\n").filter((l, i, a) => l || i < a.length - 1).map(l => h("span", { class: l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : l.startsWith("@@") ? "at" : "" }, l + "\n")) : "This page shows the difference only on the computer bots runs on.")));
  if (apply.confirm) body.push(applyConfirm(e));
  else body.push(h("div", { class: "actions" },
    h("button", { class: "btn primary", disabled: !e.restart.can || !e.local, onclick: () => { apply.confirm = true; apply.msg = ""; render(); } }, e.restart.supervised ? "Apply and restart…" : "Apply…"),
    h("button", { class: "link", disabled: apply.busy, onclick: discard }, "Discard"),
    !e.restart.can && e.restart.why_not ? help(e.restart.why_not) : null));
  if (apply.msg) body.push(h("div", { class: "error-line", role: "status" }, apply.msg));
  return h("div", { class: "set-wait" }, body);
}

function applyConfirm(e) {
  const sup = e.restart.supervised;
  return h("div", { class: "confirm", role: "group", "aria-label": "Apply" },
    h("p", {}, h("b", {}, sup ? "Restart bots now?" : "Write bots.yaml now?")),
    h("p", { class: "muted" }, sup
      ? "bots stops for a few seconds, then carries on. If the new settings do not start, bots puts the old ones back and tells you."
      : "Nothing restarts bots here, so this only writes bots.yaml; then stop bots in its terminal and start it again. If the new settings do not start, bots puts the old ones back and tells you."),
    h("div", { class: "actions" },
      h("button", { class: "btn primary", disabled: apply.busy, onclick: () => applyNow(e) }, apply.busy ? "Applying…" : sup ? "Restart bots" : "Write bots.yaml"),
      h("button", { class: "link", disabled: apply.busy, onclick: () => { apply.confirm = false; render(); } }, "Not now")));
}

async function discard() { try { await post("/api/settings/discard", {}); apply.msg = ""; apply.confirm = false; } catch (err) { apply.msg = err.message; } await reload(); }

async function applyNow(e) {
  if (apply.busy) return;
  apply.busy = true; apply.msg = "";
  render();
  try {
    const r = await post("/api/settings/restart", { version: e.version, candidate: e.candidate });
    apply.confirm = false;
    if (r.restarting) {
      apply.phase = "restarting"; apply.said = "Restarting… bots is usually back in a few seconds."; apply.from = S.settings.computer.started_at; apply.since = Date.now();
      setTimeout(poll, 2000);
    } else { apply.phase = "written"; apply.said = r.said; await loadSettings(); }
  } catch (err) {
    // A refusal ends the question: the reason shows under the change, with Discard beside Apply.
    apply.confirm = false; apply.msg = err.message;
    if (err.data && (err.data.stale || err.data.changed)) await loadSettings();
  }
  apply.busy = false;
  render();
}

// Asks again every two seconds, through errors and 503s, until the server answers with another start time: that is the new process.
async function poll() {
  if (apply.phase !== "restarting" && apply.phase !== "slow") return;
  try {
    const d = await api("/api/settings");
    if (d.computer.started_at !== apply.from) {
      S.settings = d; S.settingsError = "";
      apply.phase = "back";
      apply.said = d.edit && d.edit.reverted ? "That change did not start: " + d.edit.reverted.why + ". bots put back the file it last started with, and is running on that." : "bots is back, running the new settings.";
      render();
      return;
    }
  } catch (_) {}
  if (Date.now() - apply.since > 90000 && apply.phase === "restarting") { apply.phase = "slow"; apply.said = "bots has not come back yet. Its log is ~/Library/Logs/bots.log on a Mac, or journalctl --user -u bots on Linux. This page keeps asking."; render(); }
  setTimeout(poll, 2000);
}

// ---- You ----
function youSection(e) {
  const o = e.fields.owner;
  const out = [head("You", canEdit(e) && ed.open !== "owner" ? editLink("owner") : null)];
  if (ed.open === "owner") {
    out.push(row("Your name", field("name", { placeholder: o.fallback, maxlength: "40", "aria-label": "Your name" }),
      help("1 to 40 letters, digits, spaces, dots, apostrophes or hyphens, starting with a letter. It is in every persona's prompt, so personas call you this."),
      h("button", { class: "link", disabled: ed.busy, onclick: () => stage("/api/settings/change", { set: { "owner.name": null } }) }, "Use no name"),
      help(o.legacy ? "Without a name, personas call you " + o.fallback + ", as they did before this setting existed." : "Without a name, personas say \"the owner\".")),
      ...formActions(() => { const v = (ed.form.name || "").trim(); if (!v) { ed.msg = "Type a name, or press Use no name."; render(); return; } stage("/api/settings/change", { set: { "owner.name": v } }); }));
    return out;
  }
  out.push(row("Your name", o.explicit ? [o.explicit, waits(o.running, o.file, true)] : [h("span", {}, o.file), waits(o.running, o.file, true), help("No name is set, so personas call you " + o.fallback + ".")]));
  return out;
}

// ---- Limits ----
function limitsSection(e) {
  const out = [head("Limits", canEdit(e) && ed.open !== "limits" ? editLink("limits") : null)];
  const ls = e.fields.limits;
  if (ed.open !== "limits") {
    for (const l of ls) out.push(row(l.label, String(l.running), waits(l.running, l.file, false), help(l.help)));
    return out;
  }
  for (const l of ls) out.push(row(l.label, field(l.key, { inputmode: l.kind === "int" ? "numeric" : "text", "aria-label": l.label }), help(l.help)));
  out.push(...formActions(() => {
    const set = {};
    for (const l of ls) {
      const t = String(ed.form[l.key] == null ? "" : ed.form[l.key]).trim();
      if (t === String(l.file)) continue;
      if (l.kind === "int") { if (!/^\d+$/.test(t)) { ed.msg = l.label + " must be a whole number."; render(); return; } set[l.key] = Number(t); }
      else set[l.key] = t;
    }
    if (!Object.keys(set).length) { closeForm(); return; }
    stage("/api/settings/change", { set });
  }));
  return out;
}

// ---- A plugin's settings (config.settings in its plugin, docs/plugins.md) ----
// One card per loaded plugin that declares some, after the limits. A field left out of bots.yaml shows its default; emptied in the form, it is left out again.
const settingWords = (x, v) => v == null ? null : x.kind === "yesno" ? (v ? "Yes" : "No") : x.kind === "persona" ? who(v) : x.kind === "choice" ? ((x.choices || []).find(([c]) => c === v) || [v, String(v)])[1] : String(v);
// The house's personas as a choice, and the one set now even when it is not one of them (a typo by hand): the page shows it rather than hide it.
const labelled = (el, label) => { el.setAttribute("aria-label", label); return el; };
const personaChoices = now => [...(now && !S.personas.some(q => q.id === now) ? [[now, now + " (no such persona)"]] : []), ...S.personas.map(q => [q.id, who(q.id)])];
// A plugin's model on its own server: what an empty server or key means, in words. `server` is the server field's value (null: the house model's).
const serverOf = (p, pick) => { const s = p.fields.find(x => x.kind === "server"); return s ? pick(s) : null; };
const emptyWords = (x, server) => x.kind === "server" ? "The house model's server" : x.kind === "key_file" ? (server ? "None" : "The house model's key") : null;
function pluginSettingsSection(e, p) {
  const which = "plugin:" + p.plugin;
  const req = p.fields.find(x => x.required && (x.kind === "model" || x.kind === "text")) || p.fields.find(x => x.required);
  const out = [head(cap(p.plugin), canEdit(e) && ed.open !== which ? editLink(which) : null)];
  if (p.place === "model" && p.line) out.push(h("p", { class: "setup-note" }, p.line));
  if (p.on === false) out.push(h("p", { class: "setup-note" }, "Off. " + (p.fields.some(x => x.file != null) ? "It turns on when you apply the waiting change." : canEdit(e) ? "Press Edit and choose " + (req ? "the " + req.label.toLowerCase() : "its settings") + " to turn it on; it starts when bots restarts." : "It turns on once its settings are in bots.yaml.")));
  if (ed.open !== which) {
    // An off plugin with nothing staged is the note alone.
    if (p.on === false && p.fields.every(x => x.file == null)) return out;
    for (const x of p.fields) {
      const now = x.running == null ? x.default : x.running, then = x.file == null ? x.default : x.file;
      const empty = emptyWords(x, serverOf(p, s => s.running));
      out.push(row(x.label, now == null ? h("span", { class: "muted" }, empty || "Not set") : x.kind === "model" || x.kind === "server" || x.kind === "key_file" ? mono(String(now)) : settingWords(x, now), x.running == null && x.default != null ? h("span", { class: "sub" }, " (the default)") : null, String(now) === String(then) ? null : h("span", { class: "sub after" }, "→ " + (then == null ? (emptyWords(x, serverOf(p, s => s.file)) || "not set") : settingWords(x, then)) + " after restart"), x.help && p.on !== false ? help(x.help) : null));
    }
    return out;
  }
  for (const x of p.fields) {
    if (x.kind === "server" || x.kind === "key_file" || x.kind === "model") { out.push(modelFieldRow(p, x)); continue; }
    const input = x.kind === "yesno" ? h("label", { class: "chk" }, h("input", { type: "checkbox", checked: !!ed.form[x.id], "data-key": key(x.id), onchange: ev => { ed.form[x.id] = ev.target.checked; } }), " " + x.label)
      : x.kind === "choice" || x.kind === "persona" ? labelled(pickOf(x.id, [...(x.required ? [] : [["", x.default != null ? "The default (" + settingWords(x, x.default) + ")" : "Not set"]]), ...(x.kind === "persona" ? personaChoices(ed.form[x.id]) : x.choices)]), x.label)
      : field(x.id, { inputmode: x.kind === "int" ? "numeric" : "text", placeholder: x.default != null ? String(x.default) : "", "aria-label": x.label });
    out.push(row(x.label, input, x.help ? help(x.help) : null, !x.required && x.kind !== "yesno" && x.kind !== "choice" && x.kind !== "persona" ? help("Empty uses " + (x.default != null ? "the default." : "nothing.")) : null));
  }
  out.push(...formActions(async () => {
    const set = {};
    for (const x of p.fields) {
      const v = ed.form[x.id];
      if (x.kind === "yesno") { if (v !== (x.file == null ? x.default === true : x.file === true)) set[x.id] = !!v; continue; }
      if (x.kind === "key_file" && ed.form["pick:" + x.id] !== "file") { if (x.file != null) set[x.id] = null; continue; }
      const t = String(v == null ? "" : v).trim();
      if (t === (x.file == null ? "" : String(x.file))) continue;
      if (!t) { if (x.required) { ed.msg = x.label + " cannot be left empty."; render(); return; } set[x.id] = null; continue; }
      if (x.kind === "int") { if (!/^\d+$/.test(t)) { ed.msg = x.label + " must be a whole number."; render(); return; } set[x.id] = Number(t); }
      else set[x.id] = t;
    }
    if (!(await savePluginKey(p))) return;
    if (!Object.keys(set).length) { closeForm(); return; }
    stage("/api/settings/change", { set });
  }));
  return out;
}

// A plugin's own server, its key, and its model with List models, as the house model's form draws them.
function modelFieldRow(p, x) {
  const f = ed.form, note = x.help ? help(x.help) : null;
  const server = p.fields.find(y => y.kind === "server"), keyF = p.fields.find(y => y.kind === "key_file");
  const ownServer = server && String(f[server.id] || "").trim();
  if (x.kind === "server") return row(x.label, field(x.id, { placeholder: "Empty: the house model's server", "aria-label": x.label }), note);
  if (x.kind === "key_file") {
    const pick = f["pick:" + x.id];
    return row(x.label, pickOf("pick:" + x.id, [["none", ownServer ? "None: the server does not ask for one" : "The house model's key"], ["file", "A key, kept in a file only you can read"]]),
      pick === "file" ? [
        h("input", { type: "password", class: "app-in", value: f["paste:" + x.id] || "", autocomplete: "off", placeholder: f["saved:" + x.id] ? "Saved. Paste again to replace it." : "Paste the key", "aria-label": x.label + ": paste the key", "data-key": key("paste:" + x.id), oninput: ev => { f["paste:" + x.id] = ev.target.value; } }),
        help("bots saves it in ~/.config/bots/" + (String(f[x.id] || "").trim() || "…") + ", readable only by you, and never shows it again. Leave it empty to keep the file as it is."),
        h("details", {}, h("summary", { class: "muted" }, "File name"), field(x.id, { "aria-label": x.label + " file name" }))] : null, note);
  }
  const listed = ed.listed;
  const pick = listed && listed.length ? pickOf(x.id, [...(listed.some(y => y.id === f[x.id]) ? [] : [[f[x.id] || "", f[x.id] ? f[x.id] + " (typed)" : "Choose a model…"]]), ...listed.map(y => [y.id, y.id])]) : null;
  return row(x.label, pick || field(x.id, { "aria-label": x.label }),
    h("div", { class: "actions" }, h("button", { class: "btn", type: "button", disabled: ed.busy || ed.listing, onclick: () => listPluginModels(p, server, keyF) }, ed.listing ? "Asking the server…" : listed ? "List again" : "List models")),
    ed.listMsg ? h("div", { class: "error-line", role: "status" }, ed.listMsg) : null, note);
}

// Saves a key pasted into a plugin's key field into its file, before List models or Save use it. True when there was nothing to save or it saved.
async function savePluginKey(p) {
  const x = p.fields.find(y => y.kind === "key_file");
  const f = ed.form;
  const pasted = x && f["pick:" + x.id] === "file" ? String(f["paste:" + x.id] || "").trim() : "";
  if (!pasted) return true;
  try { await post("/api/settings/model/key", { file: String(f[x.id] || "").trim(), key: pasted }); f["paste:" + x.id] = ""; f["saved:" + x.id] = true; return true; }
  catch (err) { ed.msg = err.message; render(); return false; }
}

// Lists the models of the plugin's server, or of the house model's server with its key when the plugin has none of its own.
async function listPluginModels(p, server, keyF) {
  const f = ed.form, m = S.settings && S.settings.model;
  const own = server && String(f[server.id] || "").trim();
  const base = own || (m && m.configured && !m.hosted ? m.base_url : "");
  if (!base) { ed.listMsg = "Type the server's address first: the house model is not on a server bots can ask."; render(); return; }
  const file = keyF && f["pick:" + keyF.id] === "file" ? String(f[keyF.id] || "").trim() : !own && m && m.key && m.key.source !== "none" ? m.key.file : null;
  ed.listing = true; ed.listMsg = ""; render();
  try {
    if (await savePluginKey(p)) {
      const r = await post("/api/settings/model/list", { base_url: base, key_file: file || null });
      ed.listed = r.models;
      if (!r.models.length) ed.listMsg = "The server lists no models.";
    }
  } catch (err) { ed.listMsg = err.message; ed.listed = null; }
  ed.listing = false; render();
}

// ---- Model ----
function modelForm(e) {
  const m = e.fields.model, f = ed.form;
  const out = [];
  out.push(h("p", { class: "setup-note" }, m.configured ? "Change the model. A new model or provider takes effect when bots restarts." : "Add a model. Until then your messages wait, and nothing is lost."));
  const prov = formProvider(m);
  const all = m.providers || [];
  if (all.length > 1) out.push(row("Provider", h("div", { class: "choice-list", role: "radiogroup", "aria-label": "Provider" }, all.map(p => h("label", { class: "chk" },
    h("input", { type: "radio", name: "model-provider", value: p.kind, checked: prov && p.kind === prov.kind, onchange: () => switchProvider(m, p.kind) }),
    " ", h("b", {}, p.label), p.line ? h("span", { class: "sub" }, " " + p.line) : null)))));
  else if (prov) out.push(row("Provider", prov.label, prov.line ? help(prov.line) : null));
  const hosted = !!(prov && prov.catalog);
  if (prov && prov.kind === "openai") {
    if (ed.found && ed.found.length) out.push(row("Found on this computer", h("div", { class: "actions" }, ed.found.map(x => h("button", { class: "btn primary", type: "button", onclick: () => { usePreset({ label: x.label, base_url: x.base_url, key: false }); listModels(); } }, "Use " + x.label + " (" + x.models + (x.models === 1 ? " model)" : " models)")))),
      help("It answers on this computer now. bots will list its models for you.")));
    out.push(row("Start from", h("div", { class: "actions" }, PRESETS.map(p => h("button", { class: "btn", type: "button", onclick: () => usePreset(p) }, p.label))), help(PRESET_HELP)));
  }
  if (prov && prov.sign_in) out.push(signInRow(prov));
  for (const x of prov ? prov.fields : []) out.push(providerRow(x, f));
  const listed = ed.listed;
  const pick = listed && listed.length ? pickOf("id", [...(listed.some(x => x.id === f.id) ? [] : [[f.id || "", f.id ? f.id + " (typed)" : "Choose a model…"]]), ...listed.map(x => [x.id, x.id + (x.context ? " · " + kTokens(x.context) + " context" : "")])], () => onModelPicked(prov)) : null;
  out.push(
    row("Model", pick || (hosted ? h("span", { class: "muted" }, ed.listing ? "Loading the models…" : "No models") : field("id", { "aria-label": "Model id" })),
      hosted ? null : h("div", { class: "actions" }, h("button", { class: "btn", type: "button", disabled: ed.busy, onclick: listModels }, ed.listing ? "Asking the server…" : listed ? "List again" : "List models")),
      ed.listMsg ? h("div", { class: "error-line", role: "status" }, ed.listMsg) : null,
      help(hosted ? "Every model " + prov.label + " offers that can work as a persona." : listed && ed.hidden ? ed.hidden + " that the server says cannot call tools are left out: they answer, but never use their tools." : "List models asks the server which models it has. Pick one that can call tools.")),
    row("Thinking", pickOf("thinking", ["off", "minimal", "low", "medium", "high", "xhigh", "max"].map(v => [v, cap(v)])), help("More thinking is slower" + (hosted ? " and costs more." : ". A level above off needs a context window of at least 131,072."))),
    row("Context window", pickOf("window", [...(hosted ? [["auto", "The model's own, up to 262,144 (recommended)"]] : []), ["98304", "98,304"], ["131072", "131,072" + (hosted ? "" : " (recommended)")], ["262144", "262,144"], ["other", "Other…"]]), f.window === "other" ? field("window_other", { inputmode: "numeric", "aria-label": "Context window in tokens" }) : null,
      help(hosted ? "How much of a conversation the model sees at once. More costs more per run." : "Only describes the server; set its own context length to match.")),
    row("Longest reply", field("max_tokens", { inputmode: "numeric", placeholder: "the default", "aria-label": "Longest reply in tokens" }), help("Leave empty for the default.")),
    row("Pictures", h("label", { class: "chk" }, h("input", { type: "checkbox", checked: !!f.images, onchange: ev => { f.images = ev.target.checked; } }), " The model can look at pictures")),
    h("p", { class: "setup-note" }, m.models > 1 ? "This changes the default model, " + m.name + ". The other entries of models:, the provider label and the compatibility flags are changed in bots.yaml by hand." : hosted ? "bots keeps the key and the sign-in in its config folder, readable only by you." : "The provider label and the compatibility flags are changed in bots.yaml by hand."));
  out.push(...formActions(async () => {
    if (!(await saveKey())) return;
    if (prov && prov.sign_in && !(ed.signin && ed.signin.signed_in)) { ed.msg = "Sign in first: bots needs it to use your plan."; render(); return; }
    if (!f.id.trim()) { ed.msg = hosted ? "Choose a model." : "Type the model id, or press List models and choose one."; render(); return; }
    const win = f.window === "other" ? f.window_other.trim() : f.window;
    if (win !== "auto" && !/^\d+$/.test(win)) { ed.msg = "The context window must be a whole number of tokens."; render(); return; }
    const mt = (f.max_tokens || "").trim();
    if (mt && !/^\d+$/.test(mt)) { ed.msg = "The longest reply must be a whole number of tokens, or empty."; render(); return; }
    const block = {};
    if (prov && prov.kind !== (m.configured ? m.kind : "openai")) block.kind = prov.kind;
    for (const x of prov ? prov.fields : []) {
      const v = (f[x.key] || "").trim();
      if (x.kind === "file" && !x.required) block[x.key] = f["pick_" + x.key] === "file" ? v : null;
      else if (!v && !x.required) block[x.key] = null;
      else block[x.key] = v;
    }
    Object.assign(block, { id: f.id.trim(), thinking: f.thinking, images: !!f.images });
    if (win === "auto") { if (f.explicit_window || block.kind) block.context_window = null; } else block.context_window = Number(win);
    if (mt) block.max_tokens = Number(mt); else if (f.explicit_max) block.max_tokens = null;
    ed.ask = null;
    stage("/api/settings/model", { block });
  }));
  return out;
}

// A hosted model chosen from the list: its own pictures and thinking, so the form does not offer what it cannot do.
function onModelPicked(prov) {
  const x = (ed.listed || []).find(y => y.id === ed.form.id);
  if (!x || !prov || !prov.catalog) return;
  if (x.pictures === false) ed.form.images = false; else if (x.pictures) ed.form.images = true;
  if (x.thinks === false) ed.form.thinking = "off";
}

// Sign in with the provider (ChatGPT): a button that opens its page, then a box for the address the browser ends on when this computer's
// callback is out of the browser's reach (a phone on the tailnet).
function signInRow(prov) {
  const st = ed.signin || { state: "idle", signed_in: false };
  const busy = ed.signinBusy;
  const parts = [];
  if (st.state === "waiting") {
    parts.push(h("p", { role: "status" }, st.said || "Waiting for the sign-in…"),
      st.url ? h("p", {}, h("a", { class: "btn primary", href: st.url, target: "_blank", rel: "noopener" }, "Open OpenAI's sign-in page")) : null,
      h("input", { type: "text", class: "app-in", value: ed.form.signin_code || "", autocomplete: "off", spellcheck: "false", placeholder: "http://127.0.0.1:1455/auth/callback?…", "aria-label": "The address the browser ended on", oninput: ev => { ed.form.signin_code = ev.target.value; } }),
      h("div", { class: "actions" },
        h("button", { class: "btn", type: "button", disabled: busy, onclick: () => signIn("code", { code: (ed.form.signin_code || "").trim() }) }, "Use this address"),
        h("button", { class: "link", type: "button", onclick: () => signIn("cancel") }, "Cancel")));
  } else {
    if (st.signed_in) parts.push(h("p", { class: "tone-ok" }, "Signed in."), st.state === "done" ? help(st.said) : null);
    else if (st.state === "failed") parts.push(h("p", { class: "error-line", role: "status" }, st.said));
    parts.push(h("div", { class: "actions" },
      h("button", { class: st.signed_in ? "btn" : "btn primary", type: "button", disabled: busy, onclick: () => signIn("start") }, st.signed_in ? "Sign in again" : prov.sign_in.button),
      st.signed_in ? h("button", { class: "link", type: "button", disabled: busy, onclick: () => signIn("out") }, "Sign out") : null),
      help(prov.sign_in.line));
  }
  return row("Sign-in", parts);
}

// The three servers most owners start from: each fills the address and the key choice, and the context the page recommends.
const PRESETS = [
  { label: "LM Studio", base_url: "http://127.0.0.1:1234/v1", key: false },
  { label: "Ollama", base_url: "http://127.0.0.1:11434/v1", key: false },
  { label: "OpenRouter", base_url: "https://openrouter.ai/api/v1", key: "openrouter_key" },
  { label: "OpenAI API", base_url: "https://api.openai.com/v1", key: "openai_key" },
  { label: "Gemini API", base_url: "https://generativelanguage.googleapis.com/v1beta/openai", key: "gemini_key" },
];
const PRESET_HELP = "Fills in the address. LM Studio and Ollama run on this computer; start the server there and give the model a context length of at least 131072. OpenRouter, the OpenAI API and the Gemini API are hosted and need a key from their sites.";
function usePreset(p) {
  const f = ed.form;
  f.base_url = p.base_url;
  f.pick_key_file = p.key ? "file" : "none";
  if (p.key) f.key_file = p.key;
  f.window = "131072";
  ed.listed = null; ed.listMsg = "";
  render();
}
// Saves a pasted key into its file first, so List models and the check that follows use it. True when there was nothing to save or it saved.
async function saveKey() {
  const f = ed.form;
  const pasted = (f.key_paste || "").trim();
  if (f.pick_key_file !== "file" || !pasted) return true;
  try { await post("/api/settings/model/key", { file: (f.key_file || "").trim(), key: pasted }); f.key_paste = ""; f.key_saved = true; return true; }
  catch (e) { ed.msg = e.message; render(); return false; }
}
async function listModels() {
  const f = ed.form;
  if (ed.listing) return;
  ed.listing = true; ed.listMsg = ""; render();
  try {
    if (await saveKey()) {
      const m = S.settings && S.settings.edit && S.settings.edit.fields && S.settings.edit.fields.model;
      const prov = m ? formProvider(m) : null;
      const r = await post("/api/settings/model/list", prov && prov.catalog ? { kind: prov.kind } : { base_url: (f.base_url || "").trim(), key_file: f.pick_key_file === "file" ? (f.key_file || "").trim() : null });
      // A model the server says cannot call tools would answer and never use one: it is left out, and the page says how many were.
      ed.listed = r.models.filter(x => x.tools !== false);
      ed.hidden = r.models.length - ed.listed.length;
      if (!f.id && r.models.length === 1) f.id = r.models[0].id;
    }
  } catch (e) { ed.listMsg = e.message; ed.listed = null; }
  ed.listing = false; render();
}

// One field a provider plugin declares, drawn from its description: a line, an address, a choice, or a key file (its name, and a box the key is pasted into once).
function providerRow(x, f) {
  const note = x.help ? help(x.help) : null;
  if (x.kind === "choice") return row(x.label, pickOf(x.key, (x.choices || []).map(c => [c[0], c[1]])), note);
  if (x.kind === "file")
    return row(x.label, x.required ? null : pickOf("pick_" + x.key, [["none", "None: this server does not ask for one"], ["file", "A key, kept in a file only you can read"]]),
      f["pick_" + x.key] === "file" ? [
        h("input", { type: "password", class: "app-in", value: f.key_paste || "", autocomplete: "off", placeholder: f.key_saved ? "Saved. Paste again to replace it." : "Paste the key", "aria-label": "Paste the key", "data-key": key("key_paste"), oninput: ev => { f.key_paste = ev.target.value; } }),
        help("bots saves it in ~/.config/bots/" + ((f[x.key] || "").trim() || "…") + ", readable only by you, and never shows it again. Leave it empty to keep the file as it is."),
        h("details", {}, h("summary", { class: "muted" }, "File name"), field(x.key, { "aria-label": x.label + " file name" }), note)] : null);
  return row(x.label, field(x.key, { ...(x.placeholder ? { placeholder: x.placeholder } : {}), "aria-label": x.label }), note);
}

// ---- Plugins: remove and add ----
function removeRow(x, name) {
  if (plug.remove && plug.remove.spec === x.spec) {
    const r = plug.remove;
    return h("div", { class: "confirm", role: "group", "aria-label": "Remove " + name },
      h("p", {}, h("b", {}, "Remove " + name + "?")),
      r.holders.length ? h("p", { class: "muted" }, list(r.holders.map(u => cap(u.name))) + (r.holders.length === 1 ? " uses" : " use") + " its tools (" + list([...new Set(r.holders.flatMap(u => u.tools))]) + "). They keep the name, the tool stops being offered, and you get a notice. You can turn it off on their Setup pages first.") : h("p", { class: "muted" }, "No persona uses its tools."),
      r.lost.length ? h("p", { class: "muted" }, "This also removes a comment: ", r.lost.map(c => h("span", { class: "mono" }, c + " "))) : null,
      plug.msg ? h("div", { class: "error-line", role: "status" }, plug.msg) : null,
      h("div", { class: "actions" }, h("button", { class: "btn primary", disabled: plug.busy, onclick: () => removePlugin(x.spec, true) }, "Remove " + name), h("button", { class: "link", onclick: () => { plug.remove = null; render(); } }, "Cancel")));
  }
  return h("div", { class: "set-row" }, h("div", { class: "k" }, "Plugin"), h("div", { class: "v" }, h("button", { class: "link", onclick: () => removePlugin(x.spec, false) }, "Remove " + name), plug.msg && !plug.remove ? h("div", { class: "error-line", role: "status" }, plug.msg) : null));
}

async function removePlugin(spec, confirm) {
  plug.busy = true; plug.msg = "";
  render();
  try {
    const r = await post("/api/settings/plugins", { action: "remove", spec, ...(confirm ? { confirm: true } : {}) });
    // Without the confirmation the server answers with a question (a plain 200), who would lose tools, and what comment goes with it.
    if (r.needs_confirm) plug.remove = { spec, holders: r.holders || [], lost: r.comments_lost || [] };
    else { plug.remove = null; await loadSettings(); }
  } catch (err) {
    if (err.data && err.data.needs_confirm) plug.remove = { spec, holders: err.data.holders || [], lost: err.data.comments_lost || [] };
    else plug.msg = err.message;
  }
  plug.busy = false;
  render();
}

function addPlugin(e) {
  if (!canEdit(e)) return [];
  const out = [];
  if (plug.step === "") {
    const offers = e.picker;
    const choices = offers.flatMap(o => o.choices.map(c => ({ ...c, from: o.label })));
    out.push(h("p", { class: "sub" }, "Folders in plugins/ in your house, and the plugins that come with bots. You look inside one before it is added."),
      choices.length ? h("div", { class: "plug-offers" }, choices.map(c => h("div", { class: "plug-offer" },
        h("span", { class: "plug-mark", style: "--h:" + hue(c.name), "aria-hidden": "true" }, c.name.charAt(0).toUpperCase()),
        h("div", { class: "plug-main" }, h("div", { class: "plug-name" }, c.name), h("p", { class: "plug-about" }, c.from)),
        h("button", { class: "btn", onclick: () => { plug.choice = c.choice; plug.step = "ask"; plug.look = null; plug.typed = ""; plug.msg = ""; render(); } }, "Look inside…"))))
        : h("p", { class: "sub" }, "Nothing to add yet. A plugin is a folder with an index.ts in it, in plugins/ in your house or among the plugins that come with bots. Put it there, then come back."),
      ...offers.filter(o => !o.usable).map(o => sub(o.label + " is left out: " + o.why + ".")),
      plug.msg && !plug.at ? h("div", { class: "error-line", role: "status" }, plug.msg) : null);
    return out;
  }
  const name = plug.choice.slice(plug.choice.indexOf(":") + 1);
  if (plug.step === "ask") {
    out.push(row("Look inside " + name,
      h("div", { class: "confirm", role: "group", "aria-label": "Look inside " + name },
        h("p", {}, h("b", {}, "See what " + name + " gives?")),
        h("p", { class: "muted" }, "bots runs this plugin's code once, as you, to list its tools. Do this only for code you have read or trust. It may load code from outside its folder, which bots does not check."),
        plug.msg ? h("div", { class: "error-line", role: "status" }, plug.msg) : null,
        h("div", { class: "actions" }, h("button", { class: "btn primary", disabled: plug.busy, onclick: lookAt }, plug.busy ? "Running it…" : "Run it and show me its tools"), h("button", { class: "link", disabled: plug.busy, onclick: stopAdding }, "Cancel")))));
    return out;
  }
  const L = plug.look;
  out.push(row("Look at " + L.name,
    L.description ? L.description : null,
    sub(plural(L.files.count, "file") + ": " + L.files.names.join(", ") + (L.files.count > L.files.names.length ? ", …" : "")),
    ...L.tools.map(t => h("span", { class: "sub" }, mono(t.name), " · " + t.says + (t.available ? " · Not available here: " + t.available : "") + (t.warning ? " · Its author adds: " + t.warning : ""))),
    L.tools.length ? null : sub("It gives no tools."),
    ...L.skipped.map(k => sub("Left out: " + k.name + ", because " + k.why + ".")),
    L.problem ? h("div", { class: "error-line", role: "status" }, L.problem) : null));
  if (!L.problem) out.push(row("Add " + L.name,
    h("div", { class: "confirm", role: "group", "aria-label": "Add " + L.name },
      h("p", {}, h("b", {}, "Add " + L.name + " to your house?")),
      h("p", { class: "muted" }, "From the next restart its code runs inside bots, as you. Type " + L.name + " to add it."),
      h("input", { type: "text", class: "app-in", value: plug.typed, autocomplete: "off", spellcheck: "false", "aria-label": "Type " + L.name + " to add it", "data-key": key("typed"), oninput: ev => { plug.typed = ev.target.value; render(); } }),
      plug.msg ? h("div", { class: "error-line", role: "status" }, plug.msg) : null,
      h("div", { class: "actions" }, h("button", { class: "btn primary", disabled: plug.busy || plug.typed !== L.name, onclick: addNow }, "Add " + L.name), h("button", { class: "link", disabled: plug.busy, onclick: stopAdding }, "Cancel")))));
  else out.push(h("div", { class: "actions" }, h("button", { class: "link", onclick: stopAdding }, "Close")));
  return out;
}

function stopAdding() { plug.choice = ""; plug.step = ""; plug.look = null; plug.typed = ""; plug.msg = ""; render(); }

async function lookAt() {
  plug.busy = true; plug.msg = "";
  render();
  try { plug.look = await post("/api/settings/plugins/look", { choice: plug.choice, confirm: "run" }); plug.step = "looked"; plug.typed = ""; }
  catch (err) { plug.msg = err.message; }
  plug.busy = false;
  render();
}

async function addNow() {
  const L = plug.look;
  plug.busy = true; plug.msg = "";
  render();
  try { await post("/api/settings/plugins", { action: "add", choice: plug.choice, hash: L.hash, confirm: plug.typed }); stopAdding(); await loadSettings(); }
  catch (err) { plug.msg = err.message; }
  plug.busy = false;
  render();
}

// ---- Who can open this page ----
function accessSection(e) {
  const a = e.access;
  return [head("Who can open this page"),
    row("Address", mono(a.bind + ":" + a.port), sub(a.bind === "127.0.0.1" || a.bind === "localhost" ? "Only this computer can reach bots at this address." : "Other computers can reach bots at this address.")),
    row("Other names it answers to", a.allowed_hosts.length ? a.allowed_hosts.map(x => mono(x + " ")) : "None", sub("Extra Host names, for something like Tailscale Serve.")),
    h("p", { class: "setup-note" }, "Change these in bots.yaml by hand, since a wrong value could lock you out; opening this page takes the token in bots' config folder.")];
}

// For tests: no check made, none on its way, no form open.
export function resetForTest() {
  check.busy = false; check.result = null; check.error = "";
  Object.assign(ed, { open: "", form: {}, busy: false, msg: "", ask: null });
  Object.assign(plug, { choice: "", step: "", look: null, typed: "", busy: false, msg: "", remove: null, off: null, at: "" });
  Object.assign(apply, { confirm: false, busy: false, msg: "", phase: "", said: "", from: "", since: 0 });
}
