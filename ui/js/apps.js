// The MCP & APIs tab of Settings: the table of the apps added here (MCP servers and REST APIs), their secrets and sign-ins, and the forms that add
// one. A plugin that adds apps (Composio) has a tab of its own, with the table of its apps above its page (pluginAppsSection). setup.js imports it
// for the app rows a persona holds.

import { rerender as render } from "./late.js";
import { S } from "./state.js";
import { clearSecretFields, connState, connUi, secretFields, secretProblem } from "./conn.js";
import { h } from "./dom.js";
import { ask } from "./dialog.js";
import { api } from "./net.js";
import { loadConnections, soon } from "./data.js";
import { time } from "./time.js";
import { who } from "./people.js";
import { row } from "./widgets.js";
import { appsTabHref, appsTabSection, pluginRemovesApp } from "./plugins.js";

// ---- Apps: the connections the bots use, added, connected and deleted here ----

// A connection's state in words, with its tone: the one place that maps the listing's status to what the owner reads.
export function connectionStatus(x) {
  const oauth = x.auth === "oauth2_code";
  let text = x.status, tone = "";
  if (x.status === "ready") { text = oauth ? "Connected" : x.slots.length ? "Set" : "No credential"; tone = "ok"; }
  else if (x.status === "not_set") { text = "Not set"; tone = "warn"; }
  else if (x.status === "needs_connect") { text = "Not connected"; tone = "warn"; }
  else if (x.status === "needs_reconnect") { text = "Sign-in expired"; tone = "accent"; }
  else if (x.status === "keychain_locked") { text = "Keychain locked"; tone = "accent"; }
  else if (x.status === "keychain_error") { text = (S.connInfo && S.connInfo.store === "file") ? "Secret store could not be read" : "Keychain could not be read"; tone = "accent"; }
  else if (x.status === "external" && x.keychain) text = "Uses Keychain item " + x.keychain.service + "/" + x.keychain.account;
  // A credential that is there but whose latest call failed is not "ready".
  // A change made since (a new secret, a finished sign-in, the app made again) answers it, as a later use does.
  let failed = false;
  if ((x.status === "ready" || x.status === "external") && x.last_error && (!x.last_used || x.last_error.at >= x.last_used.at) && (!x.last_set || x.last_set.at < x.last_error.at) && (!x.last_change || x.last_change.at < x.last_error.at)) { text = "Last call failed"; tone = "warn"; failed = true; }
  return { text, tone, failed };
}

const SIGN_IN_HELP = {
  none: "The service needs no key.",
  bearer: "The usual choice: the service gave you a key or token to send as a bearer token. Use this unless its documentation says otherwise.",
  header: "The service wants the key in a header of its own, such as X-Api-Key. Give the header's name below.",
  basic: "A user name and a password sent together. The password goes in the field labelled Password.",
  query: "The service wants the key in the address, as ?api_key=… Give the parameter's name below.",
  oauth2_client: "The app signs in as itself with a client id and a client secret, with no person involved. Use it when the service calls this a client credentials grant.",
  oauth2_code: "You sign in once at the provider and approve what the bots may do. Use it for a service that acts as you, such as Google or GitHub.",
};
const SLOT_LABEL = { secret: "Secret", client_secret: "Client secret", refresh_token: "Refresh token" };
const KIND_LABEL = { none: "no credential", bearer: "bearer token", header: "header", basic: "basic auth", query: "query parameter", oauth2_client: "OAuth client credentials", oauth2_code: "OAuth sign-in" };
const VIA_LABEL = { connection_call: "REST grant", mcp: "MCP server", shell: "its shell" };

const changed = d => { S.connections = S.connections.map(c => c.name === d.connection.name ? d.connection : c); };
const slotPath = (name, slot) => "/api/connections/" + encodeURIComponent(name) + "/secrets/" + encodeURIComponent(slot);

// Sets a slot's secret: checked, then the field is emptied before the request leaves; on any failure he types it again.
export async function saveSecret(name, slot, input, ui) {
  const value = input.value;
  const bad = secretProblem(value);
  if (bad) { ui.msg = bad; render(); return; }
  input.value = "";
  ui.pending = true; ui.msg = "";
  render();
  try {
    changed(await api(slotPath(name, slot), { method: "POST", body: JSON.stringify({ value }) }));
    ui.open = false; secretFields.delete(name + "." + slot);
  } catch (e) { ui.msg = e.message; }
  ui.pending = false;
  render();
}

// Deletes an app: its definition, its secrets and its sign-in, after taking it from every bot that holds it as an MCP server (release).
// The server still refuses a hold only Admin changes and says who. A refusal is thrown, for the dialog that asked to show.
async function deleteApp(name, ui) {
  ui.pending = true; ui.msg = "";
  render();
  try {
    const d = await api("/api/connections/" + encodeURIComponent(name), { method: "DELETE", body: JSON.stringify({ version: S.connInfo.version, release: true }) });
    S.connections = S.connections.filter(c => c.name !== name);
    S.connInfo.version = d.version;
    appsNote = d.keychain_left && d.keychain_left.length ? name + " is deleted, but the " + ((S.connInfo && S.connInfo.store === "file") ? "secret store" : "Keychain") + " would not remove " + d.keychain_left.join(", ").replace(/_/g, " ") + ". Adding an app with this name clears it." : "";
    delete connState[name];
    if (d.released && d.released.length) soon("personas", "connections");
  } catch (e) {
    ui.pending = false;
    // A release that went through before the refusal changed who holds what: the table shows it.
    soon("connections");
    throw e;
  } finally { render(); }
}

