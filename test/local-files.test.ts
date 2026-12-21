import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { confineHooks } from "../src/house.ts";
import { grantFile, localPaths, openGranted, ownerFiles, removeFiles } from "../plugins/local-files/grants.ts";
import { callTools, makeHouse, openRuntime, persona } from "./helpers.ts";

const plugin = path.resolve(import.meta.dirname, "../plugins/local-files");
function setup() {
	const house = makeHouse({ desk: persona("Desk.", "  session: fresh\n"), news: persona("News."), admin: persona("Admin.") },
		`plugins: [${JSON.stringify(plugin)}, ${JSON.stringify(path.join(plugin, "../moon"))}]\n`);
	const store = { root: house.root, dataDir: path.join(house.runsDir(), "local-files") };
	fs.mkdirSync(store.dataDir, { recursive: true });
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "local-files-")));
	const own = path.join(dir, "notes.txt");
	const shared = path.join(dir, "shared.md");
	fs.writeFileSync(own, "desk only");
	fs.writeFileSync(shared, "everyone");
	return { store, house, dir, own, shared };
}

test("only the caller's grants appear, reads taint and the core file tools stay confined", async () => {
	const { house, store, own, shared } = setup();
	grantFile(store, "desk", own);
	grantFile(store, null, shared);
	const [key, all] = localPaths(store, "desk");
	assert.deepEqual(localPaths(store, undefined), []);
	assert.throws(() => openGranted(store, undefined, all), /No access/);
	const logs: string[] = [];
	const [list, read, write, raw] = await callTools(house, "desk", [
		["local_list", {}], ["local_read", { path: key, from: 5 }],
		["write_file", { path: key, content: "oops" }], ["local_read", { path: own }],
	], house.owner.id, { log: (s) => logs.push(s) });
	assert.equal(list.text, key + "\n" + all);
	assert.ok(!list.text.includes(path.dirname(own)));
	assert.equal(read.text, "only");
	assert.ok(write.isError && raw.isError);
	assert.ok(logs.some((s) => /local-files\/local_read .*read taints/.test(s)));
	const news = await callTools(house, "news", [
		["local_list", {}], ["local_read", { path: key }], ["local_read", { path: all }],
	]);
	assert.equal(news[0].text, all);
	assert.ok(news[1].isError);
	assert.equal(news[2].text, "everyone");
	removeFiles(store, (g) => g.persona === null);
	assert.throws(() => openGranted(store, "desk", all), /No access/);
	const { rt } = await openRuntime(house);
	try { assert.equal((await rt.deletePersona("desk", "desk")).status, 200); }
	finally { await rt.close(); }
	assert.deepEqual(ownerFiles(store).grants, []);
	assert.deepEqual(ownerFiles(store).history.map((g) => g.action), ["revoke", "revoke", "grant", "grant"]);
});

test("a house grant reaches Admin and future bots without giving Admin unrelated tools", async () => {
	const { house, store, own, shared } = setup();
	grantFile(store, "desk", own);
	grantFile(store, null, shared);
	const [key] = localPaths(store, "admin");
	const [list, read, moon] = await callTools(house, "admin", [
		["local_list", {}], ["local_read", { path: key }], ["moon_phase", {}],
	]);
	assert.equal(list.text, key);
	assert.equal(read.text, "everyone");
	assert.ok(moon.isError);
	fs.mkdirSync(house.personaDir("later"));
	fs.writeFileSync(path.join(house.personaDir("later"), "persona.md"), persona("Later."));
	const [later] = await callTools(house, "later", [["local_read", { path: key }]]);
	assert.equal(later.text, "everyone");
});

test("a bot recreated under a deleted id inherits no private grant even if the plugin was off", () => {
	const { house, store, own } = setup();
	grantFile(store, "desk", own);
	fs.renameSync(house.personaDir("desk"), house.personaDir("old"));
	fs.mkdirSync(house.personaDir("desk"));
	assert.deepEqual(localPaths(store, "desk"), []);
});

test("a grant follows edits in place but never a replacement, a link or a traversal", () => {
	const { store: house, own, shared, dir } = setup();
	for (const p of [dir, "notes.txt", path.join(house.root, "bots.yaml"), dir + "/../other", own + "\n"]) {
		assert.throws(() => grantFile(house, null, p), p);
	}
	grantFile(house, "desk", own);
	const [key] = localPaths(house, "desk");
	assert.throws(() => openGranted(house, "desk", key + "/../shared.md"), /No access/);
	fs.writeFileSync(own, "updated");
	const { fd } = openGranted(house, "desk", key);
	try { assert.equal(fs.readFileSync(fd, "utf8"), "updated"); } finally { fs.closeSync(fd); }
	fs.renameSync(own, own + ".bak");
	fs.symlinkSync(shared, own);
	assert.throws(() => grantFile(house, null, own), /link/);
	assert.throws(() => openGranted(house, "desk", key), /unavailable/);
	fs.unlinkSync(own);
	fs.renameSync(shared, own);
	assert.throws(() => openGranted(house, "desk", key), /unavailable/);
	fs.linkSync(own, shared);
	assert.throws(() => grantFile(house, null, shared), /hard links/);
});

test("a parent swapped between validation and open cannot redirect a granted read", (t) => {
	const { store: house, dir, own } = setup();
	grantFile(house, "desk", own);
	const [key] = localPaths(house, "desk");
	const other = fs.mkdtempSync(path.join(os.tmpdir(), "other-files-"));
	fs.writeFileSync(path.join(other, "notes.txt"), "other file");
	let swapped = false;
	t.after(() => { delete confineHooks.hook; });
	confineHooks.hook = (stage, name) => {
		if (stage !== "walk" || name !== path.basename(dir)) return;
		fs.renameSync(dir, dir + "-before");
		fs.symlinkSync(other, dir);
		swapped = true;
	};
	assert.throws(() => openGranted(house, "desk", key), /unavailable/);
	assert.ok(swapped);
});
