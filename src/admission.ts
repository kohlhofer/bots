// Admission: which of a persona's inbox messages its holds let start a run, and which of them make the run's batch. Pure: the sweep
// asks `admit` whether the inbox raises an entry, and the run's start asks `selectBatch` for the batch, so the two read one set of rules
// (docs/runs.md, Pause; docs/runs.md, Failure mute).
import type { Message } from "./house.ts";
import { ownerActed } from "./limits.ts";
import { isUiAction } from "./surface.ts";
import { isRelay, isVoice } from "./voice-ask.ts";

/** What holds a persona back now. `paused`: a rate card, or the owner's Run now lifts it (false). `muted`: its failures muted it. */
export type HoldState = { owner: string; paused: boolean; muted: boolean };

/** What a muted persona still takes: the owner's own message, or what he did (a card's outcome, his answer on a surface, his spoken request), never an agent's request. */
export const ownersMessage = (m: Message, owner: string): boolean => m.meta.from === owner || (ownerActed(m) && !isRelay(m));

/** What a paused persona still takes: what the owner sent or already answered, an agent's spoken request among it. */
const pauseLets = (m: Message, owner: string): boolean => m.meta.from === owner || ownerActed(m);

/** The messages the holds let in: muted, only the owner's own; paused, only what the owner sent or acted on. Order is kept. */
export function admit(messages: readonly Message[], h: HoldState): Message[] {
	let out = [...messages];
	if (h.muted) out = out.filter((m) => ownersMessage(m, h.owner));
	if (h.paused) out = out.filter((m) => pauseLets(m, h.owner));
	return out;
}

/**
 * The batch a run takes from the messages kept for it, and how many of those it leaves waiting. A goal's first round is its message
 * alone. An answer on a surface is taken alone, and first: the run is untrusted, so an owner message typed right after pressing must
 * not join it and lose its trust. A spoken request is taken alone for the same reason: it is a voice model's transcript. Otherwise
 * what the holds let in, cut at `max` with what raised the entry first (what he acted on, then his own, then a task's message: a task
 * id sorts after every ulid), the batch itself in id order. `waiting` counts what a mute keeps out as gone, not waiting, as the prompt
 * always has.
 */
export function selectBatch(kept: readonly Message[], h: HoldState & { max: number; goal?: Message }): { batch: Message[]; waiting: number } {
	const rank = (m: Message) => (ownerActed(m) ? 0 : m.meta.from === h.owner ? 1 : m.meta.from === "bots" && m.meta.plugin ? 2 : 3);
	const ranked = [...kept].sort((a, b) => rank(a) - rank(b));
	const taken = h.muted ? ranked.filter((m) => ownersMessage(m, h.owner)) : ranked;
	const answer = taken.find(isUiAction) ?? taken.find(isVoice);
	const batch = h.goal ? [h.goal] : answer ? [answer] : admit(taken, h).slice(0, h.max).sort((a, b) => (a.meta.id < b.meta.id ? -1 : 1));
	return { batch, waiting: taken.length - batch.length };
}
