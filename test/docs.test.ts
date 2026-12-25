// The docs are the spec, so a reference to one must land: every docs path exists, every `docs/<file>.md, <Heading>` names a
// heading in that file, every relative markdown link resolves to a file and to a heading in it, and docs/README.md lists every file.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { CORE_KEYS } from "../src/config.ts";
import { BOTS_KEYS } from "../src/persona.ts";
import { reservedNames } from "../src/tools/index.ts";

const ROOT = path.join(import.meta.dirname, "..");

function walk(dir: string, out: string[] = []): string[] {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		if (e.name === "node_modules" || e.name === ".git") continue;
		const p = path.join(dir, e.name);
		if (e.isDirectory()) walk(p, out);
		else out.push(p);
	}
	return out;
}

const rel = (p: string) => path.relative(ROOT, p).split(path.sep).join("/");
const all = walk(ROOT).map(rel);
const THIS = "test/docs.test.ts";
/** Where a reference to the docs may be written: the code, the tests (not their fixtures), the markdown and the templates. */
const scanned = all.filter((f) => f !== THIS && !f.startsWith("test/fixtures/") && /\.(ts|js|json|md|yaml|yml|plist|service|html|css)$/.test(f) && f !== "package-lock.json");
const text = (f: string) => fs.readFileSync(path.join(ROOT, f), "utf8");
const docs = all.filter((f) => f.startsWith("docs/") && f.endsWith(".md"));

/** The anchors GitHub makes for the headings of a markdown file: lower case, punctuation gone, spaces to hyphens, -1 for the second of a name. */
function anchors(md: string): Set<string> {
	const seen = new Map<string, number>();
	const out = new Set<string>();
	let fence = false;
	for (const line of md.split("\n")) {
		if (/^```/.test(line)) fence = !fence;
		const m = !fence && /^#{1,6} +(.*?) *#*$/.exec(line);
		if (!m) continue;
		const base = m[1].toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-");
		const n = seen.get(base) ?? 0;
		seen.set(base, n + 1);
		out.add(n ? `${base}-${n}` : base);
	}
	return out;
}

function headings(md: string): Set<string> {
	const out = new Set<string>();
	let fence = false;
	for (const line of md.split("\n")) {
		if (/^```/.test(line)) fence = !fence;
		const m = !fence && /^#{2,4} +(.*?) *$/.exec(line);
		if (m) out.add(m[1]);
	}
	return out;
}

test("no code, test or text says `README, <Section>`: the spec is in docs/", () => {
	const bad = scanned.filter((f) => /README, [A-Z]/.test(text(f)));
	assert.deepEqual(bad, []);
});

test("nothing names ISSUES.md any more: the list is docs/known-issues.md, and the root file is a two-line stub", () => {
	assert.deepEqual(scanned.filter((f) => /\bISSUES(\.md)?\b/.test(text(f))), []);
	assert.ok(text("ISSUES.md").split("\n").filter(Boolean).length <= 2 && text("ISSUES.md").includes("docs/known-issues.md"));
});

test("the docs speak of the owner, not of the author or his machine: no first name, no pronoun for the owner, no private path or key name", () => {
	const published = all.filter((f) => /^(docs\/.*\.md|README\.md|CONTRIBUTING\.md|SECURITY\.md)$/.test(f));
	const bad: string[] = [];
	for (const f of published) {
		const t = text(f);
		// The release checklist names the words it greps for.
		if (f === "docs/releasing.md") continue;
		for (const [what, rx] of [
			["the first name", /\bAlex\b/],
			["a pronoun for the owner", /\b(he|his|him|himself)\b/i],
			["the author's machine (LM Studio is a product)", /(?<!LM )\bStudio\b/],
			["a private path or key name", /knowledge-bot|KNOWLEDGE_GITHUB_TOKEN|owui-sync|zshenv\.secrets/],
			["a personal mail address (use example.com)", /[\w.+-]+@(?:gmail|outlook|icloud|hotmail)\.com/i],
			["the retired Rust daemon by name", /\bRust\b/],
			["the owner as the maintainer's private one", /owner's private/],
		] as [string, RegExp][]) if (rx.test(t)) bad.push(`${f}: ${what}`);
	}
	assert.deepEqual(bad, []);
});

test("a docs file does not open with its own title twice: a `# X` heading is not followed by a `## X`", () => {
	const doubled = docs.filter((f) => {
		const lines = text(f).split("\n");
		return lines[0].startsWith("# ") && lines.slice(1, 6).some((l) => l.startsWith("## ") && l.slice(3).trim().toLowerCase() === lines[0].slice(2).trim().toLowerCase());
	});
	assert.deepEqual(doubled, []);
});

test("every docs/<file>.md that anything names exists", () => {
	const missing: string[] = [];
	for (const f of scanned) {
		for (const m of text(f).matchAll(/\bdocs\/[a-z0-9][a-z0-9/_-]*\.md\b/g)) if (!fs.existsSync(path.join(ROOT, m[0]))) missing.push(`${f}: ${m[0]}`);
	}
	assert.deepEqual(missing, []);
});

test("every `docs/<file>.md, <Heading>` names a heading of that file", () => {
	const bad: string[] = [];
	for (const f of scanned) {
		for (const m of text(f).matchAll(/\b(docs\/[a-z0-9][a-z0-9/_-]*\.md), ([A-Z][^),;.:\n]*)/g)) {
			if (!fs.existsSync(path.join(ROOT, m[1]))) continue;
			if (!headings(text(m[1])).has(m[2].trim())) bad.push(`${f}: ${m[0]}`);
		}
	}
	assert.deepEqual(bad, []);
});

