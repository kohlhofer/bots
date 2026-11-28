// An example plugin: one tool, the moon's phase on a date, worked out on this computer with no program and no network.
// Copy this folder to start a plugin; see docs/plugins.md. It is written to load from anywhere: the one import is a type, erased before the file
// runs, so it needs no package and no path to this repo at runtime. `parameters` is plain JSON Schema and a result comes from env.text.
import type { Plugin } from "../../src/plugin-api.ts";

const SYNODIC_DAYS = 29.530588853;
/** A new moon: 2000-01-06 18:14 UTC. */
const NEW_MOON = Date.UTC(2000, 0, 6, 18, 14);
const NAMES = ["new moon", "waxing crescent", "first quarter", "waxing gibbous", "full moon", "waning gibbous", "last quarter", "waning crescent"];

/** The phase on a day: its name and the lit fraction, 0 to 1. */
export function phase(ms: number): { name: string; lit: number } {
	const age = ((((ms - NEW_MOON) / 86_400_000) % SYNODIC_DAYS) + SYNODIC_DAYS) % SYNODIC_DAYS;
	const lit = (1 - Math.cos((2 * Math.PI * age) / SYNODIC_DAYS)) / 2;
	return { name: NAMES[Math.round((age / SYNODIC_DAYS) * 8) % 8], lit };
}

const plugin: Plugin = {
	name: "moon",
	description: "An example: the moon's phase on a date.",
	tools: (env) => [
		{
			tool: {
				name: "moon_phase",
				description: "The moon's phase on a date, worked out on this computer: its name and how much of it is lit.",
				parameters: { type: "object", properties: { date: { type: "string", description: "YYYY-MM-DD; default today, local time." } }, additionalProperties: false },
				replay: "safe",
				execute: async ({ date }: { date?: string }) => {
					const ms = date === undefined ? env.now() : Date.parse(`${date}T12:00:00`);
					if (!Number.isFinite(ms)) return { ...env.text(`Not worked out: ${String(date).slice(0, 40)} is not a date like 2026-11-21.`), isError: true };
					const p = phase(ms);
					return env.text(`${date ?? "Today"}: ${p.name}, ${Math.round(p.lit * 100)}% lit.`);
				},
			},
			guide: "moon_phase(date?): the moon's phase on a date, worked out here.",
			label: "Moon",
			line: "Says the moon's phase on a date",
			effect: "read",
			taints: false,
			workers: true,
		},
	],
};

export default plugin;
