// The companion plugin (plugins/companion, docs/companion.md): the wire frames, the paired devices and their tokens, the USB answers, the device's
// place on the voice bridge, and the whole port: a device set up over a fake USB, calling in with its token, told the house, and talking.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { companionPlugin } from "../plugins/companion/index.ts";
import { DEFAULT_PORT, parseCompanionBlock } from "../plugins/companion/config.ts";
import { Devices } from "../plugins/companion/devices.ts";
import { AUDIO_FRAME, encode, encodeJson, FrameReader, JSON_FRAME, type Frame } from "../plugins/companion/frames.ts";
import { CompanionService, lanAddresses, MAX_UNKNOWN_PER_IP, type CompanionVoice } from "../plugins/companion/service.ts";
import { DeviceVoice, type VoiceLike } from "../plugins/companion/session.ts";
import { answers, serialPorts, type Usb } from "../plugins/companion/usb.ts";
import type { Client, ClientLink } from "../plugins/voice/bridge.ts";
import type { PluginEvent, PluginPersonaState, ServiceEnv } from "../src/plugin-api.ts";
import { until } from "./helpers.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "bots-companion-"));

// ---- frames ----

test("frames survive being cut anywhere, and a frame over the limit is refused", () => {
	const a = encodeJson({ type: "hello", n: 1 });
	const b = encode(AUDIO_FRAME, new Uint8Array([1, 2, 3, 4]));
	const all = Buffer.concat([a, b]);
	for (let cut = 0; cut <= all.length; cut++) {
		const r = new FrameReader();
		const got: Frame[] = [...r.push(all.subarray(0, cut)), ...r.push(all.subarray(cut))];
		assert.equal(got.length, 2, `cut at ${cut}`);
		assert.equal(got[0]!.type, JSON_FRAME);
		assert.deepEqual(JSON.parse(got[0]!.payload.toString()), { type: "hello", n: 1 });
		assert.equal(got[1]!.type, AUDIO_FRAME);
		assert.deepEqual([...got[1]!.payload], [1, 2, 3, 4]);
	}
	assert.throws(() => new FrameReader(10).push(encode(AUDIO_FRAME, new Uint8Array(11))), /over 10/);
});

// ---- config ----

test("the companion block defaults its port, and refuses a bad port or an unknown key", () => {
	assert.deepEqual(parseCompanionBlock({}, "bots.yaml"), { port: 7767 });
	assert.deepEqual(parseCompanionBlock(null, "bots.yaml"), { port: 7767 });
	assert.deepEqual(parseCompanionBlock({ port: 9000 }, "bots.yaml"), { port: 9000 });
	assert.throws(() => parseCompanionBlock({ port: 80 }, "bots.yaml"), /companion.port/);
	assert.throws(() => parseCompanionBlock({ port: "7767" }, "bots.yaml"), /companion.port/);
	assert.throws(() => parseCompanionBlock({ host: "x" }, "bots.yaml"), /unknown field `companion.host`/);
	assert.throws(() => parseCompanionBlock([1], "bots.yaml"), /must be a mapping/);
});

// ---- devices ----

test("a device is paired with a token kept only as a hash; pairing it again stops its old token; forget shuts it out", () => {
	const dir = tmp();
	let n = 0;
	const d = new Devices(dir, () => 0, () => `01J${String(++n).padStart(23, "0")}`);
	const a = d.pair("80:B5:4E:D4:F6:24");
	assert.ok(a.ok);
	assert.equal(a.device.mac, "80b54ed4f624");
	assert.equal(a.device.name, "Companion");
	assert.match(a.token, /^bots_companion_[A-Za-z0-9_-]{32}$/);
	const file = path.join(dir, "devices.json");
	assert.ok(!fs.readFileSync(file, "utf8").includes(a.token), "only a hash is written");
	assert.equal((fs.statSync(file).mode & 0o777).toString(8), "600");
	assert.equal(d.check(a.token)?.id, a.device.id);
	assert.equal(d.check("bots_companion_" + "x".repeat(32)), undefined);
	assert.equal(d.check(42), undefined);
	// The same device again: same row, new token.
	const b = d.pair("80b54ed4f624");
	assert.ok(b.ok);
	assert.equal(b.device.id, a.device.id);
	assert.equal(d.check(a.token), undefined, "the old token no longer works");
	assert.equal(d.check(b.token)?.id, a.device.id);
	// Another device gets a name of its own.
	const c = d.pair("aabbccddeeff");
	assert.ok(c.ok);
	assert.equal(c.device.name, "Companion 2");
	assert.equal(d.rename(c.device.id, "Companion"), false, "a name another has is refused");
	assert.equal(d.rename(c.device.id, "Kitchen"), true);
	// A device that did not say which it is.
	const z = d.pair("00:00:00:00:00:00");
	assert.equal(z.ok, false);
	// It survives a restart, and forget removes it.
	const again = new Devices(dir, () => 0, () => "x");
	assert.equal(again.all().length, 2);
	assert.equal(again.check(b.token)?.name, "Companion");
	assert.ok(again.forget(a.device.id));
	assert.equal(again.check(b.token), undefined);
});