// What deleting an app does, in the dialog's words: who loses it first, and who only Admin can take it from.
export function deleteWords(x) {
  const store = (S.connInfo && S.connInfo.store === "file") ? "secret store" : "Keychain";
  const held = x.held_by || [];
  const mcp = [...new Set(held.filter(g => g.via === "mcp").map(g => g.persona))];
  const other = [...new Set(held.filter(g => g.via !== "mcp").map(g => g.persona))].filter(p => !mcp.includes(p));
  const names = ps => ps.map(who).join(", ").replace(/, ([^,]*)$/, " and $1");
  return [
    "Its secrets are removed from the " + store + " and no bot can use it again.",
    mcp.length ? "It is taken from " + names(mcp) + " first." : "",
    other.length ? names(other) + (other.length === 1 ? " holds" : " hold") + " it through a grant only Admin changes, so the delete is refused until Admin takes it away." : "",
  ];
}

export function askDelete(x) {
  ask({ title: "Delete " + x.name + "?", body: deleteWords(x), confirm: "Delete", danger: true, run: () => deleteApp(x.name, connUi(x.name)) });
}

// Starts the sign-in of an oauth2_code app: a link to the provider, opened by a click of his own (a window opened after an await is blocked).
export async function startConnect(name) {
  const ui = connUi(name);
  ui.msg = ""; ui.url = ""; ui.pending = true;
  render();
  try { ui.url = (await api("/api/connections/" + encodeURIComponent(name) + "/connect", { method: "POST", body: "{}" })).url; }
  catch (e) { ui.msg = e.message; }
  ui.pending = false;
  render();
}

// ---- which bots hold an MCP app: one switch per persona, the server's word on each (a click does not flip it) ----
export const grantUi = {};   // "app/persona" -> {confirm: {warnings, notes} | null, busy, msg}
const grantState = key => grantUi[key] || (grantUi[key] = { confirm: null, busy: false, msg: "" });

// Gives the app to the persona or takes it away. A change with something to read asks first: the server answers 409 with what to read,
// and the second press sends confirm. The row comes back from the listing, so the switch shows the file as it is.
export async function setGrant(x, g, on, confirm) {
  const st = grantState(x.name + "/" + g.persona);
  st.busy = true; st.msg = "";
  render();
  try {
    await api("/api/personas/" + encodeURIComponent(g.persona) + "/apps", { method: "POST", body: JSON.stringify({ app: x.name, on, hash: g.hash, ...(confirm ? { confirm: true } : {}) }) });
    st.confirm = null;
    await loadConnections();
  } catch (e) {
    if (e.status === 409 && e.data && (e.data.warnings || e.data.notes)) st.confirm = { on, warnings: e.data.warnings || [], notes: e.data.notes || [] };
    else st.msg = e.message;
  }
  st.busy = false;
  render();
}

// The bots an MCP app can be given to, each with a switch; a persona that holds only some of its tools is Admin's to change.
// Whether this page may change apps and secrets: a browser on this Mac (`local`) or the owner's device on the tailnet (`here`).
export const atHome = info => !!(info && (info.here || info.local));

function grantList(x) {
  if (!x.grants || !x.grants.length) return null;
  const items = x.grants.map(g => {
    const st = grantState(x.name + "/" + g.persona);
    const id = "grant-" + x.name + "-" + g.persona;
    const sw = h("button", { type: "button", role: "switch", class: "switch", id, "aria-checked": g.on ? "true" : "false", disabled: !g.can || st.busy || g.partial,
      "aria-label": (g.on ? "Take " + x.name + " from " : "Give " + x.name + " to ") + who(g.persona),
      onclick: () => { if (g.confirm && !g.on) { st.confirm = { on: true, warnings: g.warnings, notes: g.notes }; render(); } else setGrant(x, g, !g.on, false); } }, h("span", { class: "knob", "aria-hidden": "true" }));
    const ask = st.confirm ? h("div", { class: "confirm", role: "group", "aria-label": (st.confirm.on ? "Give " : "Take ") + x.name },
      [...st.confirm.warnings, ...st.confirm.notes].map(w => h("p", { class: "muted" }, w[0].toUpperCase() + w.slice(1) + ".")),
      h("div", { class: "actions" },
        h("button", { class: "btn primary", disabled: st.busy, onclick: () => setGrant(x, g, st.confirm.on, true) }, st.confirm.on ? "Give it" : "Take it"),
        h("button", { class: "link", onclick: () => { st.confirm = null; render(); } }, "Cancel"))) : null;
    return h("li", { class: "grant" },
      h("div", { class: "grant-row" }, sw, h("label", { for: id }, who(g.persona)),
        g.partial ? h("span", { class: "sub" }, "Holds some of its tools; " + who("admin") + " changes that") : null,
        !g.can && g.why ? h("span", { class: "sub" }, g.why) : null,
        st.busy ? h("span", { class: "sub", role: "status" }, "Saving…") : null),
      ask, st.msg ? h("div", { class: "error-line", role: "status" }, st.msg) : null);
  });
  return h("div", { class: "grants" }, h("span", { class: "sub" }, "Which bots may use it. Tools that only read run at once; every other tool asks you first unless you start a fresh-session run."), h("ul", { class: "grant-list" }, items));
}

// What an app's row has under it: the sign-in link, a secret field, or what went wrong.
export function appPanel(x, info) {
  const ui = connUi(x.name);
  const act = (text, fn) => h("button", { class: "link", onclick: fn }, text);
  const parts = [];
  if (ui.url) {
    let host = "the provider";
    try { host = new URL(ui.url).host; } catch (_) {}
    parts.push(h("div", {}, h("a", { class: "link", href: ui.url, target: "_blank", rel: "noopener noreferrer" }, "Continue to " + host + " to sign in"), h("span", { class: "sub" }, "This tab refreshes when you come back.")));
  }
  if (ui.open && atHome(info)) {
    const key = x.name + "." + ui.slot;
    const el = secretField(SLOT_LABEL[ui.slot] + " of " + x.name, key, input => saveSecret(x.name, ui.slot, input, ui));
    parts.push(h("div", {}, h("span", { class: "sub" }, SLOT_LABEL[ui.slot] + " of " + x.name), el, h("div", { class: "actions" },
      h("button", { class: "btn primary", disabled: ui.pending, onclick: () => saveSecret(x.name, ui.slot, el, ui) }, "Save"),
      ui.pending ? h("span", { class: "sub", role: "status" }, ((S.connInfo && S.connInfo.store === "file") ? "Waiting for the secret store…" : "Waiting for the Keychain…")) : act("Cancel", () => { el.value = ""; secretFields.delete(key); ui.open = false; ui.msg = ""; render(); }))));
  } else if (ui.pending) parts.push(h("span", { class: "sub", role: "status" }, "Waiting…"));
  if (ui.msg) parts.push(h("div", { class: "error-line", role: "status" }, ui.msg));
  return parts.length ? parts : null;
}

