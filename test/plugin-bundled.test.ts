// The plugins that come with bots, as the core knows them without loading them (BUNDLED in src/plugin.ts): each entry says what the
// plugin itself declares, and the keys and tool names let be while one is off come from those entries.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { Plugin } from "../src/plugin-api.ts";
import { BUNDLED, keptOn, pluginSpecs, SHIPPED_KEYS, SHIPPED_TOOLS } from "../src/plugin.ts";
import { makeHouse, TASKS_DIR } from "./helpers.ts";

test("each bundled entry matches its plugin: its key and the keys it claims are the plugin's config key, the names it gives its opt-ins", async () => {
	for (const b of BUNDLED) {
		const p = (await import(pathToFileURL(path.join(b.dir, "index.ts")).href)).default as Plugin;
		const own = p.config?.key;
		if (b.key !== undefined) assert.equal(own, b.key, `${b.dir}: key`);
		for (const k of b.claims ?? []) assert.equal(own, k, `${b.dir}: claims ${k}`);
		for (const t of b.gives ?? []) assert.ok(p.optIns?.some((o) => o.name === t), `${b.dir}: gives ${t}`);
		assert.deepEqual([...(b.headers ?? [])], (p.headers ?? []).map((h) => h.name), `${b.dir}: headers`);
		assert.ok(b.key !== undefined || b.keptWhen, `${b.dir}: a bundled plugin is loaded by a key or kept by a house`);
	}
	assert.deepEqual([...SHIPPED_KEYS], ["tasks_daily"]);
	assert.deepEqual([...SHIPPED_TOOLS], ["tasks"]);
});

test("a house with a task file keeps the tasks plugin on; one with only a dotfile or a non-JSON file there does not", () => {
	const house = makeHouse({});
	const dir = path.join(house.root, "runs", "tasks");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, ".AAA.json"), "{}");
	fs.writeFileSync(path.join(dir, "notes.txt"), "x");
	assert.deepEqual(keptOn({ house: house.root }), []);
	fs.writeFileSync(path.join(dir, "AAA.json"), "{}");
	assert.deepEqual(keptOn({ house: house.root }), [BUNDLED.find((b) => b.keptWhen)!.dir]);
	assert.ok(pluginSpecs({ house: house.root, extra: { tasks: 1 } }).filter((d) => d.endsWith(path.join("plugins", "tasks"))).length === 1, "a key named like it loads nothing more");
	assert.equal(path.resolve(BUNDLED.find((b) => b.keptWhen)!.dir), path.resolve(TASKS_DIR));
});

test("a bundled plugin a release leaves out is not asked for beside the owner's own copy of it, and is asked for (and told as gone) without one", () => {
	const voice = BUNDLED.find((b) => b.key === "voice")!.dir;
	const real = fs.existsSync;
	const own = "/house/plugins/voice";
	const extra = { voice: { id: "m" } };
	assert.deepEqual(pluginSpecs({ plugins: [own], extra }), [own, voice], "both, while bots carries it: the first one listed keeps the key");
	fs.existsSync = ((p: fs.PathLike) => p !== voice && real(p)) as typeof fs.existsSync;
	try {
		assert.deepEqual(pluginSpecs({ plugins: [own], extra }), [own]);
		assert.deepEqual(pluginSpecs({ extra }), [voice]);
	} finally {
		fs.existsSync = real;
	}
});

test("a release leaves out the maintainer's own plugins and their pages, and nothing it runs imports them", () => {
	const root = path.resolve(import.meta.dirname, "..");
	const left = fs.readFileSync(path.join(root, ".gitattributes"), "utf8").split("\n").filter((l) => l.endsWith(" export-ignore")).map((l) => l.split(" ")[0]);
	for (const p of ["/plugins/local-tools", "/plugins/voice", "/plugins/companion", "/docs/voice.md", "/docs/companion.md"]) assert.ok(left.includes(p), p);
	const mine = /(?:from|import\()\s*"[^"]*\/(?:local-tools|voice|companion)\//;
	const files = ["src", "plugins"].flatMap((d) => fs.readdirSync(path.join(root, d), { recursive: true, encoding: "utf8" }).map((f) => path.join(d, f)));
	const bad = files.filter((f) => f.endsWith(".ts") && !/^plugins\/(local-tools|voice|companion)\//.test(f) && mine.test(fs.readFileSync(path.join(root, f), "utf8")));
	assert.deepEqual(bad, []);
	const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
	assert.doesNotMatch(readme, /docs\/(voice|companion)\.md/, "the front page offers only what a release has");
});
