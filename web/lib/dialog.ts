// The dialog: one question or one step over the page. It asks before something that cannot be undone from here, and holds a step that
// happens elsewhere (a sign-in in another tab) until the page notices it is done. Its state lives here, so a refresh keeps it open; the shell
// draws it (web/ui/Dialog.tsx), and the controller closes it on Escape and on leaving the page. A plugin's page uses it through its context.
import { focusOnRender, rerender as render } from "./late.ts";
import type { Ask } from "./types.ts";

export type Open = { id: string; title: string; body: unknown[]; confirm: string; cancel: string | null; danger: boolean; run?: () => unknown; link?: { href: string; label: string }; after: string; onCancel?: () => unknown; opened: boolean; busy: boolean; err: string };
let open: Open | null = null;

/**
 * Opens it, in place of any other. `run` is what Confirm does: the dialog stays open and says "…" while it lasts, closes when it resolves,
 * and shows the message of what it throws. With `link` the main action opens a link in a new tab and, once pressed, the dialog adds `after`
 * and stays open. `onCancel` runs when Cancel is pressed; Escape and the backdrop only close it. `cancel: null` leaves Cancel out.
 */
export function ask(a: Ask) {
	open = { id: a.id ?? "", title: a.title, body: Array.isArray(a.body) ? a.body : [a.body ?? ""], confirm: a.confirm ?? "Confirm", cancel: a.cancel === undefined ? "Cancel" : a.cancel, danger: !!a.danger, run: a.run, link: a.link, after: a.after ?? "", onCancel: a.onCancel, opened: false, busy: false, err: "" };
	focusOnRender(open.link ? "dlg-go" : open.cancel ? "dlg-cancel" : "dlg-go");
	render();
}
/** Escape, a press on the backdrop, or leaving the page: closed unless its action is in flight. True when it closed one. */
export function closeDialog() {
	if (!open || open.busy) return false;
	open = null;
	render();
	return true;
}
/** Its owner closes it once what it waited for is done; another dialog is left alone. */
export function dismissDialog(id: string) {
	if (!open || open.id !== id) return false;
	open = null;
	render();
	return true;
}
export function cancelDialog() {
	if (!open || open.busy) return;
	const f = open.onCancel;
	open = null;
	render();
	if (f) f();
}
export async function confirmDialog() {
	if (!open || open.busy) return;
	const d = open;
	d.busy = true;
	d.err = "";
	render();
	try {
		if (d.run) await d.run();
		if (open === d) open = null;
	} catch (e) {
		d.busy = false;
		d.err = e && (e as Error).message ? (e as Error).message : String(e);
	}
	render();
}
/** The link's first press: the dialog says what happens next and stays. */
export function linkOpened() { if (open && !open.opened) { open.opened = true; render(); } }
export const currentDialog = () => open;
/** Whether a dialog is up: the page does not reload itself under one. */
export const dialogOpen = () => open !== null;
export function resetForTest() { open = null; }
