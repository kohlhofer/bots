// `bots service install | uninstall | start | stop | status`: the login agent that keeps bots running, written and loaded for the owner
// instead of by hand. `stop` unloads it and leaves its file, so bots is off until `start` or the next login; Bots.app's menu runs both.
// macOS: ~/Library/LaunchAgents/<label>.plist (label local.bots, or BOTS_SERVICE_LABEL), loaded with `launchctl bootstrap gui/<uid>`. Linux: a
// systemd user unit, ~/.config/systemd/user/<name>.service, enabled with `systemctl --user enable --now`. The agent runs `up` with KeepAlive /
// Restart=always, which is what lets the Settings page restart bots (src/supervisor.ts). An installed copy runs through <root>/bin/launch, so
// the agent follows `current` across updates and the launcher can go back after a failed one (src/release.ts); a git clone runs its own
// src/cli.ts with the Node that runs this command. The templates in launchd/ and systemd/ stay for an owner who writes their own.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { copyOf, run as realRun, type Copy, type Run } from "./release.ts";

export const DEFAULT_LABEL = "local.bots";
/** `service install` where nothing can supervise bots: the installer goes on, since the rest of the install is good. */
export const NO_SUPERVISOR = 3;

/** How long bots may take to answer after the agent is loaded: a first start on a slow computer reads a lot. */
const START_MS = 60_000;

export type ServiceEnv = {
	home: string;
	uid: number;
	platform: NodeJS.Platform;
	env: NodeJS.ProcessEnv;
	run: Run;
	copy: Copy;
	/** The Node binary a git clone's agent runs. */
	node: string;
	out: (line: string) => void;
	err: (line: string) => void;
	/** The port the house's bots listens on. */
	port: number;
	sleep: (ms: number) => Promise<void>;
	/** Whether something listens on 127.0.0.1:<port>. */
	listening: (port: number) => Promise<boolean>;
};

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The program and its arguments the agent runs. */
export function programOf(copy: Copy, node: string): string[] {
	return copy.kind === "installed" ? ["/bin/sh", path.join(copy.root, "bin", "launch"), "up"] : [node, path.join(copy.dir, "src", "cli.ts"), "up"];
}

/** The environment the agent gives bots: the house, the port when one was chosen, and a PATH with the usual places for git, gh and Homebrew. */
export function agentEnv(e: Pick<ServiceEnv, "home" | "env" | "platform">): Record<string, string> {
	const out: Record<string, string> = { BOTS_HOUSE: e.env.BOTS_HOUSE ?? path.join(e.home, "Bots"), HOME: e.home };
	for (const k of ["BOTS_PORT", "BOTS_KEYCHAIN_SERVICE", "BOTS_APP_ROOT"]) if (e.env[k]) out[k] = e.env[k]!;
	out.PATH = e.platform === "darwin" ? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" : "/usr/local/bin:/usr/bin:/bin";
	return out;
}

export function plist(label: string, program: string[], env: Record<string, string>, log: string, cwd: string): string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by \`bots service install\`. \`bots service uninstall\` removes it. -->
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${xml(label)}</string>
	<key>ProgramArguments</key>
	<array>
${program.map((a) => `\t\t<string>${xml(a)}</string>`).join("\n")}
	</array>
	<key>WorkingDirectory</key>
	<string>${xml(cwd)}</string>
	<key>EnvironmentVariables</key>
	<dict>
${Object.entries(env).map(([k, v]) => `\t\t<key>${xml(k)}</key>\n\t\t<string>${xml(v)}</string>`).join("\n")}
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>StandardOutPath</key>
	<string>${xml(log)}</string>
	<key>StandardErrorPath</key>
	<string>${xml(log)}</string>
</dict>
</plist>
`;
}

const quote = (s: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `"${s.replace(/(["\\$`])/g, "\\$1")}"`);

