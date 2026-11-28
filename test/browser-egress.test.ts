// The egress's in-flight bound through the mux (src/egress.ts MAX_DIALS): a guest that plays open, CONNECT and reset at the full
// open rate, as a page that fetches and aborts can, holds no more lookups or dials than the bound, and a normal page load is not
// refused. The guest here is a client of raw frames in this process; the far side is the real egress behind a real mux.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { serveGuest, type MuxOptions } from "../src/browser-mux.ts";
import { createEgress, LOOKUPS_PER_EGRESS, lookupsHeld, type EgressOptions } from "../src/egress.ts";
import { serveM } from "./browser-rig.ts";
import { F, frame, open, PREFACE, settings, T, u32 } from "./h2-frames.ts";
import { sleep, until } from "./helpers.ts";

const cleanup: (() => void)[] = [];
after(() => {
	cleanup.forEach((f) => f());
	assert.equal(lookupsHeld(), 0, "no lookup is left in the pool");
});

/** A host: the mux with the real egress behind it, as src/browser.ts wires them, and a guest of raw frames. */
async function rig(egressOpts: EgressOptions, muxOpts: Partial<MuxOptions> = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bte-"));
	const egress = createEgress(egressOpts);
	const inner = net.createServer((c) => {
		c.on("error", () => {});
		c.once("data", (b) => {
			c.pause();
			if (b.length > 1) c.unshift(b.subarray(1));
			if (String.fromCharCode(b[0]) === "P") egress.serve(c);
			c.resume();
		});
	});
	await new Promise<void>((r) => inner.listen(path.join(dir, "i.sock"), r));
	const violations: string[] = [];
	let mux: ReturnType<typeof serveGuest> | undefined;
	const server = await serveM(path.join(dir, "s.sock"), (c) => {
		mux = serveGuest(c, {
			open: (kind) => {
				const leg = net.connect(path.join(dir, "i.sock"));
				leg.on("error", () => {});
				leg.write(kind);
				return leg;
			},
			maxStreams: 65,
			onViolation: (w) => violations.push(w),
			...muxOpts,
		});
	});
	const guest = net.connect(path.join(dir, "s.sock"));
	guest.on("error", () => {});
	const heads = new Map<number, string>();
	let buf = Buffer.alloc(0);
	guest.on("data", (d) => {
		buf = Buffer.concat([buf, d]);
		while (buf.length >= 9) {
			const len = buf.readUIntBE(0, 3);
			if (buf.length < 9 + len) break;
			const type = buf[3],
				flags = buf[4],
				id = buf.readUInt32BE(5) & 0x7fffffff;
			const p = buf.subarray(9, 9 + len);
			buf = buf.subarray(9 + len);
			if (type === T.SETTINGS && !(flags & F.ACK)) guest.write(frame(T.SETTINGS, F.ACK, 0));
			if (type === T.PING && !(flags & F.ACK)) guest.write(frame(T.PING, F.ACK, 0, p));
			if (type === T.DATA && id) heads.set(id, (heads.get(id) ?? "") + p.toString("latin1").slice(0, 64));
		}
	});
	guest.write(Buffer.concat([Buffer.from("M"), PREFACE, frame(T.SETTINGS, 0, 0, settings([])), open(1, "/cdp")]));
	const stop = () => {
		guest.destroy();
		mux?.close();
		egress.close();
		inner.close();
		server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	};
	cleanup.push(stop);
	let next = 3;
	return {
		egress,
		/** How many legs of the host are open (the accepted ends). */
		legs: () => new Promise<number>((r) => inner.getConnections((_e, n) => r(n))),
		violations,
		heads,
		stop,
		/** A /p stream carrying a CONNECT; `reset` ends it a few ms after, as an aborted fetch does. Returns its id. */
		stream(target: string, port: number, reset: boolean): number {
			const id = next;
			next += 2;
			const req = `CONNECT ${target}:${port} HTTP/1.1\r\nHost: ${target}:${port}\r\n\r\n`;
			guest.write(Buffer.concat([open(id), frame(T.DATA, 0, id, Buffer.from(req))]));
			if (reset) setTimeout(() => guest.write(frame(T.RST, 0, id, u32(8))), 5);
			return id;
		},
		/** The guest ends its side of a stream, as a page that has sent its request does. */
		finish(id: number) {
			guest.write(frame(T.DATA, F.END_STREAM, id));
		},
		/** The page is done with a stream: a reset. */
		end(id: number) {
			guest.write(frame(T.RST, 0, id, u32(8)));
		},
		/** The guest plays `n` streams at `perSecond` (the host's open rate is 300 a second with a burst of 1,000). */
		async churn(target: string, port: number, n: number, perSecond: number) {
			for (let i = 0; i < n; i++) {
				this.stream(target, port, true);
				await sleep(1000 / perSecond);
			}
		},
	};
}

