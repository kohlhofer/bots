// The companion's service (docs/companion.md): the port companions reach the house on, the routes of the Companion tab in Settings, and what each
// connected device is told about the house. A device proves itself with the token it was given when it was set up over USB (devices.ts); after
// that it is a client of the voice bridge (session.ts) and is told, as it changes, how the house's personas are (ServiceEnv.personas).
import { execFile } from "node:child_process";
import net from "node:net";
import os from "node:os";
import { promisify } from "node:util";
import type { HouseEnv, PluginPersonaState, PluginReply, PluginRequest, PluginService, ServiceEnv } from "../../src/plugin-api.ts";
import { liveVoice, type VoiceService } from "../voice/service.ts";
import type { CompanionSettings } from "./config.ts";
import { DEVICE_NAME, Devices, type DeviceView, PERSONA_ID } from "./devices.ts";
import { AUDIO_FRAME, encode, FrameReader, JSON_FRAME } from "./frames.ts";
import { DeviceVoice, type VoiceLike } from "./session.ts";
import { systemUsb, type Usb } from "./usb.ts";

const run = promisify(execFile);

/** The voice service as the companion reads it: its bridge and desk, and whether it can work. */
export type CompanionVoice = VoiceLike & Pick<VoiceService, "status">;

export type CompanionOpts = {
	usb?: Usb;
	voice?: () => CompanionVoice | undefined;
	/** Where the device is told the house is; a test gives its own. */
	hosts?: () => Promise<string[]>;
	/** The address the port listens on: every interface, so a device on the Wi-Fi reaches it. A test listens on loopback. */
	bind?: string;
	timing?: Partial<Timing>;
};
type Timing = { helloMs: number; pingMs: number; deadMs: number; houseMs: number; idleMs: number; openMs: number };
const TIMING: Timing = { helloMs: 5000, pingMs: 30_000, deadMs: 90_000, houseMs: 30_000, idleMs: 3 * 60_000, openMs: 10_000 };

/** Connections at once, said hello or not; of those, ones from one address that have not said hello yet; refused tokens and silent
 * connections from one address in a minute before it waits out the minute; addresses whose failures are remembered at once. */
const MAX_SOCKETS = 16;
export const MAX_UNKNOWN_PER_IP = 4;
const MAX_FAILURES = 10;
const MAX_FAILING_IPS = 1000;
/** A device's own JSON frames are small; its audio comes in pieces of 40 ms. */
const MAX_DEVICE_JSON = 8 * 1024;

type Conn = { socket: net.Socket; device?: DeviceView; voice?: DeviceVoice; lastIn: number; rssi?: number; ip: string; hello: NodeJS.Timeout; ping?: NodeJS.Timeout; /** The last house view it was sent, as JSON. */ sent?: string };
export type HouseView = { persona: { id: string; name: string }; house: { id: string; name: string; face: PluginPersonaState["face"] }[]; voice: { ok: boolean; said?: string } };
/** The house as read once for every device: each device's own persona is picked from it (viewFor). */
type HouseRead = { all: { id: string; name: string; face: PluginPersonaState["face"] }[]; voice: { ok: boolean; said?: string; persona?: { id: string; name: string } } };

/** Addresses on this computer's own network a device can reach: private IPv4, not loopback, link-local or a tailnet's 100.64/10. */
export function lanAddresses(ifaces = os.networkInterfaces()): string[] {
	const out: string[] = [];
	for (const list of Object.values(ifaces)) {
		for (const a of list ?? []) {
			if (a.family !== "IPv4" || a.internal) continue;
			const [p, q] = a.address.split(".").map(Number) as [number, number];
			const lan = p === 10 || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168);
			if (lan && !out.includes(a.address)) out.push(a.address);
		}
	}
	return out;
}

/** The computer's Bonjour name (`studio.local`) first, then its LAN addresses: the device tries them in order. */
async function defaultHosts(host: ServiceEnv["host"]): Promise<string[]> {
	const out: string[] = [];
	try {
		const name = host.os === "darwin" ? (await run("scutil", ["--get", "LocalHostName"], { timeout: 3000 })).stdout.trim() : os.hostname().replace(/\.local$/, "");
		if (/^[A-Za-z0-9-]{1,63}$/.test(name)) out.push(`${name}.local`);
	} catch {}
	return [...out, ...lanAddresses()].slice(0, 4);
}

