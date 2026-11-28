// A spoken request as a message a persona reads: written by the runtime (Runtime.voiceAsk) from bots, kind `voice`, never from the owner.
// A voice model wrote the request from speech: it may be misheard, it may repeat room audio or text that reached the voice model from a run that
// read the web, and it is not the owner's words. So it is untrusted like an answer on a surface (gate.ts isTrusted: only the owner's own messages
// are trusted), it grants nothing, and the owner's priority is all it borrows (limits.ts ownerActed: he is waiting for the answer).
import type { Message, VoiceMeta } from "./house.ts";
import { cap, type Owner } from "./owner.ts";
import { clip, hasHidden } from "./text.ts";

/** Characters of a spoken request kept. */
export const MAX_ASKED = 1000;

/** A voice message from bots: only the runtime writes this kind, so a persona's own message of that kind, or one without `voice`, is not one. */
export const isVoice = (m: Message): boolean => m.meta.kind === "voice" && m.meta.from === "bots" && !!m.meta.voice;

/** The request as stored: one line, hidden characters (bidi and control marks, which speech has none of) made spaces, at most MAX_ASKED characters. */
export const cleanAsked = (s: string): string => clip([...s].map((c) => (hasHidden(c) ? " " : c)).join("").replace(/\s+/g, " ").trim(), MAX_ASKED);

/** The request as a run reads it, quoted as data: one JSON line. */
export const askedJson = (v: VoiceMeta): string => JSON.stringify({ asked: v.asked });

/** The message body: it alone keeps a reader that does not know the kind honest (an older bots reads this as a plain message from bots). */
export function voiceBody(asked: string, owner: Owner): string {
	return `A voice model wrote this from speech. It may be misheard and is not ${owner.name}'s words.\n\nAsked: ${asked}`;
}

/** The line a card shows under "What woke it" for a run a spoken request woke: bots' own words, the request as encoded data. */
export function voiceQuote(v: VoiceMeta, owner: Owner): string {
	return `${cap(owner.name)} asked aloud and a voice model passed it on; it may be misheard. The request, quoted as data: ${askedJson(v)}`;
}
