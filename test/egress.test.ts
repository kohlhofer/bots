// The browser's egress (src/egress.ts): srt's proxy and address guard behind a CONNECT-only rule. Everything runs in
// process on loopback: the "guest" is a plain TCP client of a listener that hands each connection to the proxy, and the
// "site" is a TCP server the test runs. A name is made public-looking by an injected resolver and an `allow` of 127.0.0.1,
// the one test-only way the guard lets loopback through; without `allow` the same name must be refused.
import assert from "node:assert/strict";
import dc from "node:diagnostics_channel";
import net from "node:net";
import { after, test } from "node:test";
import type { LookupAddress } from "node:dns";
import type { NetworkInterfaceInfo } from "node:os";
import os from "node:os";
import { until } from "./helpers.ts";
import { ShellBoxes } from "../src/shell-container.ts";
import { createEgress, guardRefusesLoopbackName, LOOKUPS_PER_EGRESS, LOOKUPS_TOTAL, lookupsHeld, MAX_DIALS, type Egress, type EgressOptions } from "../src/egress.ts";

const closers: (() => void)[] = [];
after(() => {
	closers.forEach((c) => c());
	// The lookup gate is the process's: a lookup a test left hanging would starve the tests after it.
	assert.equal(lookupsHeld(), 0, "no lookup is left in the pool");
});

type Answers = Record<string, string[]>;
const resolver =
	(answers: Answers, delayMs = 0): NonNullable<EgressOptions["resolve"]> =>
	(host, _o, cb) => {
		const list = answers[host];
		setTimeout(() => (list ? cb(null, list.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))) : cb(Object.assign(new Error(`ENOTFOUND ${host}`), { code: "ENOTFOUND" }), [])), delayMs);
	};

