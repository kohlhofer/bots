// How often the owner approved the same call before (the same bot, server and tool), read from the answered cards: the page offers "Always allow"
// after the third time, with the arguments that were the same every time pinned. It only offers: a grant is still made by the owner's own answer
// on a card (src/mcp-cards.ts), through the same checks.
import fs from "node:fs";
import path from "node:path";
import { canonical, readCard, type McpCard } from "./approval.ts";
import type { House } from "./house.ts";

/** From how many approvals in a row the page offers it. */
export const OFFER_AFTER = 3;
/** How many answered cards are looked at, newest first: a habit is recent. */
const LOOK_AT = 300;

type Past = Pick<McpCard, "persona" | "server" | "tool" | "via" | "def_hash" | "decision" | "args">;
/** An answered card does not change, so each file is read once. By its path; the oldest go when it is full. */
const seen = new Map<string, Past | null>();
const SEEN_MAX = 2000;

function past(house: House, dir: string, name: string): Past | null {
	const file = path.join(dir, name);
	const had = seen.get(file);
	if (had !== undefined) return had;
	const c = readCard(house, name.slice(0, -5));
	const p = c?.done ? { persona: c.card.persona, server: c.card.server, tool: c.card.tool, via: c.card.via, def_hash: c.card.def_hash, decision: c.card.decision, args: c.card.args } : null;
	if (seen.size >= SEEN_MAX) seen.delete(seen.keys().next().value!);
	seen.set(file, p);
	return p;
}

/**
 * What the page is told of a waiting card: `times`, the approvals of this call since the owner last refused it, and `same`, the names of the
 * arguments that held this card's own value every time. Undefined when there is nothing to offer: fewer than three, a call that can never be allowed
 * always (a plugin's, one that could not be read), or a call whose every argument changes, since nothing would be left to pin.
 */
export function approvedBefore(house: House, c: McpCard): { times: number; same: string[] } | undefined {
	if (c.via === "plugin" || c.unknown || c.approved_at) return undefined;
	const dir = path.join(house.runsDir(), "proposals", "mcp", "done");
	let names: string[];
	try {
		names = fs.readdirSync(dir).filter((n) => /^mcp_[0-9A-Z]{26}\.json$/.test(n));
	} catch {
		return undefined;
	}
	const keys = Object.keys(c.args);
	let same = keys;
	let times = 0;
	for (const n of names.sort().reverse().slice(0, LOOK_AT)) {
		const p = past(house, dir, n);
		if (!p || p.persona !== c.persona || p.server !== c.server || p.tool !== c.tool || p.via !== c.via || p.def_hash !== c.def_hash) continue;
		if (p.decision === "rejected") break;
		if (p.decision !== "approved") continue;
		times++;
		same = same.filter((k) => k in p.args && canonical(p.args[k]) === canonical(c.args[k]));
	}
	return times >= OFFER_AFTER && (same.length || !keys.length) ? { times, same } : undefined;
}