// The one password field of a slot: a password input off the autofill lists, in no form, with no length limit of its own.
export function secretField(label, key, onEnter) {
  let el = secretFields.get(key);
  if (!el) {
    el = h("input", { type: "password", class: "del-in secret-input", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "data-1p-ignore": true, "data-lpignore": "true", "data-key": "secret:" + key, "aria-label": label });
    if (onEnter) el.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); onEnter(el); } });
    secretFields.set(key, el);
  }
  return el;
}

// One app's row in the table: its name, state, who holds it and its last use. What it is, where it talks to and what each persona
// may do with it sit behind More, in the row under it, with whatever else is open there.
export function appRow(x, info) {
  const ui = connUi(x.name);
  const st = connectionStatus(x);
  const sub = t => h("span", { class: "sub" }, t);
  const act = (text, fn, attrs) => h("button", { class: "link", ...attrs, onclick: fn }, text);
  const heldBy = !x.held_by.length && x.grants && x.grants.length ? h("span", {}, "No bot yet. ", h("button", { class: "link", onclick: () => { ui.assign = true; render(); } }, "Give it to one"), ".")
    : !x.held_by.length ? h("span", {}, "No persona yet. ", S.personas.some(g => g.id === "admin") ? [h("a", { class: "link", href: "#/p/admin" }, "Ask " + who("admin")), " to give it to one."] : "Ask the admin to give it to one.")
    : x.held_by.map((g, i) => [i ? ", " : "", h("a", { class: "link", href: "#/p/" + encodeURIComponent(g.persona) + "/setup" }, who(g.persona))]);
  const grants = x.held_by.map(g => h("span", { class: "sub" }, who(g.persona) + " (" + VIA_LABEL[g.via] + "): " + ([g.reads.length ? "reads " + g.reads.join(", ") : "", g.writes.length ? "asks you first for " + g.writes.join(", ") : ""].filter(Boolean).join("; ") || "nothing yet")));
  const last = x.last_used ? h("span", {}, time(x.last_used.at), sub(who(x.last_used.persona))) : "Never";
  const acts = [];
  const opening = slot => () => { ui.open = true; ui.slot = slot; ui.msg = ""; render(); const el = secretFields.get(x.name + "." + slot); if (el) el.focus(); };
  if (atHome(info)) for (const sl of x.slots) if (sl.slot !== "refresh_token") acts.push(act(sl.set ? "Replace " + (SLOT_LABEL[sl.slot] || "secret").toLowerCase() : "Set " + (SLOT_LABEL[sl.slot] || "secret").toLowerCase(), opening(sl.slot)));
  const can = x.auth === "oauth2_code" && ["ready", "needs_connect", "needs_reconnect"].includes(x.status);
  if (can && (x.connect === "anywhere" || (x.connect === "home" ? atHome(info) : info.local))) acts.push(act(x.status === "ready" ? "Reconnect" : "Connect", () => startConnect(x.name)));
  if (x.editable !== false && atHome(info) && info.writable) acts.push(act(x.plugin ? "Remove" : "Delete", () => { ui.open = false; ui.msg = ""; if (!x.plugin || !pluginRemovesApp(x.plugin, x.name)) askDelete(x); }));
  if (x.grants && x.grants.length) acts.push(act(ui.assign ? "Done" : "Bots", () => { ui.assign = !ui.assign; render(); }, { "aria-expanded": ui.assign ? "true" : "false" }));
  const pid = "app-more-" + x.name;
  acts.push(act(ui.more ? "Less" : "More", () => { ui.more = !ui.more; render(); }, { "aria-expanded": ui.more ? "true" : "false", ...(ui.more ? { "aria-controls": pid } : {}) }));
  const more = ui.more ? h("div", { class: "app-more", id: pid },
    x.description ? sub(x.description) : null,
    h("span", { class: "sub" }, "Talks to ", h("span", { class: "mono" }, x.host), " · " + (x.type === "mcp" ? "MCP server" : "REST API") + ", " + KIND_LABEL[x.auth]),
    grants,
    x.editable === false && x.why_not ? sub(x.why_not) : null) : null;
  const panel = appPanel(x, info);
  const assign = ui.assign ? grantList(x) : null;
  const under = more || panel || assign ? [assign, more, panel] : null;
  return [
    h("tr", { class: under ? "has-panel" : "" },
      h("td", { "data-label": "App" }, h("span", { class: "mono" }, x.name)),
      h("td", { "data-label": "State", class: "tone-" + st.tone }, st.text, x.last_error && st.failed ? sub("Last error: " + x.last_error.error) : null),
      h("td", { "data-label": "Held by" }, heldBy),
      h("td", { "data-label": "Last use" }, last),
      h("td", { "data-label": "", class: "acts" }, acts)),
    under ? h("tr", { class: "panel" }, h("td", { colspan: 5 }, under)) : null];
}

