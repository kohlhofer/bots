// The stall guard for continuations: a goal's rounds and a chain of Continue cards. No model call, no clock: after each round
// the runtime hands in what the round did (successful tool calls, the errors it met), and the state says whether the chain
// has stopped making progress. Two continuation rounds in a row with no successful tool call, or one error (by its
// signature, as the weekly review groups them) in three rounds, is a stall. The state lives on the goal or the card, so a
// restart reads it back.
import type { EntryRecord } from "@earendil-works/pi-durable";
import { errorSignature } from "./learn.ts";
import { escapeControls } from "./text.ts";

/** Continuation rounds in a row with no successful tool call that make a stall. */
export const STALL_IDLE_ROUNDS = 2;
/** Rounds one error signature may come back in before it is a stall. */
export const STALL_SAME_ERROR = 3;
/** Signatures kept per chain; the oldest goes first. */
const MAX_SIGNATURES = 20;

/** `idle`: continuation rounds in a row with no successful tool call. `errors`: signature → rounds it came up in. */
export type Stall = { idle: number; errors: Record<string, number> };
/** What one round did: its successful tool calls, and the signatures of the errors it met, each once. */
export type RoundProgress = { ok: number; errors: string[] };

/** A round's progress from its entries: tool results that are no error count, and each error (the run's own too) by its signature. */
export function roundProgress(entries: readonly EntryRecord[], runError?: string | null): RoundProgress {
	let ok = 0;
	const sigs = new Set<string>();
	const add = (text: string) => {
		const s = errorSignature(text);
		if (s) sigs.add(s);
	};
	for (const e of entries)
		for (const m of e.model ?? []) {
			if (m.role !== "toolResult") continue;
			if (m.isError !== true) {
				ok++;
				continue;
			}
			add(
				m.content
					.filter((c) => c.type === "text")
					.map((c) => (c as { text: string }).text)
					.join(" "),
			);
		}
	if (runError) add(runError);
	return { ok, errors: [...sigs] };
}

/** The state after one more round. Only a continuation (not the first round) counts toward `idle`; errors count in every round. */
export function stepStall(prev: Stall | undefined, p: RoundProgress, continuation: boolean): Stall {
	const errors = { ...(prev?.errors ?? {}) };
	for (const s of p.errors) {
		const n = (errors[s] ?? 0) + 1;
		delete errors[s];
		errors[s] = n;
	}
	const keys = Object.keys(errors);
	for (const k of keys.slice(0, Math.max(0, keys.length - MAX_SIGNATURES))) delete errors[k];
	const idle = p.ok > 0 ? 0 : continuation ? (prev?.idle ?? 0) + 1 : (prev?.idle ?? 0);
	return { idle, errors };
}

/** Why the chain has stalled, in words, or undefined while it has not. */
export function stalledWhy(s: Stall | undefined): string | undefined {
	if (!s) return undefined;
	if (s.idle >= STALL_IDLE_ROUNDS) return `${s.idle} rounds in a row made no successful tool call`;
	const same = Object.entries(s.errors).find(([, n]) => n >= STALL_SAME_ERROR);
	if (same) return `the same error came back in ${same[1]} rounds: “${escapeControls(same[0])}”`;
	return undefined;
}