test("a pairing the device did not confirm is undone: a device paired before keeps its entry and old token, a new one is forgotten", () => {
	const dir = tmp();
	let n = 0;
	const d = new Devices(dir, () => 0, () => `01J${String(++n).padStart(23, "0")}`);
	const a = d.pair("80b54ed4f624", "Kitchen");
	assert.ok(a.ok);
	assert.ok(d.setPersona(a.device.id, "scout"));
	const b = d.pair("80b54ed4f624", "Hall");
	assert.ok(b.ok);
	b.undo();
	const kept = new Devices(dir, () => 0, () => "x").get(a.device.id)!;
	assert.equal(kept.name, "Kitchen", "the name it had");
	assert.equal(kept.persona, "scout", "and its persona");
	assert.equal(d.check(a.token)?.id, a.device.id, "the token the device holds still works");
	assert.equal(d.check(b.token), undefined, "the one never confirmed does not");
	// An undo after a later pairing of the same device changes nothing.
	const c = d.pair("80b54ed4f624");
	assert.ok(c.ok);
	b.undo();
	assert.equal(d.check(c.token)?.id, a.device.id);
	// A first setup that fails leaves nothing behind.
	const e = d.pair("aabbccddeeff");
	assert.ok(e.ok);
	e.undo();
	assert.deepEqual(d.all().map((x) => x.id), [a.device.id]);
});

// ---- usb ----

test("the USB answers are the @ lines, and the ports are Espressif's serial ones", () => {
	const text = "companion: audio ok\r\n@{\"cmd\":\"info\",\"ok\":true}\r\nnoise @{\"no\":1}\n@{broken\n@[1]\n";
	assert.deepEqual(answers(text), [{ cmd: "info", ok: true }]);
	const dev = tmp();
	for (const f of ["cu.usbmodem1101", "cu.Bluetooth-Incoming-Port", "ttyACM0", "tty.usbmodem1101"]) fs.writeFileSync(path.join(dev, f), "");
	assert.deepEqual(serialPorts("darwin", dev), [`${dev}/cu.usbmodem1101`]);
	assert.deepEqual(serialPorts("linux", dev), [`${dev}/ttyACM0`]);
	assert.deepEqual(serialPorts("other", dev), []);
});

test("the device is told the house's LAN addresses, never loopback, link-local or a tailnet's", () => {
	const ifaces = {
		lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
		en0: [{ address: "192.168.1.20", family: "IPv4", internal: false }, { address: "fe80::1", family: "IPv6", internal: false }],
		en1: [{ address: "169.254.3.4", family: "IPv4", internal: false }],
		utun4: [{ address: "100.101.102.103", family: "IPv4", internal: false }],
		en5: [{ address: "10.0.0.5", family: "IPv4", internal: false }],
	} as unknown as ReturnType<typeof os.networkInterfaces>;
	assert.deepEqual(lanAddresses(ifaces), ["192.168.1.20", "10.0.0.5"]);
});

// ---- the device on the voice bridge ----