// ---- the form that adds an app ----
let appForm = null;   // null, or the fields, the busy flag and the message; kept here because a live refresh rebuilds the page
let appsNote = "";
const blankForm = () => ({ name: "", type: "api", url: "", description: "", auth: "bearer", a: { token_auth: "basic" }, headers: "", ops: [{ name: "", method: "GET", path: "", query: "", body: false, read: true }], reads: "", busy: false, msg: "" });
const linesOf = t => t.split("\n").map(x => x.trim()).filter(Boolean);
const wordsOf = t => t.split(/[\s,]+/).filter(Boolean);

// The definition the form describes, in the file's own shape, or why it cannot be built. Never a keychain item or a shell field: those are for the file.
export function buildDefinition(f) {
  const a = f.a;
  const need = (v, what) => { if (!v.trim()) throw new Error("Fill in " + what + "."); return v.trim(); };
  try {
    need(f.name, "the name");
    const def = { type: f.type };
    def[f.type === "mcp" ? "url" : "base_url"] = need(f.url, "the address");
    if (f.description.trim()) def.description = f.description.trim();
    let auth = { kind: f.auth };
    if (f.auth === "header") { auth.name = need(a.name || "", "the header name"); if ((a.prefix || "").trim()) auth.prefix = a.prefix; }
    else if (f.auth === "basic") auth.username = need(a.username || "", "the user name");
    else if (f.auth === "query") auth.name = need(a.name || "", "the parameter name");
    else if (f.auth === "oauth2_client" || f.auth === "oauth2_code") {
      auth.token_url = need(a.token_url || "", "the token address");
      auth.client_id = need(a.client_id || "", "the client id");
      const scopes = wordsOf(a.scopes || "");
      if (scopes.length) auth.scopes = scopes;
      auth.token_auth = a.token_auth || "basic";
      if (f.auth === "oauth2_client" && (a.audience || "").trim()) auth.audience = a.audience.trim();
      if (f.auth === "oauth2_code") {
        auth.authorize_url = need(a.authorize_url || "", "the sign-in address");
        const params = {};
        for (const l of linesOf(a.authorize_params || "")) { const i = l.indexOf("="); if (i < 1) throw new Error("An extra sign-in parameter is written name=value."); params[l.slice(0, i).trim()] = l.slice(i + 1).trim(); }
        if (Object.keys(params).length) auth.authorize_params = params;
        if ((a.redirect_uri || "").trim()) auth.redirect_uri = a.redirect_uri.trim();
      }
    }
    def.auth = auth;
    if (f.type === "api") {
      const headers = {};
      for (const l of linesOf(f.headers)) { const i = l.indexOf(":"); if (i < 1) throw new Error("A fixed header is written Name: value."); headers[l.slice(0, i).trim()] = l.slice(i + 1).trim(); }
      if (Object.keys(headers).length) def.headers = headers;
      const ops = {};
      for (const o of f.ops) {
        if (!o.name.trim() && !o.path.trim()) continue;
        const op = { method: o.method, path: need(o.path, "each operation's path") };
        const query = wordsOf(o.query);
        if (query.length) op.query = query;
        if (o.body) op.body = true;
        if (o.read) op.read = true;
        ops[need(o.name, "each operation's name")] = op;
      }
      if (!Object.keys(ops).length) throw new Error("Add at least one operation.");
      def.operations = ops;
    } else def.reads = linesOf(f.reads);
    return { definition: def };
  } catch (e) { return { problem: e.message }; }
}

// The slots a new app needs a value for, from its sign-in kind.
export const formSlots = f => f.auth === "none" ? [] : f.auth === "oauth2_client" ? ["client_secret"] : f.auth === "oauth2_code" ? (f.a.token_auth === "none" ? [] : ["client_secret"]) : ["secret"];

// Adds the app, then stores the secrets typed with it and, for a sign-in, starts Connect: one step after another in the same place.
export async function saveApp() {
  const f = appForm;
  if (f.busy) return;
  const built = buildDefinition(f);
  if (built.problem) { f.msg = built.problem; render(); return; }
  const slots = formSlots(f);
  const fields = slots.map(sl => [sl, secretFields.get("new." + sl)]);
  for (const [, el] of fields) { const bad = el && el.value ? secretProblem(el.value) : ""; if (bad) { f.msg = bad; render(); return; } }
  const name = f.name.trim();
  f.busy = true; f.msg = "";
  render();
  let d;
  try { d = await api("/api/connections", { method: "POST", body: JSON.stringify({ name, definition: built.definition, version: S.connInfo.version }) }); }
  catch (e) { f.busy = false; f.msg = e.message; render(); return; }
  S.connections = [...S.connections.filter(c => c.name !== name), d.connection];
  S.connInfo.version = d.version;
  const ui = connUi(name);
  // The secrets next, each emptied before it is sent; a failure leaves the app added and says what to do from its row.
  for (const [sl, el] of fields) {
    if (!el || !el.value) continue;
    const value = el.value;
    el.value = "";
    try { changed(await api(slotPath(name, sl), { method: "POST", body: JSON.stringify({ value }) })); }
    catch (e) { ui.msg = name + " is added, but its " + SLOT_LABEL[sl].toLowerCase() + " was not stored: " + e.message; }
  }
  // The form stays (busy) until its secrets are stored; one opened since by other means is not touched.
  if (appForm === f) { appForm = null; dropNewFields(); }
  render();
  const added = S.connections.find(c => c.name === name);
  if (!ui.msg && added && added.auth === "oauth2_code" && added.status !== "not_set") await startConnect(name);
}

export function openForm() { appForm = blankForm(); render(); return appForm; }
// Every secret field of the form, emptied and forgotten: none may reach the next form or a different sign-in.
function dropNewFields() { for (const k of [...secretFields.keys()]) if (k.startsWith("new.")) { secretFields.get(k).value = ""; secretFields.delete(k); } }
function closeForm() { dropNewFields(); appForm = null; render(); }
// Leaving an apps tab empties every field and closes the add form.
export function leaveApps() { clearSecretFields(); appForm = null; mcpForm = null; }

