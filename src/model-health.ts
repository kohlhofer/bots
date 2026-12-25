// Model health: whether the default model answers, and each other model a persona runs on (`bots.model`), from the probes and from the
// refusals runs meet. One notice per outage (its id kept in runs/model-outage.json, so a restart does not send it twice), a log line and a
// kick on each change. The runtime starts a run only while the default answers, and a persona on another model only while that one does
// (docs/model.md).
import fs from "node:fs";
import path from "node:path";
import { TOKEN, ulid, type House } from "./house.ts";
import { writeAtomic } from "./fsx.ts";
import { escapeControls } from "./text.ts";
import { notReady } from "./model.ts";
import { redact } from "./build.ts";
import { buildId } from "./queue.ts";
import type { Failure } from "./failure.ts";

/** A 402 is held this long, then the next run is the re-check: the owner may have added credit, and nothing else would tell bots. */
const PAYMENT_HOLD_MS = 30 * 60_000;
/**
 * A limit, an error of the server's own or no answer holds the model this long, doubling with each failure in a row, so the runs that wait do
 * not all fail against it: a minute first, half an hour for an allowance that is used up (it returns after hours).
 */
const HOLD_MS = 60_000;
const HOLD_MAX_MS = 30 * 60_000;
const USAGE_HOLD_MS = 30 * 60_000;
const USAGE_HOLD_MAX_MS = 2 * 3_600_000;
/** Holds in a row of a passing failure before the owner is told: the first ones are over in minutes, and what they stopped is tried again. */
const QUIET_HOLDS = 2;
const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 5);

/** What the health line, the log and /api/status say; it names the way out (the key is read when a run starts, so only a changed key or a restart lifts a 401). */
const refusedWhy = (status: number) =>
	status === 402
		? "the model's server refused the account (402): add credit; the next run checks again in 30 minutes"
		: `the model's server refused the key (${status}): fix the key file or the account, then restart bots`;
const heldWhy = (f: Failure, until: number) => {
	const code = f.status === undefined ? "" : ` (${f.status})`;
	const what =
		f.cause === "usage" ? `answered that the plan's or the account's usage limit is reached${code}` : f.cause === "limit" ? `answered that it takes no more requests for now${code}` : f.cause === "server" ? `answered with an error of its own${code}` : "did not answer a run";
	return `the model's server ${what}; bots tries it again at ${clock(until)}`;
};

/** Probe pace: every 30 s while the model is down, every 5 min while it is up. */
const PROBE_DOWN_MS = 30_000;
const PROBE_UP_MS = 5 * 60_000;

/**
 * What a run met that holds a model down while its list may still answer. `code`: the status, or 0 for no answer; one outage is one code.
 * `until`: when it is tried again, absent for a 401, which waits for another key. `quiet`: not told to the owner (yet).
 */
type Refused = { code: number; key: string | undefined; why: string; until?: number; quiet?: true };
/**
 * A model other than the default that some persona runs on: whether it answers (undefined: not probed yet), its open outage's id, a refusal a
 * run met, and the status of the refusal its outage began with (that outage stays open, as the default's does, until a run on it succeeds).
 */
type OtherModel = { state: true | string | undefined; outage?: string; refused?: Refused; outageStatus?: number };

export type ModelHealthEnv = {
	house: House;
	log: (line: string) => void;
	now: () => number;
	notice: (text: string, id: string) => void;
	/** Takes a notice that no longer holds out of the owner's inbox; whether that notice was ever sent. */
	settled: (id: string) => boolean;
	name: (id: string) => string;
	emit: (type: string, persona: string | null, run: string | null, data: unknown) => void;
	kick: () => void;
	closing: () => boolean;
	/** Whether the default model answers: undefined when it does, else why not. Absent: always up (tests). */
	probe?: () => Promise<string | undefined>;
	/** Whether a model entry other than the default answers, by its name in bots.yaml. Absent: they always do. */
	probeOther?: (name: string) => Promise<string | undefined>;
	/** bots.yaml has no model block: runs wait, with their own notice. */
	noModel: boolean;
	/** The default model's name in bots.yaml. */
	defaultName: string;
	/** Every model a persona can run on, by name, the default among them. */
	names: () => Iterable<string>;
	/** The loaded personas: their ids and the model each names. */
	personas: () => Iterable<{ id: string; model?: string }>;
	/** The name of the model a queue key would run on (the default's for a key whose persona names none). */
	modelOfKey: (key: string) => string;
	/** The key a run of the default model (or the named one) would send now. */
	keyNow: (name?: string) => string | undefined;
};

