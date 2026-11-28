// The host end of the browser's one guest connection (src/browser-guest.js), carried by node:http2. The container tool's relay
// for a mounted unix socket can stop forwarding bytes on every connection of a container when several are open at once (Apple
// container 1.3.1, measured: a page with many hosts wedged the whole browser), so the guest opens one connection and carries
// every stream in it. The guest is the HTTP/2 client and opens one POST stream for each byte stream: `/cdp` first and exactly
// once (Chromium's DevTools pipe), then `/p` for every connection Chromium makes to the guest's proxy address. The request body
// is guest to host and the response body host to guest; each half ends on its own (END_STREAM), which is a TCP half-close. Each
// stream becomes a connection of this process that `open` makes (src/browser.ts hands it the existing DevTools and egress paths),
// so their caps apply unchanged.
//
// The guest is a page's Chromium, which can be exploited: everything it sends is untrusted. What nghttp2 bounds: framing, flow
// control (a stream holds at most STREAM_WINDOW of the guest's bytes that this side has not read, the session at most
// maxStreams of them), the number of streams at once, header sizes, rapid reset, empty frames, CONTINUATION, and floods of
// PRIORITY or RST_STREAM (not of SETTINGS or PING from a guest that reads the answers: only the rate on other frames bounds those).
// What is ours, each measured against a hostile guest (test/browser-attack.test.ts, test/browser-throttle.test.ts): which streams
// are allowed (one `/cdp`, then `/p`), the rates of opens, of small DATA frames, of WINDOW_UPDATE frames and of every other frame
// (a guest over one is held back, never ended: the Shim), what a stream that is not being read may hold, a ping that must be
// answered (a guest that stops reading), a deadline for the preface, an idle deadline on a stream the guest has ended (a site that
// never closes), and what happens to a leg when its stream ends. A guest that breaks a rule ends the session and every leg and is
// reported once, with a sentence that holds nothing the guest said.
//
// Node behaviours this rests on (docs/known-issues.md): node:http2 on a native socket stops reading while one of its writes is pending
// (hence the Shim), it makes one chunk of each DATA frame and calls the stream's own `push` for it (hence the hook), and it
// throws on a destroyed stream or session (hence `safe`).
import http2 from "node:http2";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";

const { NGHTTP2_CANCEL } = http2.constants;
/** What the guest may have unread on one stream: flow control, enforced by nghttp2. */
export const STREAM_WINDOW = 256 * 1024;
/** How long the guest has to finish the preface and its SETTINGS. */
const HELLO_MS = 10_000;
/** A ping goes out this often; one not answered within STALL_MS is a guest that stopped reading. */
const PING_MS = 5_000;
const STALL_MS = 20_000;
/** After the guest ended a stream, how long its leg may stay silent before the stream is cut (a site that never closes). */
const HALF_MS = 2_000;
/** After a stream is gone, how long its leg may take to hand over what the guest sent before it closed. */
const LINGER_MS = 5_000;
/** Writes to the guest's socket that have not completed: past it the guest is not reading. */
const MAX_WRITES = 16_384;
/** Chunks held for streams that are not being read, all streams together: past it the guest is flooding small frames. */
const MAX_HELD = 65_536;
/**
 * Rates, each a token bucket [burst, per second]. A guest over a rate is slowed, not ended: the Shim keeps its socket paused
 * until the bucket has refilled, so a busy page runs slower and a flood costs the host no more than the rate (what is held while
 * it waits: the Shim). Chosen by what a frame costs this process, measured with one guest flooding each kind at its rate, not by
 * what a page needs (a real page measured 14,164 small frames a second at most, 189 control frames, 20 window updates and 184 HEADERS
 * a second, all under these).
 */
export type Rates = Record<"small" | "update" | "control" | "open", [burst: number, perSecond: number]>;
/**
 * A DATA frame this small or smaller is counted against `small`: each costs a read, a push, a copy and a leg write whatever its
 * size, and nothing in the windows stops a flood of them. Measured (a reading leg, the guest sending within the windows, no
 * rate): 1,025 bytes 366,000 frames a second at 0.92 of the event loop, 2 KB 256,000, 4 KB 123,000, and 16 KB 38,000 (620 MB/s,
 * 0.87), so from 4 KB up the cost follows the bytes, as it does for any bulk transfer, and a frame count adds nothing.
 * `update` is WINDOW_UPDATE, which node:http2 does not report. `control` is every other frame but DATA and WINDOW_UPDATE (HEADERS,
 * RST_STREAM, SETTINGS, PING, PRIORITY, GOAWAY, CONTINUATION, anything else): each costs a parse on the main thread. `open` is a
 * HEADERS frame that opens a stream (also counted in `control`), counted on the raw frame so that a stream nghttp2 refuses is
 * counted too.
 */
