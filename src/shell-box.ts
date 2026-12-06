// `bots.shell`: what a persona's shell commands may read, write, reach and inherit, and the srt policy each command
// runs under. The block is checked when persona.md loads and when the admin proposes it; each command re-reads the
// disk (a listed path may have become a symlink since), so the policy is built per command from what is there then.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONN_NAME } from "./connections.ts";
import type { Policy } from "./sandbox.ts";
import { hasHidden } from "./text.ts";
import { type Owner } from "./owner.ts";

export type ShellSpec = { write: string[]; read: string[]; hosts: string[]; env: string[]; secrets: string[]; connections: string[] };

/** The bots-pi checkout this runtime runs from. */
export const CHECKOUT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

const HOST = /^(\*\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(:[0-9]{1,5})?$/;
const IPV4 = /^[0-9]{1,3}(\.[0-9]{1,3}){3}:/;
/** A host on this Mac, the local network or the tailnet: one service, reached past the internet's edge. */
export const LOCAL_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.|169\.254\.)/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
/** Names the shell sets itself, and the runtime's own secret. */
const NOT_ENV = new Set(["HOME", "PATH", "TMPDIR", "OMLX_API_KEY"]);
/** Glob characters: a path holding one would turn the deny patterns built from it into patterns. */
const GLOB = /[*?[\]{}]/;

const list = (v: unknown, what: string): string[] => {
	if (v === undefined || v === null) return [];
	if (!Array.isArray(v) || v.some((s) => typeof s !== "string")) throw new Error(`bots.shell.${what} must be a list of text`);
	return [...new Set(v as string[])];
};

/** `~/x` as an absolute path; anything else as written. */
export const expandHome = (p: string): string => (p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);

function paths(v: unknown, what: string): string[] {
	const out = list(v, what);
	for (const p of out) {
		if (!p.startsWith("/") && !p.startsWith("~/")) throw new Error(`bots.shell.${what}: ${JSON.stringify(p)} must be absolute or start with ~/`);
		if (hasHidden(p) || /[\0\n\r\t]/.test(p)) throw new Error(`bots.shell.${what}: ${JSON.stringify(p)} has control, bidi or zero-width characters`);
		if (GLOB.test(p)) throw new Error(`bots.shell.${what}: ${JSON.stringify(p)} has a glob character; name the folder itself`);
	}
	return out;
}

/** `bots.shell` checked for its shape, whether or not shell is on (the caller keeps it only while it is); the paths are checked against the disk by shellPathProblem. */
export function parseShell(v: unknown): ShellSpec | undefined {
	if (v === undefined || v === null) return undefined;
	if (typeof v !== "object" || Array.isArray(v)) throw new Error("bots.shell must be a mapping of write, read, hosts, env, secrets and connections");
	const b = v as Record<string, unknown>;
	for (const k of Object.keys(b)) if (!["write", "read", "hosts", "env", "secrets", "connections"].includes(k)) throw new Error(`bots.shell: unknown field \`${k}\` (write, read, hosts, env, secrets, connections)`);
	const write = paths(b.write, "write");
	const read = paths(b.read, "read");
	const hosts = list(b.hosts, "hosts").map((h) => h.toLowerCase());
	for (const h of hosts) {
		const port = /:([0-9]+)$/.exec(h)?.[1];
		if (!HOST.test(h) || (port !== undefined && (Number(port) < 1 || Number(port) > 65535)))
			throw new Error(`bots.shell.hosts: bad host ${JSON.stringify(h)}: a name like github.com, *.example.com, optionally :port`);
		if ((/^[0-9.]+(:|$)/.test(h) && !IPV4.test(h)) || ((h === "localhost" || h.startsWith("localhost:")) && port === undefined))
			throw new Error(`bots.shell.hosts: ${h} needs a port: an address or localhost is one service, like 127.0.0.1:8199`);
	}
	const env = list(b.env, "env");
	for (const e of env) {
		if (!ENV_NAME.test(e)) throw new Error(`bots.shell.env: bad name ${JSON.stringify(e)}: A-Z, 0-9 and _`);
		if (NOT_ENV.has(e) || e.startsWith("BOTS_")) throw new Error(`bots.shell.env: ${e} is never passed to the shell`);
	}
	const secrets = list(b.secrets, "secrets");
	for (const e of secrets) {
		if (!ENV_NAME.test(e)) throw new Error(`bots.shell.secrets: bad name ${JSON.stringify(e)}: A-Z, 0-9 and _`);
		if (NOT_ENV.has(e) || e.startsWith("BOTS_")) throw new Error(`bots.shell.secrets: ${e} is never passed to the shell`);
		if (env.includes(e)) throw new Error(`bots.shell: ${e} is in both env and secrets`);
	}
	const connections = list(b.connections, "connections");
	for (const c of connections) if (!CONN_NAME.test(c)) throw new Error(`bots.shell.connections: bad connection name ${JSON.stringify(c)}`);
	return { write, read, hosts, env, secrets, connections };
}

