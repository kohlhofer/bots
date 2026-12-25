// Which MCP calls need the owner's approval, and which runs may make them unasked. Pure, and one place of data: a tool that is
// not listed here as a read is gated, so a tool a server adds tomorrow fails closed.
import type { ConnectionsConfig } from "./connections.ts";
import { CORE_OPT_INS } from "./persona.ts";
import type { Effect } from "./plugin-api.ts";
import type { Message } from "./house.ts";
import { cap, type Owner } from "./owner.ts";
import { isJobOutput } from "./prompt.ts";
import { isUiAction, originQuote } from "./surface.ts";
import { isVoice, voiceQuote } from "./voice-ask.ts";
import { quote, truncateBytes } from "./text.ts";

/** What a server's tools can only read. validate_workflow is not one: it takes code and nothing here shows it only parses. */
export const MCP_READS: Record<string, readonly string[]> = {
	n8n: [
		"search_workflows",
		"list_credentials",
		"search_nodes",
		"get_node_types",
		"get_workflow_best_practices",
		"get_workflow_sdk_reference",
		"explore_node_resources",
		"get_workflow_details",
		"search_workflow_executions",
		"get_workflow_execution",
		"search_data_tables",
		"get_data_table_rows",
	],
};

/** What the gate decides from: the MCP read lists and the connections' definitions, built once from them so this file stays pure. */
export type Classifier = {
	/** True for everything not listed as a read, unknown servers included. An MCP connection's `reads` replace MCP_READS for its name. */
	isGated(server: string, tool: string): boolean;
	/** An api operation that is not a read; one that is missing, or whose connection is invalid, counts as a write. */
	isWrite(connection: string, operation: string): boolean;
	/** Whether a name is an MCP connection: a server whose results taint a run (a gated call there needs a card after any read). */
	isConnection(name: string): boolean;
	/**
	 * Whether a persona holds anything gated: a whole-server entry in `bots.mcp` always is, a glob, listed as no read, is too (the
	 * server may add a matching gated tool later), and so is a write operation of a connection in `bots.connections`. In `bots.tools`
	 * a core opt-in is not, and any other name is unless an installed plugin declares it a read: a tool that acts outside the house,
	 * one that declares nothing, one whose plugin did not load and one nothing gives all count. There is no default: every caller
	 * passes the persona, so a new one cannot forget the tools.
	 */
	holdsGated(held: Held): boolean;
};

/** What the gate reads of a persona: its MCP entries, its connection grants and its `bots.tools`. A Persona has them all. */
export type Held = { readonly mcp: readonly string[]; readonly connections: Readonly<Record<string, readonly string[]>>; readonly tools: readonly string[] };

/**
 * `effectOf` is what an installed plugin declares for a tool name (src/plugin.ts), or undefined when none gives it. Without it no plugin is
 * installed, so every tool that is not a core opt-in is gated: it fails closed.
 */
export function gate(connections?: () => Pick<ConnectionsConfig, "connections"> | undefined, effectOf?: (tool: string) => Effect | undefined): Classifier {
	/** Read on each call, so a definition added or removed while running is seen at once. */
	const defsNow = () => connections?.()?.connections;
	const isGated = (server: string, tool: string): boolean => {
		const def = defsNow()?.get(server);
		if (def?.type === "mcp") return !def.reads.includes(tool);
		return !MCP_READS[server]?.includes(tool);
	};
	const isWrite = (connection: string, operation: string): boolean => {
		const def = defsNow()?.get(connection);
		return def?.type !== "api" || def.operations[operation]?.read !== true;
	};
	return {
		isGated,
		isWrite,
		isConnection: (name) => defsNow()?.get(name)?.type === "mcp",
		holdsGated: (held) =>
			held.mcp.some((e) => {
				const [server, tool] = e.split("/");
				return tool === undefined || isGated(server, tool);
			}) ||
			Object.entries(held.connections).some(([c, ops]) => ops.some((o) => isWrite(c, o))) ||
			held.tools.some((t) => !(CORE_OPT_INS as readonly string[]).includes(t) && effectOf?.(t) !== "read"),
	};
}

