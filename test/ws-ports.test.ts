// A workspace's shared ports (Workspaces.share, src/port-card.ts) and the owner's settings (src/workspace-settings.ts), against the fake
// CLI: the real workspace guest runs on the host, so "127.0.0.1:port in the guest" is a server this test runs on loopback.
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { test, type TestContext } from "node:test";
import { answerPort, askPort, newPortCardId, readPendingPorts, readPortCard } from "../src/port-card.ts";
import { narrowedHosts } from "../src/workspace.ts";
import { bounds, checkSettings, DEFAULT_SETTINGS, readSettings, REGISTRY_HOSTS, workspaceAction } from "../src/workspace-settings.ts";
import { BackgroundJobs } from "../src/ws-jobs.ts";
import { parsePersona } from "../src/persona.ts";
import { calls } from "./shell-fake.ts";
import { spec, values } from "./shell-rig.ts";
import { wsRig } from "./ws-rig.ts";

/** An HTTP server on loopback that answers with its own text: what a dev server in the workspace stands for. */
async function devServer(t: TestContext, text: string) {
	const s = http.createServer((_req, res) => res.end(text));
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	t.after(() => s.close());
	return (s.address() as net.AddressInfo).port;
}
const get = (url: string) => fetch(url).then((r) => r.text());

test("a shared port carries each connection into the workspace, several at once; unshare and a stop close it", async (t) => {
	const { house, ws } = await wsRig(t);
	await ws.run(house, "kb", spec(), "true", 20_000);
	const port = await devServer(t, "hello from the workspace");
	const hostPort = await ws.share(house, "kb", port);
	assert.notEqual(hostPort, port);
	assert.equal(await ws.share(house, "kb", port), hostPort, "the same port again");
	assert.deepEqual(ws.shares("kb").map((s) => [s.port, s.url]), [[port, `http://127.0.0.1:${hostPort}/`]]);
	assert.deepEqual(await Promise.all(Array.from({ length: 20 }, () => get(`http://127.0.0.1:${hostPort}/`))), Array(20).fill("hello from the workspace"));
	// A port nothing listens on in the guest: the connection ends, nothing hangs.
	const dead = await ws.share(house, "kb", 1);
	await assert.rejects(get(`http://127.0.0.1:${dead}/`));
	assert.equal(ws.unshare("kb", port), true);
	await assert.rejects(get(`http://127.0.0.1:${hostPort}/`));
	assert.equal(ws.unshare("kb", port), false);
	const again = await ws.share(house, "kb", port);
	await ws.stop("kb");
	await assert.rejects(get(`http://127.0.0.1:${again}/`));
	assert.deepEqual(ws.shares("kb"), []);
	await assert.rejects(ws.share(house, "kb", 0), /a port is a whole number/);
});

test("a port card: asked once with a reason, approved it shares the port and tells the persona the address, refused it says so", async (t) => {
	const { house, ws } = await wsRig(t);
	// Its files exist: a share starts the workspace but never makes them.
	await ws.run(house, "kb", spec(), "true", 20_000);
	const port = await devServer(t, "card");
	const env = { house, now: Date.now, log: () => {} };
	const fixed = newPortCardId(Date.now());
	assert.match(askPort(env, fixed, "kb", "run1", 0, "x"), /^Not asked: a port is a whole number/);
	assert.match(askPort(env, fixed, "kb", "run1", port, ""), /^Not asked: say why in one line/);
	assert.match(askPort(env, fixed, "kb", "run1", port, "two\nlines"), /^Not asked: say why in one line/);
	const added: string[] = [];
	assert.match(askPort({ ...env, added: (c) => added.push(c.id) }, fixed, "kb", "run1", port, "the preview of the app"), new RegExp(`^Asked as card ${fixed.id}\\. Nothing is shared yet`));
	assert.equal(askPort(env, fixed, "kb", "run1", port, "the preview of the app").startsWith(`Asked as card ${fixed.id}`), true, "the same call again makes no second card");
	assert.deepEqual(added, [fixed.id]);
	assert.match(askPort(env, newPortCardId(Date.now()), "kb", "run1", port, "again"), /already waiting/);
	const card = readPendingPorts(house)[0];
	const told: string[] = [];
	const answerEnv = { ...env, emit: () => {}, tell: (_p: string, text: string) => told.push(text), share: (p: string, n: number) => ws.share(house, p, n) };
	assert.equal((await answerPort(answerEnv, card.id, "once", { hash: "0".repeat(64) })).status, 409, "not the card the owner saw");
	const ok = await answerPort(answerEnv, card.id, "once", { hash: card.hash });
	assert.equal(ok.status, 200, JSON.stringify(ok));
	const url = (ok.body as { url: string }).url;
	assert.equal(await get(url), "card");
	assert.match(told[0], new RegExp(`approved card ${card.id}: port ${port} of your workspace is at ${url.replace(/\./g, "\\.")} on this Mac`));
	assert.equal(readPortCard(house, card.id)!.done, true);
	assert.equal((await answerPort(answerEnv, card.id, "once", { hash: card.hash })).status, 404, "answered once");
	const other = newPortCardId(Date.now() + 1);
	askPort(env, other, "kb", "run1", 4000, "something else");
	assert.equal((await answerPort(answerEnv, other.id, "reject", { message: "not now" })).status, 200);
	assert.match(told[1], /rejected card .* to share port 4000: not now\.$/);
});

