// What the apps tabs and Setup keep per app, and the one place a secret field is emptied: on pagehide, on leaving the MCP & APIs tab, and
// on Forget token. A secret lives only in its input node until it is sent; it is never in React state, a draft or storage.
import { S } from "../data/cache.ts";
import type { ConnUi } from "../apps/model.ts";

/** What each app's row is doing: open, confirm, pending, message. */
export const connState: Record<string, ConnUi> = {};
/** The one password field of each slot, kept for as long as it is open, so a refresh does not wipe what is typed. */
export const secretFields = new Map<string, HTMLInputElement>();
export function clearSecretFields() {
	for (const el of secretFields.values()) el.value = "";
	secretFields.clear();
	for (const k of Object.keys(connState)) Object.assign(connState[k], { open: false, confirm: false, msg: "", url: "" });
}
/** The same cheap checks as the server, before the field is emptied and anything is sent: what is wrong, or "". */
export function secretProblem(v: string): string {
	if (!v) return "Type or paste the secret first.";
	if (/[\0-\x1f\x7f]/.test(v) || v !== v.trim()) return "The value has a control character or a space at either end. Nothing was sent.";
	if (S.connInfo && S.connInfo.store === "file") {
		if (new TextEncoder().encode(v).length > 65536) return "Too long for the secret store (64 KB at most). Nothing was sent.";
	} else if (new TextEncoder().encode(v).length > 1400) return "Too long for the Keychain store (about 1.4 KB at most). Nothing was sent.";
	return "";
}
/** For tests: no app row open, no secret field kept. */
export function resetForTest() {
	for (const k of Object.keys(connState)) delete connState[k];
	secretFields.clear();
}