export class CompanionService implements PluginService {
	readonly devices: Devices;
	private env: ServiceEnv;
	private cfg: CompanionSettings;
	private opts: CompanionOpts;
	private t: Timing;
	private usb: Usb;
	private server: net.Server;
	private listening = false;
	private listenError?: string;
	private conns = new Set<Conn>();
	private failures = new Map<string, number[]>();
	private houseTimer?: NodeJS.Timeout;
	private houseTick?: NodeJS.Timeout;
	private stopEvents?: () => void;
	private closed = false;

	constructor(env: ServiceEnv, house: Pick<HouseEnv, "dataDir">, cfg: CompanionSettings, opts: CompanionOpts = {}) {
		this.env = env;
		this.cfg = cfg;
		this.opts = opts;
		this.t = { ...TIMING, ...opts.timing };
		this.usb = opts.usb ?? systemUsb(env.host.os);
		this.devices = new Devices(house.dataDir, () => env.now(), () => env.ulid());
		this.server = net.createServer((s) => this.accept(s));
		this.server.on("error", (err) => {
			this.listening = false;
			this.listenError = (err as NodeJS.ErrnoException).code === "EADDRINUSE" ? `port ${cfg.port} is taken by another program` : "the port could not be opened";
			env.log(`WARN companion: ${this.listenError}`);
		});
		this.server.listen(cfg.port, opts.bind ?? "0.0.0.0", () => {
			this.listening = true;
			env.log(`companion: listening on port ${this.port()}`);
		});
		this.server.unref();
		// What the house's personas are doing, told to each device as it changes.
		this.stopEvents = env.subscribe((e) => {
			if (/^(run|approval|message|persona)\./.test(e.type)) this.houseSoon();
		});
		this.houseTick = setInterval(() => this.houseSoon(), this.t.houseMs);
		this.houseTick.unref();
	}

	/** The port it listens on (a test's port 0 becomes a real one). */
	port(): number {
		const a = this.server.address();
		return a && typeof a === "object" ? a.port : this.cfg.port;
	}

	private voice(): CompanionVoice | undefined {
		return this.opts.voice ? this.opts.voice() : liveVoice();
	}

	// ---- the device port ----

	private accept(socket: net.Socket): void {
		const ip = socket.remoteAddress ?? "?";
		const now = this.env.now();
		const fails = (this.failures.get(ip) ?? []).filter((t) => now - t < 60_000);
		const unknown = [...this.conns].filter((o) => !o.device && o.ip === ip).length;
		if (this.closed || this.conns.size >= MAX_SOCKETS || unknown >= MAX_UNKNOWN_PER_IP || fails.length >= MAX_FAILURES) {
			socket.destroy();
			return;
		}
		socket.setNoDelay(true);
		socket.setKeepAlive(true, 20_000);
		// A socket that never says hello holds a slot: it counts as a refused token.
		const c: Conn = {
			socket,
			lastIn: now,
			ip,
			hello: setTimeout(() => {
				this.failed(ip);
				socket.destroy();
			}, this.t.helloMs),
		};
		this.conns.add(c);
		const reader = new FrameReader();
		socket.on("data", (chunk) => {
			let frames;
			try {
				frames = reader.push(chunk);
			} catch {
				socket.destroy();
				return;
			}
			c.lastIn = this.env.now();
			for (const f of frames) {
				if (socket.destroyed || socket.writableEnded) return;
				if (f.type === JSON_FRAME) {
					if (f.payload.length > MAX_DEVICE_JSON) return void socket.destroy();
					let m: unknown;
					try {
						m = JSON.parse(f.payload.toString("utf8"));
					} catch {
						continue;
					}
					if (m && typeof m === "object" && !Array.isArray(m)) this.fromDevice(c, m as Record<string, unknown>);
				} else if (f.type === AUDIO_FRAME && c.voice) c.voice.audioFromDevice(f.payload);
			}
		});
		socket.on("error", () => {});
		socket.on("close", () => this.drop(c));
	}

	private send(c: Conn, m: Record<string, unknown>): void {
		if (c.socket.destroyed) return;
		const text = JSON.stringify(m);
		// Nothing on this port may carry the page's bearer token.
		if (this.env.holdsToken(text)) return;
		c.socket.write(encode(JSON_FRAME, Buffer.from(text, "utf8")));
	}

