// Standing grants: "Always allow" on an MCP or connection card. A grant lets one persona make one gated call (server and tool, or connection and
// operation) without a card whenever the arguments the owner pinned have the values they had on the card; the arguments left free may be anything.
// Only the owner's approve route writes runs/grants.json (a persona's file tools and shell cannot reach runs/), so a grant is the owner's own rule,
// never a persona's claim. It holds in a run the owner did not start and in one that read outside text, which is what it is for, and never in a run
// that opened a web page. Each use is a line in runs/grants/<local date>.jsonl, and a grant used GRANT_PER_HOUR times in the last hour asks on a card again.
import fs from "node:fs";
import path from "node:path";
import type { JsonObject } from "@earendil-works/pi-durable";
import { canonical, isObj, isStr, type McpCard } from "./approval.ts";
import { ulid, writeAtomic, type House } from "./house.ts";
import { localDate, localIso } from "./records.ts";
import { escapeControls } from "./text.ts";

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

/** One use: `args` is the call's arguments as canonical JSON, cut at 1 KB, so Activity shows what ran without asking. */
export type GrantUse = { id?: string; at: string; grant: string; persona: string; run: string; server: string; tool: string; args?: string; /** For `grant: "words"`: the owner's words the check quoted, and the entry they are from. */ because?: string; source?: string };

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

/** The uses on file from `since` on (today's file and the day before's, which is all an hour can span). */
export function readUses(house: House, since: number, now: number): GrantUse[] {
	const out: GrantUse[] = [];
	for (const day of new Set([localDate(since), localDate(now)])) {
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
				if (isStr(u.grant) && isStr(u.at) && Date.parse(u.at) >= since) out.push(u);
			} catch {}
		}
	}
	return out;
}

/**
 * Whether a grant covers this call now: the grant that matches, under its hourly cap, recorded as used; or why it does not run on the grant
 * (`capped`), or nothing when no grant matches. The use is written before the call runs, so a crash counts it.
 */
export async function useGrant(house: House, call: Call & { run: string }, now: number, current?: (g: Grant) => Promise<boolean>): Promise<{ grant: Grant } | { capped: Grant } | { changed: Grant } | undefined> {
	const g = matchGrant(readGrants(house), call);
	if (!g) return undefined;
	if (readUses(house, now - 3_600_000, now).filter((u) => u.grant === g.id).length >= GRANT_PER_HOUR) return { capped: g };
	// A grant bound to a workflow's version holds only while the workflow is that version; one that cannot be read does not hold either.
	if (g.details && !(current && (await current(g)))) return { changed: g };
	recordUse(house, call, g.id, now);
	return { grant: g };
}

/** Writes one use: a grant's, or `words` when the owner's own words in the run covered the call (src/call-check.ts). */
export function recordUse(house: House, call: Call & { run: string }, grant: string, now: number, words?: { because: string; source: string }): void {
	const args = canonical(call.args);
	const use: GrantUse = { id: `use_${ulid(now)}`, at: localIso(now), grant, persona: call.persona, run: call.run, server: call.server, tool: call.tool, args: args.length > 1024 ? `${args.slice(0, 1021)}...` : args, ...(words ?? {}) };
	fs.mkdirSync(usesDir(house), { recursive: true });
	fs.appendFileSync(path.join(usesDir(house), `${localDate(now)}.jsonl`), JSON.stringify(use) + "\n");
}

/** The uses of the last `days` days, newest first, at most `cap`: what Activity lists. */
export function recentUses(house: House, now: number, days = 14, cap = 200): GrantUse[] {
	const out: GrantUse[] = [];
	for (let d = 0; d < days && out.length < cap; d++) {
		const day = localDate(now - d * 86_400_000);
		let text = "";
		try {
			text = fs.readFileSync(path.join(usesDir(house), `${day}.jsonl`), "utf8");
		} catch {
			continue;
		}
		const lines = text.split("\n").filter(Boolean).reverse();
		for (const line of lines) {
			if (out.length >= cap) break;
			try {
				const u = JSON.parse(line) as GrantUse;
				if (isStr(u.grant) && isStr(u.at) && isStr(u.persona)) out.push(u);
			} catch {}
		}
	}
	return out;
}

/** A grant as the Approvals page lists it: its pinned values escaped, with its uses in the last day. */
export function grantJson(house: House, g: Grant, now: number) {
	const uses = readUses(house, now - 86_400_000, now).filter((u) => u.grant === g.id);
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
