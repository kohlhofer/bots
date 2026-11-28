// A run's transcript for the web UI, from its conversation's entries, in the shape ui/index.html renders:
// {type:"user",text}, {type:"assistant",content:[text|reasoning|tool]}, {type:"idle",outcome}, and markers where the
// context started over: {type:"marker",kind:"compaction",at,reason,summary} {type:"marker",kind:"reset"}, or {type:"marker",kind:"clear",results,bytes} where older read results left the model's context.
import type { EntryRecord } from "@earendil-works/pi-durable";

export type Part =
	| { type: "text"; text: string }
	| { type: "reasoning"; text: string }
	| { type: "tool"; id: string; name: string; state: { status: "running" | "completed" | "error"; input: unknown; output?: string; error?: string } };
export type Marker = { type: "marker"; kind: "compaction" | "reset" | "clear"; at?: number; reason?: string; summary?: string; results?: number; bytes?: number };
export type TxMessage = { type: "user"; text: string } | { type: "assistant"; content: Part[] } | { type: "idle"; outcome: string } | Marker;

/** The summary a pi.compaction entry carries, without pi-durable's wrapping. */
export function summaryOf(entry: EntryRecord): string {
	const t = textOf(entry.model?.[0]?.content);
	const m = /<summary>\n?([\s\S]*?)\n?<\/summary>\s*$/.exec(t);
	return (m ? m[1] : t).trim();
}

/** A pi.compaction entry as a marker: when, why (manual, threshold, overflow) and the summary. */
export function compactionMarker(entry: EntryRecord): Marker {
	const at = entry.model?.[0]?.timestamp;
	const reason = (entry.data as { reason?: string } | undefined)?.reason;
	return { type: "marker", kind: "compaction", ...(at ? { at } : {}), ...(reason ? { reason } : {}), summary: summaryOf(entry) };
}

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((c: { type?: string; text?: string }) => (c?.type === "text" ? (c.text ?? "") : c?.type ? `[${c.type}]` : "")).join("")
			: "";

/** The entries of one run, oldest first, as UI messages; `outcome` closes it when the run ended. */
export function toTranscript(entries: readonly EntryRecord[], outcome?: string, scrub: (text: string) => string = (t) => t): TxMessage[] {
	const out: TxMessage[] = [];
	const tools = new Map<string, Extract<Part, { type: "tool" }>>();
	for (const e of entries) {
		if (e.kind === "pi.compaction") {
			out.push(compactionMarker(e));
			continue;
		}
		if (e.kind === "bots.clear") {
			const d = e.data as { results?: number; bytes?: number } | undefined;
			out.push({ type: "marker", kind: "clear", results: d?.results ?? 0, bytes: d?.bytes ?? 0 });
			continue;
		}
		if (e.kind === "pi.reset") {
			out.push({ type: "marker", kind: "reset" });
			continue;
		}
		for (const m of e.model ?? []) {
			if (m.role === "user") out.push({ type: "user", text: textOf(m.content) });
			else if (m.role === "assistant") {
				const content: Part[] = [];
				for (const c of m.content) {
					if (c.type === "text" && c.text.trim()) content.push({ type: "text", text: c.text });
					else if (c.type === "thinking" && c.thinking.trim()) content.push({ type: "reasoning", text: c.thinking });
					else if (c.type === "toolCall") {
						const part: Extract<Part, { type: "tool" }> = { type: "tool", id: c.id, name: c.name, state: { status: "running", input: c.arguments } };
						tools.set(c.id, part);
						content.push(part);
					}
				}
				if (m.stopReason === "error" || m.stopReason === "aborted") content.push({ type: "text", text: `[${m.stopReason}${m.errorMessage ? `: ${scrub(m.errorMessage)}` : ""}]` });
				if (content.length) out.push({ type: "assistant", content });
			} else if (m.role === "toolResult") {
				const part = tools.get(m.toolCallId);
				const result = textOf(m.content);
				if (part) part.state = m.isError ? { ...part.state, status: "error", error: result } : { ...part.state, status: "completed", output: result };
			}
		}
	}
	if (outcome) out.push({ type: "idle", outcome });
	return out;
}