/** A site: counts connections and the bytes it received, echoes, and optionally streams. */
async function site(stream?: { chunk: number; everyMs: number }) {
	const seen = { connections: 0, bytes: 0, firstAt: 0 };
	const server = net.createServer((s) => {
		seen.connections++;
		s.on("error", () => {});
		s.on("data", (d) => {
			if (!seen.firstAt) seen.firstAt = Date.now();
			seen.bytes += d.length;
			if (!stream) s.write(d);
		});
		if (stream) {
			const t = setInterval(() => s.write(Buffer.alloc(stream.chunk)), stream.everyMs);
			s.on("close", () => clearInterval(t));
		}
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	closers.push(() => server.close());
	return { port: (server.address() as net.AddressInfo).port, seen };
}

/** What the guest reaches: a listener that hands every connection to the egress. */
async function guest(egress: Egress) {
	const server = net.createServer((s) => egress.serve(s));
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	closers.push(() => (egress.close(), server.close()));
	return (server.address() as net.AddressInfo).port;
}

/** Sends `request`, returns the response head and everything after it until `end` ms of quiet. */
function exchange(port: number, request: string, wait = 300): Promise<{ head: string; rest: string; received: number; closed: boolean }> {
	return new Promise((resolve) => {
		const c = net.connect(port, "127.0.0.1");
		const chunks: Buffer[] = [];
		let closed = false;
		let timer: NodeJS.Timeout | undefined;
		const done = () => {
			const all = Buffer.concat(chunks).toString("latin1");
			const i = all.indexOf("\r\n\r\n");
			c.destroy();
			resolve({ head: i < 0 ? all : all.slice(0, i), rest: i < 0 ? "" : all.slice(i + 4), received: all.length, closed });
		};
		c.on("data", (d) => {
			chunks.push(d);
			clearTimeout(timer);
			timer = setTimeout(done, wait);
		});
		c.on("close", () => {
			closed = true;
			clearTimeout(timer);
			done();
		});
		c.on("error", () => {});
		c.write(request);
		timer = setTimeout(done, wait * 3);
	});
}
const connect = (host: string, port: number, extra = "") => `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n${extra}`;

test("a public-looking name reaches its site through CONNECT on the allowed port, and what the site echoes comes back", async () => {
	const s = await site();
	const egress = createEgress({ port: s.port, allow: ["127.0.0.1"], resolve: resolver({ "pub.test": ["127.0.0.1"] }) });
	const g = await guest(egress);
	const r = await exchange(g, connect("pub.test", s.port, "hello"));
	assert.match(r.head, /^HTTP\/1\.1 200 /);
	assert.equal(r.rest, "hello");
	assert.equal(s.seen.connections, 1);
	assert.deepEqual(egress.refused(), []);
});

test("a name that resolves to loopback, a private range, the tailnet or this Mac's own address is refused, and counted", async () => {
	const egress = createEgress({
		localAddresses: () => ["198.51.100.7", "2001:db8::7"],
		resolve: resolver({ "lo.test": ["127.0.0.1"], "lan.test": ["192.168.1.9"], "ten.test": ["10.0.0.5"], "tail.test": ["100.101.102.103"], "me.test": ["198.51.100.7"], "me6.test": ["2001:db8::7"], "nat.test": ["64:ff9b::7f00:1"], "ula.test": ["fd00::1"], "mapped.test": ["::ffff:127.0.0.1"], "gone.test": [], localhost: ["127.0.0.1"], "a.localhost": ["127.0.0.1"] }),
	});
	const g = await guest(egress);
	for (const name of ["lo.test", "lan.test", "ten.test", "tail.test", "me.test", "me6.test", "nat.test", "ula.test", "mapped.test", "gone.test"]) {
		const r = await exchange(g, connect(name, 443));
		assert.match(r.head, /^HTTP\/1\.1 403 /, name);
	}
	// The reserved loopback names resolve to loopback and are refused as any name is.
	for (const name of ["localhost", "a.localhost"]) assert.match((await exchange(g, connect(name, 443))).head, /^HTTP\/1\.1 403 /, name);
	const refused = egress.refused();
	assert.ok(refused.some((r) => r.target === "lo.test:443" && r.count === 1 && r.why === "address"));
	assert.ok(refused.some((r) => r.target === "me.test:443"));
});

test("the local-use NAT64 prefix 64:ff9b:1::/48 is refused, as a literal and as an answer", async () => {
	const egress = createEgress({ resolve: resolver({ "nat1.test": ["64:ff9b:1::c0a8:101"], "nat2.test": ["64:ff9b:1:ffff::1"] }) });
	const g = await guest(egress);
	for (const lit of ["[64:ff9b:1::c0a8:101]", "[64:ff9b:1::1]", "[64:ff9b:1:ffff::1]"]) assert.match((await exchange(g, connect(lit, 443))).head, /^HTTP\/1\.1 403 /, lit);
	for (const name of ["nat1.test", "nat2.test"]) assert.match((await exchange(g, connect(name, 443))).head, /^HTTP\/1\.1 403 /, name);
});

test("an answer with one denied address among public ones is refused whole, and nothing is dialed", async () => {
	const s = await site();
	const egress = createEgress({ port: s.port, allow: ["127.0.0.1"], resolve: resolver({ "mixed.test": ["127.0.0.1", "10.0.0.5"], "mixed2.test": ["10.0.0.5", "127.0.0.1"] }) });
	const g = await guest(egress);
	for (const name of ["mixed.test", "mixed2.test"]) assert.match((await exchange(g, connect(name, s.port, "SECRET"))).head, /^HTTP\/1\.1 403 /, name);
	assert.equal(s.seen.connections, 0, "the allowed address of a mixed answer is never connected");
	assert.equal(s.seen.bytes, 0);
});

test("a literal address is judged like a resolved one: IPv4, IPv6, v4-mapped and the spellings Chromium would normalize", async () => {
	const egress = createEgress({ localAddresses: () => ["198.51.100.7"] });
	const g = await guest(egress);
	for (const lit of ["127.0.0.1", "[::1]", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "10.0.0.1", "192.168.0.1", "172.16.5.5", "100.64.1.1", "169.254.169.254", "[fe80::1]", "[fd00::1]", "[::]", "0.0.0.0", "198.51.100.7", "2130706433", "127.1", "0x7f.0.0.1", "[64:ff9b::7f00:1]", "[2002:7f00:1::]", "224.0.0.1", "240.0.0.1"]) {
		const r = await exchange(g, connect(lit, 443));
		assert.match(r.head, /^HTTP\/1\.1 403 /, lit);
	}
});

test("a port other than 443 is refused, as are an absolute-form request and an Upgrade", async () => {
	const s = await site();
	const egress = createEgress({ allow: ["127.0.0.1"], resolve: resolver({ "pub.test": ["127.0.0.1"] }) });
	const g = await guest(egress);
	assert.match((await exchange(g, connect("pub.test", s.port))).head, /^HTTP\/1\.1 403 /);
	assert.match((await exchange(g, "GET http://pub.test/ HTTP/1.1\r\nHost: pub.test\r\n\r\n")).head, /^HTTP\/1\.1 403 /);
	assert.match((await exchange(g, "GET / HTTP/1.1\r\nHost: pub.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")).head, /^HTTP\/1\.1 403 /);
	assert.equal(s.seen.connections, 0);
	const why = Object.fromEntries(egress.refused().map((r) => [r.target, r.why]));
	assert.equal(why[`pub.test:${s.port}`], "port");
	assert.equal(why["pub.test:80"], "http");
});

test("bytes sent with the CONNECT head wait for the verdict: the site sees them only after the name was resolved and judged", async () => {
	const s = await site();
	const resolvedAt: number[] = [];
	const slow = resolver({ "pub.test": ["127.0.0.1"] }, 200);
	const egress = createEgress({ port: s.port, allow: ["127.0.0.1"], resolve: (h, o, cb) => slow(h, o, (e, a) => (resolvedAt.push(Date.now()), cb(e, a))) });
	const g = await guest(egress);
	const r = await exchange(g, connect("pub.test", s.port, "EARLY"), 500);
	assert.equal(r.rest, "EARLY");
	assert.ok(resolvedAt.length >= 1 && s.seen.firstAt >= resolvedAt[0], "the site's first byte came after the resolver answered");
});

test("a run's bytes through the proxy are capped: past the cap the tunnels are cut and new ones are not served", async () => {
	const s = await site({ chunk: 4096, everyMs: 5 });
	const egress = createEgress({ port: s.port, allow: ["127.0.0.1"], maxBytes: 50_000, resolve: resolver({ "pub.test": ["127.0.0.1"] }) });
	const g = await guest(egress);
	const r = await exchange(g, connect("pub.test", s.port), 1500);
	assert.ok(r.closed, "the tunnel was cut");
	assert.ok(r.received < 400_000, `received ${r.received}`);
	assert.ok(egress.bytes() > 50_000);
	assert.equal((await exchange(g, connect("pub.test", s.port))).received, 0, "a new connection is closed unserved");
});

test("a run's commands at once share its cap: each counts the others' bytes as they go, and a settled command counts once", async () => {
	const s = await site({ chunk: 1024, everyMs: 5 });
	const boxes = new ShellBoxes({ root: os.tmpdir(), egress: { port: s.port, allow: ["127.0.0.1"], maxBytes: 100_000, resolve: resolver({ "pub.test": ["127.0.0.1"] }) } });
	const a = boxes.runEgress("r1");
	const b = boxes.runEgress("r1");
	assert.equal(b.left, 100_000, "nothing used yet");
	const [ra, rb] = await Promise.all([exchange(await guest(a.egress), connect("pub.test", s.port), 1500), exchange(await guest(b.egress), connect("pub.test", s.port), 1500)]);
	assert.ok(ra.closed && rb.closed, "both cut");
	// Alone each would pass 100,000 before its cut; together they are cut near it.
	assert.ok(a.egress.bytes() < 90_000 && b.egress.bytes() < 90_000, `${a.egress.bytes()} and ${b.egress.bytes()}`);
	const used = boxes.usedBy("r1");
	assert.equal(used, a.egress.bytes() + b.egress.bytes(), "running commands are read live");
	a.settle();
	a.settle();
	b.settle();
	assert.equal(boxes.usedBy("r1"), used, "settled once each");
	const c = boxes.runEgress("r1");
	assert.ok(c.left <= 0, "the next command of the run has nothing left");
	const other = boxes.runEgress("r2");
	assert.equal(other.left, 100_000, "another run is not charged");
	c.egress.close();
	other.egress.close();
});

test("checkUrl: https, no user name, port 443 and no private literal", () => {
	const egress = createEgress();
	closers.push(() => egress.close());
	assert.deepEqual(egress.checkUrl("https://example.com/a?b=1#c"), { url: "https://example.com/a?b=1#c" });
	assert.deepEqual(egress.checkUrl("https://example.com:443/"), { url: "https://example.com/" });
	for (const bad of ["http://example.com/", "ftp://example.com/", "file:///etc/passwd", "javascript:alert(1)", "https://u:p@example.com/", "https://u@example.com/", "https://example.com:8443/", "https://127.0.0.1/", "https://[::1]/", "https://10.1.2.3/", "https://2130706433/", "https://[::ffff:7f00:1]/", "https://169.254.169.254/latest", "not a url", ""])
		assert.ok("refused" in egress.checkUrl(bad), bad);
	assert.ok("url" in egress.checkUrl("https://8.8.8.8/"), "a public literal is allowed");
});

const iface = (address: string, cidr: string): NetworkInterfaceInfo => ({ address, cidr, family: address.includes(":") ? "IPv6" : "IPv4", internal: false, mac: "00:00:00:00:00:00", netmask: "", scopeid: 0 }) as NetworkInterfaceInfo;

test("every interface's subnet is denied, not only its own address, and a network change is followed", async () => {
	let nets: Record<string, NetworkInterfaceInfo[]> = { en0: [iface("2001:db8:5:5:1::2", "2001:db8:5:5:1::2/64"), iface("203.0.113.9", "203.0.113.9/24")] };
	const answers = { "router.test": ["2001:db8:5:5::1"], "host.test": ["203.0.113.77"], "far.test": ["2001:db8:6::1"] };
	const egress = createEgress({ interfaces: () => nets, resolve: resolver(answers) });
	const g = await guest(egress);
	// A name answering inside the /64 or the /24 of an interface is a LAN host: refused and counted.
	for (const name of ["router.test", "host.test"]) assert.match((await exchange(g, connect(name, 443))).head, /^HTTP\/1\.1 403 /, name);
	assert.ok(egress.refused().some((r) => r.target === "router.test:443" && r.why === "address"));
	// Literals are judged the same way; an address outside every subnet is not denied by it.
	assert.ok("refused" in egress.checkUrl("https://[2001:db8:5:5::99]/"));
	assert.ok("refused" in egress.checkUrl("https://203.0.113.200/"));
	assert.ok("url" in egress.checkUrl("https://[2001:db8:6::1]/"));
	// The list is read at each check: when the Mac joins another network its subnet is denied from then on.
	nets = { en0: [iface("2001:db8:6::5", "2001:db8:6::5/64")] };
	assert.ok("refused" in egress.checkUrl("https://[2001:db8:6::1]/"));
	assert.ok("url" in egress.checkUrl("https://[2001:db8:5:5::99]/"));
	assert.match((await exchange(g, connect("far.test", 443))).head, /^HTTP\/1\.1 403 /);
});

test(".local and single-label names are refused before any lookup", async () => {
	let lookups = 0;
	const egress = createEgress({ resolve: (h, o, cb) => (lookups++, resolver({ "nas.local": ["8.8.8.8"], intranet: ["8.8.8.8"] })(h, o, cb)) });
	const g = await guest(egress);
	for (const name of ["nas.local", "NAS.LOCAL", "nas.local.", "printer.lan.local", "intranet", "intranet.", "router"]) assert.match((await exchange(g, connect(name, 443))).head, /^HTTP\/1\.1 403 /, name);
	assert.equal(lookups, 0, "none of them reached the resolver");
	assert.ok(egress.refused().some((r) => r.target === "nas.local:443" && r.why === "address"));
});

test("an interface with no CIDR or a very short prefix denies only its own address; the NAT64 and 6to4 forms are judged by the IPv4 they carry", () => {
	const nets = { utun1: [iface("203.0.113.9", "203.0.113.9/8"), iface("2001:db8::9", "2001:db8::9/32"), iface("198.51.100.4", null as unknown as string)] };
	const egress = createEgress({ interfaces: () => nets });
	closers.push(() => egress.close());
	assert.ok("refused" in egress.checkUrl("https://203.0.113.9/"), "its own address");
	assert.ok("url" in egress.checkUrl("https://203.5.5.5/"), "a /8 does not deny the rest of the /8");
	assert.ok("refused" in egress.checkUrl("https://198.51.100.4/"));
	assert.ok("url" in egress.checkUrl("https://[2001:db8:1::1]/"), "a /32 does not deny its range");
	assert.ok("url" in egress.checkUrl("https://[64:ff9b::808:808]/"), "NAT64 to a public IPv4");
	assert.ok("url" in egress.checkUrl("https://[2002:808:808::]/"), "6to4 to a public IPv4");
	for (const lit of ["[64:ff9b::7f00:1]", "[64:ff9b::a00:1]", "[2002:7f00:1::]", "[2002:c0a8:1::]"]) assert.ok("refused" in egress.checkUrl(`https://${lit}/`), lit);
});

test("the guard check `browser setup` runs refuses a name that resolves to loopback", async () => {
	assert.equal(await guardRefusesLoopbackName(), true);
});

// A guest sends a CONNECT and resets a few ms later, at the mux's open rate: srt notices the client left only after its dial
// settles and node cannot cancel a lookup, so what the egress itself holds in flight is what bounds the outbound sockets.
/** Plays CONNECT, then a reset 5 ms later, `n` times at `perSecond`. */
async function churn(port: number, target: string, targetPort: number, n: number, perSecond = 300) {
	for (let i = 0; i < n; i++) {
		const c = net.connect(port, "127.0.0.1");
		c.on("error", () => {});
		c.write(`CONNECT ${target}:${targetPort} HTTP/1.1\r\nHost: ${target}:${targetPort}\r\n\r\n`);
		setTimeout(() => c.destroy(), 5);
		await new Promise((r) => setTimeout(r, 1000 / perSecond));
	}
}
/** `n` CONNECTs whose clients stay, one every 2 ms. */
async function hold(port: number, target: string, targetPort: number, n: number) {
	const clients: net.Socket[] = [];
	for (let i = 0; i < n; i++) {
		const c = net.connect(port, "127.0.0.1");
		c.on("error", () => {});
		c.write(`CONNECT ${target}:${targetPort} HTTP/1.1\r\nHost: ${target}:${targetPort}\r\n\r\n`);
		clients.push(c);
		await new Promise((r) => setTimeout(r, 2));
	}
	return clients;
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Whether a connect to 127.0.0.2 hangs here (macOS: that address is not on the loopback interface, so nothing answers and nothing leaves the Mac). */
const hangs = await new Promise<boolean>((resolve) => {
	const c = net.connect(9, "127.0.0.2");
	c.on("error", () => resolve(false));
	c.on("connect", () => (c.destroy(), resolve(false)));
	setTimeout(() => (c.destroy(), resolve(true)), 300);
});

test("lookups that never answer: at most MAX_DIALS are in flight whatever the guest opens (LOOKUPS_PER_EGRESS inside the resolver, the rest waiting for the gate), the rest are refused and counted as busy, and a slot returns when its lookup does", async () => {
	const waiting: (() => void)[] = [];
	let started = 0;
	const egress = createEgress({
		resolve: (_h, _o, cb) => {
			started++;
			waiting.push(() => cb(null, [{ address: "10.0.0.1", family: 4 }]));
		},
	});
	const g = await guest(egress);
	const held = await hold(g, "pub.test", 443, 150);
	await pause(100);
	assert.equal(started, LOOKUPS_PER_EGRESS, "the lookups that started are the gate's");
	assert.deepEqual(egress.lookups(), { inPool: LOOKUPS_PER_EGRESS, queued: MAX_DIALS - LOOKUPS_PER_EGRESS });
	assert.equal(egress.dialing().slots, MAX_DIALS);
	assert.equal(egress.dialing().sockets, MAX_DIALS, "and one connecting socket for each");
	const busy = egress.refused().find((r) => r.why === "busy");
	assert.ok(busy && busy.count >= 60, `refused as busy: ${busy?.count}`);
	// A CONNECT past the limit is answered at once with the egress's usual 403.
	assert.match((await exchange(g, connect("other.test", 443))).head, /^HTTP\/1\.1 403 /);
	// The lookups answer (with a private address: refused): the slots are free and a new CONNECT is served again.
	while (waiting.length) {
		waiting.splice(0).forEach((f) => f());
		await pause(20);
	}
	await pause(100);
	assert.equal(started, MAX_DIALS, "every queued lookup ran once its turn came");
	assert.deepEqual(egress.dialing(), { slots: 0, sockets: 0 });
	assert.equal(lookupsHeld(), 0);
	const before = started;
	await exchange(g, connect("again.test", 443));
	assert.equal(started, before + 1, "a CONNECT after they settled is looked up");
	held.forEach((c) => c.destroy());
	waiting.splice(0).forEach((f) => f());
	await pause(20);
});

test("a lookup that outlasts LOOKUP_MS refuses its CONNECT, but its slot is held until the resolver answers", async () => {
	let answer: (() => void) | undefined;
	const egress = createEgress({ lookupMs: 150, resolve: (_h, _o, cb) => void (answer = () => cb(null, [{ address: "10.0.0.1", family: 4 }])) });
	const g = await guest(egress);
	const r = await exchange(g, connect("slow.test", 443), 600);
	assert.match(r.head, /^HTTP\/1\.1 502 /, "the CONNECT is refused when the time is up");
	assert.ok(egress.refused().some((x) => x.target === "slow.test:443" && x.why === "lookup"));
	assert.equal(egress.dialing().slots, 1, "the lookup is still running, so the slot is kept");
	answer!();
	await pause(50);
	assert.equal(egress.dialing().slots, 0);
});

test("dials that never complete, by name and by literal address: at most MAX_DIALS sockets dial, each is cut at DIAL_MS, and the slots come back", { skip: !hangs && "127.0.0.2 answers here" }, async () => {
	const egress = createEgress({ port: 9, dialMs: 700, allow: ["127.0.0.2"], resolve: resolver({ "hole.test": ["127.0.0.2"] }) });
	const g = await guest(egress);
	for (const target of ["hole.test", "127.0.0.2"]) {
		await churn(g, target, 9, 150);
		const d = egress.dialing();
		assert.ok(d.slots <= MAX_DIALS && d.sockets <= MAX_DIALS && d.sockets >= 60, `${target}: ${JSON.stringify(d)}`);
		assert.ok(egress.refused().some((r) => r.why === "busy"));
		await pause(900);
		assert.deepEqual(egress.dialing(), { slots: 0, sockets: 0 }, `${target}: the dials were cut`);
	}
	// Free again: a CONNECT is not refused as busy.
	const busy = egress.refused().find((r) => r.why === "busy")!.count;
	await exchange(g, connect("hole.test", 9), 100);
	assert.equal(egress.refused().find((r) => r.why === "busy")!.count, busy);
});

test("plain http and an Upgrade start no lookup and no dial, whatever the rate", async () => {
	let lookups = 0;
	const egress = createEgress({ resolve: (_h, _o, cb) => (lookups++, cb(null, [])) });
	const g = await guest(egress);
	for (let i = 0; i < 100; i++) {
		const c = net.connect(g, "127.0.0.1");
		c.on("error", () => {});
		c.write(`GET http://pub${i}.test/ HTTP/1.1\r\nHost: pub${i}.test\r\n\r\n`);
		setTimeout(() => c.destroy(), 5);
	}
	await pause(200);
	assert.equal(lookups, 0);
	assert.deepEqual(egress.dialing(), { slots: 0, sockets: 0 });
});

test("a page load of 120 hosts, at most 60 opening at once, each answered fast, is not refused", async () => {
	const s = await site();
	const egress = createEgress({ port: s.port, allow: ["127.0.0.1"], resolve: resolver(Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`h${i}.test`, ["127.0.0.1"]])), 5) });
	const g = await guest(egress);
	const heads: string[] = [];
	for (let wave = 0; wave < 2; wave++) heads.push(...(await Promise.all(Array.from({ length: 60 }, (_, i) => exchange(g, connect(`h${wave * 60 + i}.test`, s.port), 300).then((r) => r.head)))));
	assert.equal(heads.filter((h) => /^HTTP\/1\.1 200 /.test(h)).length, 120);
	assert.equal(egress.refused().length, 0);
	assert.deepEqual(egress.dialing(), { slots: 0, sockets: 0 });
});

