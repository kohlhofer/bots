// The host's DevTools reader (src/browser-cdp.ts) behind the guest's `/cdp` stream: what the guest sends there is untrusted and
// costs this process a read, an index, a copy and a JSON.parse for each message, and flow control bounds only what is in flight.
// So the reader takes its input through two buckets (bytes and messages) and stops reading until they have refilled: a delay,
// never a violation. The flood through the whole host end, with its cost on the event loop, is in test/browser-throttle.test.ts.
import assert from "node:assert/strict";
import net from "node:net";
import { after, test } from "node:test";
import { Cdp, CDP_RATES, MAX_CDP_MESSAGE, type CdpRates } from "../src/browser-cdp.ts";
import { sleep, until } from "./helpers.ts";

const cleanup: (() => void)[] = [];
after(() => cleanup.forEach((f) => f()));

/** A Cdp on one end of a loopback connection and the other end for the test to write to; `events` counts what reached a listener. */
async function pair(rates?: CdpRates, max = MAX_CDP_MESSAGE) {
	const server = net.createServer();
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const client = net.connect((server.address() as net.AddressInfo).port, "127.0.0.1");
	client.on("error", () => {});
	const [host] = await Promise.all([new Promise<net.Socket>((r) => server.once("connection", r)), new Promise<void>((r) => client.once("connect", r))]);
	host.pause();
	const violations: string[] = [];
	const cdp = new Cdp(host, (w) => violations.push(w), max, rates);
	let events = 0;
	cdp.on(() => events++);
	const stop = () => (cdp.close(), client.destroy(), host.destroy(), server.close());
	cleanup.push(stop);
	return { cdp, client, violations, events: () => events, stop };
}
const write = (c: net.Socket, b: Buffer) => new Promise<void>((r) => (c.write(b) ? r() : c.once("drain", () => r())));
const event = Buffer.from('{"method":"Page.x","params":{}}\0');

test("a flood of packed tiny messages and of packed events is delayed to the message rate and none is lost or called a violation", async () => {
	const rates: CdpRates = { bytes: [1 << 30, 1 << 30], messages: [500, 4000] };
	const a = await pair(rates);
	const total = 12_000;
	const chunk = Buffer.concat(Array.from({ length: 1000 }, () => event));
	const t0 = performance.now();
	for (let i = 0; i < total / 1000; i++) await write(a.client, chunk);
	await sleep(1200);
	const early = a.events();
	const seconds = (performance.now() - t0) / 1000;
	// The burst is 500 and the rate 4,000 a second; what was parsed so far is at most those, with a chunk of 1,000 of overshoot.
	assert.ok(early <= 500 + 4000 * seconds + 1500, `${early} events after ${seconds.toFixed(2)} s, over the rate`);
	assert.ok(early < total, "the flood was held back");
	await until(() => a.events() === total, 6000, "every message to arrive in the end");
	assert.ok(a.cdp.waited > 1000, `the reader stopped for ${a.cdp.waited} ms`);
	assert.deepEqual(a.violations, []);
});

test("a long message is delayed to the byte rate: it arrives whole, later, and the reader answers again after it", async () => {
	const rates: CdpRates = { bytes: [1 << 20, 1 << 20], messages: [1e6, 1e6] };
	const a = await pair(rates);
	const msg = Buffer.concat([Buffer.from('{"id":1,"result":{"a":"'), Buffer.alloc(3 << 20, "x"), Buffer.from('"}}\0')]);
	const got = a.cdp.send("X.y");
	got.catch(() => {});
	const t0 = performance.now();
	// The command's id is 1, as the message above answers.
	for (let i = 0; i < msg.length; i += 65536) await write(a.client, msg.subarray(i, i + 65536));
	const result = (await got) as { a: string };
	const seconds = (performance.now() - t0) / 1000;
	assert.equal(result.a.length, 3 << 20);
	assert.ok(seconds >= 1.5 && seconds < 5, `3 MiB at 1 MiB a second with a burst of 1 MiB took ${seconds.toFixed(2)} s`);
	assert.deepEqual(a.violations, []);
	const next = a.cdp.send("X.z");
	a.client.write('{"id":2,"result":{"ok":true}}\0');
	assert.deepEqual(await next, { ok: true });
});

test("at the production rates a 32 MiB message arrives at once and 2,000 small replies a second are never delayed", async () => {
	const a = await pair();
	assert.deepEqual(CDP_RATES.bytes, [MAX_CDP_MESSAGE, 8 * 1024 * 1024]);
	let id = 0;
	// 2,000 small evaluate replies a second for 2 s: the measured legitimate peak.
	const replies: Promise<unknown>[] = [];
	for (let second = 0; second < 2; second++) {
		const start = performance.now();
		for (let i = 0; i < 2000; i++) {
			replies.push(a.cdp.send("Runtime.evaluate").catch(() => {}));
			a.client.write(`{"id":${++id},"result":{"result":{"type":"number","value":${i}}}}\0`);
			if (i % 100 === 99) await sleep(Math.max(0, start + ((i + 1) * 1000) / 2000 - performance.now()));
		}
	}
	await Promise.all(replies);
	assert.equal(a.cdp.waited, 0, "no reply was delayed");
	const big = a.cdp.send("Page.captureScreenshot");
	const msg = Buffer.concat([Buffer.from(`{"id":${++id},"result":{"data":"`), Buffer.alloc(MAX_CDP_MESSAGE - 100, "x"), Buffer.from('"}}\0')]);
	const t0 = performance.now();
	for (let i = 0; i < msg.length; i += 1 << 20) await write(a.client, msg.subarray(i, i + (1 << 20)));
	await big;
	assert.ok(performance.now() - t0 < 3000, `a message of 32 MiB took ${Math.round(performance.now() - t0)} ms`);
	assert.deepEqual(a.violations, []);
});

test("a message over the cap and a message that is not JSON still end the connection, as before", async () => {
	const a = await pair(undefined, 1000);
	a.client.write(Buffer.alloc(2000, "x"));
	await until(() => a.violations.length > 0, 2000);
	assert.match(a.violations[0], /over 1000 bytes/);
	const b = await pair();
	b.client.write("not json\0");
	await until(() => b.violations.length > 0, 2000);
	assert.equal(b.violations[0], "a message that is not JSON");
});
