// A persona's workspace (bots.runs_on: workspace, src/persona.ts): one Apple `container` VM that lives across its commands, with a
// volume of its own that outlives the VM. The container shell (src/shell-container.ts) starts a VM per command and keeps nothing; a
// workspace keeps what a command left on /ws (a clone, node_modules, a venv, a build) for the next command and the next run, so long
// work on a repository can go on across many commands.
//
// What persists is the volume `bots-ws-<house hash>-<persona>` (ext4, its size the cap: measured, a write past it fails with no space,
// while the VM's own root grows the Mac's disk without a bound, so the root is read-only and everything a command may write is the
// volume, the tmpfs /tmp and work/). The VM itself is disposable: it is started at a persona's first command, removed after IDLE_MS
// with none running, at the runtime's close, and, left by a killed runtime, at the next start; the volume is never removed by any of
// those. A fresh volume is root's: one short container with only CAP_CHOWN gives /ws to the owner's uid, and every command runs as that uid.
//
// The guest (src/ws-guest.js) is the VM's one process. It opens ONE connection on the socket the runtime listens on, for the VM's
// whole life (the relay for a mounted socket breaks with several open, and a listener made again at the same path is not reached by a
// running VM: both measured), and carries every command over it (HTTP/2, src/browser-mux.ts): the host sends each command on the
// control stream with a slot; the guest opens `/x/<slot>` for its output and exit, and its connections come as `/p/<slot>` (to the
// egress) and `/c/<slot>` (to the connection proxy), so each is judged by the command that made it: its run's taint and hosts, its
// connections, its run's byte budget. The proxy filter, the egress and the connection legs are the container shell's own.
//
// Containers are named bots-ws-<ulid> and labelled bots.workspace=1, bots.house, bots.boot and bots.persona; nothing else is touched.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net, { type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { FIRST_BYTE_MS, IMAGE_DIGEST, LEG_SLACK, MAX_GUEST_CONNECTIONS, MAX_PROXIED, START_MS } from "./browser.ts";
import { CLI_ENV, ContainerCli, flat, realOr, sweepDirs, waitUntil } from "./container-cli.ts";
import { serveGuest } from "./browser-mux.ts";
import { ulid, type House } from "./house.ts";
import { killTree } from "./sandbox.ts";
import { Control, gitConfig, gitIdentity, guestSecrets, maskSecrets, mountArgs, notRun, SENTENCES, SHELL_IMAGE, type Leg, type RunOptions, type ShellBoxes } from "./shell-container.ts";
import type { ShellSpec } from "./shell-box.ts";
import { SLOTS, WORKSPACE_DEFAULTS } from "./workspace-limits.ts";
import { TOOLS_GUEST } from "./ws-tools.ts";

export { SLOTS, WORKSPACE_DEFAULTS };
import type { Capability } from "./connection-proxy.ts";
import { MAX_CAPTURE, type ConnectionLink, type ShellResult } from "./tools/shell.ts";

/** The account's own home (not $HOME); $HOME where the account has no entry to read (a uid with no passwd line, as in a container). */
const accountHome = () => {
	try {
		return os.userInfo().homedir;
	} catch {
		return os.homedir();
	}
};

export const WS_LABEL = "bots.workspace";
export const WS_PREFIX = "bots-ws-";
export const WS_SOCKET_PREFIX = "bw-";
/** Where the volume is in the guest, and so where a command starts. */
export const GUEST_ROOT = "/ws";
export const TMPFS_MB = 1024;
/** The first proxy port of the guest's slots (slot n listens on base + n), and the first of the connection proxy's legs. */
const PROXY_BASE = 3128;
const CONN_BASE = 3200;
const CHOWN_MS = 60_000;
/** How long a slot waits for the guest to say it is free before it is given again anyway. */
const FREE_MS = 10_000;
const MAX_CONTROL_LINE = 256;

/** What the guest reads; the volume and the owner's ids are given by the host. */
let guestText: string | undefined;
const wsGuest = () => (guestText ??= fs.readFileSync(new URL("./ws-guest.js", import.meta.url), "utf8"));

export type WorkspaceOptions = {
	/** Defaults: WORKSPACE_DEFAULTS. */
	cpus?: number;
	memoryMb?: number;
	diskGb?: number;
	idleMs?: number;
	/** The guest's path for the volume (a test runs the guest on the host and moves it). */
	guestRoot?: string;
	/** The guest's first proxy and connection ports (a test moves them). */
	proxyBase?: number;
	connBase?: number;
	/** The owner's settings for a persona's workspace (src/workspace-settings.ts), over the numbers above. */
	settings?: (persona: string) => { cpus: number; memory_gb: number; disk_gb: number; idle_hours: number; registries: boolean; web?: boolean };
	/** The hosts a narrowed command still reaches when the persona's settings keep registries (REGISTRY_HOSTS). */
	registryHosts?: readonly string[];
	/** Where the container tool keeps volumes (default its Application Support folder): their files' space on disk is read there. */
	volumesDir?: string;
	/** The folder of the installers every workspace is shown read-only at TOOLS_GUEST (src/ws-tools.ts), fetched at a start when missing; undefined: none. */
	tools?: () => Promise<string | undefined>;
};

