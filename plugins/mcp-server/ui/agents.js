// The Agents tab of Settings: which other agents (Claude Code, any MCP client) may ask the bots for things, each with a token of its own. Letting
// one in shows its token once, with the address and the command that connects Claude Code; Revoke shuts it out at its next request. A plugin page
// placed in Settings (docs/plugins.md): the tab draws its card and title, so it has no bar; it imports nothing of the core and draws with the
// context it is handed.

let C = null;
const h = (...a) => C.h(...a);
const api = (path, opts) => C.api(path, opts);
function rerender() { if (C) C.rerender(); }

const fresh = () => ({
  clients: null,   // [{id, name, created, last_used, requests}]
  endpoint: "",
  error: "",
  name: "",
  busy: false,
  addError: "",
  made: null,      // {client, token, url} right after letting one in: the only time the token is shown
  copied: "",
});
export const S = fresh();
export function resetForTest() { Object.assign(S, fresh()); }

export function view(ctx) {
  C = ctx;
  return h("div", { class: "ag-page" }, body());
}

export async function load(ctx) {
  C = ctx;
  try {
    const r = await api("clients");
    S.clients = r.clients;
    S.endpoint = r.endpoint;
    S.error = "";
  } catch (e) { S.error = e.message; }
  rerender();
}

/** The address an agent on another computer uses is this page's own origin; on this Mac, 127.0.0.1 works too. */
export const urlOf = (endpoint, origin) => `${origin}${endpoint}`;
export const claudeCommand = (url, token) => `claude mcp add --transport http bots ${url} --header "Authorization: Bearer ${token}"`;

async function add() {
  const name = S.name.trim();
  if (!name || S.busy) return;
  S.busy = true; S.addError = ""; rerender();
  try {
    const r = await api("clients", { method: "POST", body: JSON.stringify({ name }) });
    S.made = { client: r.client, token: r.token, url: urlOf(r.endpoint, location.origin) };
    S.name = "";
    await load(C);
  } catch (e) { S.addError = e.message; }
  S.busy = false;
  rerender();
}

function revoke(c) {
  C.confirm({
    id: "agent-revoke",
    title: `Revoke ${c.name}?`,
    body: `${c.name} can no longer reach your bots: its next request is refused. What it already asked stays in the chats.`,
    confirm: "Revoke",
    cancel: "Keep",
    danger: true,
    run: async () => {
      await api(`clients/${encodeURIComponent(c.id)}/revoke`, { method: "POST", body: "{}" });
      if (S.made && S.made.client.id === c.id) S.made = null;
      await load(C);
    },
  });
}

async function copy(what, text) {
  try { await navigator.clipboard.writeText(text); S.copied = what; }
  catch { S.copied = ""; }
  rerender();
}

function copyRow(what, label, value) {
  return h("div", { class: "ag-copy" },
    h("div", { class: "ag-copy-label" }, label),
    h("div", { class: "ag-copy-row" },
      h("code", { class: "ag-code" }, value),
      h("button", { class: "btn", onclick: () => copy(what, value) }, S.copied === what ? "Copied" : "Copy")));
}

function madeView() {
  const m = S.made;
  return h("section", { class: "ag-made", role: "status" },
    h("h3", { class: "about-h" }, `${m.client.name} is let in`),
    h("p", { class: "muted" }, "This is the only time the token is shown. Put it in the agent's MCP settings now; if it is lost, revoke this agent and let it in again."),
    copyRow("command", "For Claude Code, run this in a terminal:", claudeCommand(m.url, m.token)),
    copyRow("url", "Or, for another MCP client, the address (Streamable HTTP):", m.url),
    copyRow("token", "and the token, sent as Authorization: Bearer:", m.token),
    h("div", { class: "actions" }, h("button", { class: "btn primary", onclick: () => { S.made = null; S.copied = ""; rerender(); } }, "Done")));
}

function addView() {
  const input = h("input", {
    type: "text", class: "app-in ag-name", placeholder: "Claude Code", value: S.name, maxlength: 40, "aria-label": "The agent's name",
    "data-key": "mcp-server:name", autocomplete: "off", spellcheck: "false",
    oninput: (e) => { S.name = e.target.value; S.addError = ""; },
    onkeydown: (e) => { if (e.key === "Enter") add(); },
  });
  return h("section", { class: "ag-add" },
    h("h3", { class: "about-h" }, "Let an agent in"),
    h("p", { class: "muted" }, "Its name is how the bots and your chats call it."),
    h("div", { class: "actions" }, input, h("button", { class: "btn primary", disabled: S.busy, onclick: add }, S.busy ? "Letting in…" : "Let in")),
    S.addError ? h("div", { class: "error-line", role: "alert" }, S.addError) : null);
}

function listView() {
  if (!S.clients.length) return h("div", { class: "empty" }, "No agent is let in yet.");
  return h("ul", { class: "ag-list" }, S.clients.map((c) =>
    h("li", { class: "ag-row" },
      h("div", { class: "ag-who" },
        h("div", { class: "ag-name-line" }, c.name),
        h("div", { class: "faint" },
          "Let in ", C.time(c.created),
          c.last_used ? [" · last seen ", C.time(c.last_used)] : " · not used yet",
          ` · ${C.plural(c.requests, "request")}`)),
      h("button", { class: "btn danger", onclick: () => revoke(c) }, "Revoke"))));
}

function body() {
  if (S.error) return h("div", { class: "error-line" }, S.error);
  if (!S.clients) return h("div", { class: "muted" }, "Loading…");
  return [
    h("p", { class: "ag-intro" },
      "Another agent, such as Claude Code, can ask your bots for things and read their answers over MCP. What it asks is its request, not yours: the bots say so, and a step that needs your OK waits on Approvals as it does for any request that is not yours."),
    S.made ? madeView() : null,
    listView(),
    addView(),
  ];
}
