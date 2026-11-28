// What the apps tabs keep per app and per secret field, and the one place a secret field is emptied.

import { S } from "./state.js";

// What each app's row is doing, kept apart from the DOM (a live refresh rebuilds the page): open, confirm, pending, message.
export const connState = {};
export const connUi = key => connState[key] || (connState[key] = { open: false, more: false, slot: "", confirm: false, pending: false, msg: "", url: "" });
// The one password field of each slot, kept for as long as it is open: render() puts the same node back, so a refresh does not wipe what is typed.
export const secretFields = new Map();
export function clearSecretFields() {
  for (const el of secretFields.values()) el.value = "";
  secretFields.clear();
  for (const k of Object.keys(connState)) Object.assign(connState[k], { open: false, confirm: false, msg: "", url: "" });
}

// The same cheap checks as the server, before the field is emptied and anything is sent. Returns what is wrong, or "".
export function secretProblem(v) {
  if (!v) return "Type or paste the secret first.";
  if (/[\0-\x1f\x7f]/.test(v) || v !== v.trim()) return "The value has a control character or a space at either end. Nothing was sent.";
  if ((S.connInfo && S.connInfo.store === "file")) {
    if (new TextEncoder().encode(v).length > 65536) return "Too long for the secret store (64 KB at most). Nothing was sent.";
  } else if (new TextEncoder().encode(v).length > 1400) return "Too long for the Keychain store (about 1.4 KB at most). Nothing was sent.";
  return "";
}

// For tests: no app row open, no secret field kept.
export function resetForTest() {
  for (const k of Object.keys(connState)) delete connState[k];
  secretFields.clear();
}
