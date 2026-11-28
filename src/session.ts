// Continuous sessions, the pure parts: how big a conversation's context is, and the notes a run's input carries about
// what changed outside the conversation since its last run.
import type { Message } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { ContextView, EntryRecord } from "@earendil-works/pi-durable";
import { STOPPED_BY_ALEX } from "./records.ts";
import { quote } from "./text.ts";
import { cap, type Owner } from "./owner.ts";

/**
 * The size of the context's next request, as pi-durable's estimateContext (not exported) measures it: the usage of the
 * newest assistant message after the head marker, plus estimates of the messages after it, times `ratio` (the run's
 * calibration, src/clear.ts: the estimate undercounts dense JSON); without one, estimates of every message.
 */
export function contextTokens(view: Pick<ContextView, "head" | "entries" | "contributions" | "messages">, ratio = 1): number {
	let measured: Message | undefined;
	const after = view.head?.id ?? Number.NEGATIVE_INFINITY;
	for (let i = view.entries.length - 1; i >= 0 && measured === undefined; i--) {
		if (view.entries[i].id <= after) continue;
		measured = view.contributions[i]?.findLast((m) => m.role === "assistant" && calculateContextTokens(m.usage) > 0);
	}
	const from = measured === undefined ? 0 : view.messages.lastIndexOf(measured) + 1;
	let tail = 0;
	for (const m of view.messages.slice(from)) tail += estimateMessageTokens(m);
	return (measured?.role === "assistant" ? calculateContextTokens(measured.usage) : 0) + Math.round(ratio * tail);
}

/** What the last run left the conversation knowing: set when it was reported. */
export type Known = { memoryHash?: string; schedulesHash?: string; skillsHash?: string; aboutHash?: string; unfinished?: string };

/** The notes for a run's input: the last run did not finish; memory.md or the schedules changed outside the conversation. */
export function sessionNotes(
	owner: Owner,
	known: Known,
	now: { memoryHash: string; memory: string; schedulesHash: string; schedules: string; skillsHash?: string; skills?: string; aboutHash?: string; about?: string },
): string[] {
	const notes: string[] = [];
	// A run the owner stopped is not work left over: he decides whether it goes on.
	if (known.unfinished === STOPPED_BY_ALEX) notes.push(`${cap(owner.name)} stopped your last run. Do not pick up what it was doing unless ${owner.name} asks.`);
	else if (known.unfinished) notes.push(`Your last run did not finish (${known.unfinished}). What it did is above; anything it did not get to is still undone.`);
	if (known.memoryHash !== undefined && known.memoryHash !== now.memoryHash)
		notes.push(`memory.md was changed outside this conversation. It now reads, quoted with \`> \`:\n\n${quote(now.memory.trim() || "(empty)")}`);
	if (known.schedulesHash !== undefined && known.schedulesHash !== now.schedulesHash)
		notes.push(`Your schedules changed outside this conversation. They now are:\n\n${now.schedules.replace(/^## Your schedules\n\n/, "")}`);
	if (known.skillsHash !== undefined && now.skillsHash !== undefined && known.skillsHash !== now.skillsHash)
		notes.push(`Your skills changed outside this conversation. They now are:\n\n${(now.skills ?? "").replace(/^## Your skills\n\n/, "")}`);
	if (known.aboutHash !== undefined && now.aboutHash !== undefined && known.aboutHash !== now.aboutHash)
		notes.push(`The profile About ${owner.name} changed outside this conversation. It now reads, quoted with \`> \`:\n\n${now.about ?? "(empty)"}`);
	return notes;
}

/** How many saves a run made: bots_remember lines, bots_rewrite_memory rewrites and bots_skill_save saves that went through. */
export function savedNotes(entries: readonly EntryRecord[]): number {
	let n = 0;
	for (const e of entries)
		for (const m of e.model ?? []) {
			if (m.role !== "toolResult" || m.isError) continue;
			const text = m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
			if (
				(m.toolName === "bots_remember" && text.startsWith("Saved to memory")) || (m.toolName === "bots_rewrite_memory" && text.startsWith("Memory replaced")) ||
				(m.toolName === "bots_skill_save" && text.startsWith("Saved skill"))
			)
				n++;
		}
	return n;
}
