// A hostile guest in a process of its own (test/browser-throttle.test.ts), so that what it costs the host is the host's: it sends
// one kind of frame as fast as the socket takes it, for as long as it is told, answers the host's SETTINGS and PINGs like a client
// that reads, and, beside the flood, sends a legitimate stream (a numbered byte pattern in DATA frames of 100 bytes on one /p
// stream, which the far end echoes) and checks that what comes back is that pattern, in order, with nothing lost.
// "legit" sends only the legitimate stream, flat out. FLOOD_NOACK=1: it does not answer the host's PINGs. FLOOD_GRACE: ms to wait at the end for the echo of all that was sent (default 200).
// "cdp-long", "cdp-tiny" and "cdp-event" flood stream 1, the DevTools stream, with DATA frames of 16 KB that carry one long JSON message, messages of `{}` packed in, or packed unsolicited events (the stream's own bytes, whole messages across frames).
// usage: node h2-flooder.ts <socket> <small|update|ping|settings|open|all|legit|none|cdp-long|cdp-tiny|cdp-event> <ms>
// It prints one JSON line when done: {sent, echoed, bad, flooded}. It leaves when its stdin closes (the test's end, however it ends).
import net from "node:net";
import { F, frame, open, PREFACE, req, settings, T, u32 } from "./h2-frames.ts";

const [, , path, kind, ms] = process.argv;
process.stdin.on("end", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));
process.stdin.resume();
const s = net.connect(path);
s.on("error", () => process.exit(0));
s.on("close", () => process.exit(0));
const win = { init: 65535, conn: 65535, streams: new Map<number, number>() };
let buf = Buffer.alloc(0);
let owed = 0;
let echoed = 0,
	bad = 0;
const pattern = (n: number) => n % 251;
s.on("data", (d) => {
	buf = buf.length ? Buffer.concat([buf, d]) : d;
	while (buf.length >= 9) {
		const len = buf.readUIntBE(0, 3),
			type = buf[3],
			flags = buf[4],
			id = buf.readUInt32BE(5) & 0x7fffffff;
		if (buf.length < 9 + len) break;
		const p = buf.subarray(9, 9 + len);
		buf = buf.subarray(9 + len);
		if (type === T.SETTINGS && !(flags & F.ACK)) {
			s.write(frame(T.SETTINGS, F.ACK, 0));
			for (let o = 0; o + 6 <= p.length; o += 6)
				if (p.readUInt16BE(o) === 4) {
					const delta = p.readUInt32BE(o + 2) - win.init;
					win.init += delta;
					for (const [k, v] of win.streams) win.streams.set(k, v + delta);
				}
		}
		if (type === T.PING && !(flags & F.ACK) && !process.env.FLOOD_NOACK) s.write(frame(T.PING, F.ACK, 0, p));
		if (type === T.WU) {
			const inc = p.readUInt32BE(0) & 0x7fffffff;
			if (id === 0) win.conn += inc;
			else win.streams.set(id, (win.streams.get(id) ?? win.init) + inc);
		}
		if (type === T.DATA && id === 3) {
			for (let i = 0; i < p.length; i++) if (p[i] !== pattern(echoed + i)) bad++;
			echoed += p.length;
			owed += p.length;
		}
	}
	// The windows the host gave for what came back are given again, as a client that reads does.
	if (owed >= 8192) {
		s.write(Buffer.concat([frame(T.WU, 0, 0, u32(owed)), frame(T.WU, 0, 3, u32(owed))]));
		owed = 0;
	}
});

const drained = () =>
	new Promise<void>((r) => {
		const done = () => (s.off("drain", done), s.off("close", done), r());
		s.once("drain", done);
		s.once("close", done);
	});
let sent = 0,
	flooded = 0;
