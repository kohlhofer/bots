// The container shell (src/shell-container.ts) against the fake CLI of test/shell-fake.ts: the real guest agent
// (src/box-guest.js) runs on the host, so commands really run, at the same paths. No real container is started and no network is used
// but loopback; the real container is test/shell-container-real.test.ts, opt-in.
import assert from "node:assert/strict";
import { LEGACY_OWNER } from "../src/owner.ts";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Browsers } from "../src/browser.ts";
import { containerMounts, Control, Frames, FrameError, hostListed, mountArgs, ShellBoxes, SENTENCES } from "../src/shell-container.ts";
import { until } from "./helpers.ts";
import { calls, seedContainer } from "./shell-fake.ts";
import { alive, CONNECT, echoServer, lastRun, listed, outside, real, rig, script, spec, values } from "./shell-rig.ts";

test("a command runs in its own container: stdout, stderr, the exit code, cwd work/, the environment, and every flag that closes the box", async (t) => {
	const { house, dir, boxes, port, gtmp, work } = await rig(t);
	const out = outside(t);
	const write = path.join(out, "w");
	const read = path.join(out, "r");
	fs.mkdirSync(write);
	fs.mkdirSync(read);
	fs.writeFileSync(path.join(read, "f.txt"), "readable\n");
	process.env.KB_LISTED = "listed-value";
	t.after(() => delete process.env.KB_LISTED);
	const r = await boxes.run(house, "kb", spec({ write: [write], read: [read], env: ["KB_LISTED", "OMLX_API_KEY"] }), 'pwd; echo out; echo err >&2; echo "$HOME|$HTTPS_PROXY|$NO_PROXY|$NODE_USE_ENV_PROXY|$KB_LISTED|$OMLX_API_KEY|$TMPDIR"; cat "' + path.join(read, "f.txt") + '"; echo x > "' + path.join(write, "made") + '"; exit 3', 20_000);
	assert.equal(r.exit_code, 3, JSON.stringify(r));
	assert.equal(r.timed_out, false);
	assert.deepEqual(r.stdout.split("\n"), [work, "out", `${gtmp}/home|http://127.0.0.1:${port}|127.0.0.1,localhost|1|listed-value||${gtmp}`, "readable"]);
	assert.equal(r.stderr, "err");
	assert.equal(fs.readFileSync(path.join(write, "made"), "utf8"), "x\n", "a listed write path is written");
	const argv = lastRun(dir);
	for (const l of ["bots.shell=1", `bots.house=${boxes.house}`, `bots.boot=${boxes.boot}`, "bots.persona=kb"]) assert.ok(values(argv, "--label").includes(l), l);
	assert.match(values(argv, "--name")[0], /^bots-shell-[0-9a-z]{26}$/);
	assert.equal(values(argv, "--network")[0], "none");
	for (const f of ["--no-dns", "--read-only", "--rm"]) assert.ok(argv.includes(f), f);
	assert.equal(values(argv, "--cap-drop")[0], "ALL");
	assert.equal(values(argv, "--user")[0], `${process.getuid!()}:${process.getgid!()}`);
	assert.equal(values(argv, "--tmpfs")[0], "/tmp:size=1024m");
	assert.equal(values(argv, "-m")[0], "4096M");
	assert.equal(values(argv, "--cpus")[0], "4");
	assert.equal(values(argv, "--progress")[0], "none");
	assert.ok(!argv.includes("--ssh") && !argv.some((a) => a.startsWith("--ssh")), "never --ssh");
	assert.ok(!argv.some((a) => /:ro$/.test(a)), "never :ro");
	// Exactly these mounts: work, the write path (read-write), the read path, the persona's own folder (read-only), the socket.
	const own = real(house.personaDir("kb"));
	assert.deepEqual(
		values(argv, "-v").filter((v) => !v.endsWith(":/run/s.sock")),
		[`${work}:${work}`, `${write}:${write}`],
	);
	assert.deepEqual(values(argv, "--mount").sort(), [`type=bind,source=${own},target=${own},readonly`, `type=bind,source=${read},target=${read},readonly`].sort());
	assert.equal(values(argv, "-v").filter((v) => v.endsWith(":/run/s.sock")).length, 1);
	for (const v of [...values(argv, "-v"), ...values(argv, "--mount")]) assert.ok(!v.includes(`${os.homedir()}:`) && !v.includes(`source=${os.homedir()},`), `no mount of the home folder: ${v}`);
	assert.deepEqual(listed(dir).filter((n) => n.startsWith("bots-shell-")), [], "the container is gone when the command returns");
});

