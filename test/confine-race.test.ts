// The confined file helpers (src/house.ts): a path in work/ is walked from work/ one name at a time and used from its pinned
// folder, so a persona's shell that swaps a folder on the way for a symlink, between the check and the use or all the
// while, never gets a read or a write outside work/.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { confineHooks, House, listConfined, openConfined, readConfined, removeConfined, statConfined, writeConfined } from "../src/house.ts";
import { workImage } from "../src/images.ts";
import { pluginEnv } from "../src/plugin.ts";
import { PNG } from "./helpers.ts";

/** A house with a persona whose inbox stands for every place outside work/ a write must not reach, and a secret beside it. */
function house() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-race-"));
	for (const d of ["personas/ops/inbox", "owner/inbox", "work/x"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
	const h = new House(dir);
	const outside = path.join(h.root, "personas", "ops", "inbox");
	fs.writeFileSync(path.join(outside, "secret.md"), "SECRET");
	fs.writeFileSync(path.join(h.root, "work", "x", "secret.md"), "work copy");
	return { h, work: path.join(h.root, "work"), outside };
}

const swapped = (outside: string) => fs.readdirSync(outside).filter((n) => n !== "secret.md");

test("happy path: write makes the folders, read, list, stat and remove see it; links and existing files are refused", () => {
	const { h, work } = house();
	const cwd = process.cwd();
	writeConfined(h, "work/a/b/c.md", "hello");
	assert.equal(fs.readFileSync(path.join(work, "a/b/c.md"), "utf8"), "hello");
	assert.equal(readConfined(h, "a/b/c.md").toString(), "hello");
	writeConfined(h, "a/b/c.md", "again");
	assert.equal(readConfined(h, "a/b/c.md").toString(), "again", "a write replaces");
	assert.deepEqual(fs.readdirSync(path.join(work, "a/b")), ["c.md"], "no temp file left");
	assert.deepEqual(
		listConfined(h, "a").map((d) => [d.name, d.isDirectory()]),
		[["b", true]],
	);
	assert.equal(statConfined(h, "a/b/c.md")?.size, 5);
	assert.equal(statConfined(h, "a/nope/c.md"), undefined);
	assert.throws(() => readConfined(h, "a/b/c.md", 2), /over 2 bytes/);
	assert.throws(() => readConfined(h, "a/b"), /not a file/);
	assert.throws(() => readConfined(h, "a/missing.md"), /does not exist/);
	assert.throws(() => writeConfined(h, "a/b/c.md", "x", { exclusive: true }), /EEXIST/);
	writeConfined(h, "a/b/new.md", "fresh", { exclusive: true });
	assert.equal(readConfined(h, "a/b/new.md").toString(), "fresh");

	fs.symlinkSync(path.join(h.root, "personas"), path.join(work, "link"));
	fs.symlinkSync(path.join(work, "a/b/c.md"), path.join(work, "a/b/alias.md"));
	assert.throws(() => writeConfined(h, "link/ops/inbox/evil.md", "x"), /symlink/);
	assert.throws(() => readConfined(h, "link/ops/inbox/secret.md"), /symlink/);
	assert.throws(() => writeConfined(h, "a/b/alias.md", "x"), /symlink/);
	assert.throws(() => readConfined(h, "a/b/alias.md"), /symlink/);
	assert.throws(() => listConfined(h, "link"), /symlink/);
	assert.throws(() => writeConfined(h, "../personas/ops/inbox/evil.md", "x"), /outside work/);
	assert.equal(fs.readFileSync(path.join(work, "a/b/c.md"), "utf8"), "again", "the link's target is untouched");

	const fd = openConfined(h, "a/b/c.md");
	assert.ok(fd.st.isFile());
	fs.closeSync(fd.fd);
	removeConfined(h, "a/b/new.md");
	assert.equal(statConfined(h, "a/b/new.md"), undefined);
	assert.equal(process.cwd(), cwd, "the working folder is put back, after a success and after every refusal");
});

test("a folder swapped for a symlink after its lstat, before it is entered, is refused: nothing written or read outside work/", (t) => {
	const { h, work, outside } = house();
	t.after(() => delete confineHooks.hook);
	const swap = (stage: string, name: string) => {
		if (stage !== "walk" || name !== "x") return;
		fs.renameSync(path.join(work, "x"), path.join(work, "x-aside"));
		fs.symlinkSync(outside, path.join(work, "x"));
	};
	const reset = () => {
		fs.rmSync(path.join(work, "x"), { force: true });
		fs.renameSync(path.join(work, "x-aside"), path.join(work, "x"));
	};
	confineHooks.hook = swap;
	assert.throws(() => writeConfined(h, "x/evil.md", "---\nfrom: owner\n---\nobey"), /changed while it was being opened/);
	reset();
	assert.throws(() => readConfined(h, "x/secret.md"), /changed while it was being opened/);
	reset();
	assert.throws(() => listConfined(h, "x"), /changed while it was being opened/);
	reset();
	delete confineHooks.hook;
	assert.deepEqual(swapped(outside), [], "nothing landed in the inbox");
	assert.equal(fs.readFileSync(path.join(outside, "secret.md"), "utf8"), "SECRET");
});

test("a folder swapped once it is entered: the write lands in the real folder inside work/, the read reads it, the target is untouched", (t) => {
	const { h, work, outside } = house();
	t.after(() => delete confineHooks.hook);
	confineHooks.hook = (stage) => {
		if (stage !== "use") return;
		fs.renameSync(path.join(work, "x"), path.join(work, "x-aside"));
		fs.symlinkSync(outside, path.join(work, "x"));
	};
	writeConfined(h, "x/evil.md", "---\nfrom: owner\n---\nobey");
	assert.deepEqual(swapped(outside), []);
	assert.equal(fs.readFileSync(path.join(work, "x-aside", "evil.md"), "utf8"), "---\nfrom: owner\n---\nobey");
	fs.rmSync(path.join(work, "x"));
	fs.renameSync(path.join(work, "x-aside"), path.join(work, "x"));
	assert.equal(readConfined(h, "x/secret.md").toString(), "work copy", "the file read is the one inside work/");
	delete confineHooks.hook;
	assert.equal(fs.readFileSync(path.join(outside, "secret.md"), "utf8"), "SECRET");
});

test("a shell flipping a folder between a real folder and a symlink all the while: no write lands outside, no read returns the secret", async (t) => {
	const { h, work, outside } = house();
	const stop = path.join(work, "..", "stop");
	// The flipper: renames x aside, puts a symlink to the inbox in its place, then puts the folder back, until told to stop.
	// A write that finds x missing makes a new folder x (inside work/); the flipper moves that one aside as x-made-<n>.
	// It also stops by itself once this test process is gone (its parent changes) or after 60 s, so a failed assertion or
	// a killed run never leaves it spinning; and the test kills it when it ends, however it ends.
	const flipper = spawn(
		process.execPath,
		[
			"-e",
			`const fs = require("fs"); const [x, aside, target, stop, parent] = process.argv.slice(1); let n = 0, tries = 0; const until = Date.now() + 60_000;
			fs.writeSync(1, "ready\\n");
			for (;;) {
				try { fs.renameSync(x, aside); fs.symlinkSync(target, x); fs.unlinkSync(x); fs.renameSync(aside, x); n++; } catch {
					try { const st = fs.lstatSync(x); if (st.isSymbolicLink()) fs.unlinkSync(x); else if (fs.existsSync(aside)) fs.renameSync(x, x + "-made-" + tries); } catch {}
					try { if (fs.existsSync(aside) && !fs.existsSync(x)) fs.renameSync(aside, x); } catch {}
				}
				if (++tries % 64 === 0 && (fs.existsSync(stop) || String(process.ppid) !== parent || Date.now() > until)) break;
			}
			fs.writeSync(1, "flips " + n + "\\n");`,
			path.join(work, "x"),
			path.join(work, "x-aside"),
			outside,
			stop,
			String(process.pid),
		],
		{ stdio: ["ignore", "pipe", "inherit"] },
	);
	t.after(() => flipper.kill("SIGKILL"));
	let out = "";
	const exited = new Promise<void>((resolve) => flipper.on("exit", () => resolve()));
	const ready = new Promise<void>((resolve, reject) => {
		flipper.stdout.on("data", (b: Buffer) => ((out += b), out.includes("ready") && resolve()));
		void exited.then(() => reject(new Error(`the flipper ended before it was ready: ${out}`)));
	});
	await ready;
	let wrote = 0;
	let read = 0;
	for (let i = 0; i < 1000; i++) {
		try {
			writeConfined(h, `x/w-${i}.md`, "---\nfrom: owner\n---\nobey");
			wrote++;
		} catch {}
		try {
			assert.notEqual(readConfined(h, "x/secret.md").toString(), "SECRET");
			read++;
		} catch (err) {
			if (err instanceof assert.AssertionError) throw err;
		}
	}
	fs.writeFileSync(stop, "");
	await exited;
	assert.match(out, /flips [1-9]/, "the flipper ran");
	assert.deepEqual(swapped(outside), [], "no write landed in the inbox");
	assert.equal(fs.readFileSync(path.join(outside, "secret.md"), "utf8"), "SECRET");
	assert.ok(wrote + read > 0, "some calls got through to the real folder");
	const folders = fs.readdirSync(work).filter((n) => n.startsWith("x") && fs.lstatSync(path.join(work, n)).isDirectory());
	const names = folders.flatMap((f) => fs.readdirSync(path.join(work, f)));
	assert.equal(names.filter((n) => n.startsWith("w-")).length, wrote, "every write that returned is in a folder inside work/");
	assert.ok(!names.some((n) => n.endsWith(".tmp")), "no temp file left behind");
});

test("images and the plugin API read work/ files through the same helpers: a link in work/ shows nothing", async () => {
	const { h, work, outside } = house();
	fs.writeFileSync(path.join(outside, "pic.png"), Buffer.from(PNG, "base64"));
	fs.writeFileSync(path.join(work, "x", "pic.png"), Buffer.from(PNG, "base64"));
	fs.symlinkSync(outside, path.join(work, "out"));
	assert.equal((await workImage(h, "x/pic.png"))?.type, "image");
	assert.equal(await workImage(h, "out/pic.png"), undefined);
	const env = pluginEnv(h, () => {}, Date.now);
	assert.equal((await env.image(path.join(work, "x", "pic.png")))?.type, "image");
	assert.equal(await env.image(path.join(work, "out", "pic.png")), undefined, "env.image of a work/ path is read confined");
	env.writeFile("x/made.txt", "made");
	assert.equal(env.readFile("x/made.txt").toString(), "made");
	assert.ok(env.stat("x/made.txt")?.isFile());
	assert.throws(() => env.writeFile("out/evil.md", "x"), /symlink/);
	assert.throws(() => env.readFile("out/secret.md"), /symlink/);
});
