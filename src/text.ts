// Text a persona wrote, before it reaches the owner: control, bidi and zero-width characters can disguise what it says.
// The set is the retired Rust daemon's `hidden` and the opencode plugin's `HIDDEN`: C0 and C1 controls except newline and tab, DEL, the line and
// paragraph separators, bidi marks, embeddings, overrides and isolates, zero-width and invisible operators, fillers
// that render blank, tag characters and the supplementary variation selectors. U+FE00 to U+FE0F stay.
// Below them, the small helpers many files share (words, dates, a JSON object, a hash), so none keeps a copy of its own.
import { createHash } from "node:crypto";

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

/** Lowercased words and numbers, with a light plural strip, so `deploys` finds `deploy`. */
export function terms(text: string): string[] {
	const out: string[] = [];
	for (const m of text.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").matchAll(/[\p{L}\p{N}]+/gu)) {
		let w = m[0];
		if (w.length < 2 && !/\d/.test(w)) continue;
		if (w.length > 4 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
		else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
		out.push(w);
	}
	return out;
}

export const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A number zero padded to `w` digits. */
export const pad = (n: number, w = 2): string => String(n).padStart(w, "0");
/** `Tue 17 Nov 14:02`, local time. */
export const stamp = (ms: number): string => {
	const d = new Date(ms);
	return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
/** `Tue 14:02`, local time. */
export const shortStamp = (ms: number): string => {
	const d = new Date(ms);
	return `${DAYS[d.getDay()]} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** A JSON object: not null, not an array. */
export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** The SHA-256 of text or bytes, in hex. */
export const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
