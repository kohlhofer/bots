// The rates of the host's end of the browser's connection (src/browser-mux.ts RATES): a guest over one is slowed, not ended. A
// hostile guest here is a process of its own (test/h2-flooder.ts), so that what it costs is the host's cost alone: one kind of
// frame as fast as the socket takes it, with a legitimate stream beside it (numbered bytes, echoed by the far end). Each kind shows
// that the session survives, that the frames reaching node:http2 stay within the rate, that the legitimate stream goes on with
// every byte in its place, and (all kinds at once, at the production rates) what the host's event loop pays. The cases of
// test/browser-attack.test.ts measure the same rates in process; the ping and the held end of a read have theirs here.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance as perf } from "node:perf_hooks";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Cdp } from "../src/browser-cdp.ts";
import { Frames, RATES, serveGuest, type MuxOptions, type Rates } from "../src/browser-mux.ts";
import { serveM } from "./browser-rig.ts";
import { F, frame, open, PREFACE, settings, T, u32 } from "./h2-frames.ts";
import { sleep, until } from "./helpers.ts";

const cleanup: (() => void)[] = [];
after(() => cleanup.forEach((f) => f()));

type Result = { sent: number; echoed: number; bad: number; flooded: number };
/** A host with a far end that echoes (past the kind byte) and a flooder of `kind` for `ms`. */
async function session(kind: string, ms: number, host: Partial<MuxOptions> = {}, env: Record<string, string> = {}, devtools = false) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bth-"));
	const farPath = path.join(dir, "f.sock");
	const sock = path.join(dir, "s.sock");
	// With `devtools`, the DevTools leg is read by the host's own reader (src/browser-cdp.ts), which counts what reaches a listener.
	const dev = { events: 0, bytes: 0, cdp: undefined as Cdp | undefined, violations: [] as string[] };
	const far = net.createServer({ allowHalfOpen: true }, (s) => {
		s.on("error", () => {});
		s.once("data", (d) => {
			if (devtools && d[0] === 0x43) {
				s.pause();
				if (d.length > 1) s.unshift(d.subarray(1));
				dev.cdp = new Cdp(s, (w) => dev.violations.push(w));
				dev.cdp.on(() => dev.events++);
				s.on("data", (x) => (dev.bytes += x.length));
				return;
			}
			if (d.length > 1) s.write(d.subarray(1));
			s.on("data", (x) => s.write(x));
		});
	});
	await new Promise<void>((r) => far.listen(farPath, r));
	const violations: string[] = [];
	let mux: ReturnType<typeof serveGuest> | undefined;
	let closed = false;
	const server = await serveM(sock, (c) => {
		mux = serveGuest(c, {
			open: (k) => {
				const l = net.connect({ path: farPath, allowHalfOpen: true });
				l.on("error", () => {});
				l.write(k);
				return l;
			},
			maxStreams: 65,
			onViolation: (w) => violations.push(w),
			...host,
		});
		mux.session.on("close", () => (closed = true));
	});
	const child = spawn(process.execPath, [fileURLToPath(new URL("./h2-flooder.ts", import.meta.url)), sock, kind, String(ms)], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, ...env } });
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	const exited = new Promise<void>((r) => child.once("exit", () => r()));
	const stop = () => {
		child.kill("SIGKILL");
		mux?.close();
		far.close();
		server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	};
	cleanup.push(stop);
	return {
		violations,
		closed: () => closed,
		mux: () => mux!,
		dev,
		/** The flooder's own count at its end. */
		result: async (): Promise<Result> => (await exited, JSON.parse(out.trim().split("\n").pop()!)),
		stop,
	};
}

// What each kind of flood is held to: the frame type that is counted, the class of its bucket.
const KINDS: [kind: string, type: number, rate: keyof Rates][] = [
	["small", T.DATA, "small"],
	["update", T.WU, "update"],
	["ping", T.PING, "control"],
	["settings", T.SETTINGS, "control"],
	["open", T.HEADERS, "open"],
];
// The rates scaled down so that a case is short; the burst is used in the first moments, and what follows is the rate.
const SCALED: Rates = { small: [1000, 4000], update: [1000, 3000], control: [300, 600], open: [100, 150] };
test("a flood of each kind of frame at a rate scaled down to a few thousand a second: the session lives, frames reach node:http2 at that rate and no faster, and the legitimate stream goes on, in order", { timeout: 20_000 }, async () => {
	await Promise.all(
		KINDS.map(async ([kind, type, cls]) => {
			const a = await session(kind, 2300, { rates: SCALED });
			await sleep(900);
			const at = a.mux().passed[type];
			const t0 = performance.now();
			await sleep(1200);
			const rate = ((a.mux().passed[type] - at) * 1000) / (performance.now() - t0);
			const limit = SCALED[cls][1];
			assert.ok(rate <= limit * 1.1, `${kind}: ${Math.round(rate)} frames of type ${type} a second reached node:http2, over ${limit}`);
			assert.ok(rate >= limit * 0.3, `${kind}: ${Math.round(rate)} a second: the flood was not even at the rate (the test measures nothing)`);
			assert.ok(a.mux().waited() > 500, `${kind}: the Shim held the guest back`);
			const r = await a.result();
			assert.deepEqual(a.violations, [], `${kind}: nothing is reported`);
			assert.equal(a.closed(), false, `${kind}: the session is up`);
			assert.equal(r.bad, 0, `${kind}: every byte of the legitimate stream that came back is the byte that was sent, in its place`);
			// A rate, not a count: measured over the 2.3 s of the flood the legitimate stream got 350 to 2,350 bytes a second back (the least with a flood of opens), and a loaded machine slows the flood as much as it slows the stream.
			assert.ok((r.echoed * 1000) / 2300 >= 150 && r.echoed >= r.sent * 0.03, `${kind}: the legitimate stream made progress during the flood (${r.echoed} of ${r.sent} bytes echoed in 2.3 s)`);
			a.stop();
		}),
	);
});