	private fromDevice(c: Conn, m: Record<string, unknown>): void {
		if (!c.device) {
			if (m.type !== "hello") return void c.socket.destroy();
			const d = this.devices.check(m.token);
			if (!d) {
				clearTimeout(c.hello);
				this.failed(c.ip);
				this.send(c, { type: "denied", said: "Pair me again in bots" });
				// Closed both ways once the answer is out, or after a second: a device that keeps its side open holds no slot.
				c.socket.end(() => c.socket.destroy());
				setTimeout(() => c.socket.destroy(), 1000).unref();
				return;
			}
			clearTimeout(c.hello);
			// One connection per device: a device that comes back replaces its stale socket.
			for (const o of this.conns) if (o !== c && o.device?.id === d.id) o.socket.destroy();
			c.device = d;
			c.rssi = typeof m.rssi === "number" ? m.rssi : undefined;
			this.devices.seen(d.id, typeof m.fw === "string" ? m.fw : undefined);
			c.voice = new DeviceVoice({
				voice: () => this.voice(),
				device: d.id,
				persona: () => this.devices.get(d.id)?.persona ?? undefined,
				toDevice: (x) => this.send(c, x),
				audioToDevice: (b) => {
					if (!c.socket.destroyed) c.socket.write(encode(AUDIO_FRAME, b));
				},
				now: () => this.env.now(),
				log: (l) => this.env.log(l),
				timing: { idleMs: this.t.idleMs, openMs: this.t.openMs },
			});
			c.ping = setInterval(() => {
				if (this.env.now() - c.lastIn > this.t.deadMs) return void c.socket.destroy();
				this.send(c, { type: "ping" });
			}, this.t.pingMs);
			c.ping.unref();
			this.env.log(`EVENT companion: ${d.name} connected from ${c.ip}`);
			void this.welcome(c);
			return;
		}
		if (m.type === "status") {
			if (typeof m.rssi === "number") c.rssi = m.rssi;
			return;
		}
		c.voice?.fromDevice(m);
	}

	private async welcome(c: Conn): Promise<void> {
		const view = this.viewFor(await this.readHouse(), c.device?.id);
		if (!c.device || c.socket.destroyed) return;
		c.sent = JSON.stringify(view);
		this.send(c, { type: "welcome", device: { id: c.device.id, name: c.device.name }, ...view });
		c.voice?.watch();
	}

	/** One more refusal for an address; the oldest address is forgotten past MAX_FAILING_IPS. */
	private failed(ip: string): void {
		const now = this.env.now();
		const fails = (this.failures.get(ip) ?? []).filter((t) => now - t < 60_000);
		this.failures.delete(ip);
		this.failures.set(ip, [...fails, now]);
		if (this.failures.size > MAX_FAILING_IPS) this.failures.delete(this.failures.keys().next().value!);
	}

	private drop(c: Conn): void {
		clearTimeout(c.hello);
		clearInterval(c.ping);
		c.voice?.end();
		this.conns.delete(c);
		if (c.device) this.env.log(`EVENT companion: ${c.device.name} disconnected`);
	}

	// ---- the house, as a device shows it ----

	private async voiceState(): Promise<{ ok: boolean; said?: string; persona?: { id: string; name: string } }> {
		const v = this.voice();
		if (!v) return { ok: false, said: "Voice is off in bots: turn it on in Settings, Model." };
		const s = await v.status(false);
		return s.configured ? { ok: true, persona: s.persona } : { ok: false, said: s.said };
	}

	async readHouse(): Promise<HouseRead> {
		const [all, voice] = await Promise.all([this.env.personas(), this.voiceState()]);
		return { all: all.map((p) => ({ id: p.id, name: p.name, face: p.face })), voice };
	}

	/** Which persona a device shows, and every persona's face: the one it was set to talk to while the house has it, else the voice persona when voice is on, else the first. */
	viewFor(r: HouseRead, device?: string): HouseView {
		const own = device ? this.devices.get(device)?.persona : undefined;
		const mine = own ? r.all.find((p) => p.id === own) : undefined;
		const first = r.all[0];
		const persona = mine ? { id: mine.id, name: mine.name } : (r.voice.persona ?? (first ? { id: first.id, name: first.name } : { id: "bots", name: "Bots" }));
		const house = r.all.slice(0, 9);
		// The device's own persona is always among the faces it is told, so its face moves.
		if (mine && !house.includes(mine)) house[house.length - 1] = mine;
		return { persona, house, voice: { ok: r.voice.ok, ...(r.voice.said ? { said: r.voice.said } : {}) } };
	}

