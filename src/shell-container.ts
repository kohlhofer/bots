// The shell of a persona that works "in a container" (bots.runs_on, src/persona.ts): each command runs in its own Apple
// `container` VM, started when the command comes in and removed when it ends. The guest (src/box-guest.js) has no network
// interface and a read-only root; it sees only the folders mounted at their own paths (work/, the persona's listed paths,
// its own folder) and one unix socket the runtime listens on. The guest opens one connection on it (first byte "M") and
// carries everything in it (HTTP/2, src/browser-mux.ts): the stream `/cdp` is the control stream (the host sends the command,
// the guest sends frames of output and the exit), each connection the command makes to its proxy address is a stream `/p`.
// Each stream becomes a connection of this process to a second socket the guest cannot reach, where the first byte says what
// it is: the control stream ("C", exactly one) or one proxied connection ("P"), which goes to the egress (src/egress.ts). Stdio
// carries no bulk data: bulk stdio hangs Apple's CLI (docs/known-issues.md), which is why the transport is a socket and the close
// ladder ends in a SIGKILL of the runtime's helper. The browser (src/browser.ts) does the same for its own container; a few of
// its helpers are copied here, not shared.
//
// Containers are named bots-shell-<ulid> and labelled bots.shell=1, bots.house=<hash of this house>, bots.boot=<this process>
// and bots.persona=<id>: the labels, as `container ls -a --format json` shows them, are the one record of what is ours. A
// start reaps the house's containers of another boot; nothing without these labels and the name's prefix is ever touched.
//
// Everything the guest sends is untrusted: its frames are bounded (64 KB), its output is kept up to MAX_CAPTURE for each
// stream, and what it says of itself is not shown but as a sentence of ours.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net, { type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { CLI_PATHS, FIRST_BYTE_MS, IMAGE, IMAGE_DIGEST, MAX_GUEST_CONNECTIONS, MAX_PROXIED, START_MS, type Availability } from "./browser.ts";
import { serveGuest } from "./browser-mux.ts";
import { createEgress, MAX_BYTES, type Egress, type EgressOptions } from "./egress.ts";
import { ulid, type House } from "./house.ts";
import { killTree } from "./sandbox.ts";
import { checkPath, type ShellSpec } from "./shell-box.ts";
import { chain, compare, lines as guardLines, noticeText, snapshot, type Guard } from "./shell-guard.ts";
import { escapeControls } from "./text.ts";
import type { Capability } from "./connection-proxy.ts";
import { MAX_CAPTURE, MAX_TIMEOUT_MS, readSecret, secretsDir, type ConnectionLink, type ShellResult } from "./tools/shell.ts";

/**
 * The secrets a container or workspace command is given (`bots.shell.secrets`), read for this command alone as on the Mac: each is
 * set in the command's environment by the guest, sent over the container's own socket (never argv, never a file on this Mac), and
 * masked in what comes back. `missing` says why one was left out.
 */
export function guestSecrets(spec: ShellSpec | undefined, ownerName: string): { values: [string, string][]; missing: string[] } {
	const values: [string, string][] = [];
	const missing: string[] = [];
	for (const name of spec?.secrets ?? []) {
		const s = readSecret(secretsDir(), name, ownerName);
		if (s.value === undefined) missing.push(`secret ${name} is not set: ${s.why}.`);
		else values.push([name, s.value]);
	}
	return { values, missing };
}

/** A secret's value as its name in output; one shorter than 8 characters is not masked, as on the Mac. */
export const maskSecrets = (values: [string, string][], t: string): string => values.reduce((acc, [name, v]) => (v.length >= 8 ? acc.split(v).join(`[secret ${name}]`) : acc), t);

/** The image the browser pulled (src/browser.ts): it has git, bash, node, python3 and perl. A dedicated shell image is a later step. */
export const SHELL_IMAGE = IMAGE;
/** A build's step: the suite has timing-sensitive tests that fail under 4 CPUs (measured: two of 2,786 in a build's check). */
const BUILD_SIZE = { cpus: "8", memory: "8192M" };
/** How long `container system start` may take before bots gives up on it. */
const START_SYSTEM_MS = 45_000;
export const SHELL_LABEL = "bots.shell";
export const NAME_PREFIX = "bots-shell-";
/** The prefix of the folder that holds one container's two sockets, in the temp folder. */
export const SOCKET_DIR_PREFIX = "bs-";
/** A socket folder older than this is a killed runtime's: twice the longest command (src/tools/shell.ts), so a live container's is never reached. */
export const STALE_SOCKET_DIR_MS = 2 * MAX_TIMEOUT_MS;
/** The most socket folders one sweep removes: the sweep is synchronous and runs before the harness resumes. */
const SWEEP_LIMIT = 200;
/** What one container may use. */
export const MEMORY = "4096M";
export const CPUS = "4";
export const TMPFS_MB = 1024;
/** The largest frame the guest may send; a larger one ends the container. */
export const MAX_FRAME = 64 * 1024;
const PROBE_MS = 60_000;
/** The head of a proxied request, when a host list is in force: how much and how long the filter reads before it gives up. */
const MAX_HEAD = 8192;
const HEAD_MS = 5000;
/** Streams in the mux at once: the control stream and the proxied connections. */
const LEG_SLACK = 8;
/** How many runs' network use is remembered at once; the runtime ends a run's entry, and this bounds the rest. */
const MAX_RUNS = 500;
/** Notices about changed watched files for one run and folder: each distinct set of names once, and no more than this many. */
const GUARD_NOTICES = 5;

export const SENTENCES = {
	missing: "Install Apple's container tool (macOS 26 or later, Apple silicon; the .pkg at https://github.com/apple/container/releases) and run `container system start` in Terminal.",
	stopped: "In Terminal run `container system start`.",
	image: "In Terminal, run `bots browser setup` (in a clone, `node src/cli.ts browser setup`): the container shell uses the browser's image for now.",
	mac: "A container needs a Mac with Apple silicon.",
	shape: "The container tool's output is not what bots expects; it may have been updated.",
} as const;

/** Why a connection was refused, in the footer's words. */
const REASONS: Record<string, string> = { address: "not a public address", port: "a port other than 443", http: "plain http", busy: "too many connections opening at once", host: "not one of the hosts listed for this persona", head: "no complete request head in time" };

export const flat = (t: string): string => escapeControls(t).replace(/[\r\n]+/g, " ");
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// ---- mounts ----

/** One folder of the host, shown to the guest at the same path. */
export type Mount = { path: string; rw: boolean };

const realOr = (p: string) => {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return path.resolve(p);
	}
};
/** A real folder: not a link to one. */
const plainDir = (p: string) => {
	try {
		return fs.lstatSync(p).isDirectory();
	} catch {
		return false;
	}
};
const isDir = (p: string) => {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
};

/** Why a path cannot be mounted read-write: `-v` cannot take a `:`, `--mount` cannot take a `,`; a path with both can only be left out. */
const rwProblem = (p: string) => (p.includes(":") && p.includes(",") ? "a path with both : and , cannot be mounted in a container" : undefined);
/** Read-only needs `--mount` (`-v x:x:ro` mounts read-write at a mangled path: measured), which cannot take a `,`. */
const roProblem = (p: string) => (p.includes(",") ? "a path with a comma cannot be shown read-only in a container" : undefined);