export class ModelHealth {
	/** The default model answers (true), does not (a reason), or is not probed yet (undefined): runs start only on true. */
	state: true | string | undefined;
	/** The current outage, named by a ULID so its notices are written once; kept in runs/model-outage.json until the model is up, so a restart keeps it. */
	private outage?: string;
	/** The open outage began as a refusal of the key or the account: its "answers again" notice waits for a run that succeeded, since the model list answering proves nothing about the key. Kept in the outage file. */
	private outageRefusal = false;
	/** The status of the refusal the open outage began with; kept in the outage file (a file from an older build does not say). */
	private outageStatus: number | undefined;
	/** A run ended with the server refusing the key (401) or the account (402) while its model list may still answer: the model stays down, with that reason, until the key file's key changes or bots restarts (401), or for 30 minutes (402). `key` is the key the refused run started with. */
	private refused?: Refused;
	/** The models other than the default that some persona runs on: whether each answers, and its outage. */
	private others = new Map<string, OtherModel>();
	/** By model name: the holds in a row since a run on it last succeeded, and when one last did. */
	private holds = new Map<string, number>();
	private answered = new Map<string, number>();
	/** Every key a run has started with in this process: a key rotated after a leak is still cut from what a failed run echoed. */
	private keysSeen = new Set<string>();
	/** The probe in flight, and the one asked for while it runs: never two at once, and one timer. */
	private probing?: Promise<void>;
	private probeAgain?: Promise<void>;
	private timer?: NodeJS.Timeout;
	private env: ModelHealthEnv;

	constructor(env: ModelHealthEnv) {
		this.env = env;
		// An outage a restart cut across: the first probe goes on with it (the model still down) or ends it (up again).
		if (env.probe) this.outage = this.readOutage();
	}

	/** At start: with no probe the model is up; with one, the first probe is asked for. */
	start(): void {
		if (!this.env.probe) this.state = true;
		if (this.env.probe || this.env.probeOther) void this.probeNow();
	}

	stop(): void {
		clearTimeout(this.timer);
	}

	/** Whether a model answers right now, the default or the named one (no probe: it does). */
	async up(name?: string): Promise<boolean> {
		const other = name !== undefined && name !== this.env.defaultName;
		const probe = other ? this.env.probeOther && (() => this.env.probeOther!(name)) : this.env.probe;
		if (!probe) return true;
		try {
			return (await probe()) === undefined;
		} catch {
			return false;
		}
	}

	/** The names of the models other than the default that a loaded persona runs on. */
	private inUse(): Set<string> {
		const names = new Set(this.env.names());
		const out = new Set<string>();
		for (const p of this.env.personas()) if (p.model !== undefined && names.has(p.model) && p.model !== this.env.defaultName) out.add(p.model);
		return out;
	}

	/**
	 * Why the model a queue key would run on does not answer, or undefined when it does (or is the default, which dispatch checks first). A model
	 * not probed yet is down until its first probe, which this asks for.
	 */
	otherDown(key: string): string | undefined {
		if (!this.env.probeOther || buildId(key) !== undefined) return undefined;
		const name = this.env.modelOfKey(key);
		if (name === this.env.defaultName) return undefined;
		let o = this.others.get(name);
		if (!o) {
			this.others.set(name, (o = { state: undefined }));
			void this.probeNow();
		}
		return o.state === true ? undefined : name;
	}

	/** Probes each model other than the default that a persona runs on, one after another. A model no persona runs on any more is forgotten. */
	private async probeOthers(): Promise<void> {
		const used = this.inUse();
		for (const name of [...this.others.keys()]) if (!used.has(name)) this.others.delete(name);
		if (!this.env.probeOther) return;
		for (const name of used) {
			const o = this.others.get(name) ?? { state: undefined };
			this.others.set(name, o);
			let why: string | undefined;
			try {
				why = await this.env.probeOther(name);
			} catch (err) {
				why = (err as Error).message;
			}
			// As for the default: a public model list answers while runs are refused, so a refusal holds (401 until the key changes, 402 for half an hour).
			if (why === undefined && o.refused) {
				why = this.stillRefused(o.refused, name);
				if (why === undefined) o.refused = undefined;
			}
			this.setOther(name, o, why);
		}
	}