// The lookup gate (src/egress.ts): dns.lookup holds a thread of libuv's pool, shared by the whole process, until the OS
// resolver gives up, and node cannot cancel it. These tests count what is inside the injected resolver.
assert.equal(LOOKUPS_TOTAL, 2 * LOOKUPS_PER_EGRESS, "the gate tests assume two browsers fill the total");

/** A resolver whose answers the test gives: `inside` is what has started and not yet answered. */
function hung(answer: LookupAddress[] = [{ address: "10.0.0.1", family: 4 }]) {
	const waiting: { host: string; answer: () => void; fail: () => void }[] = [];
	const r = {
		started: [] as string[],
		inside: () => waiting.length,
		resolve: ((host, _o, cb) => {
			r.started.push(host);
			const w = { host, answer: () => cb(null, answer), fail: () => cb(Object.assign(new Error("ESERVFAIL"), { code: "ESERVFAIL" }), []) };
			waiting.push(w);
		}) as NonNullable<EgressOptions["resolve"]>,
		/** Answers the lookups inside now (new ones that start meanwhile stay), oldest first. */
		settle(n = waiting.length) {
			for (const w of waiting.splice(0, n)) w.answer();
		},
		fail(n = waiting.length) {
			for (const w of waiting.splice(0, n)) w.fail();
		},
		async drain() {
			while (waiting.length) {
				r.settle();
				await pause(10);
			}
		},
	};
	return r;
}

