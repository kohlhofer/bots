// What the host end of the browser's connection (src/browser-mux.ts) rests on in node:http2, pinned: a Node upgrade that
// changes one turns these red before it changes the host's memory bounds. The attacks themselves are test/browser-attack.test.ts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http2 from "node:http2";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { serveGuest } from "../src/browser-mux.ts";
import { serveM } from "./browser-rig.ts";
import { F, frame, open, PREFACE, settings, T } from "./h2-frames.ts";
import { BROWSER_TRANSPORT_MAC_ONLY, sleep, until } from "./helpers.ts";

const cleanup: (() => void)[] = [];
after(() => cleanup.forEach((f) => f()));
const scratch = () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bmx-"));
	cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
};

/**
 * The host as production has it (serveGuest over the Shim, behind the "M" byte), with a node client on a native socket as the guest,
 * and a recorder that sees each chunk node hands to a stream's `push` before the host's own hook copies it.
 */
async function hosted() {
	const dir = scratch();
	const sock = path.join(dir, "s.sock");
	const farPath = path.join(dir, "f.sock");
	const sockets: net.Socket[] = [];
	const far = net.createServer({ allowHalfOpen: true }, (s) => (sockets.push(s), s.on("error", () => {}), s.resume()));
	await new Promise<void>((r) => far.listen(farPath, r));
	const violations: string[] = [];
	const chunks: { id: number; length: number; buffer: number }[] = [];
	let host: ReturnType<typeof serveGuest> | undefined;
	const server = await serveM(sock, (c) => {
		host = serveGuest(c, {
			open: (kind) => {
				const l = net.connect({ path: farPath, allowHalfOpen: true });
				l.on("error", () => {});
				l.write(kind);
				return l;
			},
			maxStreams: 65,
			onViolation: (w) => violations.push(w),
		});
		// Before the host's own listener, so this wraps the push node calls and the host's hook wraps this.
		host.session.prependListener("stream", (stream: http2.ServerHttp2Stream) => {
			const push = stream.push;
			stream.push = function (chunk: Buffer | null, enc?: BufferEncoding) {
				if (chunk) chunks.push({ id: stream.id as number, length: chunk.length, buffer: chunk.buffer.byteLength });
				return push.call(this, chunk, enc);
			};
		});
	});
	const client = http2.connect("http://guest", {
		createConnection: () => {
			const c = net.connect(sock);
			c.on("error", () => {});
			c.write("M");
			return c;
		},
		settings: { enablePush: false, headerTableSize: 0 },
	});
	client.on("error", () => {});
	cleanup.push(() => (client.destroy(), host?.close(), sockets.forEach((s) => s.destroy()), far.close(), server.close()));
	const post = (p: string) => {
		const r = client.request({ ":method": "POST", ":path": p }, { endStream: false });
		r.on("error", () => {});
		r.resume();
		return r;
	};
	post("/cdp");
	return { post, chunks, violations };
}

test("node calls the stream's own `push` for each DATA frame it receives, one chunk each (the host's hook counts and copies what is held), through the Shim", async () => {
	const h = await hosted();
	const req = h.post("/p");
	// The host hooks a stream when its 'stream' event comes, a tick after HEADERS: data in the same read as HEADERS is pushed before that.
	await new Promise((r) => req.once("response", r));
	for (const n of [10, 20, 30]) {
		req.write(Buffer.alloc(n, 1));
		await sleep(30);
	}
	req.end();
	await until(() => req.closed || h.chunks.length >= 3, 5000, "the chunks");
	assert.deepEqual(h.chunks.filter((c) => c.id === 3).map((c) => c.length), [10, 20, 30], "each frame is a chunk of its own, delivered through the instance's push");
	assert.deepEqual(h.violations, []);
});

