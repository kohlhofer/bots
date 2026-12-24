// `init`: a house made from the template with flags only. Every case passes its own HOME and an explicit path, so nothing here can
// reach the real ~/Bots, and the port check is injected so a server on the default port of this computer changes no result.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { House } from "../src/house.ts";
import { initCommand } from "../src/init.ts";
import { loadAll } from "../src/persona.ts";
import { openRuntime } from "./helpers.ts";

const REPO = path.join(import.meta.dirname, "..");
const scratch = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-init-")));

async function init(args: string[], opts: { home?: string; cwd?: string; used?: boolean; env?: NodeJS.ProcessEnv } = {}) {
	const root = scratch();
	const home = opts.home ?? path.join(root, "home");
	fs.mkdirSync(home, { recursive: true });
	const out: string[] = [];
	const err: string[] = [];
	const code = await initCommand(args, path.join(home, "Bots"), { HOME: home, ...opts.env }, {
		out: (l) => out.push(l),
		err: (l) => err.push(l),
		cwd: opts.cwd ?? root,
		portInUse: async () => opts.used ?? false,
		freePort: async () => 54321,
	});
	return { code, out: out.join("\n"), err: err.join("\n"), root, home };
}

/** Every path under a folder with its content, so "nothing changed" is a comparison. */
function snapshot(dir: string): Record<string, string> {
	const found: Record<string, string> = {};
	const walk = (d: string) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const p = path.join(d, e.name);
			if (e.isDirectory()) {
				found[`${path.relative(dir, p)}/`] = "";
				walk(p);
			} else found[path.relative(dir, p)] = fs.readFileSync(p, "utf8");
		}
	};
	walk(dir);
	return found;
}
const leftovers = (parent: string) => fs.readdirSync(parent).filter((n) => n.includes(".init-"));

