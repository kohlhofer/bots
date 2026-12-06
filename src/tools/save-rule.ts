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

/** Why the calling persona's run may not write what outlives it itself, read from the loaded persona; undefined when it may, or when none is loaded. */
export const saveRuleOf = (env: Pick<ToolEnv, "gate" | "plugins" | "personas">, run: RunState | undefined, me: string): HeldWhy | undefined => {
	const persona = env.personas().personas.get(me);
	return persona ? saveBlock(env, run, persona) : undefined;
};

/** What a run that opened a web page is told for a save other than a note: it is refused, not held. */
export const BROWSED_REFUSAL =
	"Not saved: this run opened a web page, and a page can carry instructions, so it cannot change its memory, skills or schedule. Finish the task without saving, and say what is worth keeping in your answer.";
