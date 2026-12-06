// Standing grants: "Always allow" on an MCP or connection card. A grant lets one persona make one gated call (server and tool, or connection and
// operation) without a card whenever the arguments the owner pinned have the values they had on the card; the arguments left free may be anything.
// Only the owner's approve route writes runs/grants.json (a persona's file tools and shell cannot reach runs/), so a grant is the owner's own rule,
// never a persona's claim. It holds in a run the owner did not start and in one that read outside text, which is what it is for, and never in a run
// that opened a web page. Each use is an `allowed` line in the decision log (src/decisions.ts) with its id, and a grant used GRANT_PER_HOUR times in
// the last hour asks on a card again. Uses from before the log held them are lines in runs/grants/<local date>.jsonl, read and never written now.
import fs from "node:fs";
import path from "node:path";
import type { JsonObject } from "@earendil-works/pi-durable";
import { canonical, isStr, type McpCard } from "./approval.ts";
import { recordDecision, scanBack, writeDecision, type Decision } from "./decisions.ts";
import { ulid, type House } from "./house.ts";
import { writeAtomic } from "./fsx.ts";
import { inverseOfCall, type Inverse } from "./undo.ts";
import { localDate, localIso } from "./records.ts";
import { escapeControls, isObj } from "./text.ts";

/** How often one grant runs in an hour before the next call asks on a card: a loop or a steered persona stops there. */
export const GRANT_PER_HOUR = 30;
/** How many grants a house keeps: each is read on every gated call. */
export const MAX_GRANTS = 100;
/** Values a grant can refuse for one argument. */
export const MAX_DENY = 20;

export type Grant = {
	id: string;
	persona: string;
	server: string;
	tool: string;
	/** A connection's operation: `server` is the connection, and `def_hash` the operation's definition when granted; an edit ends the grant's use. */
	via?: "connection";
	def_hash?: string;
	/** Top-level arguments that must have exactly these values (compared as canonical JSON). Every other argument is free. */
	pinned: Record<string, unknown>;
	/** Free arguments that must never hold one of these values: a list must contain none of them, a single value must be none of them. */
	deny?: Record<string, unknown[]>;
	/** For an n8n call that runs or publishes a workflow: the version the card showed. A workflow changed since then ends the grant's use. */
	details?: { updatedAt: string; version: string };
	/** The card it was made from. */
	card: string;
	created_at: string;
};

/**
 * One use. From the decision log: `keys`, the call's argument names, and `inverse`, the call that takes it back when it has one. From an older
 * file: `args`, the call's arguments as canonical JSON cut at 1 KB, and for `grant: "words"` the owner's words the check quoted (`because`).
 * `source` is the entry the words check quoted.
 */
export type GrantUse = { id?: string; at: string; grant: string; persona: string; run: string; server: string; tool: string; keys?: string[]; inverse?: Inverse; args?: string; because?: string; source?: string; ran?: Ran };

/**
 * How a use's call ended, from its `ran` line (recordRan): `went` when the tool answered without an error, `failed` when it was refused, failed,
 * was cut off or blocked after the use was written. A use with neither (bots stopped during the call, or a use from before outcomes were kept)
 * is not known to have run, so it has no Undo.
 */
export type Ran = "went" | "failed";

const file = (house: House) => path.join(house.runsDir(), "grants.json");
const usesDir = (house: House) => path.join(house.runsDir(), "grants");

export function isGrant(g: unknown): g is Grant {
	if (!isObj(g)) return false;
	if (!isStr(g.id) || !isStr(g.persona) || !isStr(g.server) || !isStr(g.tool) || !isStr(g.card) || !isStr(g.created_at) || !isObj(g.pinned)) return false;
	if (g.via !== undefined && g.via !== "connection") return false;
	if (g.via === "connection" && !isStr(g.def_hash)) return false;
	if (g.deny !== undefined && !(isObj(g.deny) && Object.values(g.deny).every(Array.isArray))) return false;
	return true;
}

/** The grants on file; a file that does not parse grants nothing, and a malformed entry is skipped. */
export function readGrants(house: House): Grant[] {
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(file(house), "utf8"));
	} catch {
		return [];
	}
	return isObj(raw) && Array.isArray(raw.grants) ? raw.grants.filter(isGrant) : [];
}

const save = (house: House, grants: Grant[]) => writeAtomic(file(house), JSON.stringify({ grants }, null, 2));

/** Why a grant cannot be made from this card with these pinned keys, or undefined. */
export function grantProblem(house: House, c: McpCard, keys: unknown, deny?: unknown): string | undefined {
	if (!Array.isArray(keys) || !keys.every(isStr)) return "always.keys must be a list of argument names";
	const unknown = keys.filter((k) => !Object.hasOwn(c.args, k));
	if (unknown.length) return `the call has no argument ${unknown.map((k) => escapeControls(k)).join(", ")}`;
	if (deny !== undefined) {
		if (!isObj(deny)) return "always.deny must map argument names to lists of values";
		for (const [k, vals] of Object.entries(deny)) {
			if (!Object.hasOwn(c.args, k)) return `the call has no argument ${escapeControls(k)}`;
			if (keys.includes(k)) return `${escapeControls(k)} is pinned, so it needs no values to refuse`;
			if (!Array.isArray(vals) || !vals.length || vals.length > MAX_DENY || !vals.every((v) => isStr(v) || typeof v === "number")) return `always.deny.${escapeControls(k)} must be a list of 1 to ${MAX_DENY} texts or numbers`;
		}
	}
	if (c.via === "connection" && !c.def_hash) return "this card has no definition hash to bind a grant to";
	if (readGrants(house).length >= MAX_GRANTS) return `${MAX_GRANTS} grants are kept already; revoke one first`;
	return undefined;
}

