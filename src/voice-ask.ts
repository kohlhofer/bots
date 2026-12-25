// A spoken request as a message a persona reads: written by the runtime (Runtime.voiceAsk) from bots, kind `voice` (an agent's, kind `relay`), never from the owner.
// A voice model wrote the request from speech: it may be misheard, it may repeat room audio or text that reached the voice model from a run that
// read the web, and it is not the owner's words. So it is untrusted like an answer on a surface (gate.ts isTrusted: only the owner's own messages
// are trusted), it grants nothing, and the owner's priority is all it borrows (limits.ts ownerActed: he is waiting for the answer).
import type { Message, VoiceMeta } from "./house.ts";
import { cap, type Owner } from "./owner.ts";
import { clip, hasHidden } from "./text.ts";

/** Characters of a spoken request kept. */
export const MAX_ASKED = 1000;
/** Characters of an agent's request kept: an agent writes, and a request may carry a plan or an error to look at. */
export const MAX_AGENT_ASKED = 16000;

/**
 * The kind a request an agent passed on over MCP is written as (plugins/mcp-server, ServiceEnv.relay with `agent`): its own, `relay`.
 * 0.7.12 was the first release to read it; relays written before as kind `voice` with `voice.agent` are still read as relays (`isRelay`).
 */
export const RELAY_KIND = "relay";

/**
 * A spoken or relayed request from bots: only the runtime writes these kinds, so a persona's own message of one, or one without `voice`, is
 * not one. A `relay` without `voice.agent` (a name that did not check) is not one either: it reads as a plain message from bots.
 */
export const isVoice = (m: Message): boolean => m.meta.from === "bots" && !!m.meta.voice && (m.meta.kind === "voice" || (m.meta.kind === "relay" && !!m.meta.voice.agent));

/** A request an agent passed on over MCP: kind `relay`, or kind `voice` with `voice.agent` as written before 0.7.13. */
export const isRelay = (m: Message): boolean => isVoice(m) && !!m.meta.voice!.agent;

/** The request as stored: one line, hidden characters (bidi and control marks, which speech has none of) made spaces, at most MAX_ASKED characters. */
export const cleanAsked = (s: string): string => clip([...s].map((c) => (hasHidden(c) ? " " : c)).join("").replace(/\s+/g, " ").trim(), MAX_ASKED);

/** An agent's request as stored: its lines kept (it is written, not heard), hidden characters but newline and tab made spaces, at most MAX_AGENT_ASKED characters. */
export const cleanAgentAsked = (s: string): string =>
	clip(
		[...s.replace(/\r\n?/g, "\n")]
			.map((c) => (c !== "\n" && c !== "\t" && hasHidden(c) ? " " : c))
			.join("")
			.trim(),
		MAX_AGENT_ASKED,
	);

/** What a relayed request is called in a sentence: one an agent passed on over MCP, or one that came in through a channel the owner paired. */
export const relayedAs = (v: { agent?: string; channel?: true }): string => (v.channel ? `a request that came in through ${v.agent}` : `a request ${v.agent} passed on over MCP`);

/** The request as a run reads it, quoted as data: one JSON line. */
export const askedJson = (v: VoiceMeta): string => JSON.stringify({ asked: v.asked });

/** The message body: it alone keeps a reader that does not know the kind honest (an older bots reads this as a plain message from bots). */
export function voiceBody(asked: string, owner: Owner, agent?: string, channel = false): string {
	if (agent && channel) return `This came in through ${agent}, from the account ${owner.name} paired with bots. bots cannot check who wrote it, so it does not count as ${owner.name}'s own words.\n\nAsked: ${asked}`;
	if (agent) return `${agent}, an agent ${owner.name} connected to bots over MCP, passed this on. It is not ${owner.name}'s own words.\n\nAsked: ${asked}`;
	return `A voice model wrote this from speech. It may be misheard and is not ${owner.name}'s words.\n\nAsked: ${asked}`;
}

/** The line a card shows under "What woke it" for a run a spoken request woke: bots' own words, the request as encoded data. */
export function voiceQuote(v: VoiceMeta, owner: Owner): string {
	if (v.agent && v.channel) return `A request came in through ${v.agent}, from the account ${owner.name} paired; bots cannot check who wrote it, so it does not count as ${owner.name}'s own words. The request, quoted as data: ${JSON.stringify({ asked: clip(v.asked, MAX_ASKED) })}`;
	if (v.agent) return `${v.agent}, an agent ${owner.name} connected over MCP, passed on a request; it is not ${owner.name}'s own words. The request, quoted as data: ${JSON.stringify({ asked: clip(v.asked, MAX_ASKED) })}`;
	return `${cap(owner.name)} asked aloud and a voice model passed it on; it may be misheard. The request, quoted as data: ${askedJson(v)}`;
}
