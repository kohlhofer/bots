// The folders the Settings page offers as plugins (src/plugin-folder.ts): what is offered, a choice turned back into a path, the
// fingerprint of a folder, and how bots.yaml names it.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { aboutOf, fingerprint, foldersOf, offers, resolveChoice, specFor } from "../src/plugin-folder.ts";

function layout() {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "plugin-folder-")));
	const house = path.join(root, "house");
	const checkout = path.join(root, "checkout");
	const plugin = (dir: string, files: Record<string, string> = { "index.ts": "export default {};\n" }) => {
		fs.mkdirSync(dir, { recursive: true });
		for (const [n, t] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(dir, n)), { recursive: true });
			fs.writeFileSync(path.join(dir, n), t);
		}
		return dir;
	};
	fs.mkdirSync(path.join(house, "personas"), { recursive: true });
	return { root, house, checkout, folders: foldersOf(house, checkout), plugin };
}

test("offers: real subfolders with an entry file, not hidden, not listed, not links; a choice resolves only when it is on the offer", () => {
	const { root, house, folders, plugin } = layout();
	plugin(path.join(folders.house, "weather"));
	plugin(path.join(folders.repo, "moon"), { "index.js": "" });
	plugin(path.join(folders.repo, "listed"));
	plugin(path.join(folders.repo, "noentry"), { "readme.md": "" });
	plugin(path.join(folders.repo, ".hidden"));
	plugin(path.join(root, "outside"));
	fs.symlinkSync(path.join(root, "outside"), path.join(folders.house, "linked"));
	const listed = new Set([path.join(folders.repo, "listed")]);

	const [h, r] = offers(folders, house, listed);
	assert.deepEqual([h.source, h.usable, h.choices], ["house", true, [{ choice: "house:weather", name: "weather" }]]);
	assert.deepEqual([r.source, r.usable, r.choices], ["repo", true, [{ choice: "repo:moon", name: "moon" }]]);

	assert.deepEqual(resolveChoice("repo:moon", folders, house, listed), { dir: path.join(folders.repo, "moon"), source: "repo", name: "moon" });
	for (const bad of ["repo:listed", "house:linked", "repo:../house", "elsewhere:moon", 7, "repo:noentry"]) assert.equal(resolveChoice(bad, folders, house, listed), undefined, String(bad));
});

test("plugin.json gives a title and an about, as data: cut, cleaned, and ignored when it is a link, too big or not JSON", () => {
	const { root, folders, plugin } = layout();
	const dir = (n: string, json: string) => plugin(path.join(folders.house, n), { "index.ts": "", "plugin.json": json });
	assert.deepEqual(aboutOf(dir("ok", '{"title":" Weather ","about":"Rain\\u001b[31m or shine.","x":1}')).title, "Weather");
	assert.ok(!aboutOf(path.join(folders.house, "ok")).about!.includes("\u001b"));
	assert.equal(aboutOf(dir("long", JSON.stringify({ about: "a".repeat(999) }))).about!.length, 240);
	for (const bad of ["{nope", "null", '{"title":5}', JSON.stringify({ title: "x", pad: "p".repeat(5000) })]) assert.deepEqual(aboutOf(dir("bad", bad)), {}, bad.slice(0, 20));
	fs.rmSync(path.join(folders.house, "bad", "plugin.json"));
	fs.writeFileSync(path.join(root, "out.json"), '{"title":"outside"}');
	fs.symlinkSync(path.join(root, "out.json"), path.join(folders.house, "bad", "plugin.json"));
	assert.deepEqual(aboutOf(path.join(folders.house, "bad")), {});
});

test("a folder a persona's shell may write is not offered", () => {
	const { house, folders, plugin } = layout();
	plugin(path.join(folders.repo, "moon"));
	fs.mkdirSync(path.join(house, "personas", "dev"), { recursive: true });
	fs.writeFileSync(path.join(house, "personas", "dev", "persona.md"), `---\ndescription: x\nbots:\n  shell:\n    write: [${folders.repo}]\n---\nBody.\n`);
	const r = offers(folders, house, new Set()).find((o) => o.source === "repo")!;
	assert.deepEqual([r.usable, r.why, r.choices], [false, "a persona's shell is allowed to write there", []]);
	assert.equal(resolveChoice("repo:moon", folders, house, new Set()), undefined);
});

test("fingerprint: the same files give the same hash, a change gives another, and a link inside is a problem", () => {
	const { root, plugin } = layout();
	const a = plugin(path.join(root, "a"), { "index.ts": "one", "lib/x.ts": "two" });
	const b = plugin(path.join(root, "b"), { "index.ts": "one", "lib/x.ts": "two" });
	const fa = fingerprint(a);
	assert.ok("hash" in fa);
	assert.deepEqual([fa.files, fa.bytes, fa.names], [2, 6, ["index.ts", "lib/x.ts"]]);
	assert.deepEqual(fingerprint(b), fa);
	fs.writeFileSync(path.join(b, "lib/x.ts"), "TWO");
	assert.notEqual((fingerprint(b) as { hash: string }).hash, fa.hash);
	fs.symlinkSync("/etc/hosts", path.join(b, "lib/hosts"));
	assert.deepEqual(fingerprint(b), { problem: "lib/hosts is a link, and the page looks only at folders whose files are all inside them" });
	assert.match((fingerprint(path.join(root, "missing")) as { problem: string }).problem, /^it cannot be read: /);
});

test("specFor: the house's folder by ./plugins, one under home by ~, else absolute", () => {
	assert.equal(specFor("house", "weather", "/h/plugins/weather", "/Users/x"), "./plugins/weather");
	assert.equal(specFor("repo", "moon", "/Users/x/src/bots/plugins/moon", "/Users/x"), "~/src/bots/plugins/moon");
	assert.equal(specFor("repo", "moon", "/opt/bots/plugins/moon", "/Users/x"), "/opt/bots/plugins/moon");
	assert.equal(specFor("repo", "moon", "/opt/bots/plugins/moon", "/"), "/opt/bots/plugins/moon", "a home of / is no home");
});