	/** The reason a refusal a run met still holds, or undefined once it has lifted: a 401 until the key changes, the others until their time. */
	private stillRefused(r: Refused, name?: string): string | undefined {
		if (r.until === undefined ? this.env.keyNow(name) === r.key : this.env.now() < r.until) return r.why;
		return undefined;
	}

	/** What a failure of the model's means for the runs behind it: for how long the model is held, and why, as the owner reads it. */
	private holdFor(name: string, f: Failure, key: string | undefined, at: number, open: Refused | undefined): Refused {
		if (f.status === 401) return { code: 401, key, why: refusedWhy(401) };
		if (f.status === 402) return { code: 402, key, why: refusedWhy(402), until: at + PAYMENT_HOLD_MS };
		// A run that was going when the hold began ends after it: the hold stands, and is not counted twice.
		if (open && this.stillRefused(open, name) !== undefined) return open;
		const n = this.holds.get(name) ?? 0;
		this.holds.set(name, n + 1);
		const usage = f.cause === "usage";
		const ms = Math.max(Math.min((usage ? USAGE_HOLD_MS : HOLD_MS) * 2 ** Math.min(n, 10), usage ? USAGE_HOLD_MAX_MS : HOLD_MAX_MS), f.waitMs ?? 0);
		const until = at + ms;
		return { code: f.status ?? 0, key, why: heldWhy(f, until), until, ...(usage || n >= QUIET_HOLDS ? {} : { quiet: true as const }) };
	}

	/** Whether a run on this model succeeded after `since`: what keeps failing in one conversation meanwhile is not the server. */
	answeredSince(name: string | undefined, since: number): boolean {
		return (this.answered.get(name ?? this.env.defaultName) ?? 0) > since;
	}

	/** A model other than the default answers (why undefined) or not: one notice when it goes down and one when it is back, a log line, and a kick. */
	private setOther(name: string, o: OtherModel, why: string | undefined): void {
		const was = o.state;
		o.state = why === undefined ? true : why;
		if (was === o.state) return;
		const who = [...this.env.personas()].filter((p) => p.model === name).map((p) => this.env.name(p.id));
		const them = who.length ? who.join(", ") : "Its bots";
		const wait = who.length === 1 ? "waits" : "wait";
		const refusing = o.refused !== undefined && o.state === o.refused.why;
		const quiet = refusing && o.refused?.quiet === true;
		if (typeof o.state === "string" && typeof was !== "string" && !quiet) {
			// As for the default: an outage a refusal opened stays open while the same refusal comes back (a 402 re-checked every half hour), so the
			// owner hears of it once; any other cause is a new outage.
			if (o.outage && !(refusing && o.outageStatus === o.refused!.code)) {
				o.outage = undefined;
				o.outageStatus = undefined;
			}
			if (!o.outage) {
				o.outage = ulid(this.env.now());
				if (refusing) o.outageStatus = o.refused!.code;
				this.env.notice(`The model ${name} ${notReady(o.state) ? "is not ready" : "is unreachable"}: ${escapeControls(o.state)}. ${them} ${wait} until it answers; the other bots run.`, `model-down-${name}-${o.outage}`);
			}
		} else if (o.state === true && o.outage && o.outageStatus === undefined) {
			this.env.notice(`The model ${name} answers again; ${them} ${who.length === 1 ? "runs" : "run"} again.`, `model-up-${name}-${o.outage}`);
			o.outage = undefined;
		}
		this.env.log(o.state === true ? `EVENT model ${name} ok` : `WARN model ${name} ${notReady(o.state) ? "not ready" : "unreachable"}: ${why}; its personas wait`);
		this.env.emit("model.changed", null, null, { ok: o.state === true, error: why ?? null, model: name });
		this.env.kick();
	}

	/**
	 * Probes the model now and schedules the next probe; a change kicks the dispatcher. One probe runs at a time: a call while
	 * one is in flight gets one more right after it (what changed meanwhile is seen), shared by every caller that asked.
	 */
	probeNow(): Promise<void> {
		if (!(this.env.probe || this.env.probeOther) || this.env.closing()) return Promise.resolve();
		if (this.probing) {
			this.probeAgain ??= this.probing.then(
				() => this.probeAgainNow(),
				() => this.probeAgainNow(),
			);
			return this.probeAgain;
		}
		clearTimeout(this.timer);
		this.probing = this.probe1().finally(() => (this.probing = undefined));
		return this.probing;
	}

	private probeAgainNow(): Promise<void> {
		this.probeAgain = undefined;
		return this.probeNow();
	}