/**
 * A run the owner alone started: every message of the batch is his and none is feedback (which quotes persona-written text),
 * or he pressed Run now on an empty inbox. Cron, a persona's message, a bots notice or a mixed batch are not. There is no
 * "on behalf of the owner": a claim a persona can make is one injected text can make. An answer on a surface (a `ui-action`, src/surface.ts)
 * is from bots, so it is never trusted: it quotes labels and options a persona wrote, and it grants nothing.
 */
export function isTrusted(batch: readonly Message[], triggers: readonly string[], owner: string): boolean {
	if (!batch.length) return triggers.length === 1 && triggers[0] === "manual";
	return batch.every((m) => m.meta.from === owner && m.meta.kind !== "feedback");
}

/** Who a call is on behalf of: a batch's newest message from someone but bots (else its newest), or the run's triggers for an empty one. */
export type Origin = {
	from: string;
	thread?: string;
	hop: number;
	quote: string;
	/** No person behind it: the owner pressed Run now on an empty inbox, a schedule, or nothing at all. */
	via?: "hand" | "schedule" | "none" | "surface" | "voice";
	/** Every sender of a batch with more than one, in message order; `quote` then gives each one's words. */
	senders?: string[];
	/** The server whose card outcome is in this run's batch, or the script (`script x`) whose output is. */
	after?: string;
	/** On `via: "voice"`, `thread` is the spoken request's: the owner waits for the answer there. Only on `via: "surface"`: whose message the run that made the surface was working on, and what that run had read (cards say so beside "you answered"). */
	by?: string;
	browsed?: boolean;
	tainted?: boolean;
	/** On `via: "voice"`: the agent that passed the request on over MCP (plugins/mcp-server), when it was not a voice model. */
	agent?: string;
	/** With `agent`: it is a channel's name (Telegram), the words came in through it. */
	channel?: true;
	/** Who asked and what they said come from the earlier request a card's outcome carries, not from this run. */
	inherited?: boolean;
};

/** A plugin's message comes from bots but may carry others' words (a task's creator and commenters): it counts as its authors', never as the house's. */
const carriesWords = (x: Message) => x.meta.from === "bots" && !!x.meta.plugin && !!x.meta.authors?.length;
/** Who wrote a message's words: a plugin's message the authors it names, bots no one. */
function authorsOf(x: Message): string[] {
	if (carriesWords(x)) return [...new Set(x.meta.authors)];
	return x.meta.from === "bots" ? [] : [x.meta.from];
}
const words = (x: Message) => x.body.trim();
const senderList = (batch: readonly Message[]) => [...new Set(batch.flatMap(authorsOf))];

/** What a card's outcome message carries on of its origin, so a run two hops after an answer or a spoken request still reads it: `via` (and `by`, for a surface only); any other origin adds nothing, and its message is as it was. */
export const viaOutcome = (o: Origin): { via?: "surface" | "voice"; by?: string; browsed?: boolean; tainted?: boolean; agent?: string; channel?: true } =>
	o.via === "surface" ? { via: "surface", ...(o.by ? { by: o.by } : {}) } : o.via === "voice" ? { via: "voice", ...(o.browsed ? { browsed: true } : {}), ...(o.tainted || o.browsed ? { tainted: true } : {}), ...(o.agent ? { agent: o.agent, ...(o.channel ? { channel: true as const } : {}) } : {}) } : {};

/** What the surface's run was working on and had read, from the answer's record: only the keys that say something, since a run's state commits as strict JSON. */
const surfaceMarks = (ui: NonNullable<Message["meta"]["ui"]>): Pick<Origin, "by" | "browsed" | "tainted"> => ({
	...(ui.by ? { by: ui.by } : {}),
	...(ui.browsed ? { browsed: true } : {}),
	...(ui.tainted || ui.browsed ? { tainted: true } : {}),
});

