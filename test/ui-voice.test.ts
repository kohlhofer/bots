// The Voice page in node over the fake document, with fake devices: what it says in each state (off, a server that does not answer, no persona, an insecure page,
// a blocked microphone, a speaker that stays suspended, busy, answers waiting), what a tap starts, the frames it sends and the order of them, and that a tap while a
// reply plays stops it first. The real devices are the browser's; the Chrome check with a fake microphone is in docs/testing.md.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { findAll, fire, loadMain, mod, pageText, persona, pluginMod, settle, startPage } from "./ui-dom.ts";

const PAGE = { plugin: "voice", id: "talk", label: "Voice", module: "voice.js", styles: ["voice.css"] };
const voiceFile = (name: string) => fs.readFileSync(path.join(import.meta.dirname, "..", "plugins", "voice", "ui", name), "utf8");

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

// ---- fake devices ----

class FakeContext {
	static all: FakeContext[] = [];
	state = "suspended";
	sampleRate = 48_000;
	currentTime = 0;
	destination = {};
	onstatechange: (() => void) | null = null;
	resumed = 0;
	suspended = 0;
	closed = false;
	sources: Any[] = [];
	added: string[] = [];
	audioWorklet = { addModule: async (u: string) => void this.added.push(u) };
	static stays = false;
	constructor() {
		FakeContext.all.push(this);
	}
	resume() {
		this.resumed++;
		if (!FakeContext.stays) {
			this.state = "running";
			this.onstatechange?.();
		}
		return Promise.resolve();
	}
	suspend() {
		this.suspended++;
		this.state = "suspended";
		this.onstatechange?.();
		return Promise.resolve();
	}
	createMediaStreamDestination() { return { stream: { id: "out" } }; }
	createMediaStreamSource() { return { connect: (n: Any) => n }; }
	createGain() { return { gain: { value: 1 }, connect: (n: Any) => n }; }
	createBuffer(_c: number, len: number, rate: number) { return { duration: len / rate, copyToChannel() {} }; }
	createBufferSource() {
		const s: Any = { onended: null, stopped: false, connect() {}, start() {}, stop() { s.stopped = true; } };
		this.sources.push(s);
		return s;
	}
	close() { this.closed = true; }
}
class FakeAudio {
	static all: FakeAudio[] = [];
	paused = true;
	autoplay = false;
	srcObject: Any = null;
	constructor() { FakeAudio.all.push(this); }
	play() { this.paused = false; return Promise.resolve(); }
}
class FakeNode {
	static all: FakeNode[] = [];
	port: Any = { onmessage: null };
	ctx: Any;
	name: string;
	constructor(ctx: Any, name: string) { this.ctx = ctx; this.name = name; FakeNode.all.push(this); }
	connect(n: Any) { return n; }
}
class FakeSocket {
	static all: FakeSocket[] = [];
	readyState = 1;
	binaryType = "";
	sent: (string | Uint8Array)[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((e: { data: unknown }) => void) | null = null;
	onclose: (() => void) | null = null;
	closed = false;
	url: string;
	protocols: string[];
	constructor(url: string, protocols: string[]) { this.url = url; this.protocols = protocols; FakeSocket.all.push(this); }
	send(d: string | Uint8Array) { this.sent.push(d); }
	close() { this.closed = true; this.readyState = 3; }
	json(): Any[] { return this.sent.filter((x): x is string => typeof x === "string").map((x) => JSON.parse(x)); }
	of(type: string): Any[] { return this.json().filter((m) => m.type === type); }
	binary(): Uint8Array[] { return this.sent.filter((x): x is Uint8Array => typeof x !== "string"); }
	/** The server says something. */
	say(m: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(m) }); }
	sound(bytes: number) { this.onmessage?.({ data: new ArrayBuffer(bytes) }); }
}

type Opts = { hold?: Promise<void>; wake?: boolean; secure?: boolean; mic?: "ok" | Error; stay?: boolean; tracks?: { stopped: number } };
async function voicePage(t: Parameters<typeof startPage>[0], o: Opts = {}) {
	const started = await startPage(t);
	const root = started.page.mountRoot();
	const v = await pluginMod("voice", "voice.js");
	v.resetForTest();
	t.after(() => v.resetForTest());
	const late = await mod("late");
	// The context the page hands a plugin's module: the core's helpers and the plugin's own API, files and socket.
	v.useContext((await mod("plugins")).contextFor(PAGE));
	FakeContext.all = []; FakeContext.stays = o.stay === true; FakeAudio.all = []; FakeNode.all = []; FakeSocket.all = [];
	const tracks = o.tracks ?? { stopped: 0 };
	const asked: unknown[] = [];
	// The page's own clock, which only a test moves; navigator.wakeLock is a fake that counts.
	const clock = { t: 1_000_000 };
	const wake = { requests: [] as string[], released: 0, fail: false, lost: () => {} };
	v.setHost({
		now: () => clock.t,
		wakeLock: o.wake === false ? undefined : { request: async (kind: string) => { if (wake.fail) throw new Error("denied"); wake.requests.push(kind); return { release: () => { wake.released++; return Promise.resolve(); }, addEventListener: (_t: string, fn: () => void) => { wake.lost = fn; } }; } },
		WebSocket: FakeSocket, AudioContext: FakeContext, AudioWorkletNode: FakeNode, Audio: FakeAudio, secure: o.secure !== false,
		mediaDevices: { getUserMedia: async (c: unknown) => { asked.push(c); if (o.hold) await o.hold; if (o.mic instanceof Error) throw o.mic; return { getTracks: () => [{ stop: () => tracks.stopped++ }] }; } },
	});
	started.page.on("POST", "/api/plugins/voice/socket/ticket", () => ({ ticket: "TICKET-1", expires_in: 30 }));
	const net = await mod("net");
	net.setToken("t");
	const draw = () => { late.rerender(); };
	late.wire(() => { const main = v.voiceView(); root.replaceChildren(main.bar, main); }, () => {});
	return { ...started, root, v, V: v.V, asked, tracks, clock, wake, draw, text: () => pageText(root), button: () => findAll(root, (n) => n.attrs?.id === "voice-talk")[0] as Any };
}
const ON = { configured: true, persona: { id: "scout", name: "Scout" }, busy: false, waiting: 0 };
const session = (extra: Record<string, unknown> = {}) => ({ type: "session", name: "Scout", upstream: "open", answers: [], open: 0, ...extra });

/** A started session: tapped, connected, hello answered, the model's session open. */
async function started(t: Parameters<typeof startPage>[0], o: Opts = {}) {
	const p = await voicePage(t, o);
	p.V.check = ON;
	p.draw();
	await p.v.startVoice();
	const ws = FakeSocket.all[0];
	ws.onopen?.();
	ws.say(session());
	return { ...p, ws, player: FakeContext.all[0], micCtx: FakeContext.all[1] };
}

// ---- states ----

test("off: no voice block says so and how, with no button; a server that does not answer, or no persona, says its reason and where the setup is", async (t) => {
	const p = await voicePage(t);
	p.V.check = { configured: false, reason: "off", said: "Voice is off. Add a voice block to bots.yaml to turn it on; docs/voice.md says how." };
	p.draw();
	assert.match(p.text(), /Voice is off\. Add a voice block/);
	assert.equal(p.button(), undefined);
	for (const [reason, said] of [["unreachable", "The voice server does not answer. Is it running?"], ["persona", "The voice block names a persona this house does not have."], ["key", "The voice server's key file is missing or empty."], ["model", "The voice server does not list the voice model."]]) {
		p.V.check = { configured: false, reason, said };
		p.draw();
		assert.ok(p.text().includes(said), reason);
		assert.match(p.text(), /docs\/voice\.md says how to set it up/);
		assert.equal(p.button(), undefined, reason);
	}
	p.V.check = null;
	p.draw();
	assert.match(p.text(), /Loading/);
	p.V.checkError = "boom";
	p.draw();
	assert.match(p.text(), /Voice did not load: boom/);
});