export function unit(program: string[], env: Record<string, string>, cwd: string, label = DEFAULT_LABEL): string {
	const { HOME: _home, ...rest } = env;
	return `# Written by \`bots service install\`. \`bots service uninstall\` removes it. Read its log with \`journalctl --user -u ${label}\`.
[Unit]
Description=bots: the personas of a house in one process

[Service]
WorkingDirectory=${cwd}
ExecStart=${program.map(quote).join(" ")}
${Object.entries(rest).map(([k, v]) => `Environment=${quote(`${k}=${v}`)}`).join("\n")}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;
}

/** The file the login agent is kept in: a launchd plist on a Mac, a systemd user unit on Linux. */
export const agentFile = (home: string, platform: NodeJS.Platform, label: string): string =>
	platform === "darwin" ? path.join(home, "Library", "LaunchAgents", `${label}.plist`) : path.join(home, ".config", "systemd", "user", `${label}.service`);

/**
 * The BOTS_ settings an installed agent carries (its house, its port), read back from its own file as plist() and unit() write it. Installing
 * again, starting and removing it are about that house, not ~/Bots, unless the shell says otherwise.
 */
export function agentSettings(home: string, platform: NodeJS.Platform, label: string): Record<string, string> {
	let text: string;
	try {
		text = fs.readFileSync(agentFile(home, platform, label), "utf8");
	} catch {
		return {};
	}
	const out: Record<string, string> = {};
	if (platform === "darwin") {
		const plain = (v: string) => v.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
		for (const m of text.matchAll(/<key>(BOTS_[A-Z_]+)<\/key>\s*<string>([^<]*)<\/string>/g)) out[m[1]] = plain(m[2]);
	} else {
		for (const m of text.matchAll(/^Environment=(?:"(BOTS_[A-Z_]+)=((?:\\.|[^"\\])*)"|(BOTS_[A-Z_]+)=(\S*))$/gm)) out[m[1] ?? m[3]] = m[1] ? m[2].replace(/\\(.)/g, "$1") : m[4];
	}
	return out;
}

async function waitFor(e: ServiceEnv, port: number, ms = START_MS): Promise<boolean> {
	for (let i = 0; i < ms / 500; i++) {
		if (await e.listening(port)) return true;
		await e.sleep(500);
	}
	return false;
}

export async function serviceCommand(args: string[], e: ServiceEnv): Promise<number> {
	const [sub, ...rest] = args;
	const label = e.env.BOTS_SERVICE_LABEL || DEFAULT_LABEL;
	if (!/^[A-Za-z0-9.-]+$/.test(label)) return e.err(`BOTS_SERVICE_LABEL ${JSON.stringify(label)} is not a label (letters, digits, dots and dashes).`), 64;
	if (rest.length || !["install", "uninstall", "start", "stop", "status"].includes(sub ?? "")) return e.err("usage: bots service install | uninstall | start | stop | status"), 64;
	if (e.platform !== "darwin" && e.platform !== "linux") return e.err(`bots service knows launchd (macOS) and systemd (Linux), not ${e.platform}.`), 1;
	const mac = e.platform === "darwin";
	const file = agentFile(e.home, e.platform, label);
	const domain = `gui/${e.uid}`;
	const loaded = async () => (mac ? (await e.run("/bin/launchctl", ["print", `${domain}/${label}`], {})).code === 0 : (await e.run("systemctl", ["--user", "is-active", "--quiet", label], {})).code === 0);
	const port = e.port;
	const silent = (p: number) => `The login agent is loaded, but bots has not answered on port ${p} within a minute. The last lines of its log say why: ${mac ? "~/Library/Logs/bots.log" : `journalctl --user -u ${label}`}. bots service status asks again.`;

	if (sub === "status") {
		const on = await loaded();
		e.out(fs.existsSync(file) ? `The login agent is installed (${file})${on ? " and loaded" : ", but not loaded: run bots service install again"}.` : "No login agent is installed. bots runs only while a terminal runs it.");
		e.out((await e.listening(port)) ? `bots answers on http://127.0.0.1:${port}/` : `Nothing answers on port ${port}.`);
		return 0;
	}

	if (sub === "stop") {
		if (!fs.existsSync(file)) return e.err("No login agent is installed, so there is nothing to stop here. A bots started in a terminal stops with Ctrl-C there."), 1;
		// An agent that is not loaded has nothing to stop: say so, and do not call a bots that answers from elsewhere stopped.
		if (!(await loaded())) {
			if (await e.listening(port)) return e.err(`The login agent is not loaded, so there is nothing to stop here. What answers on port ${port} was started some other way, most likely in a terminal: stop it there (Ctrl-C).`), 1;
			e.out("bots is not running: the login agent is not loaded. bots service start starts it.");
			return 0;
		}
		if (mac) {
			await e.run("/bin/launchctl", ["bootout", `${domain}/${label}`], {});
			for (let i = 0; i < 40 && (await loaded()); i++) await e.sleep(250);
		} else await e.run("systemctl", ["--user", "stop", label], {});
		if (await loaded()) return e.err("The login agent did not stop. bots service status says more."), 1;
		e.out("Stopped bots. It starts again when you log in, or now with bots service start.");
		return 0;
	}

	if (sub === "start") {
		if (!fs.existsSync(file)) return e.err("No login agent is installed. Run bots service install."), 1;
		if (await loaded()) {
			e.out("bots is already running.");
			return 0;
		}
		if (await e.listening(port)) return e.err(`Something already answers on port ${port}: most likely bots started from a terminal. Stop it there (Ctrl-C) first.`), 1;
		if (mac) {
			let boot = await e.run("/bin/launchctl", ["bootstrap", domain, file], {});
			for (let i = 0; i < 3 && boot.code !== 0; i++) {
				await e.sleep(1000);
				boot = await e.run("/bin/launchctl", ["bootstrap", domain, file], {});
			}
			if (boot.code !== 0) return e.err(`launchctl could not load the agent: ${boot.out.trim()}`), 1;
		} else {
			const on = await e.run("systemctl", ["--user", "start", label], {});
			if (on.code !== 0) return e.err(`systemctl could not start the unit: ${on.out.trim()}`), 1;
		}
		if (!(await waitFor(e, port))) return e.err(silent(port)), 1;
		e.out(`Started bots: it answers on http://127.0.0.1:${port}/.`);
		return 0;
	}

	if (sub === "uninstall") {
		if (mac) await e.run("/bin/launchctl", ["bootout", `${domain}/${label}`], {});
		else await e.run("systemctl", ["--user", "disable", "--now", label], {});
		const had = fs.existsSync(file);
		fs.rmSync(file, { force: true });
		if (!mac) await e.run("systemctl", ["--user", "daemon-reload"], {});
		e.out(had ? `Removed the login agent. bots is stopped and no longer starts when you log in. Your house is untouched.` : "No login agent was installed.");
		return 0;
	}

	// install
	if (e.copy.kind === "unknown") return e.err("This copy of bots is neither an installed release nor a git clone, so the agent would have nothing stable to run."), 1;
	const wasLoaded = await loaded();
	if (!wasLoaded && (await e.listening(port))) {
		e.err(`Something already answers on port ${port}: most likely bots started from a terminal. Stop it there (Ctrl-C), then run bots service install again.`);
		return 1;
	}
	// No systemd for this user (a container, some WSL setups): nothing to install, and no unit file left that would do nothing.
	if (!mac && (await e.run("systemctl", ["--user", "show-environment"], {})).code !== 0) {
		e.err("This computer has no systemd user session, so nothing can start bots at login. Run it yourself: bots up   (to keep it going after you close the terminal: nohup bots up > ~/bots.log 2>&1 &)");
		return NO_SUPERVISOR;
	}
	const program = programOf(e.copy, e.node);
	const env = agentEnv(e);
	const cwd = e.copy.kind === "installed" ? e.copy.root : e.copy.dir;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	if (mac) {
		const log = path.join(e.home, "Library", "Logs", "bots.log");
		fs.mkdirSync(path.dirname(log), { recursive: true });
		// bootout returns before launchd has let the job go, and a bootstrap meanwhile fails with "5: Input/output error": wait until it is gone.
		if (wasLoaded) {
			await e.run("/bin/launchctl", ["bootout", `${domain}/${label}`], {});
			for (let i = 0; i < 40 && (await loaded()); i++) await e.sleep(250);
		}
		fs.writeFileSync(file, plist(label, program, env, log, cwd));
		let boot = await e.run("/bin/launchctl", ["bootstrap", domain, file], {});
		for (let i = 0; i < 3 && boot.code !== 0; i++) {
			await e.sleep(1000);
			boot = await e.run("/bin/launchctl", ["bootstrap", domain, file], {});
		}
		if (boot.code !== 0) return e.err(`launchctl could not load the agent: ${boot.out.trim()}`), 1;
		e.out(`Installed the login agent ${label}: bots runs now and whenever you log in. Its log is ${log}.`);
	} else {
		fs.writeFileSync(file, unit(program, env, cwd, label));
		await e.run("systemctl", ["--user", "daemon-reload"], {});
		const on = await e.run("systemctl", ["--user", wasLoaded ? "restart" : "enable", ...(wasLoaded ? [] : ["--now"]), label], {});
		if (on.code !== 0) return e.err(`systemctl could not start the unit: ${on.out.trim()}`), 1;
		e.out(`Installed the user unit ${label}: bots runs now and whenever you log in. Read its log with journalctl --user -u ${label}. To keep it running while you are logged out: loginctl enable-linger $USER`);
	}
	if (!(await waitFor(e, port))) return e.err(silent(port)), 1;
	e.out(`bots answers on http://127.0.0.1:${port}/. Run bots open to sign in.`);
	return 0;
}