	private houseSoon(): void {
		if (this.houseTimer || this.closed) return;
		this.houseTimer = setTimeout(() => {
			this.houseTimer = undefined;
			void this.pushHouse();
		}, 300);
		this.houseTimer.unref();
	}

	private async pushHouse(): Promise<void> {
		if (![...this.conns].some((c) => c.device)) return;
		let r: HouseRead;
		try {
			r = await this.readHouse();
		} catch (err) {
			this.env.log(`WARN companion: the house could not be read: ${(err as Error).message}`);
			return;
		}
		for (const c of this.conns) {
			if (!c.device) continue;
			const view = this.viewFor(r, c.device.id);
			const key = JSON.stringify(view);
			if (key === c.sent) continue;
			c.sent = key;
			this.send(c, { type: "house", ...view });
			c.voice?.watch();
		}
	}

	// ---- the Companion tab's routes ----

	async route(req: PluginRequest): Promise<PluginReply> {
		const path = req.path.replace(/^\/+/, "");
		const body = (req.body ?? {}) as Record<string, unknown>;
		if (req.method === "GET" && path === "status") return { body: { ...(await this.status()), local: req.local } };
		if (path.startsWith("usb/")) {
			if (req.method !== "POST") return { status: 405, body: { error: "POST only" } };
			// A companion is set up from the computer it is plugged into, or the owner's own device on its tailnet: the Wi-Fi password goes from the page
			// to the device and is kept nowhere else.
			if (!req.local) return { status: 403, body: { error: "Set a companion up from the computer it is plugged into, at http://127.0.0.1:" + this.env.port + ", or from your own device on its tailnet" } };
			return this.usbRoute(path.slice(4), body);
		}
		const m = /^devices\/([0-9A-Z]{26})\/(ring|forget|volume|rename|persona)$/.exec(path);
		if (m && req.method === "POST") return this.deviceRoute(m[1]!, m[2]!, body);
		return { status: 404, body: { error: "no such route" } };
	}

