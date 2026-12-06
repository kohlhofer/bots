// A persona's workspace (src/workspace.ts) against the fake CLI of test/shell-fake.ts: the real workspace guest (src/ws-guest.js) runs on
// the host for the VM's life, so commands really run, at host paths, with the guest's /ws moved to a folder of the test's. No real
// container is started and no network is used but loopback; the real one is test/workspace-real.test.ts, opt-in.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { houseSection } from "../src/prompt.ts";
import { SLOTS } from "../src/workspace.ts";
import { until } from "./helpers.ts";
import { calls, seedContainer } from "./shell-fake.ts";
import { CONNECT, listed, outside, real, script, spec, values } from "./shell-rig.ts";
import { wsRig } from "./ws-rig.ts";
import { LEGACY_OWNER } from "../src/owner.ts";
import type { ConnectionLink } from "../src/tools/shell.ts";

/** The persona's slots that are taken now (private state, read for the waits below instead of a sleep). */
const taken = (ws: unknown, persona = "kb") => ((ws as { live: Map<string, { slots: unknown[] }> }).live.get(persona)?.slots ?? []).filter(Boolean).length;
const runs = (dir: string) => calls(dir).filter((a) => a[0] === "run" && a.some((x) => x.endsWith(":/run/s.sock")));

test("a workspace keeps /ws between commands, in one VM, with its home and temp folder there, each command on its own slot's proxy", async (t) => {
	const { house, dir, ws, root, proxyBase, boxes } = await wsRig(t);
	const a = await ws.run(house, "kb", spec(), 'pwd; echo "$HOME|$TMPDIR|$HTTPS_PROXY|$NPM_CONFIG_PREFIX"; echo kept > f; exit 3', 20_000);
	assert.equal(a.exit_code, 3, JSON.stringify(a));
	assert.deepEqual(a.stdout.split("\n"), [root, `${root}/home|${root}/.tmp|http://127.0.0.1:${proxyBase}|${root}/home/.local`]);
	const b = await ws.run(house, "kb", spec(), "cat f", 20_000);
	assert.equal(b.stdout, "kept");
	assert.equal(runs(dir).length, 1, "one VM for both");
	// Two at once get two slots, so two proxies. Which two depends on when the guest freed the slots of a and b, so only that they differ.
	const [x, y] = await Promise.all([ws.run(house, "kb", spec(), "sleep 0.3; echo $HTTPS_PROXY", 20_000), ws.run(house, "kb", spec(), "sleep 0.3; echo $HTTPS_PROXY", 20_000)]);
	const slots = Array.from({ length: SLOTS }, (_, i) => `http://127.0.0.1:${proxyBase + i}`);
	assert.ok(slots.includes(x.stdout) && slots.includes(y.stdout) && x.stdout !== y.stdout, JSON.stringify([x, y]));
	// The volume is made once, with its cap and labels, and given to the owner by a run that has only CAP_CHOWN and no socket.
	const vol = ws.volumeName("kb");
	assert.equal(vol, `bots-ws-${boxes.house}-kb`);
	const creates = calls(dir).filter((c) => c[0] === "volume" && c[1] === "create");
	assert.equal(creates.length, 1);
	assert.deepEqual(values(creates[0], "-s"), ["20G"]);
	assert.ok(values(creates[0], "--label").includes("bots.persona=kb"));
	const chown = calls(dir).find((c) => c[0] === "run" && c.at(-3) === "chown")!;
	assert.deepEqual([values(chown, "--cap-drop"), values(chown, "--cap-add"), values(chown, "--network"), values(chown, "-v")], [["ALL"], ["CHOWN"], ["none"], [`${vol}:/ws`]]);
	assert.equal(chown.at(-2), `${process.getuid!()}:${process.getgid!()}`);
	// The VM: read-only root, no network, the owner's uid, the caps, the volume at /ws, work/ and the socket, and nothing else of the Mac.
	const argv = runs(dir)[0].slice(0, -1);
	for (const f of ["--no-dns", "--read-only", "--rm"]) assert.ok(argv.includes(f), f);
	assert.deepEqual([values(argv, "--network"), values(argv, "--cap-drop"), values(argv, "--user"), values(argv, "-m"), values(argv, "--cpus")], [["none"], ["ALL"], [`${process.getuid!()}:${process.getgid!()}`], ["8192M"], ["4"]]);
	assert.match(values(argv, "--name")[0], /^bots-ws-[0-9a-z]{26}$/);
	for (const l of ["bots.workspace=1", `bots.house=${boxes.house}`, `bots.boot=${boxes.boot}`, "bots.persona=kb"]) assert.ok(values(argv, "--label").includes(l), l);
	const work = real(path.join(house.root, "work"));
	assert.deepEqual(values(argv, "-v").filter((v) => !v.endsWith(":/run/s.sock")), [`${vol}:/ws`, `${work}:${work}`]);
	assert.deepEqual(values(argv, "--mount"), [], "no listed path and not the persona's folder");
});

