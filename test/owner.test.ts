// The owner is a house setting read through one accessor: the id from the folders on disk, the name from bots.yaml.
import { claimable, claimRefusal } from "../src/plugin.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { House } from "../src/house.ts";
import { aboutName, cap, ownerIdOf, parseOwner, RESERVED } from "../src/owner.ts";
import { parsePersona, RESERVED as PERSONA_RESERVED } from "../src/persona.ts";
import { check } from "../src/proposal.ts";
import { makeHouse, openRuntime, persona } from "./helpers.ts";

const dir = (...entries: [string, string?][]) => {
	const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-owner-")));
	for (const [name, text] of entries) {
		if (text === undefined) fs.mkdirSync(path.join(d, name), { recursive: true });
		else {
			fs.mkdirSync(path.dirname(path.join(d, name)), { recursive: true });
			fs.writeFileSync(path.join(d, name), text);
		}
	}
	return d;
};

test("a new house: the owner's name from bots.yaml, the id owner, and the config and the house agree", () => {
	const d = dir(["bots.yaml", "owner:\n  name: Sam\n"]);
	assert.deepEqual(loadConfig(d, {}).owner, { id: "owner", name: "Sam", named: true, why: "new" });
	assert.deepEqual(new House(d).owner, loadConfig(d, {}).owner);
});

test("a legacy house keeps alex as its id, and the name Alex unless bots.yaml names one", () => {
	assert.deepEqual(new House(dir(["alex/inbox"])).owner, { id: "alex", name: "Alex", named: true, why: "legacy" });
	assert.equal(new House(dir(["about-alex.md", "- x\n"])).owner.id, "alex");
	const d = dir();
	fs.symlinkSync(path.join(d, "nowhere"), path.join(d, "alex"));
	assert.equal(new House(d).owner.id, "alex", "a dangling link still counts: the fail-safe direction");
	assert.deepEqual(loadConfig(dir(["alex/inbox"], ["bots.yaml", "owner:\n  name: Alex K\n"]), {}).owner, { id: "alex", name: "Alex K", named: true, why: "legacy" });
});

test("a house with nothing says the owner, and the inbox follows the id", () => {
	const d = dir();
	const h = new House(d);
	assert.deepEqual(h.owner, { id: "owner", name: "the owner", named: false, why: "new" });
	assert.equal(h.inbox("owner"), path.join(d, "owner", "inbox"));
	assert.equal(h.inbox("alex"), path.join(d, "personas", "alex", "inbox"));
	const legacy = new House(dir(["alex/inbox"]));
	assert.equal(legacy.inbox("alex"), path.join(legacy.root, "alex", "inbox"));
	assert.equal(legacy.inbox("owner"), path.join(legacy.root, "personas", "owner", "inbox"));
	assert.equal(ownerIdOf(path.join(d, "missing")), "owner", "a missing root is a new house");
	assert.equal(aboutName(h.owner), "about-owner.md");
	assert.equal(aboutName(legacy.owner), "about-alex.md");
});

test("the folder names match by exact case: Alex/ is not alex/", () => {
	const d = dir(["Alex/inbox"], ["About-Alex.md", "x"]);
	// On a case-folding volume readdir still lists the spelling the file was made with.
	assert.equal(ownerIdOf(d), "owner");
});

