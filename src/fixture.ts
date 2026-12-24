// `fixture`: a throwaway house for a check, started and stopped in one command. It makes a scratch HOME and house under the system's temp folder
// (or a --dir), picks a free port, writes a model block that points at a port nothing listens on (so runs fail fast instead of waiting), starts
// `up` on it, prints where everything is, and on Ctrl-C stops it and removes what it made unless --keep.
//
// It refuses, before writing anything: port 7766 and the port the default house names, a port in use, a folder that is the default house (BOTS_HOUSE,
// ~/Bots under HOME and under the user's real home) or holds it or sits inside it, the installed copy and ~/.config/bots, a folder that is not empty
// and is not an earlier fixture, and a house whose lock is held by a live process.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { CMD } from "./cmd-name.ts";
import { initCommand } from "./init.ts";

export const DEFAULT_PORT = 7766;
const USAGE = `usage: ${CMD} fixture [--dir <folder>] [--port <n>] [--model-url <url> [--model-id <id>] | --no-model] [--name <owner>] [--keep] [--json]`;
const MARK = ".bots-fixture";
const CLI = path.join(import.meta.dirname, "cli.ts");
const READY_MS = 60_000;

export type FixtureIo = {
	out?: (line: string) => void;
	err?: (line: string) => void;
	env?: NodeJS.ProcessEnv;
	/** The user's real home, whatever HOME says: the default house and the installed copy are refused under it too. */
	realHome?: string;
	/** Where SIGINT, SIGTERM and SIGHUP arrive; default: this process. */
	signals?: { once(event: string, f: () => void): unknown; off(event: string, f: () => void): unknown };
	/** Whether something listens on a port; a test injects it. */
	portInUse?: (port: number) => Promise<boolean>;
};

type Opts = { dir?: string; port?: number; modelUrl?: string; modelId?: string; noModel: boolean; name: string; keep: boolean; json: boolean };

class Usage extends Error {}

function parseArgs(args: string[]): Opts {
	const o: Opts = { noModel: false, name: "Sam", keep: false, json: false };
	const value = (i: number, flag: string) => {
		const v = args[i];
		if (v === undefined || v.startsWith("--")) throw new Usage(`${flag} needs a value`);
		return v;
	};
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--keep") o.keep = true;
		else if (a === "--json") o.json = true;
		else if (a === "--no-model") o.noModel = true;
		else if (a === "--dir") o.dir = value(++i, a);
		else if (a === "--model-url") o.modelUrl = value(++i, a);
		else if (a === "--model-id") o.modelId = value(++i, a);
		else if (a === "--name") o.name = value(++i, a);
		else if (a === "--port") {
			const v = value(++i, a);
			const n = Number(v);
			if (!/^\d+$/.test(v) || n < 1 || n > 65535) throw new Usage(`--port ${v} is not a port`);
			o.port = n;
		} else throw new Usage(`unknown argument ${a}`);
	}
	if (o.noModel && (o.modelUrl || o.modelId)) throw new Usage("--no-model goes without --model-url and --model-id");
	if (o.modelId && !o.modelUrl) throw new Usage("--model-id needs --model-url");
	return o;
}

const listening = (port: number): Promise<boolean> =>
	new Promise((resolve) => {
		const s = net.connect({ host: "127.0.0.1", port });
		s.once("connect", () => (s.destroy(), resolve(true)));
		s.once("error", () => resolve(false));
	});

const freePort = (): Promise<number> =>
	new Promise((resolve, reject) => {
		const s = net.createServer().once("error", reject).listen(0, "127.0.0.1", () => {
			const { port } = s.address() as net.AddressInfo;
			s.close(() => resolve(port));
		});
	});

/** A path with its nearest existing ancestor resolved, so a link to the default house is seen through. */
function real(p: string): string {
	let head = path.resolve(p);
	const tail: string[] = [];
	while (!fs.existsSync(head)) {
		tail.unshift(path.basename(head));
		const up = path.dirname(head);
		if (up === head) break;
		head = up;
	}
	return path.join(fs.realpathSync.native(head), ...tail);
}

function inside(child: string, parent: string): boolean {
	const rel = path.relative(parent, child);
	return rel === "" || (!(rel === ".." || rel.startsWith(".." + path.sep)) && !path.isAbsolute(rel));
}

