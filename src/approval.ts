// The approval card for a gated MCP call (src/gate.ts). A card records the exact call the owner is shown, and on approval the
// runtime makes exactly that call: the model does not get to retry it. Files are the truth: a pending card is
// runs/proposals/mcp/pending/<id>.json, an answered one moves to done/. Separate from persona proposals, so a rollback
// simply ignores cards.
import fs from "node:fs";
import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { HookApi, JsonObject } from "@earendil-works/pi-durable";
import type { RunState } from "./docs.ts";
import type { Origin } from "./gate.ts";
import { ulid, type House } from "./house.ts";
import { quarantine, writeAtomic } from "./fsx.ts";
import type { Mcp } from "./mcp.ts";
import { localIso } from "./records.ts";
import { escapeControls, isObj, sha256 } from "./text.ts";
import { dropAnswered } from "./pending-cards.ts";
import { recordDecision } from "./decisions.ts";
import { houseLog } from "./house-log.ts";

export const MAX_PENDING_CARDS = 5;

export type WorkflowDetails = { name: string; nodes: string[]; updatedAt: string; /** The n8n version this call will run or publish. */ version: string };

export type McpCard = {
	id: string;
	persona: string;
	run: string;
	requested_by: string[];
	server: string;
	tool: string;
	args: JsonObject;
	/** What makes two requests the same call: a second one finds this card. */
	key: string;
	/** What the owner approves, and sends back: the call plus the workflow's `updatedAt` when it has one. */
	hash: string;
	origin: Origin;
	/** A call of an api connection (connection_call): `server` is the connection, `tool` its operation. A plugin's write tool that asks
	 * (PluginTool.ask): `server` is the plugin, `tool` the tool, `request` the plugin's line. Absent: an MCP call. */
	via?: "connection" | "plugin";
	/** For a connection card: a hash of the operation's definition and base URL when the card was made; an edit makes it stale. */
	def_hash?: string;
	/** For a connection card: the method and URL template the call goes to, so the owner sees the destination. For a plugin's: what the plugin says the call does. */
	request?: string;
	/** For a plugin's card whose ask names a target: what the call acts on (PluginAsk.target), empty when it could not be read. Another one at the approval makes the card stale. */
	target?: string;
	/** For a call that runs or publishes a workflow, read when the card was made. */
	details?: WorkflowDetails;
	/** Why the details could not be read: the card can be approved only as an explicit unknown. */
	unknown?: string;
	asked_at: string;
	approved_at?: string;
	started_at?: string;
	decision?: string;
	decided_at?: string;
	note?: string;
};

const dirs = (house: House) => ({ pending: path.join(house.runsDir(), "proposals", "mcp", "pending"), done: path.join(house.runsDir(), "proposals", "mcp", "done") });

/** JSON with object keys sorted, so the same arguments in another order are the same call. */
export function canonical(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
	if (v && typeof v === "object") {
		const o = v as Record<string, unknown>;
		return `{${Object.keys(o)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
			.join(",")}}`;
	}
	return JSON.stringify(v) ?? "null";
}

const callKey = (persona: string, server: string, tool: string, args: JsonObject, conn?: { def_hash: string }, plugin?: boolean) =>
	sha256(conn ? `${persona}|conn:${server}/${tool}|${canonical(args)}|${conn.def_hash}` : plugin ? `${persona}|plugin:${server}/${tool}|${canonical(args)}` : `${persona}|${server}/${tool}|${canonical(args)}`);
export const cardHash = (key: string, details: WorkflowDetails | undefined) => sha256(`${key}|${details?.updatedAt ?? "unknown"}|${details?.version ?? "unknown"}`);

export const isStr = (v: unknown): v is string => typeof v === "string";
export const isStrs = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const optStr = (v: unknown) => v === undefined || isStr(v);

/** Whether a parsed value has every field `askedLine` and the card views read from an origin. */
export function isOrigin(o: unknown): o is Origin {
	return isObj(o) && isStr(o.from) && optStr(o.by) && typeof o.hop === "number" && isStr(o.quote) && optStr(o.via) && optStr(o.after) && optStr(o.thread) && (o.senders === undefined || isStrs(o.senders)) && (o.inherited === undefined || typeof o.inherited === "boolean");
}

/** Whether a parsed file has every field `cardJson`, `cardNotice` and the runtime read, as the deployed version wrote them: a file that does not is skipped, never listed. */
export function isMcpCard(c: unknown): c is McpCard {
	if (!isObj(c)) return false;
	if (!isStr(c.id) || !isStr(c.persona) || !isStr(c.run) || !isStr(c.server) || !isStr(c.tool) || !isStr(c.key) || !isStr(c.hash) || !isStr(c.asked_at)) return false;
	if (!isObj(c.args) || !isOrigin(c.origin) || !optStr(c.via) || !optStr(c.request) || !optStr(c.unknown) || !optStr(c.def_hash) || !optStr(c.target) || !optStr(c.approved_at)) return false;
	const d = c.details;
	if (d !== undefined && (!isObj(d) || !isStr(d.name) || !isStrs(d.nodes) || !isStr(d.updatedAt) || !optStr(d.version))) return false;
	return true;
}

