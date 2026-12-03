// What other pages share with the chat: the reply being written (Home's Reply opens the chat with it) and the message the chat opens at.
import { draft } from "../state/ui.ts";
import { toBottom } from "./router.ts";
import { firstLine } from "./status.ts";
import type { Message } from "./types.ts";

export type Reply = { persona: string; thread: string | null; preview: string };
export let reply: Reply | null = null;
export function setReply(r: Reply | null) { reply = r; }
export function replyTo(m: Message) {
	reply = { persona: m.from, thread: m.thread ?? null, preview: firstLine(m.body) };
	draft[m.from] = draft[m.from] || "";
	location.hash = "#/p/" + encodeURIComponent(m.from);
}
let scrollTarget: string | null = null;
export function scrollToMessage(id: string) { scrollTarget = id; }
/** Taken once, by the page after it draws the chat. */
export function takeScrollTarget() { const id = scrollTarget; scrollTarget = null; return id; }
export function keepReplyFor(id: string) { if (reply && reply.persona !== id) reply = null; }
export function focusComposer() {
	const ta = document.querySelector(".composer-dock textarea") as HTMLTextAreaElement | null;
	if (ta) { ta.focus(); toBottom(); }
}
/** For tests: no reply open. */
export function resetForTest() { reply = null; scrollTarget = null; }
