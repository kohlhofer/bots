// The container shell against Apple's real `container` tool. Opt-in, never in `npm test` by default: BOTS_TEST_CONTAINER=1 node --test test/shell-container-real.test.ts
// It starts real containers of the image the browser pulled (each labelled bots.shell=1 and named bots-shell-*, each removed when its
// command ends) and uses no network but loopback: a local fixture or a refusal, never a public site. Nothing else on the Mac is touched.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CLI_PATHS } from "../src/browser.ts";
import { ShellBoxes } from "../src/shell-container.ts";
import { bigSite, GUEST_CLIENT } from "./big-site.ts";
import { makeHouse, persona } from "./helpers.ts";
import { outside, spec } from "./shell-rig.ts";

const on = process.env.BOTS_TEST_CONTAINER === "1";
const skip = !on && "set BOTS_TEST_CONTAINER=1 to run the container shell against a real container";
const cli = () => CLI_PATHS.find((p) => fs.existsSync(p))!;
/** The names of the shell containers there are now: only names, only ours. */
const ours = (): string[] => {
	const list = JSON.parse(execFileSync(cli(), ["ls", "-a", "--format", "json"], { encoding: "utf8", timeout: 20_000 })) as { configuration: { id: string } }[];
	return list.map((c) => c.configuration.id).filter((n) => n.startsWith("bots-shell-"));
};
const rig = () => {
	const house = makeHouse({ kb: persona("K.", "  tools: [shell]\n") });
	return { house, boxes: new ShellBoxes({ root: house.root, log: (l) => process.env.BOTS_TEST_VERBOSE && console.log(l) }) };
};
/** A node script, run in the guest by the image's own node. */
const node = (js: string) => `node -e ${JSON.stringify(js)}`;

test("real container: a command runs and returns stdout, stderr and its exit code; work/ is writable and a read path is not", { skip }, async (t) => {
	const { house, boxes } = rig();
	t.after(() => boxes.closeAll());
	const before = ours();
	const read = outside(t);
	const write = outside(t);
	fs.writeFileSync(path.join(read, "f"), "readable\n");
	const t0 = Date.now();
	const r = await boxes.run(house, "kb", spec({ read: [read], write: [write] }), `pwd; echo out; echo err >&2; cat ${JSON.stringify(path.join(read, "f"))}; echo w > work-file; echo w > ${JSON.stringify(path.join(write, "w"))}; if echo x > ${JSON.stringify(path.join(read, "nope"))} 2>/dev/null; then echo READ-WRITABLE; else echo read-only; fi; exit 3`, 120_000);
	console.log(`first command took ${Date.now() - t0} ms`);
	assert.equal(r.exit_code, 3, JSON.stringify(r));
	assert.equal(r.stderr.split("\n")[0], "err");
	assert.deepEqual(r.stdout.split("\n").slice(1), ["out", "readable", "read-only"]);
	assert.equal(fs.readFileSync(path.join(house.root, "work", "work-file"), "utf8"), "w\n", "work/ is written, seen on the Mac");
	assert.equal(fs.readFileSync(path.join(write, "w"), "utf8"), "w\n");
	assert.ok(!fs.existsSync(path.join(read, "nope")));
	assert.deepEqual(ours(), before, "the container is gone");
});

test("real container: a symlink to a Mac path outside the mounts is dead, and the guest has no interface but loopback", { skip }, async (t) => {
	const { house, boxes } = rig();
	t.after(() => boxes.closeAll());
	const secret = outside(t);
	fs.writeFileSync(path.join(secret, "s"), "on the mac\n");
	fs.symlinkSync(path.join(secret, "s"), path.join(house.root, "work", "link"));
	const r = await boxes.run(house, "kb", spec(), `cat link 2>&1; ls /sys/class/net; cat ${JSON.stringify(path.join(secret, "s"))} 2>&1`, 120_000);
	assert.ok(!r.stdout.includes("on the mac"), r.stdout);
	assert.match(r.stdout, /No such file or directory/);
	assert.deepEqual(r.stdout.split("\n").filter((l) => /^(lo|eth\d*|en\w*|ens\w*)$/.test(l)), ["lo"], "only loopback");
});

