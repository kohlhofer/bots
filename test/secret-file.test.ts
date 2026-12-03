// The encrypted-file secret store: always in a temp dir, never in ~/.config/bots.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ChildProcess, spawn } from "node:child_process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { KeychainError } from "../src/keychain.ts";
import { fileStore, places, secretStore } from "../src/secret-file.ts";
import { fakeSecurity } from "./helpers.ts";

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "pibots-sf-"));
/** A store in `<tmp>/store` with its key at `<tmp>/store.key`. */
const open = () => {
	const tmp = scratch();
	const dir = path.join(tmp, "store");
	return { tmp, dir, key: path.join(tmp, "store.key"), store: fileStore({ dir }) };
};
const SECRET = "s3cr3t-value-ABCDEF-0123456789";
const mode = (p: string) => fs.statSync(p).mode & 0o777;
const files = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(d, e.name)) : [path.join(d, e.name)]));
const kind = (e: unknown) => (e instanceof KeychainError ? e.kind : "other");

test("a secret round-trips through set, get, has and delete; a second delete says it was not there; a missing item is undefined", async () => {
	const { store } = open();
	assert.equal(await store.get("github", "secret"), undefined);
	assert.equal(await store.has("github", "secret"), false);
	await store.set("github", "secret", SECRET);
	assert.equal(await store.get("github", "secret"), SECRET);
	assert.equal(await store.has("github", "secret"), true);
	await store.set("github", "secret", "unicode ünï ✓");
	assert.equal(await store.get("github", "secret"), "unicode ünï ✓");
	assert.equal(await store.delete("github", "secret"), true);
	assert.equal(await store.delete("github", "secret"), false);
	assert.equal(await store.get("github", "secret"), undefined);
});

test("the directories are 0700, an item and the key 0600, the key is 32 bytes, and no file holds the value or its base64", async () => {
	const { dir, key, store } = open();
	await store.set("github", "secret", SECRET);
	assert.equal(mode(dir), 0o700);
	assert.equal(mode(path.join(dir, "bots-connection")), 0o700);
	assert.equal(mode(path.join(dir, "bots-connection", "github.secret")), 0o600);
	assert.equal(mode(key), 0o600);
	assert.equal(fs.statSync(key).size, 32);
	for (const f of [...files(dir), key]) {
		const b = fs.readFileSync(f);
		assert.ok(!b.includes(SECRET) && !b.includes(Buffer.from(SECRET).toString("base64")), f);
	}
	assert.deepEqual(files(dir).map((f) => path.basename(f)), ["github.secret"], "no temp file stays behind");
});

test("a file renamed to another slot, and a flipped ciphertext byte, fail to decrypt, and the error never holds the value", async () => {
	const { dir, store } = open();
	await store.set("github", "secret", SECRET);
	const d = path.join(dir, "bots-connection");
	fs.copyFileSync(path.join(d, "github.secret"), path.join(d, "github.refresh_token"));
	fs.chmodSync(path.join(d, "github.refresh_token"), 0o600);
	await assert.rejects(store.get("github", "refresh_token"), (e: Error) => kind(e) === "failed" && /did not decrypt/.test(e.message) && !e.message.includes(SECRET));
	const text = fs.readFileSync(path.join(d, "github.secret"), "utf8").trim();
	const raw = Buffer.from(text.slice(3), "base64");
	raw[raw.length - 1] ^= 1;
	fs.writeFileSync(path.join(d, "github.secret"), `v1:${raw.toString("base64")}\n`, { mode: 0o600 });
	await assert.rejects(store.get("github", "secret"), (e: Error) => kind(e) === "failed" && /did not decrypt/.test(e.message) && !e.message.includes(SECRET));
	fs.writeFileSync(path.join(d, "github.secret"), "plain text\n", { mode: 0o600 });
	await assert.rejects(store.get("github", "secret"), (e: Error) => kind(e) === "failed");
});