export function runOrigin(batch: readonly Message[], triggers: readonly string[], owner: Owner): Origin {
	const m = batch.findLast((x) => x.meta.from !== "bots" || carriesWords(x)) ?? batch.at(-1);
	if (!m) {
		if (triggers.length === 1 && triggers[0] === "manual") return { from: owner.id, hop: 0, quote: `${cap(owner.name)} started this run by hand.`, via: "hand" };
		return { from: "bots", hop: 0, quote: "No message started this run.", via: triggers.includes("cron") ? "schedule" : "none" };
	}
	// The owner's press or submit on a surface: from bots, never from the owner, and the run is untrusted. A claim that he asked would pass on to the next card
	// ("Follows up your request"), and what the labels say is the persona's own, so the quote is the body that says whose words are whose.
	if (isUiAction(m)) return { from: "bots", thread: m.meta.thread, hop: m.meta.hop, quote: originQuote(m.meta.ui!, owner), via: "surface", ...surfaceMarks(m.meta.ui!) };
	// A spoken request: from bots too, a voice model's transcript of speech that may be misheard. It carries the run it came from on what that run read, as a surface does.
	if (isVoice(m)) return { from: "bots", thread: m.meta.thread, hop: m.meta.hop, quote: voiceQuote(m.meta.voice!, owner), via: "voice", ...(m.meta.voice!.browsed ? { browsed: true } : {}), ...(m.meta.voice!.tainted || m.meta.voice!.browsed ? { tainted: true } : {}), ...(m.meta.voice!.agent ? { agent: m.meta.voice!.agent, ...(m.meta.voice!.channel ? { channel: true as const } : {}) } : {}) };
	// A script card's outcome ran nothing, so it carries no output; it must not hide an MCP result in the same batch.
	const outcome = batch.findLast((x) => x.meta.kind === "mcp-result" && x.meta.from === "bots" && x.meta.origin && !x.meta.origin.card.startsWith("script_") && !x.meta.origin.card.startsWith("browser_"))?.meta.origin;
	// A script's output may repeat what a persona wrote in work/, so a card never lets it pass as the house's own words.
	const job = batch.findLast(isJobOutput);
	const after = outcome ? { after: outcome.tool.split("/")[0] } : job ? { after: job.meta.note ?? "a script" } : {};
	if (carriesWords(m) && authorsOf(m).length === 1 && senderList(batch).length === 1)
		return { from: authorsOf(m)[0], thread: m.meta.thread, hop: m.meta.hop, quote: truncateBytes(words(m), 1024) };
	// A card's outcome carries on the request it answered, so a follow-up call still names who asked.
	// No `thread` key when the request had none (a schedule, Run now): a run's state commits as strict JSON, and an undefined there jams the dispatch.
	// A spoken request stays one down the chain of cards: the owner still waits for the answer in its thread.
	if (m.meta.origin) return { from: m.meta.origin.from, ...(m.meta.origin.thread ? { thread: m.meta.origin.thread } : {}), hop: m.meta.hop, quote: m.meta.origin.quote, ...after, inherited: true, ...(m.meta.origin.via === "voice" ? { via: "voice" as const, ...(m.meta.origin.browsed ? { browsed: true } : {}), ...(m.meta.origin.tainted ? { tainted: true } : {}), ...(m.meta.origin.agent ? { agent: m.meta.origin.agent, ...(m.meta.origin.channel ? { channel: true as const } : {}) } : {}) } : {}) };
	const base = { from: authorsOf(m)[0] ?? m.meta.from, thread: m.meta.thread, hop: m.meta.hop, ...after };
	const senders = senderList(batch);
	if (senders.length > 1) {
		// One message each, the newest, sharing the bytes: an empty "hi" must not stand in for someone else's request.
		// One part per message, under every author it carries: a dispatch with comments is one text by several hands.
		const picked = [...new Set(senders.map((s) => batch.findLast((x) => authorsOf(x).includes(s))!))];
		const share = Math.floor(1024 / picked.length);
		const parts = picked.map((x) => `${authorsOf(x).join(", ")}:\n${quote(truncateBytes(words(x), share))}`);
		return { ...base, quote: parts.join("\n\n"), senders };
	}
	return { ...base, quote: truncateBytes(m.body.trim(), 1024), ...(m.meta.from === "bots" && (m.meta.kind === "schedule" || isJobOutput(m)) ? { via: "schedule" as const } : {}) };
}