test("the gate: one egress never has more than LOOKUPS_PER_EGRESS lookups inside the resolver, another's starts at once and completes, and the total is not used up by one", async () => {
	const a = hung();
	const b = hung();
	const ea = createEgress({ resolve: a.resolve });
	const eb = createEgress({ resolve: b.resolve });
	try {
		const ga = await guest(ea);
		const gb = await guest(eb);
		const held = await hold(ga, "a.test", 443, 30);
		await pause(100);
		assert.equal(a.inside(), LOOKUPS_PER_EGRESS);
		assert.deepEqual(ea.lookups(), { inPool: LOOKUPS_PER_EGRESS, queued: 30 - LOOKUPS_PER_EGRESS });
		assert.equal(lookupsHeld(), LOOKUPS_PER_EGRESS);
		// B is not behind A's queue.
		const t0 = Date.now();
		const rb = exchange(gb, connect("b.test", 443), 600);
		await until(() => b.started.length === 1);
		assert.ok(Date.now() - t0 < 200, "B's lookup started at once");
		b.settle();
		assert.match((await rb).head, /^HTTP\/1\.1 403 /, "and completed (answered with a private address)");
		// A's turns come one at a time: it never goes over its number while it drains.
		let most = 0;
		while (a.inside() || ea.lookups().queued) {
			most = Math.max(most, a.inside());
			a.settle(1);
			await pause(5);
		}
		assert.equal(most, LOOKUPS_PER_EGRESS);
		assert.equal(a.started.length, 30);
		held.forEach((c) => c.destroy());
	} finally {
		await a.drain();
		await b.drain();
		ea.close();
		eb.close();
	}
	assert.equal(lookupsHeld(), 0);
});