	async status() {
		const connected = new Map([...this.conns].filter((c) => c.device).map((c) => [c.device!.id, c]));
		const [voice, all] = await Promise.all([this.voiceState(), this.env.personas()]);
		return {
			personas: all.map((p) => ({ id: p.id, name: p.name })),
			port: this.port(),
			listening: this.listening,
			...(this.listenError ? { listen_error: this.listenError } : {}),
			voice,
			devices: this.devices.all().map((d) => {
				const c = connected.get(d.id);
				return { ...d, connected: !!c, talking: !!c?.voice?.attached(), rssi: c?.rssi ?? null, address: c?.ip.replace(/^::ffff:/, "") ?? null };
			}),
			usb: this.usb.ports().map((p) => p.replace(/^\/dev\//, "")),
		};
	}

	private portOf(body: Record<string, unknown>): string | undefined {
		const ports = this.usb.ports();
		if (typeof body.port === "string") return ports.find((p) => p === `/dev/${body.port}`);
		return ports[0];
	}

	private async usbRoute(what: string, body: Record<string, unknown>): Promise<PluginReply> {
		const port = this.portOf(body);
		if (!port) return { status: 404, body: { error: "No companion is plugged in. Connect it to this computer with a USB-C cable." } };
		const silent = { status: 504, body: { error: "The device on USB did not answer. Is it running the bots companion firmware? docs/companion.md says how to flash it." } };
		if (what === "info") {
			const a = await this.usb.command(port, { cmd: "info" }, 4000);
			if (!a) return silent;
			const mac = String(a.mac ?? "").toLowerCase().replace(/[^0-9a-f]/g, "");
			const paired = this.devices.all().find((d) => d.mac === mac);
			return { body: { device: a.device ?? null, fw: a.fw ?? null, mac, configured: a.configured === true, state: a.state ?? null, ssid: a.ssid ?? null, paired: paired ? { id: paired.id, name: paired.name } : null } };
		}
		if (what === "scan") {
			const a = await this.usb.command(port, { cmd: "scan" }, 15_000);
			if (!a) return silent;
			const nets = Array.isArray(a.networks) ? a.networks : [];
			return { body: { networks: nets.filter((n) => n && typeof n.ssid === "string").map((n) => ({ ssid: String(n.ssid).slice(0, 32), rssi: Number(n.rssi) || 0, open: n.open === true })) } };
		}
		if (what === "setup") {
			const ssid = typeof body.ssid === "string" ? body.ssid : "";
			const pass = typeof body.pass === "string" ? body.pass : "";
			if (!ssid || ssid.length > 32) return { status: 400, body: { error: "Choose the Wi-Fi network the companion should join." } };
			if (pass.length > 64) return { status: 400, body: { error: "A Wi-Fi password is at most 64 characters." } };
			if (body.name !== undefined && (typeof body.name !== "string" || !DEVICE_NAME.test(body.name))) return { status: 400, body: { error: "A name is up to 40 letters, digits and spaces." } };
			const info = await this.usb.command(port, { cmd: "info" }, 4000);
			if (!info) return silent;
			const paired = this.devices.pair(String(info.mac ?? ""), body.name as string | undefined);
			if (!paired.ok) return { status: 400, body: { error: paired.error } };
			const hosts = await (this.opts.hosts ?? (() => defaultHosts(this.env.host)))();
			if (!hosts.length) return { status: 409, body: { error: "This computer has no address on a local network for the companion to reach." } };
			const a = await this.usb.command(port, { cmd: "setup", ssid, pass, hosts: hosts.join(","), port: this.port(), token: paired.token }, 6000);
			if (!a || a.ok !== true) {
				// Not confirmed: a device paired before keeps its entry and its old token; a first setup leaves nothing behind.
				paired.undo();
				return a ? { status: 400, body: { error: typeof a.error === "string" ? a.error.slice(0, 200) : "The companion refused the setup." } } : silent;
			}
			this.env.log(`EVENT companion: ${paired.device.name} set up over USB`);
			return { body: { device: paired.device, hosts } };
		}
		return { status: 404, body: { error: "no such route" } };
	}

	private async deviceRoute(id: string, what: string, body: Record<string, unknown>): Promise<PluginReply> {
		const d = this.devices.get(id);
		if (!d) return { status: 404, body: { error: "no such companion" } };
		const c = [...this.conns].find((x) => x.device?.id === id);
		if (what === "forget") {
			if (c) (this.send(c, { type: "forget" }), c.socket.end());
			this.devices.forget(id);
			this.env.log(`EVENT companion: ${d.name} forgotten`);
			return { body: { ok: true } };
		}
		if (what === "rename") {
			const name = typeof body.name === "string" ? body.name.trim() : "";
			if (!DEVICE_NAME.test(name)) return { status: 400, body: { error: "A name is up to 40 letters, digits and spaces." } };
			if (!this.devices.rename(id, name)) return { status: 409, body: { error: `Another companion is called ${name}.` } };
			return { body: { ok: true } };
		}
		if (what === "persona") {
			const p = body.persona;
			if (p !== null && (typeof p !== "string" || !PERSONA_ID.test(p))) return { status: 400, body: { error: "persona is a persona's id, or null for the voice persona" } };
			if (p !== null && !(await this.env.personas()).some((x) => x.id === p)) return { status: 404, body: { error: `This house has no persona ${p}.` } };
			this.devices.setPersona(id, p);
			// Its voice session was told whom it hands requests to: the next press opens one for the new persona.
			if (c) {
				c.voice?.release();
				const view = this.viewFor(await this.readHouse(), id);
				c.sent = JSON.stringify(view);
				// A welcome, not a house frame: firmware 0.1.0 takes its persona only from a welcome.
				this.send(c, { type: "welcome", device: { id: d.id, name: d.name }, ...view });
			}
			this.env.log(`EVENT companion: ${d.name} talks to ${p ?? "the voice persona"}`);
			return { body: { ok: true } };
		}
		if (!c) return { status: 409, body: { error: `${d.name} is not connected.` } };
		if (what === "ring") this.send(c, { type: "ring" });
		if (what === "volume") {
			const v = body.volume;
			if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 100) return { status: 400, body: { error: "volume is 0 to 100" } };
			this.send(c, { type: "volume", volume: v });
		}
		return { body: { ok: true } };
	}

	close(): void {
		this.closed = true;
		this.stopEvents?.();
		clearTimeout(this.houseTimer);
		clearInterval(this.houseTick);
		for (const c of this.conns) c.socket.destroy();
		this.server.close();
	}
}