test("an item or a key readable by others is refused with a chmod sentence, on get and on has; a symbolic link is refused too", async () => {
	const { dir, key, store } = open();
	await store.set("github", "secret", SECRET);
	const item = path.join(dir, "bots-connection", "github.secret");
	fs.chmodSync(item, 0o644);
	for (const op of [() => store.get("github", "secret"), () => store.has("github", "secret")]) await assert.rejects(op(), (e: Error) => kind(e) === "failed" && /chmod 600/.test(e.message) && !e.message.includes(SECRET));
	fs.chmodSync(item, 0o600);
	fs.chmodSync(key, 0o644);
	await assert.rejects(store.get("github", "secret"), (e: Error) => /chmod 600/.test(e.message));
	await assert.rejects(store.set("github", "client_secret", "x"), (e: Error) => /chmod 600/.test(e.message));
	fs.chmodSync(key, 0o600);
	assert.equal(await store.get("github", "secret"), SECRET);
	const link = path.join(dir, "bots-connection", "github.client_secret");
	fs.symlinkSync(item, link);
	for (const op of [() => store.get("github", "client_secret"), () => store.has("github", "client_secret")]) await assert.rejects(op(), (e: Error) => kind(e) === "failed" && /symbolic link/.test(e.message));
	fs.chmodSync(path.join(dir, "bots-connection"), 0o755);
	await assert.rejects(store.get("github", "secret"), (e: Error) => /chmod 700/.test(e.message));
});

test("no key and no items: a read is undefined; an item with no key is refused on get and on set, and nothing is made or deleted", async () => {
	const { dir, key, store } = open();
	assert.equal(await store.get("github", "secret"), undefined);
	assert.equal(fs.existsSync(key), false);
	await store.set("github", "secret", SECRET);
	fs.rmSync(key);
	await assert.rejects(store.get("github", "secret"), (e: Error) => kind(e) === "failed" && /is missing/.test(e.message));
	await assert.rejects(store.set("github", "client_secret", "x"), (e: Error) => kind(e) === "failed" && /missing/.test(e.message) && e.message.includes(dir));
	assert.equal(fs.existsSync(key), false, "no new key while items exist");
	assert.deepEqual(files(dir).map((f) => path.basename(f)), ["github.secret"], "nothing was deleted or added");
});

test("a key that is not exactly 32 bytes is refused, and so is a write over it", async () => {
	const { key, store } = open();
	await store.set("github", "secret", SECRET);
	fs.writeFileSync(key, Buffer.alloc(16, 1), { mode: 0o600 });
	await assert.rejects(store.get("github", "secret"), (e: Error) => kind(e) === "failed" && /exactly 32 bytes/.test(e.message));
	await assert.rejects(store.set("github", "client_secret", "x"), (e: Error) => /exactly 32 bytes/.test(e.message));
	fs.writeFileSync(key, Buffer.alloc(40, 1), { mode: 0o600 });
	await assert.rejects(store.get("github", "secret"), (e: Error) => /exactly 32 bytes/.test(e.message));
});

test("an empty value and a NUL are refused; 64 KB is stored and 64 KB plus one is too_long", async () => {
	const { store } = open();
	await assert.rejects(store.set("github", "secret", ""), (e: Error) => kind(e) === "failed");
	await assert.rejects(store.set("github", "secret", "a\0b"), (e: Error) => kind(e) === "failed");
	const big = "x".repeat(64 * 1024);
	await store.set("github", "secret", big);
	assert.equal(await store.get("github", "secret"), big);
	await assert.rejects(store.set("github", "client_secret", big + "x"), (e: Error) => kind(e) === "too_long");
	assert.equal(await store.has("github", "client_secret"), false);
});

test("two stores in one process write different slots and both read back (the first set makes the one key)", async () => {
	const { dir, key } = open();
	const a = fileStore({ dir });
	const b = fileStore({ dir });
	await Promise.all([a.set("one", "secret", "first-secret-value"), b.set("two", "secret", "second-secret-value")]);
	assert.equal(await b.get("one", "secret"), "first-secret-value");
	assert.equal(await a.get("two", "secret"), "second-secret-value");
	assert.equal(fs.statSync(key).size, 32);
});

/** The race's children still running: killed when the file's tests end, however they end. */
const racers = new Set<ChildProcess>();
after(() => {
	for (const c of racers) c.kill("SIGKILL");
});

/** Starts `n` processes that wait for a go file, then each set their own connection in `dir`: the first sets really race. A child
 * that waits over 10 s, or whose parent (this test process) is gone, exits with 3 instead of waiting forever. */
