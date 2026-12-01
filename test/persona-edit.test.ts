// withTools: bots.tools changed in place, every other byte kept, and everything else refused with nothing written.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { loadPersona } from "../src/persona.ts";
import { EditRefused, FileChanged, readPersonaForEdit, withMcp, withTools, writePersona, type Splice } from "../src/persona-edit.ts";
import { makeHouse } from "./helpers.ts";

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "pe-root-"));
const load = (t: string) => loadPersona(ROOT, "pe", t);
const on = (raw: string, tools: string[]) => withTools(raw, tools, load).text;
const refused = (raw: string, tools: string[], reason?: string) =>
	assert.throws(
		() => withTools(raw, tools, load),
		(e: unknown) => e instanceof EditRefused && (reason === undefined || e.reason === reason),
	);
const doc = (fm: string, body = "Body.") => `---\n${fm}---\n${body}\n`;
const fixture = (name: string) => fs.readFileSync(new URL(`./fixtures/personas/${name}.md`, import.meta.url), "utf8");
const template = (name: string) => fs.readFileSync(new URL(`../house-template/personas/${name}/persona.md`, import.meta.url), "utf8");

/** The lines that differ, as [old, new] pairs after dropping equal lines in order (the splices here only change or add lines). */
const lineDiff = (a: string, b: string) => {
	const x = a.split("\n");
	const y = b.split("\n");
	let i = 0;
	while (i < x.length && i < y.length && x[i] === y[i]) i++;
	let j = 0;
	while (j < x.length - i && j < y.length - i && x[x.length - 1 - j] === y[y.length - 1 - j]) j++;
	return [x.slice(i, x.length - j), y.slice(i, y.length - j)];
};

test("a flow list: a tool is added at the end and taken out, one line changes, comments and quoting elsewhere stay", () => {
	const raw = doc("description: 'it''s  odd'   # why\nbots:\n  # when\n  schedule:   [ '0 9 * * 1' ]\n  tools: [oc, shell]   # kept\n  turns: 3\n");
	const added = on(raw, ["oc", "shell", "tasks"]);
	assert.deepEqual(lineDiff(raw, added), [["  tools: [oc, shell]   # kept"], ["  tools: [oc, shell, tasks]   # kept"]]);
	const removed = on(added, ["oc", "tasks"]);
	assert.deepEqual(lineDiff(raw, removed), [["  tools: [oc, shell]   # kept"], ["  tools: [oc, tasks]   # kept"]]);
	assert.equal(on(added, ["oc", "shell"]), raw, "on then off gives the original bytes");
});

test("the last tool off writes tools: []", () => {
	const raw = doc("bots:\n  tools: [oc]\n");
	const off = on(raw, []);
	assert.equal(off, doc("bots:\n  tools: []\n"));
	assert.equal(on(off, ["oc"]), doc("bots:\n  tools: [oc]\n"));
});

test("empty tools:, tools: [] and tools: ~ take a list", () => {
	assert.equal(on(doc("bots:\n  tools:\n  turns: 3\n"), ["oc"]), doc("bots:\n  tools: [oc]\n  turns: 3\n"));
	assert.equal(on(doc("bots:\n  tools: # none\n  turns: 3\n"), ["oc"]), doc("bots:\n  tools: [oc] # none\n  turns: 3\n"));
	assert.equal(on(doc("bots:\n  tools: []\n"), ["oc", "check"]), doc("bots:\n  tools: [oc, check]\n"));
	assert.equal(on(doc("bots:\n  tools: ~\n  turns: 3\n"), ["oc"]), doc("bots:\n  tools: [oc]\n  turns: 3\n"));
	assert.equal(on(doc("bots:\n  tools: null\n"), ["oc"]), doc("bots:\n  tools: [oc]\n"));
});

test("a missing tools goes right under bots:, never under the comment that belongs to the next key", () => {
	const raw = doc("description: x\nbots:\n  # A cron expression or a list of them.\n  schedule: []\n  timeout: 15m\n");
	const out = on(raw, ["oc"]);
	assert.equal(out, doc("description: x\nbots:\n  tools: [oc]\n  # A cron expression or a list of them.\n  schedule: []\n  timeout: 15m\n"));
	assert.equal(on(out, []), doc("description: x\nbots:\n  tools: []\n  # A cron expression or a list of them.\n  schedule: []\n  timeout: 15m\n"));
	// A comment after the bots: key on its own line stays on it.
	assert.equal(on(doc("bots: # the rest\n  turns: 3\n"), ["oc"]), doc("bots: # the rest\n  tools: [oc]\n  turns: 3\n"));
});

