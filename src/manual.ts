// The docs a persona can read about bots itself (the bots_docs tool): docs/ of the running checkout, so what it reads is what runs.
// Pure apart from reading the folder: a file splits into paragraphs under their heading, each with an id `<file>:<n>`; a search scores
// paragraphs by the query's words, and an id reads one paragraph whole. A paragraph is the unit because some files have no headings
// below the title and run to 100 KB, more than a local model's context should take at once.
import fs from "node:fs";
import path from "node:path";

/** The docs folder of the checkout this process runs from. */
export const DOCS_DIR = path.join(import.meta.dirname, "..", "docs");
/** The maintainer's publishing checklist: nothing in it is about how a house works. */
export const NOT_FOR_PERSONAS = ["releasing"];
/** The file a persona reads first. */
export const START = "personas";

export type Para = { id: string; file: string; heading: string; text: string };
export type DocFile = { name: string; title: string; summary: string; paras: Para[] };

const SNIPPET = 320;
const MAX_HITS = 6;
/** One paragraph read by id is cut here; `from` reads on. */
export const MAX_PARA = 12 * 1024;

/** The files under `dir` a persona may read, by name without `.md`, with each one's line from the docs index. */
export function loadDocs(dir = DOCS_DIR): DocFile[] {
	let names: string[];
	try {
		names = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3));
	} catch {
		return [];
	}
	const summaries = indexLines(names.includes("README") ? fs.readFileSync(path.join(dir, "README.md"), "utf8") : "");
	return names
		.filter((n) => n !== "README" && !NOT_FOR_PERSONAS.includes(n))
		.sort((a, b) => (a === START ? -1 : b === START ? 1 : a.localeCompare(b)))
		.map((name) => parseDoc(name, fs.readFileSync(path.join(dir, `${name}.md`), "utf8"), summaries.get(name) ?? ""));
}

/** docs/README.md's list: `- [Title](file.md): what it covers.` to file name and summary. */
export function indexLines(readme: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const m of readme.matchAll(/^- \[[^\]]+\]\(([a-z0-9-]+)\.md\):\s*(.+)$/gm)) out.set(m[1], m[2].trim());
	return out;
}

/** A file's paragraphs, each under the nearest heading above it; code fences stay whole inside one paragraph. */
export function parseDoc(name: string, md: string, summary = ""): DocFile {
	const paras: Para[] = [];
	let title = name;
	let heading = "";
	let buf: string[] = [];
	let fence = false;
	const flush = () => {
		const t = buf.join("\n").trim();
		if (t) paras.push({ id: `${name}:${paras.length + 1}`, file: name, heading, text: t });
		buf = [];
	};
	for (const line of md.split("\n")) {
		if (/^```/.test(line)) fence = !fence;
		const h = !fence && /^(#{1,6})\s+(.+)$/.exec(line);
		if (h) {
			flush();
			if (h[1] === "#" && title === name) title = h[2].trim();
			heading = h[1] === "#" ? "" : h[2].trim();
			continue;
		}
		if (!fence && line.trim() === "") flush();
		else buf.push(line);
	}
	flush();
	return { name, title, summary, paras };
}

const words = (s: string) => s.toLowerCase().match(/[a-z0-9_.-]{2,}/g) ?? [];

/** The list a call with nothing asked returns: every file, its summary, and how to go on. */
export function docsIndex(docs: DocFile[], stamp?: string): string {
	if (!docs.length) return "No docs are installed with this copy of bots.";
	const lines = [`The docs of the bots you run in, as installed. Start with ${START}. topic gives a file's outline, query searches every file, open reads one paragraph.`, ...(stamp ? [`They came with the code that runs now, ${stamp}: where a doc and a tool's own description disagree, the tool is right, and the doc is a bug worth telling the owner.`] : []), ""];
	for (const d of docs) lines.push(`- ${d.name}: ${d.summary || d.title}`);
	return lines.join("\n");
}

/** A file's outline: its headings, and each paragraph's first sentence with its id. */
export function docsOutline(docs: DocFile[], topic: string): string | undefined {
	const d = docs.find((x) => x.name === topic.trim().toLowerCase().replace(/\.md$/, ""));
	if (!d) return undefined;
	const lines = [`# ${d.title} (${d.name})`, ...(d.summary ? [d.summary] : []), "", "Each line is a paragraph's start; open reads it whole."];
	let at: string | undefined;
	for (const p of d.paras) {
		if (p.heading !== at) {
			at = p.heading;
			if (at) lines.push("", `## ${at}`);
		}
		lines.push(`- ${p.id}: ${firstSentence(p.text)}`);
	}
	return lines.join("\n");
}

function firstSentence(t: string): string {
	const flat = t.replace(/\s+/g, " ");
	const m = /^(.{20,240}?[.:!?])(\s|$)/.exec(flat);
	return m ? m[1] : flat.length > 240 ? `${flat.slice(0, 240)}…` : flat;
}

/** The paragraphs that hold the most of the query's words, best first, each with a snippet around its first hit. */
export function searchDocs(docs: DocFile[], query: string): string {
	const q = [...new Set(words(query))];
	if (!q.length) return "Nothing to search for: give words the text would contain.";
	const scored: { p: Para; score: number }[] = [];
	for (const d of docs)
		for (const p of d.paras) {
			const hay = `${p.heading} ${p.text}`.toLowerCase();
			const hit = q.filter((w) => hay.includes(w));
			if (!hit.length) continue;
			// Every word found counts most, then how often; a paragraph that has them all beats a long one that repeats one.
			const often = hit.reduce((n, w) => n + Math.min(5, hay.split(w).length - 1), 0);
			scored.push({ p, score: hit.length * 100 + often });
		}
	if (!scored.length) return `No paragraph has any of: ${q.join(", ")}. Try other words, or topic for a file's outline.`;
	scored.sort((a, b) => b.score - a.score || a.p.id.localeCompare(b.p.id, undefined, { numeric: true }));
	const out = scored.slice(0, MAX_HITS).map(({ p }) => `- ${p.id} (${p.file}${p.heading ? `, ${p.heading}` : ""}): ${snippet(p.text, q)}`);
	return [`${scored.length} paragraph${scored.length === 1 ? "" : "s"} match; the best ${out.length}. open reads one whole.`, ...out].join("\n");
}

function snippet(t: string, q: string[]): string {
	const flat = t.replace(/\s+/g, " ");
	const low = flat.toLowerCase();
	const at = Math.min(...q.map((w) => low.indexOf(w)).filter((i) => i >= 0));
	const start = Math.max(0, at - SNIPPET / 3);
	return `${start > 0 ? "…" : ""}${flat.slice(start, start + SNIPPET)}${start + SNIPPET < flat.length ? "…" : ""}`;
}

/** One paragraph by id, from a byte offset when the last read was cut. */
export function openDoc(docs: DocFile[], id: string, from = 0): string | undefined {
	const p = docs.flatMap((d) => d.paras).find((x) => x.id === id.trim());
	if (!p) return undefined;
	const rest = p.text.slice(from);
	const cut = rest.length > MAX_PARA;
	return `${p.id} (${p.file}${p.heading ? `, ${p.heading}` : ""}):\n\n${cut ? rest.slice(0, MAX_PARA) : rest}${cut ? `\n\n[cut: open ${p.id} with from ${from + MAX_PARA} to read on]` : ""}`;
}
