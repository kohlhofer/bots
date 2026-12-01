// The plugins' pages (docs/plugins.md, Pages and Services): the sidebar entries the house lists (S.pages), each page's module imported from /ui/plugins/<plugin>/ the
// first time it is shown, with its stylesheets, and the context it draws with. A page module imports nothing of the core: what it may use is the context,
// so a release that moves the core's modules does not break it. The module's own exports are view(ctx), and optionally load, leave, hidden, back,
// event (the plugin's own events) and escape (the Escape key, before the shell's).

import { rerender } from "./late.js";
import { h, icon } from "./dom.js";
import { ask, dismissDialog } from "./dialog.js";
import { route } from "./router.js";
import { api } from "./net.js";
import { time } from "./time.js";
import { avatar, hue, who } from "./people.js";
import { plural } from "./status.js";
import { md } from "./markdown.js";
import { loadConnections } from "./data.js";
import { S } from "./state.js";
import { barView, withBar } from "./widgets.js";

const loaded = new Map();     // "plugin/page" -> {mod, error}
const styled = new Set();     // stylesheet URLs already linked
const realImport = url => import(url);
let importer = realImport;
// For tests: the import a page's module is loaded with.
export function setImporter(fn) { importer = fn; }

const keyOf = p => p.plugin + "/" + p.id;
const fileUrl = (plugin, name) => "/ui/plugins/" + plugin + "/" + name;

// The pages the sidebar lists; a page placed in Apps or Settings is a Settings tab instead (settingsTabs), and one placed on Home or in the chat a section there (pluginSections).
export const sidebarPages = () => (S.pages || []).filter(p => !p.place || p.place === "sidebar");
// The page a route names, from what the house listed; null when it lists none such (the plugin is not loaded, or its page is off).
export const pageOf = r => sidebarPages().find(p => p.plugin === r.plugin && p.id === r.page) || null;
export const pageHref = p => "#/plugin/" + p.plugin + "/" + p.id;

// What a page's module is handed: the core's drawing helpers, its own API under /api/plugins/<plugin>/, its files' URLs and its socket, where it is
// (`path`, the rest of the address after the page) and the house it draws for (the owner, the personas and how the page names them).
export function contextFor(p, persona = null) {
  const base = "/api/plugins/" + p.plugin + "/";
  const r = route();
  const here = r.view === "plugin" && r.plugin === p.plugin && r.page === p.id;
  const home = p.place === "apps" || p.place === "settings" ? appsTabHref(p) : p.alias ? "#/" + p.alias : pageHref(p);
  return Object.freeze({
    plugin: p.plugin,
    page: p.id,
    // A section in a persona's chat: that persona's id; null everywhere else.
    persona,
    path: here ? Object.freeze([...(r.path || [])]) : Object.freeze([]),
    // The page's own address, with more of the path: href("t1") is the page's #/<alias or page>/t1.
    href: (...parts) => home + parts.map(x => "/" + encodeURIComponent(String(x))).join(""),
    h, hue, icon, barView, withBar, rerender, time, md, plural, who, avatar,
    owner: () => ({ id: S.owner.id, name: S.owner.name }),
    // The personas, as the page lists them: id, name and the tools (and opt-ins) each holds.
    personas: () => S.personas.map(x => Object.freeze({ id: x.id, name: who(x.id), tools: Object.freeze([...((x.bots && x.bots.tools) || [])]) })),
    // The page's own dialog: {id, title, body, confirm, cancel, danger, run} asks first, and what run throws is shown in it;
    // {link: {href, label}, after, onCancel} holds a step in another tab. closeConfirm(id) closes it when that step is done.
    confirm: opts => ask(opts),
    closeConfirm: id => dismissDialog(id),
    // The apps table of the page's Settings tab read again, for a page that added or removed one of its apps.
    refreshApps: async () => { await loadConnections(); rerender(); },
    api: (path, opts) => api(base + String(path).replace(/^\/+/, ""), opts),
    file: name => fileUrl(p.plugin, name),
    // A ticket for the plugin's socket, then where to open it: the token never goes in a URL, and a browser's WebSocket sends no header.
    socket: async () => {
      const t = await api(base + "socket/ticket", { method: "POST" });
      return { url: (location.protocol === "https:" ? "wss://" : "ws://") + location.host + base + "socket", protocols: ["bots-plugin", "ticket." + t.ticket] };
    },
  });
}