export function appFormView() {
  const f = appForm;
  const set = (obj, key) => e => { obj[key] = e.target.value; };
  // The form's own fields and its auth object's share names (both have a "name"): the owner is part of the key, so a render refocuses the right one.
  const ownerKey = (obj, key) => "app:" + (obj === f ? "" : "auth.") + key;
  const text = (obj, key, extra = {}) => h("input", { type: "text", class: "app-in", value: obj[key] || "", autocomplete: "off", spellcheck: "false", "data-key": ownerKey(obj, key) + (extra.n ?? ""), oninput: set(obj, key), ...extra.attrs });
  const pick = (obj, key, opts, then) => h("select", { class: "app-in", onchange: e => { obj[key] = e.target.value; if (then) then(); render(); } }, opts.map(([v, l]) => h("option", { value: v, selected: v === obj[key] }, l)));
  const area = (obj, key, rows) => h("textarea", { class: "app-in", rows, spellcheck: "false", "data-key": ownerKey(obj, key), oninput: set(obj, key) }, obj[key] || "");
  const help = t => h("span", { class: "sub" }, t);
  const kinds = [["none", "No sign-in"], ["bearer", "Bearer token"], ["header", "Key in a header"], ["basic", "User name and password"], ...(f.type === "api" ? [["query", "Key in the address"]] : []), ["oauth2_client", "OAuth client credentials"], ["oauth2_code", "OAuth sign-in (you approve once)"]];
  const a = f.a;
  const authRows = [];
  if (f.auth === "header") authRows.push(row("Header name", text(a, "name", { attrs: { placeholder: "X-Api-Key" } })), row("Prefix", text(a, "prefix"), help("Optional text before the key, such as Token ")));
  if (f.auth === "basic") authRows.push(row("User name", text(a, "username")));
  if (f.auth === "query") authRows.push(row("Parameter name", text(a, "name", { attrs: { placeholder: "api_key" } })));
  if (f.auth === "oauth2_client" || f.auth === "oauth2_code") {
    if (f.auth === "oauth2_code") authRows.push(row("Sign-in address", text(a, "authorize_url", { attrs: { placeholder: "https://…/authorize" } })));
    authRows.push(row("Token address", text(a, "token_url", { attrs: { placeholder: "https://…/token" } })), row("Client id", text(a, "client_id")), row("Scopes", text(a, "scopes"), help("Separated by spaces")));
    authRows.push(row("Client sends its secret", pick(a, "token_auth", f.auth === "oauth2_code" ? [["basic", "As basic auth"], ["post", "In the request body"], ["none", "Not at all (public client)"]] : [["basic", "As basic auth"], ["post", "In the request body"]])));
    if (f.auth === "oauth2_client") authRows.push(row("Audience", text(a, "audience"), help("Optional")));
    if (f.auth === "oauth2_code") authRows.push(row("Extra sign-in parameters", area(a, "authorize_params", 2), help("One per line, name=value")), row("Redirect address", text(a, "redirect_uri"), help("Optional; leave empty to come back to the address you connect from. Register these with the provider before you get a client id: "), ((S.connInfo && S.connInfo.callbacks) || ["http://127.0.0.1:" + ((S.connInfo && S.connInfo.port) || 7766) + "/oauth/callback"]).map(u => h("span", { class: "mono", style: "user-select:all;display:block" }, u))));
  }
  const slotFields = formSlots(f).map(sl => row(sl === "secret" ? (f.auth === "basic" ? "Password" : "API key or token") : SLOT_LABEL[sl], secretField((sl === "secret" && f.auth === "basic" ? "Password" : SLOT_LABEL[sl]) + " of the new app", "new." + sl, null), help("Optional now; it is stored in the login Keychain and never shown again")));
  const opRows = f.ops.map((o, i) => h("div", { class: "op-row" },
    h("input", { type: "text", class: "app-in", value: o.name, placeholder: "name", "aria-label": "Operation name", autocomplete: "off", "data-key": "app:opname" + i, oninput: e => { o.name = e.target.value; } }),
    h("select", { class: "app-in", "aria-label": "Method", onchange: e => { o.method = e.target.value; o.read = o.method === "GET"; render(); } }, ["GET", "POST", "PUT", "PATCH", "DELETE"].map(m => h("option", { value: m, selected: m === o.method }, m))),
    h("input", { type: "text", class: "app-in", value: o.path, placeholder: "/items/{id}", "aria-label": "Path", autocomplete: "off", spellcheck: "false", "data-key": "app:oppath" + i, oninput: e => { o.path = e.target.value; } }),
    h("input", { type: "text", class: "app-in", value: o.query, placeholder: "query names", "aria-label": "Query names", autocomplete: "off", spellcheck: "false", "data-key": "app:opq" + i, oninput: e => { o.query = e.target.value; } }),
    h("div", { class: "flags" },
      h("label", { class: "chk" }, h("input", { type: "checkbox", checked: o.body, onchange: e => { o.body = e.target.checked; } }), " sends a body"),
      h("label", { class: "chk" }, h("input", { type: "checkbox", checked: o.read && o.method === "GET", disabled: o.method !== "GET", onchange: e => { o.read = e.target.checked; } }), " only reads"),
      f.ops.length > 1 ? h("button", { class: "link", onclick: () => { f.ops.splice(i, 1); render(); } }, "Remove") : null)));
  return h("section", { "aria-label": "Add app" },
    h("h2", { class: "set-h" }, "Add app"),
    row("Name", text(f, "name", { attrs: { placeholder: "github" } }), help("Lowercase letters, digits, - and _. It cannot be changed later: delete the app and add it again.")),
    row("Kind", pick(f, "type", [["api", "REST API"], ["mcp", "MCP server"]], () => { if (f.type === "mcp" && f.auth === "query") f.auth = "bearer"; dropNewFields(); })),
    row(f.type === "mcp" ? "Server address" : "Base address", text(f, "url", { attrs: { placeholder: "https://api.example.com/v1" } }), help("https, or http on localhost. A call can only go to this address and below it.")),
    row("Description", text(f, "description")),
    row("Sign-in", pick(f, "auth", kinds, () => { f.a = { token_auth: "basic" }; dropNewFields(); }), help(SIGN_IN_HELP[f.auth])),
    authRows, slotFields,
    f.type === "api" ? [
      row("Fixed headers", area(f, "headers", 2), help("One per line, Name: value. Never a key or token: use a sign-in kind for those.")),
      row("Operations", h("div", {}, opRows, h("button", { class: "link", onclick: () => { f.ops.push({ name: "", method: "GET", path: "", query: "", body: false, read: true }); render(); } }, "Add operation")), help("What the bots may call. An operation that is not marked only reads asks you first."), help("For example: name get_note, GET, /notes/{id}, which reads one note; the {id} is filled in at each call. Query names are the extra ?name=value parameters it takes, separated by spaces. An operation's name is lowercase letters, digits and _, with no -.")),
    ] : row("Tools that only read", area(f, "reads", 3), help("One tool name per line. Every other tool of the server asks you first.")),
    f.msg ? h("div", { class: "error-line", role: "status" }, f.msg) : null,
    h("div", { class: "actions", style: "margin-top:10px" },
      h("button", { class: "btn primary", disabled: f.busy, onclick: saveApp }, f.busy ? "Adding…" : "Add app"),
      f.busy ? null : h("button", { class: "link", onclick: closeForm }, "Cancel")));
}