test("a guest that opens, sends a CONNECT and resets at the host's open rate has at most LOOKUPS_PER_EGRESS lookups in flight, the rest dropped with their clients; legitimate opens succeed again once they settle", async () => {
	const site = net.createServer((s) => (s.on("error", () => {}), s.on("data", (d) => s.write(d))));
	await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
	cleanup.push(() => site.close());
	const port = (site.address() as net.AddressInfo).port;
	const waiting: (() => void)[] = [];
	let started = 0;
	let hang = true;
	const h = await rig({
		port,
		allow: ["127.0.0.1"],
		resolve: (_host, _o, cb) => {
			started++;
			const answer = () => cb(null, [{ address: "127.0.0.1", family: 4 }]);
			if (hang) waiting.push(answer);
			else answer();
		},
	});
	await h.churn("hang.test", port, 450, 300);
	await sleep(100);
	assert.equal(started, LOOKUPS_PER_EGRESS, "lookups started: the gate's, the rest wait");
	// The resets reached the egress: every queued lookup was dropped with its client, so only the gate's own are held.
	assert.deepEqual(h.egress.dialing(), { slots: LOOKUPS_PER_EGRESS, sockets: LOOKUPS_PER_EGRESS });
	assert.deepEqual(h.egress.lookups(), { inPool: LOOKUPS_PER_EGRESS, queued: 0 });
	assert.deepEqual(h.violations, [], "the guest is slowed or refused, never ended");
	// They settle; the guest's next opens are served.
	hang = false;
	waiting.splice(0).forEach((f) => f());
	await until(() => h.egress.dialing().slots === 0, 3000);
	const id = h.stream("ok.test", port, false);
	await until(() => (h.heads.get(id) ?? "").startsWith("HTTP/1.1 200"), 3000);
});

test("a page load of 120 hosts, at most 60 opening at once, each looked up fast, is not refused", async () => {
	const site = net.createServer((s) => (s.on("error", () => {}), s.on("data", (d) => s.write(d))));
	await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
	cleanup.push(() => site.close());
	const port = (site.address() as net.AddressInfo).port;
	const h = await rig({ port, allow: ["127.0.0.1"], resolve: (_host, _o, cb) => setTimeout(() => cb(null, [{ address: "127.0.0.1", family: 4 }]), 10) });
	const ids: number[] = [];
	for (let wave = 0; wave < 2; wave++) {
		const mine = Array.from({ length: 60 }, (_, i) => h.stream(`h${wave * 60 + i}.test`, port, false));
		ids.push(...mine);
		await until(() => mine.every((id) => (h.heads.get(id) ?? "").startsWith("HTTP/1.1 200")), 5000);
		mine.forEach((id) => h.end(id));
		await sleep(50);
	}
	assert.equal(ids.length, 120);
	assert.deepEqual(h.egress.refused(), []);
	assert.deepEqual(h.violations, []);
});

test("a site that never closes: after the guest ended its side and the mux cut the stream, the leg and the tunnel to the site are gone", async () => {
	// A site that ignores the guest's half-close and sends nothing: it is told apart from a tunnel that is gone by writing to it, which fails once the other end has closed.
	const open: net.Socket[] = [];
	const failed = new Set<net.Socket>();
	const site = net.createServer({ allowHalfOpen: true }, (s) => (open.push(s), s.on("error", () => failed.add(s)), s.resume()));
	await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
	cleanup.push(() => (open.forEach((s) => s.destroy()), site.close()));
	const port = (site.address() as net.AddressInfo).port;
	const h = await rig({ port, allow: ["127.0.0.1"], quietMs: 300, resolve: (_host, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]) }, { halfMs: 300 });
	const id = h.stream("quiet.test", port, false);
	await until(() => (h.heads.get(id) ?? "").startsWith("HTTP/1.1 200"), 3000);
	assert.equal(await h.legs(), 2, "the DevTools leg and this one");
	h.finish(id);
	await sleep(1500);
	for (let i = 0; i < 2; i++) {
		open.forEach((s) => s.write("?"));
		await sleep(100);
	}
	const alive = open.filter((s) => !s.destroyed && !failed.has(s)).length;
	assert.deepEqual({ legs: await h.legs(), tunnels: alive }, { legs: 1, tunnels: 0 });
});