function race(dir: string, n: number, go: string): Promise<{ code: number | null; err: string }[]> {
	const src = fileURLToPath(new URL("../src/secret-file.ts", import.meta.url));
	const script = `
		import fs from "node:fs";
		const { fileStore } = await import(${JSON.stringify(src)});
		const [dir, go, name, parent] = process.argv.slice(1);
		const store = fileStore({ dir });
		const until = Date.now() + 10_000;
		while (!fs.existsSync(go)) {
			if (String(process.ppid) !== parent || Date.now() > until) process.exit(3);
			await new Promise((r) => setTimeout(r, 1));
		}
		await store.set(name, "secret", "value-of-" + name + "-padded-out");
	`;
	return Promise.all(
		Array.from({ length: n }, (_, i) =>
			new Promise<{ code: number | null; err: string }>((resolve) => {
				const child = spawn(process.execPath, ["--input-type=module", "-e", script, dir, go, `c${i}`, String(process.pid)], { stdio: ["ignore", "ignore", "pipe"] });
				racers.add(child);
				let err = "";
				child.stderr.on("data", (c) => (err += c));
				child.on("close", (code) => (racers.delete(child), resolve({ code, err })));
				setTimeout(() => fs.writeFileSync(go, ""), 600 + i * 0).unref();
			}),
		),
	);
}

test("first sets from separate processes, released together, make one key and every secret reads back, with no temp file left", async () => {
	for (let round = 0; round < 4; round++) {
		const tmp = scratch();
		const dir = path.join(tmp, "store");
		const results = await race(dir, 6, path.join(tmp, "go"));
		assert.deepEqual(results.map((r) => r.code), [0, 0, 0, 0, 0, 0], results.map((r) => r.err).join("\n"));
		assert.deepEqual(fs.readdirSync(tmp).sort(), ["go", "store", "store.key"], "one key and nothing else beside the store");
		assert.equal(fs.statSync(path.join(tmp, "store.key")).size, 32);
		const store = fileStore({ dir });
		for (let i = 0; i < 6; i++) assert.equal(await store.get(`c${i}`, "secret"), `value-of-c${i}-padded-out`);
		assert.deepEqual(fs.readdirSync(path.join(dir, "bots-connection")).sort(), ["c0.secret", "c1.secret", "c2.secret", "c3.secret", "c4.secret", "c5.secret"]);
	}
});

test("a temp file older than a minute is removed when the store is next written, a fresh one is left alone", async () => {
	const { dir, store } = open();
	await store.set("github", "secret", SECRET);
	const d = path.join(dir, "bots-connection");
	const old = path.join(d, ".github.secret.aaaa.tmp");
	const fresh = path.join(d, ".github.secret.bbbb.tmp");
	fs.writeFileSync(old, "x", { mode: 0o600 });
	fs.writeFileSync(fresh, "x", { mode: 0o600 });
	const past = new Date(Date.now() - 5 * 60_000);
	fs.utimesSync(old, past, past);
	await fileStore({ dir }).set("github", "client_secret", "another-value");
	assert.equal(fs.existsSync(old), false);
	assert.equal(fs.existsSync(fresh), true);
});

test("a service of .., a leading dot or a slash is refused; a service option has its own folder; a connection name that is not one is refused", async () => {
	const tmp = scratch();
	const dir = path.join(tmp, "store");
	for (const service of ["..", ".x", "a/b", "", "a".repeat(65)]) assert.throws(() => fileStore({ dir, service }), /service name/);
	const other = fileStore({ dir, service: "scratch-run" });
	await other.set("github", "secret", SECRET);
	assert.ok(fs.existsSync(path.join(dir, "scratch-run", "github.secret")));
	assert.equal(await fileStore({ dir }).get("github", "secret"), undefined);
	await assert.rejects(other.get("../etc", "secret"), (e: Error) => kind(e) === "failed");
	await assert.rejects(other.get("github", "nope" as never), (e: Error) => kind(e) === "failed");
});

test("getRaw is refused with the sentence about Keychain items", async () => {
	const { store } = open();
	await assert.rejects(store.getRaw({ service: "s", account: "a" }), (e: Error) => kind(e) === "failed" && /auth\.keychain names a macOS Keychain item/.test(e.message) && /connection set/.test(e.message));
});