test("a chunk node hands to push is a view of a larger read buffer, which the host copies when it is small, through the Shim", async () => {
	const h = await hosted();
	const req = h.post("/p");
	await new Promise((r) => req.once("response", r));
	req.write("x");
	await until(() => h.chunks.some((c) => c.id === 3), 5000, "the chunk");
	const c = h.chunks.find((x) => x.id === 3)!;
	assert.ok(c.buffer >= c.length * 2, `the one byte sits in a buffer of ${c.buffer} bytes: holding it would hold them all`);
});

// What the Shim is for: a session on a native unix socket stops reading while one of its writes is pending, so two sessions that both
// send more than the socket's buffer wait on each other for ever (measured at about 8 KB each way on Node 24.21, macOS). If a Node
// release fixes that, this test goes red and says so: the Shim in src/browser-mux.ts and src/browser-guest.js can then be reconsidered.
test("without the Shim two native-socket sessions that both send bulk deadlock, and through the host the guest's bulk up completes (the two-way proof through the Shim is test/browser-guest.test.ts, 64 streams of 4 MB each way)", { timeout: 30_000, skip: BROWSER_TRANSPORT_MAC_ONLY }, async () => {
	const N = 2 << 20;
	const dir = scratch();
	const where = path.join(dir, "n.sock");
	let up = 0,
		down = 0;
	const accepted: net.Socket[] = [];
	const srv = net.createServer((c) => {
		accepted.push(c);
		const s = http2.performServerHandshake(c, { settings: { initialWindowSize: 256 * 1024 } });
		s.on("error", () => {});
		s.on("stream", (st) => {
			st.on("error", () => {});
			st.respond({ ":status": 200 });
			st.on("data", (d) => (up += d.length));
			st.end(Buffer.alloc(N));
		});
	});
	await new Promise<void>((r) => srv.listen(where, r));
	const c = net.connect(where);
	const cs = http2.connect("http://x", { createConnection: () => c, settings: { initialWindowSize: 256 * 1024 } });
	cs.on("error", () => {});
	cleanup.push(() => (cs.destroy(), accepted.forEach((a) => a.destroy()), srv.close()));
	const req = cs.request({ ":method": "POST", ":path": "/p" }, { endStream: false });
	req.on("error", () => {});
	req.on("data", (d) => (down += d.length));
	req.end(Buffer.alloc(N));
	// Stuck is no progress for a second; a run that completes is the news.
	let last = -1,
		still = 0;
	for (let i = 0; i < 160 && still < 40 && !(up === N && down === N); i++) {
		await sleep(25);
		if (up + down === last) still++;
		else ((last = up + down), (still = 0));
	}
	assert.ok(
		up < N || down < N,
		`two-way bulk over a native unix socket now completes (${up} up, ${down} down of ${N}): node:http2 no longer stops reading while a write is pending, so the Shim in src/browser-mux.ts and src/browser-guest.js can be reconsidered`,
	);
	assert.ok(up + down < 1 << 20, `stuck early, as measured (${up} up, ${down} down)`);
	// Through the host, whose Shim never leaves a write pending, the guest's bulk goes up whole.
	const h = await hosted();
	const r2 = h.post("/p");
	let back = 0;
	r2.removeAllListeners("data");
	r2.on("data", (d) => (back += d.length));
	// The far end of the legs reads and sends nothing back: what must complete is the guest's bulk up, with the host reading all of it.
	r2.end(Buffer.alloc(N));
	await until(() => r2.closed || r2.writableFinished, 20_000, "the bulk up through the Shim");
	assert.deepEqual(h.violations, []);
});

