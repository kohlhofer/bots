// A randomized end-to-end check of the browser's transport, with a fixed seed so a failure can be replayed: the real guest
// script (Chromium stubbed) in a child process, a relay between it and the host that stalls each direction at random (the
// container's socket relay), the real host end (src/browser-mux.ts) in this process, and legs to "sites" in this process. Each iteration has random
// streams, random sizes both ways, random slow readers at both ends and random early closes from either end. It asserts
// no violation, no 5 s without progress, every stream that was not closed early arrives whole and in order at the far end
// (an early close leaves what arrived a prefix of what was sent), and no leg left on the host but DevTools at the end.
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { serveGuest } from "../src/browser-mux.ts";
import { killGuests, startGuest } from "./browser-rig.ts";

after(killGuests);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const ITERATIONS = 40;
const SEED = 20260;

let seed = SEED;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff);
const ri = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));

const freePort = () =>
	new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});

const pat = (n: number, s: number) => {
	const b = Buffer.alloc(n);
	for (let i = 0; i < n; i++) b[i] = (i * 31 + s * 17 + (i >> 9)) & 255;
	return b;
};

/** Writes `data` in random pieces with backpressure; resolves when all of it was handed over or the socket died. */
async function writeAll(s: net.Socket, data: Buffer, alive: () => boolean) {
	let off = 0;
	while (off < data.length && alive() && !s.destroyed && s.writable) {
		const n = Math.min(data.length - off, ri(1, 4) === 1 ? ri(1, 200) : ri(1000, 300_000));
		const ok = s.write(data.subarray(off, off + n));
		off += n;
		if (!ok)
			await new Promise<void>((r) => {
				const done = () => (s.off("drain", done), s.off("close", done), r());
				s.once("drain", done);
				s.once("close", done);
			});
		if (ri(1, 20) === 1) await sleep(ri(0, 30));
	}
}

/** Pauses and resumes a reader at random while it lives. */
function slowReader(s: net.Socket, enabled: boolean) {
	if (!enabled) return;
	const tick = () => {
		if (s.destroyed) return;
		if (s.isPaused()) s.resume();
		else if (rnd() < 0.5) s.pause();
		setTimeout(tick, ri(5, 80));
	};
	setTimeout(tick, ri(0, 100));
}

/** A relay that stalls each direction at random. */
function relay(a: net.Socket, b: net.Socket, stall: boolean) {
	for (const [from, to] of [[a, b], [b, a]] as const) {
		from.on("data", (d) => {
			if (!to.write(d)) (from.pause(), to.once("drain", () => from.resume()));
		});
		from.on("end", () => to.end());
		from.on("close", () => to.destroy());
		from.on("error", () => {});
		if (!stall) continue;
		const tick = () => {
			if (from.destroyed) return;
			if (rnd() < 0.15) {
				from.pause();
				setTimeout(() => {
					if (to.writableLength < 1 << 20) from.resume();
					tick();
				}, ri(10, 120));
			} else setTimeout(tick, ri(5, 40));
		};
		tick();
	}
}

type St = {
	i: number;
	up: Buffer;
	down: Buffer;
	tab?: net.Socket;
	site?: net.Socket;
	gotUp: Buffer[];
	gotDown: Buffer[];
	upN: number;
	downN: number;
	early: "" | "tab" | "site" | "both";
	bothAt: number;
	tabClosed: boolean;
	siteClosed: boolean;
	siteSeen: boolean;
	tabDone: boolean;
	siteDone: boolean;
	tabEndCalled: boolean;
	siteEndCalled: boolean;
};