	private schedule(ms: number): void {
		clearTimeout(this.timer);
		if (!this.env.closing()) this.timer = setTimeout(() => void this.probeNow().catch((err) => this.env.log(`ERROR model probe: ${(err as Error).stack ?? err}`)), ms).unref();
	}

	private async probe1(): Promise<void> {
		// The other models first: the default's state below decides the cadence, and theirs joins it.
		await this.probeOthers();
		if (!this.env.probe) return this.schedule(this.othersDown() ? PROBE_DOWN_MS : PROBE_UP_MS);
		let why: string | undefined;
		try {
			why = await this.env.probe();
		} catch (err) {
			why = (err as Error).message;
		}
		// A public model list answers while every run is refused: a 401 holds until the key changes, a 402 for half an hour.
		if (why === undefined && this.refused) {
			why = this.stillRefused(this.refused);
			if (why === undefined) this.refused = undefined;
		}
		this.setDefault(why);
		this.schedule(this.state === true && !this.othersDown() ? PROBE_UP_MS : PROBE_DOWN_MS);
	}

	/** The default model answers (why undefined) or not: the outage's notices, a log line and a kick on a change. */
	private setDefault(why: string | undefined): void {
		const was = this.state;
		this.state = why === undefined ? true : why;
		const refusing = this.refused !== undefined && this.state === this.refused.why;
		const quiet = refusing && this.refused?.quiet === true;
		if (typeof this.state === "string" && typeof was !== "string" && !quiet) {
			// An outage a refusal opened stays open until a run succeeds. A different cause that begins after the refusal was lifted (the server
			// unreachable, or a 402 after a 401) is a new outage with its own id, or its notice would be dropped as the old one's.
			if (this.outageRefusal && !(refusing && (this.outageStatus === undefined || this.outageStatus === this.refused!.code))) {
				this.outage = undefined;
				this.outageRefusal = false;
				this.outageStatus = undefined;
			}
		}
		if (refusing && !quiet) {
			this.outageRefusal = true;
			this.outageStatus ??= this.refused!.code;
		}
		if (typeof this.state === "string" && typeof was !== "string" && !quiet) {
			// One notice per outage, as the daemon sent for opencode; the id is the outage's. An outage a restart left in its file
			// keeps its id, so its notice is not sent twice; the file is written first, so a crash before the notice sends it next start.
			this.outage ??= ulid(this.env.now());
			this.saveOutage(this.outage);
			if (this.env.noModel) this.env.notice("No model is configured yet, so runs wait and nothing is lost. Choose one in Settings, Model, then Apply and restart.", `model-none-${this.outage}`);
			else if (refusing && (this.refused?.code === 401 || this.refused?.code === 402)) this.env.notice(this.refused.code === 402 ? "The model's server refused the account (402), so runs wait. Add credit; the next run checks again in 30 minutes." : "The model's server refused the key (401), so runs wait. Fix the key file or the account, then restart bots.", `model-down-${this.outage}`);
			else if (notReady(this.state)) this.env.notice(`The model is not ready: ${escapeControls(this.state)}. Runs wait until it is.`, `model-down-${this.outage}`);
			else this.env.notice(`The model is unreachable: ${escapeControls(this.state)}. Runs wait until it answers again.`, `model-down-${this.outage}`);
		} else if (this.state === true && was !== true && this.outage && !this.outageRefusal) {
			// Also on the first probe after a start: the model came back while bots was down, and that outage's notice still waits for this one.
			// A house's first model is not one that came back: the notice that asked for it is done, and there is nothing more to say.
			if (!this.env.settled(`model-none-${this.outage}`)) this.env.notice("The model answers again; runs start again.", `model-up-${this.outage}`);
			this.outage = undefined;
			this.saveOutage(undefined);
		}
		if (was !== this.state) {
			this.env.log(this.state === true ? "EVENT model ok" : this.env.noModel ? `WARN ${why}; runs wait` : typeof this.state === "string" && notReady(this.state) ? `WARN model not ready: ${why}; runs wait` : `WARN model unreachable: ${why}; runs wait`);
			this.env.emit("model.changed", null, null, { ok: this.state === true, error: why ?? null });
			this.env.kick();
		}
	}

	/** Some model other than the default that a persona runs on does not answer now. */
	private othersDown(): boolean {
		return [...this.others.values()].some((o) => o.state !== true);
	}

