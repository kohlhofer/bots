// Runs inside a shell container as `node -e` (src/shell-container.ts passes this file's text). The guest has no network
// interface; its only link is the unix socket mounted at /run/s.sock. It opens ONE connection to it, marked "M", and is the
// HTTP/2 client on it (src/browser-mux.ts has the rules; one connection, because the container tool's relay for a mounted
// socket stops forwarding on every connection when several are open). Request body = to the host, response body = from the
// host; each half ends on its own. Three kinds of stream:
//   `/cdp`  the control stream, opened first and exactly once (the name stays inside the mux's protocol). The host sends one
//           JSON line per command, {run: {command, cwd, env, files}}; the guest answers in frames [type u8][len u32][payload]:
//           1 stdout, 2 stderr, 3 {code, signal} at the end, 4 {error}. A frame is at most 32 KB (the host refuses over 64 KB).
//   `/p`    one for each connection a command makes to the proxy address 127.0.0.1:BOX_PROXY_PORT (default 3128).
//   `/c`    one for each connection a command makes to 127.0.0.1:BOX_CONN_PORT (default 3129), which the host carries to the
//           connection proxy (src/connection-proxy.ts) when the command was given connections, and refuses otherwise.
// The command runs as /bin/sh -c in its own process group, with exactly the environment the host named. Files the host sends
// are written with mode 0600 into BOX_TMP/.bots (0700, the container's tmpfs; default /tmp): nothing of them is in argv.
// One command per container: the host removes the container when it has the exit frame, which ends everything left in it.
// BOX_SOCKET, BOX_TMP, BOX_PROXY_PORT and BOX_CONN_PORT exist so that a test can run this on the host. Plain JS, node modules only.
const net = require("node:net");
const cp = require("node:child_process");
const fs = require("node:fs");
const http2 = require("node:http2");
const { StringDecoder } = require("node:string_decoder");
const { Duplex, PassThrough, Writable } = require("node:stream");
const SOCKET = process.env.BOX_SOCKET || "/run/s.sock";
const TMP = process.env.BOX_TMP || "/tmp";
const PROXY_PORT = Number(process.env.BOX_PROXY_PORT) || 3128;
const CONN_PORT = Number(process.env.BOX_CONN_PORT) || 3129;
const WINDOW = 256 * 1024;
const STREAMS = 65;
const CHUNK = 32 * 1024;
/** A request line from the host: the command, its environment and a few small files. */
const MAX_LINE = 1024 * 1024;
const MAX_FILE = 64 * 1024;
const FILE_NAME = /^[A-Za-z0-9._-]{1,64}$/;
let child;
let started = false;
const reap = () => {
	try {
		if (child && child.pid) process.kill(-child.pid, "SIGKILL");
	} catch {}
};
process.on("exit", reap);
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => process.exit(0));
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
// at once: a local end is read only while the socket's own queue is under QUEUE bytes, and the rest waits in its own kernel buffer.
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

