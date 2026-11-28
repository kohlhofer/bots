// Text a persona wrote, before it reaches the owner: control, bidi and zero-width characters can disguise what it says.
// The set is the retired Rust daemon's `hidden` and the opencode plugin's `HIDDEN`: C0 and C1 controls except newline and tab, DEL, the line and
// paragraph separators, bidi marks, embeddings, overrides and isolates, zero-width and invisible operators, fillers
// that render blank, tag characters and the supplementary variation selectors. U+FE00 to U+FE0F stay.

const SET =
	"\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u034f\\u061c\\u115f\\u1160\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\u3164\\ufeff\\uffa0\\u{e0000}-\\u{e007f}\\u{e0100}-\\u{e01ef}";
export const HIDDEN = new RegExp(`[${SET}]`, "u");
const HIDDEN_ALL = new RegExp(`[${SET}]`, "gu");

export const hasHidden = (s: string): boolean => HIDDEN.test(s);

/** Every hidden character written as `\u{XXXX}` (upper-case hex, at least four digits). */
export function escapeControls(s: string): string {
	return s.replace(HIDDEN_ALL, (c) => `\\u{${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}}`);
}

/** Text someone else wrote, every line behind `> `, hidden characters escaped, so a header in it cannot pass for ours. */
export function quote(text: string): string {
	return text
		.trimEnd()
		.split("\n")
		.map((l) => (l ? `> ${escapeControls(l)}` : ">"))
		.join("\n");
}

/** At most `max` UTF-8 bytes, cut on a character boundary. */
export function truncateBytes(s: string, max: number): string {
	if (Buffer.byteLength(s) <= max) return s;
	let out = "";
	let n = 0;
	for (const c of s) {
		const b = Buffer.byteLength(c);
		if (n + b > max) break;
		out += c;
		n += b;
	}
	return out;
}

/** Characters as the daemon counts them (Unicode scalar values). */
export const chars = (s: string): number => [...s].length;
/** At most n characters (code points, so a surrogate pair is never cut), with an ellipsis when it cut. */
export const clip = (s: string, n: number): string => (chars(s) > n ? `${[...s].slice(0, n).join("")}…` : s);