test("loadVoice reads GET /api/plugins/voice/status?check=1", async (t) => {
	const p = await voicePage(t);
	p.page.on("GET", "/api/plugins/voice/status?check=1", () => ON);
	await p.v.loadVoice();
	assert.deepEqual(p.V.check, ON);
	p.page.on("GET", "/api/plugins/voice/status?check=1", () => ({ status: 500, json: { error: "nope" } }));
	await p.v.loadVoice();
	assert.equal(p.V.checkError, "nope");
});

test("configured: the persona's name, the button tinted by its hue, the warm line, and 'Start'", async (t) => {
	const p = await voicePage(t);
	p.V.check = ON;
	p.draw();
	assert.match(p.text(), /Requests go to Scout\./);
	assert.equal((p.text().match(/Start/g) ?? []).length, 1, "one instruction, said once");
	assert.equal(p.button().tag, "button");
	assert.match(p.button().style.cssText ?? "", /--h:\d+/);
	assert.equal(p.button().attrs["aria-label"], "Start a conversation");
	assert.equal(p.button().attrs.disabled, undefined);
	assert.ok(!/Keep this screen open/.test(p.text()), "the hint comes when something is with the persona");
});

test("an insecure page or one with no microphone API says it needs https, disables the button, and a tap does nothing but say so", async (t) => {
	const p = await voicePage(t, { secure: false });
	p.V.check = ON;
	p.draw();
	assert.ok(p.text().includes(p.v.insecureWords()));
	assert.ok("disabled" in p.button().attrs);
	await p.v.startVoice();
	assert.equal(p.V.phase, "off");
	assert.equal(FakeSocket.all.length, 0);
	assert.equal(p.page.calls.filter((c) => c.path === "/api/plugins/voice/socket/ticket").length, 0, "no ticket asked for");
	assert.match(p.V.error, /https/);
});

test("a blocked microphone, a device without one, or one in use says so in plain words and opens no socket", async (t) => {
	for (const [name, want] of [["NotAllowedError", /microphone is blocked for this page/], ["NotFoundError", /no microphone to listen with/], ["NotReadableError", /Another app is using the microphone/]] as const) {
		const tracks = { stopped: 0 };
		const p = await voicePage(t, { mic: Object.assign(new Error("x"), { name }), tracks });
		p.V.check = ON;
		p.draw();
		await p.v.startVoice();
		assert.equal(p.V.phase, "off", name);
		assert.match(p.V.error, want, name);
		assert.equal(FakeSocket.all.length, 0);
		assert.equal(p.page.calls.filter((c) => c.path === "/api/plugins/voice/socket/ticket").length, 0, "the ticket is asked for after the microphone is allowed");
		p.draw();
		assert.match(p.text(), want, "the page shows it");
		assert.equal(p.button().attrs.disabled, undefined, "and can be tapped again");
	}
	const p = await voicePage(t);
	assert.match(p.v.micWords(new Error("odd")), /could not start: odd/);
});

// ---- a session ----

test("a tap starts the speaker and the microphone inside the gesture, then the socket with the ticket as a subprotocol, and says hello with a client id that stays", async (t) => {
	const s = await started(t);
	assert.equal(s.player.resumed, 1, "the speaker was resumed by the tap");
	assert.equal(FakeAudio.all[0].paused, false);
	assert.deepEqual(s.micCtx.added, ["/ui/plugins/voice/tap.js"], "the worklet is a file, not a blob");
	assert.equal(s.asked.length, 1);
	assert.deepEqual(s.ws.protocols, ["bots-plugin", "ticket.TICKET-1"]);
	assert.equal(s.ws.url, "ws://127.0.0.1:7766/api/plugins/voice/socket");
	assert.ok(!s.ws.url.includes("TICKET") && !s.ws.url.includes("?"), "the ticket is never in the URL");
	const [hello] = s.ws.of("hello");
	assert.match(hello.client, /^[0-9a-f]{16}$/);
	assert.equal(s.V.phase, "ready");
	assert.deepEqual(s.ws.of("audio"), [{ type: "audio", state: "running" }], "the speaker's state is reported");
	assert.equal(s.page.storage.get("bots.voice.client"), hello.client);
	s.v.leaveVoice();
	await s.v.startVoice();
	FakeSocket.all.at(-1)!.onopen?.();
	assert.equal(FakeSocket.all.at(-1)!.of("hello")[0].client, hello.client);
});

/** `n` blocks of 20 ms at the microphone's 48 kHz, all at one level. */
const mic = (n: number, level: number) => {
	const node = FakeNode.all[0];
	for (let i = 0; i < n; i++) node.port.onmessage({ data: new Float32Array(960).fill(level) });
};
const QUIET = 0.003;
const LOUD = 0.05;
const types = (ws: FakeSocket) => ws.json().map((m) => m.type);
/** A tap on the big button after the finger has had time to land on its current words. */
const tap = (s: { button(): Any; clock: { t: number } }) => { s.clock.t += 700; fire(s.button(), "click"); };

