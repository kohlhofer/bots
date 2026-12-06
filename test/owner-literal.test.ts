// The literal `alex` is the legacy owner id, and the owner is read from the house. A quoted "alex" may stay only where it is a
// persisted or API token that old code indexes on (src/owner.ts says which), so a new one is a failure here, not a review find.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { uiSource } from "./ui-source.ts";

const SRC = path.join(import.meta.dirname, "..", "src");

/**
 * Where a quoted alex is a state token (queue priority and trigger, why an upkeep ran, an about card's trust, a job's `to`, the
 * checker's key, and where those are read), and how many there are. The count is pinned per file, so a new identity
 * comparison in runtime.ts or web.ts fails here as a stray one in any other file does: a new state token raises its count
 * in the same change, and a review reads that line.
 */
const ALLOWED = new Map<string, number>([
	["owner.ts", 8], // the legacy id itself
	["queue.ts", 6], // Priority, Trigger
	["docs.ts", 3], // EndReason, upkeep why
	["records.ts", 2], // upkeep why
	["prompt.ts", 2], // the "alex" trigger, upkeep why
	["about.ts", 3], // Trust
	["persona.ts", 4], // Job.to
	["script-card.ts", 3], // CardJob.to
	["browser-check.ts", 2], // the checker's JSON key, its prompt
	["runtime.ts", 13], // queue priorities and upkeep why
	["holds.ts", 4], // the spend caps telling the owner's own work by its priority and trigger
	["web-messages.ts", 1], // queue priorities
	["web-personas.ts", 2], // schedules source, upkeep why
	["tools/build.ts", 1], // run priority
	["tools/spawn.ts", 1], // run priority
]);

const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : /\.(ts|js)$/.test(e.name) ? [path.join(dir, e.name)] : []));

test("a quoted alex is in src only where it is a state token", () => {
	const found = new Map<string, number>();
	for (const f of files(SRC)) {
		const n = (fs.readFileSync(f, "utf8").match(/(["'`])alex\1/g) ?? []).length;
		if (n) found.set(path.relative(SRC, f), n);
	}
	const stray = [...found.keys()].filter((f) => !ALLOWED.has(f));
	assert.deepEqual(stray, [], `a quoted "alex" outside the state-token files: ${stray.join(", ")}; compare with house.owner.id instead`);
	assert.deepEqual(Object.fromEntries(found), Object.fromEntries(ALLOWED), "the count of quoted alex per file: a new one must be a state token, and then its count is raised here");
});

test("no quoted alex in the plugins shipped here: they read the owner from env.owner", () => {
	const found = files(path.join(SRC, "..", "plugins")).filter((f) => /(["'`])alex\1/.test(fs.readFileSync(f, "utf8")));
	assert.deepEqual(found, []);
});

test("the page compares with the owner the server names, not with alex, except for the trigger token", () => {
	const html = uiSource();
	const hits = html.split("\n").filter((l) => /[!=]==\s*"alex"/.test(l));
	// `t === "alex"` is the trigger a run was woken for (src/queue.ts), the other state token the page reads.
	assert.deepEqual(hits.map((l) => l.trim()), ['if (t === "alex") return "working on your message";']);
});
