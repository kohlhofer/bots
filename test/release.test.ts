// src/release.ts and install/launch.sh: what kind of copy runs, release tags, preparing a release beside the running one, switching to it,
// settling it after a minute, and the launcher going back after a version that does not start. Nothing here reaches the network: fetch and the
// programs are stand-ins, and the release is a tarball made from a scratch tree.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkView, compareTags, copyOf, ensureNode, latestRelease, linkTag, PENDING_FILE, performUpdate, prepare, RELEASE_FILE, releaseKeys, repoOf, settleUpdate, switchTo, takeRollback, updateView, type Fetch, type Run, type UpdateDeps } from "../src/release.ts";
import { cannotRead, claimFormat, DATA_FORMAT, DataFormatError, formatOf, formatPath, readFormat } from "../src/data-format.ts";

const LAUNCH = path.join(import.meta.dirname, "..", "install", "launch.sh");
const scratch = (t: { after(f: () => void): void }) => {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "bots-release-"));
	t.after(() => fs.rmSync(d, { recursive: true, force: true }));
	return d;
};

/** A release folder at <root>/versions/<tag> that runs `node` from <root>/node/<ver>. */
function version(root: string, tag: string, nodeVer = "24.0.0", extra: Record<string, string> = {}) {
	const dir = path.join(root, "versions", tag);
	fs.mkdirSync(path.join(dir, "src"), { recursive: true });
	fs.mkdirSync(path.join(dir, "install"), { recursive: true });
	fs.writeFileSync(path.join(dir, "src", "cli.ts"), "");
	fs.writeFileSync(path.join(dir, ".node-version"), `${nodeVer}\n`);
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: tag.slice(1), repository: { url: "git+https://github.com/someone/bots.git" } }));
	fs.writeFileSync(path.join(dir, RELEASE_FILE), JSON.stringify({ tag }));
	fs.copyFileSync(LAUNCH, path.join(dir, "install", "launch.sh"));
	for (const [k, v] of Object.entries(extra)) fs.writeFileSync(path.join(dir, k), v);
	return dir;
}