test("under node:test a store with no directory is refused, so no test reaches ~/.config/bots", () => {
	assert.throws(() => fileStore(), /a test must give a directory/);
});

test("BOTS_STORE_KEY names the key by an absolute path and is read only when no directory is given; a relative one is refused", () => {
	const home = path.join(os.homedir(), ".config", "bots");
	assert.deepEqual(places({}, {}), { dir: path.join(home, "store"), keyFile: path.join(home, "store.key"), service: "bots-connection" });
	assert.equal(places({}, { BOTS_STORE_KEY: "/run/credentials/bots/store.key" }).keyFile, "/run/credentials/bots/store.key");
	assert.equal(places({ dir: "/x/store" }, { BOTS_STORE_KEY: "/run/credentials/bots/store.key" }).keyFile, "/x/store.key");
	assert.throws(() => places({}, { BOTS_STORE_KEY: "relative/key" }), /absolute path/);
	assert.equal(places({}, { BOTS_KEYCHAIN_SERVICE: "scratch" }).service, "scratch");
});

test("the store for a computer: a Mac's is the Keychain through the stand-in and round-trips, Linux's is the file store, another's refuses", async () => {
	const tmp = scratch();
	const mac = secretStore({ os: "darwin", arch: "arm64" }, { keychain: { bin: fakeSecurity(tmp) } });
	assert.equal(mac.kind, "keychain");
	await mac.set("github", "secret", SECRET);
	assert.equal(await mac.get("github", "secret"), SECRET);
	const linux = secretStore({ os: "linux", arch: "x64" }, { file: { dir: path.join(tmp, "store") } });
	assert.equal(linux.kind, "file");
	const other = secretStore({ os: "other", arch: "x64" });
	await assert.rejects(other.get("github", "secret"), (e: Error) => kind(e) === "failed" && /need macOS or Linux/.test(e.message));
});

// A key kept elsewhere (BOTS_STORE_KEY): its folder is the owner's to make, never the store's.
const elsewhere = () => {
	const tmp = scratch();
	const dir = path.join(tmp, "store");
	return { tmp, dir, store: (keyFile: string) => fileStore({ dir, keyFile }) };
};

test("a key path that is not the default never has its folder made: a missing one refuses, naming how to make a key by hand, and nothing is created", async () => {
	const { tmp, store } = elsewhere();
	const key = path.join(tmp, "notmounted", "sub", "key");
	await assert.rejects(store(key).set("github", "secret", SECRET), (e: Error) => kind(e) === "failed" && /folder .* is not there: is its volume or credential present\?/.test(e.message) && /head -c 32 \/dev\/urandom/.test(e.message) && !e.message.includes(SECRET));
	assert.equal(fs.existsSync(path.join(tmp, "notmounted")), false, "no mountpoint was made on this disk");
	assert.deepEqual(fs.readdirSync(tmp).filter((n) => n !== "store"), []);
});

test("a key path in a folder that is there is made once the folder passes the check; one open to others is refused with the chmod", async () => {
	const { tmp, store } = elsewhere();
	const open = path.join(tmp, "open");
	fs.mkdirSync(open, { mode: 0o755 });
	fs.chmodSync(open, 0o755);
	await assert.rejects(store(path.join(open, "key")).set("github", "secret", SECRET), (e: Error) => /chmod 700/.test(e.message) && /head -c 32/.test(e.message));
	assert.equal(fs.existsSync(path.join(open, "key")), false);
	const closed = path.join(tmp, "closed");
	fs.mkdirSync(closed, { mode: 0o700 });
	const s = store(path.join(closed, "key"));
	await s.set("github", "secret", SECRET);
	assert.equal(fs.statSync(path.join(closed, "key")).size, 32);
	assert.equal(await s.get("github", "secret"), SECRET);
});

