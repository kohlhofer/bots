// Apple's `container` CLI as the browser (src/browser.ts), the container shell (src/shell-container.ts) and the workspace
// (src/workspace.ts) call it: finding the program, one call under a time limit, the probe of whether it is ready, the list of
// containers, the removal of one of ours, the reap of a killed runtime's containers and the sweep of its socket folders. Each of
// the three holds one ContainerCli of its own; what it says in the log is named by `what`.
//
// Everything the CLI prints is read as untrusted: a list in a shape this code does not read is logged and nothing is touched on a guess.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { escapeControls, isObj } from "./text.ts";

export const CLI_PATHS = ["/usr/local/bin/container", "/opt/homebrew/bin/container"];

/** `startable`: the tool is there and its system is only stopped, so bots can start it (`ContainerCli.startSystem`). */
export type Availability = { state: "ready" } | { state: "checking" } | { state: "not_ready"; why: string; startable?: true };

/** What the owner is told for each way the container is not ready. */
export type Sentences = { missing: string; stopped: string; image: string; mac: string; shape: string };

/** One container as `container ls -a --format json` shows it. */
export type Listed = { id: string; labels: Record<string, string>; state: string };

/** The labels and name a reap matches: `<label>=1`, this house's hash, another boot's id, and the name's prefix. */
export type Ours = { label: string; house: string; boot: string; prefix: string };

export type ContainerCliOptions = {
	/** The word the log lines carry: "browser", "shell", "workspace". */
	what: string;
	/** The owner's sentences for a probe that finds the container not ready. */
	sentences: Sentences;
	/** The digest of the image a probe looks for. */
	image: string;
	/** Where to look for the CLI, in order; none means no container. */
	cli?: string[];
	/** `<os>-<arch>` of this machine, as process.platform and process.arch. */
	platform?: string;
	/** The bound of each CLI call of a probe and of the close ladder. Default 5 s. */
	stepMs?: number;
	log?: (line: string) => void;
};