export const RATES: Rates = { small: [20_000, 20_000], update: [10_000, 10_000], control: [2_000, 2_000], open: [1_000, 300] };
const SMALL_BYTES = 4096;
/** A guest still unanswered to a ping after STALL_MS has this many STALL_MS more for the time the Shim held it back (see `ping`). */
const STALL_EXTRA = 4;
/** node:http2 throws on a destroyed stream or session, and a guest can destroy one between our check and our call. */
const safe = (f: () => unknown): boolean => {
	try {
		f();
		return true;
	} catch {
		return false;
	}
};

/** A token bucket on the monotonic clock (not the wall clock, which can be stepped). `wait` is 0 when a token is there, else the ms until a hundredth of a second's worth (at least one token) has refilled, so a wait lets a batch through and the timers stay few; `use` takes the token. */
const budget = ([burst, perSecond]: [number, number]) => {
	let tokens = burst,
		at = performance.now();
	const batch = Math.min(burst, Math.max(1, Math.ceil(perSecond / 100)));
	return {
		wait(): number {
			const now = performance.now();
			tokens = Math.min(burst, tokens + ((now - at) * perSecond) / 1000);
			at = now;
			return tokens >= 1 ? 0 : Math.max(1, Math.ceil(((batch - tokens) * 1000) / perSecond));
		},
		use() {
			tokens--;
		},
	};
};
type Bucket = ReturnType<typeof budget>;

/** How long a frame (its type, its payload length, whether it opens a stream) must wait before it goes to node:http2; 0 lets it through (and counts it). */
type Gate = (type: number, length: number, opens: boolean) => number;

/**
 * The frame headers of what the guest sends, read off the raw bytes: node:http2 reports neither WINDOW_UPDATE nor the size of
 * a DATA frame. A header says type and length (9 bytes), and the payload is skipped, so this holds nothing of what the guest sent.
 * It reads up to the first frame that must wait (the gate says so, or the frame must go in a later turn of the loop) and says
 * where it is; the caller sends what is before it, and calls again with the rest when the wait is over.
 */
export class Frames {
	private skip = 24;
	private left = 0;
	private closing = false;
	private maxId = 0;
	private gate: Gate;
	/** A frame that can end a stream (RST_STREAM, or END_STREAM on DATA or HEADERS) went through in this turn of the loop; the caller clears it after one. */
	after = false;
	/** Set by `scan`: how long the frame at the offset it returned must wait in ms (0: for a later turn of the loop), or -1 when it read to the end. */
	wait = -1;
	constructor(gate: Gate) {
		this.gate = gate;
	}
	/**
	 * Reads `d` (its start is a frame boundary or inside a frame already begun) and returns the offset of the frame that must wait,
	 * or where it stopped: a frame header cut off by the end of `d` is not read, and the caller keeps those bytes for the next read.
	 * node:http2 counts a stream closed by RST_STREAM or by both ends' END_STREAM as open until its own JS side has run, and refuses
	 * (ENHANCE_YOUR_CALM) a stream opened in the same read that is over the limit: at 64 tabs, a tab that closes and one that opens
	 * at once. So a HEADERS frame that follows such a frame in the same turn of the loop, in the same read or the next, begins a later one.
	 */
	scan(d: Buffer): number {
		this.wait = -1;
		let i = 0;
		while (i < d.length) {
			// The client preface first, then frames: nghttp2 refuses anything else, and what this makes of it does not matter then.
			if (this.skip || this.left) {
				const n = Math.min(this.skip || this.left, d.length - i);
				if (this.skip) this.skip -= n;
				else {
					this.left -= n;
					if (!this.left && this.closing) this.after = true;
				}
				i += n;
				continue;
			}
			if (d.length - i < 9) return i;
			const length = d.readUIntBE(i, 3),
				type = d[i + 3],
				flags = d[i + 4],
				id = d.readUInt32BE(i + 5) & 0x7fffffff;
			const opens = type === 1 && id > this.maxId;
			if (type === 1 && this.after) return ((this.wait = 0), i);
			const ms = this.gate(type, length, opens);
			if (ms) return ((this.wait = ms), i);
			if (opens) this.maxId = id;
			this.closing = type === 3 || ((type === 0 || type === 1) && (flags & 1) === 1);
			this.left = length;
			i += 9;
			if (!length && this.closing) this.after = true;
		}
		return i;
	}
}