/** A bridge that records what it is sent, and a desk with answers that wait. */
function fakeVoice(o: { busy?: boolean } = {}) {
	const sent: unknown[] = [];
	let client: Client | undefined;
	let closed = 0;
	let waitFns: (() => void)[] = [];
	const waiting: unknown[] = [];
	const v: VoiceLike & { status: CompanionVoice["status"] } = {
		bridge: {
			attach(c: Client, id: string, persona?: string): ClientLink | undefined {
				if (o.busy) {
					c.json({ type: "error", code: "busy", said: "Voice is busy on another device." });
					c.close(1008, "busy");
					return undefined;
				}
				client = c;
				sent.push(persona ? { attach: id, persona } : { attach: id });
				c.json({ type: "session", upstream: "connecting" });
				return { json: (m) => sent.push(m), binary: (b) => sent.push({ audio: b.length }), closed: () => ((client = undefined), closed++) };
			},
			busy: () => !!o.busy || client !== undefined,
		},
		desk: {
			waiting: () => waiting,
			onWaiting: (fn) => {
				waitFns.push(fn);
				return () => (waitFns = waitFns.filter((f) => f !== fn));
			},
		},
		status: async () => ({ configured: true, persona: { id: "chief", name: "Chief" }, busy: false, waiting: waiting.length }),
	};
	return {
		v,
		sent,
		get client() {
			return client;
		},
		get closed() {
			return closed;
		},
		answer() {
			waiting.push({ id: "a1" });
			for (const f of waitFns) f();
		},
	};
}

test("a turn from the device waits for the model's session, then goes on in order; only the page's own frames pass", () => {
	const f = fakeVoice();
	const told: Record<string, unknown>[] = [];
	const audio: number[] = [];
	const dv = new DeviceVoice({ voice: () => f.v, device: "D1", toDevice: (m) => told.push(m), audioToDevice: (b) => audio.push(b.length), now: () => 0, log: () => {} });
	dv.fromDevice({ type: "status", rssi: -50 });
	dv.fromDevice({ type: "turn.end" });
	assert.equal(f.sent.length, 0, "nothing attaches before a turn begins");
	dv.fromDevice({ type: "turn.begin" });
	dv.audioFromDevice(new Uint8Array(960));
	dv.audioFromDevice(new Uint8Array(3)); // odd: not PCM16
	dv.fromDevice({ type: "turn.end" });
	dv.fromDevice({ type: "evil", text: "x" });
	assert.deepEqual(f.sent, [{ attach: "companion-D1" }, { type: "audio", state: "running" }], "the device always plays: audio is running");
	assert.deepEqual(told, [{ type: "session", upstream: "connecting" }], "the bridge's frames reach the device");
	f.client!.json({ type: "upstream", state: "open" });
	assert.deepEqual(f.sent.slice(2), [{ type: "turn.begin" }, { audio: 960 }, { type: "turn.end" }, { type: "audio", state: "running" }], "what waited goes first, then audio runs again on the open session");
	// Then straight through, and the bridge's audio goes down.
	dv.fromDevice({ type: "cancel", played_ms: 120 });
	assert.deepEqual(f.sent.at(-1), { type: "cancel", played_ms: 120 });
	f.client!.binary(new Uint8Array(64));
	assert.deepEqual(audio, [64]);
	dv.end();
	assert.equal(f.closed, 1, "a device that goes lets go of the session");
});

test("an answer that waits brings the device onto the bridge, so it is spoken there; a quiet device lets go", async () => {
	const f = fakeVoice();
	const dv = new DeviceVoice({ voice: () => f.v, device: "D2", toDevice: () => {}, audioToDevice: () => {}, now: () => 0, log: () => {}, timing: { idleMs: 30 } });
	assert.equal(dv.attached(), false);
	f.answer();
	assert.equal(dv.attached(), true);
	await until(() => !dv.attached(), 2000);
	assert.equal(f.closed, 1);
	dv.end();
});