const listening = (port: number): Promise<boolean> =>
	new Promise((resolve) => {
		const s = net.connect({ host: "127.0.0.1", port });
		s.once("connect", () => (s.destroy(), resolve(true)));
		s.once("error", () => resolve(false));
	});

/** The Node to write into a git clone's agent: the `node` on PATH when it is the one running (a Homebrew link survives an upgrade), else this one. */
function stableNode(): string {
	for (const d of (process.env.PATH ?? "").split(":")) {
		const p = path.join(d, "node");
		try {
			if (fs.realpathSync(p) === fs.realpathSync(process.execPath)) return p;
		} catch {}
	}
	return process.execPath;
}

/** This shell's environment over the settings of the agent that is installed (agentSettings). */
export function serviceShellEnv(env: NodeJS.ProcessEnv = process.env, platform = process.platform): NodeJS.ProcessEnv {
	return { ...agentSettings(env.HOME ?? "/", platform, env.BOTS_SERVICE_LABEL || DEFAULT_LABEL), ...env };
}

export function realServiceEnv(port: number, env: NodeJS.ProcessEnv = process.env): ServiceEnv {
	return {
		port,
		home: process.env.HOME ?? "/",
		uid: process.getuid?.() ?? 0,
		platform: process.platform,
		env,
		run: realRun,
		copy: copyOf(),
		node: stableNode(),
		out: (l) => console.log(l),
		err: (l) => console.error(l),
		listening,
		sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
	};
}