/** `p` is `dir` or inside it, ignoring case as the disk does. */
export const within = (p: string, dir: string) => {
	const a = p.toLowerCase();
	const b = dir.toLowerCase();
	return a === b || a.startsWith(b.endsWith("/") ? b : `${b}/`);
};
export const realOr = (p: string) => {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return path.resolve(p);
	}
};

/**
 * The git settings a shell reads, files only: ~/.config/git also holds git's XDG credential store (credentials), so the folder stays closed.
 * These must hold no credential themselves (docs/shell.md).
 */
export const GIT_CONFIG = [".gitconfig", ".gitconfig.local", ".config/git/config", ".config/git/ignore", ".config/git/attributes"];

/**
 * The plugin folders of each house in this process, by house folder (src/plugin.ts): code that runs as the owner at the house's next start, so
 * no shell of that house reads or writes there. Set at start; two houses in one process each keep their own.
 */
const pluginPaths = new Map<string, readonly string[]>();
const pluginsOf = (houseRoot: string): readonly string[] => pluginPaths.get(path.resolve(houseRoot)) ?? [];
export function setPluginPaths(houseRoot: string, paths: readonly string[]): void {
	pluginPaths.set(path.resolve(houseRoot), [...paths]);
}
/** Clears the house's plugin folders given, unless a later start has set others. */
export function clearPluginPaths(houseRoot: string, paths: readonly string[]): void {
	const now = pluginsOf(houseRoot);
	if (now.length === paths.length && now.every((p, i) => p === paths[i])) pluginPaths.delete(path.resolve(houseRoot));
}

/** Where no shell reads or writes, each with how the owner reads it: the house beyond work/, this code, the secret folders, the plugin folders. */
function refused(houseRoot: string): [string, string][] {
	const home = os.homedir();
	return (
		[
			[houseRoot, "the house (work/ is always open; the rest is the runtime's)"],
			[CHECKOUT, "the bots code"],
			...pluginsOf(houseRoot).map((p): [string, string] => [p, "a plugin's folder (its code runs as you)"]),
			[path.join(home, ".config", "bots"), "~/.config/bots"],
			[path.join(home, ".ssh"), "~/.ssh"],
			[path.join(home, ".pi"), "~/.pi"],
			[path.join(home, ".aws"), "~/.aws"],
			[path.join(home, ".gnupg"), "~/.gnupg"],
			[path.join(home, "Library", "Keychains"), "~/Library/Keychains"],
			[path.join(home, "Library", "LaunchAgents"), "~/Library/LaunchAgents"],
		] as [string, string][]
	).flatMap(([p, why]) => [...new Set([path.resolve(p), realOr(p)])].map((x) => [x, why] as [string, string]));
}

/**
 * Why a `bots.shell` path cannot be read or written, or undefined when it can. `..` is folded and every symlink
 * resolved; the path must exist, and neither it as written nor where it leads may be, be inside, or hold a refused
 * place, be inside a hidden entry of the home folder (settings, caches and keys that tools obey), or hold the home folder.
 */
export function shellPathProblem(houseRoot: string, spelled: string): string | undefined {
	return checkPath(houseRoot, spelled).why;
}