test("an answer that waits leaves the bridge to the client that holds it: a second device is not told voice is busy", () => {
	const f = fakeVoice();
	const told: Record<string, unknown>[] = [];
	const one = new DeviceVoice({ voice: () => f.v, device: "D5", toDevice: () => {}, audioToDevice: () => {}, now: () => 0, log: () => {} });
	const two = new DeviceVoice({ voice: () => f.v, device: "D6", toDevice: (m) => told.push(m), audioToDevice: () => {}, now: () => 0, log: () => {} });
	f.answer();
	assert.equal(one.attached(), true, "the first device takes the free bridge");
	assert.equal(two.attached(), false);
	assert.deepEqual(told, [], "the other is told nothing");
	f.answer();
	assert.deepEqual(told, [], "nor on the next answer");
	// The page (or another device) holds it: no device reaches for it.
	const held = fakeVoice({ busy: true });
	const quiet: Record<string, unknown>[] = [];
	const three = new DeviceVoice({ voice: () => held.v, device: "D7", toDevice: (m) => quiet.push(m), audioToDevice: () => {}, now: () => 0, log: () => {} });
	held.answer();
	assert.equal(three.attached(), false);
	assert.deepEqual(quiet, []);
	one.end();
	two.end();
	three.end();
});

test("a device is told when voice is off or busy elsewhere, and nothing waits", () => {
	const told: Record<string, unknown>[] = [];
	const off = new DeviceVoice({ voice: () => undefined, device: "D3", toDevice: (m) => told.push(m), audioToDevice: () => {}, now: () => 0, log: () => {} });
	off.fromDevice({ type: "turn.begin" });
	assert.equal(told[0]?.code, "voice-off");
	const f = fakeVoice({ busy: true });
	const busy = new DeviceVoice({ voice: () => f.v, device: "D4", toDevice: (m) => told.push(m), audioToDevice: () => {}, now: () => 0, log: () => {} });
	busy.fromDevice({ type: "turn.begin" });
	busy.audioFromDevice(new Uint8Array(4));
	assert.equal(told[1]?.code, "busy");
	assert.equal(busy.attached(), false);
});

// ---- the whole port ----

function fakeEnv(dir: string): { env: ServiceEnv; events: (e: PluginEvent) => void; faces: PluginPersonaState[]; logs: string[] } {
	let n = 0;
	let sub: ((e: PluginEvent) => void) | undefined;
	const faces: PluginPersonaState[] = [
		{ id: "chief", name: "Chief", face: "idle" },
		{ id: "scout", name: "Scout", face: "working" },
	];
	const logs: string[] = [];
	const env = {
		owner: { id: "alex", name: "Alex" },
		host: { os: "darwin", arch: "arm64" },
		work: dir,
		port: 7766,
		now: () => Date.now(),
		ulid: () => `01J${String(++n).padStart(23, "0")}`,
		log: (l: string) => logs.push(l),
		holdsToken: (t: string) => t.includes("PAGE-TOKEN-1234567890"),
		subscribe: (fn: (e: PluginEvent) => void) => ((sub = fn), () => (sub = undefined)),
		personas: async () => faces,
	} as unknown as ServiceEnv;
	return { env, events: (e) => sub?.(e), faces, logs };
}

test("listed in plugins: with no companion: block, the plugin starts on the default port", async () => {
	const dir = tmp();
	const { env } = fakeEnv(dir);
	const p = companionPlugin({ bind: "127.0.0.1", usb: { ports: () => [], command: async () => undefined } });
	p.house!({ work: dir, dataDir: dir } as never);
	const svc = (await p.start!({ ...env, config: undefined } as never)) as CompanionService;
	try {
		assert.equal((await svc.status()).port, svc.port());
		await until(() => svc.port() !== 0, 2000);
		assert.ok(svc.port() === DEFAULT_PORT || (await svc.status()).listen_error, "on 7767, or told why not");
	} finally {
		svc.close();
	}
});

/** A device on the wire: frames in, a hello out. */
function device(port: number) {
	const s = net.connect(port, "127.0.0.1");
	const r = new FrameReader();
	const got: Frame[] = [];
	s.on("data", (c) => got.push(...r.push(c)));
	const closed = new Promise<void>((res) => s.on("close", () => res()));
	const json = () => got.filter((f) => f.type === JSON_FRAME).map((f) => JSON.parse(f.payload.toString()) as Record<string, unknown>);
	return { s, got, json, closed, send: (m: unknown) => s.write(encodeJson(m)) };
}