test("a bare bots: and a missing bots", () => {
	assert.equal(on(doc("description: x\nbots:\n"), ["oc"]), doc("description: x\nbots:\n  tools: [oc]\n"));
	assert.equal(on(doc("bots: # nothing yet\nname: Ops\n"), ["oc"]), doc("bots: # nothing yet\n  tools: [oc]\nname: Ops\n"));
	assert.equal(on(doc("description: x\n"), ["oc"]), doc("description: x\nbots:\n  tools: [oc]\n"));
	assert.equal(on(doc("description: x\n# the end\n"), ["oc"]), doc("description: x\n# the end\nbots:\n  tools: [oc]\n"));
	assert.equal(on("---\n---\nBody.\n", ["oc"]), doc("bots:\n  tools: [oc]\n"));
});

test("a CRLF file keeps its line endings", () => {
	const raw = "---\r\ndescription: x\r\nbots:\r\n  turns: 3\r\n---\r\nBody.\r\n";
	const out = on(raw, ["oc"]);
	assert.equal(out, "---\r\ndescription: x\r\nbots:\r\n  tools: [oc]\r\n  turns: 3\r\n---\r\nBody.\r\n");
	assert.equal(on(out, []), "---\r\ndescription: x\r\nbots:\r\n  tools: []\r\n  turns: 3\r\n---\r\nBody.\r\n");
	const flow = "---\r\nbots:\r\n  tools: [oc]\r\n---\r\nx\r\n";
	assert.equal(on(on(flow, ["oc", "check"]), ["oc"]), flow);
	assert.equal(on("---\r\ndescription: x\r\n---\r\nx\r\n", ["oc"]), "---\r\ndescription: x\r\nbots:\r\n  tools: [oc]\r\n---\r\nx\r\n");
});

test("non-ASCII before the span: the checks compare bytes, not character counts", () => {
	const raw = doc("description: café 😀 日本語\nname: Ünï\nbots:\n  tools: [oc]\n  schedule: []\n");
	const out = on(raw, ["oc", "tasks"]);
	assert.equal(out, doc("description: café 😀 日本語\nname: Ünï\nbots:\n  tools: [oc, tasks]\n  schedule: []\n"));
	assert.equal(on(out, ["oc"]), raw);
	const none = doc("description: café 😀\nbots:\n  schedule: []\n");
	assert.equal(on(on(none, ["oc"]), []), doc("description: café 😀\nbots:\n  tools: []\n  schedule: []\n"));
});

test("shapes it will not touch are refused with a reason and nothing is written", () => {
	refused(doc("bots:\n  tools:\n    - oc\n"), ["oc", "tasks"], "tools-block");
	refused(doc("bots: {tools: [oc]}\n"), ["oc", "tasks"], "bots-form");
	refused(doc("bots: ~\n"), ["oc"], "bots-form");
	refused(doc("bots:\n  tools: [oc] \n  tools: [check]\n"), ["oc"], "parse");
	refused(doc("bots:\n  tools: [oc,\n    # why\n    check]\n"), ["oc"], "span-grammar");
	refused(doc("bots:\n  tools: ['oc']\n"), ["oc", "tasks"], "span-grammar");
	refused(doc("bots:\n  tools: [oc\n"), ["oc"], "parse");
	refused(doc("bots:\n  tools: oc\n"), ["oc", "tasks"], "tools-form");
	// An anchor with an alias in workers would follow the change without a word.
	refused(doc("bots:\n  tools: &t [oc, kb_search]\n  workers:\n    daily: 2\n    tools: *t\n"), ["oc", "kb_search", "tasks"], "anchors");
	refused(doc("bots:\n  tools: !!seq [oc]\n"), ["oc", "tasks"], "anchors");
	refused("no frontmatter\n", ["oc"], "split");
	refused(doc("bots:\n  tools: [oc]\n"), ["oc", "Bad Name"], "tool-name");
	for (const e of ["bots:\n  tools: !!seq [oc]\n", "bots:\n  tools: &t [oc]\n"]) {
		try {
			withTools(doc(e), ["oc"], load);
			assert.fail("refused");
		} catch (err) {
			assert.doesNotMatch((err as Error).message, /persona\.md/, "an owner sentence never names the file");
		}
	}
});

