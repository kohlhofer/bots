// `bots version`, `bots update` and `bots open`, with the running bots and GitHub as stand-ins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openCommand, updateCommand, versionCommand, type Api } from "../src/update-cli.ts";
import type { Copy, Fetch } from "../src/release.ts";

const INSTALLED: Copy = { kind: "installed", root: "/x/bots", tag: "v1.2.0", dir: "/x/bots/versions/v1.2.0" };
const io = (api: Api, o: { copy?: Copy; fetch?: Fetch } = {}) => {
	const out: string[] = [];
	const err: string[] = [];
	const opened: string[] = [];
	return { out, err, opened, io: { api, out: (l: string) => out.push(l), err: (l: string) => err.push(l), port: 7801, browse: async (u: string) => opened.push(u) > 0, copy: o.copy ?? INSTALLED, ...(o.fetch ? { fetch: o.fetch } : {}) } };
};
const down: Api = async () => { throw Object.assign(new Error("fetch failed"), { cause: new Error("connect ECONNREFUSED 127.0.0.1:7801") }); };

test("update asks the running bots to do it, and says what it answered or why it refused", async () => {
	const asked: unknown[] = [];
	const ok = io(async (m, r, b) => { asked.push([m, r, b]); return r === "/api/status" ? {} : { said: "bots v1.3.0 is installed and bots is restarting on it." }; });
	assert.equal(await updateCommand([], ok.io), 0);
	assert.deepEqual(asked.at(-1), ["POST", "/api/settings/update", { to: null }]);
	assert.match(ok.out.at(-1)!, /restarting on it/);
	const busy = io(async (_m, r) => { if (r === "/api/status") return {}; throw new Error("409: bots is not idle: ops."); });
	assert.equal(await updateCommand(["--to", "v1.1.0"], busy.io), 1);
	assert.equal(busy.err[0], "bots is not idle: ops.");
});

test("update refuses a clone with how to update it, and --check says whether a newer release is out", async () => {
	const clone = io(down, { copy: { kind: "git", dir: "/src/bots" } });
	assert.equal(await updateCommand([], clone.io), 1);
	assert.match(clone.err[0], /git pull/);
	const repo = io(down, { copy: { kind: "git", dir: "/src/bots" } });
	assert.equal(await updateCommand(["--bogus"], repo.io), 64);
	const fetcher: Fetch = async () => ({ ok: true, status: 200, json: async () => ({ tag_name: "v9.0.0", html_url: "https://example.invalid/r" }), text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) });
	const c = io(down, { fetch: fetcher });
	const code = await updateCommand(["--check"], c.io);
	assert.equal(code, 0);
	assert.match(c.out[0], /^bots v9\.0\.0 is out; v1\.2\.0 runs here\. Run bots update to take it\. What changed: https:\/\/example\.invalid\/r$/);
});

test("open gets a one-time code and opens the sign-in link; with bots down it says how to start it", async () => {
	const up = io(async () => ({ code: "c".repeat(32) }));
	assert.equal(await openCommand(up.io), 0);
	assert.deepEqual(up.opened, [`http://127.0.0.1:7801/#/signin/${"c".repeat(32)}`]);
	const none = io(async () => ({ code: "d".repeat(32) }));
	assert.equal(await openCommand({ ...none.io, browse: async () => false }), 0);
	assert.match(none.out[0], /^No browser opened here\. Open this link/);
	assert.match(none.out[1], /ssh -L 7801:127\.0\.0\.1:7801/);
	const off = io(down);
	assert.equal(await openCommand(off.io), 1);
	assert.match(off.err[0], /bots is not running on port 7801\. Start it with bots service install/);
});

test("version names the tag and where it is installed, or the clone", () => {
	const a = io(down);
	versionCommand(a.io);
	assert.equal(a.out[0], "bots v1.2.0 (installed in /x/bots)");
	const b = io(down, { copy: { kind: "git", dir: "/src/bots" } });
	versionCommand(b.io);
	assert.match(b.out[0], /^bots \d+\.\d+\.\d+ \(a git clone at \/src\/bots\)$/);
});