/**
 * Measured (Node 24.21, macOS): node:http2 on a native socket stops reading while one of its writes is pending, so two
 * sessions that both send more than the unix socket's 8 KB buffer deadlock. Between the session and the socket sits this
 * Duplex: a write completes at once into the socket's own queue, and that queue is ours to bound (nghttp2's own defence against
 * a peer that does not read does not see it). What it can hold from a guest that reads is what the guest's windows let this side
 * send; past `cap` bytes or MAX_WRITES writes the guest is not reading. Writes count as well as bytes: each costs a request and a
 * callback whatever its size, and a flood of 9-byte SETTINGS or PING acks to a guest that does not read is millions of them.
 *
 * The way in is slowed here, in front of node:http2: a frame over its rate (the gate) is not handed on until its bucket has
 * refilled, and until then the socket stays paused, so the kernel's buffers push back on the guest. While it waits this holds
 * the rest of the read it was in (at most one read, 64 KB, from the frame that waits on) and at most 8 bytes of a frame header
 * cut off by the end of a read; nothing queues beyond that. The same hold carries a HEADERS frame that must go in a later turn
 * of the loop. A read's end that comes while it holds is passed on after the rest, in order.
 */
class Shim extends Duplex {
	/** The guest's end of the socket ended or failed before node:http2 destroyed this: a loss (a protocol error has node destroy the socket itself). */
	lost = false;
	private holding = false;
	private rest?: Buffer;
	private tail?: Buffer;
	private ended = false;
	private more = true;
	private timer?: NodeJS.Timeout;
	private turn?: NodeJS.Immediate;
	private clear?: NodeJS.Immediate;
	private waited = 0;
	private since = 0;
	private pending = 0;
	private sock: Socket;
	private cap: number;
	private over: () => void;
	private frames: Frames;
	private later: (ms: number, f: () => void) => NodeJS.Timeout;
	private stop: (t: NodeJS.Timeout | undefined) => void;
	constructor(sock: Socket, cap: number, over: () => void, gate: Gate, later: (ms: number, f: () => void) => NodeJS.Timeout, stop: (t: NodeJS.Timeout | undefined) => void) {
		super();
		this.sock = sock;
		this.cap = cap;
		this.over = over;
		this.later = later;
		this.stop = stop;
		this.frames = new Frames(gate);
		sock.on("data", (d: Buffer) => {
			// Paused, so this does not happen; if it did, it is kept in order, and it is one read.
			if (this.holding) return void (this.rest = this.rest ? Buffer.concat([this.rest, d]) : d);
			if (this.tail) ((d = Buffer.concat([this.tail, d])), (this.tail = undefined));
			this.run(d);
		});
		sock.on("end", () => {
			this.lost ||= !this.destroyed;
			this.ended = true;
			if (!this.holding) this.finish();
		});
		sock.on("error", () => void (this.lost ||= !this.destroyed));
		sock.on("close", () => this.destroy());
	}
	/** Total ms this has held the guest back for a rate so far. */
	waitedMs(): number {
		return this.waited + (this.since ? performance.now() - this.since : 0);
	}
	private run(d: Buffer) {
		this.more = true;
		const end = this.frames.scan(d);
		if (end) this.more = this.push(d.subarray(0, end));
		// What node:http2 made of those bytes can have ended the session in the push (a rule broken, or a frame it rejects): nothing is armed then.
		if (this.destroyed) return;
		d = d.subarray(end);
		// What is counted as just closed is not after this turn of the loop.
		if (this.frames.after && !this.clear)
			this.clear = setImmediate(() => ((this.clear = undefined), (this.frames.after = false)));
		const wait = this.frames.wait;
		if (wait < 0) {
			if (d.length) this.tail = Buffer.from(d);
			if (this.ended) return this.finish();
			return void (this.more ? this.sock.resume() : this.sock.pause());
		}
		this.rest = d;
		this.holding = true;
		this.sock.pause();
		if (wait) {
			this.since = performance.now();
			this.timer = this.later(wait, () => this.go());
		} else
			this.turn = setImmediate(() => {
				this.frames.after = false;
				this.go();
			});
	}
	private go() {
		this.timer = this.turn = undefined;
		if (this.destroyed) return;
		if (this.since) ((this.waited += performance.now() - this.since), (this.since = 0));
		const d = this.rest!;
		this.rest = undefined;
		this.holding = false;
		this.more = true;
		this.run(d);
	}
	private finish() {
		if (this.tail) (this.push(this.tail), (this.tail = undefined));
		this.push(null);
	}
	_read() {
		if (!this.holding) this.sock.resume();
	}
	_write(chunk: Buffer, _enc: BufferEncoding, cb: (e?: Error | null) => void) {
		this.pending++;
		this.sock.write(chunk, () => this.pending--);
		if (this.sock.writableLength > this.cap || this.pending > MAX_WRITES) this.over();
		cb();
	}
	_final(cb: () => void) {
		this.sock.end();
		cb();
	}
	_destroy(e: Error | null, cb: (e: Error | null) => void) {
		this.stop(this.timer);
		clearImmediate(this.turn);
		clearImmediate(this.clear);
		this.rest = this.tail = undefined;
		this.sock.destroy();
		cb(e);
	}
}

