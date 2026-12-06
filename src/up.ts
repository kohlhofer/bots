// `up`: the start of a house, as one function that throws, so the one handler in cli.ts is the only place a failed start exits. Three steps can
// fail (reading bots.yaml, taking the lock and the port, opening the runtime) and each cleans up after itself before it throws.
//
// A bots.yaml the Settings page wrote (src/config-apply.ts) is counted when it starts. A start that fails because of the file's config or its plugins
// (a ConfigError) puts the file bots last started with back and starts again on it, once, in this process: nothing had been opened that a retry
// could not take again. A held lock, a port in use or a crash that is not about the config never reverts anything.
import fs from "node:fs";
import path from "node:path";
import { beginStart, countStart, currentSha, readMarker, readReverted, revertToPrevious, SETTLE_MS, settle, uncountStart } from "./config-apply.ts";
import { ConfigError, ensureToken, loadConfig, tokenPath, type Config } from "./config.ts";
import { LEGACY_OWNER_ID, aboutName } from "./owner.ts";
import { houseModels, modelRef, probeFor, probeModel, resolveModel } from "./model.ts";
import { acquireLock, Runtime, type RuntimeOptions } from "./runtime.ts";
import { detectSupervisor, supervisorName, thisProcess, type Detected } from "./supervisor.ts";
import { listen, type ListenOpts, type Web } from "./web.ts";
import { copyOf, packageVersion, settleUpdate, takeRollback, type Copy } from "./release.ts";
import { claimFormat } from "./data-format.ts";
import { sha256 } from "./text.ts";
import { keyFileClash, pluginFields } from "./settings-fields.ts";

/** The exit status of a restart that Settings asked for: not 0 and not a failed start's 1, so a log tells them apart, and non-zero so a supervisor that restarts only on failure restarts it too. */
export const RESTART_STATUS = 75;

export type UpOpts = {
	env?: NodeJS.ProcessEnv;
	/** The token the web routes need; default: the user's, made when there is none. */
	token?: string;
	/** What the Settings routes may do (src/web.ts). The restart hook is filled in here when it is not given. */
	web?: ListenOpts;
	settleMs?: number;
	/** Whether something starts this process again when it exits; default: the check of src/supervisor.ts. */
	supervisor?: () => Detected;
	/** How long a stop may take before the process ends anyway, so a shutdown that hangs cannot leave a closed server and no restart. */
	hardExitMs?: number;
	/** Where SIGTERM and SIGINT arrive; default: this process. A test gives an emitter. */
	signals?: { once(event: string, f: () => void): unknown; off(event: string, f: () => void): unknown };
	/** More options for the runtime: a test gives it stand-ins for what it would otherwise take from this computer. */
	runtime?: Partial<RuntimeOptions>;
	now?: () => Date;
	log?: (line: string) => void;
	/** The copy of bots that runs, for settling an update (src/release.ts); a test gives its own. */
	copy?: Copy;
};

export type Started = {
	config: Config;
	rt: Runtime;
	web: Web;
	/** Closes the web server and the runtime and releases the lock; the process exits after it, with `code`. */
	stop(signal: string, code?: number): Promise<void>;
	/** The marker's 60 second timer; a test clears it. */
	settleTimer: NodeJS.Timeout;
	/** Set when this start began by putting a bots.yaml back: what the notice says. */
	reverted?: { why: string };
};

/**
 * A rejection nobody handled or an exception nobody caught leaves the runtime in a state nothing vouches for (a slot held, a
 * commit half done), so the process says so, `ERROR unhandled` with the stack, and ends with status 1 on purpose: the
 * supervisor starts a clean one, and recovery finishes what the crash cut off. src/egress.ts relies on this for a socket
 * subscriber that throws. Installed once, by `up`, before the start.
 */
