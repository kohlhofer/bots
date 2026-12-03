// Names and hues: how a persona is shown (its name, else its id; the owner is "you") and the hue of its avatar.
import { S } from "../data/cache.ts";

/** A persona's hue: a hash of the id stepped by the golden angle, skipping the olive band; the same for an id everywhere. */
export function hue(id: string): number {
	let x = (0x811c9dc5 ^ 1) >>> 0;
	for (const c of id) { x ^= c.codePointAt(0)!; x = Math.imul(x, 0x01000193) >>> 0; }
	x ^= x >>> 16; x = Math.imul(x, 0x45d9f3b) >>> 0; x ^= x >>> 16;
	const t = ((((x >>> 0) % 360) * 137.508) % 360) * 300 / 360;
	return Math.round(t < 40 ? t : t + 60);
}
/** The name from its persona.md, else its id; the owner (S.owner, from /api/personas) is "you". Links and API calls keep the id. */
export function who(id: string): string {
	if (id === S.owner.id) return "you";
	const p = (S.personas as { id: string; name?: string | null }[]).find((x) => x.id === id);
	return p && p.name ? p.name : id;
}
/** Whether an id names a persona of this house, one with an error in its persona.md included. */
export const isPersona = (id: string) => (S.personas as { id: string }[]).some((p) => p.id === id) || id in S.errors;