test("exit codes are the command's own, a signal's death is 128 plus its number, and a command that fails to start says so", async (t) => {
	const { house, boxes } = await rig(t);
	assert.equal((await boxes.run(house, "kb", spec(), "true", 20_000)).exit_code, 0);
	assert.equal((await boxes.run(house, "kb", spec(), "exit 7", 20_000)).exit_code, 7);
	// The Mac's runner reports `kill -9 $$` as 137 too.
	const killed = await boxes.run(house, "kb", spec(), "kill -9 $$", 20_000);
	assert.equal(killed.exit_code, 137, JSON.stringify(killed));
	const term = await boxes.run(house, "kb", spec(), "kill -TERM $$", 20_000);
	assert.equal(term.exit_code, 143, JSON.stringify(term));
});

test("a timeout kills the command and removes the container; with a container the CLI cannot delete, the runtime's helper is killed", async (t) => {
	const { house, dir, boxes, work } = await rig(t);
	const pidFile = path.join(work, "pid");
	const t0 = Date.now();
	const r = await boxes.run(house, "kb", spec(), `echo $$ > ${pidFile}; sleep 30`, 1500);
	assert.ok(Date.now() - t0 < 15_000, "it does not wait for the sleep");
	assert.equal(r.exit_code, null);
	assert.equal(r.timed_out, true);
	assert.deepEqual(listed(dir).filter((n) => n.startsWith("bots-shell-")), []);
	const pid = Number(fs.readFileSync(pidFile, "utf8"));
	await until(() => !alive(pid), 5000, "the command to die with its container");
	// stuck: kill and delete do nothing, as a container the CLI cannot remove.
	fs.writeFileSync(path.join(dir, "stuck"), "");
	const before = calls(dir).filter((a) => a[0] === "delete").length;
	const s = await boxes.run(house, "kb", spec(), "sleep 30", 1500);
	assert.equal(s.timed_out, true);
	assert.ok(calls(dir).filter((a) => a[0] === "delete").length - before >= 2, "delete was tried, then kill, then delete again");
	assert.ok(calls(dir).some((a) => a[0] === "kill"));
	assert.deepEqual(listed(dir).filter((n) => n.startsWith("bots-shell-")), [], "its helper was killed, so it is no longer listed");
});

test("an abort removes the container at once and is not a timeout; one already aborted starts nothing", async (t) => {
	const { house, dir, boxes } = await rig(t);
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 800);
	const t0 = Date.now();
	const r = await boxes.run(house, "kb", spec(), "sleep 30", 60_000, ac.signal);
	assert.ok(Date.now() - t0 < 15_000);
	assert.equal(r.exit_code, null);
	assert.equal(r.timed_out, false);
	assert.deepEqual(listed(dir).filter((n) => n.startsWith("bots-shell-")), []);
	const runs = calls(dir).filter((a) => a[0] === "run").length;
	const done = new AbortController();
	done.abort();
	assert.equal((await boxes.run(house, "kb", spec(), "echo no", 20_000, done.signal)).exit_code, null);
	assert.equal(calls(dir).filter((a) => a[0] === "run").length, runs);
});

test("each stream is kept to 4 MB and what was dropped is counted and said; a command's output is not lost to the cap of the other", async (t) => {
	const { house, boxes } = await rig(t);
	const r = await boxes.run(house, "kb", spec(), "head -c 6000000 /dev/zero | tr '\\0' a; head -c 5000000 /dev/zero | tr '\\0' b >&2; echo done", 60_000);
	assert.equal(r.exit_code, 0, r.stderr.slice(-300));
	assert.equal(r.stdout.length, 4 * 1024 * 1024, "stdout is cut at 4 MB (the trailing newline went with the cap)");
	// 6,000,000 bytes and "done\n" on stdout, 5,000,000 on stderr, each kept to 4,194,304.
	assert.match(r.stderr, /\[container\] stdout was cut at 4 MB; 1805701 more bytes were dropped\./);
	assert.match(r.stderr, /\[container\] stderr was cut at 4 MB; 805696 more bytes were dropped\./);
	assert.equal(r.stderr.indexOf("b".repeat(100)), 0);
});