export type MuxOptions = {
	/** A new connection to the DevTools path (the one `/cdp` stream, kind "C") or the proxy path (every `/p`, "P"), or to what `paths` adds ("K"). */
	open: (kind: "C" | "P" | "K", path: string) => Socket;
	/**
	 * Further stream paths the guest may open, each with the kind its leg is made with (the shell's `/c`, kind "K"). Like `/p` they come
	 * after `/cdp`. A "K" path gets no idle timer for a stream the guest has ended and is never given up for a new stream; a "P" path (a
	 * workspace's `/p/<slot>`) is treated as `/p` is. Absent: only `/cdp` and `/p`. `open` is told the path, so a caller can route by it.
	 */
	paths?: Record<string, "K" | "P">
	/** How many streams may be open at once, DevTools included; nghttp2 refuses a stream past it. */
	maxStreams: number;
	/** Called once, after the connection and every leg have been destroyed. `detail` is what node:http2 says ended the session (its error's code and nghttp2 number, such as "ERR_HTTP2_ERROR -505"), kept to the shape of node's error codes; the sentence stays the same. */
	onViolation: (why: string, detail?: string) => void;
	/** The times above, for tests. */
	helloMs?: number;
	pingMs?: number;
	stallMs?: number;
	halfMs?: number;
	lingerMs?: number;
	/** What the guest may have unread on one stream. */
	window?: number;
	/** Bytes waiting for the guest's socket before the guest is a violator. */
	cap?: number;
	/** Chunks held for streams that are not being read, all streams together. */
	held?: number;
	/** The rates, for tests. */
	rates?: Partial<Rates>;
};