test("the loader's own rules still refuse: browser on a continuous persona, an unknown tool", () => {
	refused(doc("bots:\n  tools: [oc]\n"), ["oc", "browser"], "load");
	assert.equal(on(doc("bots:\n  session: fresh\n  tools: [oc]\n"), ["oc", "browser"]), doc("bots:\n  session: fresh\n  tools: [oc, browser]\n"));
	refused(doc("bots:\n  tools: [oc]\n"), ["oc", "n8n"], "load");
});

test("a splice that does more than the one change is refused by the verification", () => {
	const raw = doc("description: x\nbots:\n  tools: [oc]\n  turns: 3\n");
	const good = (r: string, t: readonly string[]) => {
		const start = r.indexOf("[oc]");
		const splice: Splice = { start, end: start + 4, insert: `[${t.join(", ")}]` };
		return { splice, text: r.slice(0, start) + splice.insert + r.slice(start + 4) };
	};
	const run = (make: (r: string, t: readonly string[]) => { splice: Splice; text: string }) => withTools(raw, ["oc", "tasks"], load, { splice: make });
	assert.equal(run(good).text, doc("description: x\nbots:\n  tools: [oc, tasks]\n  turns: 3\n"));
	// The text also changes a character elsewhere.
	const wrong = (r: string, t: readonly string[]) => {
		const g = good(r, t);
		return { ...g, text: g.text.replace("description: x", "description: y") };
	};
	assert.throws(() => run(wrong), (e: unknown) => e instanceof EditRefused && e.reason === "head-changed");
	// The text drops the tail.
	assert.throws(() => run((r, t) => ({ ...good(r, t), text: good(r, t).text.replace("  turns: 3\n", "") })), (e: unknown) => e instanceof EditRefused && e.reason === "tail-changed");
	// The offsets name something that is not a tool list.
	assert.throws(
		() =>
			run((r) => {
				const start = r.indexOf("description: x");
				return { splice: { start, end: start + 14, insert: "description: y" }, text: r.slice(0, start) + "description: y" + r.slice(start + 14) };
			}),
		(e: unknown) => e instanceof EditRefused && e.reason === "span-grammar",
	);
	// The offsets are character counts where bytes are needed: the edit lands in the wrong place.
	const wide = doc("description: 😀😀😀\nbots:\n  tools: [oc]\n");
	assert.throws(
		() =>
			withTools(wide, ["oc", "tasks"], load, {
				splice: (r) => {
					const at = Buffer.from(r).indexOf("[oc]");
					return { splice: { start: at, end: at + 4, insert: "[oc, tasks]" }, text: r.slice(0, at) + "[oc, tasks]" + r.slice(at + 4) };
				},
			}),
		(e: unknown) => e instanceof EditRefused,
	);
	// The right span and a list that is right, with another key smuggled in after it: only the whole-frontmatter comparison sees it.
	assert.throws(
		() =>
			run((r) => {
				const start = r.indexOf("[oc]");
				const insert = "[oc, tasks]\n  runs_per_hour: 99";
				return { splice: { start, end: start + 4, insert }, text: r.slice(0, start) + insert + r.slice(start + 4) };
			}),
		(e: unknown) => e instanceof EditRefused && e.reason === "frontmatter-differs",
	);
	// Right bytes, but a tool list that is not the one asked for.
	assert.throws(() => run((r) => {
		const start = r.indexOf("[oc]");
		return { splice: { start, end: start + 4, insert: "[oc, check]" }, text: r.slice(0, start) + "[oc, check]" + r.slice(start + 4) };
	}), (e: unknown) => e instanceof EditRefused && e.reason === "tools-differ");
});