test("the control stream: frames split anywhere, caps, the exit, and every rule a guest can break ends the command", async () => {
	const pair = async () => {
		const server = net.createServer();
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const guest = net.connect((server.address() as net.AddressInfo).port, "127.0.0.1");
		const host = await new Promise<net.Socket>((r) => server.once("connection", r));
		server.close();
		return { host, guest };
	};
	const frame = (type: number, payload: Buffer | string) => {
		const p = Buffer.from(payload);
		const h = Buffer.alloc(5);
		h[0] = type;
		h.writeUInt32BE(p.length, 1);
		return Buffer.concat([h, p]);
	};
	// Split byte by byte.
	let p = await pair();
	let c = new Control(p.host, 10, 100);
	const bytes = Buffer.concat([frame(1, "hello"), frame(2, "err"), frame(1, "world!!!"), frame(3, JSON.stringify({ code: 5, signal: null }))]);
	for (const b of bytes) p.guest.write(Buffer.from([b]));
	let o = await c.done;
	assert.deepEqual({ ...o, stdout: o.stdout.toString(), stderr: o.stderr.toString() }, { stdout: "helloworld", stderr: "err", dropped: { stdout: 3, stderr: 0 }, exit: { code: 5, signal: null } });
	p.guest.destroy();
	// An oversize frame.
	p = await pair();
	c = new Control(p.host, 10, 100);
	p.guest.write(frame(1, "x".repeat(101)));
	assert.equal((await c.done).end, "violation");
	assert.ok(p.host.destroyed, "the stream is cut");
	// An unknown type, a frame after the exit, an exit that is not one, a frame that is not JSON.
	for (const bad of [frame(9, ""), Buffer.concat([frame(3, "{}"), frame(1, "late")]), frame(3, JSON.stringify({ code: "1" })), frame(3, JSON.stringify({ code: 0, signal: "kill -9" })), frame(4, "not json"), frame(3, "[]")]) {
		p = await pair();
		c = new Control(p.host, 10, 100);
		p.guest.write(bad);
		o = await c.done;
		// The one case that is no violation: an exit frame is the end, and what comes after it is not read.
		if (bad.length === frame(3, "{}").length + frame(1, "late").length) assert.deepEqual(o.exit, { code: null, signal: null });
		else assert.equal(o.end, "violation", bad.toString("latin1"));
		p.guest.destroy();
	}
	// An error frame, and a stream that ends with no exit.
	p = await pair();
	c = new Control(p.host);
	p.guest.write(frame(4, JSON.stringify({ error: "the command did not start: x\ny" })));
	assert.equal((await c.done).error, "the command did not start: x y", "what the guest says is one line");
	p.guest.destroy();
	p = await pair();
	c = new Control(p.host);
	p.guest.write(frame(1, "partial"));
	p.guest.end();
	o = await c.done;
	assert.equal(o.end, "closed");
	assert.equal(o.stdout.toString(), "partial");
	// The reader alone: it holds one frame and refuses a length over the limit before it reads the payload.
	assert.throws(() => new Frames(4).push(Buffer.from([1, 0, 0, 0, 5]), () => {}), FrameError);
});

