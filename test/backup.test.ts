// bots backup and bots restore (src/backup.ts, src/tar.ts): a house there and back while its database is written, what is left out, and archives
// made to do harm.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { backupCommand, restoreCommand, secretName } from "../src/backup.ts";
import { DATA_FORMAT } from "../src/data-format.ts";
import { END, header, trailer } from "../src/tar.ts";
import { makeHouse } from "./helpers.ts";

function place(t: TestContext) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bots-bk-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const said: string[] = [];
	const io = { out: (l: string) => void said.push(l), err: (l: string) => void said.push(l) };
	return { dir, said, io };
}
const put = (root: string, rel: string, data: string | Buffer) => {
	fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
	fs.writeFileSync(path.join(root, rel), data);
};

test("a house goes there and back whole while its database is open and written, and only its owner can read the file", async (t) => {
	const { dir, said, io } = place(t);
	const { root } = makeHouse({ ops: "description: x" });
	const long = `work/ops/${"a folder with a long name é/".repeat(6)}note.md`;
	put(root, long, "deep\n");
	put(root, "scripts/run.sh", "#!/bin/sh\n");
	fs.chmodSync(path.join(root, "scripts/run.sh"), 0o755);
	put(root, "work/ops/big.bin", Buffer.alloc(3_000_001, 7));
	fs.mkdirSync(path.join(root, "personas/ops/inbox/empty"), { recursive: true });
	fs.mkdirSync(path.join(root, "runs"), { recursive: true });
	const old = new Date("2026-01-02T03:04:05Z");
	fs.utimesSync(path.join(root, "scripts/run.sh"), old, old);
	const db = new DatabaseSync(path.join(root, "runs/pi-bots.sqlite"));
	db.exec("pragma journal_mode=wal; pragma wal_autocheckpoint=0; create table t (n integer, pad text);");
	const add = db.prepare("insert into t values (?, ?)");
	for (let n = 0; n < 2000; n++) add.run(n, "x".repeat(300));
	assert.ok(fs.statSync(path.join(root, "runs/pi-bots.sqlite-wal")).size > 100_000, "the rows are in the WAL, which a plain copy of the file would miss");
	const file = path.join(dir, "b.tar.gz");
	assert.equal(await backupCommand(root, [file], io), 0, said.join("\n"));
	add.run(9999, "after");
	assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	assert.deepEqual(fs.readdirSync(dir), ["b.tar.gz"], "no part file left");
	assert.match(said.join("\n"), /Not in it: your keys and sign-ins/);
	// Any tar program reads it.
	const listed = execFileSync("tar", ["-tzf", file], { encoding: "utf8" });
	assert.match(listed, /^house\/scripts\/run\.sh$/m);
	assert.doesNotMatch(listed, /sqlite-wal|sqlite-shm/);

	const to = path.join(dir, "again");
	assert.equal(await restoreCommand([file, to], io), 0, said.join("\n"));
	assert.equal(fs.readFileSync(path.join(to, long), "utf8"), "deep\n");
	assert.ok(fs.readFileSync(path.join(to, "work/ops/big.bin")).equals(Buffer.alloc(3_000_001, 7)));
	assert.ok(fs.statSync(path.join(to, "personas/ops/inbox/empty")).isDirectory());
	const sh = fs.statSync(path.join(to, "scripts/run.sh"));
	assert.equal(sh.mode & 0o777, 0o755);
	assert.equal(sh.mtime.toISOString(), old.toISOString());
	const back = new DatabaseSync(path.join(to, "runs/pi-bots.sqlite"), { readOnly: true });
	assert.deepEqual({ ...back.prepare("select count(*) n from t").get() }, { n: 2000 });
	assert.deepEqual({ ...back.prepare("pragma integrity_check").get() }, { integrity_check: "ok" });
	back.close();
	db.close();
	assert.deepEqual(fs.readdirSync(dir).sort(), ["again", "b.tar.gz"]);
});

test("keys, links and what only the running process means stay out, and it says which; a file moved during the walk is still in it", async (t) => {
	const { dir, said, io } = place(t);
	const { root } = makeHouse({ ops: "description: x" });
	put(dir, "outside/secret.txt", "TOPSECRET");
	put(root, "plugins/mine/.env", "KEY=TOPSECRET");
	put(root, "plugins/mine/.env.example", "KEY=");
	put(root, "work/ops/server.pem", "TOPSECRET");
	put(root, "runs/pi-bots.lock", "1");
	put(root, "builds/repo/x", "clone");
	fs.mkdirSync(path.join(root, "work/ops"), { recursive: true });
	fs.symlinkSync(path.join(dir, "outside/secret.txt"), path.join(root, "work/ops/link.txt"));
	fs.symlinkSync(path.join(dir, "outside"), path.join(root, "work/ops/folder"));
	put(root, "personas/ops/inbox/new/m.md", "hello");
	const file = path.join(dir, "b.tar.gz");
	// The message is answered, and so moved, after its new place was listed and before the backup ends.
	const walked = () => {
		fs.mkdirSync(path.join(root, "personas/ops/inbox/done"), { recursive: true });
		fs.renameSync(path.join(root, "personas/ops/inbox/new/m.md"), path.join(root, "personas/ops/inbox/done/m.md"));
	};
	assert.equal(await backupCommand(root, [file], { ...io, walked }), 0, said.join("\n"));
	const text = gunzipSync(fs.readFileSync(file)).toString("latin1");
	assert.ok(!text.includes("TOPSECRET"));
	const names = execFileSync("tar", ["-tzf", file], { encoding: "utf8" });
	assert.match(names, /plugins\/mine\/\.env\.example/);
	assert.match(names, /inbox\/done\/m\.md/);
	assert.doesNotMatch(names, /pi-bots\.lock|builds|link\.txt|folder/);
	const all = said.join("\n");
	assert.match(all, /name says it holds a key: plugins\/mine\/\.env, work\/ops\/server\.pem/);
	assert.match(all, /it is a link: work\/ops\/folder, work\/ops\/link\.txt/);
	for (const n of [".env", ".env.local", "id_ed25519", "a.key", ".netrc"]) assert.ok(secretName(n), n);
	for (const n of ["keys.md", "id_ed25519.pub", "monkey.md", ".env.sample"]) assert.ok(!secretName(n), n);
});

