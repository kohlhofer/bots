// The file primitives (src/fsx.ts): a whole file replaced through a temp of its own, a line appended after a torn one, a folder
// of JSON read, and a file that does not parse moved aside.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { appendLine, quarantine, readJson, readJsonDir, writeAtomic } from "../src/fsx.ts";
import { setQuarantineReport } from "../src/house-log.ts";

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "fsx-"));

test("writeAtomic replaces the file, sets an exact mode, and leaves no temp when the write fails", () => {
	const dir = scratch();
	const file = path.join(dir, "sub", "a.json");
	writeAtomic(file, "one");
	writeAtomic(file, "two", { mode: 0o600, fsync: true });
	assert.equal(fs.readFileSync(file, "utf8"), "two");
	assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	assert.throws(() =>
		writeAtomic(file, "three", {
			beforeRename: () => {
				throw new Error("stop");
			},
		}),
	);
	assert.equal(fs.readFileSync(file, "utf8"), "two", "a throw before the rename leaves the file as it was");
	assert.deepEqual(fs.readdirSync(path.dirname(file)), ["a.json"], "no temp file is left");
});

test("appendLine makes the folder, ends each line, and starts fresh after a torn one", () => {
	const dir = scratch();
	const file = path.join(dir, "log", "x.jsonl");
	appendLine(file, "a");
	fs.appendFileSync(file, '{"torn');
	appendLine(file, "b");
	assert.equal(fs.readFileSync(file, "utf8"), 'a\n{"torn\nb\n');
});

test("a file that does not parse is moved aside and reported; a missing one is not", () => {
	const dir = scratch();
	const told: string[] = [];
	const unset = setQuarantineReport(dir, (file, to) => told.push(`${path.basename(file)} ${path.basename(to)}`));
	try {
		fs.writeFileSync(path.join(dir, "good.json"), '{"id":"g"}');
		fs.writeFileSync(path.join(dir, "bad.json"), '{"id":');
		fs.writeFileSync(path.join(dir, "other.json"), '{"nope":1}');
		fs.writeFileSync(path.join(dir, ".hidden.json"), "{");
		const got = readJsonDir(dir, (v) => ((v as { id?: unknown }).id ? (v as { id: string }) : undefined));
		assert.deepEqual(got, [{ id: "g" }]);
		const names = fs.readdirSync(dir).sort();
		assert.ok(!names.includes("bad.json"));
		assert.ok(names.some((n) => /^bad\.json\.corrupt-\d{4}-\d\d-\d\dT/.test(n)), "the bad file is kept beside, under a new name");
		assert.ok(names.includes(".hidden.json") && names.includes("other.json"), "a dotfile and a file of another shape are left alone");
		assert.equal(told.length, 1);
		assert.match(told[0], /^bad\.json bad\.json\.corrupt-/);
		assert.equal(readJson(path.join(dir, "missing.json")), undefined);
		assert.equal(quarantine(path.join(dir, "missing.json"), "gone"), undefined);
		assert.equal(told.length, 1);
		assert.deepEqual(readJsonDir(path.join(dir, "none"), (v) => v), []);
	} finally {
		unset();
	}
});

test("a file moved aside is told to the house it is in: two houses in one process each hear their own, and a file of neither is told to none", () => {
	const a = scratch();
	const b = scratch();
	const outside = scratch();
	const heard: Record<string, string[]> = { a: [], b: [] };
	const unsetA = setQuarantineReport(a, (file) => heard.a.push(path.basename(file)));
	const unsetB = setQuarantineReport(b, (file) => heard.b.push(path.basename(file)));
	try {
		for (const [dir, name] of [[a, "one.json"], [b, "two.json"], [outside, "three.json"]]) {
			fs.mkdirSync(path.join(dir, "runs"), { recursive: true });
			fs.writeFileSync(path.join(dir, "runs", name), "{");
			assert.equal(readJson(path.join(dir, "runs", name)), undefined);
		}
		assert.deepEqual(heard, { a: ["one.json"], b: ["two.json"] }, "the last house set does not hear the other's");
		assert.ok(fs.readdirSync(path.join(outside, "runs")).some((n) => n.startsWith("three.json.corrupt-")), "a file of no house is still moved aside");
	} finally {
		unsetA();
		unsetB();
	}
	fs.writeFileSync(path.join(a, "runs", "four.json"), "{");
	readJson(path.join(a, "runs", "four.json"));
	assert.deepEqual(heard.a, ["one.json"], "an unset house hears nothing more");
});