test("corpus: on then off gives the original bytes, or tools: [] where the key was absent, for every house-template and live shape", () => {
	const cases: [string, string][] = [
		...["admin", "builder", "example"].map((n): [string, string] => [`template ${n}`, template(n)]),
		...["admin", "chief", "dadjoke", "example", "news", "ops", "ops.migrated", "researcher"].map((n): [string, string] => [`fixture ${n}`, fixture(n)]),
		["flow list", doc("description: x\nbots:\n  tools: [oc, kb_search]\n  turns: 5\n")],
		["absent tools", doc("description: x\nbots:\n  schedule: []\n  timeout: 15m\n")],
		["comment above the first key", doc("description: x\nbots:\n  # A cron expression.\n  schedule: []\n")],
		["workers block", doc("bots:\n  tools: [oc]\n  workers:\n    daily: 3\n    tools: [oc]\n")],
		["mcp block list", doc("bots:\n  mcp:\n    - a\n    - b/c\n  turns: 3\n")],
		["no bots", doc("description: x\n")],
	];
	for (const [name, raw] of cases) {
		let tools: string[] = [];
		try {
			tools = load(raw).tools;
		} catch {
			assert.fail(`${name} does not load`);
		}
		const add = ["tasks", "check", "imagegen"].find((t) => !tools.includes(t))!;
		const withAdd = on(raw, [...tools, add]);
		assert.notEqual(withAdd, raw, name);
		const back = on(withAdd, tools);
		if (/\n\s+tools:/.test(raw) || /^\s*tools:/m.test(raw)) assert.equal(back, raw, `${name}: the original bytes`);
		else {
			assert.deepEqual(load(back).tools, [], name);
			const lines = raw.split("\n");
			const bots = lines.indexOf("bots:");
			const want = bots >= 0 ? [...lines.slice(0, bots + 1), "  tools: []", ...lines.slice(bots + 1)].join("\n") : raw.replace(/\n---\n/, "\nbots:\n  tools: []\n---\n");
			assert.equal(back, want, `${name}: only the empty tools line is new`);
		}
		// Taking away every tool of a persona that has some, then putting them back, is also the original.
		if (tools.length && !load(raw).workers?.tools.length) assert.equal(on(on(raw, []), tools), raw, `${name}: all off, all on`);
	}
});

test("readPersonaForEdit: a regular file, invalid UTF-8, a symlinked file or folder, a missing one", () => {
	const house = makeHouse({ ok: doc("bots:\n  tools: [oc]\n"), bad: "x", linked: "x", gone: "x" });
	const r = readPersonaForEdit(house, "ok");
	assert.ok(r.kind === "ok" && r.text === doc("bots:\n  tools: [oc]\n") && r.sha.length === 64);
	// 0xFF is not UTF-8: decoding would put U+FFFD in its place.
	fs.writeFileSync(path.join(house.personaDir("bad"), "persona.md"), Buffer.concat([Buffer.from("---\ndescription: x\nbots:\n  tools: [oc]\n---\nBody \n"), Buffer.from([0xff, 0xfe]), Buffer.from("\n")]));
	assert.equal(readPersonaForEdit(house, "bad").kind, "utf8");
	const real = path.join(house.personaDir("ok"), "persona.md");
	fs.rmSync(path.join(house.personaDir("linked"), "persona.md"));
	fs.symlinkSync(real, path.join(house.personaDir("linked"), "persona.md"));
	assert.equal(readPersonaForEdit(house, "linked").kind, "symlink");
	fs.rmSync(house.personaDir("gone"), { recursive: true });
	assert.equal(readPersonaForEdit(house, "gone").kind, "missing");
	const dirLink = path.join(house.root, "personas", "viadir");
	fs.symlinkSync(house.personaDir("ok"), dirLink);
	assert.equal(readPersonaForEdit(house, "viadir").kind, "symlink");
});