const PROBE_MS = 60_000;
/** How long `container system start` may take before bots gives up on it. */
const START_SYSTEM_MS = 45_000;
/** The bound of a reap, and of its one list. */
const REAP_MS = 10_000;
/** The most socket folders one sweep removes: the sweep is synchronous and runs before the harness resumes. */
const SWEEP_LIMIT = 200;
/** The PATH a CLI call and a container's start run with: /usr/local/bin is not on the runtime's PATH under launchd. */
export const CLI_ENV = () => ({ HOME: process.env.HOME ?? "/", PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" });

/** Text of the guest or a failed call as it goes into a log line: hidden characters escaped and every newline a space. */
/** Why a connection was refused, in a footer's words: the egress's reasons, and the container shell's host filter's. */
export const REASONS: Record<string, string> = { address: "not a public address", port: "a port other than 443", http: "plain http", busy: "too many connections opening at once", host: "not one of the hosts listed for this persona", head: "no complete request head in time" };

/** A real path, or the path resolved when it cannot be read. */
export const realOr = (p: string): string => {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return path.resolve(p);
	}
};

export const flat = (t: string): string => escapeControls(t).replace(/[\r\n]+/g, " ");

/**
 * Polls every 20 ms until `ready()` is true (resolves) or `failed()` gives an error (rejects with it), and rejects with `late()` after
 * `ms`. Both timers end whichever way it settles.
 */
export function waitUntil(ready: () => boolean, failed: () => Error | undefined, ms: number, late: () => Error): Promise<void> {
	return new Promise((resolve, reject) => {
		const end = () => (clearTimeout(timer), clearInterval(poll));
		const timer = setTimeout(() => (end(), reject(late())), Math.max(0, ms));
		const poll = setInterval(() => {
			if (ready()) (end(), resolve());
			else {
				const err = failed();
				if (err) (end(), reject(err));
			}
		}, 20);
	});
}

export class ContainerCli {
	private opts: ContainerCliOptions;
	private cached?: { at: number; value: Availability };
	private probing?: Promise<Availability>;
	private log: (line: string) => void;

	constructor(opts: ContainerCliOptions) {
		this.opts = opts;
		this.log = opts.log ?? (() => {});
	}

	private get step() {
		return this.opts.stepMs ?? 5000;
	}

	/** Apple's container runs on an Apple-silicon Mac only: elsewhere no program is looked for. */
	get supported(): boolean {
		return (this.opts.platform ?? `${process.platform}-${process.arch}`) === "darwin-arm64";
	}

	/** The CLI's absolute path, or undefined. Looked up by path: /usr/local/bin is not on the runtime's PATH under launchd. */
	cliPath(): string | undefined {
		return (this.opts.cli ?? CLI_PATHS).find((p) => {
			try {
				fs.accessSync(p, fs.constants.X_OK);
				return true;
			} catch {
				return false;
			}
		});
	}

	/** One CLI call under its own time limit, from a minimal environment. Resolves, never rejects. */
	run(args: string[], ms = this.step): Promise<{ ok: boolean; out: string }> {
		const bin = this.cliPath();
		if (!bin) return Promise.resolve({ ok: false, out: "" });
		return new Promise((resolve) => {
			execFile(bin, args, { timeout: ms, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024, env: CLI_ENV() }, (err, stdout) => resolve({ ok: !err, out: String(stdout) }));
		});
	}

	// ---- availability ----

	/** What the last probe found: "checking" before the first, and a stale answer starts a new probe in the background. Never waits. */
	availability(): Availability {
		if (!this.cached || Date.now() - this.cached.at > PROBE_MS) void this.probe();
		return this.cached?.value ?? { state: "checking" };
	}

	/** Probes (at most once a minute, the answer cached) and returns the state. A caller that asks while a probe runs waits for it. */
	probe(force = false): Promise<Availability> {
		if (!force && this.cached && Date.now() - this.cached.at <= PROBE_MS) return Promise.resolve(this.cached.value);
		this.probing ??= this.check().then((value) => {
			this.cached = { at: Date.now(), value };
			this.probing = undefined;
			return value;
		});
		return this.probing;
	}

	/** The cached answer may no longer be true (a start failed): the next call probes again. */
	forget(): void {
		this.cached = undefined;
	}

	private async check(): Promise<Availability> {
		const S = this.opts.sentences;
		const no = (why: string): Availability => ({ state: "not_ready", why });
		if (!this.supported) return no(S.mac);
		if (!this.cliPath()) return no(S.missing);
		const status = await this.run(["system", "status"]);
		if (!status.ok || !/^status\s+running\b/m.test(status.out)) return { state: "not_ready", why: S.stopped, startable: true };
		const image = await this.imageState();
		if (image === "shape") return no(S.shape);
		if (image === "absent") return no(S.image);
		if ((await this.list()) === null) return no(S.shape);
		return { state: "ready" };
	}

	/**
	 * Starts the container system when its tool is there and it is stopped (after a reboot it may not come back by itself), then probes
	 * again. Never installs a kernel (`--disable-kernel-install`): a system never set up stays not ready, with its sentence. Never throws.
	 */
	async startSystem(): Promise<Availability> {
		const now = await this.probe(true);
		if (now.state !== "not_ready" || !now.startable) return now;
		const r = await this.run(["system", "start", "--disable-kernel-install", "--timeout", "30"], START_SYSTEM_MS);
		this.log(r.ok ? "EVENT container system started by bots" : `WARN container system did not start: ${flat(r.out.trim().slice(-200)) || "no answer"}`);
		return this.probe(true);
	}

	/** Whether the pinned image is in the store; "shape" when the CLI's list is not what this code reads. */
	async imageState(): Promise<"present" | "absent" | "shape"> {
		const r = await this.run(["image", "ls", "--format", "json"]);
		if (!r.ok) return "absent";
		try {
			const list: unknown = JSON.parse(r.out);
			if (!Array.isArray(list) || !list.every((i) => isObj(i) && isObj(i.configuration) && isObj(i.configuration.descriptor) && typeof i.configuration.descriptor.digest === "string")) return this.shapeChanged("image ls") === null ? "shape" : "absent";
			return (list as { configuration: { descriptor: { digest: string } } }[]).some((i) => i.configuration.descriptor.digest === this.opts.image) ? "present" : "absent";
		} catch {
			return this.shapeChanged("image ls") === null ? "shape" : "absent";
		}
	}

	// ---- containers ----

	/** The containers on this Mac as the CLI lists them. Undefined when the CLI cannot say, null (with a WARN) when its answer is not the shape this code reads. */
	async list(ms = this.step): Promise<Listed[] | undefined | null> {
		const r = await this.run(["ls", "-a", "--format", "json"], ms);
		if (!r.ok) return undefined;
		try {
			const list: unknown = JSON.parse(r.out);
			if (!Array.isArray(list) || !list.every((c) => isObj(c) && isObj(c.configuration) && typeof c.configuration.id === "string")) return this.shapeChanged("ls");
			return (list as { configuration: { id: string; labels?: Record<string, string> }; status?: { state?: string } }[]).map((c) => ({ id: c.configuration.id, labels: isObj(c.configuration.labels) ? (c.configuration.labels as Record<string, string>) : {}, state: String(c.status?.state ?? "") }));
		} catch {
			return this.shapeChanged("ls");
		}
	}

	private shapeChanged(what: string): null {
		this.log(`WARN ${this.opts.what}: \`container ${what}\` answered in a shape this code does not read; the container tool may have been updated`);
		return null;
	}

	/** The pids of a container's runtime helper: the one process that can end a container the CLI cannot. */
	private helpers(name: string): Promise<number[]> {
		return new Promise((resolve) => {
			execFile("/usr/bin/pgrep", ["-f", "--", `--uuid ${name}( |$)`], { timeout: this.step, killSignal: "SIGKILL" }, (_err, stdout) =>
				resolve(
					String(stdout)
						.split("\n")
						.map(Number)
						.filter((n) => Number.isInteger(n) && n > 1 && n !== process.pid),
				),
			);
		});
	}

	/**
	 * Removes one container of ours: `delete --force` (0.13 s measured; `stop` takes 5.4 s when the guest ignores SIGTERM), and
	 * when it is still listed (or cannot be listed) `kill` and delete again, then SIGKILL its runtime helper. Never throws.
	 */
	async remove(name: string): Promise<void> {
		try {
			await this.run(["delete", "--force", name]);
			let now = await this.list();
			if (!now || now.some((c) => c.id === name)) {
				await this.run(["kill", name]);
				await this.run(["delete", "--force", name]);
				now = await this.list();
			}
			if (!now || now.some((c) => c.id === name)) {
				for (const pid of await this.helpers(name))
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				this.log(`EVENT ${this.opts.what} ${name} removed by killing its runtime helper`);
			}
		} catch (err) {
			this.log(`WARN ${this.opts.what} remove ${name}: ${flat((err as Error).message)}`);
		}
	}

	/**
	 * Before the harness resumes: the containers of `ours` left by another boot are removed, in 10 s at most. Only a container carrying
	 * `<label>=1`, this house's hash and another boot's id, whose name starts with the prefix, is touched. Skipped off an Apple-silicon
	 * Mac and when the CLI is absent. Returns how many were removed.
	 */
	async reap(ours: Ours): Promise<number> {
		if (!this.supported || !this.cliPath()) return 0;
		let n = 0;
		const work = (async () => {
			// A shape this code cannot read is logged by list(); nothing is touched on a guess.
			for (const c of (await this.list(REAP_MS)) ?? []) {
				if (c.labels[ours.label] !== "1" || c.labels["bots.house"] !== ours.house || !c.labels["bots.boot"] || c.labels["bots.boot"] === ours.boot || !c.id.startsWith(ours.prefix)) continue;
				await this.remove(c.id);
				n++;
			}
		})();
		let timer: NodeJS.Timeout | undefined;
		await Promise.race([work.catch(() => {}), new Promise<void>((r) => (timer = setTimeout(r, REAP_MS)))]);
		clearTimeout(timer);
		if (n) this.log(`EVENT removed ${n} ${this.opts.what} containers left by the last process`);
		return n;
	}
}

/**
 * The socket folders a killed runtime left in `tmp`: real folders (never a link) whose name starts with `prefix`, untouched for
 * `olderThanMs`, and not one of `keep`. At most SWEEP_LIMIT; an unreadable entry or folder is skipped. Returns how many were removed.
 */
export function sweepDirs(tmp: string, prefix: string, opts: { olderThanMs?: number; keep?: Set<string>; now?: number } = {}): number {
	const now = opts.now ?? Date.now();
	let n = 0;
	let names: string[];
	try {
		names = fs.readdirSync(tmp);
	} catch {
		return 0;
	}
	for (const name of names) {
		if (n >= SWEEP_LIMIT) break;
		if (!name.startsWith(prefix)) continue;
		const p = path.join(tmp, name);
		if (opts.keep?.has(p)) continue;
		try {
			const st = fs.lstatSync(p);
			if (!st.isDirectory() || (opts.olderThanMs !== undefined && now - st.mtimeMs < opts.olderThanMs)) continue;
			fs.rmSync(p, { recursive: true, force: true });
			n++;
		} catch {}
	}
	return n;
}