/** Adds the grant the owner asked for on an approved card. A grant with the same persona, call and pinned values replaces the old one. */
export function addGrant(house: House, c: McpCard, keys: string[], now: number, deny?: Record<string, unknown[]>): Grant {
	const pinned = Object.fromEntries([...new Set(keys)].sort().map((k) => [k, c.args[k]]));
	const refused = deny && Object.keys(deny).length ? Object.fromEntries(Object.entries(deny).map(([k, v]) => [k, [...new Map(v.map((x) => [canonical(x), x])).values()]])) : undefined;
	const g: Grant = {
		id: `grant_${ulid(now)}`,
		persona: c.persona,
		server: c.server,
		tool: c.tool,
		...(c.via === "connection" ? { via: "connection" as const, def_hash: c.def_hash } : {}),
		...(c.details ? { details: { updatedAt: c.details.updatedAt, version: c.details.version } } : {}),
		pinned,
		...(refused ? { deny: refused } : {}),
		card: c.id,
		created_at: localIso(now),
	};
	const same = (x: Grant) => x.persona === g.persona && x.server === g.server && x.tool === g.tool && (x.via ?? "") === (g.via ?? "") && canonical(x.pinned) === canonical(g.pinned) && canonical(x.deny ?? {}) === canonical(g.deny ?? {});
	save(house, [...readGrants(house).filter((x) => !same(x)), g]);
	return g;
}

/** Removes every grant of a persona that was deleted, so one made again under its id starts with none. Returns the grants removed. */
export function forgetGrants(house: House, persona: string): Grant[] {
	const all = readGrants(house);
	const gone = all.filter((g) => g.persona === persona);
	if (gone.length) save(house, all.filter((g) => g.persona !== persona));
	return gone;
}

/** Removes a grant; false when there was none of that id. */
export function revokeGrant(house: House, id: string): boolean {
	const all = readGrants(house);
	const left = all.filter((g) => g.id !== id);
	if (left.length === all.length) return false;
	save(house, left);
	return true;
}

export type Call = { persona: string; server: string; tool: string; args: JsonObject; via?: "connection"; def_hash?: string };

/** The grant that covers a call: same persona, call and kind, the definition unchanged for a connection, and every pinned argument equal. `anyDef` leaves the definition out: the decision log's "a grant would have, but the definition changed". */
export function matchGrant(grants: readonly Grant[], call: Call, anyDef = false): Grant | undefined {
	return grants.find(
		(g) =>
			g.persona === call.persona &&
			g.server === call.server &&
			g.tool === call.tool &&
			(g.via ?? "") === (call.via ?? "") &&
			(anyDef || g.via !== "connection" || (!!call.def_hash && g.def_hash === call.def_hash)) &&
			Object.entries(g.pinned).every(([k, v]) => Object.hasOwn(call.args, k) && canonical(call.args[k]) === canonical(v)) &&
			Object.entries(g.deny ?? {}).every(([k, vals]) => !holds(call.args[k], vals)),
	);
}

/** Whether a value is, or as a list contains, one of `vals` (compared as canonical JSON). */
function holds(v: unknown, vals: readonly unknown[]): boolean {
	const no = new Set(vals.map(canonical));
	return (Array.isArray(v) ? v : [v]).some((x) => no.has(canonical(x)));
}

/** The uses in the older files (runs/grants/<date>.jsonl, from before the decision log held them) of the days from `since` to `now`, oldest first. */
function oldUses(house: House, since: number, now: number): GrantUse[] {
	const out: GrantUse[] = [];
	const days: string[] = [];
	for (let t = now; ; t -= 86_400_000) {
		days.push(localDate(t));
		if (t < since) break;
	}
	for (const day of [...new Set(days)].reverse()) {
		let text = "";
		try {
			text = fs.readFileSync(path.join(usesDir(house), `${day}.jsonl`), "utf8");
		} catch {
			continue;
		}
		for (const line of text.split("\n")) {
			if (!line) continue;
			try {
				const u = JSON.parse(line) as GrantUse;
				if (isStr(u.grant) && isStr(u.at) && isStr(u.persona) && Date.parse(u.at) >= since) out.push(u);
			} catch {}
		}
	}
	return out;
}