/** The card files already told, by path: one WARN per file per process, not one per 2 s tick. */
const toldSkipped = new Set<string>();

/**
 * One card file as the readers list it, or undefined: a file that does not parse is moved aside as a state file is (src/fsx.ts
 * quarantine, which tells the owner once), and one that fails its shape guard or names another id is skipped with one WARN naming
 * its path. Neither is quoted (a parse error quotes the text). A file that is not there (not written, or moved to done/ meanwhile)
 * is nothing to tell.
 */
export function readCardFile<T extends { id: string }>(file: string, id: string, is: (v: unknown) => v is T, what = "a card"): T | undefined {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") skipped(file, "cannot be read");
		return undefined;
	}
	let v: unknown;
	try {
		v = JSON.parse(text);
	} catch {
		quarantine(file, "it is not JSON");
		return undefined;
	}
	if (!is(v)) return skipped(file, `is not ${what}`);
	// The id names the file: a card whose id says otherwise is not one this code wrote, and its id is used as a path.
	if (v.id !== id) return skipped(file, "has an id that does not match its file name");
	// Mended: told again if it breaks again.
	toldSkipped.delete(file);
	return v;
}

function skipped(file: string, why: string): undefined {
	// Told in the log of the house the card is in (src/house-log.ts), which its runtime set when it opened.
	const log = houseLog(file);
	if (!log || toldSkipped.has(file)) return undefined;
	toldSkipped.add(file);
	log(`WARN skipped ${file}: it ${why}, so it is not shown`);
	return undefined;
}

function readDir(dir: string): McpCard[] {
	let names: string[] = [];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	const out: McpCard[] = [];
	for (const n of names.sort()) {
		if (n.startsWith(".") || !n.endsWith(".json")) continue;
		const c = readCardFile(path.join(dir, n), n.slice(0, -5), isMcpCard);
		if (c) out.push(c);
	}
	return out;
}

/** Pending cards. done/ is authoritative: a pending file left beside its answer (a crash in finishCard) is removed. */
export function readPendingCards(house: House): McpCard[] {
	const d = dirs(house);
	return dropAnswered(readDir(d.pending), d);
}

export function readCard(house: House, id: string): { card: McpCard; done: boolean } | undefined {
	for (const [dir, done] of [
		[dirs(house).done, true],
		[dirs(house).pending, false],
	] as const) {
		const card = readCardFile(path.join(dir, `${id}.json`), id, isMcpCard);
		if (card) return { card, done };
	}
	return undefined;
}

export const writeCard = (house: House, c: McpCard) => writeAtomic(path.join(dirs(house).pending, `${c.id}.json`), JSON.stringify(c, null, 2));

export function finishCard(house: House, c: McpCard, decision: string, note: string | undefined, now: number): void {
	c.decision = decision;
	c.decided_at = localIso(now);
	if (note !== undefined) c.note = note;
	writeAtomic(path.join(dirs(house).done, `${c.id}.json`), JSON.stringify(c, null, 2));
	fs.rmSync(path.join(dirs(house).pending, `${c.id}.json`), { force: true });
}

/** A value on its way to the owner's page: hidden characters escaped (src/text.ts). The card itself keeps the bytes that run. */
function shown(v: unknown): unknown {
	if (typeof v === "string") return escapeControls(v);
	if (Array.isArray(v)) return v.map(shown);
	if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [escapeControls(k), shown(x)]));
	return v;
}

/** The arguments as the owner reads them: JSON whose strings keep their real lines; a literal backslash stays one, quotes stay escaped. */
const argsText = (args: JsonObject): string => JSON.stringify(shown(args), null, 2).replace(/\\\\|\\n/g, (m) => (m === "\\n" ? "\n" : "\\"));

/** The approvals list entry. */
export const cardJson = (c: McpCard, name: (id: string) => string, ownerId: string) => ({
	kind: "mcp",
	via: c.via ?? null,
	request: c.request ? escapeControls(c.request) : null,
	id: c.id,
	persona: c.persona,
	run: c.run,
	asked: askedLine(c.origin, name, ownerId),
	server: c.server,
	tool: c.tool,
	args: shown(c.args),
	args_text: argsText(c.args),
	origin: { ...c.origin, quote: escapeControls(c.origin.quote) },
	details: c.details ? (shown(c.details) as WorkflowDetails) : null,
	unknown: c.unknown ?? null,
	hash: c.hash,
	asked_at: c.asked_at,
	approved: !!c.approved_at,
});

