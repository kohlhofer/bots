// The spend caps in words (src/spend.ts): what the model used today and this month against the house's caps and each persona's own. A line
// is shown from 80% of a cap (near) and at it (reached); under that the page says nothing on Home.
import { who } from "./people.ts";
import type { PersonaFull, Spend, SpendLine } from "./types.ts";

/** Tokens, short: 950, 12k, 1.2M. */
export function tokensShort(n: number): string {
	if (n < 1000) return String(Math.round(n));
	if (n < 1_000_000) return Math.round(n / 1000) + "k";
	const m = n / 1_000_000;
	return (m < 10 ? m.toFixed(1).replace(/\.0$/, "") : String(Math.round(m))) + "M";
}

/** A price, when the model has one: " (about $1.25)"; nothing for a model with no price (a local server). */
export const usdWords = (cost: number): string => (cost > 0 ? " (about $" + (cost < 0.01 ? "0.01" : cost.toFixed(2)) + ")" : "");

/** "1.2M of 5M tokens", or "1.2M tokens" with no cap. */
export const useWords = (l: SpendLine): string => tokensShort(l.tokens) + (l.cap != null ? " of " + tokensShort(l.cap) : "") + " tokens";

export type SpendNote = { key: string; level: "near" | "reached"; text: string; persona?: string };

/** What Home says about the caps: the house's day and month, then each persona near or at its own. Empty when every cap is under 80%. */
export function spendNotes(spend: Spend | null | undefined, personas: readonly PersonaFull[]): SpendNote[] {
	const out: SpendNote[] = [];
	const say = (l: SpendLine, key: string, reached: string, near: string, persona?: string) => {
		if (l.level === "ok" || l.cap == null) return;
		out.push({ key, level: l.level, text: (l.level === "reached" ? reached : near) + ": " + useWords(l), ...(persona ? { persona } : {}) });
	};
	if (spend) {
		say(spend.today, "day", "The house used its tokens for today", "The house is near its tokens for today");
		say(spend.month, "month", "The house used its tokens for this month", "The house is near its tokens for this month");
	}
	for (const p of personas) if (p.spend) say(p.spend, "p:" + p.id, who(p.id) + " used its tokens for today", who(p.id) + " is near its tokens for today", p.id);
	return out;
}

/** Whether a reached cap holds this persona's unattended work now: the house's day or month, or its own day. */
export const capHolds = (spend: Spend | null | undefined, p: { spend?: SpendLine }): boolean => spend?.today.level === "reached" || spend?.month.level === "reached" || p.spend?.level === "reached";