test("frames of one data byte, each read on its own, are held as copies that share buffers, not as views that each pin the buffer node read the frame into", async () => {
	const dir = scratch();
	const sock = path.join(dir, "s.sock");
	const farPath = path.join(dir, "f.sock");
	const sockets: net.Socket[] = [];
	const far = net.createServer({ pauseOnConnect: true }, (s) => (sockets.push(s), s.on("error", () => {})));
	await new Promise<void>((r) => far.listen(farPath, r));
	cleanup.push(() => (sockets.forEach((s) => s.destroy()), far.close()));
	const violations: string[] = [];
	let host: ReturnType<typeof serveGuest> | undefined;
	const server = await serveM(sock, (c) => {
		host = serveGuest(c, {
			open: (kind) => {
				const l = net.connect({ path: farPath, allowHalfOpen: true });
				l.on("error", () => {});
				l.write(kind);
				return l;
			},
			maxStreams: 65,
			onViolation: (w) => violations.push(w),
		});
		// After the host's own listener, so the stream is the one the host has hooked.
		host.session.on("stream", (st) => st.id === 3 && (held = st));
	});
	let held: http2.ServerHttp2Stream | undefined;
	cleanup.push(() => (host?.close(), server.close()));
	const s = net.connect(sock);
	s.on("error", () => {});
	s.setNoDelay(true);
	await new Promise<void>((r) => s.once("connect", r));
	s.write("M");
	s.write(Buffer.concat([PREFACE, frame(T.SETTINGS, 0, 0, settings([])), open(1, "/cdp"), open(3)]));
	await sleep(100);
	// The host's SETTINGS (its window) apply once acknowledged.
	s.write(frame(T.SETTINGS, F.ACK, 0));
	await sleep(50);
	// The leg must be stuck first (its socket's buffers full), or each frame is passed on as it comes and nothing is held.
	for (let i = 0; i < 12; i++) s.write(frame(T.DATA, 0, 3, Buffer.alloc(16_000)));
	await sleep(300);
	const pad = Buffer.alloc(256);
	pad[0] = 254;
	for (let i = 0; i < 1000; i++) {
		s.write(frame(T.DATA, F.PADDED, 3, pad));
		await sleep(1);
	}
	await sleep(200);
	assert.deepEqual(violations, []);
	const chunks = [...(held as unknown as { readableBuffer: Iterable<Buffer> }).readableBuffer].filter((c) => c.length === 1);
	assert.ok(chunks.length > 500, `${chunks.length} one-byte chunks held`);
	const buffers = new Set(chunks.map((c) => c.buffer)).size;
	assert.ok(buffers < chunks.length / 10, `${chunks.length} held chunks sit in ${buffers} buffers: each pins the buffer it was read into`);
});

test("the end of the DevTools leg ends the session and every other leg, and a close from outside does the same, with no report", async () => {
	for (const how of ["devtools", "close"]) {
		const dir = scratch();
		const sock = path.join(dir, "s.sock");
		const farPath = path.join(dir, "f.sock");
		const far = net.createServer((s) => s.on("error", () => {}));
		await new Promise<void>((r) => far.listen(farPath, r));
		const violations: string[] = [];
		const legs: net.Socket[] = [];
		let host: ReturnType<typeof serveGuest> | undefined;
		const server = await serveM(sock, (c) => {
			host = serveGuest(c, {
				open: (kind) => {
					const l = net.connect({ path: farPath, allowHalfOpen: true });
					l.on("error", () => {});
					l.write(kind);
					legs.push(l);
					return l;
				},
				maxStreams: 65,
				onViolation: (w) => violations.push(w),
			});
		});
		const s = net.connect(sock);
		s.on("error", () => {});
		await new Promise<void>((r) => s.once("connect", r));
		s.write("M");
		s.write(Buffer.concat([PREFACE, frame(T.SETTINGS, 0, 0, settings([])), open(1, "/cdp"), open(3), open(5)]));
		await until(() => legs.length === 3, 5000, "three legs");
		if (how === "devtools") legs[0].destroy();
		else host!.close();
		await until(() => legs.every((l) => l.destroyed) && host!.session.destroyed, 5000, `everything ended (${how})`);
		assert.deepEqual(violations, []);
		s.destroy();
		server.close();
		far.close();
	}
});