// ---- Add an MCP server by its address: bots asks the server what it needs, then shows only that ----

let mcpForm = null;   // null, or {url, name, description, found, redirects, use_token, client_id, confidential, busy, msg}
const blankMcp = () => ({ url: "", name: "", description: "", found: null, redirects: [], use_token: false, client_id: "", confidential: false, busy: false, msg: "" });

// A name from the address or the server's own: mcp.linear.app is linear, docs.mcp.cloudflare.com is cloudflare-docs.
export function suggestName(url, server) {
  let host = "";
  try { host = new URL(url).hostname; } catch { return ""; }
  // The last label is the top-level domain; what is left, less the words every server has, read from the domain outwards.
  const parts = host.split(".").slice(0, -1).filter(p => !["mcp", "api", "www", "co"].includes(p));
  const base = (parts.length ? parts.slice().reverse().join("-") : (server && server.name) || "mcp").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|[-_]+$/g, "");
  return base.slice(0, 32) || "mcp";
}

export function openMcpForm() { mcpForm = blankMcp(); render(); return mcpForm; }
function closeMcp() { const el = secretFields.get("mcp.secret"); if (el) { el.value = ""; secretFields.delete("mcp.secret"); } mcpForm = null; render(); }

// Asks the server at the typed address what it needs; nothing is made anywhere.
export async function lookMcp() {
  const f = mcpForm;
  if (!f || f.busy) return;
  if (!f.url.trim()) { f.msg = "Type the server's address."; render(); return; }
  f.busy = true; f.msg = ""; f.found = null;
  render();
  try {
    const d = await api("/api/connections/look", { method: "POST", body: JSON.stringify({ url: f.url.trim() }) });
    f.found = d.found; f.redirects = d.redirects || [];
    if (d.found.kind === "failed") f.msg = d.found.why;
    else { if (!f.name) f.name = suggestName(d.found.url, d.found.server); if (!f.description && d.found.server) f.description = d.found.server.title || d.found.server.name || ""; }
  } catch (e) { f.msg = e.message; }
  f.busy = false;
  render();
}

// Adds it: the server registers bots where it can, then a token is stored or the sign-in starts, one step after another.
export async function addMcp() {
  const f = mcpForm;
  if (!f || f.busy || !f.found || f.found.kind === "failed") return;
  const asToken = f.found.kind === "token" || f.use_token;
  const el = secretFields.get("mcp.secret");
  const value = asToken && el ? el.value : "";
  if (value) { const bad = secretProblem(value); if (bad) { f.msg = bad; render(); return; } }
  const needsClient = f.found.kind === "oauth" && !f.found.register && !f.use_token;
  if (needsClient && !f.client_id.trim()) { f.msg = "Type the client id you registered with the provider, or use a token instead."; render(); return; }
  const name = f.name.trim();
  if (!name) { f.msg = "Give it a name."; render(); return; }
  f.busy = true; f.msg = "";
  render();
  const body = { name, url: f.found.url, description: f.description.trim(), version: S.connInfo.version };
  if (f.use_token) body.use_token = true;
  if (needsClient) { body.client_id = f.client_id.trim(); if (f.confidential) body.confidential = true; }
  let d;
  try { d = await api("/api/connections/mcp", { method: "POST", body: JSON.stringify(body) }); }
  catch (e) { f.busy = false; f.msg = e.message; render(); return; }
  S.connInfo.version = d.version;
  await loadConnections();
  const ui = connUi(name);
  if (d.error) ui.msg = d.error;
  else if (d.note) ui.msg = d.note;
  if (value) {
    el.value = "";
    try { changed(await api(slotPath(name, "secret"), { method: "POST", body: JSON.stringify({ value }) })); }
    catch (e) { ui.msg = name + " is added, but its token was not stored: " + e.message; }
  }
  if (mcpForm === f) closeMcp();
  render();
  if (d.next === "connect" && !ui.msg) await startConnect(name);
}