/** The mount's own arguments. Read-only is never `:ro`. */
export function mountArgs(m: Mount): string[] {
	if (!m.rw) return ["--mount", `type=bind,source=${m.path},target=${m.path},readonly`];
	if (m.path.includes(":")) return ["--mount", `type=bind,source=${m.path},target=${m.path}`];
	return ["-v", `${m.path}:${m.path}`];
}

/**
 * What a command's container shows, by the rules of the Mac sandbox (src/shell-box.ts, `checkPath` on each listed path, now): work/
 * and each listed write path that passes, read-write; each listed read path that passes, and the persona's own folder,
 * read-only; and, inside each read-write folder, the folders of the Mac's protected list that exist (`.git/hooks`, `.git/info`,
 * `.git/modules`, `.git/worktrees`, `.vscode`, `.idea`, `.claude/commands`, `.claude/agents`) read-only, so that a command cannot plant a
 * hook that the Mac runs later (the files of that list cannot be shown read-only: src/shell-guard.ts watches them and reports a change).
 * Every path is the real one, as source and as target. Left out, each with why: a path that does not pass, a read path that is a
 * single file (it cannot be mounted read-only; list its folder), a path the mount syntax cannot carry. Mounts are ordered by
 * depth so that a folder comes before what is inside it.
 */
export function containerMounts(houseRoot: string, persona: string, spec: ShellSpec | undefined): { mounts: Mount[]; work: string; dropped: string[] } {
	const work = realOr(path.join(houseRoot, "work"));
	const dropped: string[] = [];
	const rw: string[] = [work];
	const ro: string[] = [];
	for (const p of spec?.write ?? []) {
		const { why, real } = checkPath(houseRoot, p);
		const bad = why ?? (real ? rwProblem(real) : "does not exist");
		if (bad || !real) dropped.push(`write ${p} (${bad})`);
		else rw.push(real);
	}
	for (const p of spec?.read ?? []) {
		const { why, real } = checkPath(houseRoot, p);
		const bad = why ?? (real ? (!isDir(real) ? "a single file cannot be shown read-only in a container; list its folder" : roProblem(real)) : "does not exist");
		if (bad || !real) dropped.push(`read ${p} (${bad})`);
		else ro.push(real);
	}
	const own = path.join(houseRoot, "personas", persona);
	if (isDir(own)) {
		const real = realOr(own);
		const bad = roProblem(real);
		if (bad) dropped.push(`your own folder (${bad})`);
		else ro.push(real);
	}
	// The folders inside a read-write folder: the folder, each parent down to it and the folder itself must be real folders by lstat
	// (never a link: a command could turn `.git/hooks` into a link to a place of the Mac that the next container would then show),
	// or it is left out. No realpath of a path the guest can change.
	const nested: string[] = [];
	for (const dir of rw) {
		const inside = (p: string) => {
			const rel = path.relative(dir, p).split(path.sep);
			if (chain(dir, rel) !== "yes" || !plainDir(p)) return;
			const bad = roProblem(p);
			if (bad) dropped.push(`${p} stays writable (${bad})`);
			else nested.push(p);
		};
		if (!plainDir(dir)) continue;
		// The folders of the Mac's protected list (src/shell-box.ts) that exist at the top of the folder; its files cannot be shown
		// read-only, so the host watches them and reports a change (src/shell-guard.ts). Only a folder that exists is passed.
		for (const name of [".vscode", ".idea", ".claude/commands", ".claude/agents"]) inside(path.join(dir, name));
		const git = path.join(dir, ".git");
		if (!plainDir(git)) continue;
		for (const name of ["hooks", "info", "modules", "worktrees"]) inside(path.join(git, name));
	}
	const all = new Map<string, Mount>();
	for (const p of rw) all.set(p, { path: p, rw: true });
	// Read-write wins where a path is listed both ways.
	for (const p of [...ro, ...nested]) if (!all.has(p)) all.set(p, { path: p, rw: false });
	const mounts = [...all.values()].sort((a, b) => a.path.split("/").length - b.path.split("/").length);
	return { mounts, work, dropped };
}

// ---- the control stream ----

/** What one command left: its output, capped, and how it ended. `end` is set when it did not end with an exit frame. */
export type Outcome = {
	stdout: Buffer;
	stderr: Buffer;
	/** Bytes of each stream beyond the cap, counted and not kept. */
	dropped: { stdout: number; stderr: number };
	exit?: { code: number | null; signal: string | null };
	error?: string;
	end?: "closed" | "violation";
};

export class FrameError extends Error {}

/** Reads frames [type u8][len u32][payload] off a byte stream; a frame over `max` throws. It holds at most one frame. */
export class Frames {
	private head = Buffer.alloc(5);
	private have = 0;
	private type = 0;
	private len = -1;
	private parts: Buffer[] = [];
	private got = 0;
	private max: number;
	constructor(max = MAX_FRAME) {
		this.max = max;
	}
	push(d: Buffer, on: (type: number, payload: Buffer) => void): void {
		let i = 0;
		while (i < d.length) {
			if (this.len < 0) {
				const n = Math.min(5 - this.have, d.length - i);
				d.copy(this.head, this.have, i, i + n);
				this.have += n;
				i += n;
				if (this.have < 5) return;
				this.type = this.head[0];
				this.len = this.head.readUInt32BE(1);
				this.have = 0;
				if (this.len > this.max) throw new FrameError("a frame over the limit");
				this.parts = [];
				this.got = 0;
				if (this.len === 0) {
					this.len = -1;
					on(this.type, Buffer.alloc(0));
				}
			} else {
				const n = Math.min(this.len - this.got, d.length - i);
				this.parts.push(d.subarray(i, i + n));
				this.got += n;
				i += n;
				if (this.got === this.len) {
					const payload = Buffer.concat(this.parts);
					this.len = -1;
					this.parts = [];
					on(this.type, payload);
				}
			}
		}
	}
}

/**
 * The host's end of the control stream. `send` writes one JSON line; `done` settles once, with what the guest sent: output kept up
 * to `cap` bytes for each stream (the rest counted), then an exit frame, an error frame, the stream's end, or a rule broken (a
 * frame over MAX_FRAME, an unknown type, a frame after the last, malformed JSON in one), which destroys the stream.
 */