test("mounts: work/ and the listed paths that pass, read-only by --mount and never :ro, every path real, and what is left out is said", async (t) => {
	const { house, boxes, dir, work } = await rig(t);
	const out = outside(t);
	const ok = path.join(out, "ok");
	const colon = path.join(out, "has:colon");
	const comma = path.join(out, "has,comma");
	const both = path.join(out, "has:both,here");
	const space = path.join(out, "has space");
	const rcolon = path.join(out, "read:colon");
	const rspace = path.join(out, "read space");
	const file = path.join(out, "afile.txt");
	for (const d of [ok, colon, comma, both, space, rcolon, rspace]) fs.mkdirSync(d);
	fs.writeFileSync(file, "x");
	fs.mkdirSync(path.join(house.root, "scripts"));
	fs.symlinkSync(path.join(house.root, "scripts"), path.join(out, "to-scripts"));
	const s = spec({
		write: [ok, colon, comma, both, space, path.join(out, "to-scripts"), path.join(out, "missing")],
		read: [rcolon, rspace, path.join(out, "read,comma"), path.join(out, "read:both,x"), file, ok],
	});
	fs.mkdirSync(path.join(out, "read,comma"));
	fs.mkdirSync(path.join(out, "read:both,x"));
	const m = containerMounts(house.root, "kb", s);
	const rw = m.mounts.filter((x) => x.rw).map((x) => x.path);
	const ro = m.mounts.filter((x) => !x.rw).map((x) => x.path);
	assert.equal(rw[0], work, "work/ is first");
	assert.deepEqual([...rw].sort(), [work, ok, colon, comma, space].sort());
	assert.ok(ro.includes(rcolon) && ro.includes(rspace) && ro.includes(real(house.personaDir("kb"))), "a colon and a space are fine read-only, by --mount");
	assert.ok(!ro.some((p) => p.includes(",")) && !ro.includes(file));
	assert.ok(!ro.includes(ok), "a path listed to write is not also read-only");
	assert.deepEqual(m.dropped.sort(), [
		`read ${path.join(out, "read:both,x")} (a path with a comma cannot be shown read-only in a container)`,
		`read ${path.join(out, "read,comma")} (a path with a comma cannot be shown read-only in a container)`,
		`read ${file} (a single file cannot be shown read-only in a container; list its folder)`,
		`write ${both} (a path with both : and , cannot be mounted in a container)`,
		`write ${path.join(out, "missing")} (does not exist)`,
		`write ${path.join(out, "to-scripts")} (is in the house (work/ is always open; the rest is the runtime's))`,
	].sort());
	// The arguments: a colon goes through --mount, a comma through -v, read-only never as :ro.
	assert.deepEqual(mountArgs({ path: colon, rw: true }), ["--mount", `type=bind,source=${colon},target=${colon}`]);
	assert.deepEqual(mountArgs({ path: comma, rw: true }), ["-v", `${comma}:${comma}`]);
	assert.deepEqual(mountArgs({ path: rcolon, rw: false }), ["--mount", `type=bind,source=${rcolon},target=${rcolon},readonly`]);
	assert.deepEqual(mountArgs({ path: space, rw: true }), ["-v", `${space}:${space}`]);
	// End to end: the command's stderr says what was left out, and the argv holds the rest.
	const r = await boxes.run(house, "kb", s, "true", 20_000);
	assert.equal(r.exit_code, 0);
	assert.ok(r.stderr.startsWith("[sandbox] Left out of this command: "), r.stderr);
	assert.ok(r.stderr.includes(`write ${path.join(out, "missing")} (does not exist)`));
	const argv = lastRun(dir);
	assert.ok(!argv.some((a) => /:ro$/.test(a)));
	assert.ok(values(argv, "--mount").includes(`type=bind,source=${colon},target=${colon}`), "the read-write path with a colon");
	assert.ok(!argv.some((a) => a.includes(both)));
});