/** shellPathProblem's answer, with the real path it checked when it passes: the one path a command may then use. */
export function checkPath(houseRoot: string, spelled: string): { why?: string; real?: string } {
	const home = os.homedir();
	const abs = path.resolve(expandHome(spelled));
	const places = refused(houseRoot);
	const at = (p: string) => {
		if (within(home, p)) return "holds the whole home folder";
		for (const [place, why] of places) {
			if (within(p, place)) return `is in ${why}`;
			if (within(place, p)) return `holds ${why}`;
		}
		if (within(p, home) && p.slice(home.length + 1).startsWith(".")) return "is in a hidden folder of the home folder";
		return undefined;
	};
	const spelledWhy = at(abs);
	if (spelledWhy) return { why: spelledWhy };
	let real: string;
	try {
		real = fs.realpathSync.native(abs);
	} catch {
		return { why: "does not exist" };
	}
	// The deny patterns are built from the real path: a glob character there would make them match something else.
	if (GLOB.test(real)) return { why: "leads to a path with a glob character" };
	const why = at(real);
	return why ? { why } : { real };
}

/** Inside every listed folder: files that tools obey or run later, outside this sandbox (srt's own list, and more). */
export const OBEYED = [".gitconfig", ".gitmodules", ".bashrc", ".bash_profile", ".zshrc", ".zshenv", ".zprofile", ".profile", ".envrc", ".ripgreprc", ".mcp.json", ".vscode", ".idea", ".claude/commands", ".claude/agents", ".claude/settings.json", ".claude/settings.local.json"];
/**
 * Programs no shell command runs or reads: each starts something outside the sandbox (launchctl kickstarts the owner's launch
 * agents, measured; open and the rest launch apps or run scripts through them). Unreadable, so not copied either.
 */
export const DENY_EXEC = ["/bin/launchctl", "/usr/bin/open", "/usr/bin/osascript", "/usr/bin/shortcuts", "/usr/bin/automator", "/usr/bin/security"];
/**
 * Mach services no shell looks up though srt allows them: the keychain daemon. A sandboxed process that cannot read the
 * Keychain files already finds nothing (measured), but with the files readable the daemon answered and asked for access
 * (a prompt on the screen of the computer bots runs on); with these denied, a lookup fails at once (measured: SecItemCopyMatching, errSecParam).
 * git's and curl's TLS keep working with them denied (measured against github.com).
 */
export const DENY_MACH = ["com.apple.SecurityServer", "com.apple.securityd.xpc"];
/** Inside a .git folder: what git runs or follows to another git folder. */
export const GIT_OBEYED = ["hooks", "config", "config.worktree", "commondir", "gitdir", "modules", "worktrees"];

export type Box = {
	policy: Policy;
	/** What the command may write, real paths: work/, then each listed path that still passes. */
	writable: string[];
	/** The listed read paths that still pass, real paths. */
	readable: string[];
	/** Listed paths left out of this command, each with why. */
	dropped: string[];
	/** The loopback address of the connection proxy this command may reach, or none. */
	proxy?: string;
};

const isDir = (p: string) => {
	try {
		return fs.lstatSync(p).isDirectory();
	} catch {
		return false;
	}
};

/**
 * The policy of one command. Reads: closed under /Users, /Volumes, the house, /tmp and the per-user temp folder, reopened
 * for git's config, work/, the persona's own folder, the scratch and the listed paths. Writes: work/, the scratch and
 * the listed write paths that pass now; inside them, direct writes of what tools obey are refused (git's hooks, config
 * and redirects, a `.git` below the top, rc files). That is no guarantee: Seatbelt checks a rename at its destination
 * only, so a folder built in the scratch and moved in carries any of them. A listed folder is one nothing outside the
 * sandbox runs git, direnv or Claude in. Network: the listed hosts through srt's proxy, or none.
 */