test("a turn with one tap: nothing leaves while the room is quiet, voice sends turn.begin and then its audio, and quiet ends it with no second tap", async (t) => {
	const s = await started(t);
	s.draw();
	assert.ok(!/Keep this screen open/.test(s.text()), "nothing is asked yet: no hint");
	assert.match(s.text(), /I'm listening\. Just talk\./);
	assert.equal(s.V.phase, "ready");
	mic(50, QUIET);
	assert.equal(s.ws.binary().length, 0, "a quiet room is never sent");
	assert.equal(s.ws.of("turn.begin").length, 0);
	mic(3, LOUD);
	assert.equal(s.ws.of("hold").length, 1, "the first sign of a voice holds what is playing");
	assert.equal(s.ws.of("turn.begin").length, 0, "but it is not a turn yet");
	mic(12, LOUD);
	const begin = s.ws.of("turn.begin");
	assert.equal(begin.length, 1, "300 ms of voice make it one");
	assert.ok(begin[0].backlog_ms >= 300 && begin[0].backlog_ms <= 700, `the head was captured ${begin[0].backlog_ms} ms ago`);
	assert.equal(begin[0].quiet_ms, undefined, "nothing was played, so there is no clock of the speaker to give");
	const at = s.ws.sent.findIndex((x) => typeof x === "string" && JSON.parse(x).type === "turn.begin");
	assert.ok(s.ws.sent.slice(0, at).every((x) => typeof x === "string"), "no audio before turn.begin");
	const burst = s.ws.binary().length;
	assert.ok(burst >= 15, `the preroll and the onset went up in one burst: ${burst}`);
	assert.equal(s.V.phase, "listening");
	assert.equal(s.button().attrs["aria-label"], "Send");
	// A 20 ms block at 48 kHz is 960 samples: 480 samples, 960 bytes at 24 kHz.
	assert.equal(s.ws.binary()[0].length, 960);
	mic(5, LOUD);
	assert.equal(s.ws.binary().length, burst + 5);
	const spoken = s.ws.binary().length;
	mic(39, QUIET);
	assert.equal(s.ws.of("turn.end").length, 0);
	mic(1, QUIET);
	assert.equal(s.ws.of("turn.end").length, 1, "800 ms of quiet ends it, with no tap");
	assert.equal(s.ws.binary().length, spoken, "the quiet tail was held back and never sent");
	assert.equal(s.V.phase, "thinking");
	mic(5, QUIET);
	assert.equal(s.ws.binary().length, spoken, "nothing goes up while it thinks");
	assert.equal(s.ws.of("turn.begin").length, 1, "one turn, one begin");
	s.ws.say({ type: "turn", state: "speaking" });
	s.ws.say({ type: "reply.text", delta: "Hello " });
	s.ws.say({ type: "reply.text", delta: "there." });
	s.ws.sound(960);
	assert.equal(s.player.sources.length, 1, "the sound is scheduled");
	assert.equal(s.V.phase, "speaking");
	s.ws.say({ type: "turn", state: "idle" });
	assert.equal(s.V.phase, "speaking", "idle while sound still plays");
	assert.deepEqual(s.V.log.at(-1), { who: "Voice", text: "Hello there." });
	s.player.sources[0].onended();
	assert.equal(s.V.phase, "ready");
	// A pause inside a turn is sent when the voice comes back.
	mic(15, LOUD);
	const before = s.ws.binary().length;
	mic(10, QUIET);
	assert.equal(s.ws.binary().length, before, "a pause is held");
	mic(1, LOUD);
	assert.equal(s.ws.binary().length, before + 11, "and goes with the voice that follows it");
	// Send ends the turn now.
	tap(s);
	assert.equal(s.ws.of("turn.end").length, 2);
	assert.equal(s.V.phase, "thinking");
	assert.ok(types(s.ws).indexOf("hello") === 0);
});

test("speaking over a reply pauses it at the first sign and releases it if it was a noise; a real turn cuts it; the cut reply's late sound is not played", async (t) => {
	const s = await started(t);
	s.ws.say({ type: "turn", state: "speaking" });
	s.ws.sound(960);
	s.player.currentTime = 0.5;
	mic(5, LOUD);
	assert.equal(s.ws.of("hold").length, 0, "five blocks over a reply are not a voice");
	mic(1, LOUD);
	assert.equal(s.ws.of("hold").length, 1);
	assert.equal(typeof s.ws.of("hold")[0].played_ms, "number");
	assert.equal(s.player.suspended, 1, "the sound is paused, not cut");
	assert.equal(s.player.sources[0].stopped, false);
	assert.equal(s.ws.of("cancel").length, 0, "and nothing is cancelled");
	// A noise: it stops before 300 ms of voice.
	mic(40, QUIET);
	assert.equal(s.ws.of("release").length, 1);
	assert.equal(s.player.sources[0].stopped, false, "the same reply goes on where it paused");
	assert.equal(s.player.state, "running");
	assert.equal(s.ws.of("turn.begin").length, 0);
	assert.equal(s.V.phase, "speaking");
	// A real turn over the reply: hold, then turn.begin, which is what cuts the reply; the page sends no cancel of its own.
	mic(300, QUIET);
	mic(6, LOUD);
	mic(9, LOUD);
	assert.equal(s.ws.of("hold").length, 2);
	assert.equal(s.ws.of("turn.begin").length, 1);
	assert.ok(s.player.sources[0].stopped, "the cut reply is gone from the speaker");
	assert.equal(s.ws.of("cancel").length, 0);
	assert.ok(types(s.ws).lastIndexOf("hold") < types(s.ws).lastIndexOf("turn.begin"));
	const n = s.player.sources.length;
	s.ws.sound(960);
	assert.equal(s.player.sources.length, n, "what the server sent of the cut reply is not played");
	s.ws.say({ type: "turn", state: "speaking" });
	s.ws.sound(960);
	assert.equal(s.player.sources.length, n + 1, "a new reply is");
});

test("a Stop tap during a reply or while it thinks cancels it and keeps listening; no turn is begun", async (t) => {
	const s = await started(t);
	s.ws.say({ type: "turn", state: "speaking" });
	s.ws.sound(960);
	s.player.currentTime = 1.5;
	s.draw();
	assert.equal(s.button().attrs["aria-label"], "Stop");
	tap(s);
	assert.deepEqual(s.ws.json().filter((m) => m.type === "cancel" || m.type === "turn.begin").map((m) => m.type), ["cancel"], "the stop sends no turn");
	assert.equal(typeof s.ws.of("cancel")[0].played_ms, "number");
	assert.ok(s.player.sources[0].stopped, "the sound stopped");
	assert.equal(s.V.phase, "ready");
	assert.equal(s.tracks.stopped, 0, "the microphone stays open");
	s.ws.say({ type: "turn", state: "thinking" });
	tap(s);
	assert.equal(s.ws.of("cancel").length, 2);
	assert.equal(s.ws.of("turn.begin").length, 0);
	assert.equal(s.V.phase, "ready");
	// A tap while only listening for you does nothing.
	tap(s);
	assert.equal(s.ws.of("cancel").length, 2);
});

test("two barge-ins in a row that never became a turn put the page in half-duplex with one note: nothing is heard while sound plays, and Stop still cancels; a real barge-in resets the count", async (t) => {
	const s = await started(t);
	const bargeAndDiscard = () => {
		s.ws.say({ type: "turn", state: "speaking" });
		s.ws.sound(960);
		mic(6, LOUD);
		mic(40, QUIET);
	};
	bargeAndDiscard();
	assert.equal(s.V.halfDuplex, false);
	// A real one in between: the count starts over.
	mic(300, QUIET);
	mic(6, LOUD); mic(9, LOUD);
	assert.equal(s.ws.of("turn.begin").length, 1);
	mic(45, QUIET);
	s.ws.say({ type: "turn", state: "idle" });
	bargeAndDiscard();
	assert.equal(s.V.halfDuplex, false, "one false barge-in since the real one");
	bargeAndDiscard();
	assert.equal(s.V.halfDuplex, true);
	assert.match(s.V.note, /I kept hearing myself through the speaker, so I'll finish before I listen\. Headphones let you talk over me\./);
	s.draw();
	assert.match(s.text(), /Speaking\. Tap Stop to interrupt|Headphones let you talk over me/);
	// Sound is playing: loud blocks do nothing now.
	const holds = s.ws.of("hold").length;
	mic(30, LOUD);
	assert.equal(s.ws.of("hold").length, holds);
	assert.equal(s.ws.of("turn.begin").length, 1);
	tap(s);
	assert.equal(s.ws.of("cancel").length, 1, "Stop works");
	// Sound over for 300 ms: it listens again.
	mic(20, QUIET);
	mic(15, LOUD);
	assert.equal(s.ws.of("turn.begin").length, 2);
});

test("End cancels what is live, closes the socket and lets the microphone go, with no error; the button says Start again", async (t) => {
	const s = await started(t);
	s.draw();
	const end = findAll(s.root, (n) => n.attrs?.id === "voice-end")[0];
	assert.ok(end, "always there while a conversation is on");
	s.ws.say({ type: "turn", state: "speaking" });
	s.ws.sound(960);
	fire(end, "click");
	assert.equal(s.ws.of("cancel").length, 1);
	assert.ok(s.ws.closed);
	assert.equal(s.tracks.stopped, 1);
	assert.equal(s.V.phase, "off");
	assert.equal(s.V.error, "");
	s.draw();
	assert.match(s.text(), /Start/);
	assert.ok(!findAll(s.root, (n) => n.attrs?.id === "voice-end")[0], "no End when nothing is on");
	// Ready and quiet: nothing to cancel.
	const u = await started(t);
	u.draw();
	fire(findAll(u.root, (n) => n.attrs?.id === "voice-end")[0], "click");
	assert.equal(u.ws.of("cancel").length, 0);
	assert.ok(u.ws.closed);
});

test("an answer spoken while someone is speaking is not played and not lost: the page says unplayed and plays none of its sound", async (t) => {
	const s = await started(t);
	mic(3, LOUD);
	s.ws.say({ type: "speech", id: "x1", kind: "reply", persona: "scout", text: "Four." });
	assert.deepEqual(s.ws.of("unplayed"), [{ type: "unplayed", id: "x1" }]);
	assert.equal(s.V.speaking, null);
	const n = s.player.sources.length;
	s.ws.sound(960);
	assert.equal(s.player.sources.length, n, "its sound is dropped");
	mic(15, LOUD);
	s.ws.say({ type: "speech", id: "x2", kind: "reply", persona: "scout", text: "Five." });
	assert.equal(s.ws.of("unplayed").length, 2, "and during an open turn too");
	// After the turn the next answer plays.
	s.ws.say({ type: "speech", id: "x3", kind: "reply", persona: "scout", text: "Six." });
	mic(45, QUIET);
	s.ws.say({ type: "speech", id: "x4", kind: "reply", persona: "scout", text: "Seven." });
	assert.equal(s.V.speaking?.id, "x4");
});

test("a block's error resets the turn and the page keeps listening; a turn too long says so and the next one is heard", async (t) => {
	const s = await started(t);
	mic(20, LOUD);
	assert.equal(s.V.phase, "listening");
	s.ws.say({ type: "error", code: "too-long", said: "That went on for over a minute, so I let it go. Try it shorter." });
	assert.equal(s.V.phase, "ready");
	assert.match(s.V.error, /over a minute/);
	mic(5, LOUD);
	assert.equal(s.ws.of("turn.begin").length, 1, "nothing more of the long turn is begun again");
	mic(60, QUIET);
	mic(20, LOUD);
	assert.equal(s.ws.of("turn.begin").length, 2, "the next turn is heard");
});

test("a turn that begins after the page's own sound says how long it had been over (quiet_ms), for the bridge's echo cut", async (t) => {
	const s = await started(t);
	s.draw();
	// A turn begun after sound that stopped: quiet_ms is how long it had been over at the head.
	s.ws.say({ type: "turn", state: "speaking" });
	s.ws.sound(960);
	mic(3, QUIET);
	s.player.sources[0].onended();
	mic(25, QUIET);
	mic(3, LOUD); mic(12, LOUD);
	const begin = s.ws.of("turn.begin")[0];
	assert.equal(typeof begin.quiet_ms, "number");
	assert.ok(begin.quiet_ms >= 200, `the head was at least 300 ms after the sound: ${begin.quiet_ms}`);
});

test("a request that was asked is logged and counted; one that was not sent says so as a note", async (t) => {
	const s = await started(t);
	s.ws.say({ type: "ask", id: "a1", name: "Scout", asked: "what is two plus two", open: 1 });
	s.draw();
	assert.deepEqual(s.V.log.at(-1), { who: "you", text: "Asked Scout: what is two plus two", ask: "a1" });
	assert.match(s.text(), /1 request is with Scout\./);
	s.ws.say({ type: "answers", items: [], open: 0 });
	s.draw();
	assert.ok(!/request is with|requests are with/.test(s.text()), "an answer that came back takes the count down");
	s.ws.say({ type: "ask.refused", said: "I didn't send that. Tap and ask again." });
	s.draw();
	assert.equal((s.text().match(/I didn't send that\. Tap and ask again\./g) ?? []).length, 1, "shown once, in the log");
	assert.equal(s.V.note, "");
});

// ---- answers that wait ----

test("answers waiting show with a Play button while the speaker is suspended; a tap resumes it inside the gesture and asks the server to retry", async (t) => {
	const s = await started(t, { stay: true });
	assert.deepEqual(s.ws.of("audio").at(-1), { type: "audio", state: "suspended" }, "after the tap the speaker is still suspended: the server is told");
	s.ws.say({ type: "answers", items: [{ id: "x1", kind: "reply", persona: "scout", text: "It is four.", tried: false }, { id: "x2", kind: "silent", persona: "scout", text: "Scout finished without writing back.", tried: false }] });
	s.draw();
	assert.match(s.text(), /2 answers waiting/);
	assert.match(s.text(), /It is four\./);
	const play = findAll(s.root, (n) => n.attrs?.id === "voice-play")[0];
	assert.ok(play, "a Play button");
	assert.match(pageText(play), /Play them/);
	const before = s.player.resumed;
	await fire(play, "click");
	assert.equal(s.player.resumed, before + 1);
	assert.deepEqual(s.ws.of("audio").at(-1), { type: "audio", state: "suspended", retry: true });
	await s.v.playAnswers();
	assert.equal(s.player.resumed, before + 2, "playAnswers is what the button calls");
});

test("with the speaker running, answers wait without a button until the server has tried and failed", async (t) => {
	const s = await started(t);
	s.ws.say({ type: "answers", items: [{ id: "x1", kind: "reply", persona: "scout", text: "One.", tried: false }] });
	s.draw();
	assert.match(s.text(), /1 answer waiting/);
	assert.equal(findAll(s.root, (n) => n.attrs?.id === "voice-play").length, 0, "it is about to be spoken by itself");
	s.ws.say({ type: "answers", items: [{ id: "x1", kind: "reply", persona: "scout", text: "One.", tried: true }] });
	s.draw();
	assert.equal(findAll(s.root, (n) => n.attrs?.id === "voice-play").length, 1, "one the server could not play can be tried again");
});

test("a spoken answer: the server's speech plays, and the page says played only when the sound ended with the speaker running; unplayed when it could not", async (t) => {
	const s = await started(t);
	s.ws.say({ type: "speech", id: "x1", kind: "reply", persona: "scout", text: "It is four.", bytes: 960 });
	assert.equal(s.V.phase, "speaking");
	assert.deepEqual(s.V.log.at(-1), { who: "Scout", text: "It is four." });
	s.ws.sound(960);
	s.ws.say({ type: "speech.end", id: "x1" });
	assert.equal(s.ws.of("played").length, 0, "the sound is still playing");
	s.player.sources.at(-1).onended();
	assert.deepEqual(s.ws.of("played"), [{ type: "played", id: "x1" }]);
	assert.equal(s.V.phase, "ready");
	// A speaker that stopped meanwhile: unplayed, so the answer stays waiting.
	s.ws.say({ type: "speech", id: "x2", kind: "reply", persona: "scout", text: "Two.", bytes: 960 });
	s.ws.sound(960);
	s.ws.say({ type: "speech.end", id: "x2" });
	s.player.state = "suspended";
	s.player.sources.at(-1).onended();
	assert.deepEqual(s.ws.of("unplayed"), [{ type: "unplayed", id: "x2" }]);
	s.player.state = "running";
	// An answer that comes while the model's own reply is still playing waits behind it, and says played only when both are over.
	s.ws.say({ type: "turn", state: "speaking" });
	s.ws.sound(960);
	const reply = s.player.sources.at(-1);
	s.ws.say({ type: "speech", id: "x4", kind: "reply", persona: "scout", text: "Four.", bytes: 960 });
	assert.equal(reply.stopped, false, "the reply's tail is not cut off");
	s.ws.sound(960);
	s.ws.say({ type: "speech.end", id: "x4" });
	reply.onended();
	assert.equal(s.ws.of("played").filter((m: Any) => m.id === "x4").length, 0, "the answer's own sound is still playing");
	s.player.sources.at(-1).onended();
	assert.equal(s.ws.of("played").filter((m: Any) => m.id === "x4").length, 1);
	// Speech that was cut short by a tap is never announced as played.
	s.ws.say({ type: "speech", id: "x5", kind: "reply", persona: "scout", text: "Five.", bytes: 960 });
	s.ws.sound(960);
	tap(s);
	assert.equal(s.ws.of("played").filter((m: Any) => m.id === "x5").length, 0);
});

// ---- ending ----

test("each error that ends the session closes the socket, stops the microphone and says why; one that does not leaves the page ready", async (t) => {
	for (const [code, said] of [["busy", "Voice is busy on another device."], ["idle", "The voice session ended because nothing was said for 10 minutes. Tap to start again."], ["busy-upstream", "The voice server already has a voice session open, in another tab or app. Close it, then tap to start again."], ["unreachable", "The voice server did not answer. Is it running?"]]) {
		const tracks = { stopped: 0 };
		const s = await started(t, { tracks });
		s.ws.say({ type: "error", code, said });
		assert.equal(s.V.phase, "off", code);
		assert.equal(s.V.error, said);
		assert.ok(s.ws.closed, code);
		assert.equal(tracks.stopped, 1, "the microphone was released");
		s.draw();
		assert.ok(s.text().includes(said));
		assert.equal(s.button().attrs.disabled, undefined, "a tap starts again");
	}
	const s = await started(t);
	s.ws.say({ type: "error", code: "model", said: "The voice model hit a problem with that. Try again." });
	assert.equal(s.V.phase, "ready");
	assert.match(s.V.error, /hit a problem/);
	s.ws.say({ type: "error", code: "timeout", said: "The voice model took too long to answer. Try again." });
	assert.equal(s.V.phase, "ready");
	s.ws.say({ type: "upstream", state: "closed" });
	assert.equal(s.V.phase, "off", "the model's session closing ends it");
});

test("the socket closing under the page says so; leaving the page closes it and releases the microphone", async (t) => {
	const tracks = { stopped: 0 };
	const s = await started(t, { tracks });
	s.ws.onclose?.();
	assert.equal(s.V.phase, "off");
	assert.match(s.V.error, /connection to bots closed/);
	const s2 = await started(t, { tracks });
	s2.v.leaveVoice();
	assert.equal(s2.V.phase, "off");
	assert.ok(s2.ws.closed);
	assert.ok(tracks.stopped >= 2);
	s2.v.leaveVoice();
});

// ---- the shell ----

test("the sidebar has a Voice entry only when the house lists the page; the old #/voice lands on it, and the shell draws it through the plugin's module", async (t) => {
	const started = await startPage(t);
	const root = started.page.mountRoot();
	const v = await pluginMod("voice", "voice.js");
	v.resetForTest();
	t.after(() => v.resetForTest());
	(await mod("plugins")).setImporter(async () => v);
	await loadMain();
	const net = await mod("net");
	const { S } = await mod("state");
	const late = await mod("late");
	net.setToken("t");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	S.status = { running: [], pending: [], model: "ok" };
	late.rerender();
	const entry = () => findAll(root, (n) => n.tag === "a" && n.attrs.href === "#/plugin/voice/talk");
	assert.equal(entry().length, 0, "no entry without a block");
	S.pages = [PAGE];
	late.rerender();
	assert.equal(entry().length, 1);
	const { route } = await mod("router");
	started.page.location.hash = "#/voice";
	assert.deepEqual(route(), { view: "plugin", plugin: "voice", page: "talk" });
	assert.deepEqual(started.page.location.replaced, ["#/plugin/voice/talk"]);
	started.page.on("GET", "/api/plugins/voice/status?check=1", () => ON);
	await started.page.go("#/plugin/voice/talk");
	await settle();
	assert.deepEqual(v.V.check, ON, "the shell loaded the page's module, which asked its own route");
	assert.match(pageText(root), /Requests go to Scout/);
	assert.equal(findAll(started.page.document.documentElement, (n) => n.tag === "link" && n.attrs.href === "/ui/plugins/voice/voice.css").length, 1, "its stylesheet is linked once");
});

test("the personas list tells the page which plugin pages to show", async (t) => {
	const p = await startPage(t);
	const data = await mod("data");
	const { S } = await mod("state");
	const net = await mod("net");
	net.setToken("t");
	for (const pages of [[PAGE], []]) {
		p.page.on("GET", "/api/personas", () => ({ personas: [], errors: {}, owner: { id: "alex", name: "Alex" }, pages }));
		await data.load(new Set(["personas"]));
		assert.deepEqual(S.pages, pages);
	}
});

// ---- the sound ----

test("the resampler halves 48 kHz and keeps its remainder across blocks; a slower microphone is interpolated; samples clip, not wrap", async (t) => {
	await startPage(t);
	const { resampler, f32ToI16 } = await pluginMod("voice", "voice.js");
	const r = resampler(48_000);
	const a = r.push(new Float32Array([1, 1, 0, 0, 1]));
	assert.deepEqual([...a], [1, 0]);
	const b = r.push(new Float32Array([1]));
	assert.deepEqual([...b], [1], "the odd sample of the last block pairs with the first of this one");
	const slow = resampler(12_000);
	assert.equal(slow.push(new Float32Array(100)).length, 198, "upsampled from 12 kHz");
	assert.deepEqual([...f32ToI16(new Float32Array([0, 1, -1, 2, -3]))], [0, 32767, -32768, 32767, -32768]);
});

test("the words for each phase, and for an unknown microphone error", async (t) => {
	await startPage(t);
	const { phaseWords } = await pluginMod("voice", "voice.js");
	assert.deepEqual(["off", "connecting", "ready", "listening", "thinking", "speaking"].map((p) => phaseWords(p, "Scout")), ["Tap to start talking", "Connecting…", "I'm listening. Just talk.", "Hearing you… I'll send it when you pause", "Thinking…", "Talk over me to interrupt"]);
});

test("an error that is not about the turn leaves a turn that is being heard alone; one that says the server let go of it resets the page, and a refused begin closes what the server may hold", async (t) => {
	const s = await started(t);
	mic(20, LOUD);
	assert.equal(s.V.phase, "listening");
	s.ws.say({ type: "error", code: "model", said: "The voice model hit a problem with that. Try again." });
	assert.equal(s.V.phase, "listening", "the turn goes on");
	const before = s.ws.binary().length;
	mic(3, LOUD);
	assert.equal(s.ws.binary().length, before + 3, "its audio still goes up");
	mic(40, QUIET);
	assert.equal(s.ws.of("turn.end").length, 1, "and quiet ends it");
	// The server was busy and never took a turn.begin: the page lets go of it, and says turn.end in case it holds one open.
	s.ws.say({ type: "turn", state: "idle" });
	mic(300, QUIET);
	mic(15, LOUD);
	assert.equal(s.ws.of("turn.begin").length, 2);
	s.ws.say({ type: "error", code: "busy-turn", said: "One moment: the last turn is still going." });
	assert.equal(s.V.phase, "ready");
	assert.equal(s.ws.of("turn.end").length, 2);
	const n = s.ws.binary().length;
	mic(5, LOUD);
	assert.equal(s.ws.binary().length, n, "nothing more of it is sent");
});

test("the stylesheet: the ring is the microphone's level, listening for you breathes, and reduced motion drops the breathing and keeps the level", async () => {
	const css = voiceFile("voice.css");
	assert.match(css, /\.voice-talk\.ready[^{]*\{[^}]*--lvl/s, "the level sets the ring's size");
	assert.match(css, /\.voice-talk\.ready \{ animation: voice-breathe/);
	const reduced = /@media \(prefers-reduced-motion: reduce\) \{([^@]*?)\n\}/.exec(css.slice(css.indexOf(".voice-open")))![1];
	assert.match(reduced, /\.voice-talk\.ready \{ animation: none; \}/);
	assert.ok(!/--lvl/.test(reduced), "nothing there takes the level away");
});

test("the module reaches no device at load, builds no blob: worklet, and the worklet is a file the page names", async () => {
	const src = voiceFile("voice.js");
	assert.ok(!/createObjectURL|new Blob\(/.test(src), "an audio worklet built from a blob: is refused by script-src 'self'");
	assert.ok(src.includes('const WORKLET = "tap.js"') && src.includes("addModule(C.file(WORKLET))"), "the worklet is the plugin's own file, by URL");
	assert.ok(!/^import /m.test(src), "a plugin's page imports nothing of the core: it has the context");
	assert.ok(!/\.innerHTML|insertAdjacentHTML|eval\(|new Function/.test(src), "persona words reach the page as text nodes only");
	const worklet = voiceFile("tap.js");
	assert.match(worklet, /registerProcessor\("tap", Tap\)/);
	assert.ok(!/^import |^export /m.test(worklet), "a worklet is a plain script");
	void loadMain;
	void settle;
});

test("onFrame is a reducer over the page's state: the log keeps the last forty lines, an unknown frame changes nothing, and an error that ends the session is told apart from one that does not", async (t) => {
	const p = await voicePage(t);
	const { onFrame } = p.v;
	for (let i = 0; i < 45; i++) onFrame({ type: "ask", id: "a" + i, name: "Scout", asked: "q" + i, open: 1 });
	assert.equal(p.V.log.length, 40);
	assert.equal(p.V.log[0].text, "Asked Scout: q5");
	const before = JSON.stringify(p.V);
	onFrame({ type: "something-new", x: 1 });
	assert.equal(JSON.stringify(p.V), before);
	onFrame({ type: "reply.text", delta: "x".repeat(3000) });
	assert.equal(p.V.reply.length, 2000, "the model's words are capped");
	onFrame({ type: "error", code: "too-long", said: "That was longer than a minute, so it was dropped. Tap, keep it shorter." });
	assert.equal(p.V.phase, "off", "no session was open: nothing to end, and nothing to leave ready");
	assert.match(p.V.error, /longer than a minute/);
});

test("the voice model's own lines are labelled Voice; the persona's name is only for its own spoken reply", async (t) => {
	const s = await started(t);
	s.ws.say({ type: "reply.text", delta: "On it." });
	s.ws.say({ type: "turn", state: "idle" });
	s.ws.say({ type: "speech", id: "x1", kind: "reply", persona: "scout", text: "It is four.", bytes: 960 });
	s.ws.say({ type: "speech", id: "x2", kind: "card", persona: "scout", text: "Scout needs your OK on a card.", bytes: 960 });
	s.draw();
	assert.deepEqual(s.V.log.map((l: Any) => l.who), ["Voice", "Scout", "Voice"]);
	const who = findAll(s.root, (n) => n.attrs?.class === "who").map((n) => pageText(n));
	assert.deepEqual(who, ["Voice", "Scout", "Voice"]);
});

test("a screen that locks: the close is a calm note, coming back reloads the check and offers what waits, and Play with no session starts one", async (t) => {
	const s = await started(t);
	s.v.voiceHidden();
	s.ws.onclose?.();
	assert.equal(s.V.phase, "off");
	assert.equal(s.V.error, "", "not a red error");
	assert.equal(s.V.note, "Voice stopped when the screen locked. Anything you'd just asked may not have gone through. Tap Start.", "the microphone is not left open in a page nobody sees");
	assert.equal(s.tracks.stopped, 1);
	assert.ok(s.ws.closed);
	assert.deepEqual(s.V.answers, [], "nothing stale from the closed session");
	assert.equal(s.V.open, 0);
	// Back: the check is read again and says an answer waits.
	s.page.on("GET", "/api/plugins/voice/status?check=1", () => ({ ...ON, waiting: 1 }));
	await s.v.voiceBack();
	s.draw();
	assert.match(s.text(), /Scout answered\. Tap to hear it\./);
	const play = findAll(s.root, (n) => n.attrs?.id === "voice-play")[0];
	assert.ok(play);
	const before = FakeSocket.all.length;
	await fire(play, "click");
	await settle();
	assert.equal(FakeSocket.all.length, before + 1, "the tap started a session");
	assert.equal(s.page.calls.filter((c) => c.path === "/api/plugins/voice/socket/ticket").length, 2);
	// A close that arrives after the page came back is still the lock's.
	const ws2 = FakeSocket.all.at(-1)!;
	ws2.onopen?.();
	ws2.say(session({ answers: [{ id: "x1", kind: "reply", persona: "scout", text: "Four.", tried: false }] }));
	assert.deepEqual(ws2.of("audio").at(0), { type: "audio", state: "running", retry: true }, "the first report after Play says retry, so an answer the lock cut off is tried at once");
	ws2.say(session());
	assert.equal(ws2.of("audio").at(-1).retry, undefined, "only the first");
	ws2.onclose?.();
	assert.equal(s.V.error, "");
	assert.match(s.V.note, /screen was off/);
});

test("a socket that is dead when the page comes back is ended calmly, and a close with the page in view is an error", async (t) => {
	const s = await started(t);
	s.page.on("GET", "/api/plugins/voice/status?check=1", () => ON);
	s.v.voiceHidden();
	s.ws.readyState = 3;
	await s.v.voiceBack();
	assert.equal(s.V.phase, "off");
	assert.match(s.V.note, /screen locked/);
	const t2 = await started(t);
	t2.ws.onclose?.();
	assert.match(t2.V.error, /connection to bots closed/);
});

// ---- turn detection: pure, on the durations of the blocks it is given ----

/** Feeds `n` blocks of 20 ms at one level; returns what each step said, as the list of non-empty events with the block index. */
function feed(v: Any, s: Any, n: number, rms: number, o: { sound?: boolean; reply?: boolean } = {}) {
	const out: [number, string][] = [];
	for (let i = 0; i < n; i++) {
		const e = v.vadStep(s, rms, 20, o.sound === true, o.reply === true);
		if (e) out.push([i + 1, e]);
	}
	return out;
}

test("vadStep: voice starts after three blocks, is real at 300 ms of voice, and ends after 800 ms of quiet, on audio time alone", async (t) => {
	await startPage(t);
	const v = await pluginMod("voice", "voice.js");
	const s = v.vadInit();
	assert.deepEqual(feed(v, s, 50, 0.003), [], "a quiet room does nothing");
	assert.deepEqual(feed(v, s, 3, 0.05), [[3, "start"]]);
	assert.deepEqual(feed(v, s, 15, 0.05), [[12, "begin"]], "3 + 12 blocks of 20 ms is 300 ms of voice");
	assert.deepEqual(feed(v, s, 5, 0.05), []);
	assert.deepEqual(feed(v, s, 40, 0.003), [[40, "end"]], "800 ms of quiet");
	assert.equal(s.phase, "idle");
	// A pause inside a turn shorter than 800 ms does not end it.
	feed(v, s, 3, 0.05); feed(v, s, 15, 0.05);
	assert.deepEqual(feed(v, s, 30, 0.003), []);
	assert.deepEqual(feed(v, s, 5, 0.05), []);
	assert.deepEqual(feed(v, s, 40, 0.003), [[40, "end"]]);
});

test("vadStep: a blip under 300 ms of voice is discarded when the quiet comes, and a turn is ended at 50 seconds", async (t) => {
	await startPage(t);
	const v = await pluginMod("voice", "voice.js");
	const s = v.vadInit();
	assert.deepEqual(feed(v, s, 10, 0.05), [[3, "start"]], "ten blocks is 200 ms of voice");
	assert.deepEqual(feed(v, s, 40, 0.003), [[40, "discard"]]);
	assert.equal(s.phase, "idle");
	assert.deepEqual(feed(v, s, 3, 0.05), [[3, "start"]], "and the detector is ready again");
	feed(v, s, 20, 0.05);
	const long = feed(v, s, 2490, 0.05);
	assert.deepEqual(long[0], [2500 - 23, "end"], "50 s from the start of the turn, voice still on");
});

test("vadStep: over a reply that is coming or playing, voice must be louder and last six blocks, and it says barge", async (t) => {
	await startPage(t);
	const v = await pluginMod("voice", "voice.js");
	const s = v.vadInit();
	assert.deepEqual(feed(v, s, 100, 0.03, { reply: true }), [], "a level that starts a turn in a quiet room does not interrupt a reply");
	assert.deepEqual(feed(v, s, 5, 0.05, { reply: true }), [], "five blocks are not enough");
	assert.deepEqual(feed(v, s, 1, 0.003, { reply: true }), [], "and a break resets the count");
	assert.deepEqual(feed(v, s, 6, 0.05, { reply: true }), [[6, "barge"]]);
	assert.equal(s.barged, true);
	assert.deepEqual(feed(v, s, 10, 0.05, { reply: true }), [[9, "begin"]], "the six blocks count: 120 ms and nine more make 300");
});

test("vadStep: the room's level follows steady quiet, and is frozen while sound plays and for 300 ms after, and over speech", async (t) => {
	await startPage(t);
	const v = await pluginMod("voice", "voice.js");
	const s = v.vadInit();
	feed(v, s, 300, 0.006);
	assert.ok(s.floor > 0.0055 && s.floor < 0.0061, `the floor moved to the room: ${s.floor}`);
	const room = s.floor;
	feed(v, s, 50, 0.006, { sound: true });
	assert.equal(s.floor, room, "frozen while sound plays");
	feed(v, s, 14, 0.002);
	assert.equal(s.floor, room, "and for the 300 ms after: 14 blocks");
	assert.equal(v.prerollClean(s), false);
	feed(v, s, 1, 0.002);
	assert.equal(v.prerollClean(s), true);
	assert.ok(s.floor < room, "moving again on the 15th");
	// Loud speech never raises it.
	const before = s.floor;
	feed(v, s, 3, 0.2);
	assert.equal(s.floor, before);
	// A louder room raises the threshold: speech must be above floor * 3.5.
	const loud = v.vadInit();
	feed(v, loud, 400, 0.009);
	assert.ok(loud.floor > 0.008);
	assert.deepEqual(feed(v, loud, 10, 0.026), [], "under 3.5 times the room");
	assert.deepEqual(feed(v, loud, 3, 0.05), [[3, "start"]]);
});

test("the tail of a turn is held back and sent only when voice resumes; at the end it is dropped", async (t) => {
	await startPage(t);
	const v = await pluginMod("voice", "voice.js");
	const g = v.tailGate();
	assert.deepEqual(g.push("a", true), ["a"]);
	assert.deepEqual(g.push("q1", false), []);
	assert.deepEqual(g.push("q2", false), []);
	assert.equal(g.held, 2);
	assert.deepEqual(g.push("b", true), ["q1", "q2", "b"], "voice resumed: the pause goes with it, in order");
	g.push("q3", false);
	g.drop();
	assert.equal(g.held, 0);
	assert.deepEqual(g.push("c", true), ["c"], "the dropped tail never comes back");
	// What the detector calls voice is what the gate keeps.
	const s = v.vadInit();
	v.vadStep(s, 0.05, 20, false, false);
	assert.equal(s.hot, true);
	v.vadStep(s, 0.001, 20, false, false);
	assert.equal(s.hot, false);
});

// ---- the fix round: a tap in ready, a hold over a coming reply, a page that leaves, the screen kept on, a tap that lands on changed words ----

test("a tap in ready opens a turn that sends every block, even a voice too soft for the detector, and ends only at Send", async (t) => {
	const s = await started(t);
	mic(50, QUIET);
	assert.equal(s.V.phase, "ready");
	s.clock.t += 5000;
	fire(s.button(), "click");
	const [begin] = s.ws.of("turn.begin");
	assert.ok(begin, "turn.begin went up");
	assert.ok(begin.backlog_ms > 0 && begin.backlog_ms <= 700, `the preroll is the head: ${begin.backlog_ms} ms`);
	const head = s.ws.binary().length;
	assert.ok(head >= 10, "and its audio went with it");
	assert.equal(s.V.phase, "listening");
	s.draw();
	assert.equal(s.button().attrs["aria-label"], "Send");
	assert.match(s.text(), /Tap when you're done/);
	// A voice at 0.008 is under the detector's threshold: three seconds of it all go up, and no quiet ends the turn.
	mic(150, 0.008);
	assert.equal(s.ws.binary().length - head, 150, "every block of the soft voice was sent, none gated");
	assert.equal(s.ws.of("turn.end").length, 0, "no quiet ends a tapped turn");
	mic(100, QUIET);
	assert.equal(s.ws.of("turn.end").length, 0, "not even a long pause");
	assert.equal(s.ws.binary().length - head, 250);
	tap(s);
	assert.equal(s.ws.of("turn.end").length, 1, "Send ends it");
	assert.equal(s.V.phase, "thinking");
	// A tapped turn that nobody ends stops at the longest turn.
	s.ws.say({ type: "turn", state: "idle" });
	mic(5, QUIET);
	s.clock.t += 5000;
	fire(s.button(), "click");
	assert.equal(s.ws.of("turn.begin").length, 2);
	mic(2600, 0.008);
	assert.equal(s.ws.of("turn.end").length, 2, "the longest turn ends it");
});

test("a tap while the detector has heard a voice but not yet 300 ms of it keeps what it kept, and the next speech is played", async (t) => {
	const s = await started(t);
	mic(50, QUIET);
	mic(4, LOUD);
	assert.equal(s.ws.of("hold").length, 1);
	assert.equal(s.ws.of("turn.begin").length, 0, "still pending");
	assert.equal(s.V.phase, "ready");
	s.clock.t += 5000;
	fire(s.button(), "click");
	const [begin] = s.ws.of("turn.begin");
	assert.ok(begin, "the tap opened the turn");
	assert.ok(begin.backlog_ms >= 80, `the voiced blocks that were buffered went with it: ${begin.backlog_ms} ms`);
	assert.ok(s.ws.binary().length >= 4, "their audio was sent");
	mic(5, 0.008);
	tap(s);
	assert.equal(s.ws.of("turn.end").length, 1);
	s.ws.say({ type: "turn", state: "idle" });
	s.ws.say({ type: "speech", id: "A1", kind: "reply", persona: "scout", text: "Hello.", bytes: 100 });
	assert.equal(s.ws.of("unplayed").length, 0, "it is not answered as unplayed: nothing is held any more");
	assert.equal(s.V.speaking?.id, "A1");
});

test("a tap on the big button right after its words changed is ignored, so Send does not become Stop under the finger", async (t) => {
	const s = await started(t);
	mic(15, LOUD);
	assert.equal(s.V.phase, "listening");
	fire(s.button(), "click");
	assert.equal(s.ws.of("turn.end").length, 0, "Send was not shown for half a second yet");
	mic(40, QUIET);
	assert.equal(s.V.phase, "thinking", "the pause ended the turn");
	fire(s.button(), "click");
	assert.equal(s.ws.of("cancel").length, 0, "the tap that was meant for Send did not stop the request");
	s.clock.t += 650;
	fire(s.button(), "click");
	assert.equal(s.ws.of("cancel").length, 1, "Stop works once it has been there a moment");
});

test("a voice over a reply that has not started playing pauses it: sound that arrives during the hold is queued paused, and a noise lets it go", async (t) => {
	const s = await started(t);
	mic(50, QUIET);
	mic(15, LOUD);
	mic(45, QUIET);
	assert.equal(s.V.phase, "thinking");
	mic(6, LOUD);
	assert.equal(s.ws.of("hold").length, 2);
	assert.equal(s.player.suspended >= 1, true, "paused though nothing was playing yet");
	s.ws.say({ type: "turn", state: "speaking" });
	s.ws.sound(9600);
	assert.notEqual(s.player.state, "running", "the reply that lands during the hold is not heard over the owner");
	mic(45, QUIET);
	assert.equal(s.ws.of("release").length, 1);
	assert.equal(s.player.state, "running", "a noise lets it go on");
});

test("hiding the page cancels what is live as End does, with what was heard of it, before the socket closes", async (t) => {
	const s = await started(t);
	s.ws.say({ type: "turn", state: "speaking" });
	s.ws.sound(9600);
	s.player.currentTime = 0.2;
	s.v.voiceHidden();
	const [c] = s.ws.of("cancel");
	assert.equal(typeof c.played_ms, "number");
	assert.ok(c.played_ms >= 0);
	assert.equal(s.ws.closed, true);
	assert.equal(s.V.phase, "off");
	// A page that has nothing live sends none.
	const q = await started(t);
	q.v.voiceHidden();
	assert.equal(q.ws.of("cancel").length, 0);
});

test("the screen is kept on while a conversation is on: requested at the tap, released at End, asked for again when the browser let it go while the page was away, and a refusal changes nothing", async (t) => {
	const s = await started(t);
	await settle();
	assert.deepEqual(s.wake.requests, ["screen"]);
	s.page.on("GET", "/api/plugins/voice/status?check=1", () => ON);
	s.wake.lost();
	s.clock.t += 1;
	await s.v.voiceBack();
	await settle();
	assert.deepEqual(s.wake.requests, ["screen", "screen"], "back in view, the lock is taken again");
	s.draw();
	fire(findAll(s.root, (n) => n.attrs?.id === "voice-end")[0], "click");
	assert.equal(s.wake.released, 1, "End lets the screen sleep");
	const refused = await voicePage(t);
	refused.wake.fail = true;
	refused.V.check = ON;
	refused.draw();
	await refused.v.startVoice();
	await settle();
	assert.equal(refused.V.phase, "connecting", "the conversation starts all the same");
	const none = await voicePage(t, { wake: false });
	none.V.check = ON;
	none.draw();
	await none.v.startVoice();
	assert.equal(none.V.phase, "connecting", "a browser with no wake lock is not an error");
});

test("End tapped while the microphone is still being asked for lets it go and opens no socket", async (t) => {
	let open!: () => void;
	const hold = new Promise<void>((r) => (open = r));
	const p = await voicePage(t, { hold });
	p.V.check = ON;
	p.draw();
	const starting = p.v.startVoice();
	assert.equal(p.V.phase, "connecting");
	p.draw();
	fire(findAll(p.root, (n) => n.attrs?.id === "voice-end")[0], "click");
	assert.equal(p.V.phase, "off");
	open();
	await starting;
	assert.equal(FakeSocket.all.length, 0, "no socket was opened for a conversation that was ended");
	assert.equal(p.tracks.stopped, 1, "the microphone that arrived late was let go");
	assert.equal(p.V.phase, "off");
});

test("the ready hint does not promise that talking over a reply stops it when the page is half-duplex", async (t) => {
	const s = await started(t);
	s.draw();
	assert.match(s.text(), /Talking over a reply stops it/);
	s.V.halfDuplex = true;
	s.draw();
	assert.ok(!/Talking over a reply stops it/.test(s.text()));
	assert.match(s.text(), /tap the circle/);
});

test("a request handed on to another persona shows as a status line under its Asked entry, and its spoken note is not logged twice", async (t) => {
	const s = await started(t);
	s.ws.say({ type: "ask", id: "a1", name: "Scout", asked: "the weather", open: 1 });
	s.ws.say({ type: "ask.note", ask: "a1", text: "Scout asked News and will answer here." });
	assert.equal(s.V.log.length, 1);
	assert.equal(s.V.log[0].status, "Scout asked News and will answer here.");
	s.draw();
	assert.match(s.text(), /Asked Scout: the weather/);
	assert.match(s.text(), /Scout asked News and will answer here\./);
	s.ws.say({ type: "speech", id: "n1", kind: "handoff", persona: "scout", text: "Scout asked News and will answer here." });
	assert.equal(s.V.log.length, 1, "a spoken note adds no line of its own");
	s.ws.say({ type: "ask.note", ask: "gone", text: "Scout asked News and will answer here." });
	assert.equal(s.V.log.length, 2, "with no entry to sit under, it is a note line");
});

test("each turn sends one levels frame before it ends: the room's floor, the start and peak level, barge, false barges, the clocks and half-duplex, numbers only", async (t) => {
	const s = await started(t);
	mic(50, QUIET);
	mic(15, LOUD);
	mic(5, 0.09);
	mic(45, QUIET);
	assert.equal(s.ws.of("turn.end").length, 1);
	const [lvl] = s.ws.of("levels");
	assert.equal(s.ws.of("levels").length, 1, "one per turn");
	assert.ok(types(s.ws).lastIndexOf("levels") < types(s.ws).lastIndexOf("turn.end"), "before it ends");
	assert.deepEqual(Object.keys(lvl).sort(), ["backlog_ms", "barge", "false_barges", "floor", "half_duplex", "peak", "quiet_ms", "start", "type"]);
	for (const k of ["floor", "start", "peak", "backlog_ms", "false_barges"]) assert.equal(typeof lvl[k], "number", k);
	assert.equal(lvl.barge, false);
	assert.equal(lvl.half_duplex, false);
	assert.equal(lvl.quiet_ms, null, "nothing had played");
	assert.ok(lvl.peak >= 0.09 - 0.001 && lvl.start >= 0.04 && lvl.start <= lvl.peak, `start ${lvl.start} peak ${lvl.peak}`);
	assert.ok(lvl.floor > 0 && lvl.floor < 0.01);
	// A turn ended with Send sends one too.
	s.ws.say({ type: "turn", state: "idle" });
	mic(50, QUIET);
	mic(15, LOUD);
	tap(s);
	assert.equal(s.ws.of("levels").length, 2);
});

test("the screen-lock line is true, and the model's own words as they stream carry the Voice label", async (t) => {
	const s = await started(t);
	s.ws.say({ type: "ask", id: "a1", name: "Scout", asked: "Weather?", open: 1 });
	s.draw();
	assert.match(s.text(), /If the screen locks, voice stops; answers wait here for you\./);
	assert.ok(!/Keep this screen open/.test(s.text()));
	s.ws.say({ type: "reply.text", delta: "I'm still on the request" });
	s.draw();
	const line = findAll(s.root, (n) => String(n.attrs?.class ?? "").includes("voice-line") && pageText(n).includes("still on the request"))[0] as Any;
	assert.ok(line, "the live reply is a log line");
	assert.ok(pageText(line).startsWith("Voice"), "with the Voice label");
});
