// Sending a message and passing one on after the hop limit.

import { rerender as render } from "./late.js";
import { S } from "./state.js";
import { h } from "./dom.js";
import { route } from "./router.js";
import { api } from "./net.js";
import { who } from "./people.js";
import { soon } from "./data.js";

export async function sendTo(to, text, thread, attachments) {
  const out = await api("/api/messages", { method: "POST", body: JSON.stringify({ to, text, thread: thread || undefined, attachments: attachments && attachments.length ? attachments : undefined }) });
  if (out.warning) alert(out.warning);
  S.messages.unshift(out);
  soon("messages", "status", "personas");
  return out;
}

const passing = new Set();  // ids being passed on: a render mid-request keeps the button as it is
export const passedHere = new Set();  // passed on from home: stays there as "Passed on to …" until he leaves
async function passOn(m) {
  passing.add(m.id);
  render();
  try {
    const out = await api("/api/messages/" + encodeURIComponent(m.id) + "/pass", { method: "POST" });
    m.passed_on = new Date().toISOString(); m.done = true;
    if (route().view === "home") passedHere.add(m.id);
    if (out.warning) alert(out.warning);
  } catch (err) { alert(err.message); }
  finally { passing.delete(m.id); }
  soon("messages", "personas", "status");
  render();
}
const knownPersona = id => S.personas.some(p => p.id === id) || id in S.errors;
export const passButton = m => m.rerouted_from && !m.passed_on && knownPersona(m.rerouted_from)
  ? h("button", { class: "link", disabled: passing.has(m.id), onclick: () => passOn(m) }, passing.has(m.id) ? "Passing on…" : "Pass it on to " + who(m.rerouted_from)) : null;
// Why a message the hop limit turned around is with Alex, in the same words on home and in the chat.
export function hopLine(m) {
  if (!m.rerouted_from) return null;
  const to = who(m.rerouted_from);
  if (m.passed_on) return "Passed on to " + to;
  return "Meant for " + to + ", stopped at the hop limit" + (knownPersona(m.rerouted_from) ? "" : "; " + to + " is gone");
}

// For tests: no pass in flight and none shown on home.
export function resetForTest() { passing.clear(); passedHere.clear(); }
