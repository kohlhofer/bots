// The path a change takes into bots.yaml (src/config-apply.ts) and what a start does with a file the Settings page wrote (src/up.ts): the candidate
// is the only thing a save touches, the apply keeps the previous file and leaves a marker, a config or plugin error on a counted start puts the
// previous file back, and an error that is not about the config (a held lock, a port in use) never does.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ABSENT, applyCandidate, beginStart, countStart, currentSha, readCandidate, readMarker, readReverted, revertToPrevious, settle, writeCandidate } from "../src/config-apply.ts";
import { startUp, type UpOpts } from "../src/up.ts";
import { memoryStore } from "../src/keychain.ts";
import { delivered, makeHouse, until, NO_VOICE } from "./helpers.ts";
import { sha256 } from "../src/text.ts";

const F0 = "# the house\nconcurrency: 1  # runs at once\nhop_limit: 4\n";
const F1 = "# the house\nconcurrency: 2  # runs at once\nhop_limit: 4\n";
const AT = new Date("2026-11-22T10:00:00Z");
const ok = { validate: () => undefined, check: async () => undefined, now: () => AT };

const freePort = () =>
	new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});
const yamlOf = (root: string) => fs.readFileSync(path.join(root, "bots.yaml"), "utf8");
const exists = (root: string, name: string) => fs.existsSync(path.join(root, name));

/** What apply leaves behind: the previous file, the new one and a marker for it. */
function written(root: string, previous: string, current: string, starts = 0) {
	fs.writeFileSync(path.join(root, "bots.yaml.previous"), previous);
	fs.writeFileSync(path.join(root, "bots.yaml"), current);
	fs.writeFileSync(path.join(root, "runs", "settings-marker.json"), JSON.stringify({ written_sha: sha256(current), previous_sha: sha256(previous), at: AT.toISOString(), starts }));
}

test("a candidate is staged beside bots.yaml and bots.yaml is untouched until apply", () => {
	const h = makeHouse({}, F0);
	writeCandidate(h.root, F1, sha256(F0), ["concurrency"], AT.toISOString());
	assert.equal(yamlOf(h.root), F0);
	const c = readCandidate(h.root)!;
	assert.equal(c.text, F1);
	assert.equal(c.base_sha, sha256(F0));
	// Half a write (the text without its record, or a text that does not match it) reads as nothing staged.
	fs.writeFileSync(path.join(h.root, "runs", "settings-candidate.yaml"), "concurrency: 9\n");
	assert.equal(readCandidate(h.root), undefined);
});

test("apply keeps the previous file, leaves a marker, writes the candidate byte for byte and clears the staging", async () => {
	const h = makeHouse({}, F0);
	fs.chmodSync(path.join(h.root, "bots.yaml"), 0o640);
	writeCandidate(h.root, F1, sha256(F0), ["concurrency"], AT.toISOString());
	const r = await applyCandidate(h.root, ok);
	assert.equal(r.ok, true);
	assert.equal(yamlOf(h.root), F1);
	assert.equal(fs.readFileSync(path.join(h.root, "bots.yaml.previous"), "utf8"), F0);
	assert.equal(fs.statSync(path.join(h.root, "bots.yaml")).mode & 0o777, 0o640, "the mode is kept");
	assert.deepEqual(readMarker(h.root), { written_sha: sha256(F1), previous_sha: sha256(F0), at: AT.toISOString(), starts: 0 });
	assert.equal(readCandidate(h.root), undefined);
});

test("apply refuses when bots.yaml was edited by hand since the candidate was made, and writes nothing", async () => {
	const h = makeHouse({}, F0);
	writeCandidate(h.root, F1, sha256(F0), [], AT.toISOString());
	fs.writeFileSync(path.join(h.root, "bots.yaml"), F0 + "tasks_daily: 5\n");
	const r = await applyCandidate(h.root, ok);
	assert.equal(r.ok, false);
	assert.equal(!r.ok && r.status, 409);
	assert.equal(!r.ok && r.stale, true);
	assert.equal(yamlOf(h.root), F0 + "tasks_daily: 5\n");
	assert.equal(exists(h.root, "bots.yaml.previous"), false);
	assert.equal(readMarker(h.root), undefined);
	assert.ok(readCandidate(h.root), "the staged edits stay, so the page can offer to discard them");
});