/** Serves the guest's connection (its first byte "M" already taken): ends the session and every leg on `close`, a violation or the DevTools leg's end. */
export function serveGuest(socket: Socket, opts: MuxOptions) {
	const window = opts.window ?? STREAM_WINDOW;
	const legs = new Set<Socket>();
	let dead = false;
	let cdp = false;
	/** The legs of streams that have ended, still handing over what the guest sent before it did (oldest first). */
	const lingering = new Set<Socket>();
	const timers = new Set<NodeJS.Timeout>();
	const after = (ms: number, f: () => void) => {
		const t = setTimeout(() => (timers.delete(t), f()), ms);
		t.unref();
		timers.add(t);
		return t;
	};
	const cancel = (t: NodeJS.Timeout | undefined) => {
		if (!t) return;
		clearTimeout(t);
		timers.delete(t);
	};
	const rates = { ...RATES, ...opts.rates };
	const kinds: Record<string, "C" | "P" | "K"> = { ...opts.paths, "/cdp": "C", "/p": "P" };
	const smalls = budget(rates.small);
	const updates = budget(rates.update);
	const others = budget(rates.control);
	const opens = budget(rates.open);
	/** Frames let through to node:http2, by type (for tests and the logs). */
	const passed = new Uint32Array(256);
	const gate: Gate = (type, length, open) => {
		let w = 0;
		const ask = (b: Bucket) => (w = Math.max(w, b.wait()));
		if (type === 0) length <= SMALL_BYTES && ask(smalls);
		else if (type === 8) ask(updates);
		else (ask(others), open && ask(opens));
		if (!w) {
			if (type === 0) length <= SMALL_BYTES && smalls.use();
			else if (type === 8) updates.use();
			else (others.use(), open && opens.use());
			passed[type]++;
		}
		return w;
	};
	const shim = new Shim(socket, opts.cap ?? 2 * opts.maxStreams * window, () => violation("the guest stopped reading"), gate, after, cancel);
	shim.on("error", () => {});
	const session = http2.performServerHandshake(shim as unknown as Socket, {
		settings: { maxConcurrentStreams: opts.maxStreams, initialWindowSize: window, enablePush: false, headerTableSize: 0, maxHeaderListSize: 1024, maxFrameSize: 16384 },
		maxSessionMemory: 16,
		maxHeaderListPairs: 8,
		maxSendHeaderBlockLength: 1024,
		maxSessionInvalidFrames: 0,
		maxSessionRejectedStreams: 20,
		maxOutstandingPings: 2,
		maxOutstandingSettings: 2,
		maxSettings: 16,
		peerMaxConcurrentStreams: 1,
		paddingStrategy: http2.constants.PADDING_STRATEGY_NONE,
		strictFieldWhitespaceValidation: true,
		streamResetBurst: 2000,
		streamResetRate: 500,
	} as http2.ServerSessionOptions);
	const end = () => {
		if (dead) return;
		dead = true;
		for (const t of timers) clearTimeout(t);
		timers.clear();
		for (const l of legs) l.destroy();
		legs.clear();
		lingering.clear();
		session.destroy();
		shim.destroy();
		socket.destroy();
	};
	// Reported even after the end: on a protocol error node closes the streams (and so the DevTools leg, which ends all
	// of this) before it emits the session's 'error'.
	let reported = false;
	const violation = (why: string, detail?: string) => {
		if (reported) return;
		reported = true;
		end();
		opts.onViolation(why, detail);
	};
	socket.on("error", () => {});
	// A loss is an error that is not node:http2's own rejection of what arrived: a guest that sends a bad frame and closes at once
	// has its end seen before the session's error (measured), so `lost` alone would let the guest choose its log line.
	session.on("error", (e: Error & { code?: string; errno?: number }) => {
		const rejected = typeof e.code === "string" && e.code.startsWith("ERR_HTTP2_");
		// Node's own codes (ERR_HTTP2_*, ECONNRESET) and nghttp2's numbers: anything else is left out, so nothing from the guest can be in it.
		const detail = [typeof e.code === "string" && /^[A-Z0-9_]{1,64}$/.test(e.code) ? e.code : undefined, Number.isSafeInteger(e.errno) ? e.errno : undefined].filter((x) => x !== undefined).join(" ");
		violation(shim.lost && !rejected ? "the connection to the guest was lost" : "the guest broke the protocol", detail);
	});
	session.on("frameError", () => {});
	session.on("goaway", end);
	session.on("close", end);
	const hello = after(opts.helloMs ?? HELLO_MS, () => violation("the guest did not start in time"));
	session.once("remoteSettings", () => {
		cancel(hello);
		safe(() => session.setLocalWindowSize(opts.maxStreams * window));
		ping();
	});
	// A guest that stops reading leaves every buffer bounded but the browser hung: a ping must come back. Its answer comes behind
	// whatever the guest sent first, and a guest over a rate is held back by the Shim, so the time the Shim held it during this
	// ping is not the guest's to answer for: the deadline is extended by it, by at most STALL_EXTRA more deadlines (so a guest that
	// keeps itself throttled and never answers is still ended, after at most STALL_MS * (1 + STALL_EXTRA)).
	const ping = () => {
		if (dead) return;
		const stall = opts.stallMs ?? STALL_MS;
		const base = shim.waitedMs();
		let credited = 0;
		let deadline: NodeJS.Timeout | undefined;
		const late = () => {
			const owed = Math.min(shim.waitedMs() - base, STALL_EXTRA * stall) - credited;
			if (owed < 1) return violation("the guest stopped reading");
			credited += owed;
			deadline = after(owed, late);
		};
		deadline = after(stall, late);
		const sent = safe(() =>
			session.ping((err) => {
				cancel(deadline);
				if (!err) after(opts.pingMs ?? PING_MS, ping);
			}),
		);
		if (!sent) violation("the guest stopped reading");
	};

	// node:http2 hands every DATA frame to its stream as a chunk of its own, and a stream that is not being read keeps them
	// (measured: one-byte frames within the windows held 1.9 GB). So the chunks held for unread streams are counted, in all.
	let held = 0;
	session.on("stream", (stream, headers) => {
		stream.on("error", () => {});
		const path = headers[":path"];
		const kind = typeof path === "string" && Object.hasOwn(kinds, path) ? kinds[path] : undefined;
		if (headers[":method"] !== "POST" || !kind || (kind === "C") === cdp || dead) return violation("a stream the guest may not open");
		if (kind === "C") cdp = true;
		// The 'stream' event comes a tick late: a reset or a session error in between leaves a destroyed stream, and respond on it throws.
		if (stream.destroyed || stream.closed) return;
		let mine = 0;
		const push = stream.push;
		stream.push = function (chunk: Buffer | null, enc?: BufferEncoding) {
			if (chunk && ++mine && ++held > (opts.held ?? MAX_HELD)) violation("the guest left too many frames unread");
			// Each chunk is a view of the buffer node read the frame into: a small one held would pin all of it (measured:
			// one data byte per padded frame pinned 1.1 GB), so a small one is copied.
			if (chunk && chunk.length * 2 < chunk.buffer.byteLength) chunk = Buffer.from(chunk);
			return push.call(this, chunk, enc);
		};
		const release = () => ((held -= mine), (mine = 0));
		if (!safe(() => stream.respond({ ":status": 200 }, { endStream: false }))) return;
		// A stream that ended leaves its leg handing over what the guest sent first, for up to LINGER_MS, and the leg holds a
		// socket of the egress's too: a guest that sends to a site that does not read, ends the stream and opens another could
		// hold twice what it may have open. So only when the legs are as many as the streams it may have, and the new stream has no
		// other way to be served, one of those goes: the one with the fewest bytes still to write to its site (what is lost is those
		// bytes), the oldest of them when several have the same.
		while (legs.size >= opts.maxStreams && lingering.size) {
			let old!: Socket;
			for (const l of lingering) if (!old || l.writableLength < old.writableLength) old = l;
			lingering.delete(old);
			legs.delete(old);
			old.destroy();
		}
		const leg = opts.open(kind, path as string);
		legs.add(leg);
		leg.on("error", () => {});
		let legEnded = false,
			writing = false,
			drop = false;
		let half: NodeJS.Timeout | undefined;
		const cut = () => safe(() => stream.close(NGHTTP2_CANCEL));
		const idle = () => {
			cancel(half);
			half = after(opts.halfMs ?? HALF_MS, cut);
		};
		// The guest's bytes go to the leg one write at a time, each of all that came meanwhile (read() joins the chunks): a leg
		// that stops reading stops the stream, and nghttp2 holds the guest to its window.
		const toLeg = () => {
			if (writing) return;
			const b: Buffer | null = stream.read();
			release();
			if (!b || drop) return void (b && toLeg());
			writing = true;
			leg.write(b, () => ((writing = false), toLeg()));
		};
		stream.on("readable", toLeg);
		stream.on("end", () => {
			if (!drop) leg.end();
			if (kind === "P") idle();
		});
		leg.pipe(stream);
		leg.on("data", () => half && idle());
		leg.on("end", () => (legEnded = true));
		leg.once("close", () => {
			legs.delete(leg);
			lingering.delete(leg);
			cancel(half);
			// Without DevTools the browser is of no use.
			if (path === "/cdp") return end();
			// An end is carried by the pipe (END_STREAM after the last byte); a leg cut short cuts its stream.
			if (!legEnded && !stream.closed) cut();
			// After a clean end the guest closes its side when it likes; what it still sends is read and dropped (the window keeps it small).
			else if (!stream.closed) ((drop = true), (writing = false), toLeg());
		});
		stream.once("close", () => {
			release();
			cancel(half);
			if (leg.destroyed) return;
			// The guest's bytes already handed to the leg are delivered; past LINGER_MS the leg is given up.
			if (stream.rstCode === 0 || stream.readableEnded) {
				if (leg.writableFinished) return void leg.destroy();
				if (kind === "P") lingering.add(leg);
				leg.end();
				leg.once("finish", () => leg.destroy());
				after(opts.lingerMs ?? LINGER_MS, () => leg.destroy());
			} else leg.destroy();
		});
	});
	return { session, close: end, legs, passed, waited: () => shim.waitedMs() };
}