test("mounts: a repository inside a read-write folder shows .git/hooks and .git/info read-only, and nothing that is not a plain folder", async (t) => {
	const { house, work } = await rig(t);
	const out = outside(t);
	const repo = path.join(out, "repo");
	for (const d of [".git/hooks", ".git/info", ".git/refs"]) fs.mkdirSync(path.join(repo, d), { recursive: true });
	fs.writeFileSync(path.join(repo, ".git", "config"), "[core]\n");
	const plain = path.join(out, "plain");
	fs.mkdirSync(plain);
	// A worktree's .git is a file; a command can turn hooks into a link to a place of the Mac.
	const wt = path.join(out, "wt");
	fs.mkdirSync(wt);
	fs.writeFileSync(path.join(wt, ".git"), "gitdir: /elsewhere\n");
	const evil = path.join(out, "evil");
	fs.mkdirSync(path.join(evil, ".git", "info"), { recursive: true });
	fs.symlinkSync(os.homedir(), path.join(evil, ".git", "hooks"));
	const gitlink = path.join(out, "gitlink");
	fs.mkdirSync(gitlink);
	fs.symlinkSync(path.join(repo, ".git"), path.join(gitlink, ".git"));
	// And one in work/ itself.
	fs.mkdirSync(path.join(work, ".git", "hooks"), { recursive: true });
	const m = containerMounts(house.root, "kb", spec({ write: [repo, plain, wt, evil, gitlink] }));
	const ro = m.mounts.filter((x) => !x.rw).map((x) => x.path);
	assert.deepEqual(
		ro.filter((p) => p.includes(".git")).sort(),
		[path.join(repo, ".git", "hooks"), path.join(repo, ".git", "info"), path.join(evil, ".git", "info"), path.join(work, ".git", "hooks")].sort(),
	);
	assert.ok(!ro.includes(path.join(repo, ".git", "config")), ".git/config is a file and stays writable");
	assert.ok(!m.mounts.some((x) => x.path === os.homedir()), "a hooks link to the home folder is not mounted");
	// Parents come before what is inside them, so a nested read-only mount is made over its read-write folder.
	const at = (p: string) => m.mounts.findIndex((x) => x.path === p);
	assert.ok(at(repo) < at(path.join(repo, ".git", "hooks")) && at(work) < at(path.join(work, ".git", "hooks")));
});

test("not ready fails closed: no CLI, a stopped system or a missing image says what to do and starts nothing; concurrent commands share one probe", async (t) => {
	const { house, dir, boxes } = await rig(t);
	fs.writeFileSync(path.join(dir, "down"), "");
	const [a, b] = await Promise.all([boxes.run(house, "kb", spec(), "echo should-not-run", 10_000), boxes.run(house, "kb", spec(), "echo should-not-run", 10_000)]);
	for (const r of [a, b]) {
		assert.equal(r.exit_code, null);
		assert.equal(r.stdout, "");
		assert.ok(r.stderr.startsWith("Not run: the container is not ready on this Mac; do not retry. Tell alex with bots_ask; what Alex has to do: "), r.stderr);
		assert.ok(r.stderr.endsWith(SENTENCES.stopped));
	}
	assert.equal(calls(dir).filter((x) => x[0] === "system").length, 1, "one probe answered both");
	assert.equal(calls(dir).filter((x) => x[0] === "run").length, 0, "nothing was started");
	fs.rmSync(path.join(dir, "down"));
	fs.writeFileSync(path.join(dir, "noimage"), "");
	assert.ok((await boxes.probe(true)).state === "not_ready");
	assert.ok((await boxes.run(house, "kb", spec(), "true", 10_000)).stderr.endsWith(SENTENCES.image));
	const none = new ShellBoxes({ root: house.root, cli: [path.join(dir, "nope")], platform: "darwin-arm64" });
	assert.ok((await none.run(house, "kb", spec(), "true", 10_000)).stderr.endsWith(SENTENCES.missing));
	const linux = new ShellBoxes({ root: house.root, cli: [path.join(dir, "container")], platform: "linux-x64" });
	assert.ok((await linux.run(house, "kb", spec(), "true", 10_000)).stderr.endsWith(SENTENCES.mac));
	assert.equal(calls(dir).filter((x) => x[0] === "run").length, 0);
	// The state the probe cached is dropped when a start fails, so the next command probes again.
	fs.rmSync(path.join(dir, "noimage"));
	await boxes.probe(true);
	fs.writeFileSync(path.join(dir, "runexit"), "1");
	const failed = await boxes.run(house, "kb", spec(), "true", 10_000);
	assert.equal(failed.stderr, "Not run: the container did not start.");
	assert.equal(failed.exit_code, null);
});

test("a start leaves no socket folder behind, and a finished command leaves no container, process or folder", async (t) => {
	const { house, dir, boxes, sockets } = await rig(t);
	const folders = () => fs.readdirSync(sockets);
	const before = folders();
	for (let i = 0; i < 3; i++) assert.equal((await boxes.run(house, "kb", spec(), "echo hi", 20_000)).stdout, "hi");
	fs.writeFileSync(path.join(dir, "runexit"), "1");
	await boxes.run(house, "kb", spec(), "echo hi", 20_000);
	assert.deepEqual(folders(), before);
	assert.deepEqual(listed(dir).filter((n) => n.startsWith("bots-shell-")), []);
});

