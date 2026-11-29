// The confirm dialog: one question over the page, asked before something that cannot be undone from here (deleting an app, cancelling a task).
// Its state lives here, not in the DOM, so a live refresh that rebuilds the page under it keeps it open; main.js draws it last and closes it on
// Escape and on leaving the page. A plugin's page asks through its context (ctx.confirm).

import { focusOnRender, rerender as render } from "./late.js";
import { h } from "./dom.js";

let open = null;   // {title, body, confirm, cancel, danger, run, busy, err}

// Asks first. `run` is what Confirm does: the dialog stays open and says "…" while it lasts, closes when it resolves, and shows the
// message of what it throws so it can be tried again. `body` is a sentence or a list of them.
export function ask({ title, body = [], confirm = "Confirm", cancel = "Cancel", danger = false, run }) {
  open = { title, body: Array.isArray(body) ? body : [body], confirm, cancel, danger, run, busy: false, err: "" };
  focusOnRender("dlg-cancel");
  render();
}

// Escape, a press on the backdrop, or leaving the page: closed unless its action is in flight. True when it closed one.
export function closeDialog() {
  if (!open || open.busy) return false;
  open = null;
  render();
  return true;
}

async function go() {
  if (!open || open.busy) return;
  const d = open;
  d.busy = true; d.err = "";
  render();
  try {
    if (d.run) await d.run();
    if (open === d) open = null;
  } catch (e) {
    d.busy = false;
    d.err = e && e.message ? e.message : String(e);
  }
  render();
}

export function dialogView() {
  if (!open) return null;
  const d = open;
  return h("div", { class: "dlg-scrim", onclick: e => { if (e.target === e.currentTarget) closeDialog(); } },
    h("div", { class: "dlg", role: "alertdialog", "aria-modal": "true", "aria-labelledby": "dlg-title" },
      h("h2", { id: "dlg-title" }, d.title),
      d.body.filter(Boolean).map(p => h("p", { class: "muted" }, p)),
      d.err ? h("div", { class: "error-line", role: "alert" }, d.err) : null,
      h("div", { class: "actions" },
        h("button", { id: "dlg-cancel", class: "btn", disabled: d.busy, onclick: closeDialog }, d.cancel),
        h("button", { id: "dlg-go", class: "btn " + (d.danger ? "danger" : "primary"), disabled: d.busy, onclick: go }, d.busy ? d.confirm + "…" : d.confirm))));
}

// For tests: no dialog open.
// Whether a confirm dialog is up: the page does not reload itself under one.
export const dialogOpen = () => open !== null;

export function resetForTest() { open = null; }