	/**
	 * A run ended on `model` (undefined: the default), started with `key`; `failure` says why it failed (src/failure.ts). One of the server's or
	 * the network's holds that model: another model's holds its personas only, the default's every run, until the probe finds it lifted. A run
	 * that succeeded after such an outage ends it. A model error asks for a probe now.
	 */
	runEnded(model: string | undefined, key: string | undefined, failure: Failure | undefined, succeeded: boolean, outcome: string, at: number): void {
		const other = model !== undefined && model !== this.env.defaultName ? model : undefined;
		const name = other ?? this.env.defaultName;
		if (succeeded) {
			this.holds.delete(name);
			this.answered.set(name, at);
		}
		if (failure?.class === "infra" && failure.cause) {
			if (other) {
				const o = this.others.get(other) ?? { state: undefined };
				this.others.set(other, o);
				o.refused = this.holdFor(other, failure, key, at, o.refused);
				this.setOther(other, o, o.refused.why);
			} else {
				this.refused = this.holdFor(name, failure, key, at, this.refused);
				// Now, not at the probe's answer: what this run leaves in the queue must not start against the same failure.
				if (this.env.probe) this.setDefault(this.refused.why);
			}
		} else if (succeeded && this.outageRefusal && !other) this.endRefusalOutage();
		else if (succeeded && other) this.endOtherRefusalOutage(other);
		if (outcome === "model_error" || outcome === "no_model") void this.probeNow();
	}

	/** A run succeeded after an outage that was a refusal: now the owner hears the model answers. */
	private endRefusalOutage(): void {
		if (this.outage) this.env.notice("The model answers again; runs start again.", `model-up-${this.outage}`);
		this.outage = undefined;
		this.outageRefusal = false;
		this.outageStatus = undefined;
		this.saveOutage(undefined);
	}

	/** A run on another model succeeded after an outage that was a refusal of it: now the owner hears it answers. */
	private endOtherRefusalOutage(name: string): void {
		const o = this.others.get(name);
		if (!o?.outage || o.outageStatus === undefined) return;
		const who = [...this.env.personas()].filter((p) => p.model === name).map((p) => this.env.name(p.id));
		this.env.notice(`The model ${name} answers again; ${who.length ? who.join(", ") : "Its bots"} ${who.length === 1 ? "runs" : "run"} again.`, `model-up-${name}-${o.outage}`);
		o.outage = undefined;
		o.outageStatus = undefined;
	}

	/** The reason runs wait while a refusal of the default is held that a probe would still hold, else undefined. */
	heldRefusal(): string | undefined {
		return this.refused ? this.stillRefused(this.refused) : undefined;
	}

	/** A run started with this key: it is cut from what is saved, told or shown for the rest of the process. */
	keyUsed(key: string | undefined): void {
		if (key && key.length >= 8) this.keysSeen.add(key);
	}

	/** Cuts the models' keys (each one now, and any a run here started with) from a text that is saved, told or shown. */
	scrubKeys(text: string, ...also: (string | undefined)[]): string {
		for (const k of [this.env.keyNow(), ...[...this.env.names()].map((n) => this.env.keyNow(n)), ...also, ...this.keysSeen]) text = redact(text, k);
		return text;
	}

	private outageFile(): string {
		return path.join(this.env.house.runsDir(), "model-outage.json");
	}

	/** The outage a restart left open: its id, or undefined (no file, or one this code did not write). */
	private readOutage(): string | undefined {
		try {
			const f = JSON.parse(fs.readFileSync(this.outageFile(), "utf8")) as { id?: unknown; refused?: unknown; status?: unknown };
			const id = f.id;
			if (typeof id === "string" && TOKEN.test(id)) {
				this.outageRefusal = f.refused === true;
				this.outageStatus = this.outageRefusal && typeof f.status === "number" ? f.status : undefined;
				return id;
			}
			this.env.log(`WARN ${this.outageFile()} holds no outage id; ignored`);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.env.log(`WARN reading ${this.outageFile()}: ${(err as Error).name}; ignored`);
		}
		return undefined;
	}

	/** Keeps the open outage's id (or removes it, once the model is up). A failure only logs: the notices then work as before, from memory. */
	private saveOutage(id: string | undefined): void {
		try {
			if (id) writeAtomic(this.outageFile(), JSON.stringify(this.outageRefusal ? { id, refused: true, ...(this.outageStatus !== undefined ? { status: this.outageStatus } : {}) } : { id }));
			else fs.rmSync(this.outageFile(), { force: true });
		} catch (err) {
			this.env.log(`WARN ${id ? "writing" : "removing"} ${this.outageFile()}: ${(err as Error).message}`);
		}
	}
}
