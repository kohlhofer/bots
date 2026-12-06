// Runs inside a workspace container as its one long-lived process, `node -e` (src/workspace.ts passes this file's text). It is
// src/box-guest.js made to carry many commands over the container's life instead of one: the container tool's relay for a mounted
// socket stops forwarding on every connection when several are open, so a workspace cannot start a guest per command, and a
// socket the host listens on again after the container started is not reached (measured: ECONNRESET until the container restarts).
// So this process opens ONE connection to /run/s.sock, marked "M", and is the HTTP/2 client on it (src/browser-mux.ts has the
// rules). Request body = to the host, response body = from the host. Streams:
//   `/cdp`      the control stream, opened first and exactly once. The host sends one JSON line per request:
//               {run: {slot, command, cwd, env, files, log?}} starts a command in a free slot (0 to SLOTS - 1); with `log`, a
//               path, its stdout and stderr are appended to that file (mode 0600) and only its exit comes as a frame; the guest sends
//               {free: slot} when a slot's command is over and the slot can be given again. Its end ends this process.
//   `/x/<slot>` one for each command, opened by the guest when it starts it: the guest sends frames [type u8][len u32][payload]
//               (1 stdout, 2 stderr, 3 {code, signal} at the end, 4 {error}), at most 32 KB each, then ends the stream. The host
//               cutting the stream kills the command: that is how a timeout or a stop reaches it.
//   `/p/<slot>` one for each connection the command makes to its proxy address 127.0.0.1:(BOX_PROXY_PORT + slot).
//   `/c/<slot>` one for each connection it makes to 127.0.0.1:(BOX_CONN_PORT + slot), the connection proxy's leg.
//   `/d/<n>`    one for each connection the host asks for with {dial: {n, port}} (n 0 to v, base 32): the guest connects to
//               127.0.0.1:port inside and carries it, so a port the owner approved is reachable from the Mac. A port
//               nothing listens on gives a stream that ends at once.
// Each slot's ports listen only while its command runs, so the host can hold each connection to the command that made it.
// A command runs as /bin/sh -c in its own process group, with exactly the environment the host named; the group is killed when
// it ends. Files the host sends are written with mode 0600 into BOX_TMP/.bots/<slot> (the container's tmpfs; never argv).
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
const CONN_PORT = Number(process.env.BOX_CONN_PORT) || 3200;
const SLOTS = 8;
const WINDOW = 256 * 1024;
const STREAMS = 129;
const CHUNK = 32 * 1024;
const MAX_LINE = 1024 * 1024;
const MAX_FILE = 64 * 1024;
const FILE_NAME = /^[A-Za-z0-9._-]{1,64}$/;
/** The commands running, by slot. */
const slots = new Array(SLOTS).fill(undefined);
const reapAll = () => {
	for (const s of slots)
		try {
			if (s && s.child && s.child.pid) process.kill(-s.child.pid, "SIGKILL");
		} catch {}
};
process.on("exit", reapAll);
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => process.exit(0));
// A connect to a socket no one listens on hangs in the container's relay (measured): it is given up after a while.
const sock = net.connect(SOCKET);
const hello = setTimeout(() => (console.error("h2: no answer on the socket"), process.exit(1)), 30_000);
sock.once("connect", () => clearTimeout(hello));
sock.on("error", (e) => (console.error("h2: " + e.message), process.exit(1)));
sock.write("M");
// node:http2 on a native socket stops reading while a write is pending (box-guest.js has why); writes complete at once.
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
const QUEUE = 1 << 20;
const waiting = [];
sock.on("drain", () => waiting.splice(0).forEach((f) => f()));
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
function carry(path, src, sink) {
	const req = session.request({ ":method": "POST", ":path": path }, { endStream: false });
	req.on("error", () => {});
	src.pipe(toStream(req));
	req.pipe(sink);
	return req;
}
const drain = () => new Writable({ write: (_c, _e, cb) => cb() });