// What a session leaves behind: the mux's timers (after() unrefs them, so a leftover one cannot keep a process up, but it fires into a
// dead session) and its sockets and handles, which can. A child process runs one session to its end, closes what the test made, and must
// leave by itself with every timer the mux set cleared or fired.
const SESSION_CHILD = `
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { serveGuest } from ${JSON.stringify(new URL("../src/browser-mux.ts", import.meta.url).href)};
import { frame, open, PREFACE, settings, T } from ${JSON.stringify(new URL("./h2-frames.ts", import.meta.url).href)};
const how = process.argv[1];
const real = globalThis.setTimeout;
// A leaked handle must not outlive the test: this timer is unref'd, so it only fires when something else keeps the process up.
real(() => process.exit(3), 12000).unref();
const timers = [];
globalThis.setTimeout = (...a) => { const t = real(...a); timers.push(t); return t; };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bmh-"));
const far = net.createServer((s) => s.on("error", () => {}));
await new Promise((r) => far.listen(path.join(dir, "f.sock"), r));
const violations = [];
let host;
const server = net.createServer((c) => {
	c.on("error", () => {});
	c.once("data", (b) => {
		c.pause();
		c.unshift(b.subarray(1));
		host = serveGuest(c, { open: (k) => { const l = net.connect(path.join(dir, "f.sock")); l.on("error", () => {}); l.write(k); return l; }, maxStreams: 65, onViolation: (w) => violations.push(w) });
	});
});
await new Promise((r) => server.listen(path.join(dir, "s.sock"), r));
const s = net.connect(path.join(dir, "s.sock"));
s.on("error", () => {});
await new Promise((r) => s.once("connect", r));
s.write("M");
s.write(Buffer.concat([PREFACE, frame(T.SETTINGS, 0, 0, settings([])), open(1, "/cdp"), open(3), open(5)]));
await new Promise((r) => real(r, 400));
let held = false;
let atClose = -1;
if (how === "violation") s.write(open(7, "/x"));
else {
	// A flood of PINGs past the burst of control frames: the Shim holds the guest back with a timer set when the session ends.
	if (how === "throttle") {
		s.write(Buffer.concat(Array.from({ length: 6000 }, () => frame(T.PING, 0, 0, Buffer.alloc(8)))));
		await new Promise((r) => real(r, 300));
		held = host.waited() > 0;
	}
	host.close();
	// At once, not after the timers had their time: a timer cleared at the end is destroyed, one left to fire is not.
	atClose = timers.filter((t) => !t._destroyed).length;
}
await new Promise((r) => host.session.once("close", r));
s.destroy();
server.close();
far.close();
await new Promise((r) => real(r, 300));
fs.rmSync(dir, { recursive: true, force: true });
const left = timers.filter((t) => !t._destroyed).length;
console.log(JSON.stringify({ how, timers: timers.length, left, violations, legs: host.legs.size, held, atClose }));
`;
for (const how of ["violation", "close", "throttle"])
	test(`after a session ends by ${how === "close" ? "a clean close" : how === "throttle" ? "a close in the middle of a hold for a rate" : "a violation"} the mux leaves no timer and no handle behind: the process ends by itself`, { timeout: 30_000, skip: how === "throttle" && BROWSER_TRANSPORT_MAC_ONLY }, async () => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", SESSION_CHILD, how], { stdio: ["ignore", "pipe", "pipe"] });
		let out = "",
			err = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (err += d));
		const exit = new Promise<number | null>((r) => child.once("exit", r));
		const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
		const code = await exit;
		clearTimeout(timer);
		assert.equal(code, 0, `the process ended by itself (a handle of the mux holds it otherwise): ${err.slice(0, 500)}`);
		const r = JSON.parse(out.trim().split("\n").pop()!);
		assert.ok(r.timers > 0, "the session set timers at all");
		assert.equal(r.left, 0, `${r.left} of ${r.timers} timers still pending after the session ended`);
		assert.equal(r.legs, 0);
		if (how !== "violation") assert.equal(r.atClose, 0, "no timer pending at the moment the session was closed");
		if (how === "throttle") assert.equal(r.held, true, "the Shim was holding the guest back when the session ended");
		assert.deepEqual(r.violations, how === "violation" ? ["a stream the guest may not open"] : []);
	});

