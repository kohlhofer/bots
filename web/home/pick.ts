// Who a message written to Anyone goes to: a match of its words against the bots' names and descriptions, made in the page and shown before it is
// sent. The same text and the same bots always give the same answer; no model is asked. Pure.
export type Candidate = { id: string; name?: string | null; description?: string };

const ADMIN = "admin";
const STOP = new Set("a an and are as at be but by can could do does for from get give go has have help her him his how i if in into is it its just let like make me my need not of on or our out please she should so some tell than that the their them then there these they this to today tomorrow up us want was we were what when where which who will with would you your bot bots house owner anyone answer answers message messages asks ask whoever writes write".split(" "));

/** A word without its common English endings, so "planning" meets "plans" and "recipes" meets "recipe". */
function stem(w: string): string {
	let s = w;
	for (const end of ["ings", "ing", "ers", "er", "ies", "ed", "es", "s"]) if (s.length - end.length >= 3 && s.endsWith(end)) { s = s.slice(0, -end.length); break; }
	if (s.length > 3 && s[s.length - 1] === s[s.length - 2]) s = s.slice(0, -1);
	return s.length > 3 && /[ey]$/.test(s) ? s.slice(0, -1) : s;
}
const wordsOf = (t: string) => (t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1 && !STOP.has(w));
const stems = (t: string) => new Set(wordsOf(t).map(stem));

/** Whether the text is about making or changing a bot, which is the admin's work: it says bot, or asks for "someone to plan dinners". */
export const aboutBots = (text: string) => /\b(want|need|like|have|get me|find me|give me|make me)\s+(some(one|body))\s+(to|who|that)\b/i.test(text) || /\b(make|makes|create|add|build|set up|change|edit|rename|delete|remove|give|need|want|new)\b[^.?!\n]{0,60}\b(bots?|personas?|assistants?)\b/i.test(text);

/** Whether the text names this bot, by its name or id, as whole words. */
function names(text: string, c: Candidate): boolean {
	const flat = " " + (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ") + " ";
	return [c.id, c.name ?? ""].some((n) => { const w = (n.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" "); return w.length > 1 && flat.includes(" " + w + " "); });
}

/**
 * The bot the text goes to. One it names; else the admin when it is about making or changing a bot; else the one whose name and description share
 * the most with it (a word few bots use counts for more); else the bot written to last; else the first that is not the admin. The admin gets what
 * is not about bots only in a house with nobody else. "" in a house with no bots.
 */
export function pickBot(text: string, bots: readonly Candidate[], last = ""): string {
	const admin = bots.some((b) => b.id === ADMIN);
	const others = bots.filter((b) => b.id !== ADMIN);
	const bots_ = aboutBots(text);
	const named = others.filter((b) => names(text, b));
	if (named.length === 1 && !bots_) return named[0].id;
	if (admin && (bots_ || !others.length)) return ADMIN;
	const fallback = others.some((b) => b.id === last) ? last : (others.find((b) => b.id === "chief") ?? others[0])?.id ?? "";
	const said = stems(text);
	const known = (named.length ? named : others).map((b) => ({ id: b.id, name: stems(b.id + " " + (b.name ?? "")), about: stems(b.description ?? "") }));
	const rarity = (w: string) => 1 / known.filter((k) => k.name.has(w) || k.about.has(w)).length;
	let best = { id: fallback, score: 0 };
	for (const k of known) {
		let score = 0;
		for (const w of said) score += k.name.has(w) ? 3 * rarity(w) : k.about.has(w) ? rarity(w) : 0;
		if (score > best.score + 1e-9 || (score > 0 && Math.abs(score - best.score) < 1e-9 && k.id === fallback)) best = { id: k.id, score };
	}
	return best.id;
}
