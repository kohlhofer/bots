// Eliding old read results from the model's context, once the context passes the clear line. Pure: from the context view and its size,
// the context edits that replace the oldest large read results with a stub, down to a target well below the line. The runtime places
// them as one durable write (src/tools/index.ts), so the transcript keeps every result and only what the model is sent shrinks; a stub is
// a pure function of the stored message, so it is the same bytes in every later request and the provider's prefix cache holds above it.
import type { Message } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { ContextEdit, ContextView, EntryId } from "@earendil-works/pi-durable";
import { READ_ONLY_TOOLS, type Budget } from "./budget.ts";
import { contextTokens } from "./session.ts";

/** The reads whose results stay in view: the persona's own instructions (a skill, a persona.md). */
const KEPT_IN_VIEW = ["bots_skill_read", "bots_persona_read"];
/** The core tools whose old results may be elided: the read-only ones, less KEPT_IN_VIEW. */
export const CLEARABLE_TOOLS = READ_ONLY_TOOLS.filter((t) => !KEPT_IN_VIEW.includes(t));
/** A result under this is not worth a stub. */
export const MIN_RESULT_BYTES = 2048;
/** After this many calls in a run that repeat a call whose result was elided, the run stops eliding and meets the stop line as before. */
export const MAX_REREADS = 3;

export type ClearView = Pick<ContextView, "head" | "entries" | "contributions" | "messages">;
export type ClearPlan = {
	/** One replace edit per elided result, oldest first. */
	edits: ContextEdit[];
	/** The entries they target. */
	targets: EntryId[];
	results: number;
	/** The elided results' size in bytes of text. */
	bytes: number;
	/** The tokens the edits take off the context, by estimate times the run's calibration. */
	freed: number;
};

type Part = { type: string; text?: string };
type Result = Extract<Message, { role: "toolResult" }>;
const textBytes = (m: Result): number => (m.content as Part[]).reduce((n, c) => n + (c.type === "text" ? Buffer.byteLength(c.text ?? "") : 0), 0);

/** The stub of a result: its call, error flag and non-text parts kept, its text one sentence. A pure function of the stored message. */
export function stubOf(m: Result): Result {
	const bytes = textBytes(m);
	const kb = Math.max(1, Math.round(bytes / 1024));
	const text = `[${m.toolName} result (${kb} KB) removed to make room. Its data is no longer in view: use what you wrote to files; read it again only if no file has it, and only the part you need. Never write numbers you cannot see.]`;
	return { ...m, content: [{ type: "text", text }, ...(m.content as Part[]).filter((c) => c.type !== "text")] as Result["content"], details: { bots_elided: { bytes } } };
}

/** The note a round's result carries when older ones were elided to make room for it. */
export const noteText = (n: number, bytes: number): string => `\n\n[Context: ${n} older read results (${Math.max(1, Math.round(bytes / 1024))} KB) were removed to make room. Write what you need to files as you go.]`;

/** The result with the note appended to its last text part. */
export function noted(m: Result, note: string): Result {
	const content = [...(m.content as Part[])];
	const at = content.findLastIndex((c) => c.type === "text");
	if (at < 0) content.push({ type: "text", text: note.trimStart() });
	else content[at] = { ...content[at], text: `${content[at].text ?? ""}${note}` };
	return { ...m, content: content as Result["content"] };
}

/** The measured tokens of the newest request over the estimate of what it covered, from 1 to 3: the estimate (chars over 4) undercounts dense JSON. */
export const calibration = (measured: number, estimated: number): number => (estimated > 0 ? Math.min(3, Math.max(1, measured / estimated)) : 1);

/** The calibration of a view: the newest assistant usage over the estimate of the messages up to and including that message. */
export function calibrationOf(view: ClearView): number {
	const at = view.messages.findLastIndex((m) => m.role === "assistant" && calculateContextTokens(m.usage) > 0);
	if (at < 0) return 1;
	let estimated = 0;
	for (const m of view.messages.slice(0, at + 1)) estimated += estimateMessageTokens(m);
	return calibration(calculateContextTokens((view.messages[at] as Extract<Message, { role: "assistant" }>).usage), estimated);
}

/** The size of the next request, the one number the stop line, the clear line and the credit are read against: the newest usage plus the tail after it, estimated times the view's calibration, plus `pending` estimated tokens of a result not yet in the view. */
export const sizeOf = (view: ClearView, pending = 0): number => {
	const ratio = calibrationOf(view);
	return contextTokens(view, ratio) + Math.round(ratio * pending);
};

/** The same call, spelled the same: the tool and its arguments with keys in order. */
const canonical = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

const calls = (view: ClearView) => {
	const out = new Map<string, { name: string; arguments: unknown }>();
	for (const c of view.contributions) for (const m of c) if (m.role === "assistant") for (const p of m.content) if (p.type === "toolCall") out.set(p.id, { name: p.name, arguments: p.arguments });
	return out;
};

/**
 * The calls of the run that repeat an earlier call whose result one of this run's own clears elided and that come after that clear: the
 * model went back for what it lost. Stubs from an earlier run of a continuous session and calls before any clear do not count. At
 * MAX_REREADS the run stops eliding, so a persona that needs all its data in view degrades to the stop line instead of looping.
 */
