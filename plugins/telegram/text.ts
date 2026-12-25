// The words that go to Telegram and the words that come from it: splitting a long answer, and reading whom a message is for.

/** Characters (UTF-16 units, as Telegram counts them) of one message: under its limit of 4096. */
export const PART = 3900;
/** Messages one answer may take: past it the rest stays in bots. */
export const MAX_PARTS = 8;

/** Where to cut `s` at or before `max`: a paragraph's end, a line's, a sentence's, a space, and only then in the middle, never inside a character. */
function cutAt(s: string, max: number): number {
	const head = s.slice(0, max + 1);
	const least = Math.floor(max / 3);
	for (const [mark, keep] of [["\n\n", 0], ["\n", 0], [". ", 1], ["? ", 1], ["! ", 1], [" ", 0]] as const) {
		const i = head.lastIndexOf(mark);
		if (i >= least) return i + keep;
	}
	const c = s.charCodeAt(max - 1);
	return c >= 0xd800 && c <= 0xdbff ? max - 1 : max;
}

/** An answer as the messages it is sent as, each opening with whose it is; `rest` closes the last one when the answer is longer than MAX_PARTS of them. */
export function split(name: string, body: string, rest = "(The rest is in bots.)", part = PART): string[] {
	const out: string[] = [];
	let left = body.replace(/\r\n?/g, "\n").trim();
	const room = part - name.length - 20;
	while (left && out.length < MAX_PARTS) {
		const n = left.length <= room ? left.length : cutAt(left, room);
		out.push(left.slice(0, n).trimEnd());
		left = left.slice(n).trimStart();
	}
	if (left) out[out.length - 1] += `\n${rest}`;
	return out.map((t, i) => `${name}${out.length > 1 ? ` (${i + 1}/${out.length})` : ""}:\n${t}`);
}

export type Bot = { id: string; name: string };
const fold = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
/** The bot a word or a name means: its id or its name as the page shows it, in any case. */
export const botCalled = (bots: readonly Bot[], who: string): Bot | undefined => {
	const w = fold(who);
	return w ? (bots.find((b) => b.id === w) ?? bots.find((b) => fold(b.name) === w)) : undefined;
};

/** Whom a message names at its start (`gardener: …`, `@gardener …`) and the rest of it; `unknown` is an @name that is no bot. Anything else is a message to nobody in particular. */
export function addressed(bots: readonly Bot[], text: string): { bot?: Bot; text: string; unknown?: string } {
	const colon = /^@?([^:\n]{1,60}):\s*([\s\S]*)$/.exec(text);
	const named = colon && botCalled(bots, colon[1]);
	if (named) return { bot: named, text: colon[2].trim() };
	if (!text.startsWith("@")) return { text };
	// A name may have spaces: the longest one the text starts with is meant.
	const after = text.slice(1);
	const hits = bots.flatMap((b) => [b.id, b.name].filter((n) => fold(after.slice(0, n.length)) === fold(n) && (after.length === n.length || /[\s,]/.test(after[n.length]))).map((n) => ({ b, n })));
	const best = hits.sort((x, y) => y.n.length - x.n.length)[0];
	if (best) return { bot: best.b, text: after.slice(best.n.length).replace(/^[\s,]+/, "") };
	return { text, unknown: (/^\S{1,40}/.exec(after)?.[0] ?? "").replace(/[,.!?]+$/, "") };
}