test("a candidate that fails validation never touches bots.yaml, the previous file or the marker", async () => {
	const h = makeHouse({}, F0);
	writeCandidate(h.root, F1, sha256(F0), [], AT.toISOString());
	const r = await applyCandidate(h.root, { ...ok, validate: () => "concurrency must be at least 1" });
	assert.equal(!r.ok && r.status, 422);
	assert.match(!r.ok ? r.error : "", /would not start: concurrency must be at least 1\. Nothing was written/);
	assert.equal(yamlOf(h.root), F0);
	assert.equal(exists(h.root, "bots.yaml.previous"), false);
	assert.equal(readMarker(h.root), undefined);
});

test("a plugins check that fails after the write puts the previous file back, clears the marker and keeps the candidate staged", async () => {
	const h = makeHouse({}, F0);
	writeCandidate(h.root, F1, sha256(F0), [], AT.toISOString());
	const r = await applyCandidate(h.root, { ...ok, check: async () => "moon: failed (boom)" });
	assert.equal(!r.ok && r.status, 422);
	assert.match(!r.ok ? r.error : "", /moon: failed \(boom\)\. bots\.yaml is as it was/);
	assert.equal(yamlOf(h.root), F0);
	assert.equal(readMarker(h.root), undefined);
	assert.ok(readCandidate(h.root));
	// A check that throws is a failure too.
	const t = await applyCandidate(h.root, { ...ok, check: async () => { throw new Error("spawn failed"); } });
	assert.equal(!t.ok && t.status, 422);
	assert.equal(yamlOf(h.root), F0);
});

test("a bots.yaml that is a link, or not UTF-8, is not written through", async () => {
	const h = makeHouse({}, F0);
	const real = path.join(h.root, "elsewhere.yaml");
	fs.renameSync(path.join(h.root, "bots.yaml"), real);
	fs.symlinkSync(real, path.join(h.root, "bots.yaml"));
	writeCandidate(h.root, F1, "unreadable", [], AT.toISOString());
	const r = await applyCandidate(h.root, ok);
	assert.equal(!r.ok && r.status, 409);
	assert.match(!r.ok ? r.error : "", /link/);
	assert.equal(fs.readFileSync(real, "utf8"), F0);
	fs.rmSync(path.join(h.root, "bots.yaml"));
	fs.writeFileSync(path.join(h.root, "bots.yaml"), Buffer.from([0xff, 0xfe, 0x41]));
	const bad = await applyCandidate(h.root, ok);
	assert.equal(bad.ok, false);
	assert.match(!bad.ok ? bad.error : "", /not UTF-8/);
	assert.equal(currentSha(h.root), "unreadable");
});

test("a house with no bots.yaml: apply creates it, and a revert removes it again", async () => {
	const h = makeHouse({}, "");
	fs.rmSync(path.join(h.root, "bots.yaml"));
	writeCandidate(h.root, F1, ABSENT, [], AT.toISOString());
	assert.equal((await applyCandidate(h.root, ok)).ok, true);
	assert.equal(yamlOf(h.root), F1);
	assert.equal(readMarker(h.root)?.previous_sha, ABSENT);
	assert.equal(revertToPrevious(h.root, "x", AT), true);
	assert.equal(exists(h.root, "bots.yaml"), false);
	assert.equal(fs.readFileSync(path.join(h.root, "bots.yaml.rejected"), "utf8"), F1);
});