export function shellBox(houseRoot: string, persona: string, spec: ShellSpec | undefined, scratch: string, proxy?: string): Box {
	const home = os.homedir();
	const work = realOr(path.join(houseRoot, "work"));
	const writable = [work];
	const readable: string[] = [];
	const dropped: string[] = [];
	for (const [key, list, into] of [
		["write", spec?.write ?? [], writable],
		["read", spec?.read ?? [], readable],
	] as const)
		for (const p of list) {
			const { why, real } = checkPath(houseRoot, p);
			if (why || !real) dropped.push(`${key} ${p} (${why})`);
			else into.push(real);
		}
	const denyWrite: string[] = [];
	for (const p of writable.slice(1)) {
		if (path.basename(p) === ".git") {
			denyWrite.push(...GIT_OBEYED.map((g) => path.join(p, g)));
			continue;
		}
		denyWrite.push(...OBEYED.map((n) => `${p}/**/${n}`));
		if (isDir(path.join(p, ".git"))) denyWrite.push(...GIT_OBEYED.map((g) => path.join(p, ".git", g)), `${p}/*/**/.git`);
		else denyWrite.push(`${p}/**/.git`);
	}
	// The rest of the house, the code and the launch agents: no listed path reaches them (shellPathProblem), and this
	// keeps it so if a check is ever wrong.
	let house: string[] = [];
	try {
		house = fs.readdirSync(houseRoot).filter((n) => n !== "work");
	} catch {}
	denyWrite.push(...house.map((n) => path.join(houseRoot, n)), CHECKOUT, ...pluginsOf(houseRoot), path.join(home, "Library", "LaunchAgents"));
	// The temp folders: /tmp (other programs' scratch, Claude's sessions among them) and the per-user folder whose T/
	// holds os.tmpdir(), with its caches beside it in C/; also when TMPDIR is a folder inside T/. The command's scratch is reopened.
	const t = realOr(os.tmpdir());
	const userTmp = /^\/private\/var\/folders\/[^/]+\/[^/]+(?=\/)/.exec(t)?.[0] ?? t;
	const tmp = userTmp === "/" ? [] : [userTmp];
	return {
		policy: {
			denyRead: [...new Set(["/Users", "/Volumes", home, houseRoot, "/tmp", "/private/tmp", ...tmp, ...DENY_EXEC])],
			allowRead: [...GIT_CONFIG.map((f) => path.join(home, f)), path.join(houseRoot, "personas", persona), scratch, ...writable, ...readable],
			allowWrite: [...writable, scratch],
			denyWrite,
			allowedDomains: [...(spec?.hosts ?? []), ...(proxy ? [proxy] : [])],
			allowLocalBinding: false,
			allowMachLookup: [],
			denyExec: DENY_EXEC,
			denyMach: DENY_MACH,
		},
		writable,
		readable,
		dropped,
		...(proxy ? { proxy } : {}),
	};
}

/** The line a refused read, write or connection gets in stderr: what this shell may do, and who can change it. */
export function denialNote(output: string, box: Box, owner: Pick<Owner, "id">): string | undefined {
	const show = (p: string) => (within(p, os.homedir()) ? `~${p.slice(os.homedir().length)}` : p);
	const hosts = box.policy.allowedDomains.filter((h) => h !== box.proxy);
	const ask = `ask ${owner.id} (bots_ask) to add it to bots.shell in your persona.md, naming it`;
	// git over https with no credential: the keychain is closed in here, and git asks for a name it cannot be given.
	if (/could not read Username for 'https:|terminal prompts disabled/.test(output))
		return `[sandbox] git over https has no credential in this shell: the keychain is closed. Tell ${owner.id} (bots_ask) the repository needs one; do not retry.`;
	if (!/Operation not permitted|CONNECT tunnel failed, response 403|Tunnel connection failed: 403|not on the allow list|sandbox proxy:/.test(output)) return undefined;
	const writes = ["work/", ...box.writable.slice(1).map(show)];
	const reads = box.readable.map(show);
	return `[sandbox] This shell writes only ${writes.join(", ")}; it reads those${reads.length ? `, ${reads.join(", ")}` : ""}, git's config and everything outside /Users and the temp folders; it reaches ${hosts.length ? hosts.join(", ") : "no network"}${box.proxy ? ` and, through $CONNECTIONS_URL, only the connections it was given` : ""}. For a path or host outside that, ${ask}.`;
}
