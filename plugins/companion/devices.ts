// The companions this house has paired: each has a token of its own, made when it is set up over USB and written into the device. Only a hash of
// the token is kept (runs/companion/devices.json), so the file lets no one in; Forget deletes the line, and the device's next hello is refused.
// A device's token reaches the companion port and nothing else: it is never the page's bearer token.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PERSONA as PERSONA_ID, writeAtomic } from "../../src/plugin-util.ts";

/** persona: whom the device shows and talks to; absent, the voice persona (voice.persona). */
export type Device = { id: string; name: string; mac: string; hash: string; paired: string; last_seen?: string; fw?: string; persona?: string };
/** What the page is shown of one: never the hash. */
export type DeviceView = { id: string; name: string; mac: string; paired: string; last_seen: string | null; fw: string | null; persona: string | null };

export const MAX_DEVICES = 8;
const PREFIX = "bots_companion_";
const TOKEN_SHAPE = /^bots_companion_[A-Za-z0-9_-]{32}$/;
export const MAC = /^[0-9a-f]{12}$/;
export { PERSONA as PERSONA_ID } from "../../src/plugin-util.ts";
export const DEVICE_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._'-]{0,39}$/u;

const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
const viewOf = (d: Device): DeviceView => ({ id: d.id, name: d.name, mac: d.mac, paired: d.paired, last_seen: d.last_seen ?? null, fw: d.fw ?? null, persona: d.persona ?? null });

export class Devices {
	private readonly file: string;
	private list: Device[];
	private readonly now: () => number;
	private readonly ulid: () => string;

	constructor(dataDir: string, now: () => number, ulid: () => string) {
		this.now = now;
		this.ulid = ulid;
		this.file = path.join(dataDir, "devices.json");
		this.list = this.read();
	}

	private read(): Device[] {
		try {
			const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as unknown;
			if (!Array.isArray(raw)) return [];
			return raw.filter(
				(d): d is Device => !!d && typeof d.id === "string" && typeof d.name === "string" && DEVICE_NAME.test(d.name) && typeof d.mac === "string" && MAC.test(d.mac) && typeof d.hash === "string" && /^[0-9a-f]{64}$/.test(d.hash) && typeof d.paired === "string" && (d.persona === undefined || (typeof d.persona === "string" && PERSONA_ID.test(d.persona))),
			);
		} catch {
			return [];
		}
	}

	private write(): void {
		writeAtomic(this.file, `${JSON.stringify(this.list, null, 2)}\n`, { mode: 0o600 });
	}

	all(): DeviceView[] {
		return this.list.map(viewOf);
	}

	get(id: string): DeviceView | undefined {
		const d = this.list.find((x) => x.id === id);
		return d ? viewOf(d) : undefined;
	}

	/**
	 * Pairs the device with this MAC: a new token, shown to nobody but written into the device. A device paired before gets a new token, and its old one stops working.
	 * `undo`, for a setup the device did not confirm: a device paired before gets its old token, date and name back (its persona and history were never touched);
	 * a new one is forgotten.
	 */
	pair(mac: string, name?: string): { ok: true; device: DeviceView; token: string; undo(): void } | { ok: false; error: string } {
		const m = mac.toLowerCase().replace(/[^0-9a-f]/g, "");
		if (!MAC.test(m) || /^0+$/.test(m)) return { ok: false, error: "The companion did not say which device it is. Is its firmware up to date?" };
		const token = `${PREFIX}${randomBytes(24).toString("base64url")}`;
		const at = new Date(this.now()).toISOString();
		const old = this.list.find((d) => d.mac === m);
		if (old) {
			const before = { hash: old.hash, paired: old.paired, name: old.name };
			old.hash = hashOf(token);
			old.paired = at;
			if (name && DEVICE_NAME.test(name)) old.name = name;
			this.write();
			const undo = () => {
				const d = this.list.find((x) => x.id === old.id);
				if (!d || d.hash !== hashOf(token)) return;
				Object.assign(d, before);
				this.write();
			};
			return { ok: true, device: viewOf(old), token, undo };
		}
		if (this.list.length >= MAX_DEVICES) return { ok: false, error: `${MAX_DEVICES} companions is the most; forget one first.` };
		const taken = new Set(this.list.map((d) => d.name));
		let n = name && DEVICE_NAME.test(name) ? name : "Companion";
		for (let i = 2; taken.has(n); i++) n = `Companion ${i}`;
		const d: Device = { id: this.ulid(), name: n, mac: m, hash: hashOf(token), paired: at };
		this.list.push(d);
		this.write();
		return { ok: true, device: viewOf(d), token, undo: () => void this.forget(d.id) };
	}

	/** A new name; false when another device has it. */
	rename(id: string, name: string): boolean {
		const d = this.list.find((x) => x.id === id);
		if (!d || !DEVICE_NAME.test(name) || this.list.some((x) => x !== d && x.name === name)) return false;
		d.name = name;
		this.write();
		return true;
	}

	/** Whom it talks to: a persona's id, or null for the voice persona. */
	setPersona(id: string, persona: string | null): boolean {
		const d = this.list.find((x) => x.id === id);
		if (!d || (persona !== null && !PERSONA_ID.test(persona))) return false;
		if (persona === null) delete d.persona;
		else d.persona = persona;
		this.write();
		return true;
	}

	forget(id: string): boolean {
		const before = this.list.length;
		this.list = this.list.filter((d) => d.id !== id);
		if (this.list.length === before) return false;
		this.write();
		return true;
	}

	/** The device a token belongs to, or undefined. Compared in constant time. */
	check(token: unknown): DeviceView | undefined {
		if (typeof token !== "string" || !TOKEN_SHAPE.test(token)) return undefined;
		const h = Buffer.from(hashOf(token), "hex");
		const d = this.list.find((x) => timingSafeEqual(Buffer.from(x.hash, "hex"), h));
		return d ? viewOf(d) : undefined;
	}

	/** It said hello: when, and with which firmware. Written at most once a minute per device. */
	seen(id: string, fw?: string): void {
		const d = this.list.find((x) => x.id === id);
		if (!d) return;
		const at = this.now();
		const last = d.last_seen ? Date.parse(d.last_seen) : 0;
		const fwOk = typeof fw === "string" && /^[0-9A-Za-z.+-]{1,20}$/.test(fw) ? fw : d.fw;
		if (at - last < 60_000 && fwOk === d.fw) return;
		d.last_seen = new Date(at).toISOString();
		if (fwOk) d.fw = fwOk;
		this.write();
	}
}