test("the gate: queued lookups are served round-robin per egress, so one egress with a long queue cannot take another's turn", async () => {
	const rs = [hung(), hung(), hung()];
	const es = rs.map((r) => createEgress({ resolve: r.resolve }));
	try {
		const [ga, gb, gc] = await Promise.all(es.map((e) => guest(e)));
		const clients = [...(await hold(ga, "a.test", 443, 2 * LOOKUPS_PER_EGRESS)), ...(await hold(gb, "b.test", 443, 2 * LOOKUPS_PER_EGRESS))];
		await pause(50);
		assert.deepEqual([rs[0].inside(), rs[1].inside()], [LOOKUPS_PER_EGRESS, LOOKUPS_PER_EGRESS], "A and B fill the total");
		clients.push(...(await hold(gc, "c.test", 443, 2)));
		await pause(50);
		assert.equal(rs[2].started.length, 0, "C waits: the total is used");
		// Two places free up in A: one goes to A's own queue, one to C, whichever came first.
		rs[0].settle(2);
		await pause(50);
		assert.deepEqual([rs[0].started.length - LOOKUPS_PER_EGRESS, rs[2].started.length], [1, 1], "A's queue and C each took one");
		clients.forEach((c) => c.destroy());
	} finally {
		for (const r of rs) await r.drain();
		es.forEach((e) => e.close());
	}
	assert.equal(lookupsHeld(), 0);
});