test("the key-missing sentences never advise removing the store when BOTS_STORE_KEY names the key, and say to set it in the CLI when it does not", async () => {
	const { tmp, dir, store } = elsewhere();
	const closed = path.join(tmp, "closed");
	fs.mkdirSync(closed, { mode: 0o700 });
	const key = path.join(closed, "key");
	await store(key).set("github", "secret", SECRET);
	fs.rmSync(key);
	const before = process.env.BOTS_STORE_KEY;
	try {
		process.env.BOTS_STORE_KEY = key;
		for (const op of [(s: ReturnType<typeof fileStore>) => s.get("github", "secret"), (s: ReturnType<typeof fileStore>) => s.set("github", "client_secret", "x")]) {
			await assert.rejects(op(fileStore({ dir, keyFile: key })), (e: Error) => /volume or credential is present/.test(e.message) && !/remove/.test(e.message) && !e.message.includes(SECRET));
		}
		delete process.env.BOTS_STORE_KEY;
		for (const op of [(s: ReturnType<typeof fileStore>) => s.get("github", "secret"), (s: ReturnType<typeof fileStore>) => s.set("github", "client_secret", "x")])
			await assert.rejects(op(fileStore({ dir, keyFile: key })), (e: Error) => /If bots runs with BOTS_STORE_KEY, set the same here/.test(e.message));
	} finally {
		if (before === undefined) delete process.env.BOTS_STORE_KEY;
		else process.env.BOTS_STORE_KEY = before;
	}
});

test("a key is not minted over items that cannot be listed: only a folder that is not there counts as empty", async (t) => {
	if (process.getuid?.() === 0) return t.skip("root can list a folder with no permissions");
	const { dir, key, store } = open();
	await store.set("github", "secret", SECRET);
	fs.rmSync(key);
	const svc = path.join(dir, "bots-connection");
	fs.chmodSync(svc, 0o000);
	try {
		await assert.rejects(store.set("other", "secret", "x"), (e: Error) => kind(e) === "failed" && /could not be listed/.test(e.message));
		assert.equal(fs.existsSync(key), false, "no key was minted over what it cannot open");
	} finally {
		fs.chmodSync(svc, 0o700);
	}
});

test("the key's temp name is gone once the key is linked, and an old one beside the key is swept, a fresh one left", async () => {
	const { tmp, key, store } = open();
	const old = path.join(tmp, ".store.key.aaaa.tmp");
	const fresh = path.join(tmp, ".store.key.bbbb.tmp");
	fs.writeFileSync(old, "x", { mode: 0o600 });
	fs.writeFileSync(fresh, "x", { mode: 0o600 });
	const past = new Date(Date.now() - 5 * 60_000);
	fs.utimesSync(old, past, past);
	await store.set("github", "secret", SECRET);
	assert.equal(fs.statSync(key).nlink, 1, "the key has one name");
	assert.equal(fs.existsSync(old), false);
	assert.equal(fs.existsSync(fresh), true);
});

test("has is true only when the key that opens the item is there", async () => {
	const { key, store } = open();
	await store.set("github", "secret", SECRET);
	assert.equal(await store.has("github", "secret"), true);
	fs.rmSync(key);
	// The item is there and the key that opens it is not: the store cannot be read, which is not the same as the slot being unset.
	await assert.rejects(store.has("github", "secret"), (e: Error) => kind(e) === "failed" && /key .* is missing/.test(e.message) && !e.message.includes(SECRET));
	assert.equal(await store.has("github", "client_secret"), false, "a slot with no item is unset");
});

test("the key-missing sentence leads with the BOTS_STORE_KEY hint, then the removal for a CLI that has no variable either", async () => {
	const { dir, key, store } = open();
	await store.set("github", "secret", SECRET);
	fs.rmSync(key);
	const before = process.env.BOTS_STORE_KEY;
	delete process.env.BOTS_STORE_KEY;
	try {
		await assert.rejects(fileStore({ dir }).get("github", "secret"), (e: Error) => /If bots runs with BOTS_STORE_KEY, set the same here and retry; if it does not, remove .* and set them again\.$/.test(e.message));
	} finally {
		if (before !== undefined) process.env.BOTS_STORE_KEY = before;
	}
});

test("a key folder that is a symbolic link is named as one, not given a chmod that cannot fix it", async () => {
	const { tmp, store } = elsewhere();
	const real = path.join(tmp, "real");
	fs.mkdirSync(real, { mode: 0o700 });
	const link = path.join(tmp, "link");
	fs.symlinkSync(real, link);
	await assert.rejects(store(path.join(link, "key")).set("github", "secret", SECRET), (e: Error) => /is a symbolic link/.test(e.message) && !/chmod 700 .*link/.test(e.message));
});