test("settings: defaults, this Mac's bounds, and the owner's action writes them; bad ones, unknown actions and a wrong confirm are refused", async (t) => {
	const { house, ws } = await wsRig(t);
	const b = bounds();
	// The defaults, held to this computer's bounds (a small one, or a container, has fewer CPUs or less memory than they ask).
	const held = { ...DEFAULT_SETTINGS, cpus: Math.min(DEFAULT_SETTINGS.cpus, b.cpus[1]), memory_gb: Math.min(DEFAULT_SETTINGS.memory_gb, b.memory_gb[1]) };
	assert.deepEqual(readSettings(house, "kb"), held);
	assert.deepEqual(checkSettings({ ...held, cpus: b.cpus[1] + 1 }), { error: `cpus must be from 1 to ${b.cpus[1]} on this Mac` });
	assert.deepEqual(checkSettings({ ...held, disk_gb: 2.5 }), { error: "disk_gb must be a whole number" });
	assert.deepEqual(checkSettings({ ...held, registries: "yes" }), { error: "registries must be true or false" });
	assert.deepEqual(checkSettings({ ...held, more: 1 }), { error: "unknown setting more" });
	const p = parsePersona("kb", "---\ndescription: K\nbots:\n  tools: [shell]\n  runs_on: workspace\n---\nx\n");
	const jobs = new BackgroundJobs({ house, workspaces: ws, tell: () => {}, log: () => {}, now: Date.now });
	const env = { house, workspaces: ws, jobs, log: () => {}, name: (id: string) => id };
	const want = { cpus: 2, memory_gb: 1, disk_gb: 5, idle_hours: 0.5, registries: false, web: false };
	assert.equal((await workspaceAction(env, p, "kb", { action: "settings", settings: want })).status, 200);
	assert.deepEqual(readSettings(house, "kb"), want);
	// A page loaded before the web setting existed sends none: the default, the whole public web.
	const { web: _, ...older } = want;
	assert.deepEqual(checkSettings(older), { ok: { ...older, web: true } });
	assert.deepEqual(checkSettings({ ...want, web: "no" }), { error: "web must be true or false" });
	assert.equal((await workspaceAction(env, p, "kb", { action: "settings", settings: { cpus: 0 } })).status, 400);
	assert.equal((await workspaceAction(env, p, "kb", { action: "nope" })).status, 400);
	assert.equal((await workspaceAction(env, undefined, "ghost", { action: "stop" })).status, 404);
	assert.equal((await workspaceAction(env, p, "kb", { action: "delete", confirm: "nope" })).status, 400);
	assert.equal((await workspaceAction(env, p, "kb", { action: "unshare", port: 3000 })).status, 404);
});

test("a workspace made under the owner's settings uses their CPUs, memory and disk", async (t) => {
	const settings = { cpus: 2, memory_gb: 3, disk_gb: 5, idle_hours: 1, registries: true };
	const { house, dir, ws } = await wsRig(t, { settings: () => settings });
	await ws.run(house, "kb", spec(), "true", 10_000);
	const vm = calls(dir).find((a) => a[0] === "run" && a.some((x) => x.endsWith(":/run/s.sock")))!;
	assert.deepEqual([values(vm, "--cpus"), values(vm, "-m")], [["2"], ["3072M"]]);
	const create = calls(dir).find((a) => a[0] === "volume" && a[1] === "create")!;
	assert.deepEqual(values(create, "-s"), ["5G"]);
});