/** Who asked for a call, in one line: the card and its notice say the same thing. `name` is how the owner is shown someone: the owner (`ownerId`) is "you". */
export function askedLine(o: Origin, name: (id: string) => string, ownerId: string): string {
	const poss = (id: string) => (id === ownerId ? "your" : `${name(id)}'s`);
	if (o.via === "hand") return "You ran it by hand.";
	if (o.via === "schedule") return "Scheduled.";
	if (o.via === "none") return "No message asked for it.";
	if (o.via === "voice") {
		// What a voice model passed on is its transcript of speech, which may be misheard and may carry words it was given: not "you asked". The mark of what the session read comes first, as for a surface, then the chain.
		const read = o.browsed ? " (after reading the web)" : o.tainted ? " (after reading outside text)" : "";
		const chain = o.inherited ? (o.after ? ` Comes from ${o.after}'s output.` : " Follows up that request.") : "";
		if (o.agent && o.channel) return `A request that came in through ${escapeControls(o.agent)}${read}.${chain}`;
		return o.agent ? `${escapeControls(o.agent)}, an agent connected over MCP, passed on a request${read}.${chain}` : `A voice model passed on a request it heard${read}.${chain}`;
	}
	if (o.via === "surface") {
		// A question made in a run that worked on someone's message or read outside text is not a question the owner started: say so beside "you answered".
		const read = o.browsed ? " (after reading the web)" : o.tainted ? " (after reading outside text)" : "";
		const on = o.by ? ` while working on ${o.by === "bots" ? "a bots notice" : `${name(o.by)}'s message`}` : "";
		return on || read ? `A question or form it made${on}${read}; you answered it.` : "You answered its question or form.";
	}
	if (o.inherited) {
		const req = o.from === "bots" ? "a run bots started" : `${poss(o.from)} request`;
		return o.after ? `Comes from ${o.after}'s output, inherited from ${req}.` : `Follows up ${req}.`;
	}
	const also = o.after ? ` ${o.after}'s output was also in this run.` : "";
	if (o.from === "bots") return `A bots notice started it.${also}`;
	const who = o.senders ? `${o.senders.slice(0, -1).map(name).join(", ")} and ${name(o.senders.at(-1)!)}` : name(o.from);
	// By id: a persona whose display name is "you" is still not the owner.
	const ownerAsked = o.senders ? o.senders.length === 1 && o.senders[0] === ownerId : o.from === ownerId;
	return `${ownerAsked ? "You" : who} asked.${also}`;
}

/** The owner's notice about a new card. */
export function cardNotice(c: McpCard, name: (id: string) => string, ownerId: string): string {
	const what = c.details ? ` (workflow "${escapeControls(c.details.name)}")` : c.unknown ? " (the workflow could not be read)" : c.via === "plugin" && c.request ? ` (${escapeControls(c.request)})` : "";
	return `${name(c.persona)} asks to run ${c.server}/${c.tool}${what}. ${askedLine(c.origin, name, ownerId)} Card ${c.id}; approve or reject it on the Approvals page.`;
}

/** The tools whose card shows what the workflow is. */
const WORKFLOW_TOOLS = ["execute_workflow", "publish_workflow"];
/** n8n's execute_workflow and publish_workflow name the workflow only by `workflowId`, a string. */
const workflowId = (args: JsonObject): string | undefined => (typeof args.workflowId === "string" ? args.workflowId : undefined);

/** What the owner is approving, for the calls that run a workflow: its name, node types and last change, or why that is unknown. */
export async function readDetails(mcp: Mcp, server: string, tool: string, args: JsonObject): Promise<{ details?: WorkflowDetails; unknown?: string }> {
	if (server !== "n8n" || !WORKFLOW_TOOLS.includes(tool)) return {};
	const id = workflowId(args);
	if (id === undefined) return { unknown: "the call names no workflow id" };
	const r = await mcp.callDirect(server, "get_workflow_details", { workflowId: id });
	if (r.isError) return { unknown: escapeControls(r.text).slice(0, 300) };
	let raw: unknown = r.structured;
	if (raw === undefined)
		try {
			raw = JSON.parse(r.text);
		} catch {
			return { unknown: "get_workflow_details did not answer with JSON" };
		}
	const w = ((raw as { workflow?: unknown })?.workflow ?? raw) as { name?: unknown; updatedAt?: unknown; nodes?: unknown; versionId?: unknown; activeVersionId?: unknown; activeVersion?: { sameAsDraft?: unknown; nodes?: unknown } | null };
	if (typeof w?.updatedAt !== "string" || !w.updatedAt) return { unknown: "get_workflow_details gave no updatedAt" };
	if (tool === "publish_workflow" && args.versionId !== undefined && args.versionId !== w.versionId) return { unknown: `publishes version ${escapeControls(String(args.versionId)).slice(0, 80)}, which this card cannot show` };
	// A production run executes the published version; n8n's top-level nodes are the draft. n8n's publish keeps
	// updatedAt, so the version is what tells a card that another one went live.
	const production = tool === "execute_workflow" && args.executionMode === "production";
	const version = production ? w.activeVersionId : w.versionId;
	if (typeof version !== "string" || !version) return { unknown: "get_workflow_details gave no version for this call" };
	const listed = production && w.activeVersion?.sameAsDraft === false ? w.activeVersion?.nodes : w.nodes;
	if (!Array.isArray(listed)) return { unknown: "get_workflow_details listed no nodes" };
	const nodes = [...new Set(listed.map((n) => String((n as { type?: unknown })?.type ?? "")).filter(Boolean))].sort().slice(0, 60);
	return { details: { name: typeof w.name === "string" ? w.name : "", nodes, updatedAt: w.updatedAt, version } };
}