/** What a workspace command may ask beyond the container shell's: its output to a file in the guest instead of back (a background job), and a call when it has started. */
export type WsRunOptions = RunOptions & { log?: string; onStart?: () => void };

type Cmd = Leg & {
	slot: number;
	control?: Control;
	got?: () => void;
	upstream?: string;
	proxied: number;
	closed: boolean;
	/** The slot is given again only when the guest says it is free (`{free: slot}` on the control stream), or after FREE_MS. */
	freed?: NodeJS.Timeout;
	/** The guest said the slot is free before the host was done with the command. */
	guestFree?: boolean;
	/** Adds what its egress carried to its run's count (once). */
	settle: () => void;
};

type Ws = {
	persona: string;
	name: string;
	volume: string;
	dir: string;
	server: net.Server;
	inner: net.Server;
	innerPath: string;
	conns: Set<Socket>;
	mux?: { close(): void };
	cdp?: Socket;
	child?: ChildProcess;
	slots: (Cmd | undefined)[];
	/** Slots a command has taken and not yet filled (it is still reading its connections): taken as much as a filled one. */
	claimed: Set<number>;
	/** Set by `idleCheck` alone: armed while the VM is up and no slot is taken or claimed. */
	idle?: NodeJS.Timeout;
	closed: boolean;
	failed?: Error;
	tearing?: Promise<void>;
	/** Ports of the guest the owner approved, each served on a loopback port of this Mac while the VM runs. */
	shares: Map<number, { server: net.Server; hostPort: number; since: string; macs: Set<Socket> }>;
	/** The Mac side of each connection being carried into the guest (`/d/<n>`), by n; taken until its leg closes. */
	dials: (Socket | true | undefined)[];
	/** Connections to a shared port waiting for a free n, oldest first (at most DIAL_QUEUE). */
	dialQueue: { port: number; mac: Socket }[];
};

/** Connections into a workspace's shared ports at once. */
export const DIALS = 32;
const DIAL_MS = 10_000;
const DIAL_QUEUE = 256;

/** The hosts a narrowed workspace command reaches: its own list and, when the owner keeps them, the registries. Undefined (not narrowed) stays undefined. */
export function narrowedHosts(hosts: string[] | undefined, registries: boolean, list: readonly string[]): string[] | undefined {
	return hosts && registries ? [...new Set([...hosts, ...list])] : hosts;
}

const refused = (why: string) => Object.assign(new Error(why), { name: "Refused" });
/** A refusal that makes a port card stale (src/port-card.ts): the workspace it was asked for is gone. */
export const staleRefusal = (why: string) => Object.assign(refused(why), { stale: true });

export class Workspaces {
	private boxes: ShellBoxes;
	/** The container CLI: volumes, removal and the reap. Its probe is the container shell's (`boxes.probe`). */
	private cli: ContainerCli;
	private opts: WorkspaceOptions;
	private live = new Map<string, Ws>();
	private starting = new Map<string, Promise<Ws>>();
	private log: (line: string) => void;

	constructor(boxes: ShellBoxes, opts: WorkspaceOptions = {}) {
		this.boxes = boxes;
		this.opts = opts;
		this.log = boxes.options.log ?? (() => {});
		const o = boxes.options;
		this.cli = new ContainerCli({ what: "workspace", sentences: SENTENCES, image: IMAGE_DIGEST, cli: o.cli, platform: o.platform, stepMs: o.stepMs, log: this.log });
	}

	private get root() {
		return this.opts.guestRoot ?? GUEST_ROOT;
	}
	private get tmp() {
		return this.boxes.options.guestTmp ?? "/tmp";
	}

	/** What a persona's workspace may use: the owner's settings, else this object's options, else the defaults. */
	private limits(persona: string): { cpus: number; memoryMb: number; diskGb: number; idleMs: number; registries: boolean; web: boolean } {
		const s = this.opts.settings?.(persona);
		return {
			cpus: s?.cpus ?? this.opts.cpus ?? WORKSPACE_DEFAULTS.cpus,
			memoryMb: s ? s.memory_gb * 1024 : (this.opts.memoryMb ?? WORKSPACE_DEFAULTS.memoryMb),
			diskGb: s?.disk_gb ?? this.opts.diskGb ?? WORKSPACE_DEFAULTS.diskGb,
			idleMs: s ? s.idle_hours * 3_600_000 : (this.opts.idleMs ?? WORKSPACE_DEFAULTS.idleMs),
			registries: s?.registries ?? true,
			web: s?.web ?? true,
		};
	}

	/**
	 * Whether the persona's volume exists, its size and the space its file takes on this Mac's disk, read from the container tool's
	 * folder without calling it (a request never waits on the CLI). Undefined numbers when the file is not where it is expected.
	 */
	volumeInfo(persona: string): { exists: boolean; size_gb?: number; used_bytes?: number } {
		// The account's own home, not $HOME: the container system keeps its volumes there whatever this process was started with.
		const dir = this.opts.volumesDir ?? path.join(accountHome(), "Library", "Application Support", "com.apple.container", "volumes");
		try {
			const st = fs.statSync(path.join(dir, this.volumeName(persona), "volume.img"));
			return { exists: true, size_gb: Math.round(st.size / 1024 ** 3), used_bytes: st.blocks * 512 };
		} catch {
			return { exists: false };
		}
	}

