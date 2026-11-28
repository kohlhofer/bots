// kb_search: the owner's knowledge bases, read-only. A port of ~/.config/opencode/plugins/kb.js.
import fs from "node:fs";
import path from "node:path";
import { defineTool } from "@earendil-works/pi-durable";
import { num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { PluginEnv } from "../../src/plugin-api.ts";
import { exec, first, HOME, onPath, PATH } from "./exec.ts";

/** The kb-search program, or undefined when it is not installed here. */
export const kbSearchBin = (): string | undefined => first([...onPath("kb-search"), path.join(kbRoot(), "bin", "kb-search")]);

// An article is returned whole up to this many characters; past it, the model is told to ask for a section.
const KB_MAX = 24_000;
const kbRoot = () => process.env.KB_ROOT || path.join(HOME, "knowledge");

/** The lines from a heading matching `heading` to the next heading at the same or a higher level. */
export function section(textIn: string, heading: string): string | undefined {
	const want = heading.trim().replace(/^#+\s*/, "").toLowerCase();
	const lines = textIn.split("\n");
	const start = lines.findIndex((l) => /^#{1,6}\s/.test(l) && l.replace(/^#+\s*/, "").trim().toLowerCase() === want);
	if (start < 0) return undefined;
	const level = lines[start].match(/^#+/)![0].length;
	let end = lines.length;
	for (let i = start + 1; i < lines.length; i++) {
		const m = lines[i].match(/^(#{1,6})\s/);
		if (m && m[1].length <= level) {
			end = i;
			break;
		}
	}
	return lines.slice(start, end).join("\n").trim();
}

/** One Markdown article under the KB root, or a section of it; anything else is refused. */
export function readArticle(given: string, heading?: string): string {
	const base = kbRoot();
	const expanded = given.startsWith("~/") ? path.join(HOME, given.slice(2)) : given;
	const full = path.resolve(base, expanded);
	let real: string;
	let realBase: string;
	try {
		real = fs.realpathSync(full);
		realBase = fs.realpathSync(base);
	} catch {
		return `Not found: ${full}`;
	}
	if (!real.startsWith(realBase + path.sep) || !real.endsWith(".md")) return `Not read: only Markdown files under ${base} are available here.`;
	const body = fs.readFileSync(real, "utf8");
	const headings = () =>
		body
			.split("\n")
			.filter((l) => /^#{1,3}\s/.test(l))
			.join("\n");
	if (heading) {
		const part = section(body, heading);
		if (part && part.length > KB_MAX) return `${real}\n\n${part.slice(0, KB_MAX)}\n\n[cut at ${KB_MAX} of ${part.length} characters]`;
		if (part) return `${real}\n\n${part}`;
		return `No heading "${heading}" in ${real}. Its headings:\n${headings()}`;
	}
	if (body.length <= KB_MAX) return `${real}\n\n${body}`;
	return `${real} is ${body.length} characters, too long to return whole. Ask again with one heading. Its headings:\n${headings()}\n\nFirst ${KB_MAX} characters:\n\n${body.slice(0, KB_MAX)}`;
}

type Hit = { score: number; kb: string; title: string; heading: string; path: string; snippet?: string; status?: string; provenance?: string; updated?: string };
function formatHits(result: { query?: string; hits?: Hit[] }, base: string): string {
	const hits = result?.hits ?? [];
	if (!hits.length) return `No hits for: ${result?.query ?? ""}. Try other words.`;
	const lines = [`${hits.length} hits for: ${result.query}`];
	hits.forEach((h, i) => {
		const meta = [h.status, h.provenance, h.updated].filter(Boolean).join(", ");
		lines.push("", `${i + 1}. ${h.score} [${h.kb}] ${h.title} → ${h.heading}${meta ? `  (${meta})` : ""}`, `   ${path.join(base, h.path)}`);
		if (h.snippet) lines.push(`   ${h.snippet}`);
	});
	return lines.join("\n");
}

export function kbTool(env: PluginEnv) {
	const n = env.owner.name;
	const { text } = env;
	const kb = defineTool({
		name: "kb_search",
		description:
			`Search ${n}'s knowledge bases in ~/knowledge by meaning, and read what it finds. \`query\` ranks every article section and report; each hit carries Status and Provenance, an absolute path and a heading. Then \`path\` (and \`heading\`, as a hit names it) returns that article or section. Weight hits by Status: established is a fact, emerging a lead, speculative ${n}'s own thinking. Cite the article path. Read-only.`,
		parameters: obj({
			query: opt(str({ description: "What to find, in plain words." })),
			path: opt(str({ description: "Read this article instead of searching: a path from a hit." })),
			heading: opt(str({ description: "With path: return only this section, e.g. `Summary`." })),
			kb: opt(str({ description: "Narrow to one KB, e.g. `engineering_kb` or `seo`." })),
			kind: opt(oneOf(["wiki", "output"] as const, { description: "wiki articles or output reports only." })),
			top: opt(num({ description: "Number of hits, default 8." })),
		}),
		replay: "safe",
		execute: async ({ query, path: article, heading, kb: which, kind, top }, _api, context) => {
			if (article) return text(readArticle(String(article), heading ? String(heading) : undefined));
			if (!query) return text("Not run: give a query, or a path from a hit to read that article.");
			const bin = kbSearchBin();
			if (!bin) return text("Not run: kb-search is not installed on this machine (~/knowledge/bin/kb-search).");
			const argv = ["--json", "--top", String(Math.max(1, Math.min(30, Math.round(top ?? 8))))];
			if (which) argv.push("--kb", String(which));
			if (kind) argv.push("--kind", String(kind));
			argv.push(String(query));
			env.log(`EVENT kb_search`);
			const r = await exec(bin, argv, { cwd: kbRoot(), timeout: 60_000, signal: context.abortSignal, env: { ...process.env, PATH: `${PATH}:${path.join(HOME, ".local", "bin")}` } });
			if (r.error) return text(`kb-search failed: ${r.error.message}\n${`${r.stdout}${r.stderr}`.trim()}\nTell ${env.owner.id} the index may need kb-index.`);
			try {
				return text(formatHits(JSON.parse(r.stdout), kbRoot()));
			} catch {
				return text(`kb-search returned something that is not JSON:\n${r.stdout.slice(0, 2000)}`);
			}
		},
	});
	return kb;
}
