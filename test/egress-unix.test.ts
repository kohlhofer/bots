// The egress behind a unix-socket listener (the way the container shell and the browser reach it): a response of any size arrives whole.
// A tunnel through srt's proxy over a unix socket used to lose the last tens of KB of a body of about 450 KB or more, and the client saw "aborted".
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { bigSite, through } from "./big-site.ts";
import { createEgress } from "../src/egress.ts";

test("a body of 1 MB and of 8 MB arrives whole through the egress behind a unix socket, as it does behind TCP", async (t) => {
	const dir = fs.mkdtempSync(path.join("/tmp", "pibots-eu-"));
	const { site, ca, port } = await bigSite(dir);
	const egress = createEgress({ port, allow: ["127.0.0.1"], resolve: (_h, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]) });
	const sock = path.join(dir, "e.sock");
	const front = net.createServer((c) => egress.serve(c));
	await new Promise<void>((resolve) => front.listen(sock, resolve));
	t.after(() => (front.close(), site.close(), egress.close(), fs.rmSync(dir, { recursive: true, force: true })));
	for (const n of [1_000_000, 8_000_000]) assert.deepEqual(await through(() => net.connect(sock), port, ca, n), { got: n, ended: true }, `${n} bytes`);
});

// What srt does to a tunnel's client socket when the site's side closes: destroy it, with bytes still queued. `drain` is how long the client
// pauses before it reads and how fast it reads after; the server side queues `size` bytes and destroys.
async function drained(t: import("node:test").TestContext, opts: { quietMs?: number; drainStallMs?: number; drainCeilingMs?: number; maxBytes?: number }, size: number, client: (s: net.Socket, count: (n: number) => void) => void, until: "client" | "server" = "client", after?: (egress: ReturnType<typeof createEgress>) => void, destroys = 1) {
	const dir = fs.mkdtempSync(path.join("/tmp", "pibots-ed-"));
	const egress = createEgress(opts);
	const sock = path.join(dir, "e.sock");
	let serverClosed!: () => void;
	const server = new Promise<void>((resolve) => (serverClosed = resolve));
	const front = net.createServer((c) => {
		egress.serve(c);
		c.on("close", () => serverClosed());
		c.write(Buffer.alloc(size, 97));
		// srt destroys with no error once for each of the site's `error` and `close`.
		for (let i = 0; i < destroys; i++) c.destroy();
		after?.(egress);
	});
	await new Promise<void>((resolve) => front.listen(sock, resolve));
	t.after(() => (front.close(), egress.close(), fs.rmSync(dir, { recursive: true, force: true })));
	let got = 0;
	const closed = new Promise<void>((resolve) => {
		const s = net.connect(sock);
		s.on("error", () => {});
		s.on("close", () => resolve());
		client(s, (n) => (got += n));
	});
	await (until === "server" ? server : closed);
	return got;
}

test("a destroy with bytes queued lets a client that pauses past quietMs and then reads slowly but steadily get every byte", async (t) => {
	const got = await drained(t, { quietMs: 200, drainStallMs: 10_000, drainCeilingMs: 20_000 }, 500_000, (s, count) => {
		s.pause();
		setTimeout(() => {
			let over = false;
			s.on("close", () => (over = true));
			const tick = () => {
				if (over) return;
				const b = s.read(16_384);
				if (b) count(b.length);
				else if (s.readableLength) count((s.read() as Buffer).length);
				setTimeout(tick, 40);
			};
			s.on("readable", () => {});
			tick();
		}, 700);
	});
	assert.equal(got, 500_000);
});

test("a client that never reads is destroyed by the ceiling, and so is one that takes a byte now and then but never shows progress", async (t) => {
	const t0 = Date.now();
	const never = await drained(t, { quietMs: 200, drainStallMs: 60_000, drainCeilingMs: 800 }, 5_000_000, (s) => s.pause(), "server");
	assert.ok(never < 5_000_000 && Date.now() - t0 < 5000, `never: ${never} bytes after ${Date.now() - t0} ms`);
	const t1 = Date.now();
	const drip = await drained(t, { quietMs: 200, drainStallMs: 60_000, drainCeilingMs: 800 }, 5_000_000, (s, count) => {
		s.pause();
		const id = setInterval(() => {
			const b = s.read(1);
			if (b) count(b.length);
		}, 50);
		setTimeout(() => clearInterval(id), 6000).unref();
		s.on("close", () => clearInterval(id));
	}, "server");
	assert.ok(drip < 5_000_000 && Date.now() - t1 < 5000, `slow: ${drip} bytes after ${Date.now() - t1} ms`);
});

test("two destroys in a row with no error (srt's site error, then its close) still let every byte out", async (t) => {
	const got = await drained(t, { drainStallMs: 10_000, drainCeilingMs: 20_000 }, 500_000, (s, count) => {
		s.pause();
		setTimeout(() => s.on("data", (d: Buffer) => count(d.length)).resume(), 500);
	}, "client", undefined, 2);
	assert.equal(got, 500_000);
});

test("close() and the byte cap each destroy a socket that is already lingering, at once", async (t) => {
	const t0 = Date.now();
	await drained(t, { drainStallMs: 60_000, drainCeilingMs: 60_000 }, 5_000_000, (s) => s.pause(), "server", (egress) => setTimeout(() => egress.close(), 300));
	assert.ok(Date.now() - t0 < 5000, `close(): ${Date.now() - t0} ms`);
	const t1 = Date.now();
	await drained(t, { drainStallMs: 60_000, drainCeilingMs: 60_000, maxBytes: 100_000 }, 5_000_000, (s) => s.pause(), "server");
	assert.ok(Date.now() - t1 < 5000, `cap: ${Date.now() - t1} ms`);
});