export function onCrash(proc: { on(event: "unhandledRejection" | "uncaughtException", f: (err: unknown) => void): unknown } = process, log: (line: string) => void = (l) => process.stdout.write(`${new Date().toISOString()} ${l}\n`), exit: (code: number) => void = (c) => process.exit(c)): void {
	const crash = (kind: string) => (err: unknown) => {
		try {
			log(`ERROR unhandled ${kind}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
		} finally {
			exit(1);
		}
	};
	proc.on("unhandledRejection", crash("rejection"));
	proc.on("uncaughtException", crash("exception"));
}

/** Thrown after a revert when something restarts bots: the rejected plugin's code was already imported into this process, so it ends and the supervisor starts a clean one. */
export class RevertedForRestart extends Error {}

export async function startUp(houseDir: string, opts: UpOpts = {}, exit: (code: number) => void = (c) => process.exit(c)): Promise<Started> {
	const env = opts.env ?? process.env;
	const now = opts.now ?? (() => new Date());
	let house = houseDir;
	try {
		house = fs.realpathSync(houseDir);
	} catch {}
	let release: (() => void) | undefined;
	// A revert rewrites bots.yaml, so it is made only by the process that holds the lock: a second `up` started by hand fails here, under the running one.
	const lock = (): (() => void) => (release ??= acquireLock(path.join(house, "runs")));
	let reverted: { why: string } | undefined;
	try {
		const begun = beginStart(house);
		// Nothing has been loaded yet, so starting again on the previous file in this process is clean.
		if (begun.action === "revert") {
			lock();
			if (revertToPrevious(house, begun.why, now())) reverted = { why: begun.why };
		}
		for (let attempt = 0; ; attempt++) {
			try {
				return await startOnce(houseDir, house, opts, env, exit, reverted, lock);
			} catch (err) {
				// Only a bots.yaml the page wrote, that this start counted, and only once: anything else is the one handler's.
				if (attempt > 0 || !(err instanceof ConfigError) || !readMarker(house)) throw err;
				lock();
				if (!revertToPrevious(house, err.message, now())) throw err;
				reverted = { why: err.message };
				// The plugin that did not load was imported, and its timers, listeners and patches would live on in a process running the previous file.
				const found = (opts.supervisor ?? (() => detectSupervisor(thisProcess())))();
				// Not claimed when the supervisor could not be asked: that start goes on as it did, on the previous file.
				if (found.state === "supervised") throw new RevertedForRestart(`${err.message}. bots put back the bots.yaml it last started with and ends, so that ${supervisorName(found.sup)} starts it again clean`);
			}
		}
	} catch (err) {
		release?.();
		throw err;
	}
}

async function startOnce(houseDir: string, house: string, opts: UpOpts, env: NodeJS.ProcessEnv, exit: (code: number) => void, reverted: { why: string } | undefined, lock: () => () => void): Promise<Started> {
	const config = loadConfig(houseDir, env);
	const copy = opts.copy ?? copyOf();
	// Held by startUp, which releases it when the start fails for good: a retry after a revert keeps it.
	const release = lock();
	// Before anything reads the house: a house a newer bots wrote in a form this one cannot read is refused, untouched (src/data-format.ts).
	claimFormat(config.house, copy.kind === "installed" ? `bots ${copy.tag}` : `bots ${packageVersion()}`, (opts.now ?? (() => new Date()))());
	let stopRef: Started["stop"] | undefined;
	const web = await listen(config, opts.token ?? ensureToken(tokenPath(env.HOME)), { startSha: currentSha(house), ...opts.web, restart: opts.web?.restart ?? (() => void stopRef?.("settings restart", RESTART_STATUS)) });
	// The lock and the port are held: from here this is a start of the file, and counted as one. A start that failed before could not have run it.
	countStart(config.house);
	// The stop handlers of src/cli.ts exist only once this returns. A stop on purpose during init (a watcher's rollback hitting a respawn) is not a failed start either: take the count back, as stop() does.
	const signals = opts.signals ?? process;
	const early = () => {
		uncountStart(house);
		exit(0);
	};
	signals.once("SIGTERM", early);
	signals.once("SIGINT", early);
	const done = () => {
		signals.off("SIGTERM", early);
		signals.off("SIGINT", early);
	};
	try {
		const found = config.owner.why === "legacy" ? [LEGACY_OWNER_ID + "/", aboutName(config.owner)].filter((n) => fs.existsSync(path.join(config.house, n.replace(/\/$/, "")))) : [];
		const choice = resolveModel(config);
		// A plugin that does not load stops the start, as an unknown bots.yaml key does: the deploy then rolls back.
		// Every entry of models: is in the house's models: a persona's bots.model picks one, and the default is the rest's.
		const others = new Map(config.models.filter((m) => m !== choice.settings).map((m) => [m.name, m]));
		const probeOther = async (name: string) => {
			const s = others.get(name);
			if (!s) return `no model named ${name} in bots.yaml`;
			const r = await probeModel(s, env);
			return r.ok ? undefined : r.why;
		};
		const rt = await Runtime.open({ config, models: houseModels(choice.settings ? config.models : undefined), model: modelRef(choice.settings), modelChoice: choice, probe: probeFor(choice, env), ...(others.size ? { probeOther } : {}), env, ...opts.runtime });
		if (choice.warn) rt.log(`WARN ${choice.warn}`);
		// The page and a staged change refuse this; a file that already does it still starts, and says so.
		const clash = keyFileClash(config, pluginFields(rt.plugins.active));
		if (clash) rt.log(`WARN ${clash}`);
		web.attach(rt);
		rt.start();
		rt.log(`EVENT listening http://${config.bind}:${config.port}`);
		rt.log(`EVENT owner id=${config.owner.id} name=${JSON.stringify(config.owner.name)} (${config.owner.why === "legacy" ? `${found.join(" and ")} found` : config.owner.named ? "new house" : "new house; set owner.name in bots.yaml"})`);
		let stopping = false;
		const stop: Started["stop"] = async (signal, code = 0) => {
			if (stopping) return;
			stopping = true;
			// Before anything that waits: a stop on purpose is not a failed start (src/config-apply.ts), and a SIGKILL may come 5 seconds after the SIGTERM.
			uncountStart(house);
			rt.log(`EVENT stop ${signal}`);
			setTimeout(() => exit(code), opts.hardExitMs ?? 25_000).unref();
			await web.close();
			await rt.close();
			release();
			exit(code);
		};
		stopRef = stop;
		const settleTimer = setTimeout(() => {
			if (settle(house)) rt.log("EVENT the bots.yaml the Settings page wrote stayed up for a minute: it is the file bots last started with");
			try {
				const said = settleUpdate(copy);
				if (said) rt.log(`EVENT update settled: ${said}`);
			} catch (err) {
				rt.log(`WARN the update could not be settled: ${(err as Error).message}`);
			}
		}, opts.settleMs ?? SETTLE_MS);
		const back = takeRollback(copy);
		if (back) {
			rt.log(`WARN bots ${back.from} did not stay up, so the launcher went back to ${back.to}`);
			rt.notice(`The update to bots ${back.from} did not start, so bots went back to ${back.to} and is running on it. Nothing in your house was changed. The log (bots.log) says why; you can try the update again from Settings, System.`, `update-rolled-back-${back.from}`);
		}
		settleTimer.unref();
		const said = readReverted(house);
		if (said) {
			rt.log(`WARN bots did not start with the bots.yaml the Settings page wrote (${said.why}); the file it last started with is back, and the failed one is kept as bots.yaml.rejected`);
			rt.notice(`Your last change in Settings did not start: ${said.why}. bots put back the file it last started with and is running on that. The file that failed is kept next to it as bots.yaml.rejected.`, `settings-reverted-${sha256(said.at).slice(0, 12)}`);
		}
		done();
		return { config, rt, web, stop, settleTimer, ...(reverted ? { reverted } : {}) };
	} catch (err) {
		done();
		await web.close();
		throw err;
	}
}