test("every relative markdown link resolves to a file and to a heading in it", () => {
	const bad: string[] = [];
	const markdown = all.filter((f) => f.endsWith(".md"));
	for (const f of markdown) {
		let fence = false;
		for (const line of text(f).split("\n")) {
			if (/^```/.test(line)) fence = !fence;
			if (fence) continue;
			for (const m of line.replace(/`[^`]*`/g, "").matchAll(/\]\(([^)\s]+)\)/g)) {
				const target = m[1];
				if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
				const [file, anchor] = target.split("#");
				const dest = file ? path.join(path.dirname(path.join(ROOT, f)), file) : path.join(ROOT, f);
				if (!fs.existsSync(dest) || fs.statSync(dest).isDirectory()) {
					bad.push(`${f}: ${target} is not a file`);
					continue;
				}
				if (anchor && dest.endsWith(".md") && !anchors(fs.readFileSync(dest, "utf8")).has(anchor)) bad.push(`${f}: ${target} has no such heading`);
			}
		}
	}
	assert.deepEqual(bad, []);
});

/** Pages the public repository does not get are not in the index it does get. */
const PRIVATE = fs.existsSync(path.join(ROOT, ".private")) ? text(".private").split("\n") : [];

test("docs/README.md links every file under docs/", () => {
	const index = text("docs/README.md");
	const missing = docs.filter((f) => f !== "docs/README.md" && !PRIVATE.includes(f) && !index.includes(`](${f.slice("docs/".length)})`));
	assert.deepEqual(missing, []);
});

test("the front page is short and links the policy files", () => {
	const readme = text("README.md");
	assert.ok(Buffer.byteLength(readme) < 12_000, "README.md stays a front page");
	for (const link of ["docs/threat-model.md", "docs/README.md", "SECURITY.md", "CONTRIBUTING.md", "LICENSE"]) assert.ok(readme.includes(`](${link})`), `README.md links ${link}`);
});

test("the anchor rule is GitHub's: a repeated heading gets -1, punctuation goes, underscores stay", () => {
	assert.deepEqual([...anchors("# A\n\n## A\n\n### In a container\n\n## `bots_send` (tool)!\n")], ["a", "a-1", "in-a-container", "bots_send-tool"]);
});

