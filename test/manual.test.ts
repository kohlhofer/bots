// bots_docs: the docs a persona reads about bots (src/manual.ts). Splitting into paragraphs, the index, an outline, a word
// search, an open with its cut, what is left out, and the tool in a real run on the docs of this checkout.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { docsIndex, docsOutline, loadDocs, MAX_PARA, openDoc, parseDoc, searchDocs, START } from "../src/manual.ts";
import { callTools, makeHouse, persona } from "./helpers.ts";

const MD = "# Runs\n\nIntro line. More.\n\n## Run Limits\n\nA persona may start runs_per_hour runs.\n\n```\ncode\n\nstill code\n```\n\n## Sessions\n\nOne conversation per persona.\n";

test("a file splits into paragraphs under their heading, a code fence whole", () => {
	const d = parseDoc("runs", MD, "how a run goes");
	assert.equal(d.title, "Runs");
	assert.deepEqual(d.paras.map((p) => [p.id, p.heading]), [["runs:1", ""], ["runs:2", "Run Limits"], ["runs:3", "Run Limits"], ["runs:4", "Sessions"]]);
	assert.equal(d.paras[2].text, "```\ncode\n\nstill code\n```");
});

test("the index lists the readable files, the start first, without the index or the release checklist", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docs-"));
	fs.writeFileSync(path.join(dir, "README.md"), "- [Runs](runs.md): how a run goes.\n");
	fs.writeFileSync(path.join(dir, "runs.md"), MD);
	fs.writeFileSync(path.join(dir, "releasing.md"), "# Releasing\n\nTag it.\n");
	fs.writeFileSync(path.join(dir, `${START}.md`), "# For Personas\n\nRead me first.\n");
	const docs = loadDocs(dir);
	assert.deepEqual(docs.map((d) => d.name), [START, "runs"]);
	assert.match(docsIndex(docs), /- runs: how a run goes\./);
	assert.equal(docsIndex(loadDocs(path.join(dir, "missing"))), "No docs are installed with this copy of bots.");
	assert.match(docsIndex(docs, "bots 0.6.0 (commit abc1234)"), /^The docs of the bots you run in, as installed\. .*\nThey came with the code that runs now, bots 0\.6\.0 \(commit abc1234\): where a doc and a tool's own description disagree, the tool is right/);
});

test("the stamp names this checkout's version and commit", async () => {
	const { docsStamp } = await import("../src/tools/manual.ts");
	const { packageVersion } = await import("../src/release.ts");
	assert.match(docsStamp(), new RegExp(`^bots ${packageVersion().replace(/\./g, "\\.")}( \\((commit [0-9a-f]{7,}|release v\\S+)\\))?$`));
});

test("an outline, a search and an open by id; an unknown one is undefined", () => {
	const docs = [parseDoc("runs", MD)];
	const outline = docsOutline(docs, "Runs.md")!;
	assert.match(outline, /## Run Limits\n- runs:2: A persona may start runs_per_hour runs\./);
	const hits = searchDocs(docs, "conversation persona");
	assert.match(hits.split("\n")[1], /^- runs:4 \(runs, Sessions\): One conversation per persona\.$/, "the paragraph with both words is first");
	assert.match(searchDocs(docs, "zebra"), /^No paragraph has any of: zebra/);
	assert.match(openDoc(docs, "runs:2")!, /^runs:2 \(runs, Run Limits\):\n\nA persona may start/);
	assert.equal(openDoc(docs, "runs:99"), undefined);
	assert.equal(docsOutline(docs, "nope"), undefined);
});

test("a paragraph over the cap is cut with where to read on", () => {
	const docs = [parseDoc("big", `# Big\n\n${"x".repeat(MAX_PARA + 10)}\n`)];
	const first = openDoc(docs, "big:1")!;
	assert.match(first, new RegExp(`\\[cut: open big:1 with from ${MAX_PARA} to read on\\]$`));
	assert.equal(openDoc(docs, "big:1", MAX_PARA)!.endsWith("x".repeat(10)), true);
});

test("a persona reads the docs of this checkout with bots_docs", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const [index, hits, opened] = await callTools(house, "ops", [["bots_docs", {}], ["bots_docs", { query: "bots_docs paragraph" }], ["bots_docs", { open: `${START}:1` }]]);
	assert.match(index.text, new RegExp(`Start with ${START}`));
	assert.ok(!/- releasing:/.test(index.text), "the release checklist is not listed");
	assert.match(hits.text, /paragraphs? match/);
	assert.match(opened.text, /written to a persona/);
});
