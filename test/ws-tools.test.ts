// The installers a workspace carries (src/ws-tools.ts): fetched once, checked against their pinned digests, unpacked to only the
// files named, kept in the account's cache folder, and nothing kept when a digest does not match. No network: fetch is a fake.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { REGISTRY_HOSTS } from "../src/workspace-settings.ts";
import { CONDA_HOSTS, ensureTools, toolsDir, toolsFetcher, WS_TOOLS } from "../src/ws-tools.ts";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function fixtures(t: { after(f: () => void): void }) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-wst-home-"));
	const src = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-wst-src-"));
	t.after(() => (fs.rmSync(home, { recursive: true, force: true }), fs.rmSync(src, { recursive: true, force: true })));
	fs.mkdirSync(path.join(src, "uv-x"));
	fs.writeFileSync(path.join(src, "uv-x", "uv"), "#!/bin/sh\necho uv\n");
	fs.writeFileSync(path.join(src, "uv-x", "uvx"), "#!/bin/sh\necho uvx\n");
	fs.writeFileSync(path.join(src, "uv-x", "extra"), "not wanted");
	execFileSync("/usr/bin/tar", ["-czf", path.join(src, "uv.tgz"), "-C", src, "uv-x"]);
	const tgz = fs.readFileSync(path.join(src, "uv.tgz"));
	const bin = Buffer.from("#!/bin/sh\necho pixi\n");
	const tools = [
		{ name: "uv", version: "1", url: "https://example.test/uv.tgz", sha256: sha(tgz), tar: ["uv", "uvx"] },
		{ name: "pixi", version: "2", url: "https://example.test/pixi", sha256: sha(bin) },
	];
	const asked: string[] = [];
	const fake = (async (url: string | URL | Request) => {
		asked.push(String(url));
		return new Response(String(url).endsWith(".tgz") ? tgz : bin);
	}) as typeof fetch;
	return { home, tools, fake, asked };
}

test("the installers are fetched once, checked, unpacked to the files named and executable, and a second call fetches nothing", async (t) => {
	const { home, tools, fake, asked } = fixtures(t);
	const lines: string[] = [];
	const dir = await ensureTools({ home, tools, fetch: fake, log: (l) => lines.push(l) });
	assert.equal(dir, toolsDir(home, tools));
	assert.ok(dir!.startsWith(path.join(home, "Library", "Caches", "bots", "ws-tools-")));
	assert.deepEqual(fs.readdirSync(dir!).sort(), ["pixi", "uv", "uvx"]);
	for (const f of ["pixi", "uv", "uvx"]) assert.equal(fs.statSync(path.join(dir!, f)).mode & 0o111, 0o111, f);
	assert.equal(asked.length, 2);
	assert.match(lines[0], /^EVENT workspace tools ready: uv 1, pixi 2$/);
	assert.equal(await ensureTools({ home, tools, fetch: fake }), dir);
	assert.equal(asked.length, 2, "kept, not fetched again");
	// A new pin is a new folder.
	assert.notEqual(toolsDir(home, [{ ...tools[0], version: "1.1" }, tools[1]]), dir);
});

test("a digest that does not match keeps nothing and says why; the fetcher tries again at the next call", async (t) => {
	const { home, tools, fake } = fixtures(t);
	const bad = [tools[0], { ...tools[1], sha256: "0".repeat(64) }];
	const lines: string[] = [];
	const get = toolsFetcher({ home, tools: bad, fetch: fake, log: (l) => lines.push(l) });
	assert.equal(await get(), undefined);
	assert.match(lines[0], /^WARN workspace tools not fetched: pixi: its digest is [0-9a-f]{64}, not the pinned 0{64}$/);
	assert.deepEqual(fs.readdirSync(path.join(home, "Library", "Caches", "bots")), [], "no partial folder is left");
	assert.equal(await get(), undefined);
	assert.equal(lines.length, 2, "tried again");
});

test("the pins are https release assets with full digests, and conda-forge's host is among the registries", () => {
	for (const t of WS_TOOLS) {
		assert.match(t.url, /^https:\/\/github\.com\/[\w-]+\/[\w-]+\/releases\/download\//);
		assert.match(t.sha256, /^[0-9a-f]{64}$/);
		assert.ok(t.url.includes("aarch64-unknown-linux-musl"), t.name);
	}
	for (const h of CONDA_HOSTS) assert.ok(REGISTRY_HOSTS.includes(h), h);
});