test("a setup over USB the device refuses keeps a device paired before as it was, and pairs nothing new", async () => {
	const dir = tmp();
	const { env } = fakeEnv(dir);
	let answer: Record<string, unknown> | undefined = { cmd: "setup", ok: true };
	const usb: Usb = {
		ports: () => ["/dev/cu.usbmodem1101"],
		command: async (_port, cmd) => (cmd.cmd === "info" ? { cmd: "info", ok: true, mac: "80:b5:4e:d4:f6:24" } : cmd.cmd === "setup" ? answer : undefined),
	};
	const svc = new CompanionService(env, { dataDir: dir }, { port: 0 }, { usb, voice: () => undefined, bind: "127.0.0.1", hosts: async () => ["studio.local"] });
	try {
		const req = (p: string, body: unknown = {}) => svc.route({ method: "POST", path: p, query: {}, body, local: true, host: "127.0.0.1:7766" });
		const list = async () => ((await svc.route({ method: "GET", path: "status", query: {}, local: true, host: "x" })).body as { devices: { id: string; name: string }[] }).devices;
		answer = { cmd: "setup", ok: false, error: "no" };
		assert.equal((await req("usb/setup", { ssid: "Home", name: "Kitchen" })).status, 400);
		assert.deepEqual(await list(), [], "a first setup that failed pairs nothing");
		answer = { cmd: "setup", ok: true };
		const first = (await req("usb/setup", { ssid: "Home", name: "Kitchen" })).body as { device: { id: string } };
		answer = { cmd: "setup", ok: false, error: "no" };
		assert.equal((await req("usb/setup", { ssid: "Home", name: "Hall" })).status, 400);
		answer = undefined;
		assert.equal((await req("usb/setup", { ssid: "Home", name: "Hall" })).status, 504, "silent");
		assert.deepEqual((await list()).map((d) => [d.id, d.name]), [[first.device.id, "Kitchen"]], "the paired device keeps its entry and name");
	} finally {
		svc.close();
	}
});

