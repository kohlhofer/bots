// Runs inside the browser's container as `node -e` (src/browser.ts passes this file's text). The guest has no network
// interface; its only link is the unix socket mounted at /run/s.sock. It starts Chromium with the DevTools pipe and the
// in-guest proxy address, opens ONE connection to the socket, marked "M", and is the HTTP/2 client on it (src/browser-mux.ts
// has the rules): `/cdp` carries Chromium's DevTools pipe, and each connection Chromium makes to the proxy address is a `/p`
// stream. One connection, because the container tool's relay for a mounted socket stops forwarding on every connection when
// several are open. Request body = to the host, response body = from the host; each half ends on its own. It knows nothing of
// the DevTools protocol, kills Chromium when it exits and exits when either end does. Plain JS, node modules only.
const net = require("node:net");
const cp = require("node:child_process");
const http2 = require("node:http2");
const { Duplex, Writable } = require("node:stream");
const SOCKET = "/run/s.sock";
const WINDOW = 256 * 1024;
const STREAMS = 65;
const chrome = cp.spawn(
	"/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux-arm64/chrome-headless-shell",
	["--headless", "--remote-debugging-pipe", "--proxy-server=http://127.0.0.1:3128", "--proxy-bypass-list=<-loopback>", "--disable-quic", "--user-data-dir=/tmp/p"],
	{ stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
);
// Chromium dies with this process, whichever way it ends.
process.on("exit", () => {
	try {
		chrome.kill("SIGKILL");
	} catch {}
});
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => process.exit(0));
chrome.on("exit", () => process.exit(0));
chrome.stdio[3].on("error", () => {});
chrome.stdio[4].on("error", () => {});
const sock = net.connect(SOCKET);
sock.on("error", (e) => (console.error("h2: " + e.message), process.exit(1)));
sock.write("M");
// node:http2 on a native socket stops reading while a write is pending: two sessions that both send more than the
// socket's buffer deadlock (measured, and the host has the same shim). Writes through this complete at once; the host's
// windows bound what it queues.
class Shim extends Duplex {
	constructor(s) {
		super();
		this.s = s;
		s.on("data", (d) => !this.push(d) && s.pause());
		s.on("end", () => this.push(null));
		s.on("close", () => this.destroy());
	}
	_read() {
		this.s.resume();
	}
	_write(c, _e, cb) {
		this.s.write(c);
		cb();
	}
	_final(cb) {
		this.s.end();
		cb();
	}
	_destroy(e, cb) {
		this.s.destroy();
		cb(e);
	}
}
const session = http2.connect("http://guest", {
	createConnection: () => new Shim(sock),
	settings: { enablePush: false, initialWindowSize: WINDOW, headerTableSize: 0 },
	peerMaxConcurrentStreams: STREAMS,
	maxSessionMemory: 64,
});
session.on("error", (e) => (console.error("h2: " + e.message), process.exit(1)));
session.on("close", () => process.exit(0));
session.on("connect", () => session.setLocalWindowSize(STREAMS * WINDOW));
// The host holds this side back when it is over a rate (it stops reading the socket), and the Shim above completes every write
// at once: left alone, what the local ends send queues in this process, up to the streams' windows and in pieces as small as the
// page wrote them (measured: 64 tabs writing one byte at a time to a host at 200 frames a second grew this process by 70 MB a
// second, past the container's memory in 20 s). So a local end is read only while the socket's own queue is under QUEUE bytes,
// and the page's connection waits in its own kernel buffer.
const QUEUE = 1 << 20;
const waiting = [];
sock.on("drain", () => waiting.splice(0).forEach((f) => f()));
// What goes to the stream, written one piece at a time, each given back only when the stream took it and the queue is short.
function toStream(req) {
	const gate = new Writable({
		highWaterMark: 1,
		write(chunk, _enc, cb) {
			const done = () => (sock.writableLength > QUEUE ? waiting.push(done) : cb());
			if (req.write(chunk)) done();
			else req.once("drain", done);
		},
		final(cb) {
			req.end();
			cb();
		},
	});
	gate.on("error", () => {});
	req.once("close", () => gate.destroy());
	return gate;
}
// One stream: what `src` gives is the request body, the response body goes to `sink`, each end carried by the pipe.
function carry(path, src, sink) {
	const req = session.request({ ":method": "POST", ":path": path }, { endStream: false });
	req.on("error", () => {});
	src.pipe(toStream(req));
	req.pipe(sink);
	return req;
}
carry("/cdp", chrome.stdio[4], chrome.stdio[3]).on("close", () => process.exit(0));
// A page that opens and aborts connections faster than the host takes new streams (it slows a guest over 300 a second) would
// build a queue in the socket that the DevTools replies and the host's ping answers wait behind (measured: 800 a second, a
// DevTools round trip grew to 1.5 s after 5 s and to 15 s after 25 s). So a connection from Chromium is accepted but not carried
// until the socket's queue is short, fewer than STREAMS - 1 of them are carried, and a bucket of the guest's own, under the host's
// rate, has a token: OPEN_BURST, then OPEN_PER_SECOND a second. It waits paused in the order it came, its data in the kernel's
// buffer; one that Chromium resets meanwhile is dropped and costs the host nothing, and past MAX_PENDING waiting the newest is reset.
const OPEN_BURST = 500;
const OPEN_PER_SECOND = 200;
const MAX_PENDING = 512;
const pending = [];
let active = 0;
let tokens = OPEN_BURST;
let refilled = Date.now();
let timer;
let waitingDrain = false;
function pump() {
	timer = undefined;
	while (pending.length && active < STREAMS - 1) {
		if (sock.writableLength > QUEUE) {
			if (!waitingDrain) ((waitingDrain = true), waiting.push(() => ((waitingDrain = false), pump())));
			return;
		}
		const now = Date.now();
		tokens = Math.min(OPEN_BURST, tokens + ((now - refilled) * OPEN_PER_SECOND) / 1000);
		refilled = now;
		if (tokens < 1) return void (timer = setTimeout(pump, Math.ceil(((1 - tokens) * 1000) / OPEN_PER_SECOND)));
		tokens--;
		tab(pending.shift());
	}
}
function tab(t) {
	const req = carry("/p", t, t);
	active++;
	req.on("close", () => (active--, pump()));
	// A reset from the host, or a tab that broke: the other goes too. A clean end of both closes both by itself.
	req.on("close", () => req.rstCode && t.destroy());
	t.on("close", (hadError) => hadError && !req.closed && req.close(http2.constants.NGHTTP2_CANCEL));
}
net
	.createServer({ allowHalfOpen: true }, (t) => {
		t.on("error", () => {});
		if (pending.length >= MAX_PENDING) return void t.resetAndDestroy();
		t.pause();
		pending.push(t);
		t.once("close", () => {
			const i = pending.indexOf(t);
			if (i >= 0) pending.splice(i, 1);
		});
		if (!timer) pump();
	})
	.listen(3128, "127.0.0.1");
