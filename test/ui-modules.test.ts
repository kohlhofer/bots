// The page's modules: what the shell names, the shape of every import and export, the layers (a module imports only from modules
// above it in docs/ui.md's table), and the type checker's word that no module uses a name it neither declares nor imports (a missing
// import fires only when someone clicks the thing that uses it).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { uiFile, uiParts } from "./ui-source.ts";

const ROOT = path.join(import.meta.dirname, "..");
const jsDir = path.join(ROOT, "ui", "js");
const files = fs.existsSync(jsDir) ? fs.readdirSync(jsDir).filter((f) => f.endsWith(".js")).sort() : [];
const names = files.map((f) => f.replace(/\.js$/, ""));
const IMPORT = /^import \{([^}]*)\} from "\.\/([a-z0-9-]+)\.js";$/;

test("the shell names every file in ui/js exactly once, loads one module script, and carries no inline script, style or handler", () => {
	const shell = uiFile("index.html");
	const { js } = uiParts();
	assert.deepEqual([...js].sort(), files.map((f) => `js/${f}`).sort(), "every module is preloaded or is the module script, and none is missing");
	assert.equal(new Set(js).size, js.length);
	assert.deepEqual([...shell.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]), ['<script type="module" src="/ui/js/main.js">']);
	assert.ok(!/<style\b/.test(shell), "no inline style");
	assert.ok(!/\son[a-z]+\s*=/.test(shell), "no inline handler");
	const cssFiles = fs.readdirSync(path.join(ROOT, "ui", "css"));
	assert.deepEqual([...uiParts().css].sort(), cssFiles.map((f) => `css/${f}`).sort(), "no stylesheet the shell does not link");
});