	/** The volume of a persona's workspace in this house. */
	volumeName(persona: string): string {
		return `${WS_PREFIX}${this.boxes.house}-${persona}`;
	}

	/** The guest's path of the volume, where a command starts. */
	get guestRoot(): string {
		return this.root;
	}

	/** Whether a persona's workspace VM is running now: true until a stopped one is removed. */
	running(persona: string): boolean {
		return this.live.has(persona);
	}

	/**
	 * One command in the persona's workspace; the shape of `runShell`. Never throws. The workspace is started when it is not running;
	 * a command waits for its own output stream, then for its exit, its timeout or the abort, which cuts the stream and so kills it.
	 */
	async run(house: House, persona: string, spec: ShellSpec | undefined, command: string, ms: number, signal?: AbortSignal, link?: ConnectionLink, opts: WsRunOptions = {}): Promise<ShellResult> {
		let cmd: Cmd | undefined;
		let ws: Ws | undefined;
		/** The slot claimed and not yet filled: released in `finally` on any way out before `ws.slots[slot]` is written. */
		let claim: number | undefined;
		let settle: (() => void) | undefined;
		let cap: Capability | undefined;
		let timer: NodeJS.Timeout | undefined;
		let onAbort: (() => void) | undefined;
		const usable: string[] = [];
		const secrets = guestSecrets(spec, house.owner.name);
		const mask = (t: string) => {
			let out = maskSecrets(secrets.values, t);
			for (const n of usable) out = link!.broker.redact(n, out);
			return cap ? out.split(cap.token).join("[secret connections]") : out;
		};
		const ABORTED = Symbol("aborted");
		let offGone: (() => void) | undefined;
		const gone = new Promise<never>((_, reject) => {
			if (!signal) return;
			const f = () => reject(ABORTED);
			signal.addEventListener("abort", f, { once: true });
			offGone = () => signal.removeEventListener("abort", f);
		});
		gone.catch(() => {});
		try {
			if (signal?.aborted) return { stdout: "", stderr: "", exit_code: null, timed_out: false };
			const state = await Promise.race([this.boxes.probe(), gone]);
			if (state.state !== "ready") return notRun(`the workspace's container is not ready on this Mac; do not retry. Tell ${house.owner.id} with bots_ask; what ${house.owner.name} has to do: ${state.state === "not_ready" ? state.why : "the container tool is still being checked"}`);
			ws = await Promise.race([this.ensure(house, persona), gone]);
			// Claimed in the same tick it is found: another command (a scheduled job, a background job's tail) cannot pick it while this one awaits.
			const slot = ws.slots.findIndex((s, i) => !s && !ws!.claimed.has(i));
			if (slot < 0) return notRun(`${SLOTS} commands are already running in this workspace; wait for one to end.`);
			claim = slot;
			ws.claimed.add(slot);
			this.idleCheck(ws);
			// The connections it was given: each one's credential is read now, so a missing one is said and the rest are masked.
			const unusable: string[] = [];
			for (const name of spec?.connections ?? []) {
				try {
					if (!link) throw new Error("connections are not set up");
					await link.broker.prepare(name);
					usable.push(name);
				} catch (err) {
					unusable.push(`connection ${name} is not usable: ${link ? link.broker.redact(name, (err as Error).message) : (err as Error).message}.`);
				}
			}
			const upstream = usable.length && link ? await link.proxy.start() : undefined;
			if (ws.closed) throw refused("the workspace stopped before the command started.");
			const budget = this.boxes.runEgress(opts.run);
			settle = budget.settle;
			const left = budget.left;
			// As in the container shell: a command given connections, or of a tainted or browsed run, reaches only the persona's listed hosts;
			// and, unless the owner turned them off, the package registries, which carry nothing out that their sender reads back.
			// And when the owner turned the open web off for this workspace, every command is held so, tainted or not.
			const lim = this.limits(persona);
			const hosts = narrowedHosts(opts.hosts ?? (upstream || secrets.values.length || !lim.web ? [...(spec?.hosts ?? [])] : undefined), lim.registries, this.opts.registryHosts ?? []);
			const c: Cmd = {
				slot,
				egress: budget.egress,
				settle: budget.settle,
				own: new Map(),
				conns: new Set(),
				proxied: 0,
				closed: false,
				exhausted: left <= 0,
				...(left > 0 ? (hosts ? { hosts } : {}) : { hosts: [] }),
				...(upstream ? { upstream } : {}),
			};
			cmd = c;
			ws.slots[slot] = c;
			ws.claimed.delete(slot);
			claim = undefined;
			const env = this.env(spec, slot);
			for (const [name, value] of secrets.values) env[name] = value;
			const folder = `${this.tmp}/.bots/${slot}`;
			const files: Record<string, string> = {};
			env.GIT_CONFIG_GLOBAL = `${folder}/gitconfig`;
			if (upstream && link) {
				cap = link.proxy.mint({ persona, connections: usable, ...(link.run ? { run: link.run } : {}) });
				files["connections-token"] = cap.token;
				files["connections-curlrc"] = `user = "bots:${cap.token}"\n`;
				files["connections-netrc"] = `machine 127.0.0.1 login bots password ${cap.token}\n`;
				env.CONNECTIONS_TOKEN_FILE = `${folder}/connections-token`;
				env.CONNECTIONS_CURLRC = `${folder}/connections-curlrc`;
				env.CONNECTIONS_NETRC = `${folder}/connections-netrc`;
				env.CONNECTIONS_URL = `http://127.0.0.1:${(this.opts.connBase ?? CONN_BASE) + slot}`;
			}
			files.gitconfig = gitConfig(gitIdentity(this.boxes.options.home ?? os.homedir()), upstream && link ? { url: env.CONNECTIONS_URL, rewrites: usable.flatMap((n): [string, string][] => { const d = link.broker.get(n); return d?.type === "api" ? [[n, d.base_url]] : []; }) } : undefined);
			const opened = new Promise<void>((resolve, reject) => {
				c.got = resolve;
				const t = setTimeout(() => reject(refused("the workspace did not start the command in time.")), this.boxes.options.startMs ?? START_MS);
				t.unref();
			});
			opened.catch(() => {});
			ws.cdp!.write(`${JSON.stringify({ run: { slot, command, cwd: this.root, env, files, ...(opts.log ? { log: opts.log } : {}) } })}\n`);
			await Promise.race([opened, gone]);
			opts.onStart?.();
			const control = c.control!;
			let killed: "timeout" | "abort" | undefined;
			const stop = new Promise<undefined>((resolve) => {
				timer = setTimeout(() => ((killed = "timeout"), resolve(undefined)), ms);
				onAbort = () => ((killed = "abort"), resolve(undefined));
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
			});
			const outcome = await Promise.race([control.done, stop]);
			const lines = this.boxes.footer(c, this.boxes.refusals(c));
			c.settle();
			const notes = [...unusable, ...secrets.missing].map((m) => `[sandbox] The ${m}`);
			if (!outcome) {
				const part = control.partial();
				const cut = [part.dropped.stdout ? `[container] stdout was cut at ${MAX_CAPTURE / 1024 / 1024} MB; ${part.dropped.stdout} more bytes were dropped.` : "", part.dropped.stderr ? `[container] stderr was cut at ${MAX_CAPTURE / 1024 / 1024} MB; ${part.dropped.stderr} more bytes were dropped.` : ""];
				return { stdout: mask(part.stdout.toString("utf8").trim()), stderr: mask([part.stderr.toString("utf8").trim(), ...notes, ...cut, ...lines].filter(Boolean).join("\n")), exit_code: null, timed_out: killed === "timeout" };
			}
			if (outcome.error !== undefined) {
				const n = notRun(outcome.error);
				return { ...n, stderr: mask(n.stderr) };
			}
			let code: number | null = null;
			if (outcome.exit) code = outcome.exit.code ?? (outcome.exit.signal ? 128 + (os.constants.signals[outcome.exit.signal as keyof typeof os.constants.signals] ?? 0) : null);
			const more = [
				...notes,
				outcome.end === "closed" && !outcome.exit ? "[container] The workspace ended while the command ran." : "",
				outcome.end === "violation" ? "[container] The workspace broke its link and was stopped." : "",
				outcome.dropped.stdout ? `[container] stdout was cut at ${MAX_CAPTURE / 1024 / 1024} MB; ${outcome.dropped.stdout} more bytes were dropped.` : "",
				outcome.dropped.stderr ? `[container] stderr was cut at ${MAX_CAPTURE / 1024 / 1024} MB; ${outcome.dropped.stderr} more bytes were dropped.` : "",
				...lines,
			].filter(Boolean);
			if (outcome.end === "violation" && ws) void this.teardown(ws);
			return { stdout: mask(outcome.stdout.toString("utf8").trim()), stderr: mask([outcome.stderr.toString("utf8").trim(), ...more].filter(Boolean).join("\n")), exit_code: code, timed_out: false };
		} catch (err) {
			if (err === ABORTED) return { stdout: "", stderr: "", exit_code: null, timed_out: false };
			return notRun(err instanceof Error && err.name === "Refused" ? err.message : "the workspace did not start.");
		} finally {
			if (cap?.served() && link) link.served = true;
			cap?.revoke();
			clearTimeout(timer);
			if (onAbort) signal?.removeEventListener("abort", onAbort);
			offGone?.();
			settle?.();
			if (cmd && ws) this.endCommand(ws, cmd);
			if (claim !== undefined && ws) (ws.claimed.delete(claim), this.idleCheck(ws));
		}
	}

