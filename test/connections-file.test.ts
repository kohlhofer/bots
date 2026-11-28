// The Apps page's writer of connections.json: atomic under a hash check, mode kept, other entries kept, never through a
// link; and the rules the page adds to the parser.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { ABSENT, ConnectionsFileError, hasDuplicateKeys, readConnectionsFile, uiDefinitionProblem, writeConnection } from "../src/connections.ts";

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-cfile-")));
const api = (extra: Record<string, unknown> = {}) => ({
	type: "api",
	base_url: "https://api.example.com/v1",
	auth: { kind: "bearer" },
	operations: { ping: { method: "GET", path: "/ping", read: true } },
	...extra,
});
const mcp = { type: "mcp", url: "https://mcp.example.com/mcp", auth: { kind: "bearer" }, reads: ["a"] };
const stale = (e: unknown) => e instanceof ConnectionsFileError && e.kind === "stale";

test("a new file: the folder 0700, the file 0600, one entry; the hash is the bytes' sha256 and the next write needs it", () => {
	const dir = path.join(tmp(), "bots");
	const file = path.join(dir, "connections.json");
	const first = readConnectionsFile(file);
	assert.equal(first.hash, ABSENT);
	assert.equal(first.problem, undefined);
	const h1 = writeConnection(file, ABSENT, "github", api());
	assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { connections: { github: api() } });
	assert.equal(readConnectionsFile(file).hash, h1);
	assert.throws(() => writeConnection(file, ABSENT, "other", mcp), stale, "the old version is refused");
	const h2 = writeConnection(file, h1, "other", mcp);
	assert.notEqual(h1, h2);
	assert.deepEqual([...readConnectionsFile(file).config.connections.keys()], ["github", "other"]);
	assert.deepEqual(fs.readdirSync(dir), ["connections.json"], "no temp file is left");
});

test("other entries, invalid ones and other top-level keys survive an add and a delete; an existing mode is kept; a name that is there or not is refused", () => {
	const dir = tmp();
	const file = path.join(dir, "connections.json");
	const broken = { type: "api", base_url: "http://not-https.example" };
	fs.writeFileSync(file, JSON.stringify({ note: { keep: [1, 2] }, connections: { zed: broken, github: api() }, tail: true }), { mode: 0o640 });
	fs.chmodSync(file, 0o640);
	const h = readConnectionsFile(file).hash;
	const h2 = writeConnection(file, h, "n8n", mcp);
	let now = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.deepEqual(Object.keys(now), ["note", "connections", "tail"], "top-level keys keep their order");
	assert.deepEqual(now.note, { keep: [1, 2] });
	assert.deepEqual(now.connections.zed, broken, "an invalid entry is kept as it was");
	assert.deepEqual(Object.keys(now.connections), ["zed", "github", "n8n"]);
	assert.equal(fs.statSync(file).mode & 0o777, 0o640, "the mode is the file's own");
	assert.match(fs.readFileSync(file, "utf8"), /^{\n  "note"/, "two-space indentation");
	assert.throws(() => writeConnection(file, h2, "github", api()), (e: unknown) => e instanceof ConnectionsFileError && e.kind === "exists");
	assert.throws(() => writeConnection(file, h2, "nothing", undefined), (e: unknown) => e instanceof ConnectionsFileError && e.kind === "missing");
	const h3 = writeConnection(file, h2, "github", undefined);
	now = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.deepEqual(Object.keys(now.connections), ["zed", "n8n"]);
	assert.equal(readConnectionsFile(file).hash, h3);
	assert.deepEqual(fs.readdirSync(dir), ["connections.json"]);
});

test("a name like __proto__ or constructor is data, never a prototype", () => {
	const file = path.join(tmp(), "connections.json");
	const h = writeConnection(file, ABSENT, "constructor", api());
	assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).connections), ["constructor"]);
	assert.throws(() => writeConnection(file, h, "constructor", api()), (e: unknown) => e instanceof ConnectionsFileError && e.kind === "exists");
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("a disk change after the page loaded is refused, at the start and again just before the rename; nothing is left behind", () => {
	const dir = tmp();
	const file = path.join(dir, "connections.json");
	fs.writeFileSync(file, JSON.stringify({ connections: { a: api() } }));
	const h = readConnectionsFile(file).hash;
	fs.writeFileSync(file, JSON.stringify({ connections: { a: api(), hand: mcp } }));
	assert.throws(() => writeConnection(file, h, "b", api()), stale, "a hand edit since the load");
	const h2 = readConnectionsFile(file).hash;
	assert.throws(() => writeConnection(file, h2, "b", api(), { beforeRename: () => fs.writeFileSync(file, JSON.stringify({ connections: { sneaky: api() } })) }), stale, "an edit between the check and the rename");
	assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).connections), ["sneaky"], "the hand edit stands");
	assert.deepEqual(fs.readdirSync(dir), ["connections.json"], "no temp file after a refusal");
});

test("a link, an invalid file, a file with no mapping and a duplicate key are refused and left as they were", () => {
	const dir = tmp();
	const real = path.join(dir, "real.json");
	const link = path.join(dir, "link.json");
	fs.writeFileSync(real, JSON.stringify({ connections: {} }));
	fs.symlinkSync(real, link);
	const l = readConnectionsFile(link);
	assert.match(l.problem!, /is a link/);
	assert.throws(() => writeConnection(link, l.hash, "a", api()), (e: unknown) => e instanceof ConnectionsFileError && e.kind === "unwritable");
	assert.equal(fs.readFileSync(real, "utf8"), JSON.stringify({ connections: {} }), "nothing was written through it");
	for (const [text, why] of [
		["{", /not valid JSON/],
		["[]", /no connections mapping/],
		['{"connections": {"a": {}, "a": {}}}', /names a key twice/],
		['{"connections": {}, "connections": {}}', /names a key twice/],
	] as const) {
		const f = path.join(dir, "bad.json");
		fs.writeFileSync(f, text);
		const r = readConnectionsFile(f);
		assert.match(r.problem!, why);
		assert.throws(() => writeConnection(f, r.hash, "a", api()), (e: unknown) => e instanceof ConnectionsFileError && e.kind === "unwritable");
		assert.equal(fs.readFileSync(f, "utf8"), text);
	}
	assert.deepEqual(fs.readdirSync(dir).sort(), ["bad.json", "link.json", "real.json"]);
});

