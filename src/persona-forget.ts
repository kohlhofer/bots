// A deleted persona's state in runs/, forgotten at the delete (Runtime.archivePersona), so a persona made again under the same id inherits
// none of it: its standing grants and Keep its notes go, its cards still waiting (MCP calls, held notes, held skill and schedule changes) end
// as stale, and its open surfaces expire. The owner pause and the failure mute are forgotten by the sweep instead (src/holds.ts).
import { recordDecision } from "./decisions.ts";
import { forgetGrants } from "./grants.ts";
import { forgetSaves } from "./held-saves.ts";
import type { House } from "./house.ts";
import type { McpCards } from "./mcp-cards.ts";
import { forgetNotes } from "./notes.ts";
import { expireSurfaces } from "./surface.ts";

export type ForgetEnv = {
	house: House;
	now(): number;
	log(line: string): void;
	emit(type: string, persona: string | null, run: string | null, data: unknown): void;
	mcpCards: Pick<McpCards, "forget">;
};

/** Each step is its own, so one that fails is logged and the others still run; the persona is archived either way. */
export function forgetPersona(env: ForgetEnv, t: string): void {
	const why = `${t} was deleted`;
	const removed = (c: { id: string; persona: string; run: string }) => env.emit("approval.removed", c.persona, c.run || null, { id: c.id });
	const steps: [string, () => number][] = [
		[
			"grants",
			() => {
				const gone = forgetGrants(env.house, t);
				for (const g of gone) recordDecision(env.house, { kind: "grant-revoked", source: "grant", persona: t, run: "", op: `${g.server}/${g.tool}`, reason: why, grant: g.id, by: "bots" }, env.now());
				if (gone.length) env.emit("grant.changed", t, null, { persona: t });
				return gone.length;
			},
		],
		["mcp cards", () => env.mcpCards.forget(t, why)],
		["held notes", () => forgetNotes({ house: env.house, now: env.now, changed: removed }, t, why)],
		["held saves", () => forgetSaves({ house: env.house, now: env.now, log: env.log, changed: removed }, t, why)],
		["surfaces", () => expireSurfaces(env.house, t, env.now())],
	];
	for (const [what, step] of steps) {
		try {
			const n = step();
			if (n) env.log(`EVENT forgot ${n} ${what} of deleted ${t}`);
		} catch (err) {
			env.log(`ERROR forgetting the ${what} of deleted ${t}: ${(err as Error).message}`);
		}
	}
}
