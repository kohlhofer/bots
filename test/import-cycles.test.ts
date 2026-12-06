// No import cycles in src/ and plugins/ (AGENTS.md): a module that imports one which imports it back sees half-built exports at
// load time, and the two cannot be read or changed apart. Only value imports count: `import type` and a specifier list of nothing
// but `type` names are erased, and a dynamic `import()` loads late, which is how a module reaches one that must load after it.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const ROOT = path.join(import.meta.dirname, "..");

const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "node_modules" || e.name === "dist" ? [] : files(path.join(dir, e.name))) : /\.(ts|js|mjs)$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [path.join(dir, e.name)] : []));

/** The relative specifiers `text` loads at once: static imports and re-exports that carry a value, and side-effect imports. */
export function valueImports(text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(/^\s*(import|export)\s+(type\s+)?([^;"']*?)\s*from\s*["']([^"']+)["']/gm)) {
		if (m[2]) continue;
		const names = /\{([^}]*)\}/.exec(m[3]);
		const bare = m[3].replace(/\{[^}]*\}/, "").replace(/[\s,]/g, "");
		if (names && !bare && names[1].split(",").map((s) => s.trim()).filter(Boolean).every((s) => s.startsWith("type "))) continue;
		out.push(m[4]);
	}
	for (const m of text.matchAll(/^\s*import\s*["']([^"']+)["']/gm)) out.push(m[1]);
	return out.filter((s) => s.startsWith("."));
}

/** Every cycle of value imports among `all`, each as its files from the first in sorted order, relative to the repository. */
function cycles(all: string[]): string[][] {
	const known = new Set(all);
	const edges = new Map(all.map((f) => [f, valueImports(fs.readFileSync(f, "utf8")).map((s) => path.resolve(path.dirname(f), s)).filter((t) => known.has(t))]));
	// Tarjan's strongly connected components: a component of more than one file is a cycle.
	let index = 0;
	const idx = new Map<string, number>(), low = new Map<string, number>(), stack: string[] = [], on = new Set<string>(), found: string[][] = [];
	const visit = (v: string): void => {
		idx.set(v, index); low.set(v, index); index++; stack.push(v); on.add(v);
		for (const w of edges.get(v) ?? []) {
			if (!idx.has(w)) { visit(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)); }
			else if (on.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
		}
		if (low.get(v) === idx.get(v)) {
			const comp: string[] = [];
			let w: string;
			do { w = stack.pop()!; on.delete(w); comp.push(w); } while (w !== v);
			if (comp.length > 1) found.push(comp.map((f) => path.relative(ROOT, f)).sort());
		}
	};
	for (const f of all) if (!idx.has(f)) visit(f);
	return found;
}

test("no import cycles in src/ and plugins/", () => {
	const all = [...files(path.join(ROOT, "src")), ...files(path.join(ROOT, "plugins"))];
	assert.deepEqual(cycles(all), []);
});

test("the check counts value imports and lets types and late loads be", () => {
	const text = [
		'import type { A } from "./a.ts";',
		'import { type B, type C } from "./b.ts";',
		'import { type D, e } from "./d.ts";',
		'import F from "./f.ts";',
		'export { g } from "./g.ts";',
		'export type { H } from "./h.ts";',
		'import {\n\ti,\n\tj,\n} from "./i.ts";',
		'import "./side.ts";',
		'const m = await import("./late.ts");',
		'import YAML from "yaml";',
	].join("\n");
	assert.deepEqual(valueImports(text), ["./d.ts", "./f.ts", "./g.ts", "./i.ts", "./side.ts"]);
});