/** The folders a fixture never uses, holds or sits in: every house the default could resolve to, the installed copy and the user's bots config. */
export function protectedPaths(env: NodeJS.ProcessEnv, realHome: string): string[] {
	const homes = [...new Set([realHome, env.HOME].filter((h): h is string => !!h))];
	const found = [env.BOTS_HOUSE, ...homes.flatMap((h) => [path.join(h, "Bots"), path.join(h, ".local", "share", "bots"), path.join(h, ".config", "bots")])];
	return [...new Set(found.filter((p): p is string => !!p).map(real))];
}

/** The port the default house's bots.yaml names, when it can be read. */
function defaultHousePort(env: NodeJS.ProcessEnv, realHome: string): number | undefined {
	for (const h of [env.BOTS_HOUSE, path.join(env.HOME ?? realHome, "Bots"), path.join(realHome, "Bots")]) {
		if (!h) continue;
		try {
			const port = (parseYaml(fs.readFileSync(path.join(h, "bots.yaml"), "utf8")) as { port?: unknown } | null)?.port;
			if (typeof port === "number") return port;
		} catch {}
	}
	return undefined;
}

/** The pid that holds a house's lock, when it is alive. */
export function liveLock(house: string): number | undefined {
	let pid: number;
	try {
		pid = Number(fs.readFileSync(path.join(house, "runs", "pi-bots.lock"), "utf8").trim());
	} catch {
		return undefined;
	}
	if (!(pid > 0)) return undefined;
	try {
		process.kill(pid, 0);
		return pid;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM" ? pid : undefined;
	}
}

/** Why a fixture may not use this folder, or undefined when it may. */
export function refuseDir(dir: string, env: NodeJS.ProcessEnv, realHome: string): string | undefined {
	const target = real(dir);
	for (const p of protectedPaths(env, realHome)) {
		if (inside(target, p)) return `${dir} is inside ${p}, which may be a live house or install`;
		if (inside(p, target)) return `${dir} holds ${p}, which may be a live house or install`;
	}
	for (const house of [target, path.join(target, "house")]) {
		const pid = liveLock(house);
		if (pid !== undefined) return `${house} is locked by a running bots (pid ${pid}); stop it first, or give another --dir`;
	}
	if (fs.existsSync(target)) {
		if (!fs.statSync(target).isDirectory()) return `${dir} is a file, not a folder`;
		const names = fs.readdirSync(target).filter((n) => n !== ".DS_Store");
		if (names.length && !names.includes(MARK)) return `${dir} is not empty and is not a fixture folder: give a new or empty folder`;
	}
	return undefined;
}

/** Why a fixture may not listen on this port, or undefined when it may. */
export async function refusePort(port: number, env: NodeJS.ProcessEnv, realHome: string, inUse: (port: number) => Promise<boolean> = listening): Promise<string | undefined> {
	if (port === DEFAULT_PORT) return `port ${DEFAULT_PORT} is the default port, which a live bots may use; a fixture never takes it`;
	if (port === defaultHousePort(env, realHome)) return `port ${port} is the one the default house names; a fixture never takes it`;
	if (await inUse(port)) return `something already listens on port ${port}`;
	return undefined;
}

/** The environment of the fixture's `up`: the caller's, with every BOTS_ variable dropped so nothing of a live house leaks in, and Keychain items of its own. */
function childEnv(env: NodeJS.ProcessEnv, home: string, house: string, port: number): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(env)) if (!k.startsWith("BOTS_")) out[k] = v;
	return { ...out, HOME: home, BOTS_HOUSE: house, BOTS_PORT: String(port), BOTS_KEYCHAIN_SERVICE: "bots-fixture" };
}

const exited = (child: ChildProcess): Promise<number> =>
	new Promise((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) return resolve(child.exitCode ?? 1);
		child.once("exit", (code) => resolve(code ?? 1));
	});