// ---- one command ----
function frame(out, type, payload) {
	const h = Buffer.alloc(5);
	h[0] = type;
	h.writeUInt32BE(payload.length, 1);
	return out.write(Buffer.concat([h, payload]));
}
function forward(out, stream, type) {
	stream.on("data", (d) => {
		let ok = true;
		for (let i = 0; i < d.length; i += CHUNK) ok = frame(out, type, d.subarray(i, i + CHUNK));
		if (!ok) {
			stream.pause();
			out.once("drain", () => stream.resume());
		}
	});
}
/** Opens the slot's two ports; resolves with their servers, or rejects with neither left open (one left would hold the slot's port). */
function listenSlot(slot) {
	return Promise.allSettled([
		[PROXY_PORT + slot, "/p/" + slot],
		[CONN_PORT + slot, "/c/" + slot],
	].map(([port, path]) => new Promise((resolve, reject) => {
		const server = net.createServer({ allowHalfOpen: true }, (t) => accept(t, path));
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => resolve(server));
	}))).then((all) => {
		const up = all.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
		const bad = all.find((r) => r.status === "rejected");
		if (!bad) return up;
		for (const srv of up) srv.close();
		throw bad.reason;
	});
}
function runCommand(m) {
	const slot = m && Number.isInteger(m.slot) && m.slot >= 0 && m.slot < SLOTS ? m.slot : -1;
	if (slot < 0 || slots[slot]) return;
	const out = new PassThrough();
	out.on("error", () => {});
	const s = { out, child: undefined, servers: [], done: false };
	slots[slot] = s;
	const req = carry("/x/" + slot, out, drain());
	const finish = () => {
		if (s.done) return;
		s.done = true;
		try {
			if (s.child && s.child.pid) process.kill(-s.child.pid, "SIGKILL");
		} catch {}
		for (const srv of s.servers) srv.close();
		out.end();
		if (slots[slot] === s) slots[slot] = undefined;
		control.write(JSON.stringify({ free: slot }) + "\n");
	};
	// The host ended or cut the stream (it never sends on it otherwise): a timeout or a stop. The command goes with it. A clean end is
	// what the host's close of its leg arrives as, so both count.
	req.once("end", finish);
	req.once("close", finish);
	const fail = (message) => (frame(out, 4, Buffer.from(JSON.stringify({ error: String(message).slice(0, 300) }))), finish());
	if (typeof m.command !== "string" || typeof m.cwd !== "string" || typeof m.env !== "object" || m.env === null || Array.isArray(m.env) || (m.log !== undefined && typeof m.log !== "string")) return fail("the request is not a command");
	for (const v of Object.values(m.env)) if (typeof v !== "string") return fail("the request's environment is not text");
	try {
		const files = m.files && typeof m.files === "object" && !Array.isArray(m.files) ? m.files : {};
		const dir = TMP + "/.bots/" + slot;
		fs.rmSync(dir, { recursive: true, force: true });
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		fs.chmodSync(TMP + "/.bots", 0o700);
		for (const n of Object.keys(files)) {
			if (!FILE_NAME.test(n) || typeof files[n] !== "string" || files[n].length > MAX_FILE) return fail("a file of the request is not allowed");
			fs.writeFileSync(dir + "/" + n, files[n], { mode: 0o600 });
		}
		for (const k of ["HOME", "TMPDIR"]) if (typeof m.env[k] === "string") fs.mkdirSync(m.env[k], { recursive: true });
		fs.mkdirSync(m.cwd, { recursive: true });
		if (m.log) {
			fs.mkdirSync(require("node:path").dirname(m.log), { recursive: true });
			s.logFd = fs.openSync(m.log, "a", 0o600);
		}
	} catch (e) {
		return fail("the files of the request could not be written: " + e.message);
	}
	listenSlot(slot).then(
		(servers) => {
			s.servers = servers;
			// Ended while its ports opened (the host cut it): finish has run and freed the slot, so they are closed here.
			if (s.done) return void servers.forEach((srv) => srv.close());
			start(s, m, out, finish);
		},
		(e) => fail("the command's proxy could not listen: " + e.message),
	);
}
function start(s, m, out, finish) {
	const logged = s.logFd !== undefined;
	const child = cp.spawn("/bin/sh", ["-c", m.command], { cwd: m.cwd, env: m.env, detached: true, stdio: logged ? ["ignore", s.logFd, s.logFd] : ["ignore", "pipe", "pipe"] });
	if (logged) fs.closeSync(s.logFd);
	s.child = child;
	let end;
	let open = logged ? 0 : 2;
	let sent = false;
	const exit = () => {
		if (sent || !end) return;
		sent = true;
		frame(out, 3, Buffer.from(JSON.stringify({ code: end[0], signal: end[1] })));
		finish();
	};
	child.on("error", (e) => {
		if (!sent) ((sent = true), frame(out, 4, Buffer.from(JSON.stringify({ error: ("the command did not start: " + e.message).slice(0, 300) }))), finish());
	});
	if (!logged) {
		forward(out, child.stdout, 1);
		forward(out, child.stderr, 2);
		for (const st of [child.stdout, child.stderr]) st.on("close", () => --open === 0 && exit());
	}
	// A process the command left holds the pipes open: the exit is sent a second after the command's own end.
	child.on("exit", (code, signal) => {
		end = [code, signal];
		if (open === 0) exit();
		else setTimeout(exit, 1000);
	});
}

// ---- connections the host asks for ----
const DIALS = 32;
const dialing = new Array(DIALS).fill(false);
/** A dial for an n whose last stream has not closed here yet (the host frees n when its side closes, a moment sooner): it waits for it. */
const queued = new Array(DIALS).fill(undefined);
function dial(d) {
	const n = d && typeof d.n === "string" && /^[0-9a-v]$/.test(d.n) ? parseInt(d.n, 32) : -1;
	const port = d && Number.isInteger(d.port) && d.port > 0 && d.port < 65536 ? d.port : 0;
	if (n < 0 || !port) return;
	if (dialing[n]) return void (queued[n] = d);
	dialing[n] = true;
	const t = net.connect(port, "127.0.0.1");
	t.on("error", () => t.destroy());
	const req = carry("/d/" + d.n, t, t);
	req.on("close", () => {
		dialing[n] = false;
		t.destroy();
		const next = queued[n];
		queued[n] = undefined;
		if (next) dial(next);
	});
	t.on("close", (hadError) => hadError && !req.closed && req.close(http2.constants.NGHTTP2_CANCEL));
}

// ---- the control stream ----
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
				m = JSON.parse(line);
			} catch {
				continue;
			}
			if (m && m.run) runCommand(m.run);
			else if (m && m.dial) dial(m.dial);
		}
		cb();
	},
});
sink.on("error", () => {});
const control = new PassThrough();
carry("/cdp", control, sink).on("close", () => process.exit(0));

// ---- the proxy listeners ----
// As in box-guest.js: a connection waits paused until the socket's queue is short and a token of the guest's own bucket is there.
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
	while (pending.length && active < STREAMS - SLOTS - 1) {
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
	req.on("close", () => req.rstCode && t.destroy());
	t.on("close", (hadError) => hadError && !req.closed && req.close(http2.constants.NGHTTP2_CANCEL));
}
function accept(t, path) {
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
}