export function rereads(view: ClearView): number {
	const runStart = view.entries.findLastIndex((e) => e.kind === "bots.run");
	if (runStart < 0) return 0;
	const run = (view.entries[runStart].data as { run?: string } | undefined)?.run;
	const made = calls(view);
	const resultOf = new Map<number, string>();
	view.entries.forEach((e, i) => {
		const m = view.contributions[i]?.[0];
		if (m?.role === "toolResult") resultOf.set(Number(e.id), m.toolCallId);
	});
	const lost = new Set<string>();
	let n = 0;
	for (let i = runStart; i < view.entries.length; i++) {
		const e = view.entries[i];
		if (e.kind === "bots.clear" && (e.data as { run?: string } | undefined)?.run === run)
			for (const t of (e.data as { targets?: number[] }).targets ?? []) {
				const c = made.get(resultOf.get(Number(t)) ?? "");
				if (c) lost.add(`${c.name} ${canonical(c.arguments)}`);
			}
		for (const m of view.contributions[i] ?? []) if (m.role === "assistant") for (const p of m.content) if (p.type === "toolCall" && lost.has(`${p.name} ${canonical(p.arguments)}`)) n++;
	}
	return n;
}

/**
 * The edits that bring a context of `size` tokens down to the clear target, or undefined when it is under the clear line, when nothing is
 * worth eliding, when what they free is under a quarter of the way from the clear line to the target (unless the context is past the stop
 * line and the edits bring it under: then they unblock something), or when the run keeps going back for what was elided. Protected:
 * everything after the newest assistant message (results the model has not seen) and the newest results up to `keepRecent` tokens
 * before it, counted at the run's calibration. Candidates: results of reads (`isRead`) of at least 2 KB that are no
 * error and no stub, oldest first.
 */
export function planClear(view: ClearView, size: number, b: Budget, isRead: (tool: string, args: unknown) => boolean): ClearPlan | undefined {
	if (size < b.clear) return undefined;
	const last = view.contributions.findLastIndex((c) => c.some((m) => m.role === "assistant"));
	if (last < 0) return undefined;
	if (rereads(view) >= MAX_REREADS) return undefined;
	const after = view.head?.id ?? Number.NEGATIVE_INFINITY;
	const ratio = calibrationOf(view);
	let protectedFrom = last + 1;
	for (let acc = 0, i = last; i >= 0 && view.entries[i].id > after && acc < b.keepRecent; i--) {
		for (const m of view.contributions[i]) acc += ratio * estimateMessageTokens(m);
		protectedFrom = i;
	}
	const made = calls(view);
	const plan: ClearPlan = { edits: [], targets: [], results: 0, bytes: 0, freed: 0 };
	for (let i = 0; i < protectedFrom && size - plan.freed > b.clearTo; i++) {
		const e = view.entries[i];
		if (e.id <= after) continue;
		const now = view.contributions[i];
		const raw = e.model;
		if (now.length !== 1 || now[0].role !== "toolResult" || now[0].isError || (now[0].details as { bots_elided?: unknown } | undefined)?.bots_elided) continue;
		if (raw?.length !== 1 || raw[0].role !== "toolResult" || raw[0].isError || raw[0].toolCallId !== now[0].toolCallId) continue;
		if (textBytes(raw[0]) < MIN_RESULT_BYTES) continue;
		const call = made.get(raw[0].toolCallId);
		if (!call || KEPT_IN_VIEW.includes(call.name) || !isRead(call.name, call.arguments)) continue;
		const stub = stubOf(raw[0]);
		plan.freed += Math.round(ratio * Math.max(0, estimateMessageTokens(now[0]) - estimateMessageTokens(stub)));
		plan.bytes += textBytes(raw[0]);
		plan.results++;
		plan.targets.push(e.id);
		plan.edits.push({ target: e.id, action: "replace", messages: [stub] });
	}
	if (!plan.results) return undefined;
	if (plan.freed < (b.clear - b.clearTo) / 4 && !(size >= b.stop && size - plan.freed < b.stop)) return undefined;
	return plan;
}

/** Whether a call is a read: a core read tool, or an MCP or connection call that is a read by the gate's lists. The one classifier: keptWork (src/records.ts) and the elision both use it. */
export type ReadGate = { isGated(server: string, tool: string): boolean; isWrite(connection: string, operation: string): boolean; origin(name: string): { server: string; tool: string } | undefined };
export const readClass =
	(g: ReadGate | undefined, mcpCall: string, connectionCall: string) =>
	(tool: string, args: unknown): boolean => {
		if (READ_ONLY_TOOLS.includes(tool)) return true;
		const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
		if (!g) return false;
		if (tool === mcpCall && typeof a.tool === "string") {
			const at = a.tool.indexOf("/");
			return at > 0 && !g.isGated(a.tool.slice(0, at), a.tool.slice(at + 1));
		}
		if (tool === connectionCall) return typeof a.connection === "string" && typeof a.operation === "string" && !g.isWrite(a.connection, a.operation);
		const from = g.origin(tool);
		return !!from && !g.isGated(from.server, from.tool);
	};