test("marker lifecycle: each start of the written file is counted, the third is a revert, a hand edit clears it, and the minute of uptime settles it", () => {
	const h = makeHouse({}, F1);
	written(h.root, F0, F1);
	assert.deepEqual(beginStart(h.root), { action: "none" }, "looking does not count");
	assert.equal(readMarker(h.root)?.starts, 0);
	assert.equal(countStart(h.root), 1);
	assert.equal(countStart(h.root), 2);
	const third = beginStart(h.root);
	assert.equal(third.action, "revert");
	assert.match(third.action === "revert" ? third.why : "", /2 times/);
	// Settling clears a marker for this file and leaves one for another.
	assert.equal(settle(h.root), true);
	assert.equal(readMarker(h.root), undefined);
	assert.equal(settle(h.root), false);
	written(h.root, F0, F1, 1);
	fs.writeFileSync(path.join(h.root, "bots.yaml"), F1 + "# by hand\n");
	assert.equal(settle(h.root), false);
	assert.ok(readMarker(h.root));
	assert.equal(countStart(h.root), 0, "a marker for another file is not counted");
	assert.deepEqual(beginStart(h.root), { action: "none" });
	assert.equal(readMarker(h.root), undefined, "a marker for a file that is gone is removed");
});

test("revert does nothing when the file was edited by hand, or the previous file is not the one the marker names", () => {
	const h = makeHouse({}, F1);
	written(h.root, F0, F1);
	fs.writeFileSync(path.join(h.root, "bots.yaml.previous"), F0 + "# tampered\n");
	assert.equal(revertToPrevious(h.root, "x", AT), false);
	assert.equal(yamlOf(h.root), F1);
	fs.writeFileSync(path.join(h.root, "bots.yaml.previous"), F0);
	fs.writeFileSync(path.join(h.root, "bots.yaml"), F1 + "# by hand\n");
	assert.equal(revertToPrevious(h.root, "x", AT), false);
	assert.equal(yamlOf(h.root), F1 + "# by hand\n");
});

async function up(root: string, extra: { port?: number; settleMs?: number; supervisor?: UpOpts["supervisor"] } = {}) {
	const port = extra.port ?? (await freePort());
	const exits: number[] = [];
	const s = await startUp(root, { supervisor: extra.supervisor ?? (() => ({ state: "none" })), env: { HOME: fs.mkdtempSync(path.join(os.tmpdir(), "pibots-up-home-")), BOTS_PORT: String(port) }, token: "t".repeat(64), settleMs: extra.settleMs ?? 60_000, runtime: { mcp: { config: { file: "(test)", servers: new Map(), skipped: [] } }, connections: { config: { file: "(test)", connections: new Map(), invalid: new Map() }, secrets: memoryStore() }, browser: { cli: [] }, container: { cli: [] }, host: { os: "darwin", arch: "arm64" } } }, (c) => exits.push(c));
	return { s, exits, port };
}

test("a start that fails on a plugin in a file the page wrote puts the previous file back, keeps the failed one and starts on the previous", async () => {
	const h = makeHouse({}, "");
	const bad = F1 + "plugins:\n  - /nonexistent/plugin\n";
	written(h.root, F0, bad);
	const { s } = await up(h.root);
	try {
		assert.equal(yamlOf(h.root), F0);
		assert.equal(s.config.concurrency, 1, "it runs on the previous file");
		assert.equal(fs.readFileSync(path.join(h.root, "bots.yaml.rejected"), "utf8"), bad);
		assert.equal(readMarker(h.root), undefined);
		assert.match(readReverted(h.root)!.why, /did not load: \/nonexistent\/plugin/);
		assert.ok(s.reverted);
		await until(() => delivered(h, h.owner.id).some((m) => /did not start: .*did not load/.test(m.body)), 5000, "the notice");
		assert.ok(delivered(h, h.owner.id).some((m) => /bots\.yaml\.rejected/.test(m.body)));
	} finally {
		await s.stop("test");
	}
});

test("a start that fails on a config error in a file the page wrote is reverted; the same error in a file nobody wrote through the page is not", async () => {
	const h = makeHouse({}, "");
	written(h.root, F0, "concurrency: 0\n");
	const { s } = await up(h.root);
	try {
		assert.equal(s.config.concurrency, 1);
		assert.match(readReverted(h.root)!.why, /concurrency must be at least 1/);
	} finally {
		await s.stop("test");
	}
	const own = makeHouse({}, "concurrency: 0\n");
	await assert.rejects(up(own.root), /concurrency must be at least 1/);
	assert.equal(yamlOf(own.root), "concurrency: 0\n");
	assert.equal(exists(own.root, "bots.yaml.rejected"), false);
});

