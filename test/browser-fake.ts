// A stand-in for Apple's `container` CLI in `dir`, as fakeSecurity is for /usr/bin/security. It keeps its containers as
// files (c-<name>.json with a pid) and a helper process whose argv carries `--uuid <name>`, which is what a real
// container's runtime looks like to `pgrep -f`. `run` is also the fake guest: it connects to the socket it was given with
// -v, opens the one connection ("M") and stream 0 on it, and speaks DevTools from a spec in `dir/spec.json` (pages by URL, `navigateError` (a URL part that fails to load, with `navigateCode`, default ERR_FAKE), `oversize`, `connect`: targets to
// CONNECT through the proxy, one stream each, whose first response line goes to `dir/proxy.log` (the end or cut the host makes of a stream is logged to `dir/mux.log`), `fail`: a method (or a list of them) that answers with a protocol error, `stall`: a URL part whose Page.navigate is never answered, `silent`: a list of methods that are never answered, `rogue`: `{on, hex}` raw frames (hex, built by test/h2-frames.ts) written on the connection, or `{on, request: {method, path}}` a request of that kind, when a URL part is navigated, `failAt`: `{on, method, has?}`, a method that answers with a protocol error while the current URL contains `on` (and, with `has`, its params do too), `flood`: `{on, kind, ms, target}`, when a URL part is navigated the guest sends `kind` (small: one-byte DATA frames on a live tunnel to `target`; update, ping or settings: raw frames of that kind; open: streams opened and reset) as fast as the socket takes it for `ms`, and `dir/flood.log` says when it is done; the session's own errors are logged there and do not end the guest, since the host's answers to raw frames are acks that node did not ask for). A file `dir/hang` makes every call but
// `run` hang, `dir/stuck` makes kill and delete do nothing, `dir/runexit` makes `run` exit at once with the code in it (and `dir/runerr` is what it first writes to stderr), `dir/down` and `dir/noimage` are what the probe reads, `dir/lsobj`, `dir/lsnoid` and `dir/imgobj` change the shape of `ls` and `image ls`, `exec` prints `dir/exec.out` (default one interface lo and a refused connect) or fails with `dir/execfail`, a page's `ax` (the nodes `Accessibility.getFullAXTree` returns for the main frame; `frames`: [{id, url, ax, axFail, elements}], `elements`: how many elements a count finds, `extra`: the bytes it estimates beyond them, `walk` and `walkEls`: what the DOM walk of a page too large for its tree returns and the backend ids of the controls it kept), `nodes`: {backend id: {box: [x, y, w, h] in viewport pixels, z, inspect: the facts INSPECT would read (src/browser-page.ts), form: what FORM_FN would read (a form's entries, method, address), labels: [ids], within, toggles}}, `swapAfterHit` ({id: the id the node there becomes} after the first read at it), `swapOnPress` and `swapOnMove` ({id: the id the node there becomes} once the pointer is pressed or moved there), `downloadOn`, `popupOn`, `navigateOn`, `dialogOn` ({id: …} by the node a release lands on), `dialogOnPress` (the same for a press, whose answer is held until the dialog is handled), `dialogOnLoad`, `dialogOnCall` ({method, has?, type, message}: the first such command opens a dialog and is never answered), a page's `transition` (the type its history entry gets) and `unreachable`; every input goes to `dir/input.log`, every closed target to `dir/target.log`; `dir/live.json` (`form`: {node id: what FORM_FN reads there}, `evalError`: the message the read of the page's text fails with, `focusThrows`: the focus inspect throws in the page, `focusLost`: the field no longer has focus, `stallNav`: Page.navigate and navigateToHistoryEntry are never answered, `failWorld`: createIsolatedWorld fails, `badCount`: a count answers nonsense, `frames`: loader ids by frame, `gone`: backend ids that are no longer on the page, `inspect`: facts by id, `text`: text that appears; re-read at each use), `image pull` removes `noimage` unless `dir/pullfail` is set.
// `dir/runexitonce` makes only the first `run` exit at once, `dir/nobyteonce` makes only the first guest connect and send nothing (and say \"silent guest waiting\" on stderr), and `dir/mdie` makes the guest die right after its first byte M (each of the first two is taken when used).
// Pages as Chromium makes them: after a browser-level `Target.setAutoAttach` a target made by `createTarget` or opened by a page (`popupOn`, `submitOn` with `popup`) arrives by `Target.attachedToTarget` with `waitingForDebugger`, and nothing runs until `Runtime.runIfWaitingForDebugger`; a popup's `Page`, `Network` and `Emulation` commands are held until then (measured: the renderer answers them only once it runs), and its first request starts at the resume. On a session with `Fetch.enable` every document request is paused (`Fetch.requestPaused`, answered once by `Fetch.continueRequest` or `Fetch.failRequest`; a failed one ends in `Page.frameStoppedLoading` and no load): `Page.navigate` (it replies and commits only after the continue), history moves, a link (`navigateOn`), and `submitOn` ({node id: {method, url, reason, delayMs, frameId, popup, key, body, contentType (the pause carries them as postData and the Content-Type header, and dir/body.log has the body of each request sent), cutBody (the pause says there is a body and has none)}, or a list of them: a form the page sends on a release at that node, on a key while it has focus or on a choice made in it), `submitOnLoad` ({page url: the same}: a form the page sends as it loads), `submitOnMove` ({node id: the same}: a form the page sends when the pointer moves to that node, after its `delayMs`), `redirect` ({url: the url it answers with a redirect to, or {url, method}: a 307 keeps the method and the body, a 302 or 303 makes it a GET with none}) and `stray` ({on}: a pause on a session nobody attached) `popupRuns` (a page a page opens attaches with waitingForDebugger false) `failOn` ({sid, method}: a command that fails on one session) `stallWhilePressed` (a method that is never answered while a button is down) and `closedShadowOn` ({node id: true}: the focused element holds a closed shadow root, as `DOM.describeNode` tells). Nothing reaches the network unless `Fetch` lets it: `dir/sent.log` has each request sent (method and url), `dir/paused.log` each pause, `dir/fetch.log` each answer, `dir/order.log` every command with its session in the order they came, `dir/autoattach.log` the browser-level auto-attach. `reason` is what `Page.frameRequestedNavigation` says before the pause (a popup's has none, measured). `assertEveryPauseAnsweredOnce(dir)` checks the logs.
// Every argv is logged to `dir/argv.log`, every command to a page's session to `dir/cmd.log` (method and params). Always lists `hermes`, which nothing of ours may touch.
import fs from "node:fs";
import path from "node:path";
import { IMAGE_DIGEST } from "../src/browser.ts";
import assert from "node:assert/strict";
import { PNG } from "./helpers.ts";

