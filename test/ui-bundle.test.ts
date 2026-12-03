// The committed bundle (ui/app) is the build of its source: the installer ships the tree as it is and never builds (docs/ui.md).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const ROOT = path.join(import.meta.dirname, "..");

test("ui/app is exactly what `npm run build:ui` makes from web/ now", () => {
	const out = fs.mkdtempSync(path.join(os.tmpdir(), "bots-bundle-"));
	try {
		execFileSync(path.join(ROOT, "node_modules", ".bin", "vite"), ["build", "-c", "web/vite.config.ts", "--outDir", out, "--emptyOutDir"], { cwd: ROOT, stdio: "pipe" });
		const built = fs.readdirSync(out).sort();
		const committed = fs.readdirSync(path.join(ROOT, "ui", "app")).sort();
		assert.deepEqual(committed, built, "the same files");
		for (const f of built) assert.ok(fs.readFileSync(path.join(out, f)).equals(fs.readFileSync(path.join(ROOT, "ui", "app", f))), `ui/app/${f} is stale: run npm run build:ui and commit it`);
	} finally {
		fs.rmSync(out, { recursive: true, force: true });
	}
});
