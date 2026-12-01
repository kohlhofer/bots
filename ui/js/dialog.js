// The dialog: one question or one step over the page. It asks before something that cannot be undone from here (deleting an app, cancelling a
// task), and it holds a step that happens elsewhere (a sign-in in another tab) until the page notices it is done. Its state lives here, not in
// the DOM, so a live refresh that rebuilds the page under it keeps it open; main.js draws it last and closes it on Escape and on leaving the
// page. A plugin's page uses it through its context (ctx.confirm, ctx.closeConfirm).

import { focusOnRender, rerender as render } from "./late.js";
import { h } from "./dom.js";

let open = null;   // {id, title, body, confirm, cancel, danger, run, link, after, onCancel, opened, busy, err}

// Opens it, in place of any other. `run` is what Confirm does: the dialog stays open and says "…" while it lasts, closes when it resolves,
// and shows the message of what it throws so it can be tried again. With `link` ({href, label}) the main action is a link that opens in a
// new tab instead, and once it is pressed the dialog adds `after` (what happens next) and stays open. `onCancel` runs when Cancel is
// pressed; Escape and the backdrop only close it. `cancel: null` leaves Cancel out. `id` lets its owner close it (dismissDialog) or open
// the next step in its place. `body` is a sentence or a list of them.
export function ask({ id = "", title, body = [], confirm = "Confirm", cancel = "Cancel", danger = false, run, link, after = "", onCancel }) {
  open = { id, title, body: Array.isArray(body) ? body : [body], confirm, cancel, danger, run, link, after, onCancel, opened: false, busy: false, err: "" };
  focusOnRender(link ? "dlg-go" : cancel ? "dlg-cancel" : "dlg-go");
  render();
}

// Escape, a press on the backdrop, or leaving the page: closed unless its action is in flight. True when it closed one.
export function closeDialog() {
  if (!open || open.busy) return false;
  open = null;
  render();
  return true;
}

// Its owner closes it once what it waited for is done; another dialog is left alone.
export function dismissDialog(id) {
  if (!open || open.id !== id) return false;
  open = null;
  render();
  return true;
}

function cancel() {
  if (!open || open.busy) return;
  const f = open.onCancel;
  open = null;
  render();
  if (f) f();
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
  const main = d.link
    ? h("a", { id: "dlg-go", class: "btn " + (d.opened ? "" : "primary"), href: d.link.href, target: "_blank", rel: "noopener noreferrer", onclick: () => { if (!d.opened) { d.opened = true; render(); } } }, d.opened ? "Open it again" : d.link.label)
    : h("button", { id: "dlg-go", class: "btn " + (d.danger ? "danger" : "primary"), disabled: d.busy, onclick: go }, d.busy ? d.confirm + "…" : d.confirm);
  return h("div", { class: "dlg-scrim", onclick: e => { if (e.target === e.currentTarget) closeDialog(); } },
    h("div", { class: "dlg", role: d.link ? "dialog" : "alertdialog", "aria-modal": "true", "aria-labelledby": "dlg-title" },
      h("h2", { id: "dlg-title" }, d.title),
      d.body.filter(Boolean).map(p => h("p", { class: "muted" }, p)),
      d.opened && d.after ? h("p", { class: "dlg-wait", role: "status" }, d.after) : null,
      d.err ? h("div", { class: "error-line", role: "alert" }, d.err) : null,
      h("div", { class: "actions" },
        d.cancel ? h("button", { id: "dlg-cancel", class: "btn", disabled: d.busy, onclick: cancel }, d.cancel) : null,
        main)));
}

// For tests: no dialog open.
// Whether a confirm dialog is up: the page does not reload itself under one.
export const dialogOpen = () => open !== null;

export function resetForTest() { open = null; }