export class Control {
	readonly done: Promise<Outcome>;
	/** What the guest has sent so far, for a command that was cut off before it ended. */
	partial!: () => Outcome;
	private socket: Socket;
	constructor(socket: Socket, cap = MAX_CAPTURE, max = MAX_FRAME) {
		this.socket = socket;
		const out: Buffer[][] = [[], []];
		const kept = [0, 0];
		const dropped = [0, 0];
		let over = false;
		const result = (): Outcome => ({ stdout: Buffer.concat(out[0]), stderr: Buffer.concat(out[1]), dropped: { stdout: dropped[0], stderr: dropped[1] } });
		this.partial = result;
		let finish!: (o: Outcome) => void;
		this.done = new Promise((resolve) => (finish = resolve));
		const frames = new Frames(max);
		let ended = false;
		const settle = (o: Partial<Outcome>) => {
			if (ended) return;
			ended = true;
			finish({ ...result(), ...o });
		};
		socket.on("error", () => {});
		socket.on("data", (d: Buffer) => {
			if (ended) return;
			try {
				frames.push(d, (type, payload) => {
					if (ended) throw new FrameError("a frame after the last");
					if (type === 1 || type === 2) {
						const i = type - 1;
						const room = Math.max(0, cap - kept[i]);
						if (room) (out[i].push(payload.subarray(0, room)), (kept[i] += Math.min(room, payload.length)));
						dropped[i] += Math.max(0, payload.length - room);
					} else if (type === 3 || type === 4) {
						let m: unknown;
						try {
							m = JSON.parse(payload.toString("utf8"));
						} catch {
							throw new FrameError("a frame that is not JSON");
						}
						if (!isObj(m)) throw new FrameError("a frame that is not an object");
						if (type === 4) return settle({ error: typeof m.error === "string" ? flat(m.error).slice(0, 300) : "an error" });
						const code = m.code === null || m.code === undefined ? null : m.code;
						const signal = m.signal === null || m.signal === undefined ? null : m.signal;
						if ((code !== null && !Number.isInteger(code)) || (signal !== null && !(typeof signal === "string" && /^SIG[A-Z0-9]{1,12}$/.test(signal)))) throw new FrameError("an exit that is not an exit");
						settle({ exit: { code: code as number | null, signal: signal as string | null } });
					} else throw new FrameError("a frame of an unknown type");
				});
			} catch {
				over = true;
				socket.destroy();
				settle({ end: "violation" });
			}
		});
		socket.once("close", () => settle({ end: over ? "violation" : "closed" }));
		socket.once("end", () => settle({ end: "closed" }));
	}
	send(msg: unknown): void {
		this.socket.write(`${JSON.stringify(msg)}\n`);
	}
	close(): void {
		this.socket.destroy();
	}
}

// ---- the boxes ----

export type ShellBoxesOptions = {
	/** The house's root: its hash labels the containers. */
	root: string;
	log?: (line: string) => void;
	/** Where to look for the CLI, in order; none means no container shell. */
	cli?: string[];
	/** `<os>-<arch>` of this machine, as process.platform and process.arch. */
	platform?: string;
	/** The folder the socket's own folder is made in. Its path stays under 100 bytes. */
	tmp?: string;
	/** The bound of each step of the close ladder, and of the CLI calls of a probe. Default 5 s. */
	stepMs?: number;
	startMs?: number;
	firstByteMs?: number;
	boot?: string;
	egress?: EgressOptions;
	/** The ports of the guest's listeners (default 3128) and the container's tmpfs path (default /tmp); a test runs the guest on the host and moves them. */
	proxyPort?: number;
	/** The port of the guest's listener that reaches the connection proxy (default 3129). */
	connPort?: number;
	guestTmp?: string;
	/** Where the owner's git identity is read from (default the home folder). */
	home?: string;
	/** Tells the owner something once per id (the runtime's notice), and how he is shown a persona. */
	notice?: (text: string, id: string, about?: string) => void;
	name?: (persona: string) => string;
};

/** What a call may ask beyond the command. */
export type RunOptions = {
	/** The run this command belongs to: the network a run may use (MAX_BYTES) is counted over all its commands. */
	run?: string;
	/** Only these hosts (a name, `*.name`, optionally `:port`) may be reached through the proxy; none listed refuses every connection. Without it, any public https site. */
	hosts?: string[];
	/**
	 * A build's step (src/build-box.ts) instead of a persona's command: exactly these folders (each at its own path), this working
	 * folder, these environment variables over the shell's, and its connection leg (127.0.0.1:3129 in the guest) carried to `upstream`
	 * on this Mac. No persona folder, no work/ and no guard: the build's own checks judge what it wrote.
	 */
	box?: { mounts: Mount[]; cwd: string; env: Record<string, string>; upstream?: string };
};

export type Refused = { target: string; count: number; why: string };

/** What the proxy legs of one command need: its egress, its host list and refusals, its open sockets. A Live is one; so is a workspace's command (src/workspace.ts). */
export type Leg = { egress: Egress; hosts?: string[]; own: Map<string, Refused>; conns: Set<Socket>; exhausted?: boolean };

type Live = {
	name: string;
	persona: string;
	dir: string;
	egress: Egress;
	/** The socket the guest's one connection comes to. */
	server: net.Server;
	/** The socket of the host's own legs, one for each stream of that connection; the guest cannot reach it. */
	inner: net.Server;
	innerPath: string;
	mux?: { close(): void };
	conns: Set<Socket>;
	proxied: number;
	child?: ChildProcess;
	control?: Control;
	hosts?: string[];
	/** The connection proxy's loopback address, when this command was given connections. */
	upstream?: string;
	own: Map<string, Refused>;
	/** This run has used all of its network: the proxy refuses everything. */
	exhausted?: boolean;
	tearing?: Promise<void>;
	closed: boolean;
	failed?: Error;
	retired?: boolean;
	warnedSilent?: boolean;
	warnedByte?: boolean;
	/** Any byte came on the guest's socket. */
	heard?: boolean;
	spawned?: number;
};

let guestText: string | undefined;
const guest = () => (guestText ??= fs.readFileSync(new URL("./box-guest.js", import.meta.url), "utf8"));

export const notRun = (why: string): ShellResult => ({ stdout: "", stderr: `Not run: ${why}`, exit_code: null, timed_out: false });

/** Whether `target` (host:port) is one of `hosts`: a name, `*.name` for the names under it, optionally with a port. */
export function hostListed(hosts: readonly string[], target: string): boolean {
	const m = /^(\[[^\]]+\]|[^:]+):([0-9]{1,5})$/.exec(target);
	if (!m) return false;
	const host = m[1].toLowerCase().replace(/\.$/, "");
	return hosts.some((h) => {
		const [name, port] = h.split(/:(?=[0-9]+$)/);
		if (port !== undefined && port !== m[2]) return false;
		return name.startsWith("*.") ? host.endsWith(name.slice(1)) && host.length > name.length - 1 : host === name;
	});
}

/** A value in a git config file, quoted: `\` and `"` escaped, a newline written as \n. */
const gitQuote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;

/**
 * The owner's `user.name` and `user.email`, read from his git configuration files (not through git, which on this Mac is a shim that
 * writes to the temp folder), so a commit in a container is his. Only a plain one-line value without a quote or a backslash is taken.
 */