test("flags make a house that loads, with the owner's name, the model block and a private token, and the output is the next steps", async () => {
	const root = scratch();
	const target = path.join(root, "house");
	const r = await init([target, "--name", "Sam", "--model-url", "http://127.0.0.1:1/v1", "--model-id", "x", "--key-file", "model_key"], { home: path.join(root, "home") });
	assert.equal(r.code, 0, r.err);
	assert.deepEqual(fs.readdirSync(path.join(target, "personas")).sort(), ["admin", "example"]);
	assert.deepEqual(fs.readdirSync(path.join(target, "scripts")), [], "scripts/ is empty and carries no .gitkeep");
	assert.ok(fs.existsSync(path.join(target, "owner", "inbox")) && fs.existsSync(path.join(target, "work")));
	const cfg = loadConfig(target, {});
	assert.equal(cfg.owner.name, "Sam");
	assert.equal(cfg.model?.id, "x");
	assert.equal(cfg.model?.keyFile, "model_key");
	assert.deepEqual(new House(target).owner, { id: "owner", name: "Sam", named: true, why: "new" });
	assert.equal(loadAll(target).errors.size, 0);
	assert.match(fs.readFileSync(path.join(target, "bots.yaml"), "utf8"), /^# model:/m, "the commented example stays");
	const token = path.join(root, "home", ".config", "bots", "token");
	assert.equal(fs.statSync(token).mode & 0o777, 0o600);
	assert.match(r.out, /Next:/);
	assert.ok(r.out.includes(`BOTS_HOUSE=${target} node `) && r.out.includes("config check") && r.out.includes("http://127.0.0.1:7766/"));
	assert.ok(!r.out.includes(fs.readFileSync(token, "utf8")), "the token is never printed");
	assert.match(r.out, /Token: ~\/\.config\/bots\/token \(created now\)\. .*shared by every house of this user/);
	assert.match(r.err, /WARN ~\/\.config\/bots\/model_key does not exist or is empty/);
	assert.ok(!fs.existsSync(path.join(root, "home", ".config", "bots", "model_key")), "init never makes a key file");
	assert.deepEqual(leftovers(root), []);
	const t = await openRuntime(new House(target));
	await t.rt.close();
});

test("with no flags there is no owner block and no model, and the output says what that means", async () => {
	const root = scratch();
	const target = path.join(root, "house");
	const r = await init([target], { home: path.join(root, "home") });
	assert.equal(r.code, 0, r.err);
	const cfg = loadConfig(target, {});
	assert.equal(cfg.model, undefined);
	assert.equal(cfg.owner.named, false);
	assert.match(r.out, /Owner: no name yet \(id owner\)/);
	assert.match(r.out, /Model: none yet\. bots starts, and runs wait until bots\.yaml has a model block/);
	assert.match(r.out, /Builder is not created/);
});

test("the default path is the house the caller names, and a house in that place needs no BOTS_HOUSE in the next steps", async () => {
	const root = scratch();
	const home = path.join(root, "home");
	const r = await init([], { home });
	assert.equal(r.code, 0, r.err);
	assert.ok(fs.existsSync(path.join(home, "Bots", "bots.yaml")));
	assert.ok(!/BOTS_HOUSE=/.test(r.out));
});

test("the builder comes only with --with-builder and a --build-repo, which is written to bots.yaml as given", async () => {
	const root = scratch();
	let r = await init([path.join(root, "a"), "--with-builder"], { home: path.join(root, "home") });
	assert.equal(r.code, 64);
	assert.match(r.err, /--with-builder needs --build-repo/);
	assert.ok(!fs.existsSync(path.join(root, "a")));
	r = await init([path.join(root, "b"), "--build-repo", "git@github.com:me/repo.git"], { home: path.join(root, "home") });
	assert.equal(r.code, 64);
	r = await init([path.join(root, "c"), "--with-builder", "--build-repo", "git@github.com:me/repo.git"], { home: path.join(root, "home") });
	assert.equal(r.code, 0, r.err);
	assert.ok(fs.existsSync(path.join(root, "c", "personas", "builder", "persona.md")));
	assert.equal(loadConfig(path.join(root, "c"), {}).buildRepo, "git@github.com:me/repo.git");
	assert.match(r.out, /personas admin and example and builder/);
});

test("a model URL with a trailing slash is stored as the parsed value, which is what loads back", async () => {
	const root = scratch();
	const target = path.join(root, "house");
	const r = await init([target, "--model-url", "http://127.0.0.1:1/v1/", "--model-id", "m"], { home: path.join(root, "home") });
	assert.equal(r.code, 0, r.err);
	assert.equal(loadConfig(target, {}).model?.baseUrl, "http://127.0.0.1:1/v1");
	assert.match(fs.readFileSync(path.join(target, "bots.yaml"), "utf8"), /base_url: "http:\/\/127\.0\.0\.1:1\/v1"$/m);
});

test("a name that YAML would read as another type is still written as text", async () => {
	const root = scratch();
	const target = path.join(root, "house");
	const r = await init([target, "--name", "No"], { home: path.join(root, "home") });
	assert.equal(r.code, 0, r.err);
	assert.equal(loadConfig(target, {}).owner.name, "No");
});

for (const [what, args, re] of [
	["--model-url alone", ["--model-url", "http://127.0.0.1:1/v1"], /--model-url and --model-id go together/],
	["--model-id alone", ["--model-id", "x"], /go together/],
	["--key-file alone", ["--key-file", "k"], /--key-file needs/],
	["an unknown flag", ["--no-input"], /unknown flag --no-input/],
	["a repeated flag", ["--name", "A", "--name", "B"], /--name was given twice/],
	["a flag with no value", ["--name"], /--name needs a value/],
	["a flag that swallows the next flag", ["--name", "--with-builder"], /--name needs a value/],
	["two paths", ["x", "y"], /more than one path/],
] as [string, string[], RegExp][]) {
	test(`usage error, exit 64 and nothing made: ${what}`, async () => {
		const root = scratch();
		const target = path.join(root, "house");
		const r = await init([target, ...args], { home: path.join(root, "home") });
		assert.equal(r.code, 64);
		assert.match(r.err, re);
		assert.match(r.err, /usage: node src\/cli\.ts init/);
		assert.ok(!fs.existsSync(target));
		assert.deepEqual(fs.readdirSync(root).filter((n) => n !== "home"), []);
	});
}

for (const [what, args, re] of [
	["a name that starts with a digit", ["--name", "1abc"], /owner\.name must be/],
	["a URL that ends at the chat endpoint", ["--model-url", "http://127.0.0.1:1/v1/chat/completions", "--model-id", "x"], /model\.base_url must be the server's root/],
	["a key file named token", ["--model-url", "http://127.0.0.1:1/v1", "--model-id", "x", "--key-file", "token"], /key_file must be a plain file name.*not token/],
] as [string, string[], RegExp][]) {
	test(`a value a validator refuses, exit 64 and nothing made: ${what}`, async () => {
		const root = scratch();
		const target = path.join(root, "house");
		const r = await init([target, ...args], { home: path.join(root, "home") });
		assert.equal(r.code, 64);
		assert.match(r.err, re);
		assert.ok(!fs.existsSync(target));
		assert.ok(!fs.existsSync(path.join(root, "home", ".config")), "no token is made on a refusal");
	});
}

test("a folder that holds other things, and a file, are refused and left byte for byte as they were", async () => {
	const root = scratch();
	const dir = path.join(root, "notes");
	fs.mkdirSync(dir);
	for (const n of ["d.txt", "a.txt", "c.txt", "b.txt"]) fs.writeFileSync(path.join(dir, n), n);
	const before = snapshot(root);
	let r = await init([dir], { home: path.join(root, "home") });
	assert.equal(r.code, 1);
	assert.match(r.err, /is not empty and is not a house \(it holds a\.txt, b\.txt, c\.txt and 1 more\)/);
	const file = path.join(root, "file.txt");
	fs.writeFileSync(file, "x");
	r = await init([file], { home: path.join(root, "home") });
	assert.equal(r.code, 1);
	assert.match(r.err, /is a file, not a folder/);
	assert.deepEqual(Object.keys(snapshot(root)).filter((k) => !k.startsWith("home") && k !== "file.txt").sort(), Object.keys(before).filter((k) => !k.startsWith("home")).sort());
	assert.deepEqual(leftovers(root), []);
});

test("a legacy house is never changed: with flags it is refused, without them it is only reported, and neither makes owner/", async () => {
	const root = scratch();
	const home = path.join(root, "home");
	const target = path.join(root, "old");
	fs.mkdirSync(path.join(target, "alex", "inbox"), { recursive: true });
	fs.writeFileSync(path.join(target, "bots.yaml"), "port: 7777\n");
	const before = snapshot(target);
	let r = await init([target, "--name", "Sam"], { home });
	assert.equal(r.code, 1);
	assert.match(r.err, /is already a house; init changes nothing in it\. Set owner\.name and the model block in .*bots\.yaml/);
	assert.ok(!fs.existsSync(path.join(home, ".config", "bots", "token")), "a refusal makes no token");
	r = await init([target], { home });
	assert.equal(r.code, 0, r.err);
	assert.match(r.out, /is already a house; nothing in it was changed\./);
	assert.match(r.out, /http:\/\/127\.0\.0\.1:7777\//);
	assert.ok(fs.existsSync(path.join(home, ".config", "bots", "token")));
	assert.deepEqual(snapshot(target), before);
	assert.ok(!fs.existsSync(path.join(target, "owner")));
});

test("a folder that holds only .DS_Store, or nothing, gets the house in place", async () => {
	const root = scratch();
	const a = path.join(root, "a");
	fs.mkdirSync(a);
	fs.writeFileSync(path.join(a, ".DS_Store"), "x");
	let r = await init([a], { home: path.join(root, "home") });
	assert.equal(r.code, 0, r.err);
	assert.ok(fs.existsSync(path.join(a, "personas", "admin", "persona.md")));
	const b = path.join(root, "b");
	fs.mkdirSync(b);
	r = await init([b], { home: path.join(root, "home") });
	assert.equal(r.code, 0, r.err);
	assert.ok(fs.existsSync(path.join(b, "bots.yaml")));
	assert.deepEqual(leftovers(root), []);
});

test("a folder inside this repository is refused, whether it exists or not, and nothing is made there", async () => {
	const root = scratch();
	const inRepo = path.join(REPO, "house-template");
	const before = snapshot(inRepo);
	let r = await init([inRepo], { home: path.join(root, "home") });
	assert.equal(r.code, 1);
	assert.match(r.err, /is inside the bots repository/);
	assert.deepEqual(snapshot(inRepo), before);
	const fresh = path.join(REPO, `no-such-house-${process.pid}`);
	r = await init([fresh], { home: path.join(root, "home") });
	assert.equal(r.code, 1);
	assert.ok(!fs.existsSync(fresh));
	assert.deepEqual(fs.readdirSync(REPO).filter((n) => n.includes(".init-")), []);
	assert.ok(!fs.existsSync(path.join(root, "home", ".config")));
});

test("a stage left by a killed init is removed by the next one, and only that init's own folder", async () => {
	const root = scratch();
	const stale = path.join(root, ".house.init-OLD");
	fs.mkdirSync(path.join(stale, "x"), { recursive: true });
	const other = path.join(root, ".other.init-KEEP");
	fs.mkdirSync(other);
	const r = await init([path.join(root, "house")], { home: path.join(root, "home") });
	assert.equal(r.code, 0, r.err);
	assert.ok(!fs.existsSync(stale));
	assert.ok(fs.existsSync(other));
});

test("an existing token is left alone, the output says so and that every house of this user shares it", async () => {
	const root = scratch();
	const home = path.join(root, "home");
	fs.mkdirSync(path.join(home, ".config", "bots"), { recursive: true });
	fs.writeFileSync(path.join(home, ".config", "bots", "token"), "keep-me\n");
	const r = await init([path.join(root, "house")], { home });
	assert.equal(r.code, 0, r.err);
	assert.equal(fs.readFileSync(path.join(home, ".config", "bots", "token"), "utf8"), "keep-me\n");
	assert.match(r.out, /\(already there\)\. The page asks for it once\. The token, connections\.json and the key files in ~\/\.config\/bots are shared by every house of this user\./);
});

test("when the default port is in use the next steps carry a BOTS_PORT that is free, and a set BOTS_PORT is kept", async () => {
	const root = scratch();
	let r = await init([path.join(root, "a")], { home: path.join(root, "home"), used: true });
	assert.match(r.out, /BOTS_PORT=54321 node .*up/);
	assert.match(r.out, /http:\/\/127\.0\.0\.1:54321\//);
	assert.match(r.out, /Port 7766 is already in use/);
	r = await init([path.join(root, "b")], { home: path.join(root, "home"), used: true, env: { BOTS_PORT: "4000" } });
	assert.ok(!/BOTS_PORT=54321/.test(r.out));
	assert.match(r.out, /http:\/\/127\.0\.0\.1:4000\//);
	r = await init([path.join(root, "c")], { home: path.join(root, "home"), used: false });
	assert.ok(!/BOTS_PORT=/.test(r.out));
});

test("a house inside another git work tree is made, with a warning that its files would be committed", async () => {
	const root = scratch();
	fs.mkdirSync(path.join(root, "proj", ".git"), { recursive: true });
	const r = await init([path.join(root, "proj", "house")], { home: path.join(root, "home") });
	assert.equal(r.code, 0, r.err);
	assert.match(r.err, /WARN .* is inside the git work tree at .*proj; keep a house outside it/);
});

test("--help and -h print the usage and exit 0 and make nothing", async () => {
	for (const flag of ["--help", "-h"]) {
		const root = scratch();
		const target = path.join(root, "house");
		const r = await init([target, flag], { home: path.join(root, "home") });
		assert.equal(r.code, 0, r.err);
		assert.match(r.out, /^usage: node src\/cli\.ts init/);
		assert.equal(r.err, "");
		assert.ok(!fs.existsSync(target) && !fs.existsSync(path.join(root, "home", ".config")));
	}
});

test("a --build-repo path that does not exist is refused before anything is written; an existing folder and a URL are accepted", async () => {
	const root = scratch();
	const target = path.join(root, "house");
	let r = await init([target, "--with-builder", "--build-repo", path.join(root, "nowhere")], { home: path.join(root, "home") });
	assert.equal(r.code, 64);
	assert.match(r.err, /is not a folder that exists/);
	assert.ok(!fs.existsSync(target));
	const repo = path.join(root, "repo");
	fs.mkdirSync(repo);
	r = await init([target, "--with-builder", "--build-repo", repo], { home: path.join(root, "home") });
	assert.equal(r.code, 0, r.err);
	r = await init([path.join(root, "two"), "--with-builder", "--build-repo", "https://example.com/me/repo.git"], { home: path.join(root, "home") });
	assert.equal(r.code, 0, r.err);
});

test("a house made with no model flags is told to choose a model on the page, not to run config check; one made with them is told to run it; both are told how to open the page signed in", async () => {
	const root = scratch();
	let r = await init([path.join(root, "a")], { home: path.join(root, "home") });
	assert.equal(r.code, 0, r.err);
	assert.match(r.out, /then choose a model in Settings, Model \(or add a model block to .*bots\.yaml, docs\/model\.md\)\./);
	assert.match(r.out, /BOTS_HOUSE=\S+ node .*cli\.ts open +opens http:\/\/127\.0\.0\.1:\d+\/ signed in/, "the command is whole, with the house it opens");
	assert.doesNotMatch(r.out, /config check/);
	r = await init([path.join(root, "b"), "--model-url", "http://127.0.0.1:1/v1", "--model-id", "x"], { home: path.join(root, "home") });
	assert.match(r.out, /node .*cli\.ts config check/);
	assert.doesNotMatch(r.out, /choose a model/);
});

test("a folder that holds only runs/ or personas/ is not a house: it is refused as not empty, and a house has bots.yaml", async () => {
	for (const sub of ["runs", "personas"]) {
		const root = scratch();
		const target = path.join(root, "x");
		fs.mkdirSync(path.join(target, sub), { recursive: true });
		const r = await init([target], { home: path.join(root, "home") });
		assert.equal(r.code, 1);
		assert.match(r.err, /is not empty and is not a house/);
	}
});

test("a folder in the clone is refused when its name starts with two dots, and when the path is written in other letter case on a case-insensitive disk", async () => {
	const root = scratch();
	const odd = path.join(REPO, `..x-house-${process.pid}`);
	try {
		const r = await init([odd], { home: path.join(root, "home") });
		assert.equal(r.code, 1, "a child named ..x is inside the clone");
		assert.match(r.err, /is inside the bots repository/);
		assert.ok(!fs.existsSync(odd));
	} finally {
		fs.rmSync(odd, { recursive: true, force: true });
	}
	const swapped = REPO.replace(/[A-Za-z]+$/, (w) => w.toUpperCase());
	if (swapped !== REPO && fs.existsSync(swapped) && fs.realpathSync.native(swapped) === fs.realpathSync.native(REPO)) {
		const r = await init([path.join(swapped, `house-${process.pid}`)], { home: path.join(root, "home") });
		assert.equal(r.code, 1);
		assert.match(r.err, /is inside the bots repository/);
		assert.ok(!fs.existsSync(path.join(REPO, `house-${process.pid}`)));
	}
});

test("a folder with personas but no bots.yaml is a house, as the config loads it: init reports it and changes nothing", async () => {
	const root = scratch();
	const home = path.join(root, "home");
	const target = path.join(root, "old");
	fs.mkdirSync(path.join(target, "personas", "scout"), { recursive: true });
	fs.writeFileSync(path.join(target, "personas", "scout", "persona.md"), "---\n---\nScout.\n");
	assert.equal(loadConfig(target, { HOME: home }).port > 0, true, "the config accepts it");
	const before = snapshot(target);
	const r = await init([target], { home });
	assert.equal(r.code, 0, r.err);
	assert.match(r.out, /is already a house; nothing in it was changed\./);
	assert.deepEqual(snapshot(target), before);
});