test("a backup is never written over a file, into the house or from a folder that is no house", async (t) => {
	const { dir, said, io } = place(t);
	const { root } = makeHouse({});
	put(dir, "mine.txt", "keep");
	assert.equal(await backupCommand(root, [path.join(dir, "mine.txt")], io), 1);
	assert.equal(fs.readFileSync(path.join(dir, "mine.txt"), "utf8"), "keep");
	assert.equal(await backupCommand(root, [path.join(root, "work/b.tar.gz")], io), 1);
	assert.match(said.at(-1)!, /inside the house/);
	assert.equal(await backupCommand(dir, [], io), 1);
	assert.match(said.at(-1)!, /no house/);
});

const HEAD = { mode: 0o644, mtime: 1 };
type Part = Buffer;
const file = (p: string, data = "x"): Part => Buffer.concat([header({ path: p, dir: false, ...HEAD, size: data.length }), Buffer.from(data), trailer(data.length)]);
const manifest = (format: unknown = 1) => file("bots-backup.json", JSON.stringify({ bots_backup: 1, by: "v9.9.9", format }));
/** A header with its type byte changed (2 a symlink, 1 a hard link) and its sum made right again. */
function typed(b: Buffer, type: string, link: string): Buffer {
	b.write(type, 156, "latin1");
	b.write(link, 157, "latin1");
	b.write("        ", 148, "latin1");
	let sum = 0;
	for (const x of b.subarray(0, 512)) sum += x;
	b.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
	return b;
}

test("restore: an archive that would write outside, over something, through a link, or that is damaged or too new leaves nothing behind", async (t) => {
	const { dir, said, io } = place(t);
	const good = [manifest(), file("house/bots.yaml", "")];
	const link = (type: string) => typed(header({ path: "house/work", dir: false, ...HEAD, size: 0 }), type, "/tmp");
	const bad: [string, Buffer[] | Buffer, RegExp][] = [
		["dotdot", [...good, file("house/../../evil"), END], /leads out of the folder/],
		["absolute", [...good, file("/tmp/evil"), END], /leads out of the folder/],
		["another folder", [...good, file("evil"), END], /outside the house/],
		["long path with dotdot", [...good, file(`house/${"a/".repeat(80)}../x`), END], /leads out of the folder/],
		["a symlink", [...good, link("2"), file("house/work/evil"), END], /a link or another special file/],
		["a hard link", [...good, link("1"), END], /a link or another special file/],
		["a device", [...good, link("3"), END], /a link or another special file/],
		["the same name twice", [...good, file("house/a"), file("house/a"), END], /same name/],
		["no manifest", [file("house/bots.yaml", ""), END], /did not make it/],
		["no bots.yaml", [manifest(), file("house/x"), END], /no bots\.yaml/],
		["a newer data format", [manifest(DATA_FORMAT + 1), file("house/bots.yaml", ""), END], /Update bots, then restore/],
		["a newer format the manifest hides", [...good, file("house/runs/data-format.json", JSON.stringify({ format: DATA_FORMAT + 1 })), END], /Update bots, then restore/],
		["cut short", good, /ends too early/],
		["not gzip", Buffer.from("hello there"), /damaged, or not a \.tar\.gz/],
		["cut gzip", gzipSync(Buffer.concat([...good, END])).subarray(0, 60), /damaged/],
	];
	for (const [what, parts, why] of bad) {
		const from = path.join(dir, "bad.tar.gz");
		fs.writeFileSync(from, Array.isArray(parts) ? gzipSync(Buffer.concat(parts)) : parts);
		assert.equal(await restoreCommand([from, path.join(dir, "to")], io), 1, what);
		assert.match(said.at(-1)!, why, what);
		assert.deepEqual(fs.readdirSync(dir), ["bad.tar.gz"], what);
	}
	const from = path.join(dir, "good.tar.gz");
	fs.writeFileSync(from, gzipSync(Buffer.concat([...good, END])));
	put(dir, "full/mine.txt", "keep");
	assert.equal(await restoreCommand([from, path.join(dir, "full")], io), 1);
	assert.match(said.at(-1)!, /not an empty folder/);
	assert.deepEqual(fs.readdirSync(path.join(dir, "full")), ["mine.txt"]);
	fs.mkdirSync(path.join(dir, "empty"));
	assert.equal(await restoreCommand([from, path.join(dir, "empty")], io), 0, said.join("\n"));
	assert.deepEqual(fs.readdirSync(path.join(dir, "empty")), ["bots.yaml"]);
});