	/** The command's end, in one synchronous block: its stream cut (the guest kills what is left of it), its legs and egress closed, its slot freed. */
	private endCommand(ws: Ws, c: Cmd): void {
		c.closed = true;
		try {
			c.control?.close();
			for (const s of c.conns) s.destroy();
			c.egress.close();
		} catch {}
		// The guest may still be ending it: the slot stays taken until the guest says it is free.
		if (c.guestFree) return this.free(ws, c.slot, c);
		c.freed = setTimeout(() => this.free(ws, c.slot, c), FREE_MS);
		c.freed.unref();
	}

	/** A slot the guest has freed (or that waited FREE_MS): given again, and the idle timer starts when none is taken. */
	private free(ws: Ws, slot: number, c?: Cmd): void {
		const cur = ws.slots[slot];
		if (!cur || (c && cur !== c)) return;
		if (!cur.closed) return void (cur.guestFree = true);
		clearTimeout(cur.freed);
		ws.slots[slot] = undefined;
		this.idleCheck(ws);
	}

	/**
	 * The idle timer, derived from the slots and nothing else: armed while the VM is up with no slot taken or claimed, cleared while
	 * one is. Called at every change of a slot and when a start is done, so a VM started for a shared port alone idles out too.
	 */
	private idleCheck(ws: Ws): void {
		const busy = ws.claimed.size > 0 || ws.slots.some(Boolean);
		if (ws.closed || busy) {
			if (ws.idle) (clearTimeout(ws.idle), (ws.idle = undefined));
			return;
		}
		if (ws.idle) return;
		const idleMs = this.limits(ws.persona).idleMs;
		ws.idle = setTimeout(() => {
			ws.idle = undefined;
			if (ws.closed || ws.claimed.size > 0 || ws.slots.some(Boolean)) return;
			this.log(`EVENT workspace ${ws.persona} idle for ${Math.round(idleMs / 60_000)} min; stopped (its volume stays)`);
			void this.teardown(ws);
		}, idleMs);
		ws.idle.unref();
	}

