// A line diff for persona proposals: unified format, three lines of context (as the retired Rust daemon made them).
import { truncateBytes } from "./text.ts";
export type Diff = { text: string; additions: number; deletions: number };
type Op = { k: "same"; i: number } | { k: "del"; i: number } | { k: "add"; j: number };

/** Above this many line pairs the diff shows every old line removed and every new line added. */
const MAX_CELLS = 4_000_000;
const CONTEXT = 3;

const lines = (s: string) => (s === "" ? [] : s.replace(/\n$/, "").split("\n"));

function ops(a: string[], b: string[]): Op[] {
	const n = a.length;
	const m = b.length;
	if (n * m > MAX_CELLS) return [...a.map((_, i) => ({ k: "del", i }) as Op), ...b.map((_, j) => ({ k: "add", j }) as Op)];
	const w = m + 1;
	const lcs = new Uint32Array((n + 1) * w);
	for (let i = n - 1; i >= 0; i--)
		for (let j = m - 1; j >= 0; j--) lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
	const out: Op[] = [];
	let i = 0;
	let j = 0;
	while (i < n || j < m) {
		if (i < n && j < m && a[i] === b[j]) {
			out.push({ k: "same", i });
			i++;
			j++;
		} else if (j < m && (i === n || lcs[i * w + j + 1] > lcs[(i + 1) * w + j])) out.push({ k: "add", j: j++ });
		else out.push({ k: "del", i: i++ });
	}
	return out;
}

export function unified(oldText: string, newText: string): Diff {
	const a = lines(oldText);
	const b = lines(newText);
	const o = ops(a, b);
	const changed = o.map((x, k) => (x.k === "same" ? -1 : k)).filter((k) => k >= 0);
	let text = "";
	let additions = 0;
	let deletions = 0;
	let k = 0;
	while (k < changed.length) {
		const start = Math.max(0, changed[k] - CONTEXT);
		let end = changed[k];
		while (k < changed.length && changed[k] <= end + 2 * CONTEXT + 1) end = changed[k++];
		const stop = Math.min(end + CONTEXT + 1, o.length);
		const hunk = o.slice(start, stop);
		const before = o.slice(0, start);
		const ai = before.filter((x) => x.k !== "add").length;
		const bi = before.filter((x) => x.k !== "del").length;
		const aLen = hunk.filter((x) => x.k !== "add").length;
		const bLen = hunk.filter((x) => x.k !== "del").length;
		text += `@@ -${ai + (aLen > 0 ? 1 : 0)},${aLen} +${bi + (bLen > 0 ? 1 : 0)},${bLen} @@\n`;
		for (const x of hunk) {
			if (x.k === "same") text += ` ${a[x.i]}\n`;
			else if (x.k === "del") {
				text += `-${a[x.i]}\n`;
				deletions++;
			} else {
				text += `+${b[x.j]}\n`;
				additions++;
			}
		}
	}
	return { text, additions, deletions };
}

/** The unified diff, cut at `max` bytes on a line, for a log line. */
export function cappedDiff(before: string, after: string, max: number): string {
	const d = unified(before, after).text;
	if (Buffer.byteLength(d) <= max) return d;
	const cut = truncateBytes(d, max);
	return `${cut.slice(0, cut.lastIndexOf("\n") + 1)}… (diff cut at ${max / 1024} KB)\n`;
}