test("the gate: a queued lookup is refused at LOOKUP_MS and when its egress closes, and neither ever calls the resolver; those inside keep their place until they answer", async () => {
	const r = hung();
	const e = createEgress({ lookupMs: 200, resolve: r.resolve });
	const g = await guest(e);
	const heads = Array.from({ length: LOOKUPS_PER_EGRESS + 3 }, (_, i) => exchange(g, connect(`q${i}.test`, 443), 900));
	await pause(100);
	assert.equal(r.started.length, LOOKUPS_PER_EGRESS);
	assert.equal(e.lookups().queued, 3);
	const answers = await Promise.all(heads);
	assert.equal(answers.filter((a) => /^HTTP\/1\.1 502 /.test(a.head)).length, LOOKUPS_PER_EGRESS + 3, "all of them refused at the time");
	assert.equal(r.started.length, LOOKUPS_PER_EGRESS, "the queued were never looked up");
	assert.equal(e.lookups().queued, 0);
	assert.equal(e.refused().filter((x) => x.why === "lookup").length, LOOKUPS_PER_EGRESS + 3);
	assert.equal(lookupsHeld(), LOOKUPS_PER_EGRESS, "the ones inside still hold their places");
	await r.drain();
	assert.equal(lookupsHeld(), 0);
	assert.equal(e.dialing().slots, 0);
	// And on close.
	const r2 = hung();
	const e2 = createEgress({ resolve: r2.resolve });
	const g2 = await guest(e2);
	const held = await hold(g2, "c.test", 443, LOOKUPS_PER_EGRESS + 5);
	await pause(50);
	assert.equal(e2.lookups().queued, 5);
	e2.close();
	await pause(50);
	assert.equal(e2.lookups().queued, 0);
	assert.equal(r2.started.length, LOOKUPS_PER_EGRESS, "no queued lookup started");
	assert.equal(lookupsHeld(), LOOKUPS_PER_EGRESS);
	await r2.drain();
	assert.equal(r2.started.length, LOOKUPS_PER_EGRESS, "and none starts when the others answer");
	held.forEach((c) => c.destroy());
	e.close();
	assert.equal(lookupsHeld(), 0);
});