// Admin's card to add a server, carried out by the owner's press: the same add as the form (discovery, registration, the app), then the bots
// the card names switched on, then the sign-in. Answers what is left for the owner, or a refusal; the card is marked approved by the caller.
export async function addFromCard(card) {
  await loadConnections();
  const info = S.connInfo;
  if (!info || !atHome(info)) return { ok: false, msg: "Add it from the computer bots runs on, or your own device on its tailnet." };
  let d;
  if (!S.connections.some(c => c.name === card.name)) {
    try { d = await api("/api/connections/mcp", { method: "POST", body: JSON.stringify({ name: card.name, url: card.url, description: card.description, version: info.version }) }); }
    catch (e) { return { ok: false, msg: e.message }; }
    await loadConnections();
  }
  const x = S.connections.find(c => c.name === card.name);
  const left = [];
  for (const p of card.give) {
    const g = x && (x.grants || []).find(g => g.persona === p.id);
    if (!g || g.on === "on") continue;
    try { await api("/api/personas/" + encodeURIComponent(p.id) + "/apps", { method: "POST", body: JSON.stringify({ app: card.name, on: true, hash: g.hash, confirm: true }) }); }
    catch (e) { left.push(p.name + " (" + e.message + ")"); }
  }
  await loadConnections();
  const y = S.connections.find(c => c.name === card.name);
  if (d && d.next === "connect") await startConnect(card.name);
  const after = !y ? "" : y.status === "not_set" ? "Type its token on the MCP & APIs tab of Settings." : y.status === "needs_connect" ? "Finish the sign-in on the MCP & APIs tab of Settings." : "";
  return { ok: true, msg: [left.length ? "Not given to " + left.join(", ") + ": turn it on from the MCP & APIs tab of Settings." : "", after].filter(Boolean).join(" ") };
}

// Admin's card for a git connection: Add writes the definition the server builds from the card (with the part that lets a shell use it),
// then the token typed on the card goes to the Keychain by the same route as the MCP & APIs tab's. The page never sends the definition.
export async function addGitFromCard(card, el) {
  await loadConnections();
  const info = S.connInfo;
  if (!info || !atHome(info)) return { ok: false, msg: "Add it from the computer bots runs on, or your own device on its tailnet." };
  const value = el.value.trim();
  if (!value) return { ok: false, msg: "Type the token first." };
  try { await api("/api/connections/from-card", { method: "POST", body: JSON.stringify({ card: card.id, version: info.version }) }); }
  catch (e) { return { ok: false, msg: e.message }; }
  await loadConnections();
  try { await api(slotPath(card.name, "secret"), { method: "POST", body: JSON.stringify({ value }) }); }
  catch (e) { return { ok: false, msg: card.name + " is added, but its token was not stored: " + e.message }; }
  el.value = "";
  await loadConnections();
  return { ok: true };
}

export function mcpFormView() {
  const f = mcpForm, x = f.found;
  const text = (key, attrs = {}) => h("input", { type: "text", class: "app-in", value: f[key] || "", autocomplete: "off", spellcheck: "false", "data-key": "mcp:" + key, oninput: e => { f[key] = e.target.value; }, ...attrs });
  const help = t => h("span", { class: "sub" }, t);
  const rows = [row("Server address", text("url", { placeholder: "https://mcp.example.com/mcp", "aria-label": "Server address", onkeydown: e => { if (e.key === "Enter") lookMcp(); } }),
    help("The address the service gives for its MCP server, often ending in /mcp."))];
  if (x && x.kind !== "failed") {
    const said = x.kind === "none" ? "Needs no sign-in." + (x.server ? " It calls itself " + (x.server.title || x.server.name) + "." : "")
      : x.kind === "token" ? "Takes a token or API key, sent as a bearer token."
      : x.register ? "Signs in with " + x.provider + ". bots registers itself there; you approve once in your browser."
      : "Signs in with " + x.provider + ", which does not let bots register itself: register a client there with the redirect address below, or use a token.";
    rows.push(row("What it needs", h("span", {}, said), x.kind === "oauth" && x.scopes.length ? help("Asks for: " + x.scopes.join(", ")) : null));
    if (x.kind === "oauth") rows.push(row("Sign-in", h("label", { class: "chk" }, h("input", { type: "checkbox", checked: f.use_token, onchange: e => { f.use_token = e.target.checked; render(); } }), " Use a token or API key instead")));
    if (x.kind === "oauth" && !x.register && !f.use_token)
      rows.push(row(f.redirects.length > 1 ? "Redirect addresses" : "Redirect address", f.redirects.map(u => h("span", { class: "mono", style: "user-select:all;display:block" }, u)), help(f.redirects.length > 1 ? "Register all of these with the provider: the first is this computer's, the others your devices' through Tailscale Serve." : "Register this with the provider.")),
        row("Client id", text("client_id", { "aria-label": "Client id" })),
        row("Client secret", h("label", { class: "chk" }, h("input", { type: "checkbox", checked: f.confidential, onchange: e => { f.confidential = e.target.checked; render(); } }), " The provider gave a client secret too"), f.confidential ? help("Set it on the app's row after adding it.") : null));
    if (x.kind === "token" || f.use_token) rows.push(row("Token", secretField("Token of the new MCP server", "mcp.secret", null), help("Optional now; it is stored on the computer bots runs on and never shown again.")));
    rows.push(row("Name", text("name", { "aria-label": "Name" }), help("Lowercase letters, digits, - and _. The bots see its tools as name_tool.")),
      row("Description", text("description", { "aria-label": "Description" })));
  }
  const ready = x && x.kind !== "failed";
  return h("section", { "aria-label": "Add MCP server" },
    h("h2", { class: "set-h" }, "Add MCP server"),
    rows,
    f.msg ? h("div", { class: "error-line", role: "status" }, f.msg) : null,
    h("div", { class: "actions", style: "margin-top:10px" },
      ready ? h("button", { class: "btn primary", disabled: f.busy, onclick: addMcp }, f.busy ? "Adding…" : "Add server")
        : h("button", { class: "btn primary", disabled: f.busy, onclick: lookMcp }, f.busy ? "Asking the server…" : "Look"),
      ready && !f.busy ? h("button", { class: "link", onclick: () => { f.found = null; f.msg = ""; render(); } }, "Change the address") : null,
      f.busy ? null : h("button", { class: "link", onclick: closeMcp }, "Cancel")),
    ready ? help("Once it is added, turn it on for each bot in its row below. Tools that change something ask you first.") : null);
}