test("the installers' folder is shown read-only at /opt/bots/bin, on PATH after what a command installed; without it nothing is mounted", async (t) => {
	const tools = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-wstools-"));
	t.after(() => fs.rmSync(tools, { recursive: true, force: true }));
	const { house, dir, ws, root } = await wsRig(t, { tools: async () => tools });
	const a = await ws.run(house, "kb", spec(), "echo $PATH", 20_000);
	assert.equal(a.stdout.split(":").slice(0, 3).join(":"), `${root}/home/.local/bin:${root}/home/.pixi/bin:/opt/bots/bin`);
	assert.deepEqual(values(runs(dir)[0], "--mount"), [`type=bind,source=${tools},target=/opt/bots/bin,readonly`]);
	const none = await wsRig(t, { tools: async () => undefined });
	assert.equal((await none.ws.run(none.house, "kb", spec(), "true", 20_000)).exit_code, 0, "a workspace starts without them");
	assert.deepEqual(values(runs(none.dir)[0], "--mount"), []);
});

test("a listed write path is not mounted in a workspace", async (t) => {
	const { house, dir, ws } = await wsRig(t);
	const out = outside(t);
	await ws.run(house, "kb", spec({ write: [out], read: [out] }), "true", 20_000);
	const argv = runs(dir)[0];
	assert.ok(!argv.some((a) => a.includes(out)), "the listed folder is not there");
});

test("a timeout kills the command, what it printed comes back, and the next command gets the slot at once", async (t) => {
	const { house, ws, proxyBase } = await wsRig(t);
	// A sleep only this test process runs (the fake guest runs commands on this Mac, where other suites sleep 30 too), counted below.
	const nap = `sleep 30.${process.pid}`;
	const slow = await ws.run(house, "kb", spec(), `echo started; ${nap}`, 800);
	assert.equal(slow.timed_out, true);
	assert.equal(slow.exit_code, null);
	assert.equal(slow.stdout, "started");
	// The guest frees the slot when it has killed the command, well before the host's 10 s fallback.
	await until(() => taken(ws) === 0, 5000, "the slot freed by the guest");
	const next = await ws.run(house, "kb", spec(), "echo $HTTPS_PROXY", 20_000);
	assert.equal(next.stdout, `http://127.0.0.1:${proxyBase}`, "slot 0 again");
	// The killed command's process group is gone: asked until it is, for up to 10 s, since a loaded machine reaps late.
	let left = "";
	for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 250))) {
		left = (await ws.run(house, "kb", spec(), `ps -eo args | grep -c '^${nap}$' || true`, 20_000)).stdout;
		if (left === "0") break;
	}
	assert.equal(left, "0");
});

test("an abort ends the command; more commands than slots are refused with a sentence, not queued", async (t) => {
	const { house, ws, root } = await wsRig(t);
	const ac = new AbortController();
	const p = ws.run(house, "kb", spec(), "sleep 30", 20_000, ac.signal);
	setTimeout(() => ac.abort(), 300);
	assert.equal((await p).exit_code, null);
	// Its slot comes back when the guest says so, a moment after.
	await until(() => taken(ws) === 0, 5000, "the slot freed by the guest");
	// Each holds its slot until the test lets it go.
	const all = Array.from({ length: SLOTS }, () => ws.run(house, "kb", spec(), "while [ ! -f go ]; do sleep 0.05; done; echo ok", 30_000));
	await until(() => taken(ws) === SLOTS, 15_000, "every slot taken");
	const over = await ws.run(house, "kb", spec(), "echo over", 20_000);
	assert.match(over.stderr, /^Not run: 8 commands are already running in this workspace/);
	fs.writeFileSync(path.join(root, "go"), "");
	assert.ok((await Promise.all(all)).every((r) => r.stdout === "ok"));
});