test("set up over USB, a device calls in with its token, is told the house, talks to the bridge, and is forgotten", async () => {
	const dir = tmp();
	const { env, events, faces, logs } = fakeEnv(dir);
	const commands: Record<string, unknown>[] = [];
	const usb: Usb = {
		ports: () => ["/dev/cu.usbmodem1101"],
		command: async (_port, cmd) => {
			commands.push(cmd);
			if (cmd.cmd === "info") return { cmd: "info", ok: true, device: "aipi-lite", fw: "0.1.0", mac: "80:b5:4e:d4:f6:24", configured: false, state: "setup" };
			if (cmd.cmd === "scan") return { cmd: "scan", ok: true, networks: [{ ssid: "Home", rssi: -50, open: false }, { bad: 1 }] };
			if (cmd.cmd === "setup") return { cmd: "setup", ok: true };
			return undefined;
		},
	};
	const f = fakeVoice();
	const svc = new CompanionService(env, { dataDir: dir }, { port: 0 }, { usb, voice: () => f.v, bind: "127.0.0.1", hosts: async () => ["studio.local", "192.168.1.20"], timing: { pingMs: 50 } });
	try {
		await until(() => svc.port() !== 0, 2000);
		const req = (method: "GET" | "POST", p: string, body: unknown = {}, local = true) => svc.route({ method, path: p, query: {}, body, local, host: "127.0.0.1:7766" });

		// Only from the computer it is plugged into.
		assert.equal((await req("POST", "usb/info", {}, false)).status, 403);
		const info = (await req("POST", "usb/info")).body as Record<string, unknown>;
		assert.equal(info.mac, "80b54ed4f624");
		assert.equal(info.paired, null);
		const scan = (await req("POST", "usb/scan")).body as { networks: unknown[] };
		assert.deepEqual(scan.networks, [{ ssid: "Home", rssi: -50, open: false }]);
		assert.equal((await req("POST", "usb/setup", { ssid: "" })).status, 400);
		const setup = await req("POST", "usb/setup", { ssid: "Home", pass: "secret-wifi" });
		assert.equal(setup.status, undefined);
		const sent = commands.find((c) => c.cmd === "setup")!;
		assert.equal(sent.ssid, "Home");
		assert.equal(sent.pass, "secret-wifi");
		assert.equal(sent.hosts, "studio.local,192.168.1.20");
		assert.equal(sent.port, svc.port());
		const token = sent.token as string;
		assert.match(token, /^bots_companion_/);
		assert.ok(!JSON.stringify(setup.body).includes(token), "the page never sees the device's token");
		assert.ok(!fs.readFileSync(path.join(dir, "devices.json"), "utf8").includes("secret-wifi"), "the Wi-Fi password is not kept");

		// A wrong token is refused.
		const bad = device(svc.port());
		bad.send({ type: "hello", token: "bots_companion_" + "y".repeat(32) });
		await bad.closed;
		assert.equal(bad.json()[0]?.type, "denied");

		// The right one is welcomed with the voice persona and the house.
		const dev = device(svc.port());
		dev.send({ type: "hello", token, fw: "0.1.0", rssi: -55 });
		await until(() => dev.json().some((m) => m.type === "welcome"), 2000);
		const w = dev.json().find((m) => m.type === "welcome")!;
		assert.deepEqual(w.persona, { id: "chief", name: "Chief" });
		assert.deepEqual(w.house, [{ id: "chief", name: "Chief", face: "idle" }, { id: "scout", name: "Scout", face: "working" }]);
		assert.deepEqual(w.voice, { ok: true });
		const st = (await req("GET", "status")).body as { devices: { connected: boolean; rssi: number; fw: string }[]; local: boolean };
		assert.equal(st.devices[0]!.connected, true);
		assert.equal(st.devices[0]!.rssi, -55);
		assert.equal(st.devices[0]!.fw, "0.1.0");

		// A persona starts working: the device is told.
		faces[0] = { id: "chief", name: "Chief", face: "working" };
		events({ type: "run.started", persona: "chief", run: "r1", data: {} });
		await until(() => dev.json().some((m) => m.type === "house"), 2000);
		assert.equal((dev.json().find((m) => m.type === "house")!.house as { face: string }[])[0]!.face, "working");

		// Talking: the turn reaches the bridge, the reply's sound comes down.
		dev.send({ type: "turn.begin" });
		dev.s.write(encode(AUDIO_FRAME, new Uint8Array(480)));
		dev.send({ type: "turn.end" });
		await until(() => f.sent.some((m) => (m as { type?: string }).type === "turn.begin" || (m as { attach?: string }).attach !== undefined), 2000);
		f.client!.json({ type: "upstream", state: "open" });
		await until(() => f.sent.some((m) => (m as { type?: string }).type === "turn.end"), 2000);
		f.client!.binary(new Uint8Array(32));
		f.client!.json({ type: "reply.text", delta: "PAGE-TOKEN-1234567890" });
		f.client!.json({ type: "turn", state: "idle" });
		await until(() => dev.got.some((x) => x.type === AUDIO_FRAME) && dev.json().some((m) => m.type === "turn"), 2000);
		assert.ok(!dev.json().some((m) => m.type === "reply.text"), "a frame holding the page's token never goes down");

		// Set to talk to Scout: the device becomes Scout, lets go of the bridge, and its next turn attaches for Scout.
		const devs = (await req("GET", "status")).body as { devices: { id: string; persona: string | null }[]; personas: { id: string }[] };
		const pid = devs.devices[0]!.id;
		assert.deepEqual(devs.personas.map((p) => p.id), ["chief", "scout"]);
		assert.equal((await req("POST", `devices/${pid}/persona`, { persona: "nobody" })).status, 404);
		assert.equal((await req("POST", `devices/${pid}/persona`, { persona: "../x" })).status, 400);
		assert.deepEqual((await req("POST", `devices/${pid}/persona`, { persona: "scout" })).body, { ok: true });
		await until(() => dev.json().some((m) => m.type === "welcome" && (m.persona as { id: string }).id === "scout"), 2000);
		assert.deepEqual(dev.json().findLast((m) => m.type === "welcome")!.persona, { id: "scout", name: "Scout" });
		assert.equal(f.client, undefined, "the bridge was let go");
		dev.send({ type: "turn.begin" });
		await until(() => f.sent.some((m) => (m as { persona?: string }).persona === "scout"), 2000);
		assert.equal(((await req("GET", "status")).body as { devices: { persona: string }[] }).devices[0]!.persona, "scout");
		// Back to the voice persona.
		await req("POST", `devices/${pid}/persona`, { persona: null });
		await until(() => (dev.json().findLast((m) => m.type === "welcome")!.persona as { id: string }).id === "chief", 2000);

		// Say hello, then forget: the device is told and dropped, and its token stops working.
		const id = st.devices[0] && (await req("GET", "status")).body as { devices: { id: string }[] };
		const devId = id ? id.devices[0]!.id : "";
		assert.deepEqual((await req("POST", `devices/${devId}/ring`)).body, { ok: true });
		assert.equal((await req("POST", `devices/${devId}/volume`, { volume: 101 })).status, 400);
		await until(() => dev.json().some((m) => m.type === "ring"), 2000);
		await req("POST", `devices/${devId}/forget`);
		await dev.closed;
		assert.ok(dev.json().some((m) => m.type === "forget"));
		await until(() => f.client === undefined, 2000, "the bridge was let go");
		const after = device(svc.port());
		after.send({ type: "hello", token });
		await after.closed;
		assert.equal(after.json()[0]?.type, "denied");
		assert.ok(logs.some((l) => l.includes("connected from")));
	} finally {
		svc.close();
	}
});

