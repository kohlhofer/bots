// The Agents tab of Settings, written with the page SDK (docs/plugins.md, Pages written with the SDK): which other agents (Claude Code, any MCP
// client) may ask the bots for things, each with a token of its own. Letting one in shows its token once, with the address and the command that
// connects Claude Code; Revoke shuts it out at its next request. A plugin page placed in Settings: the tab draws its card and title, so it has
// no bar. What it shows comes from the plugin's own route, clients.
import { confirm, h, plural, Time, useApi, useCall, useState } from "/ui/app/sdk-v1.js";

export const sdk = 1;

/** The address an agent on another computer uses is this page's own origin; on this Mac, 127.0.0.1 works too. */
export const urlOf = (endpoint, origin) => `${origin}${endpoint}`;
export const claudeCommand = (url, token) => `claude mcp add --transport http bots ${url} --header "Authorization: Bearer ${token}"`;

export default function Agents() {
  const read = useApi("clients");
  const call = useCall();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [addError, setAddError] = useState("");
  const [made, setMade] = useState(null);   // {client, token, url} right after letting one in: the only time the token is shown
  const [copied, setCopied] = useState("");

  async function add() {
    const n = name.trim();
    if (!n || busy) return;
    setBusy(true);
    setAddError("");
    try {
      const r = await call("clients", { body: { name: n } });
      setMade({ client: r.client, token: r.token, url: urlOf(r.endpoint, location.origin) });
      setName("");
    } catch (e) { setAddError(e.message); }
    setBusy(false);
  }

  const revoke = c => confirm({
    id: "agent-revoke",
    title: `Revoke ${c.name}?`,
    body: `${c.name} can no longer reach your bots: its next request is refused. What it already asked stays in the chats.`,
    confirm: "Revoke",
    cancel: "Keep",
    danger: true,
    run: async () => {
      await call(`clients/${encodeURIComponent(c.id)}/revoke`, { body: {} });
      if (made && made.client.id === c.id) setMade(null);
    },
  });

  async function copy(what, text) {
    try { await navigator.clipboard.writeText(text); setCopied(what); }
    catch { setCopied(""); }
  }

  const copyRow = (what, label, value) => h("div", { className: "ag-copy" },
    h("div", { className: "ag-copy-label" }, label),
    h("div", { className: "ag-copy-row" },
      h("code", { className: "ag-code" }, value),
      h("button", { className: "btn", onClick: () => copy(what, value) }, copied === what ? "Copied" : "Copy")));

  const madeView = () => h("section", { className: "ag-made", role: "status" },
    h("h3", { className: "about-h" }, `${made.client.name} is let in`),
    h("p", { className: "muted" }, "This is the only time the token is shown. Put it in the agent's MCP settings now; if it is lost, revoke this agent and let it in again."),
    copyRow("command", "For Claude Code, run this in a terminal:", claudeCommand(made.url, made.token)),
    copyRow("url", "Or, for another MCP client, the address (Streamable HTTP):", made.url),
    copyRow("token", "and the token, sent as Authorization: Bearer:", made.token),
    h("div", { className: "actions" }, h("button", { className: "btn primary", onClick: () => { setMade(null); setCopied(""); } }, "Done")));

  const addView = () => h("section", { className: "ag-add" },
    h("h3", { className: "about-h" }, "Let an agent in"),
    h("p", { className: "muted" }, "Its name is how the bots and your chats call it."),
    h("div", { className: "actions" },
      h("input", {
        type: "text", className: "app-in ag-name", placeholder: "Claude Code", value: name, maxLength: 40, "aria-label": "The agent's name",
        "data-key": "mcp-server:name", autoComplete: "off", spellCheck: false,
        onChange: e => { setName(e.target.value); setAddError(""); },
        onKeyDown: e => { if (e.key === "Enter") add(); },
      }),
      h("button", { className: "btn primary", disabled: busy, onClick: add }, busy ? "Letting in…" : "Let in")),
    addError ? h("div", { className: "error-line", role: "alert" }, addError) : null);

  const listView = (clients, can) => (!clients.length
    ? h("div", { className: "empty" }, "No agent is let in yet.")
    : h("ul", { className: "ag-list" }, clients.map(c =>
      h("li", { key: c.id, className: "ag-row" },
        h("div", { className: "ag-who" },
          h("div", { className: "ag-name-line" }, c.name),
          h("div", { className: "faint" },
            "Let in ", h(Time, { at: c.created }),
            c.last_used ? [" · last seen ", h(Time, { key: "t", at: c.last_used })] : " · not used yet",
            ` · ${plural(c.requests, "request")}`)),
        can ? h("button", { className: "btn danger", onClick: () => revoke(c) }, "Revoke") : null))));

  let body;
  if (read.error) body = h("div", { className: "error-line" }, read.error);
  else if (!read.ready) body = h("div", { className: "muted" }, "Loading…");
  else body = [
    h("p", { key: "intro", className: "ag-intro" },
      "Another agent, such as Claude Code, can ask your bots for things and read their answers over MCP. What it asks is its request, not yours: the bots say so, and a step that needs your OK waits on Approvals as it does for any request that is not yours."),
    made ? h("div", { key: "made" }, madeView()) : null,
    h("div", { key: "list" }, listView(read.data.clients, read.data.can !== false)),
    h("div", { key: "add" }, read.data.can === false
      ? h("p", { className: "muted" }, "Agents are let in and revoked on the computer bots runs on, or from your own devices through Tailscale Serve: http://127.0.0.1:" + read.data.port + "/#/settings")
      : addView()),
  ];
  return h("div", { className: "ag-page" }, body);
}
