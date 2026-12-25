// Why a run may not write what outlives it (memory, skills, schedules) itself: the one rule the tool hook and bots_remember share.
import type { RunState } from "../docs.ts";
import type { HeldWhy } from "../notes.ts";
import type { Persona } from "../persona.ts";
import type { ToolEnv } from "./common.ts";

/**
 * A run that opened a web page saves nothing of its own. A run of a persona holding a gated tool (a gated MCP tool, a connection write or a
 * plugin tool that acts outside the house) saves nothing once it read outside text, whoever started it, nor when it is untrusted (an upkeep and a
 * weekly review excepted): what it saved could later steer that tool. `held` is what the run started with or what persona.md says now.
 */
export function saveBlock(env: Pick<ToolEnv, "gate">, run: RunState | undefined, persona: Persona): HeldWhy | undefined {
	if (run?.browsed === true) return "browsed";
	const held = run?.heldGated === true || env.gate.holdsGated(persona);
	if (run?.tainted === true && held) return "tainted";
	const upkept = run?.triggers.includes("upkeep") || run?.triggers.includes("reflect");
	if (!upkept && run?.trusted !== true && held) return "untrusted";
	return undefined;
}

/** Why the calling persona's run may not write what outlives it itself, read from the loaded persona; undefined when it may, or when none is loaded. */
export const saveRuleOf = (env: Pick<ToolEnv, "gate" | "personas">, run: RunState | undefined, me: string): HeldWhy | undefined => {
	const persona = env.personas().personas.get(me);
	return persona ? saveBlock(env, run, persona) : undefined;
};

/** What a run that opened a web page is told for a save other than a note: it is refused, not held. */
export const BROWSED_REFUSAL =
	"Not saved: this run opened a web page, and a page can carry instructions, so it cannot change its memory, skills or schedule. Finish the task without saving, and say what is worth keeping in your answer.";
