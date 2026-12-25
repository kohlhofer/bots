// install/install.sh against releases on disk (BOTS_DOWNLOADS=file://...), with a throwaway key in place of the real one and stand-ins for Node
// and npm: what it takes, what it refuses and what it leaves alone. Nothing here reaches the network, a login agent or the real home.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { agentEnv, plist, unit } from "../src/service.ts";

const INSTALLER = path.join(import.meta.dirname, "..", "install", "install.sh");
type T = { after(f: () => void): void };
const keyPair = () => crypto.generateKeyPairSync("ec", { namedCurve: "P-256", publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const NODE = "24.0.0";

/** A scratch home with a stand-in Node, a folder of releases, and the installer carrying `keys`. */
function rig(t: T, keys: string[]) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bots-install-")));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const home = path.join(dir, "home");
	const root = path.join(home, ".local/share/bots");
	const downloads = path.join(dir, "downloads");
	const fakeNode = (v: string) => {
		const bin = path.join(root, "node", v, "bin");
		fs.mkdirSync(bin, { recursive: true });
		// `bots init <house>` is the one command the installer runs in these tests; what it was given is written down.
		fs.writeFileSync(path.join(bin, "node"), `#!/bin/sh\necho "$BOTS_HOUSE|\${BOTS_PORT:-}|$*" >> "${dir}/node.log"\n`, { mode: 0o755 });
		fs.writeFileSync(path.join(bin, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	};
	fakeNode(NODE);
	const script = path.join(dir, "install.sh");
	const text = fs.readFileSync(INSTALLER, "utf8").replace(/RELEASE_KEYS='[^']*'/, () => `RELEASE_KEYS='\n${keys.join("\n")}\n'`);
	fs.writeFileSync(script, text);
	const release = (tag: string, key: string | undefined, opts: { version?: string; tamper?: boolean; name?: string } = {}) => {
		const at = path.join(downloads, tag);
		const tree = path.join(dir, `tree-${tag}`, `bots-${tag.slice(1)}`);
		for (const d of ["src", "install"]) fs.mkdirSync(path.join(tree, d), { recursive: true });
		fs.mkdirSync(at, { recursive: true });
		fs.writeFileSync(path.join(tree, "src/cli.ts"), "");
		fs.writeFileSync(path.join(tree, ".node-version"), `${NODE}\n`);
		fs.writeFileSync(path.join(tree, "package.json"), `{\n  "version": "${opts.version ?? tag.slice(1)}"\n}\n`);
		for (const f of ["launch.sh", "bots.sh"]) fs.copyFileSync(path.join(path.dirname(INSTALLER), f), path.join(tree, "install", f));
		const tgz = path.join(at, `bots-${tag}.tar.gz`);
		execFileSync("tar", ["-czf", tgz, "-C", path.dirname(tree), path.basename(tree)]);
		const sum = crypto.createHash("sha256").update(fs.readFileSync(tgz)).digest("hex");
		const sums = Buffer.from(`${sum}  ${opts.name ?? `bots-${tag}.tar.gz`}\n`);
		if (key) {
			fs.writeFileSync(path.join(at, "SHA256SUMS"), sums);
			fs.writeFileSync(path.join(at, "SHA256SUMS.sig"), crypto.sign("sha256", sums, key));
		}
		if (opts.tamper) fs.appendFileSync(tgz, "x");
	};
	const run = (args: string[], env: Record<string, string> = {}) => {
		const r = spawnSync("bash", [script, "--no-service", "--no-open", ...args], { encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, SHELL: "/bin/bash", TMPDIR: os.tmpdir(), BOTS_DOWNLOADS: `file://${downloads}`, ...env } });
		return { code: r.status, out: `${r.stdout}${r.stderr}` };
	};
	const current = () => {
		try {
			return fs.readlinkSync(path.join(root, "current"));
		} catch {
			return undefined;
		}
	};
	return { dir, home, root, release, run, current, fakeNode, log: () => fs.readFileSync(path.join(dir, "node.log"), "utf8") };
}

test("the installer takes a release signed with any of its keys, and the openssl of this computer checks it", (t) => {
	const [old, now] = [keyPair(), keyPair()];
	const r = rig(t, [old.publicKey, now.publicKey]);
	r.release("v9.1.0", now.privateKey);
	const got = r.run(["--version", "v9.1.0"]);
	assert.equal(got.code, 0, got.out);
	assert.match(got.out, /The release's signature is good/);
	assert.equal(r.current(), "versions/v9.1.0");
});

test("the installer refuses a release with no signature, another key's, a changed file, another release's list or another version, and installs nothing", (t) => {
	const [ours, theirs] = [keyPair(), keyPair()];
	const r = rig(t, [ours.publicKey]);
	r.release("v9.1.0", undefined);
	r.release("v9.2.0", theirs.privateKey);
	r.release("v9.3.0", ours.privateKey, { tamper: true });
	r.release("v9.4.0", ours.privateKey, { name: "bots-v9.3.0.tar.gz" });
	r.release("v9.5.0", ours.privateKey, { version: "9.4.0" });
	for (const [tag, why] of [["v9.2.0", /not from a key this installer knows/], ["v9.3.0", /not the file that was signed/], ["v9.4.0", /does not name bots-v9\.4\.0\.tar\.gz/], ["v9.5.0", /says it is another version/], ["v9.1.0", /bots install: /]] as const) {
		const got = r.run(["--version", tag]);
		assert.equal(got.code, 1, tag);
		assert.match(got.out, why);
		assert.equal(r.current(), undefined, tag);
	}
	assert.deepEqual(fs.readdirSync(path.join(r.root, "versions")), []);
	const bare = rig(t, ["RELEASE-KEY-NOT-SET"]);
	bare.release("v9.1.0", ours.privateKey);
	assert.match(bare.run(["--version", "v9.1.0"]).out, /carries no release key/);
});

test("a version still on this computer is gone back to with no download and no signature", (t) => {
	const ours = keyPair();
	const r = rig(t, [ours.publicKey]);
	r.release("v9.1.0", ours.privateKey);
	assert.equal(r.run(["--version", "v9.1.0"]).code, 0);
	const old = path.join(r.root, "versions/v0.7.25");
	fs.cpSync(path.join(r.root, "versions/v9.1.0"), old, { recursive: true });
	const got = r.run(["--version", "v0.7.25"]);
	assert.equal(got.code, 0, got.out);
	assert.match(got.out, /already downloaded/);
	assert.equal(r.current(), "versions/v0.7.25");
});

test("the installer removes the Node versions neither current nor previous uses", (t) => {
	const ours = keyPair();
	const r = rig(t, [ours.publicKey]);
	r.fakeNode("20.0.0");
	r.release("v9.1.0", ours.privateKey);
	assert.equal(r.run(["--version", "v9.1.0"]).code, 0);
	assert.deepEqual(fs.readdirSync(path.join(r.root, "node")), [NODE]);
});

test("a first install, and one beside a login agent that names no port, makes the house in ~/Bots and names no port", (t) => {
	const ours = keyPair();
	const r = rig(t, [ours.publicKey]);
	r.release("v9.1.0", ours.privateKey);
	assert.equal(r.run(["--version", "v9.1.0"]).code, 0);
	const init = () => r.log().split("\n").find((l) => l.includes(" init ")) ?? "";
	assert.ok(init().startsWith(`${path.join(r.home, "Bots")}||`), r.log());
	// What the agent tool says about a missing key must not become the port either.
	const env = agentEnv({ home: r.home, env: { BOTS_HOUSE: path.join(r.dir, "elsewhere") }, platform: process.platform });
	const at = process.platform === "darwin" ? "Library/LaunchAgents/local.bots.plist" : ".config/systemd/user/local.bots.service";
	fs.mkdirSync(path.dirname(path.join(r.home, at)), { recursive: true });
	fs.writeFileSync(path.join(r.home, at), process.platform === "darwin" ? plist("local.bots", ["/bin/sh"], env, "/x", "/x") : unit(["/bin/sh"], env, "/x"));
	fs.rmSync(path.join(r.dir, "node.log"));
	assert.equal(r.run(["--version", "v9.1.0"]).code, 0);
	assert.ok(init().startsWith(`${path.join(r.dir, "elsewhere")}||`), r.log());
});

test("run again, the installer keeps the house and port of the login agent that is there; an environment variable still wins", (t) => {
	const ours = keyPair();
	const r = rig(t, [ours.publicKey]);
	r.release("v9.1.0", ours.privateKey);
	const house = path.join(r.dir, 'my "own" house');
	const mac = process.platform === "darwin";
	const file = path.join(r.home, mac ? "Library/LaunchAgents/local.bots.plist" : ".config/systemd/user/local.bots.service");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const env = agentEnv({ home: r.home, env: { BOTS_HOUSE: house, BOTS_PORT: "7911" }, platform: process.platform });
	fs.writeFileSync(file, mac ? plist("local.bots", ["/bin/sh"], env, "/x", "/x") : unit(["/bin/sh"], env, "/x"));
	assert.equal(r.run(["--version", "v9.1.0"]).code, 0);
	assert.match(r.log(), new RegExp(`^${house}\\|7911\\|.* init `, "m"));
	assert.equal(r.run(["--version", "v9.1.0"], { BOTS_HOUSE: path.join(r.dir, "other") }).code, 0);
	assert.match(r.log(), /other\|7911\|/);
	assert.equal(fs.existsSync(path.join(r.home, "Bots")), false);
});

test("an option without its value is refused, and a computer that is offline is told so", (t) => {
	const r = rig(t, [keyPair().publicKey]);
	for (const o of ["--version", "--name", "--from-dir"]) {
		const got = r.run([o]);
		assert.equal(got.code, 1);
		assert.match(got.out, new RegExp(`${o} needs a value`));
	}
	assert.match(r.run(["--version", "--name"]).out, /--version needs a value/);
	// Port 9 on this computer: nothing listens there, as with no network.
	const got = r.run(["--version", "v9.1.0"], { BOTS_DOWNLOADS: "http://127.0.0.1:9" });
	assert.equal(got.code, 1);
	assert.match(got.out, /could not reach 127\.0\.0\.1:9\. Check that it is online/);
});

test("a network that has used up its requests is told to wait, and a release with no signature that there is no signed one", async (t) => {
	const http = await import("node:http");
	const { spawn } = await import("node:child_process");
	const srv = http.createServer((q, s) => s.writeHead(q.url!.startsWith("/v9.2.0/") ? 404 : 429).end()).listen(0, "127.0.0.1");
	await new Promise((r) => srv.once("listening", r));
	t.after(() => void srv.close());
	const r = rig(t, [keyPair().publicKey]);
	// Asked for in a child that does not block this process, which is the server.
	const ask = async (tag: string) => {
		const child = spawn("bash", [path.join(r.dir, "install.sh"), "--no-service", "--version", tag], { env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: r.home, BOTS_DOWNLOADS: `http://127.0.0.1:${(srv.address() as { port: number }).port}` } });
		let out = "";
		child.stderr.on("data", (d) => (out += d));
		assert.equal(await new Promise((res) => child.on("close", res)), 1);
		return out;
	};
	assert.match(await ask("v9.1.0"), /takes no more requests from your network for now \(it answered 429\)\. Wait an hour/);
	assert.match(await ask("v9.2.0"), /there is no signed release v9\.2\.0 .* nothing was installed/);
});
