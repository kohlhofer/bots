// The page's modules (web/): what the shell loads, the layers (the table of folders in docs/ui.md), no import cycle, a comment at the top of each, no
// markup written or string run as code, and the controller as the one module with effects of its own.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { uiFile, webSources } from "./ui-source.ts";

const ROOT = path.join(import.meta.dirname, "..");
const sources = webSources();
const files = new Set(sources.map((s) => s.file));
/** What a module imports from another of the page's modules at run time (an `import type` is gone once built, so it is not an edge). */
function imports(file: string, text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(/^(import|export)(?!\s+type\b)[^;]*?from "(\.[^"]+)";/gms)) {
		const to = path.posix.normalize(path.posix.join(path.posix.dirname(file), m[2]));
		if (files.has(to)) out.push(to);
	}
	return out;
}
const graph = new Map(sources.map((s) => [s.file, imports(s.file, s.text)]));

test("the shell links the stylesheets and loads the one bundle, with no inline script, style or handler, and the entry starts the shell then the controller", () => {
	const shell = uiFile("index.html");
	assert.deepEqual([...shell.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]), ['<script type="module" src="/ui/app/app.js">']);
	assert.deepEqual([...shell.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((m) => m[1]), ["/ui/css/base.css", "/ui/css/pages.css", "/ui/css/mobile.css", "/ui/app/app.css"]);
	assert.ok(!/modulepreload|<style\b|\son[a-z]+\s*=/.test(shell));
	assert.ok(!fs.existsSync(path.join(ROOT, "ui", "js")), "the page's code is web/, built into ui/app");
	const entry = fs.readFileSync(path.join(ROOT, "web", "main.tsx"), "utf8");
	assert.ok(entry.indexOf('import "./shell/mount.tsx";') < entry.indexOf('import "./app/controller.ts";') && entry.includes('import "./app/controller.ts";'));
});

test("no import cycle among the page's modules", () => {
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

test("the layers: web/lib, web/state and web/data import no page and no React component, and nothing below web/app imports the controller", () => {
	const low = /^web\/(lib|state|data)\//;
	for (const [file, deps] of graph) {
		const text = sources.find((s) => s.file === file)!.text;
		if (low.test(file) && file !== "web/lib/index.ts") {
			for (const d of deps) assert.ok(low.test(d) || d.startsWith("web/shell/icons.ts") || d === "web/plugins/host.ts" || d.startsWith("web/apps/model.ts"), `${file} imports ${d}, a page or a component`);
			// The hooks a component subscribes with are the one use of React here: the queries' and the page's own state's.
			assert.ok(!/from "react(-dom)?(\/[a-z]+)?"/.test(text) || file === "web/data/queries.ts" || file === "web/state/ui.ts", `${file} imports React`);
			assert.ok(!file.endsWith(".tsx"), `${file} is a component in a layer of plain modules`);
		}
		if (!file.startsWith("web/app/")) for (const d of deps) assert.ok(!d.startsWith("web/app/"), `${file} imports the controller (${d}); it reaches it through web/lib/late.ts`);
	}
});

test("every module starts with a comment saying what it holds", () => {
	for (const s of sources) assert.match(s.text, /^\/\/ \S/, `${s.file} starts with a comment on its first line`);
});

test("no module writes markup or runs a string as code, so the page's content security policy has nothing to allow for", () => {
	for (const s of sources) assert.ok(!/\.innerHTML\b|\.outerHTML\s*=|insertAdjacentHTML|document\.write|dangerouslySetInnerHTML|\beval\(|new Function\(|setTimeout\(["'`]/.test(s.text), `${s.file} writes markup or runs a string`);
});

test("the controller is the one module with effects at load, and it fills in the late binding before anything else: wire(redraw, forget) is its first call", () => {
	const body = fs.readFileSync(path.join(ROOT, "web", "app", "controller.ts"), "utf8");
	const at = body.indexOf("wire(redraw, forget);");
	assert.ok(at > 0);
	for (const call of ["addEventListener(", "setToken(", "setPluginEvents("]) assert.ok(body.indexOf(call) > at, call + " comes after wire()");
	for (const s of sources.filter((x) => /^web\/(lib|state|data)\//.test(x.file))) assert.ok(!/^(window|document)\.addEventListener/m.test(s.text), `${s.file} listens at load`);
});