// What the DevTools stream is flooded with, as one repeating run of bytes.
// FLOOD_CDP=long|tiny|event|mix adds that flood on stream 1 to any kind (with "all": every rate at once).
const cdpKind = kind.startsWith("cdp-") ? kind : process.env.FLOOD_CDP ? `cdp-${process.env.FLOOD_CDP}` : "";
const unit = (() => {
	if (cdpKind === "cdp-long") return Buffer.concat([Buffer.from('{"a":"'), Buffer.alloc(1 << 20, "x"), Buffer.from('"}\0')]);
	if (cdpKind === "cdp-mix") return Buffer.concat([Buffer.from('{"a":"'), Buffer.alloc(256 << 10, "x"), Buffer.from('"}\0'), Buffer.from("{}\0".repeat(5461)), Buffer.from('{"method":"Page.x","params":{}}\0'.repeat(500))]);
	if (cdpKind === "cdp-tiny") return Buffer.from("{}\0".repeat(5461));
	if (cdpKind === "cdp-event") return Buffer.from('{"method":"Page.x","params":{}}\0'.repeat(500));
	return Buffer.alloc(0);
})();
let at = 0;
const take = (n: number) => {
	const out = Buffer.alloc(n);
	for (let i = 0; i < n; ) {
		const k = Math.min(n - i, unit.length - at);
		unit.copy(out, i, at, at + k);
		i += k;
		at = (at + k) % unit.length;
	}
	return out;
};
const LEGIT = 100;
const one = Buffer.from("x");
let nextId = 5;
// One batch of the flood: about 2 KB of frames of the kind, as the windows allow.
const batch = (): Buffer => {
	const parts: Buffer[] = [];
	let n = 0;
	const add = (f: Buffer) => (parts.push(f), (n += f.length), flooded++);
	// "all" is every bucket at once, in the proportions of the host's rates (small 20,000, updates 10,000, control 2,000 with 300 opens a second).
	const small = kind === "small" ? 1 : kind === "all" ? 67 : 0;
	const updates = kind === "update" ? 1 : kind === "all" ? 33 : 0;
	const pings = kind === "ping" ? 1 : kind === "all" ? 5 : 0;
	const opens = kind === "open" ? 1 : kind === "all" ? 1 : 0;
	while (unit.length && n < 262144) {
		const w = Math.min(win.streams.get(1) ?? win.init, win.conn);
		if (w < 16384) break;
		win.streams.set(1, (win.streams.get(1) ?? win.init) - 16384);
		win.conn -= 16384;
		add(frame(T.DATA, 0, 1, take(16384)));
	}
	while (kind !== "none" && kind !== "legit" && !kind.startsWith("cdp-") && n < 2048) {
		for (let i = 0; i < small; i++) {
			const id = 7;
			const w = win.streams.get(id) ?? win.init;
			if (w < 1 || win.conn < 1) break;
			win.streams.set(id, w - 1);
			win.conn--;
			add(frame(T.DATA, 0, id, one));
		}
		for (let i = 0; i < updates; i++) add(frame(T.WU, 0, 0, u32(1)));
		for (let i = 0; i < pings; i++) add(frame(T.PING, 0, 0, Buffer.alloc(8)));
		if (kind === "settings") add(frame(T.SETTINGS, 0, 0, settings([[4, 65535]])));
		for (let i = 0; i < opens; i++) {
			add(frame(T.HEADERS, F.END_HEADERS, nextId, req()));
			add(frame(T.RST, 0, nextId, u32(8)));
			nextId += 2;
			if (nextId > 0x7ffffff0) nextId = 9;
		}
	}
	return Buffer.concat(parts);
};

s.on("connect", async () => {
	s.write("M");
	// Stream 1 is DevTools, 3 the legitimate stream, 7 the target of the small frames; 5 stays unused so that the ids of the opens above go up.
	s.write(Buffer.concat([PREFACE, frame(T.SETTINGS, 0, 0, settings([])), open(1, "/cdp"), open(3), open(7)]));
	const end = performance.now() + Number(ms);
	const sleep = (t: number) => new Promise((r) => setTimeout(r, t));
	await sleep(100);
	nextId = 9;
	while (performance.now() < end && !s.destroyed) {
		const parts: Buffer[] = [];
		for (let k = 0; k < (kind === "legit" ? 64 : 1); k++) {
			const w = process.env.FLOOD_NOLEGIT ? 0 : (win.streams.get(3) ?? win.init);
			if (w < LEGIT || win.conn < LEGIT) break;
			const legit = Buffer.alloc(LEGIT);
			for (let i = 0; i < LEGIT; i++) legit[i] = pattern(sent + i);
			win.streams.set(3, w - LEGIT);
			win.conn -= LEGIT;
			parts.push(frame(T.DATA, 0, 3, legit));
			sent += LEGIT;
		}
		parts.push(batch());
		if (!parts.length) {
			await sleep(5);
			continue;
		}
		if (!s.write(Buffer.concat(parts))) await drained();
		await new Promise((r) => setImmediate(r));
		if (kind === "none") await sleep(20);
	}
	// The flood ends at the time (a socket that does not drain must not hold it), and the legitimate stream gets the grace to come back whole.
	const until = performance.now() + Number(process.env.FLOOD_GRACE ?? 200);
	while (echoed < sent && performance.now() < until && !s.destroyed) await sleep(20);
	finish();
});
const finish = () => {
	console.log(JSON.stringify({ sent, echoed, bad, flooded }));
	process.exit(0);
};
setTimeout(finish, Number(ms) + Number(process.env.FLOOD_GRACE ?? 200) + 100);