test("every import is one single-line named import from a sibling module that exists, no module imports itself, and the graph has no cycle", () => {
	const graph = new Map<string, string[]>();
	for (const f of files) {
		const text = fs.readFileSync(path.join(jsDir, f), "utf8");
		// The page's own modules load whole, so a tab left open across a deploy keeps working. The one dynamic import is a plugin's page, which is not the page's own code
		// and is loaded when it is first shown (plugins.js, through its importer).
		const dynamic = text.match(/\bimport\(/g)?.length ?? 0;
		assert.ok(f === "plugins.js" ? dynamic === 1 && text.includes("const realImport = url => import(url);") : dynamic === 0, `${f}: no dynamic import (a page loaded across a deploy must be whole)`);
		const deps: string[] = [];
		for (const line of text.split("\n")) {
			if (!/^import\b/.test(line)) continue;
			const m = IMPORT.exec(line);
			assert.ok(m, `${f}: an import is one line of the form import { a, b } from "./x.js"; got ${line}`);
			assert.ok(names.includes(m[2]), `${f} imports ./${m[2]}.js, which does not exist`);
			assert.notEqual(m[2], f.replace(/\.js$/, ""), `${f} imports itself`);
			deps.push(m[2]);
		}
		graph.set(f.replace(/\.js$/, ""), deps);
	}
	const state = new Map<string, number>();
	const visit = (n: string, stack: string[]) => {
		if (state.get(n) === 2) return;
		assert.notEqual(state.get(n), 1, `an import cycle: ${[...stack, n].join(" -> ")}`);
		state.set(n, 1);
		for (const d of graph.get(n) ?? []) visit(d, [...stack, n]);
		state.set(n, 2);
	};
	for (const n of graph.keys()) visit(n, []);
});

// The table of modules in docs/ui.md, in its order: a layer is a row, and a module imports only from modules listed before it
// (setup imports apps, and home imports chat and approvals: the page-to-page cases, each listed after what it imports).
const LAYERS = ["late", "state", "conn", "dom", "dialog", "router", "net", "time", "people", "status", "markdown", "steps", "files", "data", "events", "composer", "messages", "widgets", "plugins", "apps", "setup", "approvals", "board", "review", "about", "search", "feed", "runs", "settings", "surface", "chat", "home", "main"];

test("docs/ui.md's table is the layering: every module is in it once, and imports only from modules listed before it", () => {
	assert.deepEqual([...LAYERS].sort(), [...names].sort(), "the layer list names every module in ui/js, once");
	for (const f of files) {
		const me = LAYERS.indexOf(f.replace(/\.js$/, ""));
		for (const line of fs.readFileSync(path.join(jsDir, f), "utf8").split("\n")) {
			const m = IMPORT.exec(line);
			if (!m) continue;
			assert.ok(LAYERS.indexOf(m[2]) < me, `${f} imports ./${m[2]}.js, which is not above it in docs/ui.md's table`);
		}
	}
	const readme = fs.readFileSync(path.join(ROOT, "docs", "ui.md"), "utf8");
	const table = readme.slice(readme.indexOf("| Module | Holds |"), readme.indexOf("`main.js` is also the only module"));
	const firstCells = table.split("\n").filter((l) => /^\| `/.test(l)).map((l) => l.split("|")[1]);
	const listed = firstCells.flatMap((c) => [...c.matchAll(/`(\w[\w-]*)\.js`/g)].map((x) => x[1]));
	assert.deepEqual(LAYERS.filter((n) => !listed.includes(n)), [], "every module is in docs/ui.md's table");
	assert.deepEqual(listed, LAYERS, "and the table lists them in the order the layers are pinned here");
});

// A module's top level is declarations and nothing else: every column-0 line starts a declaration, an import or export, a comment or
// closes a bracket. (Loading it in node, below, also fails on a module that touches the page; this fails on one that would run a
// call, assign, or start a timer at load.)
const TOP = /^(?:import |export |function |async function |const |let |\/\/|[}\])\s]|$)/;

test("only main.js has effects of its own at the top level: every column-0 line elsewhere starts a declaration, an import, an export, a comment or closes a bracket", () => {
	for (const f of files.filter((x) => x !== "main.js")) {
		const text = fs.readFileSync(path.join(jsDir, f), "utf8");
		for (const line of text.split("\n")) assert.match(line, TOP, `${f} does something at load; only main.js may: ${line}`);
	}
	// The rule has teeth: the shell, which does have effects, is flagged by it.
	assert.ok(fs.readFileSync(path.join(jsDir, "main.js"), "utf8").split("\n").some((l) => !TOP.test(l)));
});

const EXPORT = /^export (?:async function (\w+)|function (\w+)|const (\w+)|let (\w+))/;
const exportsOf = (text: string): string[] => text.split("\n").flatMap((l) => { const m = EXPORT.exec(l); return m ? [m[1] ?? m[2] ?? m[3] ?? m[4]] : []; });

// What a module must not reach while it loads: the page, storage, the network and the clock. Each is a trap that records the touch and throws, so an effect behind a
// declaration (`const boot = fetch(...)`, `const t = setTimeout(...)`), which the column-0 check above cannot see, fails here.
const TRAPPED = ["fetch", "setTimeout", "setInterval", "document", "window", "localStorage", "location"];

test("every module except main.js loads in node: its syntax, its imports and its exports link, and loading touches no page, storage, network or clock", async () => {
	const touched: string[] = [];
	const saved = TRAPPED.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
	for (const k of TRAPPED) Object.defineProperty(globalThis, k, { configurable: true, get() { touched.push(k); throw new Error(`a module touched ${k} while loading`); } });
	try {
		for (const f of files.filter((x) => x !== "main.js")) {
			const before = touched.length;
			let ns: Record<string, unknown> | undefined;
			try {
				ns = (await import(new URL(`../ui/js/${f}`, import.meta.url).href)) as Record<string, unknown>;
			} catch (err) {
				assert.fail(`${f} did not load: ${(err as Error).message}`);
			}
			assert.deepEqual(touched.slice(before), [], `${f} touched the page, storage, the network or the clock while loading`);
			const text = fs.readFileSync(path.join(jsDir, f), "utf8");
			assert.deepEqual(Object.keys(ns).sort(), exportsOf(text).sort(), `${f} exports what it declares with export`);
		}
	} finally {
		for (const [k, d] of saved) {
			if (d) Object.defineProperty(globalThis, k, d);
			else delete (globalThis as Record<string, unknown>)[k];
		}
	}
});

test("main.js asks each module only for names that module exports", async () => {
	if (!files.includes("main.js")) return;
	for (const line of fs.readFileSync(path.join(jsDir, "main.js"), "utf8").split("\n")) {
		const m = IMPORT.exec(line);
		if (!m) continue;
		const ns = (await import(new URL(`../ui/js/${m[2]}.js`, import.meta.url).href)) as Record<string, unknown>;
		for (const spec of m[1].split(",").map((s) => s.trim()).filter(Boolean)) {
			const name = spec.split(/\s+as\s+/)[0];
			assert.ok(name in ns, `main.js imports ${name} from ./${m[2]}.js, which does not export it`);
		}
	}
});

test("the type checker finds no name a module uses without declaring or importing it, and no assignment to an import, and it checked every module", () => {
	// tsc over ui/jsconfig.json (allowJs, checkJs, the DOM lib, loose). Its other findings are about types the page never declared; these two
	// kinds are real failures: a name that is nowhere is a ReferenceError the first time its code runs, an assigned import a TypeError.
	// The guard is only worth something if tsc looked at the modules with checking on, so that is asserted too.
	const config = path.join(ROOT, "ui", "jsconfig.json");
	const options = (JSON.parse(fs.readFileSync(config, "utf8")) as { compilerOptions: Record<string, unknown> }).compilerOptions;
	assert.equal(options.allowJs, true, "jsconfig allows JavaScript");
	assert.equal(options.checkJs, true, "jsconfig checks JavaScript: without it there is no TS2304 to find");
	const bin = path.join(ROOT, "node_modules", ".bin", "tsc");
	const listed = spawnSync(bin, ["--listFilesOnly", "-p", config], { encoding: "utf8" });
	assert.ok(!listed.error, `tsc did not run: ${listed.error?.message ?? ""}`);
	for (const f of files) assert.ok(listed.stdout.split("\n").some((l) => l.endsWith(`/ui/js/${f}`)), `tsc was not given ui/js/${f}: the jsconfig include misses it`);
	const tsc = spawnSync(bin, ["-p", config], { encoding: "utf8" });
	assert.ok(!tsc.error, `tsc did not run: ${tsc.error?.message ?? ""}`);
	const out = `${tsc.stdout}${tsc.stderr}`;
	const broken = out.split("\n").filter((l) => /error TS(18003|5\d{3}|6\d{3}):/.test(l));
	assert.deepEqual(broken, [], "tsc failed on its own configuration, not on the code");
	const bad = out.split("\n").filter((l) => /error TS(2304|2552|2632|2539):/.test(l));
	assert.deepEqual(bad, []);
});

test("every module starts with a comment saying what it holds, exports its declarations in place with no list at the end, and main.js exports nothing", () => {
	for (const f of files) {
		const text = fs.readFileSync(path.join(jsDir, f), "utf8");
		assert.ok(/^\/\/ \S/.test(text), `${f} starts with a comment on its first line`);
		for (const line of text.split("\n").filter((l) => /^export\b/.test(l))) assert.match(line, EXPORT, `${f}: an export is the declaration itself (export function, export const, export let), never a list: ${line}`);
		assert.ok(f !== "main.js" || !/^export\b/m.test(text), "main.js exports nothing");
	}
});

test("a module exports what a test or another module needs: every exported name is imported by a module, or named in a test file that loads that module", () => {
	// A name counts in a test only in a file that loads its module (mod("setup"), or an import of ui/js/setup.js): `h`, `S` or `row` appearing in any test text proves nothing.
	const tests = fs.readdirSync(path.join(ROOT, "test")).filter((f) => /\.ts$/.test(f)).map((f) => fs.readFileSync(path.join(ROOT, "test", f), "utf8"));
	const imported = new Set<string>();
	for (const f of files) for (const line of fs.readFileSync(path.join(jsDir, f), "utf8").split("\n")) { const m = IMPORT.exec(line); if (m) for (const spec of m[1].split(",")) imported.add(spec.trim().split(/\s+as\s+/)[0]); }
	for (const f of files) {
		const mine = f.replace(/\.js$/, "");
		const loading = tests.filter((t) => new RegExp(`\\bmod\\("${mine}"\\)|ui/js/${mine}\\.js`).test(t));
		for (const name of exportsOf(fs.readFileSync(path.join(jsDir, f), "utf8"))) assert.ok(name === "resetForTest" /* test/ui-dom.ts resets every module through it */ || imported.has(name) || loading.some((t) => new RegExp(`\\b${name}\\b`).test(t)), `${f} exports ${name}, which no module imports and no test that loads ${mine} names`);
	}
});

test("main.js fills in the late binding before anything else runs: wire(render, forget) is its first statement after the imports", () => {
	const body = fs.readFileSync(path.join(jsDir, "main.js"), "utf8").split("\n").filter((l) => l.trim() && !/^(import\b|\/\/)/.test(l));
	assert.equal(body[0], "wire(render, forget);");
});

test("no module writes markup or runs a string as code, so the page's content security policy has nothing to allow for", () => {
	for (const f of files) {
		const text = fs.readFileSync(path.join(jsDir, f), "utf8");
		assert.ok(!/\.innerHTML\b|\.outerHTML\s*=|insertAdjacentHTML|document\.write|\beval\(|new Function\(|setTimeout\(["'`]/.test(text), `${f} writes markup or runs a string`);
	}
});
