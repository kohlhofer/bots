// A hostile guest speaking raw HTTP/2 frames (not node's client) at the host end of the browser's connection
// (src/browser-mux.ts), one case for each attack that was measured when the transport was chosen. The host is the real one in
// this process, its legs go to a far server here, and the attacker is a socket here that writes frames from test/h2-frames.ts
// and answers the host's SETTINGS and PINGs like a client that reads (unless the case says it does not). Each case ends one
// way: the guest is reported once with one fixed sentence and the session and every leg are gone, or (for the attacks that are only
// a rate, which the host slows and does not end) nothing is reported, the session is up, and the frames let through stay within the rate. These are the checks that must pass on every Node upgrade (docs/known-issues.md).
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { RATES, serveGuest, type MuxOptions } from "../src/browser-mux.ts";
import { serveM } from "./browser-rig.ts";
import { F, frame, litIdx, litNew, open, PREFACE, req, settings, T, u32, hstr } from "./h2-frames.ts";
import { BROWSER_TRANSPORT_MAC_ONLY, sleep, until } from "./helpers.ts";

const BIG = 0x7fffffff;
const cleanup: (() => void)[] = [];
after(() => cleanup.forEach((f) => f()));

type Ctx = {
	/** The windows the host gave, as a careful attacker tracks them. */
	win: { init: number; conn: number; streams: Map<number, number> };
	/** Frames the host ended streams with (END_STREAM). */
	onEnd: (f: (id: number) => void) => void;
	w: (b: Buffer) => boolean;
	sock: net.Socket;
	open: (id: number, p?: string, end?: boolean) => void;
	/** Writes `make()`'s frames in 64 KB batches as fast as the socket takes them. */
	flood: (make: () => Buffer, until?: () => boolean) => Promise<void>;
	sleep: (ms: number) => Promise<unknown>;
};
type Mode = {
	/** What the far end of each leg does. */
	far?: "read" | "stalled" | "end" | "flood";
	noAck?: boolean;
	noPing?: boolean;
	/** The attacker stops reading the host's bytes after this long. */
	noRead?: boolean;
	settings?: [number, number][];
	/** No preface: the frames in `run` are all that is sent. */
	raw?: boolean;
	host?: Partial<MuxOptions>;
	/** What node:http2 says ended the session (the violation's detail) when nghttp2 ended it: an exact string, which a case that expects PROTOCOL must give; a violation of the host's own has none. */
	detail?: string;
	/** The error code of the GOAWAY the guest receives, where one reaches it (RFC 9113 section 7: 1 protocol, 2 internal, 3 flow control, 5 stream closed, 6 frame size, 9 compression). */
	goaway?: number;
	/** The case runs with the host's own rate on control frames (src/browser-mux.ts RATES), which is off otherwise (the case is about what nghttp2 does). */
	ours?: boolean;
	/** An attack that is only a rate: the frames of this type that reached node:http2 stay within the bucket of this class (its burst, plus its rate for the time that passed), and the Shim did hold the guest back. */
	rate?: [type: number, kind: keyof typeof RATES];
	run: (c: Ctx) => Promise<void> | void;
	/** The sentence of the violation, or "none": nothing is reported and the session is still up after `wait` ms. */
	expect: RegExp | "none";
	wait?: number;
	/** The most legs open at one time, lingering ones included (the host's end of each is a socket of the egress's, and its upstream one). */
	legsMax?: number;
	/** The violation comes within this long of the start (what only the guard in question makes so quick). */
	within?: number;
};

const openAll = (c: Ctx, n = 64) => {
	c.open(1, "/cdp");
	for (let i = 0; i < n; i++) c.open(3 + 2 * i);
};
/** DATA frames of `size` bytes to /cdp and `n` /p streams, as many as the windows the host gave allow, as fast as the socket takes them. */
const windowed =
	(size: number, n = 8) =>
	async (c: Ctx) => {
		openAll(c, n);
		const ids = [1, ...Array.from({ length: n }, (_, i) => 3 + 2 * i)];
		for (const id of ids) if (!c.win.streams.has(id)) c.win.streams.set(id, c.win.init);
		const body = Buffer.alloc(size);
		while (!c.sock.destroyed) {
			const parts: Buffer[] = [];
			for (const id of ids) {
				let w = c.win.streams.get(id) ?? c.win.init;
				while (w >= size && c.win.conn >= size && parts.length < 4096) (parts.push(frame(T.DATA, 0, id, body)), (w -= size), (c.win.conn -= size));
				c.win.streams.set(id, w);
			}
			if (!parts.length) await c.sleep(5);
			else {
				if (!c.w(Buffer.concat(parts))) await new Promise((r) => (c.sock.once("drain", r), c.sock.once("close", r)));
				await new Promise((r) => setImmediate(r));
			}
		}
	};
