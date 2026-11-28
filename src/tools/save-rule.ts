// Why a run may not write what outlives it (memory, skills, schedules) itself: the one rule the tool hook and bots_remember share.
import type { RunState } from "../docs.ts";
import type { HeldWhy } from "../notes.ts";
import type { Persona } from "../persona.ts";
import type { ToolEnv } from "./common.ts";

/**
 * A run that opened a web page saves nothing of its own. A run that read outside text saves nothing when the persona holds a plugin tool that acts
 * outside the house. An untrusted run (not an upkeep or a weekly review) of a persona holding a gated tool saves nothing either: what it saved
 * could later steer that tool. `held` is what the run started with or what persona.md says now.
 */
export function saveBlock(env: Pick<ToolEnv, "gate" | "plugins">, run: RunState | undefined, persona: Persona): HeldWhy | undefined {
	if (run?.browsed === true) return "browsed";
	if (run?.tainted === true && persona.tools.some((t) => env.plugins?.catalog.get(t)?.effect === "write")) return "tainted";
	const upkept = run?.triggers.includes("upkeep") || run?.triggers.includes("reflect");
	const held = run?.heldGated === true || env.gate.holdsGated(persona);
	if (!upkept && run?.trusted !== true && held) return "untrusted";
	return undefined;
}