test("a slot whose ports could not both open leaves neither open: the next command in it runs", async (t) => {
	const { house, ws, proxyBase, connBase } = await wsRig(t);
	await ws.run(house, "kb", spec(), "true", 20_000);
	await until(() => taken(ws) === 0, 5000, "the slot freed by the guest");
	// Something else holds slot 0's connections port: its proxy port opens, this one does not.
	const squat = net.createServer();
	await new Promise<void>((r) => squat.listen(connBase, "127.0.0.1", r));
	const refused = await ws.run(house, "kb", spec(), "echo never", 20_000);
	assert.match(refused.stderr, /^Not run: the command's proxy could not listen: .*EADDRINUSE/);
	await new Promise((r) => squat.close(r));
	await until(() => taken(ws) === 0, 5000, "the slot freed by the guest");
	const next = await ws.run(house, "kb", spec(), "echo $HTTPS_PROXY", 20_000);
	assert.equal(next.stdout, `http://127.0.0.1:${proxyBase}`, JSON.stringify(next));
});

test("with no command for the idle time the VM is removed and the volume stays; the next command starts a new VM on the same folder", async (t) => {
	const { house, dir, ws, root } = await wsRig(t, { idleMs: 300 });
	await ws.run(house, "kb", spec(), "echo v > f", 20_000);
	await until(() => !ws.running("kb"), 5000);
	assert.deepEqual(listed(dir).filter((n) => n.startsWith("bots-ws-")), []);
	assert.ok(fs.existsSync(path.join(dir, `v-${ws.volumeName("kb")}`)), "the volume stays");
	assert.equal((await ws.run(house, "kb", spec(), "cat f", 20_000)).stdout, "v");
	assert.equal(runs(dir).length, 2);
	assert.equal(calls(dir).filter((c) => c[0] === "volume" && c[1] === "create").length, 1, "not made again");
	assert.ok(fs.existsSync(path.join(root, "f")));
	// Removing the volume stops the VM first.
	assert.equal(await ws.removeVolume("kb"), true);
	assert.ok(!ws.running("kb"));
	assert.ok(!fs.existsSync(path.join(dir, `v-${ws.volumeName("kb")}`)));
});

test("a stopped VM is running until it is removed, and the next command waits for that, so two VMs never hold the volume", async (t) => {
	const { house, dir, ws } = await wsRig(t);
	await ws.run(house, "kb", spec(), "true", 20_000);
	const first = values(runs(dir)[0], "--name")[0];
	// A container that ignores delete and kill: its removal goes down the whole ladder, many calls long.
	fs.writeFileSync(path.join(dir, "stuck"), "");
	const stopped = ws.stop("kb");
	assert.ok(ws.running("kb"), "still running while it is removed");
	const next = ws.run(house, "kb", spec(), "echo again", 20_000);
	await stopped;
	assert.ok(!ws.running("kb"));
	fs.rmSync(path.join(dir, "stuck"));
	assert.equal((await next).stdout, "again");
	const all = calls(dir);
	const lastRemoval = all.findLastIndex((c) => (c[0] === "delete" || c[0] === "kill") && c.at(-1) === first);
	const second = all.findIndex((c) => c[0] === "run" && c.some((x) => x.endsWith(":/run/s.sock")) && values(c, "--name")[0] !== first);
	assert.ok(lastRemoval >= 0 && second > lastRemoval, `the second VM started after the first was removed (${lastRemoval} < ${second})`);
});

test("the guest exiting ends its commands with a sentence, and the next command starts a new VM", async (t) => {
	const { house, dir, ws } = await wsRig(t);
	const r = await ws.run(house, "kb", spec(), "kill -9 $PPID; sleep 5", 20_000);
	assert.equal(r.exit_code, null);
	assert.match(r.stderr, /The workspace ended while the command ran/);
	await until(() => !ws.running("kb"), 5000);
	assert.equal((await ws.run(house, "kb", spec(), "echo back", 20_000)).stdout, "back");
	assert.equal(runs(dir).length, 2);
});

test("each command's connections go to its own egress: a refusal is in that command's footer, a run's host list holds for its command alone", async (t) => {
	const { house, ws, dir } = await wsRig(t);
	const c = script(dir, "connect.js", CONNECT);
	const [open, narrow] = await Promise.all([
		ws.run(house, "kb", spec(), `${c} $(echo $HTTPS_PROXY | sed 's/.*://') localhost:443`, 20_000),
		ws.run(house, "kb", spec({ hosts: ["listed.test"] }), `sleep 0.2; ${c} $(echo $HTTPS_PROXY | sed 's/.*://') other.test:443`, 20_000, undefined, undefined, { hosts: ["listed.test"] }),
	]);
	assert.match(open.stderr, /\[container\] refused: localhost:443 \(not a public address, 1 request\)/, open.stderr);
	assert.doesNotMatch(open.stderr, /other\.test/);
	assert.match(narrow.stderr, /\[container\] refused: other\.test:443 \(not one of the hosts listed for this persona, 1 request\)/, narrow.stderr);
	assert.doesNotMatch(narrow.stderr, /localhost/);
});

test("reap removes this house's workspace VMs of another boot, never a shell container, another house's, hermes or a volume", async (t) => {
	const { dir, ws, boxes } = await wsRig(t);
	seedContainer(dir, "bots-ws-old", { "bots.workspace": "1", "bots.house": boxes.house, "bots.boot": "other" });
	seedContainer(dir, "bots-ws-mine", { "bots.workspace": "1", "bots.house": boxes.house, "bots.boot": boxes.boot });
	seedContainer(dir, "bots-ws-theirs", { "bots.workspace": "1", "bots.house": "another", "bots.boot": "other" });
	seedContainer(dir, "bots-shell-old", { "bots.shell": "1", "bots.house": boxes.house, "bots.boot": "other" });
	fs.writeFileSync(path.join(dir, "v-keep"), "");
	assert.equal(await ws.reap(), 1);
	assert.deepEqual(listed(dir).sort(), ["bots-shell-old", "bots-ws-mine", "bots-ws-theirs", "hermes"]);
	assert.ok(fs.existsSync(path.join(dir, "v-keep")));
});

test("the prompt tells a workspace persona where its files stay and what it cannot install", () => {
	const text = houseSection(LEGACY_OWNER, ["shell"], 2000, undefined, "fresh", spec(), [], "workspace");
	assert.match(text, /shell runs commands in your own workspace: .* whose folder \/ws stays between commands and runs \(its size, CPUs and memory are Alex's to set\)\./);
	assert.match(text, /apt-get does not work/);
	assert.match(text, /For Python use uv .* use pixi global install <name>, from conda-forge/);
	assert.match(text, /up to 8 run at once\./);
	assert.match(text, /background: true/);
	assert.match(text, /share_port: <its port>/);
	assert.match(text, /the package registries \(npm, PyPI, crates\.io and the like\)/);
	assert.doesNotMatch(text, /throwaway/);
	assert.match(text, /It reaches any public https site through a proxy/);
	const off = houseSection(LEGACY_OWNER, ["shell"], 2000, undefined, "fresh", spec(), [], "workspace", {}, {}, { web: false });
	assert.match(off, /It reaches only the sites listed for it and the package registries \(Alex turned the open web off for this workspace\), through a proxy;/);
	void os;
});

test("a workspace command gets the persona's secrets in its environment, masked in what comes back, and reaches only its listed hosts and the registries", async (t) => {
	const secrets = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-wsec-"));
	fs.writeFileSync(path.join(secrets, "KB_TOKEN"), "tok-1234567890", { mode: 0o600 });
	process.env.BOTS_TEST_SECRETS_DIR = secrets;
	t.after(() => (delete process.env.BOTS_TEST_SECRETS_DIR, fs.rmSync(secrets, { recursive: true, force: true })));
	const { house, dir, ws } = await wsRig(t, { registryHosts: ["registry.npmjs.org"] });
	const r = await ws.run(house, "kb", spec({ secrets: ["KB_TOKEN"] }), 'echo "$KB_TOKEN"; curl -s -o /dev/null https://example.com || true', 20_000);
	assert.equal(r.stdout, "[secret KB_TOKEN]", JSON.stringify(r));
	assert.match(r.stderr, /refused: example\.com:443 \(not one of the hosts listed for this persona/);
	assert.ok(!JSON.stringify(calls(dir)).includes("tok-1234567890"), "never in the container tool's argv");
	const plain = await ws.run(house, "kb", spec(), 'echo "${KB_TOKEN:-none}"', 20_000);
	assert.equal(plain.stdout, "none", "a command of a spec without it does not get it");
});

/** A link whose connection is read when the test says, and whose proxy start may fail: a command holds its slot across those awaits. */
function slowLink(failStart = false) {
	let go!: () => void;
	const ready = new Promise<void>((r) => (go = r));
	const link = {
		broker: { prepare: () => ready, redact: (_n: string, t: string) => t, get: () => undefined },
		proxy: { start: async () => (failStart ? Promise.reject(new Error("the proxy did not start")) : "127.0.0.1:1"), mint: () => ({ token: "tok", served: () => false, revoke: () => {} }) },
	} as unknown as ConnectionLink;
	return { link, go };
}

test("a command still reading its connections holds its slot: another command gets the next one, and ending meanwhile arms no idle stop", async (t) => {
	const { house, ws, proxyBase } = await wsRig(t, { idleMs: 400 });
	await ws.run(house, "kb", spec(), "true", 20_000);
	await until(() => taken(ws) === 0, 5000, "the slot freed by the guest");
	const { link, go } = slowLink();
	const a = ws.run(house, "kb", spec({ connections: ["repo"] }), "echo $HTTPS_PROXY", 20_000, undefined, link);
	await new Promise((r) => setImmediate(r));
	const b = await ws.run(house, "kb", spec(), "echo $HTTPS_PROXY", 20_000);
	assert.equal(b.stdout, `http://127.0.0.1:${proxyBase + 1}`, "not the slot the first one claimed");
	await until(() => taken(ws) === 0, 5000, "b's slot freed by the guest");
	// Past the idle time with a slot still claimed: the VM stays.
	await new Promise((r) => setTimeout(r, 800));
	assert.ok(ws.running("kb"), "no idle stop while a command holds a claim");
	go();
	assert.equal((await a).stdout, `http://127.0.0.1:${proxyBase}`);
	await until(() => !ws.running("kb"), 5000, "idle once both are done");
});

test("a command that fails before it fills its slot gives the slot back, and the VM still idles out", async (t) => {
	const { house, ws, proxyBase } = await wsRig(t, { idleMs: 300 });
	const { link, go } = slowLink(true);
	go();
	const r = await ws.run(house, "kb", spec({ connections: ["repo"] }), "true", 20_000, undefined, link);
	assert.match(r.stderr, /^Not run: the workspace did not start/);
	assert.equal((ws as unknown as { live: Map<string, { claimed: Set<number> }> }).live.get("kb")?.claimed.size, 0, "the claim is given back");
	await until(() => !ws.running("kb"), 5000, "idle with no command");
	assert.equal((await ws.run(house, "kb", spec(), "echo $HTTPS_PROXY", 20_000)).stdout, `http://127.0.0.1:${proxyBase}`, "slot 0 is free");
});

test("a VM started for a shared port alone idles out; a share never makes a volume that is gone", async (t) => {
	const { house, dir, ws } = await wsRig(t, { idleMs: 300 });
	await assert.rejects(ws.share(house, "kb", 3000), (e: Error & { stale?: boolean }) => e.stale === true && /files are gone/.test(e.message));
	assert.equal(calls(dir).filter((c) => c[0] === "volume" && c[1] === "create").length, 0, "no volume made");
	await ws.run(house, "kb", spec(), "true", 20_000);
	await until(() => !ws.running("kb"), 5000, "idle after the command");
	await ws.share(house, "kb", 3000);
	assert.ok(ws.running("kb"), "started for the port");
	await until(() => !ws.running("kb"), 5000, "idle with only a shared port");
	assert.deepEqual(ws.shares("kb"), []);
});