export async function fixtureCommand(args: string[], io: FixtureIo = {}): Promise<number> {
	const out = io.out ?? console.log;
	const err = io.err ?? console.error;
	const env = io.env ?? process.env;
	const realHome = io.realHome ?? os.userInfo().homedir;
	const signals = io.signals ?? process;
	const inUse = io.portInUse ?? listening;
	let o: Opts;
	try {
		o = parseArgs(args);
	} catch (e) {
		err(`fixture: ${(e as Error).message}`);
		err(USAGE);
		return 64;
	}

	// Every refusal comes before a byte is written.
	const dir = o.dir !== undefined ? path.resolve(o.dir) : undefined;
	if (dir !== undefined) {
		const why = refuseDir(dir, env, realHome);
		if (why) return err(`fixture: refused: ${why}`), 1;
	}
	let port = o.port;
	if (port !== undefined) {
		const why = await refusePort(port, env, realHome, inUse);
		if (why) return err(`fixture: refused: ${why}`), 1;
	} else {
		do port = await freePort();
		while ((await refusePort(port, env, realHome, inUse)) !== undefined);
	}

	const made = dir === undefined || !fs.existsSync(dir);
	const root = dir ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bots-fixture-")));
	fs.mkdirSync(root, { recursive: true });
	const reused = fs.existsSync(path.join(root, MARK));
	fs.writeFileSync(path.join(root, MARK), "a throwaway house made by `bots fixture`\n");
	const home = path.join(root, "home");
	const house = path.join(root, "house");
	const log = path.join(root, "up.log");
	const cleanup = () => {
		if (o.keep) return;
		if (made) fs.rmSync(root, { recursive: true, force: true });
		else for (const n of [home, house, log, path.join(root, MARK)]) fs.rmSync(n, { recursive: true, force: true });
	};

	if (!reused || !fs.existsSync(path.join(house, "bots.yaml"))) {
		fs.mkdirSync(home, { recursive: true });
		const flags = ["--name", o.name];
		if (!o.noModel) {
			// A model that is down: a port nothing listens on, never 9 or 1, which fetch refuses as "bad ports" with no error code.
			let url = o.modelUrl;
			if (url === undefined) {
				let dead: number;
				do dead = await freePort();
				while (dead === port || dead === DEFAULT_PORT);
				url = `http://127.0.0.1:${dead}/v1`;
			}
			flags.push("--model-url", url, "--model-id", o.modelId ?? "x");
		}
		const lines: string[] = [];
		const code = await initCommand([house, ...flags], house, { HOME: home }, { out: (l) => lines.push(l), err: (l) => lines.push(l), cwd: root, portInUse: async () => false, freePort: async () => port });
		if (code !== 0) {
			err(`fixture: the house was not made:\n${lines.join("\n")}`);
			cleanup();
			return 1;
		}
	}
	const token = fs.readFileSync(path.join(home, ".config", "bots", "token"), "utf8").trim();

	const logFd = fs.openSync(log, "a");
	const child = spawn(process.execPath, [CLI, "up"], { env: childEnv(env, home, house, port), stdio: ["ignore", logFd, logFd] });
	fs.closeSync(logFd);
	const done = exited(child);
	let stopping = false;
	const stop = () => {
		if (stopping) return;
		stopping = true;
		child.kill("SIGTERM");
	};
	const events = ["SIGINT", "SIGTERM", "SIGHUP"];
	for (const s of events) signals.once(s, stop);
	const finish = async (code: number) => {
		for (const s of events) signals.off(s, stop);
		stop();
		await done;
		cleanup();
		if (o.keep) err(`fixture: stopped; kept ${root}`);
		return code;
	};

	const base = `http://127.0.0.1:${port}`;
	const deadline = Date.now() + READY_MS;
	let ready = false;
	while (!ready && !stopping && child.exitCode === null && Date.now() < deadline) {
		try {
			ready = (await fetch(`${base}/api/status`, { signal: AbortSignal.timeout(2000) })).ok;
		} catch {}
		if (!ready) await new Promise((r) => setTimeout(r, 200));
	}
	if (!ready) {
		if (!stopping) {
			let tail = "";
			try {
				tail = fs.readFileSync(log, "utf8").split("\n").slice(-20).join("\n");
			} catch {}
			err(`fixture: bots did not answer on port ${port}${child.exitCode !== null ? ` (it exited with ${child.exitCode})` : ` within ${READY_MS / 1000} s`}:\n${tail}`);
		}
		return finish(stopping ? 0 : 1);
	}

	let signin: string | undefined;
	try {
		const res = await fetch(`${base}/api/signin/code`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
		if (res.ok) signin = `${base}/#/signin/${((await res.json()) as { code: string }).code}`;
	} catch {}
	const info = { url: `${base}/`, signin, port, dir: root, house, home, pid: child.pid, log, token };
	if (o.json) out(JSON.stringify(info));
	else for (const [k, v] of Object.entries(info)) if (v !== undefined) out(`${k} ${v}`);
	err(`fixture: running; Ctrl-C stops it and ${o.keep ? `keeps ${root}` : `removes ${root}`}`);

	const code = await done;
	return finish(stopping ? 0 : code);
}