export function gitIdentity(home: string): { name?: string; email?: string } {
	const out: { name?: string; email?: string } = {};
	for (const file of [path.join(home, ".config", "git", "config"), path.join(home, ".gitconfig")]) {
		let text: string;
		try {
			text = fs.readFileSync(file, "utf8");
		} catch {
			continue;
		}
		let user = false;
		for (const line of text.split("\n")) {
			const section = /^\s*\[([^\]]*)\]\s*$/.exec(line);
			if (section) {
				user = section[1].trim().toLowerCase() === "user";
				continue;
			}
			const kv = user ? /^\s*(name|email)\s*=\s*(.*?)\s*$/i.exec(line) : null;
			if (!kv) continue;
			const value = kv[2].replace(/^"(.*)"$/, "$1");
			if (value && value.length <= 200 && !/[\\"\x00-\x1f\x7f]/.test(value)) out[kv[1].toLowerCase() as "name" | "email"] = value;
		}
	}
	return out;
}

/**
 * The git configuration of a command (its GIT_CONFIG_GLOBAL, a file in the container's tmpfs): the owner's identity; ssh to GitHub as https
 * (a container has no ssh); and, for a command given connections, no other credential helper, a helper for the connection proxy's
 * address that answers with the capability from its token file, and each granted connection's base URL rewritten to the proxy, so
 * the clone's remote stays as the owner set it and holds no credential.
 */
export function gitConfig(id: { name?: string; email?: string }, conn?: { url: string; rewrites: [name: string, base: string][] }): string {
	const lines: string[] = [];
	if (id.name || id.email) lines.push("[user]", ...(id.name ? [`\tname = ${gitQuote(id.name)}`] : []), ...(id.email ? [`\temail = ${gitQuote(id.email)}`] : []));
	lines.push('[url "https://github.com/"]', "\tinsteadOf = git@github.com:");
	if (conn) {
		lines.push("[credential]", "\thelper =", `[credential ${gitQuote(conn.url)}]`, `\thelper = ${gitQuote('!f() { test "$1" = get && echo username=bots && echo password=$(cat "$CONNECTIONS_TOKEN_FILE"); }; f')}`);
		for (const [name, base] of conn.rewrites) lines.push(`[url ${gitQuote(`${conn.url}/${name}`)}]`, `\tinsteadOf = ${gitQuote(base)}`);
	}
	return `${lines.join("\n")}\n`;
}

export class ShellBoxes {
	readonly house: string;
	readonly boot: string;
	private live = new Set<Live>();
	private opts: ShellBoxesOptions;
	private cached?: { at: number; value: Availability };
	private probing?: Promise<Availability>;
	private log: (line: string) => void;
	/** Bytes through the egress by run, over its commands. */
	private used = new Map<string, number>();
	private guardSeen = new Map<string, Set<string>>();

	constructor(opts: ShellBoxesOptions) {
		this.opts = opts;
		this.house = createHash("sha256").update(fs.realpathSync(opts.root)).digest("hex").slice(0, 16);
		this.boot = opts.boot ?? ulid().toLowerCase();
		this.log = opts.log ?? (() => {});
	}

	/** The options it was made with: src/workspace.ts uses the same CLI, egress, ports and identity. */
	get options(): Readonly<ShellBoxesOptions> {
		return this.opts;
	}

	private get step() {
		return this.opts.stepMs ?? 5000;
	}

	/** The container's tmpfs: the folder of HOME and of the files a command is given. */
	private get tmp() {
		return this.opts.guestTmp ?? "/tmp";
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
	/** @internal also for src/workspace.ts */
	cli(args: string[], ms = this.step): Promise<{ ok: boolean; out: string }> {
		const bin = this.cliPath();
		if (!bin) return Promise.resolve({ ok: false, out: "" });
		return new Promise((resolve) => {
			execFile(bin, args, { timeout: ms, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024, env: { HOME: process.env.HOME ?? "/", PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" } }, (err, stdout) => resolve({ ok: !err, out: String(stdout) }));
		});
	}

	// ---- availability ----

	/** What the last probe found: "checking" before the first, and a stale answer starts a new probe in the background. Never waits. */
	availability(): Availability {
		if (!this.cached || Date.now() - this.cached.at > PROBE_MS) void this.probe();
		return this.cached?.value ?? { state: "checking" };
	}

	/** Probes (at most once a minute, the answer cached) and returns the state. A command asked while the first probe runs waits for it. */
	probe(force = false): Promise<Availability> {
		if (!force && this.cached && Date.now() - this.cached.at <= PROBE_MS) return Promise.resolve(this.cached.value);
		this.probing ??= this.check().then((value) => {
			this.cached = { at: Date.now(), value };
			this.probing = undefined;
			return value;
		});
		return this.probing;
	}

	private async check(): Promise<Availability> {
		const no = (why: string): Availability => ({ state: "not_ready", why });
		if ((this.opts.platform ?? `${process.platform}-${process.arch}`) !== "darwin-arm64") return no(SENTENCES.mac);
		if (!this.cliPath()) return no(SENTENCES.missing);
		const status = await this.cli(["system", "status"]);
		if (!status.ok || !/^status\s+running\b/m.test(status.out)) return { state: "not_ready", why: SENTENCES.stopped, startable: true };
		const image = await this.imageState();
		if (image === "shape") return no(SENTENCES.shape);
		if (image === "absent") return no(SENTENCES.image);
		if ((await this.listed()) === null) return no(SENTENCES.shape);
		return { state: "ready" };
	}

	/**
	 * Starts the container system when its tool is there and it is stopped (after a reboot it may not come back by itself), then probes
	 * again. Never installs a kernel (`--disable-kernel-install`): a system never set up stays not ready, with its sentence. Never throws.
	 */
	async startSystem(): Promise<Availability> {
		const now = await this.probe(true);
		if (now.state !== "not_ready" || !now.startable) return now;
		const r = await this.cli(["system", "start", "--disable-kernel-install", "--timeout", "30"], START_SYSTEM_MS);
		this.log(r.ok ? "EVENT container system started by bots" : `WARN container system did not start: ${flat(r.out.trim().slice(-200)) || "no answer"}`);
		return this.probe(true);
	}

	/** Whether the pinned image is in the store; "shape" when the CLI's list is not what this code reads. */
	private async imageState(): Promise<"present" | "absent" | "shape"> {
		const r = await this.cli(["image", "ls", "--format", "json"]);
		if (!r.ok) return "absent";
		try {
			const list: unknown = JSON.parse(r.out);
			if (!Array.isArray(list) || !list.every((i) => isObj(i) && isObj(i.configuration) && isObj(i.configuration.descriptor) && typeof i.configuration.descriptor.digest === "string")) return this.shapeChanged("image ls") === null ? "shape" : "absent";
			return (list as { configuration: { descriptor: { digest: string } } }[]).some((i) => i.configuration.descriptor.digest === IMAGE_DIGEST) ? "present" : "absent";
		} catch {
			return this.shapeChanged("image ls") === null ? "shape" : "absent";
		}
	}

	// ---- containers ----

	/** The containers on this Mac as the CLI lists them: id, labels, state. Undefined when the CLI cannot say, null (with a WARN) when its answer is not the shape this code reads. */
	/** @internal also for src/workspace.ts */
	async listed(ms = this.step): Promise<{ id: string; labels: Record<string, string>; state: string }[] | undefined | null> {
		const r = await this.cli(["ls", "-a", "--format", "json"], ms);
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
		this.log(`WARN shell: \`container ${what}\` answered in a shape this code does not read; the container tool may have been updated`);
		return null;
	}

	/** The pids of a container's runtime helper: the one process that can end a container the CLI cannot. */
	private async helpers(name: string): Promise<number[]> {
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
	/** @internal also for src/workspace.ts */
	async remove(name: string): Promise<void> {
		try {
			await this.cli(["delete", "--force", name]);
			let now = await this.listed();
			if (!now || now.some((c) => c.id === name)) {
				await this.cli(["kill", name]);
				await this.cli(["delete", "--force", name]);
				now = await this.listed();
			}
			if (!now || now.some((c) => c.id === name)) {
				for (const pid of await this.helpers(name))
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				this.log(`EVENT shell ${name} removed by killing its runtime helper`);
			}
		} catch (err) {
			this.log(`WARN shell remove ${name}: ${flat((err as Error).message)}`);
		}
	}

	/**
	 * Before the harness resumes: this house's shell containers of another boot are removed, in 10 s at most. Skipped when the CLI
	 * is absent. Only a container carrying bots.shell=1, this house's hash and another boot's id, whose name starts with
	 * bots-shell-, is touched: not `hermes`, not a browser's container, not another house's.
	 */
	async reap(): Promise<number> {
		this.sweepSockets();
		// Apple's container runs on an Apple-silicon Mac only: elsewhere no program is looked for, and none is run to list containers.
		if ((this.opts.platform ?? `${process.platform}-${process.arch}`) !== "darwin-arm64") return 0;
		if (!this.cliPath()) return 0;
		let n = 0;
		const work = (async () => {
			for (const c of (await this.listed(10_000)) ?? []) {
				if (c.labels[SHELL_LABEL] !== "1" || c.labels["bots.house"] !== this.house || !c.labels["bots.boot"] || c.labels["bots.boot"] === this.boot || !c.id.startsWith(NAME_PREFIX)) continue;
				await this.remove(c.id);
				n++;
			}
		})();
		let timer: NodeJS.Timeout | undefined;
		await Promise.race([work.catch(() => {}), new Promise<void>((r) => (timer = setTimeout(r, 10_000)))]);
		clearTimeout(timer);
		if (n) this.log(`EVENT removed ${n} shell containers left by the last process`);
		return n;
	}

	/**
	 * The socket folders (`bs-*` in the temp folder `prepare` uses) a killed runtime left, older than STALE_SOCKET_DIR_MS, are
	 * removed. Only a real folder with that exact prefix is touched, never a link; an unreadable entry is skipped. Returns how many.
	 */
	sweepSockets(now = Date.now()): number {
		const tmp = this.opts.tmp ?? "/tmp";
		let n = 0;
		try {
			for (const name of fs.readdirSync(tmp)) {
				if (n >= SWEEP_LIMIT) break;
				if (!name.startsWith(SOCKET_DIR_PREFIX)) continue;
				const p = path.join(tmp, name);
				try {
					const st = fs.lstatSync(p);
					if (!st.isDirectory() || now - st.mtimeMs < STALE_SOCKET_DIR_MS) continue;
					fs.rmSync(p, { recursive: true, force: true });
					n++;
				} catch {}
			}
		} catch {}
		if (n) this.log(`EVENT removed ${n} socket folders left by the last process`);
		return n;
	}

	// ---- one container per command ----

	/** A run has ended: what its commands used of the network is forgotten. */
	endRun(runId: string): void {
		this.used.delete(runId);
	}

	/** The environment of a command: a home in the container's tmpfs, the proxy for every tool that reads one, and the listed names. */
	/** @internal also for src/workspace.ts */
	env(spec: ShellSpec | undefined): Record<string, string> {
		const tmp = this.tmp;
		const proxy = `http://127.0.0.1:${this.opts.proxyPort ?? 3128}`;
		const env: Record<string, string> = {
			HOME: `${tmp}/home`,
			PATH: `${tmp}/home/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
			TMPDIR: tmp,
			NPM_CONFIG_PREFIX: `${tmp}/home/.local`,
			HTTPS_PROXY: proxy,
			https_proxy: proxy,
			HTTP_PROXY: proxy,
			http_proxy: proxy,
			ALL_PROXY: proxy,
			NO_PROXY: "127.0.0.1,localhost",
			no_proxy: "127.0.0.1,localhost",
			NODE_USE_ENV_PROXY: "1",
			// The Mac's zone name, so `date` and a log's times are the owner's.
			TZ: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone,
		};
		for (const name of spec?.env ?? []) {
			const v = process.env[name];
			if (v !== undefined && name !== "OMLX_API_KEY" && !name.startsWith("BOTS_")) env[name] = v;
		}
		return env;
	}

	/**
	 * One command in its own container; the shape of `runShell` (src/tools/shell.ts). Never throws, and returns when the container is
	 * gone. `exit_code` is null when the command was killed (a timeout or an abort) or never ran, and 128 plus the signal when it died of one.
	 */
	async run(house: House, persona: string, spec: ShellSpec | undefined, command: string, ms: number, signal?: AbortSignal, link?: ConnectionLink, opts: RunOptions = {}): Promise<ShellResult> {
		const ctx: { guard?: Guard } = {};
		const r = await this.runCommand(house, persona, spec, command, ms, signal, link, opts, ctx);
		// The container is gone: what the command changed of the files the Mac's tools obey in its writable folders is said to the
		// persona and to the owner. Nothing is changed on disk.
		let lines: string[] = [];
		try {
			const changed = ctx.guard ? compare(ctx.guard) : [];
			lines = guardLines(changed, house.owner);
			const bot = this.opts.name?.(persona) ?? persona;
			for (const c of changed) {
				const hash = (t: string) => createHash("sha256").update(t).digest("hex").slice(0, 12);
				// Each distinct set of changed names is announced once for the run and folder; a run is told of at most GUARD_NOTICES.
				const id = `shell-guard-${opts.run ?? ulid()}-${hash(c.dir)}-${hash([...c.names].sort().join("\n"))}`;
				let text = noticeText(bot, c);
				if (opts.run) {
					const key = `${opts.run}\n${c.dir}`;
					let seen = this.guardSeen.get(key);
					if (!seen) {
						if (this.guardSeen.size >= MAX_RUNS) this.guardSeen.delete(this.guardSeen.keys().next().value!);
						this.guardSeen.set(key, (seen = new Set()));
					}
					if (!seen.has(id)) {
						if (seen.size >= GUARD_NOTICES) continue;
						seen.add(id);
						if (seen.size === GUARD_NOTICES) text += " Further changes in this run are not announced.";
					}
				}
				this.opts.notice?.(text, id, persona);
			}
		} catch (err) {
			this.log(`WARN shell guard: ${(err as Error).message}`);
		}
		return lines.length ? { ...r, stderr: [r.stderr, ...lines].filter(Boolean).join("\n") } : r;
	}

	private async runCommand(house: House, persona: string, spec: ShellSpec | undefined, command: string, ms: number, signal: AbortSignal | undefined, link: ConnectionLink | undefined, opts: RunOptions, ctx: { guard?: Guard }): Promise<ShellResult> {
		let l: Live | undefined;
		let timer: NodeJS.Timeout | undefined;
		let onAbort: (() => void) | undefined;
		let cap: Capability | undefined;
		const usable: string[] = [];
		const secrets = guestSecrets(spec, house.owner.name);
		// A secret the command prints never reaches the persona: its own secrets, its connections' credentials and its own capability come back as names.
		const mask = (t: string) => {
			let out = maskSecrets(secrets.values, t);
			for (const n of usable) out = link!.broker.redact(n, out);
			return cap ? out.split(cap.token).join("[secret connections]") : out;
		};
		// A Stop during the probe or the start ends the wait at once: `gone` rejects with a marker the catch below turns into the result of an abort before the start.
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
			const state = await Promise.race([this.probe(), gone]);
			if (state.state !== "ready") return notRun(`the container is not ready on this Mac; do not retry. Tell ${house.owner.id} with bots_ask; what ${house.owner.name} has to do: ${state.state === "not_ready" ? state.why : "the container tool is still being checked"}`);
			const bin = this.cliPath();
			if (!bin) return notRun(`the container is not ready on this Mac; do not retry. Tell ${house.owner.id} with bots_ask; what ${house.owner.name} has to do: ${SENTENCES.missing}`);
			const box = opts.box;
			if (!box) fs.mkdirSync(path.join(house.root, "work"), { recursive: true });
			const { mounts, work, dropped } = box ? { mounts: box.mounts, work: box.cwd, dropped: [] as string[] } : containerMounts(house.root, persona, spec);
			const problem = box ? undefined : rwProblem(work);
			if (problem) return notRun(`the work folder of this house cannot be mounted: ${problem}.`);
			if (!box) ctx.guard = snapshot(mounts.filter((m) => m.rw).map((m) => ({ dir: m.path, work: m.path === work })));
			// The connections it was given: each one's credential is read now (so a missing one is said, and masked in the output).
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
			const upstream = box?.upstream ?? (usable.length && link ? await link.proxy.start() : undefined);
			const before = opts.run ? (this.used.get(opts.run) ?? 0) : 0;
			const left = (this.opts.egress?.maxBytes ?? MAX_BYTES) - before;
			// A command given connections can read through them, so it reaches only the persona's listed public hosts from its start, as a
			// tainted or browsed run does: it must not be able to send what it reads to any site.
			// A secret is held the same way: on the Mac it reaches only the listed hosts, and so it does here.
			const hosts = opts.hosts ?? (upstream || secrets.values.length ? [...(spec?.hosts ?? [])] : undefined);
			// One retry (a new container with a new name) when the guest died or said nothing before its first byte: never after any byte
			// came from it, at most once, and only while the command's own time has not run out.
			const began = Date.now();
			for (let attempt = 0; ; attempt++) {
				l = this.prepare(persona, left, left > 0 ? hosts : []);
				l.exhausted = left <= 0;
				if (upstream) l.upstream = upstream;
				try {
					const up = (async () => {
						await this.start(l, bin, mounts, !!box, box ? BUILD_SIZE : undefined);
						await this.connected(l, this.opts.startMs ?? START_MS);
					})();
					up.catch(() => {});
					await Promise.race([up, gone]);
					break;
				} catch (err) {
					if (attempt > 0 || l.heard || l.closed || (err as Error).name !== "Refused" || signal?.aborted || Date.now() - began >= ms) throw err;
					this.log(`WARN shell ${l.name}: the guest did not come up before its first byte; one more try in a new container`);
					await this.teardown(l);
					l = undefined;
				}
			}
			const control = l.control!;
			// The time of the command counts from here: the start has its own.
			let killed: "timeout" | "abort" | undefined;
			const stop = new Promise<undefined>((resolve) => {
				timer = setTimeout(() => ((killed = "timeout"), resolve(undefined)), ms);
				onAbort = () => ((killed = "abort"), resolve(undefined));
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
			});
			const env = { ...this.env(spec), ...(box?.env ?? {}) };
			for (const [name, value] of secrets.values) env[name] = value;
			// What the command is given in files, written by the guest into the container's tmpfs (mode 600, never into argv or this
			// host's disk): its git configuration, and the capability for its connections, which is minted now and ends with the command.
			const folder = `${this.tmp}/.bots`;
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
				env.CONNECTIONS_URL = `http://127.0.0.1:${this.opts.connPort ?? 3129}`;
			}
			files.gitconfig = gitConfig(gitIdentity(this.opts.home ?? os.homedir()), upstream && link ? { url: env.CONNECTIONS_URL, rewrites: usable.flatMap((n): [string, string][] => { const d = link.broker.get(n); return d?.type === "api" ? [[n, d.base_url]] : []; }) } : undefined);
			if (!killed) control.send({ run: { command, cwd: work, env, files } });
			const outcome = await Promise.race([control.done, stop]);
			const refused = this.refusals(l);
			const lines = this.footer(l, refused);
			if (opts.run) this.charge(opts.run, before + l.egress.bytes());
			if (!outcome) {
				// Cut off (a timeout or an abort): what the command had printed so far is returned, as on the Mac.
				const part = control.partial();
				const cut = [part.dropped.stdout ? `[container] stdout was cut at ${MAX_CAPTURE / 1024 / 1024} MB; ${part.dropped.stdout} more bytes were dropped.` : "", part.dropped.stderr ? `[container] stderr was cut at ${MAX_CAPTURE / 1024 / 1024} MB; ${part.dropped.stderr} more bytes were dropped.` : ""];
				return { stdout: mask(part.stdout.toString("utf8").trim()), stderr: mask([part.stderr.toString("utf8").trim(), ...(dropped.length ? [`[sandbox] Left out of this command: ${dropped.join("; ")}.`] : []), ...unusable.map((m) => `[sandbox] The ${m}`), ...secrets.missing.map((m) => `[sandbox] The ${m}`), ...cut, ...lines].filter(Boolean).join("\n")), exit_code: null, timed_out: killed === "timeout" };
			}
			if (outcome.error !== undefined) {
				const n = notRun(outcome.error);
				return { ...n, stderr: mask(n.stderr) };
			}
			let code: number | null = null;
			if (outcome.exit) code = outcome.exit.code ?? (outcome.exit.signal ? 128 + (os.constants.signals[outcome.exit.signal as keyof typeof os.constants.signals] ?? 0) : null);
			const notes = [
				dropped.length ? `[sandbox] Left out of this command: ${dropped.join("; ")}.` : "",
				...unusable.map((m) => `[sandbox] The ${m}`),
				...secrets.missing.map((m) => `[sandbox] The ${m}`),
				outcome.end === "closed" ? "[container] The command ended its container's link." : "",
				outcome.end === "violation" ? "[container] The container broke its link and was removed." : "",
				outcome.dropped.stdout ? `[container] stdout was cut at ${MAX_CAPTURE / 1024 / 1024} MB; ${outcome.dropped.stdout} more bytes were dropped.` : "",
				outcome.dropped.stderr ? `[container] stderr was cut at ${MAX_CAPTURE / 1024 / 1024} MB; ${outcome.dropped.stderr} more bytes were dropped.` : "",
				...lines,
			].filter(Boolean);
			return { stdout: mask(outcome.stdout.toString("utf8").trim()), stderr: mask([outcome.stderr.toString("utf8").trim(), ...notes].filter(Boolean).join("\n")), exit_code: code, timed_out: false };
		} catch (err) {
			if (err === ABORTED) return { stdout: "", stderr: "", exit_code: null, timed_out: false };
			this.cached = undefined;
			return notRun(err instanceof Error && err.name === "Refused" ? err.message : "the container did not start.");
		} finally {
			// What a connection answered a command is outside text: the capability ends with the command, and what it still has in flight is aborted.
			if (cap?.served() && link) link.served = true;
			cap?.revoke();
			clearTimeout(timer);
			if (onAbort) signal?.removeEventListener("abort", onAbort);
			offGone?.();
			if (l) await this.teardown(l);
		}
	}

	/** What a run has used of the network: at most MAX_RUNS runs are remembered. */
	/** What a run has used of the network so far. */
	usedBy(run: string): number {
		return this.used.get(run) ?? 0;
	}

	/** @internal also for src/workspace.ts */
	charge(run: string, bytes: number): void {
		this.used.delete(run);
		this.used.set(run, bytes);
		if (this.used.size > MAX_RUNS) this.used.delete(this.used.keys().next().value!);
	}

	/** The folder and the Live of one container, registered. `left` is what the egress may still carry (a run that used it all gets a proxy that refuses everything). */
	private prepare(persona: string, left: number, hosts?: string[]): Live {
		const tmp = this.opts.tmp ?? "/tmp";
		const dir = fs.mkdtempSync(path.join(tmp, SOCKET_DIR_PREFIX));
		fs.chmodSync(dir, 0o700);
		if (Buffer.byteLength(path.join(dir, "s.sock")) >= 100) {
			fs.rmSync(dir, { recursive: true, force: true });
			throw new Error("the socket path is too long");
		}
		const l: Live = {
			name: `${NAME_PREFIX}${ulid().toLowerCase()}`,
			persona,
			dir,
			egress: createEgress({ ...this.opts.egress, maxBytes: Math.min(this.opts.egress?.maxBytes ?? MAX_BYTES, Math.max(1, left)) }),
			server: net.createServer(),
			inner: net.createServer(),
			innerPath: path.join(dir, "i.sock"),
			conns: new Set(),
			proxied: 0,
			closed: false,
			own: new Map(),
			...(hosts ? { hosts } : {}),
		};
		this.live.add(l);
		return l;
	}

	/** The container of a Live: its sockets, and its guest. Its exit before the control stream came marks it failed. */
	/** `init`: a build's step gets an init process as PID 1 that reaps what its tests kill (`--init`), as on any Linux computer; a persona's command keeps the guest as PID 1. */
	private async start(l: Live, bin: string, mounts: Mount[], init = false, size?: { cpus: string; memory: string }): Promise<void> {
		const sock = path.join(l.dir, "s.sock");
		// Counted from accept, before a connection has said what it is: a guest that opens sockets and sends nothing cannot take this process's descriptors.
		l.server.maxConnections = MAX_GUEST_CONNECTIONS;
		l.server.on("connection", (c) => this.guestConnection(l, c));
		l.inner.maxConnections = MAX_PROXIED + 1 + LEG_SLACK;
		l.inner.on("connection", (c) => this.accept(l, c));
		await new Promise<void>((resolve, reject) => (l.inner.once("error", reject), l.inner.listen(l.innerPath, resolve)));
		await new Promise<void>((resolve, reject) => (l.server.once("error", reject), l.server.listen(sock, resolve)));
		// The guest runs as another user than the socket's owner may be: it reaches the socket only with write permission, and the folder around it is 0700.
		fs.chmodSync(sock, 0o666);
		if (l.closed) throw new Error("closed");
		const uid = typeof process.getuid === "function" ? process.getuid() : 501;
		const gid = typeof process.getgid === "function" ? process.getgid() : 20;
		const args = [
			"run", "--rm", "--name", l.name,
			"--label", `${SHELL_LABEL}=1`, "--label", `bots.house=${this.house}`, "--label", `bots.boot=${this.boot}`, "--label", `bots.persona=${l.persona}`,
			"--network", "none", "--no-dns", "--read-only", "--tmpfs", `/tmp:size=${TMPFS_MB}m`, "--cap-drop", "ALL", "--user", `${uid}:${gid}`, "-m", size?.memory ?? MEMORY, "--cpus", size?.cpus ?? CPUS, "--progress", "none",
			...(init ? ["--init"] : []),
			...mounts.flatMap(mountArgs),
			"-v", `${sock}:/run/s.sock`,
			SHELL_IMAGE, "node", "-e", guest(),
		];
		const spawned = Date.now();
		l.spawned = spawned;
		const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"], env: { HOME: process.env.HOME ?? "/", PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" } });
		l.child = child;
		let err = "";
		child.stderr?.on("data", (d: Buffer) => (err = (err + d).slice(-2000)));
		child.once("error", () => {});
		child.once("exit", (code, signal) => {
			if (err.trim()) this.log(`EVENT shell ${l.name} guest: ${flat(err.trim().slice(-300))}`);
			// Before the control stream came, the start has failed; after it, the control stream's end tells what happened.
			if (!l.control && !l.retired) {
				l.failed = Object.assign(new Error("the container did not start."), { name: "Refused" });
				this.log(`WARN shell ${l.name}: the container exited before its guest connected (code ${code ?? "none"}, signal ${signal ?? "none"}, after ${Date.now() - spawned} ms)`);
			}
		});
	}

	/** The guest's connection: its first byte must be "M", and there is one. Everything else about it is untrusted. */
	private guestConnection(l: Live, c: Socket): void {
		l.conns.add(c);
		c.on("error", () => {});
		c.once("close", () => l.conns.delete(c));
		const at = Date.now();
		// A guest that connects and sends nothing is given up at once.
		c.setTimeout(this.opts.firstByteMs ?? FIRST_BYTE_MS, () => {
			if (!l.closed && !l.mux && !l.control) {
				if (!l.warnedSilent) {
					l.warnedSilent = true;
					this.log(`WARN shell ${l.name}: the guest connected and sent nothing in ${Date.now() - at} ms`);
				}
				l.failed ??= Object.assign(new Error("the container did not start."), { name: "Refused" });
				l.retired = true;
			}
			c.destroy();
		});
		c.once("data", (b: Buffer) => {
			l.heard = true;
			c.setTimeout(0);
			c.pause();
			if (b.length > 1) c.unshift(b.subarray(1));
			if (String.fromCharCode(b[0]) !== "M" && !l.closed && !l.mux && !l.control && !l.warnedByte) {
				l.warnedByte = true;
				this.log(`WARN shell ${l.name}: the guest's first byte was not the expected one`);
			}
			if (String.fromCharCode(b[0]) !== "M" || l.closed) return void c.destroy();
			if (l.mux) return this.violation(l, c, "a second multiplexed connection");
			l.mux = serveGuest(c, {
				open: (kind) => {
					const leg = net.connect(l.innerPath);
					leg.on("error", () => {});
					leg.write(kind);
					return leg;
				},
				maxStreams: MAX_PROXIED + 1,
				paths: { "/c": "K" },
				onViolation: (why, detail) => this.violation(l, c, why, detail),
			});
		});
	}

	/** One line; the control stream ends, which ends the command (`control.done`). */
	private violation(l: Live, c: Socket, why: string, detail?: string): void {
		c.destroy();
		this.log(`WARN shell ${l.name}: ${flat(why)}${detail ? ` (${flat(detail)})` : ""}; killed`);
		l.control?.close();
		if (!l.control) l.failed ??= Object.assign(new Error("the container did not start."), { name: "Refused" });
	}

	/** One leg of the host's own, made for a stream: its first byte is its kind, the control stream (one) or one proxied connection. */
	private accept(l: Live, c: Socket): void {
		l.conns.add(c);
		c.on("error", () => {});
		c.once("close", () => l.conns.delete(c));
		c.setTimeout(10_000, () => c.destroy());
		c.once("data", (b: Buffer) => {
			c.setTimeout(0);
			c.pause();
			if (b.length > 1) c.unshift(b.subarray(1));
			const kind = String.fromCharCode(b[0]);
			if (kind === "C" && !l.control && !l.closed) {
				l.control = new Control(c);
				c.resume();
			} else if (kind === "P" && l.proxied < MAX_PROXIED + LEG_SLACK && !l.closed) {
				l.proxied++;
				c.once("close", () => l.proxied--);
				this.proxy(l, c);
			} else if (kind === "K" && l.upstream && l.proxied < MAX_PROXIED + LEG_SLACK && !l.closed) {
				l.proxied++;
				c.once("close", () => l.proxied--);
				this.carry(l, c, l.upstream);
			} else c.destroy();
		});
	}

	/**
	 * A proxied connection: to the egress, which allows any public host on 443. With `hosts` set the head is read and judged here, never
	 * by the egress's own parser (which skips leading blank lines and more): at most 8 KB in 5 s, and only a head that is exactly
	 * `CONNECT host:port HTTP/1.x` with CRLF lines, to a listed host, goes on, as that head alone. Anything else is answered 403 and
	 * counted; none listed refuses every connection.
	 */
	/** @internal also for src/workspace.ts */
	proxy(l: Leg, c: Socket): void {
		const hosts = l.hosts;
		if (!hosts) {
			l.egress.serve(c);
			return void c.resume();
		}
		let buf = Buffer.alloc(0);
		let done = false;
		const timer = setTimeout(() => {
			done = true;
			c.off("data", onData);
			// A head that never finished is counted like any refusal, so the footer shows it.
			const target = "a request head that did not finish";
			const r = l.own.get(`head ${target}`);
			if (r) r.count++;
			else if (l.own.size < 50) l.own.set(`head ${target}`, { target, count: 1, why: "head" });
			c.destroy();
		}, HEAD_MS);
		c.once("close", () => clearTimeout(timer));
		const refuse = (target: string) => {
			done = true;
			clearTimeout(timer);
			c.off("data", onData);
			const key = `host ${target}`;
			const r = l.own.get(key);
			if (r) r.count++;
			else if (l.own.size < 50) l.own.set(key, { target, count: 1, why: "host" });
			c.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n", () => c.destroy());
		};
		const onData = (d: Buffer) => {
			if (done) return;
			buf = Buffer.concat([buf, d]);
			const end = buf.indexOf("\r\n\r\n");
			if (end < 0 || end + 4 > MAX_HEAD) {
				if (buf.length > MAX_HEAD) refuse("a request head over 8 KB");
				return;
			}
			// The head is read here and judged whole: only a head this code parsed and found to be a CONNECT to a listed host goes on.
			const head = buf.subarray(0, end + 4);
			const lines = head.toString("latin1").slice(0, -4).split("\r\n");
			const m = /^CONNECT ([A-Za-z0-9.\-[\]:]{1,300}) HTTP\/1\.[01]$/.exec(lines[0]);
			if (!m || !lines.slice(1).every((x) => /^[\x21-\x7e][\x20-\x7e]*$/.test(x))) return refuse("a request that is not a plain CONNECT");
			if (!hostListed(hosts, m[1])) return refuse(m[1].slice(0, 100));
			// A client waits for the 200 before it sends the tunnel's first byte; bytes already behind the head are not ours to judge.
			if (buf.length > head.length) return refuse("bytes sent before the tunnel was open");
			done = true;
			clearTimeout(timer);
			c.off("data", onData);
			c.pause();
			c.unshift(head);
			l.egress.serve(c);
			c.resume();
		};
		c.on("data", onData);
		c.resume();
	}

	/**
	 * A connection to the connection proxy (`/c`): carried to its loopback address, byte for byte, both ways, and a half-close of the
	 * guest's side is carried too (a request can end and its answer still come). Only a command that was given connections has an
	 * upstream; for any other the leg is refused. What the proxy checks (the capability) it checks as for the Mac's shell.
	 */
	/** @internal also for src/workspace.ts */
	carry(l: Leg, c: Socket, upstream: string): void {
		c.allowHalfOpen = true;
		const sep = upstream.lastIndexOf(":");
		const up = net.connect(Number(upstream.slice(sep + 1)), upstream.slice(0, sep));
		l.conns.add(up);
		up.on("error", () => c.destroy());
		up.once("close", () => l.conns.delete(up));
		c.once("close", () => up.destroy());
		c.pipe(up);
		up.pipe(c);
		c.resume();
	}

	/** Every refusal of this command: the egress's, and those of the host filter. */
	/** @internal also for src/workspace.ts */
	refusals(l: Leg): Refused[] {
		return [...l.egress.refused(), ...l.own.values()].filter((x) => x.why !== "lookup");
	}

	/** The lines after a command's own: what the proxy refused, in the browser footer's form, and the cap. */
	/** @internal also for src/workspace.ts */
	footer(l: Leg, r: Refused[]): string[] {
		const lines = r.slice(0, 10).map((x) => `[container] refused: ${escapeControls(x.target.slice(0, 100))} (${REASONS[x.why] ?? x.why}, ${x.count} request${x.count === 1 ? "" : "s"})`);
		if (r.length > 10) lines.push(`[container] and ${r.length - 10} more refused.`);
		if (r.some((x) => x.why === "http" || x.why === "port")) lines.push("[container] Plain http and ports other than 443 are refused; only https on 443 goes out.");
		if (l.egress.capped() || l.exhausted) lines.push(`[container] The ${MAX_BYTES / 1024 / 1024} MB limit for this run was reached and the connections were cut.`);
		return lines;
	}

	/** Waits for the control stream, the child's exit or the time limit. */
	private connected(l: Live, ms: number): Promise<void> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => (clearInterval(poll), reject(Object.assign(new Error("the container did not start in time."), { name: "Refused" }))), Math.max(0, ms));
			const poll = setInterval(() => {
				if (l.control) (clearTimeout(timer), clearInterval(poll), resolve());
				else if (l.failed || l.closed) (clearTimeout(timer), clearInterval(poll), reject(l.failed ?? Object.assign(new Error("the container did not start."), { name: "Refused" })));
			}, 20);
		});
	}

	// ---- closing ----

	private teardown(l: Live): Promise<void> {
		return (l.tearing ??= this.tearDown(l));
	}

	private async tearDown(l: Live): Promise<void> {
		l.closed = true;
		this.live.delete(l);
		const t0 = Date.now();
		// One synchronous block, in this order: the control leg, then the mux and the egress, so nothing reaches the network once the command is over.
		try {
			l.control?.close();
			l.mux?.close();
			for (const c of l.conns) c.destroy();
			l.server.close();
			l.inner.close();
			l.egress.close();
		} catch {}
		await this.remove(l.name);
		const pid = l.child?.pid;
		if (pid && l.child!.exitCode === null) killTree(pid, 0);
		fs.rmSync(l.dir, { recursive: true, force: true });
		this.log(`EVENT shell ${l.name} closed in ${Date.now() - t0} ms`);
	}

	/** Every command still running, for the runtime's own close: each one's container is removed. */
	async closeAll(): Promise<void> {
		await Promise.all([...this.live].map((l) => this.teardown(l)));
	}
}