test("with the open web off every command reaches only its listed hosts and the registries, tainted or not; on, an untainted one reaches any public site", async (t) => {
	let web = false;
	const { house, ws } = await wsRig(t, { settings: () => ({ cpus: 2, memory_gb: 1, disk_gb: 5, idle_hours: 1, registries: true, web }), registryHosts: ["registry.npmjs.org"] });
	// A name under .invalid never resolves: the refusal says which rule caught it first.
	const off = await ws.run(house, "kb", spec({ hosts: ["listed.example"] }), "curl -s -o /dev/null https://site.invalid/ || true", 20_000);
	assert.match(off.stderr, /refused: site\.invalid:443 \(not one of the hosts listed for this persona/);
	web = true;
	const on = await ws.run(house, "kb", spec({ hosts: ["listed.example"] }), "curl -s -o /dev/null https://site.invalid/ || true", 20_000);
	assert.doesNotMatch(on.stderr, /not one of the hosts listed/, "not held to the list");
});

test("registries: a narrowed command keeps them unless the owner turned them off; one that is not narrowed is not touched", () => {
	assert.deepEqual(narrowedHosts(["example.com"], true, REGISTRY_HOSTS), ["example.com", ...REGISTRY_HOSTS]);
	assert.deepEqual(narrowedHosts([], true, ["registry.npmjs.org"]), ["registry.npmjs.org"]);
	assert.deepEqual(narrowedHosts(["example.com"], false, REGISTRY_HOSTS), ["example.com"]);
	assert.equal(narrowedHosts(undefined, true, REGISTRY_HOSTS), undefined);
	assert.ok(!REGISTRY_HOSTS.includes("github.com"), "github.com is listed by the persona, not given");
});

test("a port card whose workspace is gone goes stale on Open: nothing is shared or made, the persona is told, the owner hears why", async (t) => {
	const { house, dir, ws } = await wsRig(t);
	const env = { house, now: Date.now, log: () => {} };
	const told: string[] = [];
	let moved = false;
	const answerEnv = { ...env, emit: () => {}, tell: (_p: string, text: string) => told.push(text), share: (p: string, n: number) => ws.share(house, p, n), stale: () => (moved ? "kb no longer works in a workspace of its own" : undefined) };
	// Its files were never made, or deleted on Setup: the share refuses, and no volume is made.
	const a = newPortCardId(Date.now());
	askPort(env, a, "kb", "run1", 3000, "the preview");
	const gone = await answerPort(answerEnv, a.id, "once", { hash: readPortCard(house, a.id)!.card.hash });
	assert.equal(gone.status, 409);
	assert.match((gone.body as { error: string }).error, /^the card went stale and nothing was shared: its workspace's files are gone/);
	assert.equal(calls(dir).filter((c) => c[0] === "volume" && c[1] === "create").length, 0);
	assert.ok(!ws.running("kb"));
	const done = readPortCard(house, a.id)!;
	assert.deepEqual([done.done, done.card.decision], [true, "stale"]);
	assert.match(told[0], new RegExp(`^Card ${a.id} to share port 3000 went stale and nothing was shared: its workspace's files are gone`));
	// Moved off its workspace: refused before anything starts, even with its files there.
	await ws.run(house, "kb", spec(), "true", 20_000);
	await ws.stop("kb");
	moved = true;
	const b = newPortCardId(Date.now() + 1);
	askPort(env, b, "kb", "run1", 3001, "the preview");
	const off = await answerPort(answerEnv, b.id, "once", { hash: readPortCard(house, b.id)!.card.hash });
	assert.match((off.body as { error: string }).error, /kb no longer works in a workspace of its own$/);
	assert.ok(!ws.running("kb"), "not started");
	assert.equal(readPortCard(house, b.id)!.card.decision, "stale");
	// A reject of such a card is still a plain reject.
	const c = newPortCardId(Date.now() + 2);
	askPort(env, c, "kb", "run1", 3002, "the preview");
	assert.equal((await answerPort(answerEnv, c.id, "reject", {})).status, 200);
});