async function iteration(it: number): Promise<string | undefined> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bfz-"));
	const hostSock = path.join(dir, "h.sock");
	const relaySock = path.join(dir, "r.sock");
	const farPath = path.join(dir, "f.sock");
	const port = await freePort();
	const violations: string[] = [];
	const N = ri(1, 4) === 1 ? ri(30, 70) : ri(1, 16);
	const big = ri(1, 4) === 1;
	const sts: St[] = [];
	const size = () => (ri(0, 1) ? ri(0, big ? 900_000 : 120_000) : ri(0, 3000));
	for (let i = 0; i < N; i++) {
		const head = Buffer.alloc(8);
		head.writeUInt32BE(0xfeedf00d, 0);
		head.writeUInt32BE(i, 4);
		sts.push({
			i,
			up: Buffer.concat([head, pat(size(), it * 1000 + i)]),
			down: pat(size(), it * 1000 + i + 500),
			gotUp: [],
			gotDown: [],
			upN: 0,
			downN: 0,
			early: rnd() < 0.2 ? (["tab", "site", "both"] as const)[ri(0, 2)] : "",
			bothAt: Date.now() + ri(100, 400),
			tabClosed: false,
			siteClosed: false,
			siteSeen: false,
			tabDone: false,
			siteDone: false,
			tabEndCalled: false,
			siteEndCalled: false,
		});
	}
	const slow = rnd() < 0.6;
	let mux: ReturnType<typeof serveGuest> | undefined;
	const legs: net.Socket[] = [];
	const sites: net.Socket[] = [];
	const farServer = net.createServer({ allowHalfOpen: true }, (s) => {
		s.on("error", () => {});
		sites.push(s);
		let hb = Buffer.alloc(0);
		let st: St | undefined;
		s.on("data", (d) => {
			if (!st) {
				hb = Buffer.concat([hb, d]);
				// The first byte is the leg's kind, written like browser.ts does, then the 8-byte header; stream 0 (DevTools) says nothing more.
				if (hb.length < 9) return;
				const idx = hb.readUInt32BE(5);
				if (hb.readUInt32BE(1) !== 0xfeedf00d || !sts[idx]) return void violations.push("site: bad header");
				const me = (st = sts[idx]);
				me.site = s;
				me.siteSeen = true;
				s.once("close", () => (me.siteClosed = true));
				d = hb.subarray(1);
				slowReader(s, slow && rnd() < 0.5);
				void writeAll(s, me.down, () => !me.siteClosed);
				if (me.early === "site") setTimeout(() => s.destroy(), ri(0, 400));
				if (me.early === "both") setTimeout(() => s.destroy(), Math.max(0, me.bothAt - Date.now()));
			}
			st.gotUp.push(d);
			st.upN += d.length;
		});
		// The peer is done: finish our side so the stream can close (the egress socket does the same).
		s.on("end", () => setTimeout(() => !s.destroyed && s.end(), 50));
	});
	await new Promise<void>((r) => farServer.listen(farPath, r));
	const hostServer = net.createServer((c) => {
		c.on("error", () => {});
		c.once("data", (b) => {
			c.pause();
			if (b.length > 1) c.unshift(b.subarray(1));
			mux = serveGuest(c, {
				open: (kind) => {
					const l = net.connect(farPath);
					l.on("error", () => {});
					l.write(kind);
					legs.push(l);
					return l;
				},
				maxStreams: 65,
				onViolation: (w) => violations.push(w),
			});
		});
	});
	await new Promise<void>((r) => hostServer.listen(hostSock, r));
	const relayServer = net.createServer((g) => {
		const h = net.connect(hostSock);
		h.on("error", () => {});
		relay(g, h, rnd() < 0.7);
	});
	await new Promise<void>((r) => relayServer.listen(relaySock, r));
	const guest: ChildProcess = startGuest(relaySock, port);
	const timers: NodeJS.Timeout[] = [];
	let problem: string | undefined;
	try {
		const t1 = Date.now();
		while (!mux && Date.now() - t1 < 5000) await sleep(10);
		await sleep(80);
		for (const st of sts) {
			const t = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
			st.tab = t;
			t.on("error", () => {});
			t.once("close", () => (st.tabClosed = true));
			t.on("end", () => (!st.siteSeen || st.siteClosed) && t.end());
			t.on("data", (d) => (st.gotDown.push(d), (st.downN += d.length)));
			slowReader(t, slow && rnd() < 0.5);
			t.once("connect", () => {
				void writeAll(t, st.up, () => !st.tabClosed);
				if (st.early === "tab") setTimeout(() => t.destroy(), ri(0, 400));
				if (st.early === "both") setTimeout(() => t.destroy(), Math.max(0, st.bothAt - Date.now() + ri(0, 3)));
			});
			if (rnd() < 0.3) await sleep(ri(0, 50));
		}
		// Each side ends once it has everything from the other and has handed over all of its own.
		timers.push(
			setInterval(() => {
				for (const st of sts) {
					if (st.tab && st.tab.bytesWritten >= st.up.length) st.tabDone = true;
					if (st.site && st.site.bytesWritten >= st.down.length) st.siteDone = true;
					if (st.site && !st.site.destroyed && !st.siteEndCalled && st.siteDone && st.upN >= st.up.length && st.site.writableLength === 0) (st.siteEndCalled = true), st.site.end();
					if (st.tab && !st.tab.destroyed && !st.tabEndCalled && st.tabDone && st.downN >= st.down.length && st.tab.writableLength === 0) (st.tabEndCalled = true), st.tab.end();
				}
			}, 20),
		);
		const progress = () => sts.reduce((n, s) => n + s.upN + s.downN + (s.tabClosed ? 1 : 0) + (s.siteClosed ? 1 : 0), 0);
		const done = () => sts.every((s) => s.tabClosed && (s.siteClosed || !s.siteSeen));
		let last = -1;
		let lastAt = Date.now();
		while (!done() && !violations.length) {
			const p = progress();
			if (p !== last) (last = p), (lastAt = Date.now());
			if (Date.now() - lastAt > 5000) {
				const stuck = sts.filter((s) => !(s.tabClosed && (s.siteClosed || !s.siteSeen)));
				problem = `stalled for 5 s: ${stuck.length} streams not closed, e.g. #${stuck[0].i} early=${stuck[0].early} up ${stuck[0].upN}/${stuck[0].up.length} down ${stuck[0].downN}/${stuck[0].down.length}`;
				break;
			}
			await sleep(50);
		}
		if (!problem && !violations.length) {
			// The last closes may still be crossing the stalling relay.
			const tracked = () => (mux?.legs.size ?? 1) - 1;
			for (let k = 0; k < 100 && tracked(); k++) await sleep(50);
			if (tracked()) problem = `${tracked()} legs still open on the host`;
		}
		if (!problem && violations.length) problem = `violation: ${violations.join(", ")}`;
		if (!problem)
			for (const st of sts) {
				const up = Buffer.concat(st.gotUp);
				const down = Buffer.concat(st.gotDown);
				if (!st.up.subarray(0, up.length).equals(up)) return `#${st.i}: the upload is out of order or corrupt at ${up.length}`;
				if (!st.down.subarray(0, down.length).equals(down)) return `#${st.i}: the download is out of order or corrupt at ${down.length}`;
				if (!st.early && st.siteSeen && up.length !== st.up.length) return `#${st.i}: a clean close lost ${st.up.length - up.length} bytes of the upload`;
				if (!st.early && st.siteSeen && down.length !== st.down.length) return `#${st.i}: a clean close lost ${st.down.length - down.length} bytes of the download`;
				if (!st.early && !st.siteSeen && N <= 64 && st.up.length > 0) return `#${st.i}: no site, though under the stream limit`;
			}
	} finally {
		timers.forEach(clearInterval);
		guest.kill("SIGKILL");
		mux?.close();
		for (const s of [...sites, ...legs]) s.destroy();
		for (const st of sts) st.tab?.destroy();
		farServer.close();
		hostServer.close();
		relayServer.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
	return problem;
}

test(`randomized: ${ITERATIONS} iterations of the real guest and the real host end through a stalling relay lose nothing, break no rule and leave no leg open`, { timeout: 300_000 }, async () => {
	for (let it = 0; it < ITERATIONS; it++) {
		const problem = await iteration(it);
		if (problem) throw new Error(`iteration ${it} (seed ${SEED}): ${problem}`);
	}
});