	/** The environment of a command in slot `slot`: the container shell's, with its home, caches and temp folder on the volume and the slot's own proxy. */
	private env(spec: ShellSpec | undefined, slot: number): Record<string, string> {
		const env = this.boxes.env(spec);
		const home = `${this.root}/home`;
		const proxy = `http://127.0.0.1:${(this.opts.proxyBase ?? PROXY_BASE) + slot}`;
		for (const k of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY"]) env[k] = proxy;
		env.HOME = home;
		// What a command installs comes first (npm -g and uv tools in ~/.local/bin, pixi's in ~/.pixi/bin), then the installers bots gives.
		env.PATH = `${home}/.local/bin:${home}/.pixi/bin:${TOOLS_GUEST}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
		env.NPM_CONFIG_PREFIX = `${home}/.local`;
		// Big builds outgrow the 1 GB tmpfs: their temp files go to the volume, which the cap bounds.
		env.TMPDIR = `${this.root}/.tmp`;
		return env;
	}

	// ---- the VM ----

	/** The running workspace of a persona, started when there is none. Concurrent first commands share one start. */
	private ensure(house: House, persona: string, make = true): Promise<Ws> {
		const ws = this.live.get(persona);
		if (ws && !ws.closed && ws.cdp) return Promise.resolve(ws);
		let p = this.starting.get(persona);
		if (!p) {
			// A VM still being removed is waited for, so two never hold the one volume.
			const removing = ws?.closed ? ws.tearing : undefined;
			p = (async () => (await removing, this.start(house, persona, make)))().finally(() => this.starting.delete(persona));
			this.starting.set(persona, p);
		}
		return p;
	}

	/** The volume exists, or is made (its size the cap) and given to the owner's uid; with `make` false a missing one is a stale refusal. Throws a Refused. */
	private async volume(persona: string, make = true): Promise<string> {
		const name = this.volumeName(persona);
		if ((await this.cli.run(["volume", "inspect", name])).ok) return name;
		if (!make) throw staleRefusal("its workspace's files are gone (deleted on Setup, or never made)");
		const size = `${this.limits(persona).diskGb}G`;
		const made = await this.cli.run(["volume", "create", "-s", size, "--label", `${WS_LABEL}=1`, "--label", `bots.house=${this.boxes.house}`, "--label", `bots.persona=${persona}`, name], 30_000);
		if (!made.ok) throw refused("the workspace's volume could not be made.");
		const { uid, gid } = ids();
		const chown = await this.cli.run(
			["run", "--rm", "--name", `${WS_PREFIX}init-${ulid().toLowerCase()}`, "--label", `${WS_LABEL}=1`, "--label", `bots.house=${this.boxes.house}`, "--label", `bots.boot=${this.boxes.boot}`, "--network", "none", "--no-dns", "--read-only", "--cap-drop", "ALL", "--cap-add", "CHOWN", "--progress", "none", "-v", `${name}:${GUEST_ROOT}`, SHELL_IMAGE, "chown", `${uid}:${gid}`, GUEST_ROOT],
			CHOWN_MS,
		);
		if (!chown.ok) {
			await this.cli.run(["volume", "rm", name]);
			throw refused("the workspace's volume could not be given to the owner.");
		}
		this.log(`EVENT workspace ${persona}: volume ${name} made (${size})`);
		return name;
	}

	private async start(house: House, persona: string, make = true): Promise<Ws> {
		const bin = this.cli.cliPath();
		if (!bin) throw refused(SENTENCES.missing);
		const volume = await this.volume(persona, make);
		const tools = await this.opts.tools?.().catch(() => undefined);
		const work = realOr(path.join(house.root, "work"));
		fs.mkdirSync(work, { recursive: true });
		const tmp = this.boxes.options.tmp ?? "/tmp";
		const dir = fs.mkdtempSync(path.join(tmp, `${WS_SOCKET_PREFIX}${this.boxes.house.slice(0, 8)}-`));
		fs.chmodSync(dir, 0o700);
		const sock = path.join(dir, "s.sock");
		if (Buffer.byteLength(sock) >= 100) {
			fs.rmSync(dir, { recursive: true, force: true });
			throw refused("the socket path is too long.");
		}
		const ws: Ws = { persona, name: `${WS_PREFIX}${ulid().toLowerCase()}`, volume, dir, server: net.createServer(), inner: net.createServer(), innerPath: path.join(dir, "i.sock"), conns: new Set(), slots: new Array(SLOTS).fill(undefined), claimed: new Set(), closed: false, shares: new Map(), dials: new Array(DIALS).fill(undefined), dialQueue: [] };
		this.live.set(persona, ws);
		try {
			ws.server.maxConnections = MAX_GUEST_CONNECTIONS;
			ws.server.on("connection", (c) => this.guestConnection(ws, c));
			ws.inner.maxConnections = MAX_PROXIED + 1 + SLOTS + DIALS + LEG_SLACK;
			ws.inner.on("connection", (c) => this.accept(ws, c));
			await new Promise<void>((resolve, reject) => (ws.inner.once("error", reject), ws.inner.listen(ws.innerPath, resolve)));
			await new Promise<void>((resolve, reject) => (ws.server.once("error", reject), ws.server.listen(sock, resolve)));
			fs.chmodSync(sock, 0o666);
			const { uid, gid } = ids();
			const lim = this.limits(persona);
			const memory = `${lim.memoryMb}M`;
			const args = [
				"run", "--rm", "--name", ws.name,
				"--label", `${WS_LABEL}=1`, "--label", `bots.house=${this.boxes.house}`, "--label", `bots.boot=${this.boxes.boot}`, "--label", `bots.persona=${persona}`,
				"--network", "none", "--no-dns", "--read-only", "--tmpfs", `/tmp:size=${TMPFS_MB}m`, "--cap-drop", "ALL", "--user", `${uid}:${gid}`, "-m", memory, "--cpus", String(lim.cpus), "--progress", "none",
				"-v", `${volume}:${GUEST_ROOT}`,
				...mountArgs({ path: work, rw: true }),
				...(tools ? ["--mount", `type=bind,source=${tools},target=${TOOLS_GUEST},readonly`] : []),
				"-v", `${sock}:/run/s.sock`,
				SHELL_IMAGE, "node", "-e", wsGuest(),
			];
			const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"], env: CLI_ENV() });
			ws.child = child;
			let err = "";
			child.stderr?.on("data", (d: Buffer) => (err = (err + d).slice(-2000)));
			child.once("error", () => {});
			child.once("exit", (code, signal) => {
				if (err.trim()) this.log(`EVENT workspace ${ws.name} guest: ${flat(err.trim().slice(-300))}`);
				if (!ws.cdp) ws.failed ??= refused("the workspace did not start.");
				if (!ws.closed) this.log(`WARN workspace ${persona}: its container exited (code ${code ?? "none"}, signal ${signal ?? "none"})`);
				void this.teardown(ws);
			});
			await this.connected(ws, this.boxes.options.startMs ?? START_MS);
			this.log(`EVENT workspace ${persona} started (${ws.name})`);
			// Idle from its start: the first command claims a slot in the same turn it gets this VM, and a VM started for a port alone stops too.
			this.idleCheck(ws);
			return ws;
		} catch (err) {
			await this.teardown(ws);
			throw err instanceof Error && err.name === "Refused" ? err : refused("the workspace did not start.");
		}
	}

	private connected(ws: Ws, ms: number): Promise<void> {
		return waitUntil(() => !!ws.cdp, () => (ws.failed || ws.closed ? (ws.failed ?? refused("the workspace did not start.")) : undefined), ms, () => refused("the workspace did not start in time."));
	}

	/** The guest's one connection: first byte "M", one mux, for the VM's whole life. */
	private guestConnection(ws: Ws, c: Socket): void {
		ws.conns.add(c);
		c.on("error", () => {});
		c.once("close", () => ws.conns.delete(c));
		c.setTimeout(this.boxes.options.firstByteMs ?? FIRST_BYTE_MS, () => {
			if (!ws.mux) c.destroy();
		});
		c.once("data", (b: Buffer) => {
			c.setTimeout(0);
			c.pause();
			if (b.length > 1) c.unshift(b.subarray(1));
			if (String.fromCharCode(b[0]) !== "M" || ws.closed) return void c.destroy();
			if (ws.mux) return this.violation(ws, c, "a second multiplexed connection");
			const paths: Record<string, "K" | "P"> = {};
			for (let i = 0; i < SLOTS; i++) Object.assign(paths, { [`/x/${i}`]: "K", [`/c/${i}`]: "K", [`/p/${i}`]: "P" });
			for (let i = 0; i < DIALS; i++) paths[`/d/${i.toString(32)}`] = "K";
			ws.mux = serveGuest(c, {
				open: (kind, p) => {
					const leg = net.connect(ws.innerPath);
					leg.on("error", () => {});
					// Two bytes: what the stream is (C control, X a command's output, P its proxy, K its connection leg, D a connection into a
					// shared port) and its slot (or the dial's n, in base 32).
					const slot = /^\/[xpcd]\/([0-9a-v])$/.exec(p)?.[1] ?? "-";
					leg.write(`${p.startsWith("/x/") ? "X" : p.startsWith("/d/") ? "D" : kind}${slot}`);
					return leg;
				},
				maxStreams: MAX_PROXIED + 1 + SLOTS + DIALS,
				paths,
				onViolation: (why, detail) => this.violation(ws, c, why, detail),
			});
		});
	}

	private violation(ws: Ws, c: Socket, why: string, detail?: string): void {
		c.destroy();
		this.log(`WARN workspace ${ws.name}: ${flat(why)}${detail ? ` (${flat(detail)})` : ""}; stopped`);
		ws.failed ??= refused("the workspace broke its link.");
		void this.teardown(ws);
	}

	/** One leg of the host's own, made for a stream: its two first bytes say which stream, and of which slot. */
	private accept(ws: Ws, c: Socket): void {
		ws.conns.add(c);
		c.on("error", () => {});
		c.once("close", () => ws.conns.delete(c));
		c.setTimeout(10_000, () => c.destroy());
		let head = Buffer.alloc(0);
		const onData = (d: Buffer) => {
			head = Buffer.concat([head, d]);
			if (head.length < 2) return;
			c.off("data", onData);
			c.setTimeout(0);
			c.pause();
			if (head.length > 2) c.unshift(head.subarray(2));
			const kind = String.fromCharCode(head[0]);
			const n = Number(String.fromCharCode(head[1]));
			const cmd = Number.isInteger(n) ? ws.slots[n] : undefined;
			if (kind === "C" && !ws.cdp && !ws.closed) {
				ws.cdp = c;
				// What the guest says on it: one short JSON line per freed slot. Anything else, or a line too long, is a broken link.
				let buf = "";
				c.setEncoding("utf8");
				c.on("data", (d: string) => {
					buf += d;
					let i;
					while ((i = buf.indexOf("\n")) >= 0) {
						const line = buf.slice(0, i);
						buf = buf.slice(i + 1);
						const m = /^\{"free":([0-9])\}$/.exec(line);
						if (!m) return this.violation(ws, c, "a control line that is not a freed slot");
						this.free(ws, Number(m[1]));
					}
					if (buf.length > MAX_CONTROL_LINE) this.violation(ws, c, "a control line over the limit");
				});
				c.resume();
				// The control leg's end is the guest's: the VM is of no use without it.
				c.once("close", () => void this.teardown(ws));
			} else if (kind === "X" && cmd && !cmd.control && !cmd.closed) {
				cmd.conns.add(c);
				cmd.control = new Control(c);
				c.resume();
				cmd.got?.();
			} else if (kind === "P" && cmd && !cmd.closed && cmd.proxied < MAX_PROXIED + LEG_SLACK) {
				cmd.proxied++;
				cmd.conns.add(c);
				c.once("close", () => (cmd.proxied--, cmd.conns.delete(c)));
				this.boxes.proxy(cmd, c);
			} else if (kind === "K" && cmd?.upstream && !cmd.closed && cmd.proxied < MAX_PROXIED + LEG_SLACK) {
				cmd.proxied++;
				cmd.conns.add(c);
				c.once("close", () => (cmd.proxied--, cmd.conns.delete(c)));
				this.boxes.carry(cmd, c, cmd.upstream);
			} else if (kind === "D") {
				const n = parseInt(String.fromCharCode(head[1]), 32);
				const mac = Number.isInteger(n) ? ws.dials[n] : undefined;
				if (!mac || mac === true || mac.destroyed) return void c.destroy();
				ws.dials[n] = true;
				c.once("close", () => ((ws.dials[n] = undefined), this.pumpDials(ws)));
				c.allowHalfOpen = true;
				mac.allowHalfOpen = true;
				mac.on("close", () => c.destroy());
				c.on("close", () => mac.destroy());
				c.pipe(mac);
				mac.pipe(c);
				c.resume();
				mac.resume();
			} else c.destroy();
		};
		c.on("data", onData);
	}

	// ---- closing ----

	/**
	 * Serves a port of the persona's workspace on a loopback port of this Mac, until the VM stops or `unshare`: each connection to it is
	 * carried into the guest as `/d/<n>` to 127.0.0.1:port there. Only the owner's approval (src/port-card.ts) calls this. Starts the
	 * workspace if it is not running, but never makes its volume: one the owner deleted is a stale refusal. Returns the Mac's port, the
	 * same one when the port is already shared.
	 */
	async share(house: House, persona: string, port: number): Promise<number> {
		if (!Number.isInteger(port) || port < 1 || port > 65535) throw refused("a port is a whole number from 1 to 65535.");
		const ws = await this.ensure(house, persona, false);
		const had = ws.shares.get(port);
		if (had) return had.hostPort;
		const macs = new Set<Socket>();
		const server = net.createServer({ pauseOnConnect: true }, (mac) => {
			macs.add(mac);
			mac.once("close", () => macs.delete(mac));
			this.dialIn(ws, port, mac);
		});
		server.maxConnections = 4 * DIALS;
		await new Promise<void>((resolve, reject) => (server.once("error", reject), server.listen(0, "127.0.0.1", resolve)));
		const hostPort = (server.address() as net.AddressInfo).port;
		if (ws.closed) {
			server.close();
			throw refused("the workspace stopped.");
		}
		ws.shares.set(port, { server, hostPort, since: new Date().toISOString(), macs });
		this.log(`EVENT workspace ${persona}: port ${port} shared at 127.0.0.1:${hostPort}`);
		return hostPort;
	}

	/** Ends a shared port: its listener closes; connections already carried end with it. */
	unshare(persona: string, port: number): boolean {
		const ws = this.live.get(persona);
		const s = ws?.shares.get(port);
		if (!ws || !s) return false;
		s.server.close();
		for (const m of s.macs) m.destroy();
		ws.shares.delete(port);
		this.log(`EVENT workspace ${persona}: port ${port} no longer shared`);
		return true;
	}

	/** The persona's shared ports now: its own port, where it is on this Mac, and since when. */
	shares(persona: string): { port: number; url: string; since: string }[] {
		const ws = this.live.get(persona);
		return ws && !ws.closed ? [...ws.shares].map(([port, s]) => ({ port, url: `http://127.0.0.1:${s.hostPort}/`, since: s.since })) : [];
	}

	/** One connection from the Mac to a shared port: it waits its turn for a free n (a browser opens many at once). */
	private dialIn(ws: Ws, port: number, mac: Socket): void {
		mac.on("error", () => {});
		if (ws.closed || !ws.cdp || ws.dialQueue.length >= DIAL_QUEUE) return void mac.destroy();
		const entry = { port, mac };
		ws.dialQueue.push(entry);
		mac.once("close", () => {
			const i = ws.dialQueue.indexOf(entry);
			if (i >= 0) ws.dialQueue.splice(i, 1);
		});
		this.pumpDials(ws);
	}

	/** Each waiting connection that has a free n: the guest is asked to dial, and the Mac side is held until its leg comes, or DIAL_MS. */
	private pumpDials(ws: Ws): void {
		while (ws.dialQueue.length && !ws.closed && ws.cdp) {
			const n = ws.dials.findIndex((d) => d === undefined);
			if (n < 0) return;
			const { port, mac } = ws.dialQueue.shift()!;
			if (mac.destroyed) continue;
			ws.dials[n] = mac;
			const free = () => {
				if (ws.dials[n] === mac) ((ws.dials[n] = undefined), this.pumpDials(ws));
			};
			const timer = setTimeout(() => (free(), mac.destroy()), DIAL_MS);
			timer.unref();
			mac.once("close", () => (clearTimeout(timer), free()));
			ws.cdp.write(`${JSON.stringify({ dial: { n: n.toString(32), port } })}\n`);
		}
	}

	/** Stops a persona's workspace now, if it runs: its commands end, the VM is removed, the volume stays. */
	async stop(persona: string): Promise<void> {
		const ws = this.live.get(persona);
		if (ws) await this.teardown(ws);
	}

	/** Stops the workspace and removes its volume: everything in /ws is gone. True when no volume of that name is left. */
	async removeVolume(persona: string): Promise<boolean> {
		await this.stop(persona);
		const name = this.volumeName(persona);
		if (!(await this.cli.run(["volume", "inspect", name])).ok) return true;
		const r = await this.cli.run(["volume", "rm", name], 30_000);
		if (r.ok) this.log(`EVENT workspace ${persona}: volume ${name} removed`);
		return r.ok;
	}

	private teardown(ws: Ws): Promise<void> {
		return (ws.tearing ??= this.tearDown(ws));
	}

	private async tearDown(ws: Ws): Promise<void> {
		ws.closed = true;
		this.idleCheck(ws);
		try {
			for (const c of ws.slots) if (c) (c.control?.close(), c.egress.close());
			for (const s of ws.shares.values()) (s.server.close(), s.macs.forEach((m) => m.destroy()));
			for (const d of ws.dials) if (d && d !== true) d.destroy();
			for (const q of ws.dialQueue.splice(0)) q.mac.destroy();
			ws.mux?.close();
			ws.cdp?.destroy();
			for (const c of ws.conns) c.destroy();
			ws.server.close();
			ws.inner.close();
		} catch {}
		try {
			await this.cli.remove(ws.name);
			const pid = ws.child?.pid;
			if (pid && ws.child!.exitCode === null) killTree(pid, 0);
			fs.rmSync(ws.dir, { recursive: true, force: true });
		} finally {
			// Only now: until the VM is removed it is still running, and the next start waits for it.
			if (this.live.get(ws.persona) === ws) this.live.delete(ws.persona);
		}
		this.log(`EVENT workspace ${ws.persona} stopped (${ws.name})`);
	}

	/** Every running workspace, for the runtime's close. Volumes stay. */
	async closeAll(): Promise<void> {
		await Promise.all([...this.live.values()].map((ws) => this.teardown(ws)));
	}

	/**
	 * Before the harness resumes: this house's workspace VMs of another boot are removed (their link died with that process), and this
	 * house's socket folders with them. Only a container labelled bots.workspace=1 with this house's hash and another boot's id, named
	 * bots-ws-, is touched. Volumes are never removed here.
	 */
	reap(): Promise<number> {
		sweepDirs(this.boxes.options.tmp ?? "/tmp", `${WS_SOCKET_PREFIX}${this.boxes.house.slice(0, 8)}-`);
		return this.cli.reap({ label: WS_LABEL, house: this.boxes.house, boot: this.boxes.boot, prefix: WS_PREFIX });
	}
}

const ids = () => ({ uid: typeof process.getuid === "function" ? process.getuid() : 501, gid: typeof process.getgid === "function" ? process.getgid() : 20 });