test("a device that never says hello is dropped, and an address that keeps sending wrong tokens waits out the minute", async () => {
	const dir = tmp();
	const { env } = fakeEnv(dir);
	const svc = new CompanionService(env, { dataDir: dir }, { port: 0 }, { usb: { ports: () => [], command: async () => undefined }, voice: () => undefined, bind: "127.0.0.1", timing: { helloMs: 50 } });
	try {
		await until(() => svc.port() !== 0, 2000);
		const quiet = device(svc.port());
		await quiet.closed;
		// The silent one counts too: nine wrong tokens reach the limit.
		for (let i = 0; i < 9; i++) {
			const d = device(svc.port());
			d.send({ type: "hello", token: "nope" });
			await d.closed;
		}
		const late = device(svc.port());
		await late.closed;
		assert.equal(late.json().length, 0, "refused before a word");
		const st = (await svc.route({ method: "GET", path: "status", query: {}, local: true, host: "x" })).body as { voice: { ok: boolean }; usb: string[] };
		assert.equal(st.voice.ok, false);
		assert.deepEqual(st.usb, []);
		assert.equal((await svc.route({ method: "POST", path: "usb/info", query: {}, body: {}, local: true, host: "x" })).status, 404);
	} finally {
		svc.close();
	}
});

test("silent sockets count as refused tokens, one address holds only a few that have not said hello, and a denied device is closed both ways", async () => {
	const dir = tmp();
	const { env } = fakeEnv(dir);
	const svc = new CompanionService(env, { dataDir: dir }, { port: 0 }, { usb: { ports: () => [], command: async () => undefined }, voice: () => undefined, bind: "127.0.0.1", timing: { helloMs: 300 } });
	try {
		await until(() => svc.port() !== 0, 2000);
		// A device that keeps its own side open after the denial is still let go.
		const s = net.connect({ port: svc.port(), host: "127.0.0.1", allowHalfOpen: true });
		s.resume();
		const ended = new Promise<void>((res) => s.on("end", () => res()));
		const gone = new Promise<void>((res) => s.on("error", () => res()).on("close", () => res()));
		s.on("connect", () => s.write(encodeJson({ type: "hello", token: "nope" })));
		await ended;
		const poke = setInterval(() => s.writable && s.write(encodeJson({ type: "ping" })), 20);
		await gone;
		clearInterval(poke);
		s.destroy();
		// Silent ones: past the cap for one address the next is closed at once, before the hello window.
		const quiet = Array.from({ length: MAX_UNKNOWN_PER_IP }, () => device(svc.port()));
		await new Promise((r) => setTimeout(r, 50));
		const extra = device(svc.port());
		const t0 = Date.now();
		await extra.closed;
		assert.ok(Date.now() - t0 < 250, "refused before the hello window");
		await Promise.all(quiet.map((d) => d.closed));
		// 1 denied + 4 silent; five more silent ones reach the limit, and the next is refused at once.
		for (let i = 0; i < 5; i++) await device(svc.port()).closed;
		const late = device(svc.port());
		const t1 = Date.now();
		await late.closed;
		assert.ok(Date.now() - t1 < 250, "the address waits out the minute");
	} finally {
		svc.close();
	}
});