// A leg of a closed stream that is still handing its site what the guest sent is given up only when a new stream has no other
// way to be served (the legs are as many as the streams the guest may have), and then the one with the least still to write goes.
test("when a new stream needs a leg and the legs are all taken, the lingering leg with the fewest bytes unwritten goes first, the oldest of equals first", async () => {
	const dir = scratch();
	const sock = path.join(dir, "s.sock");
	const farPath = path.join(dir, "f.sock");
	const far: net.Socket[] = [];
	const farServer = net.createServer({ allowHalfOpen: true }, (s) => (far.push(s), s.on("error", () => {}), s.resume()));
	await new Promise<void>((r) => farServer.listen(farPath, r));
	const legs: net.Socket[] = [];
	let host: ReturnType<typeof serveGuest> | undefined;
	const violations: string[] = [];
	const server = await serveM(sock, (c) => {
		host = serveGuest(c, {
			open: (kind) => {
				const l = net.connect({ path: farPath, allowHalfOpen: true });
				l.on("error", () => {});
				l.write(kind);
				legs.push(l);
				// Each /p leg is a site that has not taken what it was given: A 300 bytes, B and C 100 (set on the leg, since what a socket has unwritten depends on buffers of the kernel).
				if (kind === "P") {
					const left = [300, 100, 100][legs.length - 2];
					Object.defineProperty(l, "writableLength", { get: () => left });
					Object.defineProperty(l, "writableFinished", { get: () => false });
				}
				return l;
			},
			maxStreams: 4,
			lingerMs: 60_000,
			onViolation: (w, d) => violations.push(w + (d ? ` (${d})` : "")),
		});
	});
	const c = net.connect(sock);
	c.on("error", () => {});
	c.on("data", () => {});
	cleanup.push(() => (c.destroy(), host?.close(), farServer.close(), server.close()));
	c.write(Buffer.concat([Buffer.from("M"), PREFACE, frame(T.SETTINGS, 0, 0, settings([])), open(1, "/cdp")]));
	// Three streams send, end and are closed cleanly, and their legs are lingering.
	const send = (id: number, bytes: number) => {
		const parts = [open(id)];
		for (let sent = 0; sent < bytes; sent += 16384) parts.push(frame(T.DATA, 0, id, Buffer.alloc(Math.min(16384, bytes - sent), 1)));
		parts.push(frame(T.DATA, F.END_STREAM, id));
		c.write(Buffer.concat(parts));
	};
	const reset = (id: number) => c.write(frame(T.RST, 0, id, Buffer.from([0, 0, 0, 0])));
	send(3, 10);
	await sleep(100);
	send(5, 10);
	await sleep(100);
	send(7, 10);
	await until(() => legs.length === 4, 3000, `the legs of A, B and C (${legs.length}, ${violations.join()})`);
	await sleep(500);
	[3, 5, 7].forEach(reset);
	await sleep(200);
	const [, a, b, cc] = legs;
	assert.deepEqual([a.writableLength, b.writableLength, cc.writableLength], [300, 100, 100]);
	assert.equal(host!.legs.size, 4);
	// A new stream: the legs are as many as the streams may be, so one goes: B, the oldest of the two with the least left to write; A, which has more, is not the oldest to go.
	c.write(open(9));
	await until(() => legs.length === 5, 3000, "a leg for the new stream");
	assert.deepEqual([a.destroyed, b.destroyed, cc.destroyed], [false, true, false]);
	// The next one: C, which has less than A.
	c.write(open(11));
	await until(() => legs.length === 6, 3000, "a leg for the next stream");
	assert.deepEqual([a.destroyed, cc.destroyed], [false, true]);
	assert.deepEqual(violations, []);
});