export type CardEnv = { house: House; mcp?: Mcp; now(): number; log(line: string): void; cardAdded?(c: McpCard): void };

/** Makes the card for a blocked call, or finds the one already waiting. Returns what the model is told. */
export async function requestCard(
	env: CardEnv,
	api: HookApi,
	context: Context,
	req: {
		persona: string;
		run: RunState | undefined;
		server: string;
		tool: string;
		args: JsonObject;
		connection?: { def_hash: string; request: string };
		/** A plugin's write tool that asks: `server` is the plugin, `show` says what the call does and `target` what it acts on. */
		plugin?: { show(args: JsonObject): Promise<string>; target?(args: JsonObject): Promise<string> };
		/** Why the gate asks, for the decision log. */
		why?: string;
	},
): Promise<string> {
	const decide = (kind: "card" | "refused", reason: string, card?: string) =>
		recordDecision(env.house, { kind, source: "card", persona: req.persona, run: req.run?.runId ?? "", op: `${req.server}/${req.tool}`, reason, ...(card ? { card } : {}), args: req.args }, env.now());
	const told = (id: string) => `Not run: ${req.server}/${req.tool} needs ${env.house.owner.name}'s approval, and card ${id} asks for it. End your turn; the result comes back as a message.`;
	const fixed = await api.memo<{ id: string; asked_at: string }>("mcp-card", { id: `mcp_${ulid(env.now())}`, asked_at: localIso(env.now()) }, context);
	const pending = readPendingCards(env.house);
	const key = callKey(req.persona, req.server, req.tool, req.args, req.connection, !!req.plugin);
	const same = pending.find((c) => c.id === fixed.id || c.key === key);
	if (same) {
		decide("card", "the same call already waits on this card", same.id);
		return told(same.id);
	}
	if (readCard(env.house, fixed.id)) return told(fixed.id);
	if (pending.filter((c) => c.persona === req.persona).length >= MAX_PENDING_CARDS) {
		decide("refused", `${MAX_PENDING_CARDS} cards of this persona already wait`);
		return `Not run: ${MAX_PENDING_CARDS} of your calls already wait for ${env.house.owner.name}'s approval. End your turn; ask again after they are answered.`;
	}
	// A connection or plugin card has no workflow to read: what it shows is the destination (or the plugin's line) and the arguments.
	// The target first: one that changes while the card is made leaves a card that goes stale, never one that shows the old and runs on the new.
	const target = req.plugin?.target ? await req.plugin.target(req.args).catch(() => "") : undefined;
	const shows = req.plugin ? await req.plugin.show(req.args) : undefined;
	const { details, unknown } = req.connection || req.plugin ? {} : env.mcp ? await readDetails(env.mcp, req.server, req.tool, req.args) : { details: undefined, unknown: "MCP is not set up" };
	const card: McpCard = {
		id: fixed.id,
		persona: req.persona,
		run: req.run?.runId ?? "",
		requested_by: req.run?.senders ?? [],
		server: req.server,
		tool: req.tool,
		args: req.args,
		key,
		hash: cardHash(key, details),
		origin: req.run?.origin ?? { from: "bots", hop: 0, quote: "(no run on record)" },
		asked_at: fixed.asked_at,
		...(req.connection ? { via: "connection" as const, def_hash: req.connection.def_hash, request: req.connection.request } : {}),
		...(req.plugin ? { via: "plugin" as const, request: shows, ...(target !== undefined ? { target } : {}) } : {}),
		...(details ? { details } : {}),
		...(unknown ? { unknown } : {}),
	};
	writeCard(env.house, card);
	decide("card", req.why ?? "", card.id);
	env.log(`EVENT mcp-card ${card.id} ${req.persona} ${req.server}/${req.tool}`);
	env.cardAdded?.(card);
	return told(card.id);
}