test("a file started twice without settling is put back before it is read a third time, even when it is a good file", async () => {
	const h = makeHouse({}, "");
	written(h.root, F0, F1, 2);
	const { s } = await up(h.root);
	try {
		assert.equal(yamlOf(h.root), F0);
		assert.equal(s.config.concurrency, 1);
		assert.match(readReverted(h.root)!.why, /2 times/);
	} finally {
		await s.stop("test");
	}
});

test("a second apply before the first was started keeps the file bots last started with as the previous one, and a failed one puts the first back with its marker", async () => {
	const h = makeHouse({}, F0);
	const F2 = F1.replace("hop_limit: 4", "hop_limit: 6");
	writeCandidate(h.root, F1, sha256(F0), [], AT.toISOString());
	assert.equal((await applyCandidate(h.root, ok)).ok, true);
	writeCandidate(h.root, F2, sha256(F1), [], AT.toISOString());
	const second = await applyCandidate(h.root, ok);
	assert.equal(second.ok && second.previous_sha, sha256(F0));
	assert.equal(fs.readFileSync(path.join(h.root, "bots.yaml.previous"), "utf8"), F0, "F1 never started, so it is not the file to go back to");
	assert.deepEqual(readMarker(h.root), { written_sha: sha256(F2), previous_sha: sha256(F0), at: AT.toISOString(), starts: 0 });
	// A third that fails its plugins check goes back to F2, and F2's marker is still there.
	writeCandidate(h.root, F1 + "# x\n", sha256(F2), [], AT.toISOString());
	assert.equal((await applyCandidate(h.root, { ...ok, check: async () => "boom" })).ok, false);
	assert.equal(yamlOf(h.root), F2);
	assert.equal(readMarker(h.root)?.written_sha, sha256(F2));
	assert.equal(readMarker(h.root)?.previous_sha, sha256(F0));
	assert.equal(revertToPrevious(h.root, "x", AT), true);
	assert.equal(yamlOf(h.root), F0);
});