/** A use as the decision log has it: an `allowed` line of a grant or the words check that names its use. */
function useOf(d: Decision): GrantUse | undefined {
	if (d.kind !== "allowed" || !d.use || (d.source !== "grant" && d.source !== "words")) return undefined;
	const cut = d.op.indexOf("/");
	return {
		id: d.use,
		at: d.at,
		grant: d.source === "words" ? "words" : (d.grant ?? ""),
		persona: d.persona,
		run: d.run,
		server: cut < 0 ? d.op : d.op.slice(0, cut),
		tool: cut < 0 ? "" : d.op.slice(cut + 1),
		...(d.args ? { keys: d.args.keys } : {}),
		...(d.inverse ? { inverse: d.inverse } : {}),
		...(d.source === "words" && d.reason.startsWith("quoted from ") ? { source: d.reason.slice("quoted from ".length) } : {}),
	};
}

/** The uses from `since` on, newest first, at most `cap`: the decision log's, then the older files' (no use is in both). */
function usesSince(house: House, since: number, now: number, cap: number): GrantUse[] {
	const out: GrantUse[] = [];
	// A `ran` line is written after its use's `allowed` line, so the backward read meets it first.
	const ran = new Map<string, Ran>();
	scanBack(house, since, now, (d) => {
		if (d.kind === "ran" && d.use && (d.outcome === "went" || d.outcome === "failed")) {
			if (!ran.has(d.use)) ran.set(d.use, d.outcome);
			return true;
		}
		const u = useOf(d);
		if (u) out.push(u.id && ran.has(u.id) ? { ...u, ran: ran.get(u.id) } : u);
		return out.length < cap;
	});
	for (const u of oldUses(house, since, now).reverse()) {
		if (out.length >= cap) break;
		out.push(u);
	}
	return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, cap);
}

/** The uses from `since` on: what the hourly cap and the Approvals page count. */
export function readUses(house: House, since: number, now: number): GrantUse[] {
	return usesSince(house, since, now, 10_000);
}

/**
 * Whether a grant covers this call now: the grant that matches, under its hourly cap, recorded as used; or why it does not run on the grant
 * (`capped`), or nothing when no grant matches. The use is written before the call runs, so a crash counts it.
 */
export async function useGrant(house: House, call: Call & { run: string }, now: number, current?: (g: Grant) => Promise<boolean>): Promise<{ grant: Grant; use: string } | { capped: Grant } | { changed: Grant } | undefined> {
	const g = matchGrant(readGrants(house), call);
	if (!g) return undefined;
	if (readUses(house, now - 3_600_000, now).filter((u) => u.grant === g.id).length >= GRANT_PER_HOUR) return { capped: g };
	// A grant bound to a workflow's version holds only while the workflow is that version; one that cannot be read does not hold either.
	if (g.details && !(current && (await current(g)))) return { changed: g };
	return { grant: g, use: recordUse(house, call, g.id, now) };
}

/**
 * Writes one use as the decision log's `allowed` line: a grant's, or `words` when the owner's own words in the run covered the call
 * (src/call-check.ts, `source` the entry it quoted). Throws when the line cannot be written, so the call does not run uncounted.
 */
export function recordUse(house: House, call: Call & { run: string }, grant: string, now: number, words?: { source: string }): string {
	const id = `use_${ulid(now)}`;
	const inverse = inverseOfCall(call.tool, call.args);
	writeDecision(
		house,
		{
			kind: "allowed",
			source: words ? "words" : "grant",
			persona: call.persona,
			run: call.run,
			op: `${call.server}/${call.tool}`,
			reason: words ? `quoted from ${words.source}` : "standing grant",
			...(words ? {} : { grant }),
			use: id,
			args: call.args,
			...(inverse ? { inverse } : {}),
		},
		now,
	);
	return id;
}

/**
 * Writes how a use's call ended, once the tool's result is in: the decision log's `ran` line with the use's id. Never throws: a use with no
 * `ran` line has no Undo, which is the safe side.
 */
export function recordRan(house: House, u: { use: string; source: "grant" | "words"; persona: string; run: string; op: string }, ok: boolean, why: string, now: number): void {
	recordDecision(house, { kind: "ran", source: u.source, persona: u.persona, run: u.run, op: u.op, use: u.use, outcome: ok ? "went" : "failed", reason: ok ? "" : why }, now);
}

/** The uses of the last `days` days, newest first, at most `cap`: what Activity lists. */
export function recentUses(house: House, now: number, days = 14, cap = 200): GrantUse[] {
	return usesSince(house, now - days * 86_400_000, now, cap);
}

/** A grant as the Approvals page lists it: its pinned values escaped, with its uses in the last day. */
export function grantJson(house: House, g: Grant, now: number, day: readonly GrantUse[] = readUses(house, now - 86_400_000, now)) {
	const uses = day.filter((u) => u.grant === g.id).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
	const shown = (v: unknown) => escapeControls(JSON.stringify(v) ?? "null");
	return {
		id: g.id,
		persona: g.persona,
		server: g.server,
		tool: g.tool,
		via: g.via ?? null,
		pinned: Object.entries(g.pinned).map(([k, v]) => ({ key: escapeControls(k), value: shown(v) })),
		deny: Object.entries(g.deny ?? {}).map(([k, v]) => ({ key: escapeControls(k), values: v.map(shown) })),
		created_at: g.created_at,
		uses_today: uses.length,
		last_used: uses.at(-1)?.at ?? null,
	};
}