// Drift: personas read these docs with bots_docs, so a tool, a persona.md key or a bots.yaml key the code has and the docs never name is
// something a persona (and an owner) cannot look up. Named means in backticks, as `name`, `name(`, `name:` or `bots.name`.
test("the docs name every core tool, every persona.md key under bots: and every bots.yaml key the core reads", () => {
	const corpus = docs.map(text).join("\n");
	const named = (n: string) => new RegExp("`(bots\\.)?" + n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[`(:]").test(corpus);
	// n8n is reserved as a name so no tool can pose as the owner's server; it is not a tool.
	const tools = [...reservedNames([]).names].filter((n) => n !== "n8n");
	assert.deepEqual(tools.filter((n) => !named(n)), [], "core tools the docs never name");
	assert.deepEqual([...BOTS_KEYS].filter((n) => !named(n)), [], "persona.md bots: keys the docs never name");
	assert.deepEqual([...CORE_KEYS].filter((n) => !named(n)), [], "bots.yaml keys the docs never name");
});

test("a tool's signature in the docs or a guide line names only parameters the tool has", async () => {
	const { botsExtension } = await import("../src/tools/index.ts");
	const { installPlugins, loadPlugins, pluginEnv } = await import("../src/plugin.ts");
	const os = await import("node:os");
	const owner = { id: "owner", name: "the owner", named: false, why: "new" };
	const dirs = fs.readdirSync(path.join(ROOT, "plugins")).map((d) => path.join(ROOT, "plugins", d)).filter((d) => fs.existsSync(path.join(d, "index.ts")));
	const plugins = installPlugins(await loadPlugins(dirs, os.tmpdir()), pluginEnv({ owner, root: os.tmpdir() } as never, () => {}, Date.now), reservedNames([]));
	const env = { house: { owner, root: os.tmpdir() }, plugins, personas: () => ({ personas: new Map(), errors: new Map() }), gate: { isGated: () => true, isWrite: () => true, isConnection: () => false }, log: () => {} };
	const { extension } = botsExtension(env as never);
	const params = new Map<string, Set<string>>();
	for (const t of (extension.tools ?? []) as readonly { name: string; parameters?: { properties?: object } }[]) params.set(t.name, new Set(Object.keys(t.parameters?.properties ?? {})));
	assert.ok(params.has("read_file") && params.has("task_create"), "the core's tools and the plugins' are both checked");
	const sources = [...docs, "src/prompt.ts", ...all.filter((f) => f.startsWith("plugins/") && f.endsWith(".ts"))];
	const wrong: string[] = [];
	for (const f of sources)
		// In code only a string that starts with the signature, as a guide line does; a function of the same name is not one.
		for (const m of text(f).matchAll(f.endsWith(".md") ? /\b([a-z][a-z0-9_]*)\(([^()`"]*)\)/g : /["`]([a-z][a-z0-9_]*)\(([^()`"]*)\)/g)) {
			const known = params.get(m[1]);
			if (!known) continue;
			for (const arg of m[2].split(",").map((a) => /^\s*([a-z_][a-z0-9_]*)/.exec(a)?.[1]).filter((a): a is string => !!a))
				if (!known.has(arg)) wrong.push(`${f}: ${m[1]}(${m[2]}) names ${arg}, which ${m[1]} does not take (it takes ${[...known].join(", ") || "nothing"})`);
		}
	assert.deepEqual(wrong, []);
});

test("the models the setup docs name are the newest of their line in the catalog bots ships", async () => {
	const { catalogModels } = await import("../src/catalog.ts");
	// The line a model is of: its id without the version, so gpt-5 and gpt-6.2 are one and claude-sonnet-5-5 is not claude-opus-5.
	const line = (id: string) => id.replace(/\d+([.-]\d+)*/, "#").replace(/^gpt-#$/, "gpt-#-sol");
	const version = (id: string) => (/\d+([.-]\d+)*/.exec(id)?.[0] ?? "0").split(/[.-]/).map(Number).filter((n) => n < 1000);
	const newer = (a: number[], b: number[]) => (a[0] - b[0] || (a[1] ?? 0) - (b[1] ?? 0)) > 0;
	const found: string[] = [];
	for (const f of ["getting-started.md", "agent-setup.md", "model.md"]) {
		const text = fs.readFileSync(path.join(import.meta.dirname, "..", "docs", f), "utf8");
		const named = [...text.matchAll(/--kind (chatgpt|anthropic) --id (\S+)/g), ...text.matchAll(/kind: (chatgpt|anthropic)\b[^\n]*\n\s+id: (\S+)/g)].map((m) => [m[1], m[2]]);
		for (const m of text.matchAll(/`([\w.-]+)` is a good start/g)) named.push([m[1].startsWith("claude") ? "anthropic" : "chatgpt", m[1]]);
		assert.ok(named.length >= 2, `${f} names a model of each`);
		for (const [kind, id] of named) {
			const all = catalogModels(kind === "anthropic" ? "anthropic" : "openai").map((m) => m.id);
			if (!all.includes(id)) found.push(`${f}: ${id} is not in the catalog`);
			const better = all.find((o) => line(o) === line(id) && newer(version(o), version(id)));
			if (better) found.push(`${f}: ${id}, but the catalog has ${better}`);
		}
	}
	assert.deepEqual(found, []);
});