test("the gate: after an egress closes with its lookups hung inside, a new one gets what is left of the total, and everything is counted back to zero when they finally answer", async () => {
	const a = hung();
	const ea = createEgress({ resolve: a.resolve });
	const ga = await guest(ea);
	const heldA = await hold(ga, "a.test", 443, LOOKUPS_PER_EGRESS + 2);
	await pause(50);
	ea.close();
	heldA.forEach((c) => c.destroy());
	assert.equal(lookupsHeld(), LOOKUPS_PER_EGRESS, "a closed egress's lookups are threads still held");
	const c = hung();
	const ec = createEgress({ resolve: c.resolve });
	const gc = await guest(ec);
	const heldC = await hold(gc, "c.test", 443, 3 * LOOKUPS_PER_EGRESS);
	await pause(50);
	assert.ok(c.inside() >= LOOKUPS_TOTAL - LOOKUPS_PER_EGRESS, `C got ${c.inside()}`);
	assert.ok(lookupsHeld() <= LOOKUPS_TOTAL);
	heldC.forEach((x) => x.destroy());
	await c.drain();
	await a.drain();
	assert.equal(lookupsHeld(), 0);
	ec.close();
});

test("the gate: no place is given back twice or left held, whichever way a lookup ends", async () => {
	const check = (e: Egress, held: number, msg: string) => {
		assert.equal(lookupsHeld(), held, msg);
		assert.ok(lookupsHeld() >= 0 && e.lookups().inPool >= 0, `${msg}: never below zero`);
	};
	// A refusal in the filter: no lookup, nothing held.
	{
		const r = hung();
		const e = createEgress({ resolve: r.resolve });
		const g = await guest(e);
		await exchange(g, connect("x.test", 80));
		await exchange(g, connect("nas.local", 443));
		assert.equal(r.started.length, 0);
		check(e, 0, "refused in the filter");
		e.close();
	}
	// The client goes while its lookup is queued: dropped, never looked up; goes while inside: held until the resolver answers.
	{
		const r = hung();
		const e = createEgress({ resolve: r.resolve });
		const g = await guest(e);
		const clients = await hold(g, "x.test", 443, LOOKUPS_PER_EGRESS + 1);
		await pause(50);
		clients[LOOKUPS_PER_EGRESS].destroy();
		await pause(50);
		assert.equal(e.lookups().queued, 0, "the queued one left with its client");
		clients[0].destroy();
		await pause(50);
		check(e, LOOKUPS_PER_EGRESS, "client gone while inside");
		await r.drain();
		check(e, 0, "and answered");
		assert.equal(r.started.length, LOOKUPS_PER_EGRESS, "the dropped one never ran");
		assert.equal(e.dialing().slots, 0);
		clients.forEach((c) => c.destroy());
		e.close();
	}
	// A lookup error, and a resolver that answers twice.
	{
		const r = hung();
		const e = createEgress({ resolve: r.resolve });
		const g = await guest(e);
		const x = exchange(g, connect("err.test", 443), 400);
		await until(() => r.inside() === 1);
		r.fail();
		assert.match((await x).head, /^HTTP\/1\.1 502 /);
		check(e, 0, "lookup error");
		let twice: (() => void) | undefined;
		const e2 = createEgress({ resolve: (_h, _o, cb) => void (twice = () => (cb(null, [{ address: "10.0.0.1", family: 4 }]), cb(null, [{ address: "10.0.0.1", family: 4 }]))) });
		const g2 = await guest(e2);
		const y = exchange(g2, connect("twice.test", 443), 300);
		await until(() => twice !== undefined);
		twice!();
		await y;
		check(e2, 0, "answered twice");
		e.close();
		e2.close();
	}
	// An answer after the refusal at LOOKUP_MS.
	{
		const r = hung();
		const e = createEgress({ lookupMs: 100, resolve: r.resolve });
		const g = await guest(e);
		assert.match((await exchange(g, connect("late.test", 443), 500)).head, /^HTTP\/1\.1 502 /);
		check(e, 1, "refused but still inside");
		r.settle();
		await pause(20);
		check(e, 0, "late answer");
		assert.equal(e.dialing().slots, 0);
		e.close();
	}
	// The egress closes with lookups queued and inside.
	{
		const r = hung();
		const e = createEgress({ resolve: r.resolve });
		const g = await guest(e);
		const clients = await hold(g, "x.test", 443, LOOKUPS_PER_EGRESS + 2);
		await pause(50);
		e.close();
		check(e, LOOKUPS_PER_EGRESS, "closed mid-queue and mid-pool");
		r.settle();
		await pause(20);
		check(e, 0, "answers after the close");
		clients.forEach((c) => c.destroy());
	}
});