test("a house with both alex/ and owner/ is refused", () => {
	const d = dir(["alex/inbox"], ["owner/inbox"]);
	assert.throws(() => new House(d), /has alex\/ and owner\/.*move the messages in owner\/inbox into alex\/inbox and remove owner\/.*to keep owner, move the messages in alex\/inbox into owner\/inbox, then move alex\/ out of the house/);
	assert.throws(() => loadConfig(d, {}), /has alex\/ and owner\//);
	// about-alex.md alone with owner/ (a start that found no alex/ made it): the message names exactly what it found.
	const d2 = dir(["about-alex.md", "x"], ["owner/inbox"]);
	assert.throws(() => new House(d2), (e: Error) => /has about-alex\.md and owner\/: owner\/ is made by a start that found no alex\//.test(e.message) && /to keep owner, move about-alex\.md out of the house/.test(e.message) && !/has alex\//.test(e.message));
	const d3 = dir(["alex/inbox"], ["about-alex.md", "x"], ["owner/inbox"]);
	assert.throws(() => new House(d3), /has alex\/ and about-alex\.md and owner\//);
});

test("a house with run state and no owner folder refuses; one with a folder or no state does not", () => {
	const state = (...entries: [string, string?][]) => dir(["runs/pi-bots.sqlite", ""], ...entries);
	assert.throws(() => new House(state()), (e: Error) => /run state but no owner folder/.test(e.message) && e.message.includes("alex/inbox") && e.message.includes("owner/inbox"));
	assert.equal(new House(state(["alex/inbox"])).owner.id, "alex");
	assert.equal(new House(state(["owner/inbox"])).owner.id, "owner");
	assert.equal(new House(state(["about-alex.md", "x"])).owner.id, "alex");
	assert.equal(new House(dir(["runs/other"])).owner.id, "owner", "no sqlite: a new house");
	assert.equal(new House(dir()).owner.id, "owner");
});

// Which of the two steps comes first inside a start (the folder, then the state) cannot be shown from here: the second start re-reads the folders, so a start that fails between them cannot be built through openRuntime. This pins what follows from it.
test("a new house starts twice in a row: the second start is not refused for run state with no owner folder", async () => {
	const h = makeHouse({ example: persona("A") }, "", { legacy: false });
	fs.rmSync(path.join(h.root, "owner"), { recursive: true });
	await (await openRuntime(h)).rt.close();
	assert.ok(fs.existsSync(path.join(h.root, "runs", "pi-bots.sqlite")));
	await (await openRuntime(new House(h.root))).rt.close();
});

test("owner.name: what is refused", () => {
	const d = dir();
	const refuse: [unknown, RegExp][] = [
		["Sam", /must be a mapping/],
		[["Sam"], /must be a mapping/],
		[{ id: "alex" }, /unknown field `id`/],
		[{ pronouns: "they" }, /unknown field `pronouns`/],
		[{ name: "" }, /owner\.name must be/],
		[{ name: "   " }, /owner\.name must be/],
		[{ name: "a".repeat(41) }, /owner\.name must be/],
		[{ name: "a\nb" }, /owner\.name must be/],
		[{ name: "a​b" }, /owner\.name must be/],
		[{ name: 'Sam"}' }, /owner\.name must be/],
		[{ name: "Sam`" }, /owner\.name must be/],
		[{ name: "1Sam" }, /owner\.name must be/],
		[{ name: 7 }, /owner\.name must be text/],
	];
	for (const [raw, re] of refuse) assert.throws(() => parseOwner(raw, d), re, JSON.stringify(raw));
	assert.throws(() => loadConfig(dir(["bots.yaml", "owner:\n  id: alex\n"]), {}), /unknown field `id`/);
});

test("owner.name: what is accepted, and what means the default", () => {
	const d = dir();
	assert.equal(parseOwner({ name: "  María-José O'Neil Jr.  " }, d).name, "María-José O'Neil Jr.");
	assert.equal(parseOwner({ name: "Sam’s Co 2" }, d).name, "Sam’s Co 2");
	assert.equal(parseOwner({ name: "a".repeat(40) }, d).name.length, 40);
	assert.deepEqual(parseOwner(null, d), { id: "owner", name: "the owner", named: false, why: "new" });
	assert.deepEqual(loadConfig(dir(["bots.yaml", "owner: null\n"]), {}).owner.name, "the owner");
	assert.deepEqual(loadConfig(dir(["bots.yaml", "owner: {}\n"]), {}).owner.named, false);
	assert.match(claimRefusal(claimable(loadConfig(dir(["bots.yaml", "ownr: x\n"]), {})), { active: [], claims: new Map() })!, /unknown field `ownr`/);
});

test("cap: a name at the start of a sentence", () => {
	assert.equal(cap("the owner"), "The owner");
	assert.equal(cap("Sam"), "Sam");
	assert.equal(cap(""), "");
});

test("owner and alex are reserved persona ids in every house", () => {
	assert.deepEqual(RESERVED, ["alex", "owner", "bots", "worker"]);
	assert.equal(PERSONA_RESERVED, RESERVED);
	for (const id of ["owner", "alex"]) {
		assert.throws(() => parsePersona(id, "---\ndescription: A\n---\nx\n"), /reserved name \(alex, owner, bots, worker\)/);
		assert.throws(() => check(id, "---\ndescription: A\nbots:\n  schedule: []\n---\nx\n", "because", null), /reserved name/);
	}
	for (const legacy of [true, false]) {
		const h = makeHouse({ example: persona("A") }, "", { legacy });
		for (const id of ["owner", "alex"]) {
			fs.mkdirSync(h.personaDir(id), { recursive: true });
			fs.writeFileSync(path.join(h.personaDir(id), "persona.md"), persona("A"));
			assert.equal(h.isPersona(id), false, `${id} in a ${legacy ? "legacy" : "new"} house`);
		}
		assert.equal(h.isPersona("example"), true);
	}
});

test("a runtime on a new house creates owner/inbox; a house with both folders refuses to start", async () => {
	const h = makeHouse({ example: persona("A") }, "", { legacy: false });
	fs.rmSync(path.join(h.root, "owner"), { recursive: true });
	const { rt } = await openRuntime(h);
	assert.ok(fs.statSync(path.join(h.root, "owner", "inbox")).isDirectory());
	assert.equal(fs.existsSync(path.join(h.root, "alex")), false);
	await rt.close();
	const legacy = makeHouse({ example: persona("A") });
	await (await openRuntime(legacy)).rt.close();
	assert.equal(fs.existsSync(path.join(legacy.root, "owner")), false, "a legacy house does not grow an owner/");
	fs.mkdirSync(path.join(legacy.root, "owner", "inbox"), { recursive: true });
	await assert.rejects(openRuntime(legacy), /has alex\/ and owner\//);
});

test("the house template is a new house: the owner, no Alex and no pronouns in its personas, and its commented example is valid", () => {
	const tpl = path.join(import.meta.dirname, "..", "house-template");
	const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-tpl-")));
	fs.cpSync(tpl, d, { recursive: true });
	assert.deepEqual(new House(d).owner, { id: "owner", name: "the owner", named: false, why: "new" });
	for (const id of fs.readdirSync(path.join(tpl, "personas"))) {
		const text = fs.readFileSync(path.join(tpl, "personas", id, "persona.md"), "utf8");
		assert.doesNotMatch(text, /\bAlex\b|\b(he|him|his|himself)\b/i, id);
	}
	const yaml = fs.readFileSync(path.join(tpl, "bots.yaml"), "utf8");
	assert.match(yaml, /^# owner:\n#   name: Sam$/m);
	fs.writeFileSync(path.join(d, "bots.yaml"), yaml.replace("# owner:\n#   name: Sam", "owner:\n  name: Sam"));
	assert.equal(loadConfig(d, {}).owner.name, "Sam");
});