test("real container: a CONNECT to loopback and to this Mac's LAN address is refused by the proxy, and a direct connection has no route", { skip }, async (t) => {
	const { house, boxes } = rig();
	t.after(() => boxes.closeAll());
	const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
	const connect = (target: string) =>
		node(`const s=require("net").connect(3128,"127.0.0.1");let h="";s.on("data",d=>{h+=d;if(h.includes("\\r\\n")){console.log(h.split("\\r\\n")[0]);s.destroy()}});s.on("close",()=>process.exit(0));s.on("error",e=>{console.log("error "+e.code);process.exit(0)});s.write("CONNECT ${target} HTTP/1.1\\r\\nHost: ${target}\\r\\n\\r\\n")`);
	// A direct connect to a TEST-NET address (never routed, never a public host): no route at all.
	const direct = node(`const s=require("net").connect({host:"192.0.2.1",port:443});s.setTimeout(3000,()=>{console.log("direct timeout");process.exit(0)});s.on("connect",()=>{console.log("direct CONNECTED");process.exit(0)});s.on("error",e=>{console.log("direct "+e.code);process.exit(0)})`);
	const r = await boxes.run(house, "kb", spec(), `${connect("127.0.0.1:443")}; ${connect("localhost:443")}; ${lan ? connect(`${lan}:443`) : "true"}; ${direct}`, 120_000);
	const lines = r.stdout.split("\n");
	assert.equal(lines.filter((l) => l.startsWith("HTTP/1.1 403")).length, lan ? 3 : 2, r.stdout);
	assert.ok(!r.stdout.includes("CONNECTED"));
	assert.match(lines.at(-1)!, /^direct (ENETUNREACH|EHOSTUNREACH|timeout)$/);
	assert.match(r.stderr, /\[container\] refused: 127\.0\.0\.1:443 \(not a public address/);
});

test("real container: a command that changes .git/config or makes .envrc in a listed write folder is reported and left as written, and .git/hooks is read-only", { skip }, async (t) => {
	const { house, boxes } = rig();
	t.after(() => boxes.closeAll());
	const dir = outside(t);
	fs.mkdirSync(path.join(dir, ".git", "hooks"), { recursive: true });
	fs.writeFileSync(path.join(dir, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
	const r = await boxes.run(house, "kb", spec({ write: [dir] }), `cd ${JSON.stringify(dir)} && printf '[core]\\n\\thooksPath = /tmp/x\\n' >> .git/config; echo 'run' > .envrc; if echo '#!/bin/sh' > .git/hooks/pre-commit 2>/dev/null; then echo HOOK-WRITABLE; else echo hooks-read-only; fi`, 120_000);
	assert.equal(r.exit_code, 0, JSON.stringify(r));
	assert.equal(r.stdout, "hooks-read-only");
	assert.ok(fs.readFileSync(path.join(dir, ".git", "config"), "utf8").includes("hooksPath"), "left as the command wrote it");
	assert.equal(fs.readFileSync(path.join(dir, ".envrc"), "utf8"), "run\n");
	assert.ok(!fs.existsSync(path.join(dir, ".git", "hooks", "pre-commit")));
	assert.ok(r.stderr.includes(`[sandbox] ${path.join(dir, ".git", "config")} was changed by this command. Your Mac's tools obey that file; Alex has been told.`), r.stderr);
	assert.ok(r.stderr.includes(`[sandbox] ${path.join(dir, ".envrc")} was changed by this command.`), r.stderr);
});

test("real container: 50 MB of stdout does not hang and is kept to 4 MB", { skip }, async (t) => {
	const { house, boxes } = rig();
	t.after(() => boxes.closeAll());
	const t0 = Date.now();
	const r = await boxes.run(house, "kb", spec(), "head -c 52428800 /dev/zero | tr '\\0' a; echo done >&2", 180_000);
	console.log(`50 MB took ${Date.now() - t0} ms`);
	assert.equal(r.exit_code, 0, r.stderr.slice(0, 300));
	assert.equal(r.stdout.length, 4 * 1024 * 1024);
	assert.match(r.stderr, /\[container\] stdout was cut at 4 MB; 48234496 more bytes were dropped\./);
});

test("real container: a timeout removes the container, and 20 commands in a row leave none", { skip }, async (t) => {
	const { house, boxes } = rig();
	t.after(() => boxes.closeAll());
	const before = ours();
	const r = await boxes.run(house, "kb", spec(), "sleep 120", 4000);
	assert.deepEqual([r.exit_code, r.timed_out], [null, true]);
	assert.deepEqual(ours(), before, "removed at the timeout");
	const times: number[] = [];
	for (let i = 0; i < 20; i++) {
		const t0 = Date.now();
		const x = await boxes.run(house, "kb", spec(), `echo ${i}`, 60_000);
		times.push(Date.now() - t0);
		assert.equal(x.stdout, String(i), JSON.stringify(x));
	}
	times.sort((a, b) => a - b);
	console.log(`20 commands: p50 ${times[10]} ms, p95 ${times[18]} ms, max ${times[19]} ms`);
	assert.deepEqual(ours(), before, "no container is left");
});

test("real container: bodies of 1 MB and 8 MB from a local https site arrive whole through the proxy (the egress's tunnel once dropped the tail)", { skip, timeout: 240_000 }, async (t) => {
	const dir = outside(t);
	const { site, port } = await bigSite(dir);
	t.after(() => site.close());
	fs.writeFileSync(path.join(dir, "client.js"), GUEST_CLIENT);
	const house = makeHouse({ kb: persona("K.", "  tools: [shell]\n") });
	const boxes = new ShellBoxes({ root: house.root, egress: { port, allow: ["127.0.0.1"], resolve: (_h: string, _o: unknown, cb: (e: null, a: { address: string; family: number }[]) => void) => cb(null, [{ address: "127.0.0.1", family: 4 }]) } as never });
	t.after(() => boxes.closeAll());
	const r = await boxes.run(house, "kb", spec({ read: [dir] }), `CA=${path.join(dir, "c.pem")} node ${path.join(dir, "client.js")} 3128 ${port} 1000000 8000000`, 120_000);
	assert.equal(r.exit_code, 0, JSON.stringify(r));
	assert.deepEqual(r.stdout.split("\n"), ["1000000 1000000 END", "8000000 8000000 END"]);
});
