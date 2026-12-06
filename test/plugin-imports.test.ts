// A plugin of this repo reaches the core only through the API: the types in src/plugin-api.ts and the helpers in src/plugin-util.ts
// (docs/plugins.md, The helpers). A plugin that imports any other file of src/ leans on something that may change in any release,
// so it fails here, not in a review. There is no exception: the model providers need only the key file helpers, which plugin-util has.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const ROOT = path.join(import.meta.dirname, "..");
const SRC = path.join(ROOT, "src");
const PLUGINS = path.join(ROOT, "plugins");
const ALLOWED = new Set(["plugin-api.ts", "plugin-util.ts"]);

const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : /\.(ts|tsx|js|mjs)$/.test(e.name) ? [path.join(dir, e.name)] : []));

/** The files of src/ that `text`, the source of `file`, imports or re-exports (static, side-effect or dynamic) other than the two allowed. */
function strayImports(file: string, text: string): string[] {
	const specs = [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g)].map((m) => m[1]);
	return specs.filter((s) => s.startsWith(".")).map((s) => path.resolve(path.dirname(file), s)).filter((abs) => path.dirname(abs) === SRC ? !ALLOWED.has(path.basename(abs)) : abs.startsWith(SRC + path.sep)).map((abs) => path.relative(ROOT, abs));
}

test("a plugin imports nothing of src/ but plugin-api and plugin-util", () => {
	const found = files(PLUGINS).flatMap((f) => strayImports(f, fs.readFileSync(f, "utf8")).map((s) => `${path.relative(ROOT, f)} imports ${s}`));
	assert.deepEqual(found, []);
});

test("the check sees every form of import, and lets the API be", () => {
	const f = path.join(PLUGINS, "x", "index.ts");
	const text = [
		'import type { Plugin } from "../../src/plugin-api.ts";',
		'import { ulid } from "../../src/plugin-util.ts";',
		'import { writeAtomic } from "../../src/fsx.ts";',
		'export { PERSONA } from "../../src/house.ts";',
		'import {\n\tquote,\n} from "../../src/text.ts";',
		'const m = await import("../../src/model.ts");',
		'import "../../src/tools/common.ts";',
		'import { other } from "./other.ts";',
		'import YAML from "yaml";',
	].join("\n");
	assert.deepEqual(strayImports(f, text), ["src/fsx.ts", "src/house.ts", "src/text.ts", "src/model.ts", "src/tools/common.ts"]);
});
