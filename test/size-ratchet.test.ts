// The size ratchet: the largest source files may not grow without someone deciding they should. Each pinned file has a ceiling (its size when
// pinned plus a small margin); a file past its ceiling fails, and so does a pinned file that shrank well below it without the pin coming down,
// so every split tightens the ratchet. Any other file in src/, web/ or plugins/ past LIMIT lines fails until it is split or pinned here.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const REPO = path.join(import.meta.dirname, "..");
/** Lines a file not in PINS may have. */
const LIMIT = 1500;
/** How far below its pin a file may fall before the pin must come down. */
const SLACK = 150;
/** Ceilings in lines: the size when pinned plus about 50. Raise one only on purpose, in the commit that needs it; lower one when a file shrinks. */
const PINS: Record<string, number> = {
	"src/runtime.ts": 5180,
	"src/browser.ts": 2585,
	"src/web.ts": 2130,
};
const ROOTS = ["src", "web", "plugins"];
const SKIP = new Set(["node_modules", "dist"]);

const lines = (file: string): number => {
	const text = fs.readFileSync(path.resolve(REPO, file), "utf8");
	return text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
};

function sources(): string[] {
	const found: string[] = [];
	const walk = (rel: string) => {
		for (const e of fs.readdirSync(path.join(REPO, rel), { withFileTypes: true })) {
			const p = path.join(rel, e.name);
			if (e.isDirectory()) {
				if (!SKIP.has(e.name)) walk(p);
			} else if (/\.(ts|tsx)$/.test(e.name)) found.push(p.split(path.sep).join("/"));
		}
	};
	for (const r of ROOTS) walk(r);
	return found.sort();
}

test("no pinned file grows past its pin, or shrinks far below it with the pin left high", () => {
	const problems: string[] = [];
	for (const [file, pin] of Object.entries(PINS)) {
		assert.ok(fs.existsSync(path.join(REPO, file)), `${file} is pinned in test/size-ratchet.test.ts but is gone: remove its pin`);
		const n = lines(file);
		if (n > pin) problems.push(`${file} has ${n} lines, past its pin of ${pin}: split it (move a concern into a module of its own), or raise the pin in test/size-ratchet.test.ts on purpose and say why in the commit`);
		else if (n < pin - SLACK) problems.push(`${file} has ${n} lines, ${pin - n} under its pin of ${pin}: lower the pin in test/size-ratchet.test.ts to about ${n + 50} so the ratchet keeps what the split won`);
	}
	assert.deepEqual(problems, []);
});

test(`no other source file in ${ROOTS.join(", ")} is past ${LIMIT} lines`, () => {
	const big = sources()
		.filter((f) => !(f in PINS))
		.map((f) => [f, lines(f)] as const)
		.filter(([, n]) => n > LIMIT)
		.map(([f, n]) => `${f} has ${n} lines, past ${LIMIT}: split it, or pin it in test/size-ratchet.test.ts on purpose and say why in the commit`);
	assert.deepEqual(big, []);
});

test("the ratchet reads every source folder and counts lines as wc -l does", () => {
	const all = sources();
	for (const f of ["src/runtime.ts", "web/app/controller.ts", "plugins/tasks/index.ts"]) assert.ok(all.includes(f), f);
	assert.ok(!all.some((f) => f.includes("node_modules")));
	const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-ratchet-")), "f.ts");
	try {
		fs.writeFileSync(tmp, "a\nb\n");
		assert.equal(lines(tmp), 2);
		fs.writeFileSync(tmp, "a\nb");
		assert.equal(lines(tmp), 2);
	} finally {
		fs.rmSync(tmp, { force: true });
	}
});