// ---- the control stream ----
const out = new PassThrough();
out.on("error", () => {});
function frame(type, payload) {
	const h = Buffer.alloc(5);
	h[0] = type;
	h.writeUInt32BE(payload.length, 1);
	return out.write(Buffer.concat([h, payload]));
}
/** A stream of the command's output, sent in pieces of at most CHUNK and read only as fast as the host takes them. */
function forward(stream, type) {
	stream.on("data", (d) => {
		let ok = true;
		for (let i = 0; i < d.length; i += CHUNK) ok = frame(type, d.subarray(i, i + CHUNK));
		if (!ok) {
			stream.pause();
			out.once("drain", () => stream.resume());
		}
	});
}
const fail = (message) => frame(4, Buffer.from(JSON.stringify({ error: String(message).slice(0, 300) })));
function runCommand(m) {
	if (started) return fail("a second command in one container");
	started = true;
	if (!m || typeof m.command !== "string" || typeof m.cwd !== "string" || typeof m.env !== "object" || m.env === null || Array.isArray(m.env)) return fail("the request is not a command");
	for (const v of Object.values(m.env)) if (typeof v !== "string") return fail("the request's environment is not text");
	try {
		const files = m.files && typeof m.files === "object" && !Array.isArray(m.files) ? m.files : {};
		const names = Object.keys(files);
		if (names.length) {
			const dir = TMP + "/.bots";
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			fs.chmodSync(dir, 0o700);
			for (const n of names) {
				if (!FILE_NAME.test(n) || typeof files[n] !== "string" || files[n].length > MAX_FILE) return fail("a file of the request is not allowed");
				fs.writeFileSync(dir + "/" + n, files[n], { mode: 0o600 });
			}
		}
		if (typeof m.env.HOME === "string") fs.mkdirSync(m.env.HOME, { recursive: true });
	} catch (e) {
		return fail("the files of the request could not be written: " + e.message);
	}
	child = cp.spawn("/bin/sh", ["-c", m.command], { cwd: m.cwd, env: m.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
	let end;
	let open = 2;
	let sent = false;
	const finish = () => {
		if (sent || !end) return;
		sent = true;
		frame(3, Buffer.from(JSON.stringify({ code: end[0], signal: end[1] })));
	};
	child.on("error", (e) => {
		if (!sent) ((sent = true), fail("the command did not start: " + e.message));
	});
	forward(child.stdout, 1);
	forward(child.stderr, 2);
	for (const s of [child.stdout, child.stderr]) s.on("close", () => --open === 0 && finish());
	// A process the command left holds the pipes open: the exit is sent a second after the command's own end.
	child.on("exit", (code, signal) => {
		end = [code, signal];
		if (open === 0) finish();
		else setTimeout(finish, 1000);
	});
}
let lines = "";
const decoder = new StringDecoder("utf8");
const sink = new Writable({
	write(chunk, _enc, cb) {
		lines += decoder.write(chunk);
		if (lines.length > MAX_LINE) return process.exit(1);
		let i;
		while ((i = lines.indexOf("\n")) >= 0) {
			const line = lines.slice(0, i);
			lines = lines.slice(i + 1);
			let m;
			try {
				m = JSON.parse(line).run;
			} catch {
				fail("the request is not JSON");
				continue;
			}
			runCommand(m);
		}
		cb();
	},
});
sink.on("error", () => {});
carry("/cdp", out, sink).on("close", () => process.exit(0));

// ---- the proxy listener ----
// A command that opens and aborts connections faster than the host takes new streams (it slows a guest over 300 a second) would
// build a queue in the socket that the control frames wait behind. So a connection is accepted but not carried until the socket's
// queue is short, fewer than STREAMS - 1 of them are carried, and a bucket of the guest's own, under the host's rate, has a token.
// It waits paused in the order it came, its data in the kernel's buffer; one that the command resets meanwhile is dropped and
// costs the host nothing, and past MAX_PENDING waiting the newest is reset.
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
		const p = pending.shift();
		carried(p.t, p.path);
	}
}
function carried(t, path) {
	const req = carry(path, t, t);
	active++;
	req.on("close", () => (active--, pump()));
	// A reset from the host, or a connection that broke: the other goes too. A clean end of both closes both by itself.
	req.on("close", () => req.rstCode && t.destroy());
	t.on("close", (hadError) => hadError && !req.closed && req.close(http2.constants.NGHTTP2_CANCEL));
}
function listen(port, path) {
	net
		.createServer({ allowHalfOpen: true }, (t) => {
			t.on("error", () => {});
			if (pending.length >= MAX_PENDING) return void t.resetAndDestroy();
			t.pause();
			const entry = { t, path };
			pending.push(entry);
			t.once("close", () => {
				const i = pending.indexOf(entry);
				if (i >= 0) pending.splice(i, 1);
			});
			if (!timer) pump();
		})
		.on("error", (e) => (console.error("listen: " + e.message), process.exit(1)))
		.listen(port, "127.0.0.1");
}
listen(PROXY_PORT, "/p");
listen(CONN_PORT, "/c");