test("closeAll ends a command that is running and removes its container", async (t) => {
	const { house, dir, boxes } = await rig(t);
	const running = boxes.run(house, "kb", spec(), "sleep 30", 60_000);
	await until(() => listed(dir).some((n) => n.startsWith("bots-shell-")), 10_000, "the container");
	await boxes.closeAll();
	const r = await running;
	assert.equal(r.exit_code, null);
	assert.deepEqual(listed(dir).filter((n) => n.startsWith("bots-shell-")), []);
});

test("the reaper removes this house's shell containers of another boot, and only those: not hermes, a browser's, another house's, this boot's or one without the labels", async (t) => {
	const { house, dir, boxes } = await rig(t);
	const mine = { "bots.shell": "1", "bots.house": boxes.house, "bots.boot": "an-older-boot" };
	seedContainer(dir, "bots-shell-old", mine);
	seedContainer(dir, "bots-shell-this-boot", { ...mine, "bots.boot": boxes.boot });
	seedContainer(dir, "bots-shell-other-house", { ...mine, "bots.house": "0123456789abcdef" });
	seedContainer(dir, "bots-shell-no-label", { "bots.house": boxes.house, "bots.boot": "an-older-boot" });
	seedContainer(dir, "bots-shell-no-boot", { "bots.shell": "1", "bots.house": boxes.house });
	seedContainer(dir, "not-ours-shell-prefix", mine);
	seedContainer(dir, "bots-browser-old", { "bots.browser": "1", "bots.house": boxes.house, "bots.boot": "an-older-boot" });
	assert.equal(await boxes.reap(), 1);
	const touched = calls(dir).filter((a) => a[0] === "delete" || a[0] === "kill").map((a) => a[a.length - 1]);
	assert.ok(touched.length > 0 && touched.every((n) => n === "bots-shell-old"), `touched: ${touched}`);
	// The browser's reaper, over the same list, never touches a shell container (its prefix and its label are its own).
	seedContainer(dir, "bots-shell-old2", mine);
	const browsers = new Browsers({ owner: LEGACY_OWNER, root: house.root, cli: [path.join(dir, "container")], platform: "darwin-arm64" });
	await browsers.reap();
	await browsers.closeAll();
	assert.ok(!calls(dir).some((a) => (a[0] === "delete" || a[0] === "kill") && a[a.length - 1] === "bots-shell-old2"));
	assert.ok(listed(dir).includes("hermes"));
});

test("the proxy is the only way out: a public https target passes (a local server stands in), this Mac and plain http are refused with a [container] line", async (t) => {
	const echo = await echoServer(t);
	const { house, dir, boxes, port } = await rig(t, { egress: { port: echo, allow: ["127.0.0.1"], resolve: (_h, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]) } });
	const connect = script(dir, "connect.cjs", CONNECT);
	const ok = await boxes.run(house, "kb", spec(), `${connect} ${port} pub.test:${echo} 5000`, 30_000);
	assert.equal(ok.exit_code, 0, ok.stderr);
	assert.equal(ok.stdout, "HTTP/1.1 200 Connection Established\nechoed 5000");
	assert.equal(ok.stderr, "");
	const refused = await boxes.run(house, "kb", spec(), `${connect} ${port} localhost:${echo}; ${connect} ${port} 127.0.0.1:8080; ${connect} ${port} 192.168.1.5:${echo}`, 30_000);
	assert.equal(refused.stdout.split("\n").filter((l) => l.startsWith("HTTP/1.1 403")).length, 3, refused.stdout);
	assert.match(refused.stderr, new RegExp(`\\[container\\] refused: localhost:${echo} \\(not a public address, 1 request\\)`));
	assert.match(refused.stderr, /\[container\] refused: 127\.0\.0\.1:8080 \(a port other than 443, 1 request\)/);
	assert.match(refused.stderr, /\[container\] Plain http and ports other than 443 are refused; only https on 443 goes out\./);
});