test("duplicate keys are found at any depth and not in strings or arrays of objects", () => {
	assert.equal(hasDuplicateKeys('{"a": {"b": 1, "b": 2}}'), true);
	assert.equal(hasDuplicateKeys('{"a": [{"b": 1}, {"b": 2}], "c": "a\\"a", "d": {"b": 1}}'), false);
	assert.equal(hasDuplicateKeys('{"a": "x", "\\u0061": 1}'), true, "an escaped spelling is the same key");
	assert.equal(hasDuplicateKeys("{}"), false);
	assert.equal(hasDuplicateKeys("not json"), false);
});

test("the page's own rules: names, keychain and shell, credential-like and override headers, a redirect_uri off this computer", () => {
	const ok = (h: string) => h === "studio.example:7766";
	assert.equal(uiDefinitionProblem("github", api(), ok), undefined);
	assert.equal(uiDefinitionProblem("n8n", mcp, ok), undefined);
	assert.match(uiDefinitionProblem("constructor", api(), ok)!, /not a name/);
	assert.match(uiDefinitionProblem("prototype", api(), ok)!, /not a name/);
	assert.match(uiDefinitionProblem("Bad Name", api(), ok)!, /lowercase letters/, "the parser's own sentence comes through");
	assert.match(uiDefinitionProblem("a", api({ surprise: 1 }), ok)!, /unknown field/);
	assert.match(uiDefinitionProblem("a", api({ auth: { kind: "bearer", keychain: { service: "n8n", account: "key" } } }), ok)!, /by hand/);
	assert.match(uiDefinitionProblem("a", api({ shell: true }), ok)!, /by hand/);
	assert.equal(uiDefinitionProblem("a", api({ shell: false }), ok), undefined, "shell: false is no shell");
	for (const h of ["X-Api-Key", "X-Auth", "My-Token", "x-SECRET", "X-Cookie-Thing", "Authorize"]) assert.match(uiDefinitionProblem("a", api({ headers: { [h]: "v" } }), ok)!, /looks like a credential.*header kind/, h);
	for (const h of ["X-HTTP-Method-Override", "x-http-method", "X-Method-Override", "X-Original-URL", "X-Rewrite-URL", "X-Forwarded-Prefix", "X-Forwarded-Host", "Forwarded"]) assert.match(uiDefinitionProblem("a", api({ headers: { [h]: "v" } }), ok)!, /not allowed/, h);
	assert.equal(uiDefinitionProblem("a", api({ headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } }), ok), undefined);
	const code = (redirect_uri: string) => api({ auth: { kind: "oauth2_code", authorize_url: "https://x.example/a", token_url: "https://x.example/t", client_id: "id", redirect_uri } });
	assert.equal(uiDefinitionProblem("a", code("http://127.0.0.1:7766/oauth/callback"), ok), undefined);
	assert.equal(uiDefinitionProblem("a", code("http://localhost:9/cb"), ok), undefined);
	assert.equal(uiDefinitionProblem("a", code("https://studio.example:7766/oauth/callback"), ok), undefined, "a host the server answers to");
	assert.match(uiDefinitionProblem("a", code("https://evil.example/cb"), ok)!, /redirect address/);
});

test("the hash returned is the sha256 of the bytes written, and a folder that will not sync after the rename is logged, not answered as a failed write", () => {
	const dir = tmp();
	const file = path.join(dir, "connections.json");
	fs.writeFileSync(file, JSON.stringify({ connections: {} }), { mode: 0o600 });
	const h0 = readConnectionsFile(file).hash;
	const logs: string[] = [];
	let renamed = false;
	const realRename = fs.renameSync;
	const realRead = fs.readFileSync;
	const renameMock = mock.method(fs, "renameSync", (...a: Parameters<typeof fs.renameSync>) => {
		realRename(...a);
		renamed = true;
	});
	const fsyncMock = mock.method(fs, "fsyncSync", (fd: number) => {
		if (renamed) throw Object.assign(new Error("EIO"), { code: "EIO" });
		return undefined as never;
	});
	// A re-read after the rename would find nothing: the answer comes from what was written.
	const readMock = mock.method(fs, "readFileSync", ((...a: Parameters<typeof fs.readFileSync>) => {
		if (renamed) throw Object.assign(new Error("EIO"), { code: "EIO" });
		return (realRead as (...x: unknown[]) => unknown)(...a) as never;
	}) as typeof fs.readFileSync);
	let h1 = "";
	try {
		h1 = writeConnection(file, h0, "n8n", mcp, { log: (l) => logs.push(l) });
	} finally {
		renameMock.mock.restore();
		fsyncMock.mock.restore();
		readMock.mock.restore();
	}
	assert.equal(h1, createHash("sha256").update(fs.readFileSync(file)).digest("hex"));
	assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).connections), ["n8n"], "the file says it");
	assert.equal(logs.length, 1);
	assert.match(logs[0], /^WARN .*written but its folder was not synced \(EIO\)/);
	assert.deepEqual(fs.readdirSync(dir), ["connections.json"]);
});
