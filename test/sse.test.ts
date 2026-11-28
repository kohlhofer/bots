import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Bus, BUS_SUBSCRIBERS_WARN } from "../src/events.ts";
import { SSE_MAX_BUFFERED, sseWrite, type SseRes } from "../src/sse.ts";

/** A response whose client never reads: every write stays buffered. */
class SlowRes implements SseRes {
	writableLength = 0;
	destroyed = false;
	writes = 0;
	write(chunk: string): boolean {
		this.writes++;
		this.writableLength += Buffer.byteLength(chunk);
		return false;
	}
	destroy(): void {
		this.destroyed = true;
	}
}

test("a client that stops reading is dropped once it holds more than SSE_MAX_BUFFERED, and gets nothing after", () => {
	const bus = new Bus();
	const slow = new SlowRes();
	const fast = new SlowRes();
	const offSlow = bus.subscribe((e) => sseWrite(slow, `data: ${JSON.stringify(e)}\n\n`));
	// A client that reads: its buffer drains after each write.
	const offFast = bus.subscribe((e) => {
		sseWrite(fast, `data: ${JSON.stringify(e)}\n\n`);
		fast.writableLength = 0;
	});
	const answer = "x".repeat(100 * 1024);
	for (let i = 0; i < 30; i++) bus.emitBots("run.live", "example", "01RUN", { text: answer });
	assert.equal(slow.destroyed, true);
	assert.ok(slow.writes <= Math.ceil(SSE_MAX_BUFFERED / answer.length) + 1, `${slow.writes} writes`);
	const at = slow.writes;
	bus.emitBots("run.live", "example", "01RUN", { text: answer });
	assert.equal(slow.writes, at, "a dropped client is not written again");
	assert.equal(fast.destroyed, false);
	assert.equal(fast.writes, 31);
	offSlow();
	offFast();
	assert.equal(bus.subscribers, 0);
});

test("over a real socket, a client that never reads is cut and the server's response closes", async () => {
	const closed: Promise<unknown[]>[] = [];
	let dropped = -1;
	const server = http.createServer((req, res) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		closed.push(once(res, "close"));
		const frame = `data: ${"y".repeat(64 * 1024)}\n\n`;
		// Writes as fast as the loop turns, as run.live does to a page that stopped reading, until sseWrite drops it.
		const pump = (n: number) => {
			if (n > 4000) return res.destroy(new Error("never dropped"));
			if (sseWrite(res, frame)) setImmediate(() => pump(n + 1));
			else dropped = res.writableLength;
		};
		pump(0);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const { port } = server.address() as AddressInfo;
		const req = http.get({ host: "127.0.0.1", port, path: "/" });
		const [res] = (await once(req, "response")) as [http.IncomingMessage];
		res.pause();
		req.on("error", () => {});
		res.on("error", () => {});
		while (!closed.length) await new Promise((r) => setImmediate(r));
		await closed[0];
		req.destroy();
		assert.ok(dropped > SSE_MAX_BUFFERED, "dropped by sseWrite, past the limit, not by the cap on the pump");
	} finally {
		server.closeAllConnections();
		server.close();
	}
});

test("subscribers that pile up past BUS_SUBSCRIBERS_WARN raise one MaxListenersExceededWarning; none is refused", async () => {
	const bus = new Bus();
	const offs = [];
	for (let i = 0; i < BUS_SUBSCRIBERS_WARN; i++) offs.push(bus.subscribe(() => {}));
	const warned = once(process, "warning");
	let got = 0;
	offs.push(bus.subscribe(() => got++));
	const [w] = (await warned) as [Error];
	assert.equal(w.name, "MaxListenersExceededWarning");
	bus.emitBots("x", null, null);
	assert.equal(got, 1);
	assert.equal(bus.subscribers, BUS_SUBSCRIBERS_WARN + 1);
	for (const off of offs) off();
});
