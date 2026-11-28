// The splices that change bots.yaml (src/config-edit.ts): every byte an edit does not mean to change stays, comments included, and what the file reads
// as afterwards is what the edit meant. Over house-template/bots.yaml, which is full of comments, and over the shapes a hand-written file takes.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { edit, EditRefused, editOnce, type Op } from "../src/config-edit.ts";
import { parseConfig } from "../src/config.ts";

const TEMPLATE = fs.readFileSync(path.join(import.meta.dirname, "..", "house-template", "bots.yaml"), "utf8");
const house = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-edit-")));
const set = (p: string, value: string | number | boolean): Op => ({ kind: "set", path: p.split("."), value });
const remove = (p: string): Op => ({ kind: "remove", path: p.split(".") });
const resolve = (s: string) => (s.startsWith("~/") ? path.join("/home/sam", s.slice(2)) : path.resolve(house, s));
const unplug = (spec: string): Op => ({ kind: "plugin-remove", abs: resolve(spec), resolve });


test("a value is replaced in place: its inline comment and every other byte stay", () => {
	const raw = "# the house\nconcurrency: 1  # runs at once\nhop_limit: 4\n\n# tail\nport: 7766\n";
	const r = edit(raw, [set("concurrency", 2)]);
	assert.equal(r.text, "# the house\nconcurrency: 2  # runs at once\nhop_limit: 4\n\n# tail\nport: 7766\n");
	assert.deepEqual(r.lost, []);
	// The same edit twice, or to the value it has, changes nothing.
	assert.equal(edit(r.text, [set("concurrency", 2)]).text, r.text);
});

test("over the template: a name and limits change, a model block and a plugin are appended, and every other byte is equal", () => {
	const r = edit(TEMPLATE, [set("owner.name", "Sam Rivera"), set("concurrency", 3), set("build_timeout", "45m"), set("model.base_url", "http://127.0.0.1:11434/v1"), set("model.id", "qwen3"), set("model.thinking", "high"), { kind: "plugin-add", spec: "~/code/weather" }]);
	const lines = TEMPLATE.split("\n");
	const out = r.text.split("\n");
	// Every line of the template is still there, in order, except the three whose values changed.
	let i = 0;
	const changed: string[] = [];
	for (const l of lines) {
		while (i < out.length && out[i] !== l) {
			if (/^(concurrency|build_timeout):/.test(l) && /^(concurrency|build_timeout):/.test(out[i])) break;
			i++;
		}
		if (out[i] !== l) changed.push(`${l} -> ${out[i]}`);
		i++;
	}
	assert.deepEqual(changed, ["concurrency: 1 -> concurrency: 3", "build_timeout: 90m -> build_timeout: \"45m\""]);
	assert.ok(r.text.startsWith(TEMPLATE.split("\n").slice(0, 3).join("\n")), "the comments at the top are untouched");
	assert.ok(r.text.includes("# model:\n#   base_url: http://127.0.0.1:11434/v1\n"), "the commented example stays a comment");
	assert.ok(r.text.includes("# plugins:\n#   - ~/code/my-plugin\n"));
	const parsed = YAML.parse(r.text);
	assert.deepEqual(parsed.owner, { name: "Sam Rivera" });
	assert.deepEqual(parsed.model, { base_url: "http://127.0.0.1:11434/v1", id: "qwen3", thinking: "high" });
	assert.deepEqual(parsed.plugins, ["~/code/weather"]);
	assert.ok(r.text.endsWith('plugins:\n  - "~/code/weather"\n'));
	// And what it reads as is a config the start accepts.
	assert.equal(parseConfig(r.text, house, { HOME: "/home/sam" }).owner.name, "Sam Rivera");
});

