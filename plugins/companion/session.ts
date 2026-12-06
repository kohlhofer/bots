// One companion's voice: the device is one more client of the voice plugin's bridge (plugins/voice/bridge.ts), speaking the same frames the Voice
// page speaks. The device holds no session of its own; this attaches it to the bridge when the owner presses talk or an answer waits, and lets go
// after a quiet while, so the voice server's one realtime slot is free for the page. What the device says before the model's session is open
// (the first turn after a while) waits here, in order, and goes on when it opens: a press is never lost to a cold start.
import type { Client, ClientLink } from "../voice/bridge.ts";

/** The parts of the voice service a companion uses. */
export type VoiceLike = {
	bridge: { attach(c: Client, id: string, persona?: string): ClientLink | undefined; busy(): boolean };
	desk: { waiting(): readonly unknown[]; onWaiting(fn: () => void): () => void };
};

export type SessionDeps = {
	/** The voice service now, or undefined when voice is off. */
	voice(): VoiceLike | undefined;
	/** The persona the device talks to when it is not the voice persona (its setting on the Companion tab). */
	persona?(): string | undefined;
	/** The device's own id: the bridge's client id is made from it. */
	device: string;
	toDevice(m: Record<string, unknown>): void;
	audioToDevice(b: Uint8Array): void;
	now(): number;
	log(line: string): void;
	timing?: Partial<Timing>;
};
type Timing = { idleMs: number; openMs: number };
const TIMING: Timing = { idleMs: 3 * 60_000, openMs: 10_000 };

/** The frames a device may send the bridge: the Voice page's own (docs/voice.md). Nothing else of the device reaches it. */
const VOICE_FRAMES = new Set(["turn.begin", "turn.end", "cancel", "played", "unplayed", "levels", "hold", "release"]);
/** What waits for the model's session at most: 2 s of audio and a few control frames. */
const MAX_WAITING_BYTES = 2 * 24_000 * 2 + 4096;

type Waiting = { json: Record<string, unknown> } | { audio: Uint8Array };

export class DeviceVoice {
	private d: SessionDeps;
	private t: Timing;
	private link?: ClientLink;
	private open = false;
	private waiting: Waiting[] = [];
	private waitingBytes = 0;
	private openTimer?: NodeJS.Timeout;
	private idleTimer?: NodeJS.Timeout;
	private stopWaiting?: () => void;
	private watched?: VoiceLike;
	private speaking = false;
	private ended = false;

	constructor(deps: SessionDeps) {
		this.d = deps;
		this.t = { ...TIMING, ...deps.timing };
		this.watch();
	}

	/** Whether the device holds the voice session now. */
	attached(): boolean {
		return !!this.link;
	}

	/** Follows the desk's waiting answers, so one that lands while the device is quiet is spoken on it. Called again when voice may have come on. */
	watch(): void {
		const v = this.d.voice();
		if (!v || v === this.watched) return;
		this.stopWaiting?.();
		this.watched = v;
		this.stopWaiting = v.desk.onWaiting(() => this.answersChanged());
		this.answersChanged();
	}

	/** An answer waits: the device takes the bridge only when no client holds it, so another device or the page is never pushed aside, nor this one told it is busy. */
	private answersChanged(): void {
		if (this.ended || this.link) return;
		const v = this.d.voice();
		if (v && !v.bridge.busy() && v.desk.waiting().length > 0) this.attach();
	}

	/** A JSON frame from the device. Only the Voice page's frame types are passed on. */
	fromDevice(m: Record<string, unknown>): void {
		if (this.ended || typeof m.type !== "string" || !VOICE_FRAMES.has(m.type)) return;
		if (m.type === "turn.begin" && !this.link && !this.attach()) return;
		if (!this.link) return;
		this.touch();
		if (this.open) this.link.json(m);
		else this.hold({ json: m }, JSON.stringify(m).length);
	}

	/** Microphone audio from the device, during a turn. */
	audioFromDevice(b: Uint8Array): void {
		if (this.ended || !this.link || b.length % 2) return;
		if (this.open) this.link.binary(b);
		else this.hold({ audio: b }, b.length);
	}

	private hold(w: Waiting, bytes: number): void {
		if (this.waitingBytes + bytes > MAX_WAITING_BYTES) return;
		this.waiting.push(w);
		this.waitingBytes += bytes;
	}

	private flush(): void {
		const link = this.link;
		if (!link) return;
		const all = this.waiting;
		this.waiting = [];
		this.waitingBytes = 0;
		for (const w of all) "json" in w ? link.json(w.json) : link.binary(w.audio);
	}

	private attach(): boolean {
		if (this.link) return true;
		const v = this.d.voice();
		if (!v) {
			this.d.toDevice({ type: "error", code: "voice-off", said: "Voice is off in bots. Turn it on in Settings, Model." });
			return false;
		}
		this.watch();
		this.open = false;
		const client: Client = {
			json: (m) => this.fromBridge(m),
			binary: (b) => this.d.audioToDevice(b),
			close: () => this.lost(),
		};
		const link = v.bridge.attach(client, `companion-${this.d.device}`.slice(0, 64), this.d.persona?.());
		// Busy: the bridge already told the client so, which reached the device.
		if (!link) return false;
		this.link = link;
		// A device always plays what it is sent: no gesture to wait for.
		link.json({ type: "audio", state: "running" });
		clearTimeout(this.openTimer);
		this.openTimer = setTimeout(() => {
			if (this.open || !this.link) return;
			this.waiting = [];
			this.waitingBytes = 0;
			this.d.toDevice({ type: "error", code: "not-ready", said: "The voice model did not answer. Try again in a moment." });
		}, this.t.openMs);
		this.openTimer.unref?.();
		this.touch();
		return true;
	}

	private fromBridge(m: Record<string, unknown>): void {
		if ((m.type === "session" && m.upstream === "open") || (m.type === "upstream" && m.state === "open")) {
			this.open = true;
			clearTimeout(this.openTimer);
			this.flush();
			// Said again now the session is open: the bridge speaks waiting answers only to a client whose audio runs on an open session.
			this.link?.json({ type: "audio", state: "running" });
		} else if (m.type === "upstream" && m.state === "closed") this.open = false;
		if (m.type === "speech") this.speaking = true;
		if (m.type === "speech.end") this.speaking = false;
		if (m.type === "turn" || m.type === "speech" || m.type === "answers") this.touch();
		this.d.toDevice(m);
	}

	/** The bridge closed this client: busy elsewhere, replaced, or the session ended. */
	private lost(): void {
		this.link = undefined;
		this.open = false;
		this.speaking = false;
		this.waiting = [];
		this.waitingBytes = 0;
		clearTimeout(this.openTimer);
		clearTimeout(this.idleTimer);
	}

	/** After a quiet while the device lets go of the voice session, so the page can have it. */
	private touch(): void {
		clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => {
			if (this.speaking) return this.touch();
			this.release();
		}, this.t.idleMs);
		this.idleTimer.unref?.();
	}

	/** Lets go of the bridge now (the device was set to talk to another persona): the next press attaches for that one. */
	release(): void {
		const link = this.link;
		this.lost();
		link?.closed();
	}

	/** The device went away. */
	end(): void {
		this.ended = true;
		this.release();
		this.stopWaiting?.();
	}
}
