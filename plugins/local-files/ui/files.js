import { confirm, h, useApi, useCall, useState } from "/ui/app/sdk-v1.js";

export const sdk = 1;

export default function LocalFiles() {
  const read = useApi("grants");
  const call = useCall();
  const [scope, setScope] = useState("");
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (read.error || !read.data) return h("p", { className: "muted" }, read.error || "Loading local files…");
  const { bots, grants, history, local } = read.data;
  const who = id => id === null ? "All bots" : bots.find(b => b.id === id)?.name || id;
  async function change(body) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await call("grants", { body });
      if (body.action === "grant") setPath("");
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  function grant() {
    const all = scope === "*";
    const run = () => change({ action: "grant", path, persona: all ? null : scope, confirmAll: all });
    if (!all) return run();
    confirm({
      id: "local-grant", title: "Share with all bots?",
      body: "Every current and future bot, including Admin, will be able to read " + path + ".",
      confirm: "Share with all bots", cancel: "Cancel", run,
    });
  }

  const row = g => h("li", { className: "lf-row", key: g.id },
    h("div", null, h("strong", null, who(g.persona)), h("code", null, g.path)),
    local && h("button", { className: "btn", disabled: busy, onClick: () => change({ action: "revoke", id: g.id }) }, "Revoke"));

  return h("div", { className: "lf-page" },
    h("p", null, "Share a text file with one bot or all bots. Bots can read it during scheduled runs too. Helpers get no access."),
    h("p", { className: "muted" }, "Some editors replace a file when saving. If access stops, revoke the old grant and grant the saved file again."),
    local ? h("div", { className: "lf-form" },
      h("label", null, "Share with", h("select", { value: scope, onChange: e => setScope(e.target.value) },
        h("option", { value: "" }, "Choose a bot…"),
        ...bots.map(b => h("option", { key: b.id, value: b.id }, b.name + " (" + b.id + ")")),
        h("option", { value: "*" }, "All current and future bots"))),
      h("label", { className: "lf-path" }, "File path", h("input", { value: path, placeholder: "~/Documents/notes.txt", autoComplete: "off", spellCheck: false, onChange: e => setPath(e.target.value) })),
      h("button", { className: "btn primary", disabled: busy || !scope || !path.trim(), onClick: grant }, "Grant read access"))
      : h("p", { className: "muted" }, "View only. Change access on an owner device."),
    error && h("p", { role: "alert" }, error),
    h("h3", { className: "about-h" }, "Current access"),
    grants.length ? h("ul", null, ...grants.map(row)) : h("p", { className: "muted" }, "No files shared yet."),
    history.length > 0 && h("details", null, h("summary", null, "Recent changes"),
      h("ol", null, ...history.map((g, i) => h("li", { key: i },
        new Date(g.at).toLocaleString(), " · ", g.action === "grant" ? "Granted" : "Revoked", " · ", who(g.persona), h("code", null, g.path))))));
}