function addStyles(p) {
  for (const f of p.styles || []) {
    const href = fileUrl(p.plugin, f);
    if (styled.has(href)) continue;
    styled.add(href);
    (document.head || document.body).append(h("link", { rel: "stylesheet", href }));
  }
}

// Imports the page's module the first time (and links its stylesheets), then lets it load what it shows. An error is the page's to show.
export async function loadPluginPage(r) {
  const p = pageOf(r);
  if (p) await loadPage(p);
}
async function loadPage(p, persona = null) {
  const key = keyOf(p);
  let e = loaded.get(key);
  if (!e) {
    addStyles(p);
    e = { mod: null, error: "" };
    loaded.set(key, e);
    try { e.mod = await importer(fileUrl(p.plugin, p.module)); } catch (err) { e.error = "The page did not load: " + (err && err.message ? err.message : String(err)); return; }
    if (!e.mod || typeof e.mod.view !== "function") { e.error = "The page did not load: its module has no view()."; e.mod = null; return; }
  }
  if (e.mod && e.mod.load) { try { await e.mod.load(contextFor(p, persona)); } catch (err) { e.error = "The page could not load what it shows: " + (err && err.message ? err.message : String(err)); } }
}

// The page's main, drawn by its module; a page that is not listed, or not loaded yet, says so.
export function pluginView(r) {
  const p = pageOf(r);
  const e = p ? loaded.get(keyOf(p)) : null;
  const plain = (title, text, cls) => withBar(barView({ title }), h("main", { class: "plugin-page" }, h("div", { class: cls }, text)));
  if (!p) return plain("Not here", "No page here: the plugin that has it is not loaded, or it is off.", "empty");
  if (!e || (!e.mod && !e.error)) return plain(p.label, "Loading…", "empty");
  if (!e.mod) return plain(p.label, e.error, "error-line");
  try { return e.mod.view(contextFor(p)); } catch (err) { return plain(p.label, "The page could not be drawn: " + (err && err.message ? err.message : String(err)), "error-line"); }
}

function each(hook, keep) {
  for (const p of S.pages || []) {
    const e = loaded.get(keyOf(p));
    if (!e || !e.mod || typeof e.mod[hook] !== "function" || (keep && keyOf(p) === keep)) continue;
    try { e.mod[hook](contextFor(p)); } catch (_) {}
  }
}

// An event of the house that is a plugin's own (`<plugin>.<type>`, HouseEnv.emit): each of that plugin's loaded pages is told, with the type after the dot.
export function pluginEvent(ev) {
  const dot = ev.type.indexOf(".");
  const name = ev.type.slice(0, dot);
  for (const p of S.pages || []) {
    if (p.plugin !== name) continue;
    const e = loaded.get(keyOf(p));
    if (!e || !e.mod || typeof e.mod.event !== "function") continue;
    try { e.mod.event(contextFor(p), { type: ev.type.slice(dot + 1), data: ev.data }); } catch (_) {}
  }
}
// The Escape key on a plugin's page: its module may take it (closing what it opened) by returning true.
export function pluginEscape(r) {
  const p = r.view === "plugin" ? pageOf(r) : null;
  const e = p ? loaded.get(keyOf(p)) : null;
  if (!e || !e.mod || typeof e.mod.escape !== "function") return false;
  try { return e.mod.escape(contextFor(p)) === true; } catch (_) { return false; }
}
// A page that wants the whole width of the column (a board of columns): its module exports wide = true.
export function pluginWide(r) {
  const p = r.view === "plugin" ? pageOf(r) : null;
  const e = p ? loaded.get(keyOf(p)) : null;
  return !!(e && e.mod && e.mod.wide === true);
}

// Leaving pages: every loaded page but the one the route shows is told it was left.
export function leavePluginPages(r) { each("leave", r && (r.view === "plugin" || (r.view === "apps" && r.plugin)) ? r.plugin + "/" + r.page : null); }
// The tab was hidden: every loaded page is told.
export function pluginsHidden() { each("hidden", null); }
// The tab came back on a plugin's page: that page is told.
export function pluginBack(r) {
  const p = pageOf(r);
  const e = p ? loaded.get(keyOf(p)) : null;
  if (e && e.mod && typeof e.mod.back === "function") { try { return e.mod.back(contextFor(p)); } catch (_) {} }
}