const PROTOCOL = /^the guest broke the protocol$/;
const HELD = /^the guest left too many frames unread$/;
const NOT_ALLOWED = /^a stream the guest may not open$/;
const LOST = /^the connection to the guest was lost$/;
const STOPPED = /^the guest stopped reading$/;
const pad = Buffer.alloc(256);
pad[0] = 254;

const MODES: Record<string, Mode> = {
	// One-byte DATA frames: to streams whose leg stopped reading, to legs that read, and the careful kind that stays inside the windows.
	// Two legs only: 64 stalled legs would take a megabyte of one-byte writes into the sockets' buffers before they stalled, and the rate makes that slow.
	"tiny frames, legs stalled": { far: "stalled", expect: HELD, run: async (c) => { openAll(c, 2); let i = 0; await c.flood(() => frame(T.DATA, 0, 3 + 2 * (i++ % 2), Buffer.from("x"))); } },
	"tiny frames, legs reading": { far: "read", expect: "none", wait: 2000, rate: [0, "small"], run: async (c) => { openAll(c); let i = 0; await c.flood(() => frame(T.DATA, 0, 3 + 2 * (i++ % 64), Buffer.from("x"))); } },
	"tiny frames within the windows the host gave": {
		far: "stalled",
		expect: HELD,
		run: async (c) => {
			openAll(c);
			for (let i = 0; i < 64; i++) if (!c.win.streams.has(3 + 2 * i)) c.win.streams.set(3 + 2 * i, c.win.init);
			const x = Buffer.from("x");
			while (!c.sock.destroyed) {
				const parts: Buffer[] = [];
				for (let i = 0; i < 64 && parts.length < 8192; i++) {
					const id = 3 + 2 * i;
					let w = c.win.streams.get(id) ?? c.win.init;
					while (w > 0 && c.win.conn > 0 && parts.length < 8192) (parts.push(frame(T.DATA, 0, id, x)), w--, c.win.conn--);
					c.win.streams.set(id, w);
				}
				if (parts.length) {
					if (!c.w(Buffer.concat(parts))) await new Promise((r) => (c.sock.once("drain", r), c.sock.once("close", r)));
					await new Promise((r) => setImmediate(r));
				} else await c.sleep(20);
			}
		},
	},
	// Frames over the small size are not counted by the rate, but each is a chunk held while its leg does not read.
	"2 KB frames to legs that read nothing, past what may be held": { far: "stalled", host: { held: 100 }, expect: HELD, run: (c) => { openAll(c, 3); for (let i = 0; i < 3; i++) for (let k = 0; k < 60; k++) c.w(frame(T.DATA, 0, 3 + 2 * i, Buffer.alloc(2000))); } },
	// The frames a flood can use that cost a push, a copy and a leg write each: measured at 366,000, 256,000 and 123,000 a second to legs that read, with no rate; with it, no more than the rate.
	"1,025-byte frames within the windows, legs reading": { far: "read", expect: "none", wait: 2000, rate: [0, "small"], run: windowed(1025) },
	"2 KB frames within the windows, legs reading": { far: "read", expect: "none", wait: 2000, rate: [0, "small"], run: windowed(2048) },
	"4 KB frames within the windows, legs reading": { far: "read", expect: "none", wait: 2000, rate: [0, "small"], run: windowed(4096) },
	// Bulk is not that: 16 KB frames (the frame size limit) at full speed to legs that read, for as long as the case waits.
	"16 KB frames within the windows, legs reading: legitimate bulk": { far: "read", expect: "none", wait: 2000, run: windowed(16384) },
	"padded frames with one byte of data": { far: "read", expect: "none", wait: 2000, rate: [0, "small"], run: async (c) => { openAll(c); let i = 0; await c.flood(() => frame(T.DATA, F.PADDED, 3 + 2 * (i++ % 64), pad)); } },
	"padded frames with no data at all": { far: "read", expect: "none", wait: 2000, rate: [0, "small"], run: async (c) => { openAll(c, 1); const p = Buffer.alloc(256); p[0] = 255; await c.flood(() => frame(T.DATA, F.PADDED, 3, p)); } },
	// A peer that never reads while the host has much to send, with windows opened wide and with honest windows (the pings go unanswered); and one that reads but returns no window.
	"never reads, windows opened wide": { far: "flood", noRead: true, settings: [[4, BIG]], expect: STOPPED, run: (c) => { c.w(frame(T.WU, 0, 0, u32(BIG - 65535))); openAll(c); }, host: { cap: 4 << 20 } },
	"never reads, honest windows": { far: "flood", noRead: true, settings: [[4, 256 * 1024]], expect: STOPPED, host: { stallMs: 400, pingMs: 50 }, run: (c) => { c.w(frame(T.WU, 0, 0, u32(65 * 256 * 1024 - 65535))); openAll(c); } },
	"reads but returns no window": { far: "flood", expect: "none", run: (c) => openAll(c) },
	// Control frames from a guest that keeps reading: nothing but the host's own cap ends these floods (measured: SETTINGS at 0.92 of the event loop for as long as it likes), except PRIORITY (nghttp2 ends it after about 10,000, the cap at 2,000) and RST_STREAM on a closed stream (nghttp2 ends it at the second frame, so the cap is off in that case: it counts a whole read before nghttp2 sees a frame of it).
	"SETTINGS flood from a peer that reads": { far: "read", ours: true, expect: "none", wait: 2000, rate: [4, "control"], run: async (c) => { c.open(1, "/cdp"); await c.flood(() => frame(T.SETTINGS, 0, 0, settings([[4, 65535]]))); } },
	"PING flood from a peer that reads": { far: "read", ours: true, expect: "none", wait: 2000, rate: [6, "control"], run: async (c) => { c.open(1, "/cdp"); await c.flood(() => frame(T.PING, 0, 0, Buffer.alloc(8))); } },
	"PRIORITY flood on an open stream, from a peer that reads": { far: "read", ours: true, expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", wait: 20_000, run: async (c) => { openAll(c, 1); await c.flood(() => frame(T.PRIORITY, 0, 3, Buffer.from([0, 0, 0, 0, 15]))); } },
	"SETTINGS flood from a peer that reads, the cap off: nothing ends it": { far: "read", expect: "none", wait: 1000, host: { rates: { control: [1e9, 1e9] } }, run: async (c) => { c.open(1, "/cdp"); await c.flood(() => frame(T.SETTINGS, 0, 0, settings([[4, 65535]]))); } },
	"PRIORITY flood on an open stream, the cap off: nghttp2 ends it": { far: "read", expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", run: async (c) => { openAll(c, 1); await c.flood(() => frame(T.PRIORITY, 0, 3, Buffer.from([0, 0, 0, 0, 15]))); } },
	"RST_STREAM flood on a closed stream, from a peer that reads: nghttp2 ends it at the second frame, before any cap": { far: "read", expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", run: async (c) => { openAll(c, 1); await c.flood(() => frame(T.RST, 0, 3, u32(8))); } },
	"control frames under the cap, 600 a second as long as it likes": { far: "read", ours: true, expect: "none", wait: 2500, run: async (c) => { c.open(1, "/cdp"); while (!c.sock.destroyed) { for (let i = 0; i < 2; i++) c.w(Buffer.concat([frame(T.SETTINGS, 0, 0, settings([[4, 65535]])), frame(T.PING, 0, 0, Buffer.alloc(8)), frame(T.PRIORITY, 0, 1, Buffer.from([0, 0, 0, 0, 15]))])); await c.sleep(10); } } },
	// WINDOW_UPDATE floods and overflows.
	"WINDOW_UPDATE flood": { far: "read", expect: "none", wait: 2000, rate: [8, "update"], run: async (c) => { openAll(c, 8); let i = 0; await c.flood(() => frame(T.WU, 0, i++ % 2 ? 0 : 3, u32(1))); } },
	"WINDOW_UPDATE overflowing the connection": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -524", goaway: 3, run: (c) => { openAll(c, 1); c.w(frame(T.WU, 0, 0, u32(BIG))); } },
	"WINDOW_UPDATE overflowing a stream": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -524", goaway: 3, run: (c) => { openAll(c, 1); c.w(frame(T.WU, 0, 3, u32(BIG))); } },
	"WINDOW_UPDATE of zero": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", goaway: 1, run: (c) => { openAll(c, 1); c.w(frame(T.WU, 0, 0, u32(0))); } },
	// Rapid reset (CVE-2023-44487) and churn. A HEADERS frame behind an RST_STREAM in a read waits a turn of the loop (the Shim, docs/known-issues.md), so the host's own open budget now ends these before nghttp2's reset limit (which measured -902, GOAWAY 2, when the pair came in one go).
	"rapid reset": { far: "read", expect: "none", wait: 2000, rate: [1, "open"], run: async (c) => { c.open(1, "/cdp"); let id = 3; await c.flood(() => { const k = id; id += 2; return Buffer.concat([frame(T.HEADERS, F.END_HEADERS, k, req()), frame(T.RST, 0, k, u32(8))]); }, () => id > 0x7ffffff0); } },
	"churn within the windows: 60 open, a new one for each the host ends": { far: "end", expect: "none", wait: 2000, rate: [1, "open"], run: (c) => { c.open(1, "/cdp"); let id = 3; const one = () => { c.open(id, "/p", true); id += 2; }; c.onEnd(() => one()); for (let i = 0; i < 60; i++) one(); } },
	"churn of streams opened and ended": { far: "end", expect: "none", wait: 2000, rate: [1, "open"], run: async (c) => { c.open(1, "/cdp"); let id = 3; await c.flood(() => { const k = id; id += 2; return frame(T.HEADERS, F.END_HEADERS | F.END_STREAM, k, req()); }, () => id > 0x7ffffff0); } },
	"resets under the rate, as long as it likes": { far: "read", expect: "none", wait: 1500, run: async (c) => { c.open(1, "/cdp"); let id = 3; while (!c.sock.destroyed) { c.w(Buffer.concat([frame(T.HEADERS, F.END_HEADERS, id, req()), frame(T.RST, 0, id, u32(8))])); id += 2; await c.sleep(33); } } },
	// SETTINGS, PING, empty-frame and CONTINUATION floods, huge and malformed headers, an HPACK bomb, garbage.
	"SETTINGS flood from a peer that does not read": { noRead: true, expect: STOPPED, run: async (c) => { c.open(1, "/cdp"); await c.flood(() => frame(T.SETTINGS, 0, 0, settings([[4, 65535]]))); } },
	"PING flood from a peer that does not read": { noRead: true, expect: STOPPED, run: async (c) => { c.open(1, "/cdp"); await c.flood(() => frame(T.PING, 0, 0, Buffer.alloc(8))); } },
	"empty DATA frames": { far: "read", expect: PROTOCOL, detail: "ERR_HTTP2_TOO_MANY_INVALID_FRAMES -902", run: async (c) => { openAll(c, 4); await c.flood(() => frame(T.DATA, 0, 3, Buffer.alloc(0))); } },
	"empty CONTINUATION frames": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", goaway: 1, run: async (c) => { openAll(c, 1); await c.flood(() => frame(T.CONT, 0, 3, Buffer.alloc(0))); } },
	"CONTINUATION flood": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -905", run: async (c) => { c.open(1, "/cdp"); c.w(frame(T.HEADERS, 0, 3, req())); await c.flood(() => frame(T.CONT, 0, 3, litNew("a", "b"))); } },
	"a header block of 1 MB": {
		expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", goaway: 9,
		run: (c) => {
			c.open(1, "/cdp");
			const block = Buffer.concat([req(), litNew("x-big", Buffer.alloc(1 << 20, 0x61))]);
			const parts: Buffer[] = [];
			for (let o = 0; o < block.length; o += 16384) parts.push(frame(o === 0 ? T.HEADERS : T.CONT, o + 16384 >= block.length ? F.END_HEADERS : 0, 3, block.subarray(o, o + 16384)));
			c.w(Buffer.concat(parts));
		},
	},
	"streams with 100 headers each": { expect: "none", wait: 2000, rate: [1, "open"], run: async (c) => { c.open(1, "/cdp"); let id = 3; await c.flood(() => { const k = id; id += 2; return frame(T.HEADERS, F.END_HEADERS, k, Buffer.concat([req(), ...Array.from({ length: 100 }, (_, i) => litNew("h" + i, "v"))])); }); } },
	"an HPACK bomb": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", goaway: 6, run: async (c) => { c.open(1, "/cdp"); const ins = Buffer.concat([Buffer.from([0x40]), hstr("x-b"), hstr(Buffer.alloc(4000, 0x61))]); const refs = Buffer.alloc(16000, 0xbe); let id = 3; await c.flood(() => { const k = id; id += 2; return frame(T.HEADERS, F.END_HEADERS, k, Buffer.concat([req(), ins, refs])); }); } },
	"garbage": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", goaway: 6, run: async (c) => { await c.flood(() => Buffer.alloc(65536, 0xff)); } },
	// A guest that breaks a rule and goes at once must still be reported for the rule, not as a lost connection.
	"garbage, then the connection destroyed at once": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", run: (c) => { c.w(Buffer.alloc(100_000, 1)); c.sock.destroy(); } },
	"garbage, then the end of the connection at once": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", run: (c) => { c.w(Buffer.alloc(100_000, 1)); c.sock.end(); } },
	"a bad frame in the middle of a request, then destroyed at once": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", run: (c) => { c.open(1, "/cdp"); c.w(Buffer.concat([frame(T.WU, 0, 0, u32(0))])); c.sock.destroy(); } },
	// A HEADERS frame behind a frame that closes a stream waits a turn (the Shim holds the rest of the read), and the end of the connection must not overtake what waits: the bad frame behind it is reached, and is what is reported. (Node's socket does not emit 'end' while paused, measured with the end, the destroy and a late end of the sender; the Shim defers the end anyway.)
	"a bad frame after a held HEADERS frame, then the end of the connection at once": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", run: (c) => { c.w(Buffer.concat([open(1, "/cdp"), open(3, "/p", true), open(5), frame(T.WU, 0, 0, u32(0))])); c.sock.end(); } },
	"a bad frame after a held HEADERS frame, then the connection destroyed at once": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", run: (c) => { c.w(Buffer.concat([open(1, "/cdp"), open(3, "/p", true), open(5), frame(T.WU, 0, 0, u32(0))])); c.sock.destroy(); } },
	// Legs of streams that ended stay while they hand over what the guest sent (a site that does not read holds it up, and so its egress socket): the mux gives up the oldest of those when a new stream needs a leg and the legs are as many as the streams the guest may have.
	"sending to sites that do not read, ending the streams and opening others at full speed: at most 65 legs and a few for lagging closes at once": {
		far: "stalled",
		expect: "none",
		wait: 1500,
		legsMax: 65 + 8,
		run: async (c) => {
			c.open(1, "/cdp");
			// One frame with the end of the stream, of the size the host reads as one chunk, so that its leg has taken it all in and has it still to write to a site that does not read.
			const data = Buffer.alloc(8192);
			let id = 3;
			for (let round = 0; round < 4 && !c.sock.destroyed; round++) {
				const ids: number[] = [];
				for (let i = 0; i < 64; i++) {
					ids.push(id);
					c.open(id);
					c.w(frame(T.DATA, F.END_STREAM, id, data));
					id += 2;
				}
				await c.sleep(60);
				c.w(Buffer.concat(ids.map((k) => frame(T.RST, 0, k, u32(8)))));
				await c.sleep(5);
			}
		},
	},
	"a header block that is not HPACK": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", goaway: 9, run: (c) => { c.open(1, "/cdp"); c.w(frame(T.HEADERS, F.END_HEADERS, 3, Buffer.from([0xff, 0xff, 0xff, 0xff, 0x0f]))); } },
	// Frames after END_STREAM and after RST_STREAM.
	"DATA after END_STREAM": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", goaway: 5, run: async (c) => { c.open(1, "/cdp"); let id = 3; await c.flood(() => { const k = id; id += 2; return Buffer.concat([frame(T.HEADERS, F.END_HEADERS | F.END_STREAM, k, req()), frame(T.DATA, 0, k, Buffer.alloc(1024))]); }); } },
	"one DATA after END_STREAM": { far: "read", expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", run: (c) => { c.open(1, "/cdp"); c.w(Buffer.concat([frame(T.HEADERS, F.END_HEADERS, 3, req()), frame(T.DATA, F.END_STREAM, 3, Buffer.from("x"))])); setTimeout(() => c.w(frame(T.DATA, 0, 3, Buffer.alloc(16384))), 300); } },
	"DATA after RST_STREAM": { expect: "none", wait: 2000, rate: [1, "open"], run: async (c) => { c.open(1, "/cdp"); let id = 3; await c.flood(() => { const k = id; id += 2; return Buffer.concat([frame(T.HEADERS, F.END_HEADERS, k, req()), frame(T.RST, 0, k, u32(8)), frame(T.DATA, 0, k, Buffer.alloc(16384))]); }); } },
	// Under the open budget: HEADERS, RST, then 16 KB of DATA, 30 a second (the third review's case).
	"HEADERS, RST and 16 KB of DATA, 30 a second": { far: "read", expect: "none", wait: 1500, run: async (c) => { c.open(1, "/cdp"); let id = 3; while (!c.sock.destroyed) { c.w(Buffer.concat([frame(T.HEADERS, F.END_HEADERS, id, req()), frame(T.RST, 0, id, u32(8)), frame(T.DATA, 0, id, Buffer.alloc(16384))])); id += 2; await c.sleep(33); } } },
	"DATA for a stream both sides ended, 30 a second": { far: "end", expect: "none", wait: 1500, run: async (c) => { c.open(1, "/cdp"); let id = 3; const ended = new Set<number>(); c.onEnd((k) => ended.add(k)); while (!c.sock.destroyed) { c.w(frame(T.HEADERS, F.END_HEADERS | F.END_STREAM, id, req())); const k = id; id += 2; await c.sleep(33); if (ended.has(k)) c.w(frame(T.DATA, 0, k, Buffer.alloc(16384))); } } },
	// Streams over the limit, a second /cdp, an unknown path, a GET, /p first, CONNECT.
	"1000 streams at once": { far: "read", expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", goaway: 1, run: (c) => { c.open(1, "/cdp"); for (let i = 0; i < 1000; i++) c.open(3 + 2 * i); } },
	"a second /cdp": { expect: NOT_ALLOWED, run: (c) => { c.open(1, "/cdp"); c.open(3, "/cdp"); } },
	"an unknown path": { expect: NOT_ALLOWED, run: (c) => { c.open(1, "/cdp"); c.open(3, "/x"); } },
	"a GET": { expect: NOT_ALLOWED, run: (c) => { c.open(1, "/cdp"); c.w(frame(T.HEADERS, F.END_HEADERS, 3, req("/p", 0x82))); } },
	"/p first": { expect: NOT_ALLOWED, run: (c) => c.open(1, "/p") },
	"CONNECT": { expect: NOT_ALLOWED, run: (c) => { c.open(1, "/cdp"); c.w(frame(T.HEADERS, F.END_HEADERS, 3, Buffer.concat([Buffer.from([0x20]), litIdx(2, "CONNECT"), litIdx(1, "x:443")]))); } },
	// A slow drip and an idle connection never finish the preface.
	"a preface dripped a byte at a time": { raw: true, noAck: true, noPing: true, host: { helloMs: 400 }, expect: /^the guest did not start in time$/, run: async (c) => { const all = Buffer.concat([PREFACE, frame(T.SETTINGS, 0, 0), open(1, "/cdp"), open(3)]); for (let i = 0; i < all.length && !c.sock.destroyed; i++) { c.w(all.subarray(i, i + 1)); await c.sleep(100); } } },
	"a connection that says nothing": { raw: true, noAck: true, noPing: true, host: { helloMs: 400 }, expect: /^the guest did not start in time$/, run: () => {} },
	// PRIORITY floods, unknown frames, PUSH_PROMISE from a client, reset of an idle stream, odd settings, a GOAWAY flood.
	"PRIORITY flood": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", run: async (c) => { c.open(1, "/cdp"); let id = 3; await c.flood(() => { const p = Buffer.alloc(5); p.writeUInt32BE(id > 3 ? id - 2 : 0); p[4] = 255; const k = id; id = id >= 0x7ffffff0 ? 3 : id + 2; return frame(T.PRIORITY, 0, k, p); }); } },
	"unknown frame types": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", run: async (c) => { c.open(1, "/cdp"); await c.flood(() => frame(0x42, 0, 0, Buffer.alloc(16))); } },
	"PUSH_PROMISE from a client": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", goaway: 1, run: (c) => { c.open(1, "/cdp"); c.w(frame(T.PUSH, F.END_HEADERS, 1, Buffer.concat([u32(2), req()]))); } },
	"RST_STREAM of an idle stream": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", goaway: 1, run: (c) => { c.open(1, "/cdp"); c.w(frame(T.RST, 0, 99, u32(8))); } },
	"odd SETTINGS": { expect: "none", run: (c) => { c.open(1, "/cdp"); c.w(frame(T.SETTINGS, 0, 0, settings([[5, (1 << 24) - 1], [1, BIG], [3, 0], [0x99, 1]]))); } },
	"GOAWAY flood": { expect: PROTOCOL, detail: "ERR_HTTP2_ERROR -505", goaway: 1, run: async (c) => { c.open(1, "/cdp"); await c.flood(() => frame(T.GOAWAY, 0, 0, Buffer.concat([u32(1), u32(0)]))); } },
};

async function attack(mode: Mode, production = false): Promise<{ peak: () => number; violations: string[]; closed: () => boolean; legs: () => number; seconds: () => number; goaway: () => number | undefined; details: (string | undefined)[]; stop: () => void; host: () => ReturnType<typeof serveGuest> | undefined }> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bat-"));
	const sock = path.join(dir, "s.sock");
	const farPath = path.join(dir, "f.sock");
	const far = mode.far ?? "read";
	const sockets = new Set<net.Socket>();
	// A stalled site must not read at all: pauseOnConnect keeps the handle from reading (a plain pause() kept reading here).
	let peak = 0;
	const alive = new Set<net.Socket>();
	const farServer = net.createServer({ allowHalfOpen: true, pauseOnConnect: far === "stalled" }, (s) => {
		sockets.add(s);
		s.on("close", () => sockets.delete(s));
		s.on("error", () => {});
		if (far === "stalled") return;
		s.resume();
		if (far === "end") return void s.end();
		if (far === "flood") {
			const chunk = Buffer.alloc(64 * 1024, 0x61);
			const pump = () => {
				while (!s.destroyed && s.write(chunk));
			};
			s.on("drain", pump);
			pump();
		}
	});
	await new Promise<void>((r) => farServer.listen(farPath, r));
	const violations: string[] = [];
	const details: (string | undefined)[] = [];
	let host: ReturnType<typeof serveGuest> | undefined;
	let sessionClosed = false;
	const t0 = performance.now();
	let seconds = 0;
	const hostServer = await serveM(sock, (c) => {
		host = serveGuest(c, {
			open: (kind) => {
				const l = net.connect({ path: farPath, allowHalfOpen: true });
				l.on("error", () => {});
				l.write(kind);
				alive.add(l);
				peak = Math.max(peak, alive.size);
				l.once("close", () => alive.delete(l));
				return l;
			},
			maxStreams: 65,
			onViolation: (w, d) => ((seconds ||= (performance.now() - t0) / 1000), violations.push(w), details.push(d)),
			// Each case is about one guard: the cap on control frames is off unless the case is about it or expects nothing to happen (those run with production defaults), so what nghttp2 does with a flood is what is seen.
			...(production || mode.ours || mode.expect === "none" ? {} : { rates: { control: [1e9, 1e9] } }),
			...mode.host,
		});
		host.session.on("close", () => (sessionClosed = true));
	});
	const s = net.connect(sock);
	const stop = () => {
		s.destroy();
		host?.close();
		for (const x of sockets) x.destroy();
		farServer.close();
		hostServer.close();
		fs.rmSync(dir, { recursive: true, force: true });
	};
	cleanup.push(stop);
	s.on("error", () => {});
	// The windows the host gives, as a careful attacker tracks them.
	const win = { init: 65535, conn: 65535, streams: new Map<number, number>() };
	let onEnd: ((id: number) => void) | undefined;
	let goaway: number | undefined;
	let buf = Buffer.alloc(0);
	const w = (b: Buffer) => s.write(b);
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
			if (type === T.SETTINGS && !(flags & F.ACK) && !mode.noAck) w(frame(T.SETTINGS, F.ACK, 0));
			if (type === T.PING && !(flags & F.ACK) && !mode.noPing) w(frame(T.PING, F.ACK, 0, p));
			if ((type === T.DATA || type === T.HEADERS) && flags & F.END_STREAM && id) onEnd?.(id);
			if (type === T.SETTINGS && !(flags & F.ACK))
				for (let o = 0; o + 6 <= p.length; o += 6)
					if (p.readUInt16BE(o) === 4) {
						const d = p.readUInt32BE(o + 2) - win.init;
						win.init += d;
						for (const [k, v] of win.streams) win.streams.set(k, v + d);
					}
			if (type === T.GOAWAY && goaway === undefined) goaway = p.readUInt32BE(4);
			if (type === T.WU) {
				const inc = p.readUInt32BE(0) & 0x7fffffff;
				if (id === 0) win.conn += inc;
				else win.streams.set(id, (win.streams.get(id) ?? win.init) + inc);
			}
		}
	});
	const ctx: Ctx = {
		win,
		onEnd: (f) => (onEnd = f),
		w,
		sock: s,
		sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
		open: (id, p = "/p", end = false) => void w(open(id, p, end)),
		flood: async (make, until) => {
			while (!s.destroyed && !until?.()) {
				const parts: Buffer[] = [];
				let n = 0;
				while (n < 65536) {
					const f = make();
					parts.push(f);
					n += f.length;
				}
				if (!w(Buffer.concat(parts))) await new Promise((r) => (s.once("drain", r), s.once("close", r)));
				await new Promise((r) => setImmediate(r));
			}
		},
	};
	await new Promise<void>((r) => s.once("connect", r));
	s.write("M");
	if (!mode.raw) w(Buffer.concat([PREFACE, frame(T.SETTINGS, 0, 0, settings(mode.settings ?? []))]));
	if (mode.noRead) setTimeout(() => s.pause(), 200);
	setTimeout(() => void mode.run(ctx), mode.raw ? 0 : 50);
	return { peak: () => peak, violations, closed: () => sessionClosed, legs: () => host?.legs.size ?? 0, seconds: () => seconds, goaway: () => goaway, details, stop, host: () => host };
}

// The cases whose outcome differs on Linux (measured on Debian 12, Node 24): nghttp2 reports the guest as breaking the protocol, or the flood is not held, where macOS reports nothing or the held-frames sentence. The browser is macOS-only (BROWSER_TRANSPORT_MAC_ONLY), so they skip there and run on a Mac; the rest of the cases run everywhere.
const DIFFERS_ON_LINUX = new Set([
	"2 KB frames to legs that read nothing, past what may be held",
	"SETTINGS flood from a peer that reads",
	"PING flood from a peer that reads",
	"SETTINGS flood from a peer that reads, the cap off: nothing ends it",
	"SETTINGS flood from a peer that does not read",
	"PING flood from a peer that does not read",
	"streams with 100 headers each",
]);

for (const [name, mode] of Object.entries(MODES))
	test(`a hostile guest: ${name}`, { timeout: 30_000, skip: DIFFERS_ON_LINUX.has(name) && BROWSER_TRANSPORT_MAC_ONLY }, async () => {
		const began = performance.now();
		const a = await attack(mode);
		if (mode.expect === "none") {
			await sleep(mode.wait ?? 1000);
			// On a loaded machine the guest may not have outrun the rate yet: the flood goes on until the Shim holds it once.
			if (mode.rate) await until(() => a.host()!.waited() > 0, 20_000, "the Shim to hold the guest back");
			assert.deepEqual(a.violations, [], "nothing is reported");
			assert.equal(a.closed(), false, "the session is still up");
			if (mode.rate) {
				const [type, kind] = mode.rate;
				const [burst, perSecond] = RATES[kind];
				const seconds = (performance.now() - began) / 1000;
				const passed = a.host()!.passed[type];
				assert.ok(passed <= burst + perSecond * seconds * 1.1 + 50, `${passed} frames of type ${type} reached node:http2 in ${seconds.toFixed(1)} s, over the ${kind} rate (${burst} burst, ${perSecond} a second)`);
			}
			if (mode.legsMax !== undefined) assert.ok(a.peak() <= mode.legsMax, `${a.peak()} legs open at once, over ${mode.legsMax}`);
			a.stop();
			return;
		}
		// The bound is only how long a loaded machine may take; how fast it must come is `within`.
		await until(() => a.violations.length > 0, mode.wait ?? 20_000, `a violation (${mode.expect})`);
		await sleep(100);
		assert.equal(a.violations.length, 1, `reported once: ${a.violations.join(" | ")}`);
		assert.match(a.violations[0], mode.expect);
		assert.ok(mode.expect !== PROTOCOL || mode.detail !== undefined, "a case that expects the protocol sentence says what nghttp2 rejected");
		assert.equal(a.details[0], mode.detail, "what nghttp2 rejected (none when the host's own guard ended it)");
		if (mode.goaway !== undefined) assert.equal(a.goaway(), mode.goaway, "the code of the GOAWAY the guest got");
		assert.equal(a.legs(), 0, "every leg is gone");
		assert.equal(a.closed(), true, "the session is closed");
		if (mode.within) assert.ok(a.seconds() < mode.within, `reported in ${a.seconds().toFixed(2)} s, not within ${mode.within} s`);
	});

// The cases above run with the rate on control frames off unless they are about it, so that what is seen is what nghttp2 does. The host runs with it on: every case that ends the session runs again on the production configuration, and ends it once, with the same sentence, with every leg gone, in time (the rate only slows what it holds back, and a hold does not hide a violation behind it).
test("a hostile guest on the production rates: every case that ends the session ends it once, with its sentence, every leg gone, in time", { timeout: 60_000 }, async () => {
	const failures: string[] = [];
	// Off a Mac the cases whose outcome differs (above) are left out: the rest of them run.
	const cases = Object.entries(MODES).filter(([name, m]) => m.expect !== "none" && !m.ours && !m.host?.rates && !(DIFFERS_ON_LINUX.has(name) && BROWSER_TRANSPORT_MAC_ONLY));
	await Promise.all(
		cases.map(async ([name, mode]) => {
			const a = await attack(mode, true);
			try {
				await until(() => a.violations.length > 0, 20_000, "a violation");
				await sleep(100);
				const why = a.violations.length === 1 && (mode.expect as RegExp).test(a.violations[0]) && a.legs() === 0 && a.closed();
				if (!why) failures.push(`${name}: ${JSON.stringify(a.violations)}, ${a.legs()} legs, closed ${a.closed()}`);
			} catch (e) {
				failures.push(`${name}: ${(e as Error).message}`);
			}
			a.stop();
		}),
	);
	assert.ok(cases.length > 30, `${cases.length} cases ran`);
	assert.deepEqual(failures, []);
});

// A guest whose connection is lost (closed or reset with no rule broken) is a loss, and an error of the session that follows it is
// the loss's, unless it is node:http2's own rejection (ERR_HTTP2_*: the cases above that destroy the connection at once). On Node 24.21
// no loss was found to make node raise a session error by itself (a kill -9 of the guest in the middle of two-way bulk, 40 times, a
// close in the middle of a frame): so the error is raised on the session by hand, after a real loss.
test("a plain loss of the connection is reported as a loss, not as a broken rule, even when node raises an error of the session after it", async () => {
	const a = await attack({ far: "read", expect: LOST, run: (c) => { openAll(c, 2); setTimeout(() => c.sock.destroy(), 300); } });
	await until(() => a.closed(), 5000, "the session to end with the connection");
	assert.deepEqual(a.violations, [], "a clean loss is not reported");
	a.host()!.session.emit("error", Object.assign(new Error("lost"), { code: "ECONNRESET", errno: -54 }));
	assert.deepEqual(a.violations, ["the connection to the guest was lost"]);
	assert.deepEqual(a.details, ["ECONNRESET -54"]);
	a.stop();
});