test("a house folder problem is not a config error, so it reverts nothing", async () => {
	const h = makeHouse({}, "");
	fs.mkdirSync(path.join(h.root, "owner", "inbox"), { recursive: true });
	written(h.root, F0, F1);
	await assert.rejects(up(h.root), /has alex\/ and owner\//);
	assert.equal(yamlOf(h.root), F1);
	assert.equal(exists(h.root, "bots.yaml.rejected"), false);
	assert.equal(readReverted(h.root), undefined);
});

test("a shutdown that hangs ends the process anyway, with the status it was asked for", async () => {
	const h = makeHouse({}, F0);
	const exits: number[] = [];
	const s = await startUp(h.root, { env: { HOME: fs.mkdtempSync(path.join(os.tmpdir(), "pibots-up-home-")), BOTS_PORT: String(await freePort()) }, token: "t".repeat(64), hardExitMs: 120, runtime: { mcp: { config: { file: "(test)", servers: new Map(), skipped: [] } }, connections: { config: { file: "(test)", connections: new Map(), invalid: new Map() }, secrets: memoryStore() }, browser: { cli: [] }, container: { cli: [] }, host: { os: "darwin", arch: "arm64" } } }, (c) => exits.push(c));
	const close = s.web.close.bind(s.web);
	s.web.close = () => new Promise<void>(() => {});
	void s.stop("test", 75);
	await until(() => exits.length === 1, 3000, "the hard exit");
	assert.deepEqual(exits, [75]);
	s.web.close = close;
	await s.web.close();
	await s.rt.close();
});

test("a good start counts itself, and after the minute of uptime the marker goes", async () => {
	const h = makeHouse({}, "");
	written(h.root, F0, F1);
	const { s } = await up(h.root, { settleMs: 150 });
	try {
		assert.equal(s.config.concurrency, 2);
		assert.equal(readMarker(h.root)?.starts, 1);
		await until(() => readMarker(h.root) === undefined, 3000, "the marker to settle");
		assert.equal(yamlOf(h.root), F1);
		assert.equal(readReverted(h.root), undefined);
	} finally {
		await s.stop("test");
	}
});

test("a port in use and a held lock fail the start and revert nothing, whatever the file", async () => {
	const h = makeHouse({}, "");
	written(h.root, F0, F1);
	const taken = net.createServer();
	await new Promise<void>((r) => taken.listen(0, "127.0.0.1", r));
	const port = (taken.address() as net.AddressInfo).port;
	await assert.rejects(up(h.root, { port }), /EADDRINUSE|in use/);
	taken.close();
	assert.equal(yamlOf(h.root), F1);
	assert.equal(readMarker(h.root)?.starts, 0, "a start that never held the port is not a start of the file");
	assert.equal(exists(h.root, "bots.yaml.rejected"), false);
	// Another process holds the lock (this test's parent is alive and is not this process): the start is refused and nothing is put back.
	fs.writeFileSync(path.join(h.root, "runs", "pi-bots.lock"), String(process.ppid));
	await assert.rejects(up(h.root), /another bots runtime/);
	assert.equal(yamlOf(h.root), F1);
	assert.equal(exists(h.root, "bots.yaml.rejected"), false);
	assert.equal(readReverted(h.root), undefined);
	assert.equal(fs.readFileSync(path.join(h.root, "runs", "pi-bots.lock"), "utf8"), String(process.ppid), "the other's lock is not released");
	assert.equal(readMarker(h.root)?.starts, 0, "nor is a start refused for the lock counted: three stray starts cannot revert a good file");
	for (let i = 0; i < 4; i++) await assert.rejects(up(h.root), /another bots runtime/);
	assert.equal(yamlOf(h.root), F1);
	assert.equal(readMarker(h.root)?.starts, 0);
});

test("stop closes the runtime and exits with the status it is given", async () => {
	const h = makeHouse({}, F0);
	const { s, exits } = await up(h.root);
	await s.stop("test", 75);
	assert.deepEqual(exits, [75]);
});

test("the restart route ends the process through stop with the restart status 75, after the runtime and the server are closed", async () => {
	const h = makeHouse({}, F0);
	const clock = { t: Date.now() };
	const port = await freePort();
	const exits: number[] = [];
	const s = await startUp(h.root, { env: { HOME: fs.mkdtempSync(path.join(os.tmpdir(), "pibots-up-home-")), BOTS_PORT: String(port) }, token: "t".repeat(64), web: { supervisor: () => ({ state: "supervised", sup: { kind: "declared" } }), flushMs: 5, pluginsJson: async () => ({ ok: true, listed: 0, only: null, plugins: [], persona_errors: [], persona_missing: [], start_refusal: null }) }, runtime: { now: () => clock.t, mcp: { config: { file: "(test)", servers: new Map(), skipped: [] } }, connections: { config: { file: "(test)", connections: new Map(), invalid: new Map() }, secrets: memoryStore() }, browser: { cli: [] }, container: { cli: [] }, host: { os: "darwin", arch: "arm64" } } }, (c) => exits.push(c));
	try {
		writeCandidate(h.root, F1, sha256(F0), ["concurrency"], AT.toISOString());
		clock.t += 121_000;
		const res = await fetch(`http://127.0.0.1:${port}/api/settings/restart`, { method: "POST", headers: { authorization: `Bearer ${"t".repeat(64)}`, "content-type": "application/json" }, body: JSON.stringify({ version: sha256(F0), candidate: sha256(F1) }) });
		assert.equal(res.status, 202);
		await until(() => exits.length === 1, 5000, "the exit");
		assert.deepEqual(exits, [75]);
		assert.equal(yamlOf(h.root), F1);
		assert.equal(readMarker(h.root)?.starts, 0);
		assert.equal((await fetch(`http://127.0.0.1:${port}/api/status`).catch(() => null)), null, "the server is closed");
	} finally {
		await s.stop("test");
	}
});

test("supervised, a start that fails on a plugin puts the previous file back and exits for the supervisor to start clean, in no retry of its own", async () => {
	const h = makeHouse({}, "");
	const bad = F1 + "plugins:\n  - /nonexistent/plugin\n";
	written(h.root, F0, bad);
	await assert.rejects(up(h.root, { supervisor: () => ({ state: "supervised", sup: { kind: "launchd", label: "local.bots" } }) }), /launchd starts it again/);
	assert.equal(yamlOf(h.root), F0, "the file bots last started with is back");
	assert.equal(fs.readFileSync(path.join(h.root, "bots.yaml.rejected"), "utf8"), bad);
	assert.equal(readMarker(h.root), undefined);
	assert.match(readReverted(h.root)!.why, /did not load: \/nonexistent\/plugin/, "the next start says so to the owner");
	assert.equal(exists(h.root, path.join("runs", "pi-bots.lock")), false, "the lock is released for the next start");
	// The start the supervisor makes is a clean one: no marker, the previous file, and the owner told.
	const { s } = await up(h.root, { supervisor: () => ({ state: "supervised", sup: { kind: "launchd", label: "local.bots" } }) });
	try {
		assert.equal(s.config.concurrency, 1);
		await until(() => delivered(h, h.owner.id).some((m) => /did not start: .*did not load/.test(m.body)), 5000, "the notice");
	} finally {
		await s.stop("test");
	}
});

test("a revert is made only with the lock held: a second up started by hand cannot rewrite bots.yaml under a running one", async () => {
	for (const [what, current, starts] of [["a config error", "concurrency: 0\n", 0], ["a file started twice", F1, 2]] as const) {
		const h = makeHouse({}, "");
		written(h.root, F0, current, starts);
		fs.writeFileSync(path.join(h.root, "runs", "pi-bots.lock"), String(process.ppid));
		await assert.rejects(up(h.root), /another bots runtime/, what);
		assert.equal(yamlOf(h.root), current, `${what}: bots.yaml is as it was`);
		assert.equal(exists(h.root, "bots.yaml.rejected"), false, what);
		assert.equal(readReverted(h.root), undefined, what);
		assert.ok(readMarker(h.root), `${what}: the marker is still there for the process that holds the lock`);
		assert.equal(fs.readFileSync(path.join(h.root, "runs", "pi-bots.lock"), "utf8"), String(process.ppid));
	}
});

test("a clean stop is not a failed start: only a process that exits without reaching up, or crashes, counts", async () => {
	const h = makeHouse({}, "");
	written(h.root, F0, F1);
	// Three starts of the file, each stopped the normal way (a kickstart, a logout, a deploy) within a minute: nothing is put back.
	for (let i = 0; i < 3; i++) {
		const { s } = await up(h.root);
		assert.equal(readMarker(h.root)?.starts, 1, `start ${i + 1} is counted while it runs`);
		await s.stop("SIGTERM");
		assert.equal(readMarker(h.root)?.starts, 0, `and not once it was stopped on purpose (${i + 1})`);
	}
	assert.equal(yamlOf(h.root), F1);
	assert.equal(exists(h.root, "bots.yaml.rejected"), false);
	// Exits with no stop (a crash, SIGKILL) stay counted, and the third start is a revert.
	for (let i = 0; i < 2; i++) {
		const { s } = await up(h.root);
		clearTimeout(s.settleTimer);
		await s.web.close();
		await s.rt.close();
		fs.rmSync(path.join(h.root, "runs", "pi-bots.lock"), { force: true });
		assert.equal(readMarker(h.root)?.starts, i + 1, "a process that vanished is counted");
	}
	const { s } = await up(h.root);
	try {
		assert.equal(yamlOf(h.root), F0);
		assert.match(readReverted(h.root)!.why, /2 times/);
	} finally {
		await s.stop("test");
	}
});

test("a SIGTERM during init is a stop on purpose: the start it had counted is taken back before the process ends, and a SIGTERM after init is the stop's", async () => {
	const { EventEmitter } = await import("node:events");
	const h = makeHouse({}, "");
	written(h.root, F0, F1);
	const signals = new EventEmitter();
	const seen: { exit: number; starts: number | undefined }[] = [];
	let sent = false;
	const s = await startUp(h.root, { signals, env: { HOME: fs.mkdtempSync(path.join(os.tmpdir(), "pibots-up-home-")), BOTS_PORT: String(await freePort()) }, token: "t".repeat(64), runtime: { now: () => { if (!sent) { sent = true; signals.emit("SIGTERM"); } return Date.now(); }, mcp: { config: { file: "(test)", servers: new Map(), skipped: [] } }, connections: { config: { file: "(test)", connections: new Map(), invalid: new Map() }, secrets: memoryStore() }, browser: { cli: [] }, container: { cli: [] }, host: { os: "darwin", arch: "arm64" } } }, (c) => seen.push({ exit: c, starts: readMarker(h.root)?.starts }));
	try {
		assert.ok(sent, "the signal arrived while the runtime was opening");
		assert.deepEqual(seen[0], { exit: 0, starts: 0 }, "exited 0 with the count already taken back");
		assert.equal(signals.listenerCount("SIGTERM"), 0, "the early handler is gone once the start is up");
		assert.equal(signals.listenerCount("SIGINT"), 0);
	} finally {
		await s.stop("test");
	}
});

test("a house a newer bots marked with a higher data format does not start, keeps its mark and reverts nothing", async () => {
	const h = makeHouse({}, F0);
	written(h.root, F0, F1);
	const mark = JSON.stringify({ format: 999, by: "bots v9.0.0", at: AT.toISOString() });
	fs.writeFileSync(path.join(h.root, "runs", "data-format.json"), mark);
	await assert.rejects(startUp(h.root, { env: { HOME: fs.mkdtempSync(path.join(os.tmpdir(), "pibots-up-home-")), BOTS_PORT: String(await freePort()) }, token: "t".repeat(64) }, () => {}), /last opened by bots v9\.0\.0, which keeps its data in a newer form \(data format 999\)/);
	assert.equal(fs.readFileSync(path.join(h.root, "runs", "data-format.json"), "utf8"), mark);
	assert.equal(yamlOf(h.root), F1, "not a config error: the file the page wrote stays");
	assert.equal(fs.existsSync(path.join(h.root, "runs", "lock")) && fs.readFileSync(path.join(h.root, "runs", "lock"), "utf8").includes(String(process.pid)), false, "the lock is released");
});

test("a bots.yaml that already shares a key file between the model and a plugin on another server still starts, and says so once", { skip: NO_VOICE }, async () => {
	const yaml = "model:\n  base_url: http://127.0.0.1:9/v1\n  id: m\n  key_file: house_key\nvoice:\n  id: rt\n  base_url: https://voice.example.com/v1\n  key_file: house_key\n  persona: ops\n";
	const h = makeHouse({}, yaml);
	const lines: string[] = [];
	const s = await startUp(h.root, { supervisor: () => ({ state: "none" }), env: { HOME: fs.mkdtempSync(path.join(os.tmpdir(), "pibots-up-home-")), BOTS_PORT: String(await freePort()) }, token: "t".repeat(64), runtime: { log: (l) => lines.push(l), mcp: { config: { file: "(test)", servers: new Map(), skipped: [] } }, connections: { config: { file: "(test)", connections: new Map(), invalid: new Map() }, secrets: memoryStore() }, browser: { cli: [] }, container: { cli: [] }, host: { os: "darwin", arch: "arm64" } } }, () => {});
	try {
		assert.deepEqual(lines.filter((l) => l.includes("both name the key file")), ["WARN voice.key_file and the model both name the key file house_key, so its key would go to two servers. A key file holds one server's key: save each one's key in a file of its own."]);
		assert.ok(lines.some((l) => l.startsWith("EVENT listening")));
	} finally {
		await s.stop("test");
	}
});