// What both tabs open with: where secrets are kept, and where they are changed from when this is not that place.
function introOf(info, href) {
  const intro = h("p", { class: "muted" }, "The services the bots use with your credentials. " + (info.store === "file"
    ? "Secrets are kept in files under ~/.config/bots on the computer bots runs on, encrypted with a key kept beside them: anything that runs as you there, and root, can read them. Use full-disk encryption. They are never shown here."
    : "Secrets stay in the login Keychain of the computer bots runs on and are never shown here."));
  const away = !atHome(info) ? h("p", { class: "muted" }, "Secrets and apps are changed on the computer bots runs on, or from your own devices through Tailscale Serve. ", h("a", { class: "link", href: "http://127.0.0.1:" + (info.port || 7766) + "/" + href, target: "_blank", rel: "noopener noreferrer" }, "Open this page there"), " (that address asks you to sign in once, because each address keeps its own copy).") : null;
  return [intro, away];
}

const tableOf = (rows, invalid, info) => h("table", { class: "apps-table" },
  h("thead", {}, h("tr", {}, ["App", "State", "Held by", "Last use", ""].map(t => h("th", { scope: "col" }, t)))),
  h("tbody", {}, rows.map(x => appRow(x, info)), invalid.map(([name, why]) => h("tr", {},
    h("td", { "data-label": "App" }, h("span", { class: "mono" }, name)),
    h("td", { "data-label": "State", class: "tone-accent" }, "Invalid"),
    h("td", { colspan: 3, "data-label": "Problem" }, why, h("span", { class: "sub" }, "Fix it in " + info.file + ", then restart the bots."))))));

// The apps a plugin added are in its own tab; an invalid definition is listed where its name says it belongs.
const ownedBy = (name, plugin) => name === plugin || name.startsWith(plugin + "-");
const pluginTabs = () => (S.pages || []).filter(p => p.place === "apps");
const ownerTab = name => pluginTabs().find(p => ownedBy(name, p.plugin));
// The Settings tab an app is listed in, as [address, name]: its plugin's, or MCP & APIs.
export function appTab(name) {
  const p = ownerTab(name);
  return p ? [appsTabHref(p), p.label] : ["#/settings/apps", "MCP & APIs"];
}

export function appsSection() {
  const info = S.connInfo;
  if (S.connectionsError && !info) return h("div", { class: "error-line" }, S.connectionsError);
  if (!info) return h("p", { class: "muted" }, "Loading…");
  if (info.error) return [introOf(info, "#/settings/apps")[0], h("div", { class: "error-line" }, info.error)];
  const rows = S.connections.filter(x => !x.plugin);
  const invalid = Object.entries(info.invalid).filter(([name]) => !ownerTab(name));
  const canAdd = atHome(info) && info.writable;
  const head = h("div", { class: "actions", style: "margin:10px 0 4px" },
    canAdd && !appForm && !mcpForm ? h("button", { class: "btn primary", onclick: openMcpForm }, "Add MCP server") : null,
    canAdd && !appForm && !mcpForm ? h("button", { class: "btn", onclick: openForm }, "Add app by hand") : null,
    atHome(info) && !info.writable ? h("span", { class: "sub" }, info.read_only || "The file cannot be written from this page.") : null);
  const table = rows.length || invalid.length ? tableOf(rows, invalid, info)
    : appForm || mcpForm ? null : h("p", {}, "No apps yet. Add an MCP server by its address, or a REST API by hand.");
  // The plugins' apps are counted here, so none seems lost from the tab that listed every app before.
  const elsewhere = pluginTabs().map(p => [p, S.connections.filter(x => x.plugin === p.plugin).length]).filter(([, n]) => n);
  return [...introOf(info, "#/settings/apps"), S.connectionsError ? h("div", { class: "error-line" }, S.connectionsError) : null, head, mcpForm ? mcpFormView() : null, appForm ? appFormView() : null,
    appsNote ? h("div", { class: "error-line", role: "status" }, appsNote) : null,
    table,
    elsewhere.length ? h("p", { class: "muted", style: "margin-top:14px" }, elsewhere.map(([p, n], i) => [i ? " " : "", (n === 1 ? "One app " + p.label + " added is" : n + " apps " + p.label + " added are") + " on the ", h("a", { class: "link", href: appsTabHref(p) }, p.label), " tab."])) : null,
    h("p", { class: "muted", style: "margin-top:14px" }, "To change an app, delete it and add it again. A change made by hand in ", h("span", { class: "mono" }, info.file), " needs a restart of the bots.")];
}

// A plugin's tab: the apps it added, each given to bots here, then its own page (its key, sign-ins and catalogue).
export function pluginAppsSection(p) {
  const info = S.connInfo;
  const page = appsTabSection(p);
  if (S.connectionsError && !info) return [h("div", { class: "error-line" }, S.connectionsError), page];
  if (!info) return [h("p", { class: "muted" }, "Loading…"), page];
  if (info.error) return [h("div", { class: "error-line" }, info.error), page];
  const rows = S.connections.filter(x => x.plugin === p.plugin);
  const invalid = Object.entries(info.invalid).filter(([name]) => ownedBy(name, p.plugin));
  return [...introOf(info, appsTabHref(p)), S.connectionsError ? h("div", { class: "error-line" }, S.connectionsError) : null,
    appsNote ? h("div", { class: "error-line", role: "status" }, appsNote) : null,
    rows.length || invalid.length ? tableOf(rows, invalid, info) : null,
    page];
}

// For tests: no add form open and no note.
export function resetForTest() { appForm = null; mcpForm = null; appsNote = ""; for (const k of Object.keys(grantUi)) delete grantUi[k]; }