// A plugin that adds apps places a page in Apps (place "apps"): it is a Settings tab of its own, beside Apps, at #/settings/plugin/<plugin>/<page>.
// The tab draws the table of that plugin's apps, then the page, without the bar: its module loaded the first time it is drawn, then drawn
// with view(ctx) like a page. Its load(ctx) runs each time its tab is opened (loadAppsTab).
export const appsTabs = () => (S.pages || []).filter(p => p.place === "apps");
// A page placed in Settings (place "settings") is a Settings tab of its own before System, at the same kind of address: the page alone, for a
// plugin's own settings (the mcp-server plugin's Agents). Both kinds are the Apps view in the router, so the address means one thing before the pages load.
export const settingsTabs = () => (S.pages || []).filter(p => p.place === "settings");
export const appsTabOf = r => r.plugin ? (S.pages || []).find(p => (p.place === "apps" || p.place === "settings") && p.plugin === r.plugin && p.id === r.page) || null : null;
export const appsTabHref = p => "#/settings/plugin/" + encodeURIComponent(p.plugin) + "/" + encodeURIComponent(p.id);
export function appsTabSection(p) {
  const e = loaded.get(keyOf(p));
  const plain = (text, cls) => h("section", { class: "plugin-section", "aria-label": p.label }, h("div", { class: cls }, text));
  if (!e) { void loadPage(p).then(() => rerender()); return plain("Loading…", "muted"); }
  if (!e.mod && !e.error) return plain("Loading…", "muted");
  if (!e.mod) return plain(e.error, "error-line");
  try { return h("section", { class: "plugin-section", "aria-label": p.label }, e.mod.view(contextFor(p))); }
  catch (err) { return plain("The section could not be drawn: " + (err && err.message ? err.message : String(err)), "error-line"); }
}
// Opening a plugin's apps tab: its page loads what it shows again, or loads for the first time.
export async function loadAppsTab(r) {
  const p = appsTabOf(r);
  if (p) await loadPage(p);
}
// Deleting one of a plugin's apps from its tab's table: the page's removeApp(ctx, name) when its module has one (Composio removes it at the
// provider too), and true; false when it has none, so the core's own delete runs.
export function pluginRemovesApp(plugin, name) {
  const p = appsTabs().find(q => q.plugin === plugin);
  const e = p ? loaded.get(keyOf(p)) : null;
  if (!e || !e.mod || typeof e.mod.removeApp !== "function") return false;
  try { return e.mod.removeApp(contextFor(p), name) !== false; } catch (_) { return false; }
}

// A plugin's section on Home (place "home", a group of Needs you after the core's) or in each persona's chat (place "chat", above the thread): its module's
// view(ctx) is drawn under the page's label, with ctx.persona the chat's persona. A view that returns null draws nothing, so a section shows only
// when it has something to say. The module is imported the first time either is drawn; loadPluginSections runs its load(ctx) when the page opens.
const sectionPages = place => (S.pages || []).filter(p => p.place === place);
export function pluginSections(place, persona = null) {
  return sectionPages(place).map(p => {
    const e = loaded.get(keyOf(p));
    if (!e) { void loadPage(p, persona).then(() => rerender()); return null; }
    // On Home a section is one more group of Needs you, headed like the others; in the chat it is a block above the thread.
    const box = (...kids) => place === "home"
      ? h("section", { class: "needs-group plugin-section plugin-home", "aria-label": p.label }, h("div", { class: "group-head" }, h("h3", {}, p.label)), ...kids)
      : h("section", { class: "plugin-section plugin-" + place, "aria-label": p.label }, h("h2", {}, p.label), ...kids);
    if (!e.mod) return e.error ? box(h("div", { class: "error-line" }, e.error)) : null;
    try { const v = e.mod.view(contextFor(p, persona)); return v ? box(v) : null; }
    catch (err) { return box(h("div", { class: "error-line" }, "The section could not be drawn: " + (err && err.message ? err.message : String(err)))); }
  }).filter(Boolean);
}
// Opening Home or a chat: each section there loads what it shows (and is imported, the first time).
export async function loadPluginSections(place, persona = null) {
  await Promise.all(sectionPages(place).map(p => loadPage(p, persona)));
}

// For tests: no page loaded, the real import.
export function resetForTest() { loaded.clear(); styled.clear(); importer = realImport; }