test("the legitimate stream through a session that is held back for its own frames comes back byte for byte: nothing lost, doubled or moved", { timeout: 20_000 }, async () => {
	// 100-byte DATA frames are small ones: at 2,000 a second the stream is held back for most of its time.
	const a = await session("legit", 1500, { rates: { ...SCALED, small: [20, 2000] } }, { FLOOD_GRACE: "6000" });
	const r = await a.result();
	assert.ok(a.mux().waited() > 500, "the Shim held the guest back");
	assert.ok(r.sent >= 20_000, `enough was sent (${r.sent})`);
	assert.equal(r.bad, 0, "no byte in the wrong place");
	assert.equal(r.echoed, r.sent, `every byte came back (${JSON.stringify(r)}, waited ${Math.round(a.mux().waited())} ms)`);
	assert.deepEqual(a.violations, []);
	a.stop();
});

test("every rate at once, at the production rates: the session lives and the host's event loop pays under half of its time", { timeout: 20_000 }, async () => {
	const a = await session("all", 3500);
	await sleep(1500);
	const before = perf.eventLoopUtilization();
	const at = Uint32Array.from(a.mux().passed);
	const t0 = performance.now();
	await sleep(1500);
	const used = perf.eventLoopUtilization(before).utilization;
	const seconds = (performance.now() - t0) / 1000;
	const rate = (t: number) => (a.mux().passed[t] - at[t]) / seconds;
	// The flood reaches each of the rates (the burst of the first second is spent by now), and the cost is what is measured at them.
	assert.ok(rate(T.DATA) > RATES.small[1] * 0.25 && rate(T.WU) > RATES.update[1] * 0.25, `the flood is at the rates (${Math.round(rate(T.DATA))} small, ${Math.round(rate(T.WU))} updates a second)`);
	// Measured 0.07 on a quiet machine; the suite runs this beside other files, which a busy-time measure counts, so the bound is generous: without the rates it is above 0.9.
	assert.ok(used < 0.5, `the event loop was busy ${used.toFixed(3)} of the time (measured 0.07 alone; without the rates it is above 0.9)`);
	assert.deepEqual(a.violations, []);
	assert.equal(a.closed(), false);
	a.stop();
});

test("every rate at once and a flood of DevTools (a long message, packed tiny messages and packed events) at the production rates: the reader is held to its buckets, nothing is called a violation, and the host's event loop pays under half of its time", { timeout: 20_000 }, async () => {
	const a = await session("all", 3500, {}, { FLOOD_CDP: "mix" }, true);
	await sleep(1500);
	const before = perf.eventLoopUtilization();
	const events = a.dev.events;
	const bytes = a.dev.bytes;
	const t0 = performance.now();
	await sleep(1500);
	const used = perf.eventLoopUtilization(before).utilization;
	const seconds = (performance.now() - t0) / 1000;
	// The flood reaches the buckets (the burst is spent) and no further: 20,000 messages and 8 MiB a second, with a chunk of overshoot.
	const rate = { events: (a.dev.events - events) / seconds, bytes: (a.dev.bytes - bytes) / seconds };
	assert.ok(rate.events < 20_000 * 1.25 + 25_000 / seconds && rate.bytes < (8 << 20) * 1.25 + 140_000 / seconds, `DevTools took ${Math.round(rate.events)} messages and ${Math.round(rate.bytes)} bytes a second`);
	// Zero without the buckets; how long depends on how fast the flooder is on this computer (466 ms on a GitHub runner).
	assert.ok(a.dev.cdp!.waited > 100, `the reader stopped for ${a.dev.cdp!.waited} ms`);
	// Measured 0.10 on a quiet machine with everything at once; without the buckets it is above 0.9.
	assert.ok(used < 0.5, `the event loop was busy ${used.toFixed(3)} of the time`);
	assert.deepEqual([...a.violations, ...a.dev.violations], []);
	assert.equal(a.closed(), false);
	const r = await a.result();
	assert.equal(r.bad, 0);
	a.stop();
});