function fakeNode(root: string, ver: string, script: string) {
	const bin = path.join(root, "node", ver, "bin");
	fs.mkdirSync(bin, { recursive: true });
	fs.writeFileSync(path.join(bin, "node"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

test("tags order as semver does, and a pre-release comes before its release", () => {
	assert.ok(compareTags("v0.10.0", "v0.9.9") > 0);
	assert.ok(compareTags("v1.0.0-rc.1", "v1.0.0") < 0);
	assert.equal(compareTags("v1.2.3", "v1.2.3"), 0);
	assert.ok(compareTags("nonsense", "v0.0.1") < 0);
});

test("a copy is installed by its .bots-release, a clone by .git, and anything else is unknown; each says how it is updated", (t) => {
	const root = scratch(t);
	const dir = version(root, "v1.2.0");
	const c = copyOf(dir);
	assert.deepEqual(c, { kind: "installed", root, tag: "v1.2.0", dir });
	assert.equal(repoOf(dir), "someone/bots");
	assert.equal(updateView(c, dir).why_not, null);
	const clone = path.join(root, "clone");
	fs.mkdirSync(path.join(clone, ".git"), { recursive: true });
	assert.equal(copyOf(clone).kind, "git");
	assert.match(updateView(copyOf(clone), clone).why_not ?? "", /git clone\. Update it with git/);
	assert.equal(copyOf(root).kind, "unknown");
	assert.match(updateView(copyOf(root), root).why_not ?? "", /not made by the installer/);
});

test("checkView asks GitHub for the latest release and says whether it is newer; a refusal is a sentence, not a throw", async (t) => {
	const root = scratch(t);
	const dir = version(root, "v1.2.0");
	const asked: string[] = [];
	const answer = (status: number, body: unknown): Fetch => async (url) => {
		asked.push(url);
		return { ok: status < 300, status, json: async () => body, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
	};
	const newer = await checkView(copyOf(dir), answer(200, { tag_name: "v1.3.0", html_url: "https://x/r", body: "notes" }), () => new Date(0), dir);
	assert.equal(asked[0], "https://api.github.com/repos/someone/bots/releases/latest");
	assert.equal(newer.available, true);
	assert.equal(newer.latest?.tag, "v1.3.0");
	assert.equal((await checkView(copyOf(dir), answer(200, { tag_name: "v1.2.0" }), () => new Date(0), dir)).available, false);
	const none = await checkView(copyOf(dir), answer(404, {}), () => new Date(0), dir);
	assert.match(none.error ?? "", /no published release yet/);
});

/** A tarball as codeload serves it: one top folder holding the tree. */
function tarball(t: { after(f: () => void): void }, files: Record<string, string>): Buffer {
	const d = scratch(t);
	const top = path.join(d, "bots-1.3.0");
	for (const [k, v] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(top, k)), { recursive: true });
		fs.writeFileSync(path.join(top, k), v);
	}
	execFileSync("tar", ["-czf", path.join(d, "r.tgz"), "-C", d, "bots-1.3.0"]);
	return fs.readFileSync(path.join(d, "r.tgz"));
}

/** A throwaway release key, and what a release signed with it serves. */
const KEY = crypto.generateKeyPairSync("ec", { namedCurve: "P-256", publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
function signed(tag: string, tgz: Buffer, opts: { key?: string; name?: string } = {}): Record<string, Buffer> {
	const base = `https://github.com/someone/bots/releases/download/${tag}`;
	const sums = Buffer.from(`${crypto.createHash("sha256").update(tgz).digest("hex")}  ${opts.name ?? `bots-${tag}.tar.gz`}\n`);
	return { [`${base}/bots-${tag}.tar.gz`]: tgz, [`${base}/SHA256SUMS`]: sums, [`${base}/SHA256SUMS.sig`]: crypto.sign("sha256", sums, opts.key ?? KEY.privateKey) };
}

function deps(served: Record<string, Buffer | string | unknown>, ran: string[][] = []): UpdateDeps {
	const fetcher: Fetch = async (url) => {
		const v = served[url];
		if (v === undefined) return { ok: false, status: 404, json: async () => ({}), text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
		const buf = Buffer.isBuffer(v) ? v : Buffer.from(typeof v === "string" ? v : JSON.stringify(v));
		return { ok: true, status: 200, json: async () => JSON.parse(buf.toString()), text: async () => buf.toString(), arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer };
	};
	const run: Run = async (cmd, args, opts) => {
		ran.push([path.basename(cmd), ...args]);
		if (path.basename(cmd) === "npm") {
			fs.mkdirSync(path.join(opts.cwd!, "node_modules"), { recursive: true });
			return { code: 0, out: "" };
		}
		const r = spawnSync(cmd, args, { cwd: opts.cwd, encoding: "utf8" });
		return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}` };
	};
	return { fetch: fetcher, run, log: () => {}, platform: "darwin-arm64", now: () => new Date(0), keys: [KEY.publicKey] };
}

test("an update prepares the release beside the running one, switches current and previous in one step, and leaves the launcher a pending file", async (t) => {
	const root = scratch(t);
	const dir = version(root, "v1.2.0", "24.0.0");
	fakeNode(root, "24.0.0", "exit 0");
	fakeNode(root, "24.1.0", "exit 0");
	fs.symlinkSync("versions/v1.2.0", path.join(root, "current"));
	const tgz = tarball(t, { "src/cli.ts": "", ".node-version": "24.1.0\n", "package.json": JSON.stringify({ version: "1.3.0" }), "install/launch.sh": "#!/bin/sh\n", "install/bots.sh": "#!/bin/sh\n" });
	const ran: string[][] = [];
	const d = deps({ "https://api.github.com/repos/someone/bots/releases/latest": { tag_name: "v1.3.0" }, ...signed("v1.3.0", tgz) }, ran);
	const done = await performUpdate(copyOf(dir), d, { dir });
	assert.deepEqual([done.from, done.to], ["v1.2.0", "v1.3.0"]);
	assert.equal(linkTag(root, "current"), "v1.3.0");
	assert.equal(linkTag(root, "previous"), "v1.2.0");
	assert.equal(fs.readFileSync(path.join(root, PENDING_FILE), "utf8"), "from=v1.2.0\nto=v1.3.0\nattempts=0\n");
	assert.ok(fs.existsSync(path.join(root, "versions", "v1.3.0", "node_modules")), "packages installed in the new folder");
	assert.equal(JSON.parse(fs.readFileSync(path.join(root, "versions", "v1.3.0", RELEASE_FILE), "utf8")).tag, "v1.3.0");
	assert.deepEqual(ran.find((r) => r[0] === "npm"), ["npm", "ci", "--omit=dev", "--no-audit", "--no-fund"]);
	assert.ok(fs.existsSync(path.join(dir, "src", "cli.ts")), "the running version's folder is untouched");
	assert.deepEqual(fs.readdirSync(path.join(root, "versions")).sort(), ["v1.2.0", "v1.3.0"], "no scratch folder is left");
});

test("an update refuses the version that runs, and an older one unless it is named; a clone refuses with how to update it", async (t) => {
	const root = scratch(t);
	const dir = version(root, "v1.2.0");
	const d = deps({ "https://api.github.com/repos/someone/bots/releases/latest": { tag_name: "v1.2.0" }, "https://api.github.com/repos/someone/bots/releases/tags/v1.1.0": { tag_name: "v1.1.0" } });
	await assert.rejects(performUpdate(copyOf(dir), d, { dir }), /already the version that runs/);
	await assert.rejects(performUpdate(copyOf(dir), d, { dir, to: "v1.1.0" }), /older than v1\.2\.0\. Name it with --to/);
	const clone = path.join(root, "clone");
	fs.mkdirSync(path.join(clone, ".git"), { recursive: true });
	await assert.rejects(performUpdate(copyOf(clone), d, { dir: clone }), /git pull/);
});

test("Node is downloaded once and checked against nodejs.org's checksum; a mismatch installs nothing", async (t) => {
	const root = scratch(t);
	const d = scratch(t);
	const name = "node-v24.2.0-darwin-arm64";
	fs.mkdirSync(path.join(d, name, "bin"), { recursive: true });
	fs.writeFileSync(path.join(d, name, "bin", "node"), "#!/bin/sh\n", { mode: 0o755 });
	execFileSync("tar", ["-czf", path.join(d, "n.tgz"), "-C", d, name]);
	const tgz = fs.readFileSync(path.join(d, "n.tgz"));
	const sum = crypto.createHash("sha256").update(tgz).digest("hex");
	const base = "https://nodejs.org/dist/v24.2.0";
	await assert.rejects(ensureNode(root, "24.2.0", deps({ [`${base}/SHASUMS256.txt`]: `${"0".repeat(64)}  ${name}.tar.gz\n`, [`${base}/${name}.tar.gz`]: tgz })), /does not match its checksum/);
	assert.equal(fs.existsSync(path.join(root, "node", "24.2.0")), false);
	const got = await ensureNode(root, "24.2.0", deps({ [`${base}/SHASUMS256.txt`]: `${sum}  ${name}.tar.gz\n`, [`${base}/${name}.tar.gz`]: tgz }));
	assert.ok(fs.existsSync(path.join(got, "bin", "node")));
	assert.equal(await ensureNode(root, "24.2.0", deps({})), got, "there already: nothing asked");
});

test("a download that fails leaves no folder behind and the version that runs in place", async (t) => {
	const root = scratch(t);
	const dir = version(root, "v1.2.0");
	fs.symlinkSync("versions/v1.2.0", path.join(root, "current"));
	await assert.rejects(prepare(root, "someone/bots", "v1.3.0", deps({})), /carries no signature/);
	assert.deepEqual(fs.readdirSync(path.join(root, "versions")), ["v1.2.0"]);
	assert.equal(linkTag(root, "current"), "v1.2.0");
	assert.ok(fs.existsSync(dir));
});

test("a newer release with no signature, another key's, a changed file, another release's list or another version is refused, and the version that runs stays", async (t) => {
	const root = scratch(t);
	const dir = version(root, "v1.2.0");
	fakeNode(root, "24.0.0", "exit 0");
	fs.symlinkSync("versions/v1.2.0", path.join(root, "current"));
	const tree = (v: string) => tarball(t, { "src/cli.ts": "", ".node-version": "24.0.0\n", "package.json": JSON.stringify({ version: v }) });
	const tgz = tree("1.3.0");
	const other = crypto.generateKeyPairSync("ec", { namedCurve: "P-256", publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
	const url = "https://github.com/someone/bots/releases/download/v1.3.0/bots-v1.3.0.tar.gz";
	const latest = { "https://api.github.com/repos/someone/bots/releases/latest": { tag_name: "v1.3.0" } };
	const cases: [Record<string, unknown>, RegExp][] = [
		[{ [url]: tgz }, /v1\.3\.0 carries no signature, so it was not installed and nothing was changed/],
		[signed("v1.3.0", tgz, { key: other.privateKey }), /not from a key this copy knows/],
		[{ ...signed("v1.3.0", tgz), [url]: Buffer.concat([tgz, Buffer.from("x")]) }, /not the file that was signed/],
		[signed("v1.3.0", tgz, { name: "bots-v1.2.9.tar.gz" }), /does not name bots-v1\.3\.0\.tar\.gz/],
		[signed("v1.3.0", tree("1.2.9")), /says it is 1\.2\.9/],
	];
	for (const [served, why] of cases) await assert.rejects(performUpdate(copyOf(dir), deps({ ...latest, ...served }), { dir }), why);
	assert.equal(linkTag(root, "current"), "v1.2.0");
	assert.deepEqual(fs.readdirSync(path.join(root, "versions")), ["v1.2.0"]);
	await assert.rejects(performUpdate(copyOf(dir), { ...deps({ ...latest, ...signed("v1.3.0", tgz) }), keys: [] }, { dir }), /carries no release key/);
	assert.equal((await performUpdate(copyOf(dir), { ...deps({ ...latest, ...signed("v1.3.0", tgz) }), keys: [other.publicKey, KEY.publicKey] }, { dir })).to, "v1.3.0", "any one of the keys is enough");
});

test("the release keys are read from the installer, every PEM block of it", (t) => {
	const root = scratch(t);
	fs.mkdirSync(path.join(root, "install"));
	fs.writeFileSync(path.join(root, "install", "install.sh"), `RELEASE_KEYS='\n${KEY.publicKey}${KEY.publicKey}'\n`);
	assert.deepEqual(releaseKeys(root).map((k) => `${k}\n`), [KEY.publicKey, KEY.publicKey]);
	assert.deepEqual(releaseKeys(path.join(root, "nowhere")), []);
});

test("a release's own .node-sha256 decides about Node, whatever nodejs.org's list says, and this repository's covers its .node-version", async (t) => {
	const root = scratch(t);
	const name = "node-v24.2.0-darwin-arm64";
	const tgz = Buffer.from("not the pinned one");
	const sum = crypto.createHash("sha256").update(tgz).digest("hex");
	const base = "https://nodejs.org/dist/v24.2.0";
	const d = deps({ [`${base}/SHASUMS256.txt`]: `${sum}  ${name}.tar.gz\n`, [`${base}/${name}.tar.gz`]: tgz });
	await assert.rejects(ensureNode(root, "24.2.0", d, `${"0".repeat(64)}  ${name}.tar.gz\n`), /does not match its checksum/);
	const repo = path.join(import.meta.dirname, "..");
	const v = fs.readFileSync(path.join(repo, ".node-version"), "utf8").trim();
	const lines = fs.readFileSync(path.join(repo, ".node-sha256"), "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
	assert.deepEqual(lines.map((l) => l.replace(/^[0-9a-f]{64} {2}/, "")).sort(), ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"].map((p) => `node-v${v}-${p}.tar.gz`));
});

test("no network and too many requests are sentences an owner can act on", async () => {
	await assert.rejects(latestRelease("someone/bots", async () => { throw new TypeError("fetch failed"); }), /This computer could not reach api\.github\.com\. Check that it is online/);
	await assert.rejects(latestRelease("someone/bots", async () => ({ ok: false, status: 403 }) as never), /takes no more requests from your network for now.*Wait an hour/);
});

test("switching prunes every release folder and Node that neither current nor previous uses", (t) => {
	const root = scratch(t);
	version(root, "v1.0.0", "22.0.0");
	version(root, "v1.1.0", "24.0.0");
	version(root, "v1.2.0", "24.1.0");
	for (const v of ["22.0.0", "24.0.0", "24.1.0"]) fakeNode(root, v, "exit 0");
	fs.symlinkSync("versions/v1.1.0", path.join(root, "current"));
	switchTo(root, "v1.1.0", "v1.2.0");
	assert.deepEqual(fs.readdirSync(path.join(root, "versions")).sort(), ["v1.1.0", "v1.2.0"]);
	assert.deepEqual(fs.readdirSync(path.join(root, "node")).sort(), ["24.0.0", "24.1.0"]);
});

test("settling removes update-pending and puts this version's launcher and command in bin; a clone settles nothing", (t) => {
	const root = scratch(t);
	const dir = version(root, "v1.3.0", "24.0.0", {});
	fs.writeFileSync(path.join(dir, "install", "bots.sh"), "#!/bin/sh\necho bots\n");
	fs.writeFileSync(path.join(root, PENDING_FILE), "from=v1.2.0\nto=v1.3.0\nattempts=1\n");
	const said = settleUpdate(copyOf(dir));
	assert.match(said ?? "", /v1\.3\.0 stayed up for a minute; bin\/launch updated; bin\/bots updated/);
	assert.equal(fs.existsSync(path.join(root, PENDING_FILE)), false);
	assert.equal(fs.readFileSync(path.join(root, "bin", "launch"), "utf8"), fs.readFileSync(LAUNCH, "utf8"));
	assert.equal(fs.statSync(path.join(root, "bin", "bots")).mode & 0o111, 0o111);
	assert.equal(settleUpdate(copyOf(dir)), undefined, "nothing left to do");
	const clone = path.join(root, "clone");
	fs.mkdirSync(path.join(clone, ".git"), { recursive: true });
	assert.equal(settleUpdate(copyOf(clone)), undefined);
});

test("the launcher runs current with its Node, counts the starts of a new version, and goes back on the fourth after three that did not settle", (t) => {
	const root = scratch(t);
	const old = version(root, "v1.2.0", "24.0.0");
	version(root, "v1.3.0", "24.1.0");
	fakeNode(root, "24.0.0", 'echo "old $*"');
	fakeNode(root, "24.1.0", 'echo "new $*"; exit 1');
	fs.mkdirSync(path.join(root, "bin"));
	fs.copyFileSync(LAUNCH, path.join(root, "bin", "launch"));
	fs.symlinkSync("versions/v1.2.0", path.join(root, "previous"));
	fs.symlinkSync("versions/v1.3.0", path.join(root, "current"));
	fs.writeFileSync(path.join(root, PENDING_FILE), "from=v1.2.0\nto=v1.3.0\nattempts=0\n");
	const launch = () => spawnSync("/bin/sh", [path.join(root, "bin", "launch"), "up"], { encoding: "utf8", env: { ...process.env, BOTS_HOUSE: path.join(root, "house") } });
	for (let i = 1; i <= 3; i++) {
		const r = launch();
		assert.equal(r.stdout.trim(), `new ${path.join(root, "current", "src", "cli.ts")} up`.replace(root, fs.realpathSync(root)));
		assert.match(fs.readFileSync(path.join(root, PENDING_FILE), "utf8"), new RegExp(`attempts=${i}`));
	}
	const back = launch();
	assert.match(back.stdout, /^old /);
	assert.match(back.stderr, /bots v1\.3\.0 did not stay up for three starts; going back to v1\.2\.0/);
	assert.equal(linkTag(root, "current"), "v1.2.0");
	assert.equal(fs.existsSync(path.join(root, PENDING_FILE)), false);
	// The version gone back to reports it once, as a notice.
	assert.deepEqual(takeRollback(copyOf(old)), { from: "v1.3.0", to: "v1.2.0" });
	assert.equal(takeRollback(copyOf(old)), undefined);
});

test("the launcher says what to do when the Node a release names is missing", (t) => {
	const root = scratch(t);
	version(root, "v1.2.0", "24.9.9");
	fs.mkdirSync(path.join(root, "bin"));
	fs.copyFileSync(LAUNCH, path.join(root, "bin", "launch"));
	fs.symlinkSync("versions/v1.2.0", path.join(root, "current"));
	const r = spawnSync("/bin/sh", [path.join(root, "bin", "launch"), "up"], { encoding: "utf8" });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /bots needs Node 24\.9\.9 .* Run the installer again\./);
});

test("going back to the version kept beside this one asks GitHub nothing and downloads nothing", async (t) => {
	const root = scratch(t);
	version(root, "v1.1.0");
	const dir = version(root, "v1.2.0");
	fakeNode(root, "24.0.0", "exit 0");
	fs.symlinkSync("versions/v1.1.0", path.join(root, "previous"));
	fs.symlinkSync("versions/v1.2.0", path.join(root, "current"));
	const ran: string[][] = [];
	const done = await performUpdate(copyOf(dir), deps({}, ran), { dir, to: "v1.1.0", allowOlder: true });
	assert.equal(done.to, "v1.1.0");
	assert.equal(linkTag(root, "current"), "v1.1.0");
	assert.equal(linkTag(root, "previous"), "v1.2.0");
	assert.deepEqual(ran, []);
});

test("the release's .node-version is an exact Node the engines field allows, and the launcher and command are plain sh", () => {
	const root = path.join(import.meta.dirname, "..");
	const v = fs.readFileSync(path.join(root, ".node-version"), "utf8").trim();
	assert.match(v, /^\d+\.\d+\.\d+$/);
	const min = /^>=(\d+)/.exec(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).engines.node)?.[1];
	assert.ok(Number(v.split(".")[0]) >= Number(min), `${v} meets engines >=${min}`);
	for (const f of ["launch.sh", "bots.sh"]) assert.match(fs.readFileSync(path.join(root, "install", f), "utf8"), /^#!\/bin\/sh\n/);
	assert.equal(spawnSync("bash", ["-n", path.join(root, "install", "install.sh")]).status, 0);
});

test("the post-release smoke check parses, refuses an unknown argument before the network, and installs with no login agent", () => {
	const script = path.join(import.meta.dirname, "release-smoke.sh");
	assert.equal(spawnSync("bash", ["-n", script]).status, 0);
	const r = spawnSync("bash", [script, "--bogus"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: "/nonexistent" } });
	assert.equal(r.status, 64);
	assert.match(r.stderr, /unknown argument --bogus/);
	const code = fs.readFileSync(script, "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
	assert.match(code, /install\.sh" --version "\$TAG" --no-service --no-open/);
	assert.doesNotMatch(code, /launchctl|service install|\/Applications/);
});

// ---- The data format: an older bots never runs over a house a newer one changed (src/data-format.ts) ----

test("the installer's data format check passes a computer with no house yet, under the installer's set -euo pipefail, and stops on a newer house", () => {
	const src = fs.readFileSync(path.join(import.meta.dirname, "..", "install", "install.sh"), "utf8");
	const start = src.indexOf("reads=$(");
	const block = src.slice(start, src.indexOf("\nfi\n", start) + 4);
	assert.match(block, /house_format=/);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "install-format-"));
	try {
		fs.mkdirSync(path.join(dir, "dest", "src"), { recursive: true });
		fs.writeFileSync(path.join(dir, "dest", "src", "data-format.ts"), "export const DATA_FORMAT = 1;\n");
		const run = (house: string) => spawnSync("bash", ["-c", `set -euo pipefail\nfail() { echo "FAIL $1"; exit 3; }\nTAG=v9\nDEST="${dir}/dest"\nHOUSE="${house}"\n${block}\necho passed`], { encoding: "utf8" });
		const fresh = run(path.join(dir, "no-house"));
		assert.equal(fresh.status, 0, fresh.stdout + fresh.stderr);
		assert.match(fresh.stdout, /passed/);
		fs.mkdirSync(path.join(dir, "newer", "runs"), { recursive: true });
		fs.writeFileSync(path.join(dir, "newer", "runs", "data-format.json"), '{"format": 2}\n');
		const newer = run(path.join(dir, "newer"));
		assert.equal(newer.status, 3);
		assert.match(newer.stdout, /cannot read your house/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

const marked = (root: string, format: number, by = "bots v1.3.0") => {
	const house = path.join(root, "house");
	fs.mkdirSync(path.join(house, "runs"), { recursive: true });
	fs.writeFileSync(formatPath(house), JSON.stringify({ format, by, at: "2026-11-28T00:00:00.000Z" }));
	return house;
};

test("a start marks an unmarked house, raises a lower mark, and refuses a higher one without writing anything", (t) => {
	const root = scratch(t);
	const house = path.join(root, "house");
	fs.mkdirSync(house);
	const now = new Date("2026-11-28T10:00:00Z");
	assert.equal(claimFormat(house, "bots v1.2.0", now, 1), undefined);
	assert.deepEqual(readFormat(house), { format: 1, by: "bots v1.2.0", at: now.toISOString() });
	assert.equal(claimFormat(house, "bots v1.3.0", now, 1), 1, "the same format keeps the mark of the version that set it");
	assert.equal(readFormat(house)!.by, "bots v1.2.0");
	claimFormat(house, "bots v1.3.0", now, 2);
	assert.deepEqual(readFormat(house), { format: 2, by: "bots v1.3.0", at: now.toISOString() });
	const before = fs.readFileSync(formatPath(house), "utf8");
	assert.throws(() => claimFormat(house, "bots v1.2.0", now, 1), (e: Error) => e instanceof DataFormatError && /last opened by bots v1\.3\.0.*data format 2.*\(1\)\. bots did not start, and nothing in the house was changed\. Update bots to bots v1\.3\.0 or newer/.test(e.message));
	assert.equal(fs.readFileSync(formatPath(house), "utf8"), before);
	fs.writeFileSync(formatPath(house), "{}");
	assert.throws(() => readFormat(house), /names no data format/);
});

test("a release's format is read from its own source, and one from before the file reads format 1", (t) => {
	const root = scratch(t);
	const old = version(root, "v1.1.0");
	const now = version(root, "v1.2.0", "24.0.0", { "src/data-format.ts": "// x\nexport const DATA_FORMAT = 3;\n" });
	assert.equal(formatOf(old), 1);
	assert.equal(formatOf(now), 3);
	assert.equal(formatOf(path.join(import.meta.dirname, "..")), DATA_FORMAT, "this repository's own line keeps the shape the launcher reads");
	const house = marked(root, 2);
	assert.match(cannotRead(house, "v1.1.0", 1) ?? "", /bots v1\.1\.0 cannot read this house: bots v1\.3\.0 keeps its data in a newer form/);
	assert.equal(cannotRead(house, "v1.2.0", 3), undefined);
	assert.equal(cannotRead(path.join(root, "unmarked"), "v1.1.0", 1), undefined);
});

test("Go back is not offered, and refused, when the version kept beside this one cannot read the house", async (t) => {
	const root = scratch(t);
	version(root, "v1.1.0");
	const dir = version(root, "v1.2.0", "24.0.0", { "src/data-format.ts": "export const DATA_FORMAT = 2;\n" });
	fakeNode(root, "24.0.0", "exit 0");
	fs.symlinkSync("versions/v1.1.0", path.join(root, "previous"));
	fs.symlinkSync("versions/v1.2.0", path.join(root, "current"));
	const house = marked(root, 2, "bots v1.2.0");
	const v = updateView(copyOf(dir), dir, house);
	assert.equal(v.previous, "v1.1.0");
	assert.match(v.previous_blocked ?? "", /v1\.1\.0 cannot read this house/);
	assert.equal(updateView(copyOf(dir), dir).previous_blocked, null, "no house given, nothing to check");
	await assert.rejects(performUpdate(copyOf(dir), deps({}), { dir, to: "v1.1.0", allowOlder: true, house }), /bots v1\.1\.0 cannot read this house/);
	assert.equal(linkTag(root, "current"), "v1.2.0", "nothing switched");
	assert.equal(fs.existsSync(path.join(root, PENDING_FILE)), false);
	assert.ok(fs.existsSync(path.join(root, "versions", "v1.1.0")), "the kept version stays");
});

test("the launcher stays on a new version that does not start when the one before cannot read the house", (t) => {
	const root = scratch(t);
	version(root, "v1.2.0", "24.0.0");
	version(root, "v1.3.0", "24.1.0", { "src/data-format.ts": "export const DATA_FORMAT = 2;\n" });
	fakeNode(root, "24.0.0", 'echo "old $*"');
	fakeNode(root, "24.1.0", 'echo "new $*"; exit 1');
	fs.mkdirSync(path.join(root, "bin"));
	fs.copyFileSync(LAUNCH, path.join(root, "bin", "launch"));
	fs.symlinkSync("versions/v1.2.0", path.join(root, "previous"));
	fs.symlinkSync("versions/v1.3.0", path.join(root, "current"));
	fs.writeFileSync(path.join(root, PENDING_FILE), "from=v1.2.0\nto=v1.3.0\nattempts=3\n");
	const house = marked(root, 2);
	const r = spawnSync("/bin/sh", [path.join(root, "bin", "launch"), "up"], { encoding: "utf8", env: { ...process.env, BOTS_HOUSE: house } });
	assert.match(r.stdout, /^new /);
	assert.match(r.stderr, /v1\.2\.0 cannot read the house any more .* so bots stays on v1\.3\.0/);
	assert.equal(linkTag(root, "current"), "v1.3.0");
	assert.match(fs.readFileSync(path.join(root, PENDING_FILE), "utf8"), /attempts=4/);
});