test("writePersona: the file changes, a stale sha is refused before the rename, a failed write leaves the file as it was", () => {
	const raw = doc("bots:\n  tools: [oc]\n");
	const house = makeHouse({ p: raw });
	const file = path.join(house.personaDir("p"), "persona.md");
	const read = readPersonaForEdit(house, "p");
	assert.ok(read.kind === "ok");
	// Edited by hand between the read and the rename (the sha is read once more right before it).
	fs.writeFileSync(file, doc("bots:\n  tools: [check]\n"));
	assert.throws(() => writePersona(house, "p", doc("bots:\n  tools: [oc, tasks]\n"), read.sha), FileChanged);
	assert.equal(fs.readFileSync(file, "utf8"), doc("bots:\n  tools: [check]\n"));
	assert.deepEqual(fs.readdirSync(house.personaDir("p")).filter((n) => n.endsWith(".tmp")), [], "no temp file is left");
	// A failed write: a folder that takes no new file.
	const now = readPersonaForEdit(house, "p");
	assert.ok(now.kind === "ok");
	fs.chmodSync(house.personaDir("p"), 0o555);
	try {
		assert.throws(() => writePersona(house, "p", doc("bots:\n  tools: [check, tasks]\n"), now.sha));
	} finally {
		fs.chmodSync(house.personaDir("p"), 0o755);
	}
	assert.equal(fs.readFileSync(file, "utf8"), doc("bots:\n  tools: [check]\n"));
	writePersona(house, "p", doc("bots:\n  tools: [check, tasks]\n"), now.sha);
	assert.equal(fs.readFileSync(file, "utf8"), doc("bots:\n  tools: [check, tasks]\n"));
});

test("the byte checks use byte offsets: with wide characters before the span, a change just before it is still seen", () => {
	const raw = doc("description: 😀😀😀 café\nbots:\n  tools: [oc]\n");
	const wrong = (r: string) => {
		const start = r.indexOf("[oc]");
		const insert = "[oc, tasks]";
		// The offsets are right; the text also changes the space before the list.
		return { splice: { start, end: start + 4, insert }, text: r.slice(0, start - 1) + "x" + insert + r.slice(start + 4) };
	};
	assert.throws(() => withTools(raw, ["oc", "tasks"], load, { splice: wrong }), (e: unknown) => e instanceof EditRefused && e.reason === "head-changed");
	// The same with the tail: a character changed just after the span.
	const wrongTail = (r: string) => {
		const start = r.indexOf("[oc]");
		const insert = "[oc, tasks]";
		return { splice: { start, end: start + 4, insert }, text: r.slice(0, start) + insert + "x" + r.slice(start + 5) };
	};
	assert.throws(() => withTools(raw, ["oc", "tasks"], load, { splice: wrongTail }), (e: unknown) => e instanceof EditRefused && e.reason === "tail-changed");
});

test("withMcp: an app is added to bots.mcp and taken out in place, a bots.mcp line is added when there is none, and a block list becomes a flow list", () => {
	const mcp = (raw: string, e: string[]) => withMcp(raw, e, load).text;
	const raw = doc("bots:\n  tools: [oc]   # kept\n  mcp: [n8n/search_*, notes]  # why\n");
	const added = mcp(raw, ["n8n/search_*", "notes", "composio-gmail"]);
	assert.deepEqual(lineDiff(raw, added), [["  mcp: [n8n/search_*, notes]  # why"], ["  mcp: [n8n/search_*, notes, composio-gmail]  # why"]]);
	assert.equal(mcp(added, ["n8n/search_*", "notes"]), raw, "on then off gives the original bytes");
	const none = doc("bots:\n  tools: [oc]\n");
	assert.deepEqual(lineDiff(none, mcp(none, ["composio-gmail"])), [[], ["  mcp: [composio-gmail]"]]);
	assert.equal(withMcp(none, ["composio-gmail"], load).persona.mcp[0], "composio-gmail");
	// A block list, as Admin writes it: rewritten on the key's line, every other line kept.
	const block = doc("bots:\n  session: fresh\n  mcp:\n    - notes/list\n    - n8n/search_*\n  turns: 3\n");
	assert.equal(mcp(block, ["n8n/search_*"]), doc("bots:\n  session: fresh\n  mcp: [n8n/search_*]\n  turns: 3\n"));
	assert.equal(mcp(doc("bots:\n  mcp:\n    - notes\n"), []), doc("bots:\n  mcp: []\n"), "the last entry out leaves an empty list");
	assert.throws(() => withMcp(doc("bots:\n  mcp:\n    - notes\n    # why\n    - x\n"), ["x"], load), (e: unknown) => e instanceof EditRefused && e.reason === "span-grammar", "a comment among the items would be lost");
	assert.throws(() => withMcp(doc("bots:\n  mcp:  # why\n    - notes\n"), [], load), (e: unknown) => e instanceof EditRefused && e.reason === "span-grammar", "so would one on the key's line");
	assert.throws(() => withMcp(raw, ["bad entry"], load), (e: unknown) => e instanceof EditRefused && e.reason === "mcp-entry");
});