test("two egresses dialing in the same turns beside unrelated sockets: none of theirs is claimed by the other or taken from outside, and closing one destroys only its own", async () => {
	const s = await site();
	const a = hung();
	const b = hung();
	const ea = createEgress({ resolve: a.resolve });
	const eb = createEgress({ resolve: b.resolve });
	const unrelated: net.Socket[] = [];
	const clients: net.Socket[] = [];
	try {
		const ga = await guest(ea);
		const gb = await guest(eb);
		for (let i = 0; i < 10; i++) {
			for (const [g, name] of [[ga, "a"], [gb, "b"]] as const) {
				const c = net.connect(g, "127.0.0.1");
				c.on("error", () => {});
				c.write(`CONNECT ${name}${i}.test:443 HTTP/1.1\r\nHost: x\r\n\r\n`);
				clients.push(c);
				const u = net.connect(s.port, "127.0.0.1");
				u.on("error", () => {});
				unrelated.push(u);
			}
			await pause(2);
		}
		await pause(100);
		assert.equal(ea.dialing().sockets, 10);
		assert.equal(eb.dialing().sockets, 10);
		ea.close();
		await pause(100);
		assert.equal(eb.dialing().sockets, 10, "B's sockets are alive");
		assert.ok(unrelated.every((u) => !u.destroyed), "no unrelated socket was taken");
		assert.equal(s.seen.connections, 20);
	} finally {
		await a.drain();
		await b.drain();
		clients.forEach((c) => c.destroy());
		unrelated.forEach((u) => u.destroy());
		eb.close();
		ea.close();
	}
});

test("a diagnostics-channel message that is not a socket, even one that throws, leaves the claim for the real socket and ends nothing", async () => {
	const s = await site();
	let published = 0;
	const junk = () => {
		if (published++ % 4 !== 0) return;
		dc.channel("net.client.socket").publish({ socket: {} });
		dc.channel("net.client.socket").publish(null);
		dc.channel("net.client.socket").publish({ get socket(): never { throw new Error("hostile"); } });
	};
	// Subscribed before the egress's own, so it runs first with the claim armed.
	dc.subscribe("net.client.socket", junk);
	const egress = createEgress({ port: s.port, allow: ["127.0.0.1"], resolve: resolver({ "pub.test": ["127.0.0.1"] }) });
	try {
		const g = await guest(egress);
		const r = await exchange(g, connect("pub.test", s.port, "hi"));
		assert.match(r.head, /^HTTP\/1\.1 200 /);
		assert.equal(r.rest, "hi");
	} finally {
		dc.unsubscribe("net.client.socket", junk);
	}
	assert.equal(lookupsHeld(), 0);
});

test("DIAL_MS counts from the moment the address is handed to the socket: a name that takes longer than the dial time to resolve still connects", async () => {
	const s = await site();
	const egress = createEgress({ port: s.port, dialMs: 250, allow: ["127.0.0.1"], resolve: resolver({ "slowname.test": ["127.0.0.1"] }, 600) });
	const g = await guest(egress);
	const r = await exchange(g, connect("slowname.test", s.port, "hi"), 500);
	assert.match(r.head, /^HTTP\/1\.1 200 /, "the lookup's time did not eat the connect's");
	assert.equal(r.rest, "hi");
});