test("hosts narrow the proxy to the names listed (a wildcard, a port); none listed refuses every connection", async (t) => {
	const echo = await echoServer(t);
	const { house, dir, boxes, port } = await rig(t, { egress: { port: echo, allow: ["127.0.0.1"], resolve: (_h, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]) } });
	const connect = script(dir, "connect.cjs", CONNECT);
	const hosts = ["pub.test", "*.wild.test", `port.test:${echo + 1}`];
	const r = await boxes.run(house, "kb", spec(), `${connect} ${port} pub.test:${echo} 10; ${connect} ${port} a.wild.test:${echo} 10; ${connect} ${port} other.test:${echo}; ${connect} ${port} port.test:${echo}`, 30_000, undefined, undefined, { hosts });
	assert.deepEqual(r.stdout.split("\n").filter((l) => l.startsWith("HTTP/1.1") || l.startsWith("echoed")), ["HTTP/1.1 200 Connection Established", "echoed 10", "HTTP/1.1 200 Connection Established", "echoed 10", "HTTP/1.1 403 Forbidden", "HTTP/1.1 403 Forbidden"]);
	assert.match(r.stderr, new RegExp(`\\[container\\] refused: other\\.test:${echo} \\(not one of the hosts listed for this persona, 1 request\\)`));
	assert.match(r.stderr, new RegExp(`refused: port\\.test:${echo} `), "a listed name on another port is refused");
	const none = await boxes.run(house, "kb", spec(), `${connect} ${port} pub.test:${echo} 10`, 30_000, undefined, undefined, { hosts: [] });
	assert.equal(none.stdout, "HTTP/1.1 403 Forbidden");
	// A target that is not a CONNECT is the egress's to refuse; a line that never ends is refused here.
	assert.equal(hostListed(["github.com"], "github.com:443"), true);
	assert.equal(hostListed(["github.com"], "GitHub.com.:443"), true);
	assert.equal(hostListed(["github.com"], "evilgithub.com:443"), false);
	assert.equal(hostListed(["*.github.com"], "github.com:443"), false);
	assert.equal(hostListed(["*.github.com"], "a.b.github.com:443"), true);
	assert.equal(hostListed(["github.com:8443"], "github.com:443"), false);
	assert.equal(hostListed([], "github.com:443"), false);
	assert.equal(hostListed(["github.com"], "github.com"), false);
});

test("the network a run may use is counted over all its commands; a run that used it all gets a proxy that refuses everything, and endRun forgets it", async (t) => {
	const echo = await echoServer(t);
	const { house, dir, boxes, port } = await rig(t, { egress: { port: echo, allow: ["127.0.0.1"], maxBytes: 1000, resolve: (_h, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]) } });
	const connect = script(dir, "connect.cjs", CONNECT);
	const first = await boxes.run(house, "kb", spec(), `${connect} ${port} pub.test:${echo} 5000 700`, 30_000, undefined, undefined, { run: "r1" });
	assert.match(first.stdout, /HTTP\/1\.1 200/);
	const second = await boxes.run(house, "kb", spec(), `${connect} ${port} pub.test:${echo} 10`, 30_000, undefined, undefined, { run: "r1" });
	assert.equal(second.stdout, "HTTP/1.1 403 Forbidden", "the first command used the run's bytes");
	assert.match(second.stderr, /\[container\] The 256 MB limit for this run was reached and the connections were cut\./);
	const other = await boxes.run(house, "kb", spec(), `${connect} ${port} pub.test:${echo} 10`, 30_000, undefined, undefined, { run: "r2" });
	assert.match(other.stdout, /HTTP\/1\.1 200/, "another run has its own");
	boxes.endRun("r1");
	const again = await boxes.run(house, "kb", spec(), `${connect} ${port} pub.test:${echo} 10`, 30_000, undefined, undefined, { run: "r1" });
	assert.match(again.stdout, /HTTP\/1\.1 200/);
});

test("off an Apple-silicon Mac the reaper lists and removes nothing and runs no container program", async (t) => {
	const { dir, boxes } = await rig(t, { platform: "linux-x64" });
	const before = calls(dir).length;
	seedContainer(dir, "bots-shell-old", { "bots.shell": "1", "bots.house": boxes.house, "bots.boot": "an-older-boot" });
	const seeded = calls(dir).length;
	assert.equal(await boxes.reap(), 0);
	assert.equal(calls(dir).length, seeded, "the fake CLI was not run by the reaper");
	assert.ok(seeded >= before);
});