// A ping's answer comes behind whatever the guest sent before it, and a guest that is held back for a rate is a guest whose answer
// is late because of the host. The deadline is extended by the time the Shim held the guest, by at most STALL_EXTRA more deadlines.
test("a guest that floods at the rate and answers pings behind its flood is not ended for the answer being late", { timeout: 20_000 }, async () => {
	// The flooder's queue of PINGs is at least the sockets' buffers (about 16 KB, 1,000 frames): at 400 a second the answer is more than 2 s late, the deadline 1 s.
	const a = await session("ping", 3500, { rates: { ...SCALED, control: [100, 400] }, pingMs: 100, stallMs: 1000 });
	await sleep(3000);
	assert.deepEqual(a.violations, [], "no 'stopped reading' for a guest that answers");
	assert.equal(a.closed(), false);
	a.stop();
});

test("a guest that floods at the rate and never answers a ping is ended, within the deadline and the time it was held back", { timeout: 20_000 }, async () => {
	const began = performance.now();
	const a = await session("ping", 9000, { rates: { ...SCALED, control: [100, 400] }, pingMs: 100, stallMs: 400 }, { FLOOD_NOACK: "1" });
	await until(() => a.violations.length > 0, 8000, "the guest to be ended for not answering");
	assert.deepEqual(a.violations, ["the guest stopped reading"]);
	const seconds = (performance.now() - began) / 1000;
	assert.ok(seconds < 0.4 * 5 + 1.5, `ended after ${seconds.toFixed(1)} s, within STALL_MS * (1 + STALL_EXTRA) and the start`);
	a.stop();
});

// The Frames reader on its own: a HEADERS frame after a frame that closes a stream waits for a later turn of the loop, wherever the reads split.
test("a HEADERS frame behind a closing frame waits a turn however the reads are split, at every offset of the close and of its header", () => {
	const headers = open(5, "/p");
	for (const close of [frame(T.RST, 0, 3, u32(8)), frame(T.DATA, F.END_STREAM, 3, Buffer.from("x")), frame(T.HEADERS, F.END_HEADERS | F.END_STREAM, 3, open(3).subarray(9))]) {
		const before = Buffer.concat([PREFACE, frame(T.SETTINGS, 0, 0), open(1, "/cdp"), open(3)]);
		const tail = Buffer.concat([close, headers]);
		for (let split = 1; split < tail.length; split++) {
			const frames = new Frames(() => 0);
			// What the Shim does: a header cut off by the end of a read is kept for the next, and a frame that waits for a turn is passed after one (the flag is cleared then).
			let kept = Buffer.alloc(0);
			let turns = 0;
			for (const chunk of [before, tail.subarray(0, split), tail.subarray(split)]) {
				let d = Buffer.concat([kept, chunk]);
				for (;;) {
					const end = frames.scan(d);
					d = d.subarray(end);
					if (frames.wait !== 0) break;
					turns++;
					frames.after = false;
				}
				kept = d;
			}
			assert.equal(turns, 1, `split at ${split} of ${tail.length}: the HEADERS frame waited for a later turn ${turns} times`);
			assert.equal(kept.length, 0, "everything was read");
		}
	}
});

test("a rule broken inside the push that precedes a hold ends the session and arms no timer or turn behind it", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bth-"));
	const sock = path.join(dir, "s.sock");
	const violations: string[] = [];
	let mux: ReturnType<typeof serveGuest> | undefined;
	// No chunk may be held: the first DATA frame of a stream that is not read is a violation, raised inside node's push; the second small frame is over the bucket and would hold the rest of the read.
	const server = await serveM(sock, (c) => {
		mux = serveGuest(c, { open: () => net.connect({ path: sock }), maxStreams: 65, held: 0, rates: { small: [1, 1] }, onViolation: (w) => violations.push(w) });
	});
	cleanup.push(() => (mux?.close(), server.close(), fs.rmSync(dir, { recursive: true, force: true })));
	const c = net.connect(sock);
	c.on("error", () => {});
	// The legs go nowhere that reads, so the stream's chunk stays held.
	c.write(Buffer.concat([Buffer.from("M"), PREFACE, frame(T.SETTINGS, 0, 0, settings([])), open(1, "/cdp"), open(3)]));
	await sleep(150);
	c.write(Buffer.concat([frame(T.DATA, 0, 3, Buffer.from("x")), frame(T.DATA, 0, 3, Buffer.from("y")), frame(T.DATA, 0, 3, Buffer.from("z"))]));
	await until(() => violations.length > 0, 3000, "the held-chunk rule to fire");
	assert.deepEqual(violations, ["the guest left too many frames unread"]);
	const waited = mux!.waited();
	await sleep(200);
	assert.equal(mux!.waited(), waited, "no hold was begun after the end");
	c.destroy();
});