test("a name that YAML would read as another type is written quoted, and reads back as the string", () => {
	for (const name of ["Null", "true", "123", "No", "~"]) {
		const r = edit("port: 7766\n", [set("owner.name", name)]);
		assert.equal(YAML.parse(r.text).owner.name, name, name);
		assert.match(r.text, /name: "/);
	}
	assert.equal(YAML.parse(edit("", [set("owner.name", 'Sam "the" O\'Neil')]).text).owner.name, 'Sam "the" O\'Neil');
});

test("an absent file, a file of comments and a file with no final newline all take a new key", () => {
	assert.equal(edit("", [set("concurrency", 2)]).text, "concurrency: 2\n");
	assert.equal(edit("# only a comment\n", [set("concurrency", 2)]).text, "# only a comment\nconcurrency: 2\n");
	assert.equal(edit("port: 7766", [set("concurrency", 2)]).text, "port: 7766\nconcurrency: 2\n");
});

test("a key with nothing after it takes its value after the colon, and an `owner:` with nothing under it takes its child under it", () => {
	assert.equal(edit("concurrency:  # runs\nport: 1\n", [set("concurrency", 2)]).text, "concurrency: 2  # runs\nport: 1\n");
	assert.equal(edit("owner:\nport: 1\n", [set("owner.name", "Sam")]).text, 'owner:\n  name: "Sam"\nport: 1\n');
	assert.equal(edit("owner:  # who\nport: 1\n", [set("owner.name", "Sam")]).text, 'owner:  # who\n  name: "Sam"\nport: 1\n');
});

test("a missing child goes after the last pair of an existing block, at its indent", () => {
	const raw = "model:\n    base_url: http://x/v1   # the server\n    id: q\nport: 1\n";
	assert.equal(edit(raw, [set("model.thinking", "low")]).text, "model:\n    base_url: http://x/v1   # the server\n    id: q\n    thinking: \"low\"\nport: 1\n");
});

test("removing a key deletes its line and reports a comment that was on it", () => {
	const raw = "# a\nconcurrency: 2  # runs at once\nport: 1\n";
	const r = edit(raw, [remove("concurrency")]);
	assert.equal(r.text, "# a\nport: 1\n");
	assert.deepEqual(r.lost, ["# runs at once"]);
	assert.deepEqual(edit("a: 1\nb: 2\n", [remove("b")]).lost, []);
	assert.equal(edit("a: 1\n", [remove("nothing")]).text, "a: 1\n");
	// The only child of owner: goes with its parent line, which then says nothing; a parent line with a comment of its own stays.
	assert.equal(edit('owner:\n  name: "Sam"\nport: 1\n', [remove("owner.name")]).text, "port: 1\n");
	assert.equal(edit('owner:  # who\n  name: "Sam"\nport: 1\n', [remove("owner.name")]).text, "owner:  # who\nport: 1\n");
	assert.equal(edit('port: 1\n', [set("owner.name", "Sam"), remove("owner.name")]).text, "port: 1\n", "a set and its removal leave the file as it was");
});

test("a # inside a quoted value is not a comment", () => {
	assert.deepEqual(edit('build_repo: "https://x/y#z"\nport: 1\n', [remove("build_repo")]).lost, []);
});

test("plugins: add to a block list, a one-line flow list, a null key and an absent key", () => {
	const block = edit("plugins:\n  - ~/a  # first\n  - ~/b\nport: 1\n", [{ kind: "plugin-add", spec: "~/c" }]).text;
	assert.equal(block, 'plugins:\n  - ~/a  # first\n  - ~/b\n  - "~/c"\nport: 1\n');
	assert.equal(edit("plugins: [~/a]\nport: 1\n", [{ kind: "plugin-add", spec: "~/b" }]).text, 'plugins: ["~/a", "~/b"]\nport: 1\n');
	assert.equal(edit("plugins: []\n", [{ kind: "plugin-add", spec: "~/b" }]).text, 'plugins: ["~/b"]\n');
	assert.equal(edit("plugins:\nport: 1\n", [{ kind: "plugin-add", spec: "~/b" }]).text, 'plugins:\n  - "~/b"\nport: 1\n');
	assert.equal(edit("port: 1\n", [{ kind: "plugin-add", spec: "~/b" }]).text, 'port: 1\nplugins:\n  - "~/b"\n');
	for (const t of [block, edit("plugins: [~/a]\n", [{ kind: "plugin-add", spec: "~/b" }]).text]) assert.equal(YAML.parse(t).plugins.at(-1).slice(-1) !== "", true);
});

test("plugins: remove from the middle by the folder the config resolves, remove the last one as `plugins: []`, report a lost comment", () => {
	const raw = "plugins:\n  - ~/a\n  - ./plugins/b  # mine\n  - ~/c\nport: 1\n";
	const r = edit(raw, [unplug("./plugins/b")]);
	assert.equal(r.text, "plugins:\n  - ~/a\n  - ~/c\nport: 1\n");
	assert.deepEqual(r.lost, ["# mine"]);
	// An entry written another way that resolves to the same folder is the one removed.
	assert.equal(edit("plugins:\n  - ~/a\n  - /home/sam/b\n", [unplug("~/b")]).text, "plugins:\n  - ~/a\n");
	assert.equal(edit("plugins:\n  - ~/a\nport: 1\n", [unplug("~/a")]).text, "plugins: []\nport: 1\n");
	assert.equal(edit("plugins: [~/a, ~/b]\n", [unplug("~/a")]).text, 'plugins: ["~/b"]\n');
	assert.equal(edit("plugins: [~/a]\n", [unplug("~/a")]).text, "plugins: []\n");
	assert.equal(edit("plugins:\n  - ~/a\n", [unplug("~/zzz")]).text, "plugins:\n  - ~/a\n", "not listed: nothing changes");
	// Never a null key: a start refuses it while a persona names a plugin's tool.
	assert.ok(YAML.parse(edit("plugins:\n  - ~/a\n", [unplug("~/a")]).text).plugins instanceof Array);
});

test("a shape that cannot be changed without touching other lines is refused with the page's sentence", () => {
	const refused = (raw: string, op: Op, why: RegExp) =>
		assert.throws(() => edit(raw, [op]), (e: Error) => e instanceof EditRefused && /^bots\.yaml writes .+ in a way this page cannot change without touching other lines/.test(e.message) && /Change it by hand\.$/.test(e.message) && why.test(e.message), raw);
	refused("a: &x 1\nconcurrency: 1\n", set("concurrency", 2), /an anchor/);
	refused("a: &x 1\nb: *x\nconcurrency: 1\n", set("concurrency", 2), /an alias|an anchor/);
	refused("concurrency: !!int 1\n", set("concurrency", 2), /a tag/);
	refused("model: {base_url: http://x/v1, id: q}\n", set("model.thinking", "low"), /flow map/);
	refused("owner: {name: Sam}\n", set("owner.name", "Al"), /flow map/);
	refused("plugins: [\n  ~/a,\n  ~/b\n]\n", { kind: "plugin-add", spec: "~/c" }, /several lines/);
	refused("concurrency: 1\nconcurrency: 2\n", set("concurrency", 3), /unique|duplicate/i);
	refused("- a\n- b\n", set("concurrency", 3), /not a mapping/);
	refused("a: |\n  text\nb: 1\n", set("a", "x"), /one-line/);
	refused("concurrency: 1\n---\nport: 1\n", set("concurrency", 2), /./);
	refused("{a: 1}\n", set("concurrency", 2), /flow map/);
	refused("plugins: ~/a\n", { kind: "plugin-add", spec: "~/b" }, /not a list/);
});

test("a file with Windows line ends keeps them", () => {
	const raw = "# c\r\nconcurrency: 1\r\nport: 1\r\n";
	const r = edit(raw, [set("owner.name", "Sam"), set("hop_limit", 5)]);
	assert.ok(!/[^\r]\n/.test(r.text.replace(/\r\n/g, "")), "no bare line feed");
	assert.equal(r.text, '# c\r\nconcurrency: 1\r\nport: 1\r\nowner:\r\n  name: "Sam"\r\nhop_limit: 5\r\n');
});

test("a nested key under a scalar is not guessed at, and a top-level key that is missing goes at the end of the file, after the trailing comments", () => {
	assert.throws(() => edit("owner: Sam\n", [set("owner.name", "Al")]), EditRefused);
	assert.equal(edit("a: 1\n# tail\n", [set("b", 2)]).text, "a: 1\n# tail\nb: 2\n");
	assert.equal(edit("owner:\n  name: \"A\"\n", [set("concurrency", 2)]).text, "owner:\n  name: \"A\"\nconcurrency: 2\n");
});
