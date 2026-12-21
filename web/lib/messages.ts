// Sending a message, and passing one on that the hop limit turned around.
import { S } from "../data/cache.ts";
import { soon } from "../data/server.ts";
import { rerender as render } from "./late.ts";
import { api } from "./net.ts";
import { isPersona, who } from "./people.ts";
import { route } from "./router.ts";
import type { Message } from "./types.ts";

/** Sends it and puts it at the top of the messages at once; the refresh brings the server's own list. */
export async function sendTo(to: string, text: string, thread: string | null, attachments?: string[], mode?: string) {
	const out = await api("/api/messages", { method: "POST", body: JSON.stringify({ to, text, mode, thread: thread || undefined, attachments: attachments && attachments.length ? attachments : undefined }) });
	if (out.warning) alert(out.warning);
	S.messages = [out, ...S.messages];
	soon("messages", "status", "personas");
	return out;
}

/** Ids being passed on: a draw mid-request keeps the button as it is. */
export const passing = new Set<string>();
/** Passed on from Home: stays there as "Passed on to …" until the owner leaves. */
export const passedHere = new Set<string>();
export async function passOn(m: Message) {
	passing.add(m.id);
	render();
	try {
		const out = await api("/api/messages/" + encodeURIComponent(m.id) + "/pass", { method: "POST" });
		S.messages = S.messages.map((x: Message) => (x.id === m.id ? { ...x, passed_on: new Date().toISOString(), done: true } : x));
		m.passed_on = true;
		m.done = true;
		if (route().view === "home") passedHere.add(m.id);
		if (out.warning) alert(out.warning);
	} catch (err) {
		alert((err as Error).message);
	} finally {
		passing.delete(m.id);
	}
	soon("messages", "personas", "status");
	render();
}
/** Whether a turned-around message can be passed on: not yet, and its persona is still here. */
export const canPass = (m: Message) => !!m.rerouted_from && !m.passed_on && isPersona(m.rerouted_from);
/** Why a message the hop limit turned around is with the owner, in the same words on Home, in the chat and in Activity. */
export function hopLine(m: Message): string | null {
	if (!m.rerouted_from) return null;
	const to = who(m.rerouted_from);
	if (m.passed_on) return "Passed on to " + to;
	return "Meant for " + to + ", stopped at the hop limit" + (isPersona(m.rerouted_from) ? "" : "; " + to + " is gone");
}

/** For tests: no pass in flight and none shown on Home. */
export function resetForTest() { passing.clear(); passedHere.clear(); }