export function fakeContainer(dir: string): string {
	const bin = path.join(dir, "container");
	fs.writeFileSync(
		bin,
		`#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const cp = require("node:child_process");
const dir = path.dirname(process.argv[1]);
const args = process.argv.slice(2);
const flag = (n) => fs.existsSync(path.join(dir, n));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const files = () => fs.readdirSync(dir).filter((f) => f.startsWith("c-") && f.endsWith(".json")).flatMap((f) => { try { return [JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"))]; } catch { return []; } });
const opt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
// The stand-in for the runtime helper outlives the run that made it (it is detached, as the real one is) but not the folder of the test that owns it.
// Every process of this fake ends once the test process that wrote it is gone, or after ten minutes, so a test that is killed
// leaves none behind: the helper is detached, so its parent says nothing, and the test's pid is written in. It ends by SIGTERM,
// so a run stops its guest first.
const owner = ${process.pid};
const born = Date.now();
setInterval(() => { if (!alive(owner) || Date.now() - born > 600_000) process.kill(process.pid, "SIGTERM"); }, 200).unref();
if (args[0] === "__runtime") { setInterval(() => { if (!fs.existsSync(dir)) process.exit(0); }, 200); }
else {
	fs.appendFileSync(path.join(dir, "argv.log"), JSON.stringify(args) + "\\n");
	if (args[0] !== "run" && flag("hang")) setTimeout(() => {}, 60000);
	else if (args[0] === "system") { console.log(flag("down") ? "status  stopped" : "status  running"); process.exit(flag("down") ? 1 : 0); }
	else if (args[0] === "image" && args[1] === "pull") { if (flag("pullfail")) process.exit(1); fs.rmSync(path.join(dir, "noimage"), { force: true }); console.log("pulled"); }
	else if (args[0] === "image") { console.log(flag("imgobj") ? JSON.stringify({ images: [] }) : JSON.stringify(flag("noimage") ? [] : [{ configuration: { name: "x", descriptor: { digest: ${JSON.stringify(IMAGE_DIGEST)} } } }])); }
	else if (args[0] === "exec") { const f = path.join(dir, "exec.out"); if (flag("execfail")) process.exit(1); console.log(fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "IF lo\\nCONNECT4 errno 101\\nCONNECT6 errno 101"); }
	else if (args[0] === "ls") {
		const mine = files().filter((c) => alive(c.pid)).map((c) => ({ configuration: { id: c.id, labels: c.labels }, status: { state: "running" } }));
		console.log(flag("lsobj") ? JSON.stringify({ containers: [] }) : flag("lsnoid") ? JSON.stringify([{ configuration: { name: "x" } }, ...mine]) : JSON.stringify([{ configuration: { id: "hermes", labels: {} }, status: { state: "running" } }, ...mine]));
	}
	else if (args[0] === "kill" || args[0] === "delete") {
		const name = args[args.length - 1];
		const f = path.join(dir, "c-" + name + ".json");
		if (!fs.existsSync(f)) { console.error("notFound"); process.exit(1); }
		if (!flag("stuck")) { try { process.kill(JSON.parse(fs.readFileSync(f, "utf8")).pid, "SIGKILL"); } catch {} if (args[0] === "delete") fs.rmSync(f); }
	}
	else if (args[0] === "run") {
		const name = opt("--name");
		// dir/runexit (its content is the code): the child exits at once, before it made a container or connected, with nothing on stderr, or with the content of dir/runerr there.
		if (flag("runexit")) { if (flag("runerr")) console.error(fs.readFileSync(path.join(dir, "runerr"), "utf8")); process.exit(Number(fs.readFileSync(path.join(dir, "runexit"), "utf8")) || 0); }
		// dir/runexitonce: only the first run exits at once (the flag is taken), as runexit does.
		if (flag("runexitonce")) { fs.rmSync(path.join(dir, "runexitonce")); process.exit(0); }
		const labels = {};
		args.forEach((a, i) => { if (a === "--label") { const [k, v] = args[i + 1].split("="); labels[k] = v; } });
		const helper = cp.spawn(process.execPath, [process.argv[1], "__runtime", "--uuid", name], { detached: true, stdio: "ignore" });
		helper.unref();
		fs.writeFileSync(path.join(dir, ".c-" + name), JSON.stringify({ id: name, labels, pid: helper.pid }));
		fs.renameSync(path.join(dir, ".c-" + name), path.join(dir, "c-" + name + ".json"));
		setInterval(() => { if (!alive(helper.pid)) process.exit(0); }, 50);
		const mount = opt("-v");
		if (mount && !flag("noguest")) guest(mount.split(":")[0], name);
	}
}
function guest(sock, name) {
	const spec = fs.existsSync(path.join(dir, "spec.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "spec.json"), "utf8")) : {};
	// Written then renamed: a test that sees the file reads the whole path, never an empty one (which net.connect takes as port 0).
	fs.writeFileSync(path.join(dir, ".sock-" + name), sock);
	fs.renameSync(path.join(dir, ".sock-" + name), path.join(dir, "sock-" + name));
	const http2 = require("node:http2");
	const c = net.connect(sock);
	c.on("error", () => process.exit(1));
	c.on("close", () => process.exit(0));
	const note = (file, line) => fs.appendFileSync(path.join(dir, file), line + "\\n");
	// dir/nobyteonce: only the first guest connects and sends nothing (the flag is taken), as a guest whose first byte never arrives.
	if (flag("nobyteonce")) { fs.rmSync(path.join(dir, "nobyteonce")); console.error("silent guest waiting"); return; }
	// The one connection, marked M, and HTTP/2 on it: DevTools is the stream /cdp, each proxied connection a stream /p. dir/mdie: the guest sends M and dies.
	c.write("M", flag("mdie") ? () => process.exit(1) : undefined);
	// node:http2 on a native socket owns its handle, and raw writes beside it (the flood) abort the process: with a flood the session runs over a Duplex, as the real guest's does.
	const { Duplex } = require("node:stream");
	class Shim extends Duplex {
		// The host answers a flood of SETTINGS or PING with acks that node did not ask for and ends the session over: they are dropped here, except the first SETTINGS ack (of the session's own).
		constructor() {
			super();
			let hdr = Buffer.alloc(0), left = 0, drop = false, acks = 0;
			const filter = (d) => {
				const out = [];
				let i = 0;
				while (i < d.length) {
					if (left) { const n = Math.min(left, d.length - i); if (!drop) out.push(d.subarray(i, i + n)); left -= n; i += n; continue; }
					const need = 9 - hdr.length, take = d.subarray(i, i + need);
					hdr = Buffer.concat([hdr, take]); i += take.length;
					if (hdr.length < 9) break;
					const type = hdr[3], ack = hdr[4] & 1;
					drop = ack && (type === 6 || (type === 4 && ++acks > 1));
					if (!drop) out.push(hdr);
					left = hdr.readUIntBE(0, 3);
					hdr = Buffer.alloc(0);
				}
				return Buffer.concat(out);
			};
			c.on("data", (d) => { const f = filter(d); if (f.length && !this.push(f)) c.pause(); });
			c.on("end", () => this.push(null));
			c.on("close", () => this.destroy());
		}
		_read() { c.resume(); }
		_write(chunk, _e, cb) { c.write(chunk); cb(); }
		_final(cb) { c.end(); cb(); }
		_destroy(e, cb) { c.destroy(); cb(e); }
	}
	const session = http2.connect("http://guest", { createConnection: () => (spec.flood ? new Shim() : c), settings: { enablePush: false, headerTableSize: 0 }, peerMaxConcurrentStreams: 65 });
	session.on("error", (e) => (spec.flood ? fs.appendFileSync(path.join(dir, "flood.log"), "error " + e.code + "\\n") : process.exit(1)));
	session.on("close", () => process.exit(0));
	const post = (p) => {
		const r = session.request({ ":method": "POST", ":path": p }, { endStream: false });
		r.on("error", () => {});
		return r;
	};
	const cdp = post("/cdp");
	const out = (b) => cdp.write(b);
	// One state for each page session (S1 is the first tab, S2 the next, ...): its URL, its documents' loader counter, its history and the dialog it holds.
	const sess = {};
	const st = (sid) => (sess[sid || "S1"] = sess[sid || "S1"] || { cur: "about:blank", loader: 0, hist: [], idx: -1, dialog: null, focus: null, swapped: null, pending: null, fetch: false, waiting: false, hold: false, queue: [], first: null });
	// Browser-level auto-attach (what Target.setAutoAttach asked for, or null), paused document requests by id, and the counter of their ids.
	let auto = null;
	let rid = 0;
	const pend = {};
	let hid = 0;
	let popups = 1;
	let created = 0;
	const checkedState = {};
	// What a test changes while the guest runs (a frame that navigated, a node that went, a field that changed): dir/live.json, read at each use.
	const live = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, "live.json"), "utf8")); } catch { return {}; } };
	let buf = Buffer.alloc(0);
	const send = (o) => out(Buffer.from(JSON.stringify(o) + "\\0"));
	const nodes = spec.nodes || {};
	const baseFacts = { tag: "div", type: "", role: "", href: "", fragmentOnly: false, download: false, target: "", disabled: false, readOnly: false, contenteditable: false, autocomplete: "", inputmode: "", checked: null, invisible: false, form: null, formMethod: null, formAction: null, options: [], multiple: false, inside: true, cover: null, nested: "" };
	const factsOf = (id, over) => { const f = Object.assign({}, baseFacts, (nodes[id] || {}).inspect, ((live().inspect || {})[id] || {}), over || {}); if (checkedState[id] !== undefined) f.checked = checkedState[id]; return f; };
	const hitAt = (S, x, y) => {
		let best = null, z = -1e9;
		for (const [id, n] of Object.entries(nodes)) {
			const b = n.box;
			if (!b || !b[2] || !b[3]) continue;
			if (x >= b[0] && x <= b[0] + b[2] && y >= b[1] && y <= b[1] + b[3] && (n.z || 0) >= z) { best = id; z = n.z || 0; }
		}
		if (best && S.swapped && S.swapped.from === best) best = S.swapped.to;
		return best;
	};
	const navigated = (S, sid, url, transition, noLoad) => {
		S.cur = url;
		S.loader++;
		S.hist = S.hist.slice(0, S.idx + 1);
		S.hist.push({ id: ++hid, url, transitionType: transition || ((spec.pages || {})[url] || {}).transition || "typed" });
		S.idx = S.hist.length - 1;
		send({ method: "Page.frameStartedLoading", params: { frameId: "T" + sid.slice(1) }, sessionId: sid });
		const loaderId = "L" + S.loader;
		setTimeout(() => send({ method: "Page.frameNavigated", params: { frame: { id: "T" + sid.slice(1), loaderId, url } }, sessionId: sid }), 2);
		if (!noLoad) setTimeout(() => { send({ method: "Page.lifecycleEvent", params: { name: "networkIdle" }, sessionId: sid }); send({ method: "Page.loadEventFired", params: {}, sessionId: sid }); send({ method: "Page.frameStoppedLoading", params: { frameId: "T" + sid.slice(1) }, sessionId: sid }); }, 20);
		const h = (spec.submitOnLoad || {})[url];
		if (h) setTimeout(() => submit(S, sid, Object.assign({}, h, { delayMs: 0 })), h.delayMs || 10);
	};
	// One document request of a page. Without Fetch on the session it is sent; with it, it is paused until an answer: continue sends it (and a redirect of the spec pauses the next hop), fail ends the navigation.
	const request = (S, sid, req, go, fail) => {
		const frameId = req.frameId || "T" + sid.slice(1);
		if (req.reason) send({ method: "Page.frameRequestedNavigation", params: { frameId, reason: req.reason, url: req.url, disposition: "currentTab" }, sessionId: sid });
		const through = (id) => {
			note("sent.log", req.method + " " + req.url);
			if (req.body !== undefined) note("body.log", req.method + " " + req.body);
			// A redirect is an address, or {url, method}: a 307 keeps the method and the body, a 302 or 303 makes it a GET with none.
			const hop = (spec.redirect || {})[req.url];
			const to = hop && (hop.url || hop);
			if (to) { const m = hop.method || req.method; return request(S, sid, { method: m, url: to, frameId: req.frameId, redirectedRequestId: id, body: m === req.method ? req.body : undefined, contentType: m === req.method ? req.contentType : undefined }, go, fail); }
			go(req.url);
		};
		if (!S.fetch) return through(undefined);
		const id = "R" + (++rid);
		note("paused.log", id + " " + sid + " " + req.method + " " + req.url);
		pend[id] = { sid, through: () => through(id), fail: () => { send({ method: "Page.frameStoppedLoading", params: { frameId }, sessionId: sid }); if (fail) fail(); } };
		send({ method: "Fetch.requestPaused", params: Object.assign({ requestId: id, request: Object.assign({ url: req.url, method: req.method, headers: req.contentType ? { "Content-Type": req.contentType } : {}, hasPostData: req.method === "POST" }, req.body !== undefined ? { postData: req.body } : {}, req.cutBody ? { hasPostData: true } : {}), frameId, resourceType: "Document" }, req.redirectedRequestId ? { redirectedRequestId: req.redirectedRequestId } : {}), sessionId: sid });
	};
	const toCommit = (S, sid, method) => (u) => navigated(S, sid, u, method === "POST" ? "form_submit" : undefined);
	// A page opened by another: its session's state, and what its first request is. With auto-attach it waits for the resume, else it runs and its request is sent at once.
	const makePopup = (url, req) => {
		const T = "T" + (++popups), psid = "S" + T.slice(1), ps = st(psid);
		ps.cur = url;
		const info = { targetId: T, type: "page", url: "", title: "" };
		send({ method: "Target.targetCreated", params: { targetInfo: info } });
		if (auto && spec.popupRuns) {
			// A page that was not held for the debugger (it ran, and made its request, before anything was sent to it).
			if (req) note("sent.log", req.method + " " + req.url);
			send({ method: "Target.attachedToTarget", params: { sessionId: psid, targetInfo: info, waitingForDebugger: false } });
		} else if (auto) {
			ps.waiting = true;
			ps.hold = true;
			ps.first = req || null;
			send({ method: "Target.attachedToTarget", params: { sessionId: psid, targetInfo: info, waitingForDebugger: true } });
		} else if (req) note("sent.log", req.method + " " + req.url);
		return psid;
	};
	// A form (or request) the page sends by itself: into a new tab or into its own frame.
	const submit = (S, sid, s) => {
		// A list is several at once (a page that sends more than one in a step).
		if (Array.isArray(s)) return void s.forEach((x) => submit(S, sid, x));
		// A page's timer (delayMs) sends it later.
		if (s.delayMs) return void setTimeout(() => submit(S, sid, Object.assign({}, s, { delayMs: 0 })), s.delayMs);
		const method = s.method || "POST";
		if (s.popup) return void makePopup(s.url, { method, url: s.url });
		request(S, sid, { method, url: s.url, reason: s.reason, frameId: s.frameId, body: s.body, contentType: s.contentType }, toCommit(S, sid, method));
	};
	const message = (m) => {
		if ((spec.silent || []).includes(m.method)) return;
		const sid = m.sessionId || "S1";
		const S = st(m.sessionId);
		const cur = S.cur;
		const P = m.params || {};
		const page = () => (spec.pages || {})[S.cur] || {};
		const frameOf = (id) => (id === "T" + sid.slice(1) ? page() : (page().frames || []).find((f) => f.id === id));
		const reply = (result) => send({ id: m.id, result: result || {} });
		if (!m.__re) note("order.log", (m.sessionId || "-") + " " + m.method);
		if (m.sessionId && !m.__re) note("cmd.log", m.method + " " + JSON.stringify(m.params || {}).slice(0, 300));
		// A page waiting for the debugger answers nothing that the renderer answers until it runs (measured on a popup).
		if (S.waiting && S.hold && !m.__re && /^(Page|Network|Emulation)\\./.test(m.method)) return void S.queue.push(m);
		if ([].concat(spec.fail || []).includes(m.method)) return send({ id: m.id, error: { message: "fake failure" } });
		// A command that fails on one session only (failOn: {sid, method}).
		if (spec.failOn && m.sessionId === spec.failOn.sid && m.method === spec.failOn.method) return send({ id: m.id, error: { message: "fake failure" } });
		// The page's text read fails with the message in live.json's evalError (the probe's constant does not).
		if (m.method === "Runtime.evaluate" && live().evalError && JSON.stringify(P).includes("const links")) return send({ id: m.id, error: { message: live().evalError } });
		if (spec.failAt && cur.includes(spec.failAt.on) && m.method === spec.failAt.method && (!spec.failAt.has || JSON.stringify(P).includes(spec.failAt.has))) return send({ id: m.id, error: { message: "fake failure" } });
		// While a dialog is open the page answers nothing that runs in it (measured, the frame tree too).
		// A frame that went between two commands, and a count that is not a count (live.json: failWorld, badCount).
		if (live().failWorld && m.method === "Page.createIsolatedWorld") return send({ id: m.id, error: { message: "No frame for given id found" } });
		if (live().badCount && m.method === "Runtime.callFunctionOn" && /getElementsByTagName/.test(P.functionDeclaration)) return send({ id: m.id, result: { result: { type: "string", value: "nope" } } });
		if (S.dialog && (/^(Runtime|Accessibility)\\./.test(m.method) || m.method === "Page.captureScreenshot" || m.method === "Page.getFrameTree")) return;
		const err = (message) => send({ id: m.id, error: { message } });
		// A navigation the browser never accepts (live.json: stallNav): the page's own history moves too.
		if (live().stallNav && (m.method === "Page.navigate" || m.method === "Page.navigateToHistoryEntry")) return;
		// A command the page never answers once a click was released (live: stallAfterRelease: the method).
		if (S.released && live().stallAfterRelease === m.method) return;
		// A dialog that opens while a command is under way (a timer): the first call of its method opens it and is never answered.
		if (spec.dialogOnCall && m.method === spec.dialogOnCall.method && !S.dialogOnCallDone && (!spec.dialogOnCall.has || JSON.stringify(P).includes(spec.dialogOnCall.has))) {
			S.dialogOnCallDone = true;
			S.dialog = spec.dialogOnCall;
			return send({ method: "Page.javascriptDialogOpening", params: { type: S.dialog.type, message: S.dialog.message, defaultPrompt: "", url: S.cur }, sessionId: sid });
		}
		const gone = (id) => !nodes[id] || (live().gone || []).includes(Number(id));
		const oid = (o) => String(o || "").replace(/^o-/, "");
		if (m.method === "Browser.getVersion") reply({ product: "HeadlessChrome/0.0.0-fake" });
		else if (m.method === "Browser.setPermission") { note("perm.log", JSON.stringify(m.params)); reply({}); }
		else if (m.method === "Target.createTarget") {
			const T = created++ === 0 ? "T1" : "T" + (++popups);
			reply({ targetId: T });
			if (auto) { const psid = "S" + T.slice(1); st(psid).waiting = true; setTimeout(() => send({ method: "Target.attachedToTarget", params: { sessionId: psid, targetInfo: { targetId: T, type: "page", url: "about:blank", title: "" }, waitingForDebugger: true } }), 1); }
		}
		else if (m.method === "Target.setAutoAttach" && !m.sessionId) { note("autoattach.log", JSON.stringify(P)); auto = P.autoAttach ? P : null; reply({}); }
		else if (m.method === "Fetch.enable") { S.fetch = true; reply({}); }
		else if (m.method === "Fetch.disable") { S.fetch = false; reply({}); }
		else if (m.method === "Fetch.continueRequest" || m.method === "Fetch.failRequest") {
			const p = pend[P.requestId];
			if (!p || p.sid !== sid) { note("fetch.log", P.requestId + " " + sid + " dup"); return err("Invalid InterceptionId."); }
			delete pend[P.requestId];
			note("fetch.log", P.requestId + " " + sid + " " + (m.method === "Fetch.failRequest" ? "fail " + P.errorReason : "continue"));
			// The acknowledgement can come late (live: lateAck, ms), as it does behind a guest's flood; the command has taken effect.
			if (live().lateAck) setTimeout(() => reply({}), live().lateAck); else reply({});
			if (m.method === "Fetch.failRequest") p.fail(); else p.through();
		}
		else if (m.method === "Runtime.runIfWaitingForDebugger") {
			reply({});
			if (S.waiting) {
				S.waiting = false;
				for (const x of S.queue.splice(0)) { x.__re = true; message(x); }
				if (S.first) { const f = S.first; S.first = null; request(S, sid, f, toCommit(S, sid, f.method)); }
			}
		}
		else if (m.method === "Target.attachToTarget") reply({ sessionId: "S" + P.targetId.slice(1) });
		else if (m.method === "Target.getTargetInfo") { const T = st("S" + P.targetId.slice(1)); reply({ targetInfo: { targetId: P.targetId, type: "page", title: ((spec.pages || {})[T.cur] || {}).title || "", url: T.cur } }); }
		else if (m.method === "Target.closeTarget") { note("target.log", "close " + P.targetId); reply({ success: true }); send({ method: "Target.targetDestroyed", params: { targetId: P.targetId } }); }
		else if (m.method === "Page.navigate") {
			S.cur = P.url;
			if (spec.stall && S.cur.includes(spec.stall)) return;
			if (spec.stray && P.url.includes(spec.stray.on)) { const id = "R" + (++rid); note("paused.log", id + " S99 GET " + P.url); pend[id] = { sid: "S99", through: () => {}, fail: () => {} }; send({ method: "Fetch.requestPaused", params: { requestId: id, request: { url: P.url, method: "GET", headers: {} }, frameId: "T99", resourceType: "Document" }, sessionId: "S99" }); }
			if (spec.navigateError && S.cur.includes(spec.navigateError)) reply({ frameId: "T" + sid.slice(1), errorText: "net::" + (spec.navigateCode || "ERR_FAKE") });
			else request(S, sid, { method: "GET", url: P.url }, () => {
				navigated(S, sid, P.url, undefined, !!(spec.dialogOnLoad && P.url.includes(spec.dialogOnLoad.on)));
				reply({ frameId: "T" + sid.slice(1), loaderId: "L" + S.loader });
				if (spec.oversize && S.cur.includes(spec.oversize)) out(Buffer.from("x".repeat(5000) + "\\0"));
				if (spec.rogue && S.cur.includes(spec.rogue.on)) {
					if (spec.rogue.hex) c.write(Buffer.from(spec.rogue.hex, "hex"));
					if (spec.rogue.request) session.request({ ":method": spec.rogue.request.method, ":path": spec.rogue.request.path }).on("error", () => {});
				}
				if (spec.flood && S.cur.includes(spec.flood.on)) flood(spec.flood);
				if (spec.dialogOnLoad && S.cur.includes(spec.dialogOnLoad.on)) { S.dialog = spec.dialogOnLoad; send({ method: "Page.javascriptDialogOpening", params: { type: S.dialog.type, message: S.dialog.message, defaultPrompt: "", url: S.cur }, sessionId: sid }); }
			}, () => reply({ frameId: "T" + sid.slice(1), errorText: "net::ERR_ABORTED" }));
		}
		else if (m.method === "Page.enable" && sid !== "S1") setTimeout(() => reply({}), 60);
		else if (m.method === "Page.getNavigationHistory") reply({ currentIndex: S.idx, entries: S.hist });
		else if (m.method === "Page.navigateToHistoryEntry") {
			const i = S.hist.findIndex((e) => e.id === P.entryId);
			if (i < 0) return err("no such entry");
			request(S, sid, { method: "GET", url: S.hist[i].url }, () => {
				S.idx = i; S.cur = S.hist[i].url; S.loader++;
				reply({});
				send({ method: "Page.frameStartedLoading", params: { frameId: "T" + sid.slice(1) }, sessionId: sid });
				setTimeout(() => { send({ method: "Page.lifecycleEvent", params: { name: "networkIdle" }, sessionId: sid }); send({ method: "Page.loadEventFired", params: {}, sessionId: sid }); send({ method: "Page.frameStoppedLoading", params: { frameId: "T" + sid.slice(1) }, sessionId: sid }); }, 20);
			});
		}
		else if (m.method === "Page.handleJavaScriptDialog") {
			S.dialog = null;
			reply({});
			send({ method: "Page.javascriptDialogClosed", params: { result: !!P.accept }, sessionId: sid });
			if (S.pending) { send({ id: S.pending.id, result: {} }); S.pending = null; }
		}
		else if (m.method === "Page.createIsolatedWorld") reply({ executionContextId: P.frameId && P.frameId !== "T" + sid.slice(1) ? 100 + (page().frames || []).findIndex((f) => f.id === P.frameId) : 7 });
		else if (m.method === "Page.getLayoutMetrics") reply({ cssVisualViewport: { pageX: 0, pageY: 0 } });
		else if (m.method === "Page.getFrameTree") {
			const l = live().frames || {};
			const T = "T" + sid.slice(1);
			reply({ frameTree: { frame: Object.assign({ id: T, loaderId: l[T] || "L" + S.loader, url: S.cur }, page().unreachable ? { unreachableUrl: S.cur } : {}), childFrames: (page().frames || []).map((f) => ({ frame: { id: f.id, parentId: T, loaderId: l[f.id] || "LF-" + f.id, url: f.url } })) } });
		}
		else if (m.method === "Accessibility.getFullAXTree") {
			const f = frameOf(P.frameId || "T" + sid.slice(1));
			if (!f || f.axFail) return err("fake: no such frame");
			reply({ nodes: f.ax || [] });
		}
		else if (m.method === "DOM.resolveNode") { if (gone(P.backendNodeId)) return err("No node with given id found"); reply({ object: { type: "object", objectId: "o-" + P.backendNodeId } }); }
		else if (m.method === "DOM.scrollIntoViewIfNeeded") { if (gone(P.backendNodeId)) return err("No node with given id found"); note("input.log", "scroll " + P.backendNodeId); reply({}); }
		else if (m.method === "DOM.focus") { if (gone(P.backendNodeId) || (nodes[P.backendNodeId].inspect || {}).unfocusable) return err("Element is not focusable"); S.focus = String(P.backendNodeId); note("input.log", "focus " + P.backendNodeId); reply({}); }
		else if (m.method === "DOM.getContentQuads") {
			if (gone(P.backendNodeId)) return err("No node with given id found");
			const b = nodes[P.backendNodeId].box;
			reply({ quads: b && b[2] && b[3] ? [[b[0], b[1], b[0] + b[2], b[1], b[0] + b[2], b[1] + b[3], b[0], b[1] + b[3]]] : [] });
		}
		else if (m.method === "DOM.getNodeForLocation") {
			// A read the page never answers while the button is down (stallWhilePressed: the method).
			if (S.pressed && spec.stallWhilePressed === m.method) return;
			// The page swaps the node at the Nth read of a point (swapAtHit: {n, from, to}), whatever came before.
			S.hits = (S.hits || 0) + 1;
			if (spec.swapAtHit && S.hits === spec.swapAtHit.n && !S.swapped) S.swapped = { from: String(spec.swapAtHit.from), to: String(spec.swapAtHit.to) };
			const id = hitAt(S, P.x, P.y);
			note("input.log", "hit " + P.x + " " + P.y + " -> " + id);
			if (!id) return err("Could not find node at given location");
			// The page swaps the node a few milliseconds after it was first read there (a timer): later reads see the other one.
			if (spec.swapAfterHit && spec.swapAfterHit[id] && !S.swapped) S.swapped = { from: id, to: String(spec.swapAfterHit[id]) };
			reply({ backendNodeId: Number(id), frameId: nodes[id].frameId || "T" + sid.slice(1) });
		}
		else if (m.method === "DOM.describeNode" && P.backendNodeId !== undefined) reply({ node: { backendNodeId: P.backendNodeId, nodeName: (nodes[P.backendNodeId] || {}).nodeName || "DIV" } });
		else if (m.method === "DOM.describeNode" && /^el\\d+$/.test(P.objectId || "")) reply({ node: { backendNodeId: (page().walkEls || [])[Number(P.objectId.slice(2))] } });
		else if (m.method === "DOM.describeNode" && /^o-/.test(P.objectId || "")) reply({ node: Object.assign({ backendNodeId: Number(oid(P.objectId)) }, (spec.closedShadowOn || {})[oid(P.objectId)] ? { shadowRoots: [{ shadowRootType: "closed" }] } : {}) });
		else if (m.method === "Input.dispatchMouseEvent") {
			note("input.log", "mouse " + P.type + " " + P.x + " " + P.y);
			const id = hitAt(S, P.x, P.y);
			if (P.type === "mouseMoved" && id && (spec.swapOnMove || {})[id]) S.swapped = { from: id, to: String(spec.swapOnMove[id]) };
			// A form the page sends by itself (a timer: delayMs) once the pointer has moved to the node: it lands while the step's check is under way.
			if (P.type === "mouseMoved" && id && (spec.submitOnMove || {})[id]) submit(S, sid, spec.submitOnMove[id]);
			if (P.type === "mousePressed" && id && (spec.swapOnPress || {})[id]) S.swapped = { from: id, to: String(spec.swapOnPress[id]) };
				if (P.type === "mousePressed") S.pressed = true;
				if (P.type === "mouseReleased") { S.pressed = false; S.released = true; }
			if (P.type === "mousePressed" && id && (spec.dialogOnPress || {})[id]) {
	S.dialog = spec.dialogOnPress[id];
	S.pending = m;
	return send({ method: "Page.javascriptDialogOpening", params: { type: S.dialog.type, message: S.dialog.message, defaultPrompt: "", url: S.cur }, sessionId: sid });
}
if (P.type === "mouseReleased" && id) {
				if (nodes[id].toggles) checkedState[nodes[id].toggles] = !factsOf(nodes[id].toggles).checked;
				if ((spec.downloadOn || {})[id]) { send({ method: "Page.frameStartedLoading", params: { frameId: "T" + sid.slice(1) }, sessionId: sid }); send({ method: "Page.downloadWillBegin", params: { url: spec.downloadOn[id] }, sessionId: sid }); }
				// One popup after another, a few ms apart, as a page's script opens them.
				[].concat((spec.popupOn || {})[id] || []).forEach((u, i) => setTimeout(() => makePopup(u, { method: "GET", url: u }), 15 * i));
				if ((spec.submitOn || {})[id]) submit(S, sid, spec.submitOn[id]);
				if ((spec.navigateOn || {})[id]) request(S, sid, { method: "GET", url: spec.navigateOn[id], reason: "scriptInitiated" }, (u) => navigated(S, sid, u));
				if ((spec.dialogOn || {})[id]) {
					S.dialog = spec.dialogOn[id];
					S.pending = m;
					return send({ method: "Page.javascriptDialogOpening", params: { type: S.dialog.type, message: S.dialog.message, defaultPrompt: "", url: S.cur }, sessionId: sid });
				}
			}
			reply({});
		}
		else if (m.method === "Input.dispatchKeyEvent") {
			note("input.log", "key " + P.type + " " + P.code);
			const k = P.type !== "keyUp" && S.focus ? (spec.submitOn || {})[S.focus] : null;
			if (k && (!k.key || k.key === P.code)) submit(S, sid, k);
			reply({});
		}
		else if (m.method === "Input.insertText") { note("input.log", "text " + P.text); reply({}); }
		// The form a submit button would send (FORM_FN, which holds INSPECT_FN's text too: asked first): nodes[id].form, or live.json's form[id] when a test changes it while the guest runs.
		else if (m.method === "Runtime.callFunctionOn" && /bots:form/.test(P.functionDeclaration)) {
			const id = oid(P.objectId);
			if (gone(id)) return err("Cannot find context with specified id");
			note("input.log", "form " + id);
			reply({ result: { type: "string", value: JSON.stringify(((live().form || {})[id]) || (nodes[id] || {}).form || { none: true }) } });
		}
		else if (m.method === "Runtime.callFunctionOn" && /bots:inspect/.test(P.functionDeclaration)) {
			const id = oid(P.objectId);
			if (gone(id)) return err("Cannot find context with specified id");
			const target = P.arguments && P.arguments[0] && P.arguments[0].objectId ? oid(P.arguments[0].objectId) : null;
			let f;
			if (target) {
				const labels = ((nodes[target] || {}).labels || []).map(String);
				const direct = id === target || (nodes[id] || {}).within === target;
				const viaLabel = labels.includes(id);
				f = factsOf(direct || !viaLabel ? id : target, { inside: direct || viaLabel });
				if (!(direct || viaLabel)) f.cover = (nodes[id].inspect || {}).cover || null;
			} else f = factsOf(id);
			reply({ result: { type: "string", value: JSON.stringify(f) } });
		}
		else if (m.method === "Runtime.callFunctionOn" && /bots:act/.test(P.functionDeclaration)) {
			const op = P.arguments[0].value, arg = P.arguments[1] ? P.arguments[1].value : undefined;
			// A choice the page does not take (live optionFails): the command fails.
			if (op === "option" && live().optionFails) return send({ id: m.id, error: { message: "fake failure" } });
			note("input.log", "act " + op + (arg === undefined ? "" : " " + arg));
			// A choice whose change handler submits the form (submitOn keyed by the select's id).
			if (op === "option" && (spec.submitOn || {})[oid(P.objectId)]) submit(S, sid, spec.submitOn[oid(P.objectId)]);
			reply({ result: { type: "boolean", value: !(op === "focused" && live().focusLost) } });
		}
		else if (m.method === "Runtime.callFunctionOn" && /bots:label/.test(P.functionDeclaration)) {
			const l = ((nodes[oid(P.objectId)] || {}).labels || [])[0];
			reply({ result: l === undefined ? { type: "object", subtype: "null", value: null } : { type: "object", objectId: "o-" + l } });
		}
		else if (m.method === "Runtime.callFunctionOn" && /getElementsByTagName/.test(P.functionDeclaration)) {
			const f = (P.executionContextId >= 100 ? (page().frames || [])[P.executionContextId - 100] : page()) || {};
			reply({ result: { type: "string", value: JSON.stringify({ n: f.elements !== undefined ? f.elements : (f.ax || []).length, title: f.title !== undefined ? f.title : (page().title || ""), extra: f.extra || 0 }) } });
		}
		else if (m.method === "Runtime.callFunctionOn" && /maxRefs/.test(P.functionDeclaration)) reply({ result: { type: "string", value: JSON.stringify(page().walk || { lines: [] }) } });
		else if (m.method === "Runtime.callFunctionOn" && /globalThis\\.__botsEls \\|\\|/.test(P.functionDeclaration)) reply({ result: { type: "object", objectId: "els" } });
		else if (m.method === "Runtime.getProperties") reply({ result: [...(page().walkEls || []).map((b, i) => ({ name: String(i), value: { type: "object", objectId: "el" + i } })), { name: "length", value: { type: "number", value: (page().walkEls || []).length } }] });
		else if (m.method === "Runtime.evaluate" && /bots:focused/.test(P.expression || "")) { const fid = live().focusId !== undefined ? String(live().focusId) : S.focus; reply({ result: { type: "object", objectId: "o-" + (fid && nodes[fid] ? fid : "50") } }); }
		else if (m.method === "Runtime.evaluate" && /bots:inspect/.test(P.expression || "") && live().focusThrows) reply({ exceptionDetails: { text: "Uncaught", exception: { type: "object" } }, result: { type: "object" } });
else if (m.method === "Runtime.evaluate" && /bots:inspect/.test(P.expression || "")) { const fid = live().focusId !== undefined ? String(live().focusId) : S.focus; reply({ result: { type: "string", value: JSON.stringify(fid && nodes[fid] ? factsOf(fid) : Object.assign({}, baseFacts, { tag: "body" })) } }); }
		else if (m.method === "Runtime.evaluate" && /bots:has/.test(P.expression || "")) {
			const want = JSON.parse(/includes\\((".*")\\); \\}\\)\\(\\)$/.exec(P.expression)[1]);
			reply({ result: { type: "boolean", value: String(page().text || "").includes(want) || String((live().text || "")).includes(want) } });
		}
		else if (m.method === "Runtime.evaluate") reply({ result: { type: "string", value: JSON.stringify(Object.assign({}, (spec.pages || {})[S.cur] || { title: "", url: S.cur, text: "", links: [] }, { ax: undefined, frames: undefined, walk: undefined })) } });
		else if (m.method === "Page.captureScreenshot") reply({ data: spec.badPng ? "AAAA" : ${JSON.stringify(PNG)} });
		else reply({});
	};
	// Raw frames, whole, so that they can sit between node's own writes on the connection.
	const raw = (type, flags, id, p) => { const h = Buffer.alloc(9); h.writeUIntBE(p.length, 0, 3); h[3] = type; h[4] = flags; h.writeUInt32BE(id, 5); return Buffer.concat([h, p]); };
	const flood = (f) => {
		const end = Date.now() + f.ms;
		let tunnel;
		const go = () => {
			let sent = 0;
			const turn = () => {
				if (Date.now() >= end || c.destroyed) return note("flood.log", "done " + sent);
				const parts = [];
				for (let i = 0; i < 100; i++) {
					if (f.kind === "small") parts.push(raw(0, 0, tunnel.id, Buffer.from("x")));
					else if (f.kind === "update") parts.push(raw(8, 0, 0, Buffer.from([0, 0, 0, 1])));
					else if (f.kind === "ping") parts.push(raw(6, 0, 0, Buffer.alloc(8)));
					else if (f.kind === "settings") parts.push(raw(4, 0, 0, Buffer.alloc(0)));
				}
				if (f.kind === "open") for (let i = 0; i < 10; i++) post("/p").close(http2.constants.NGHTTP2_CANCEL);
				sent += parts.length + (f.kind === "open" ? 10 : 0);
				if (parts.length && !c.write(Buffer.concat(parts))) c.once("drain", () => setImmediate(turn));
				else setTimeout(turn, f.kind === "open" ? 20 : 0);
			};
			turn();
		};
		if (f.kind !== "small") return go();
		tunnel = post("/p");
		tunnel.once("data", go);
		tunnel.on("data", () => {});
		tunnel.write("CONNECT " + f.target + " HTTP/1.1\\r\\nHost: " + f.target + "\\r\\n\\r\\n");
	};
	cdp.on("data", (d) => {
		buf = Buffer.concat([buf, d]);
		let i;
		while ((i = buf.indexOf(0)) >= 0) { const m = JSON.parse(buf.subarray(0, i).toString("utf8")); buf = buf.subarray(i + 1); message(m); }
	});
	// churn: {n, target, batch}: 64 streams are held open and answered, then for n rounds the oldest (batch of them, default 1) are cut (as a closing tab does) and as many new ones opened at once, so 64 are open each time one opens. A stream that ends without an answer is a lost leg ("L <round>" in dir/churn.log, and the round counts); "done" ends the log.
	if (spec.churn) {
		const held = [];
		let rounds = 0;
		const done = () => note("churn.log", "done");
		const turn = () => {
			if (rounds >= spec.churn.n) return done();
			// \`batch\` tabs close and as many open in the same turn, so the host reads them together.
			const k = spec.churn.batch || 1;
			rounds += k;
			for (let i = 0; i < k; i++) held.shift().close(http2.constants.NGHTTP2_CANCEL);
			for (let i = 0; i < k; i++) one();
		};
		const one = () => {
			const r = post("/p");
			let answered = false;
			r.on("data", () => { if (answered) return; answered = true; held.push(r); if (held.length === 64) turn(); });
			r.on("close", () => { if (answered) return; note("churn.log", "L " + rounds + " rst " + r.rstCode); if (++rounds >= spec.churn.n) done(); else one(); });
			r.write("CONNECT " + spec.churn.target + " HTTP/1.1\\r\\nHost: " + spec.churn.target + "\\r\\n\\r\\n");
		};
		for (let i = 0; i < 64; i++) one();
	}
	// One stream for each target to CONNECT through the proxy; its first response line goes to proxy.log, and the end of it (the host's end or its cut) to mux.log.
	(spec.connect || []).forEach((target, i) => {
		const r = post("/p");
		let answered = false, closed = false;
		const gone = () => { if (!closed) { closed = true; note("mux.log", "X " + (i + 1)); } };
		r.on("data", (d) => { if (!answered) { answered = true; note("proxy.log", d.toString("latin1").split("\\r\\n")[0]); } });
		r.on("end", gone);
		r.on("close", gone);
		r.write("CONNECT " + target + " HTTP/1.1\\r\\nHost: " + target + "\\r\\n\\r\\n");
	});
}
`,
		{ mode: 0o755 },
	);
	return bin;
}

/** Every request the fake guest paused was answered once, and nothing but a pause was answered: the logs of a rig's directory. */
export function assertEveryPauseAnsweredOnce(dir: string): void {
	const read = (f: string) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), "utf8").split("\n").filter(Boolean) : []);
	const paused = read("paused.log").map((l) => l.split(" ")[0]);
	const answers = read("fetch.log").map((l) => l.split(" "));
	for (const id of paused) assert.equal(answers.filter((a) => a[0] === id && a[2] !== "dup").length, 1, `pause ${id} was answered ${answers.filter((a) => a[0] === id && a[2] !== "dup").length} times`);
	assert.deepEqual(answers.filter((a) => a[2] === "dup"), [], "an answer went to a request that was not paused or was answered already");
}
