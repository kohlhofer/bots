// shell(command, timeout_minutes?): one shell command on the computer bots runs on, for a persona that opts in with tools: [shell].
// Every command runs under srt (macOS Seatbelt) with a policy built for it from the persona's `bots.shell`
// (src/shell-box.ts): it writes work/, a scratch TMPDIR and the listed paths, reaches only the listed hosts, sees HOME,
// PATH, TMPDIR and the listed environment names, and starts in work/. It is replay-unsafe: a command
// cut off by a crash or a timeout comes back as timed_out or interrupted and the persona decides again.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineTool } from "@earendil-works/pi-durable";
import { bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { Broker } from "../broker.ts";
import type { Capability, ConnectionProxy } from "../connection-proxy.ts";
import { jobEnv } from "../jobs.ts";
import type { House } from "../house.ts";
import { cap, type Owner } from "../owner.ts";
import { effectiveRunsOn } from "../persona.ts";
import { host } from "../platform.ts";
import { realRunner } from "../sandbox.ts";
import { denialNote, shellBox, type ShellSpec } from "../shell-box.ts";
import { escapeControls } from "../text.ts";
import { caller, personaOf, text, type ToolEnv } from "./common.ts";
import { taint } from "./connections.ts";
import { backgroundMs, MAX_BACKGROUND } from "../ws-jobs.ts";
import { askPort, newPortCardId } from "../port-card.ts";

export const DEFAULT_TIMEOUT_MS = 10 * 60_000;
export const MAX_TIMEOUT_MS = 30 * 60_000;
// A runaway command must not fill memory before the timeout kills it; the cap is the house's 4 MB, as in exec.
export const MAX_CAPTURE = 4 * 1024 * 1024;

/** The per-command timeout: default 10 minutes, hard cap 30; an absent or non-positive value is the default. */
export const timeoutMs = (minutes: number | undefined) =>
	minutes !== undefined && Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes, 30) * 60_000 : DEFAULT_TIMEOUT_MS;

/** What lets a command reach its `bots.shell.connections`: the broker that holds their credentials and the proxy that adds them. */
export type ConnectionLink = {
	broker: Broker;
	proxy: ConnectionProxy;
	run?: string;
	/** Set when the command ends: a connection answered a request of it, so the run has read outside text (tainted). */
	served?: boolean;
};

export type ShellResult = { stdout: string; stderr: string; exit_code: number | null; timed_out: boolean };

/** What a container shell says when its bot holds a secret, which the container does not carry yet: the command is not run, and never on the Mac instead. */
export const secretsInContainer = (owner: Owner): string => `Not run: this bot's shell holds a secret and runs in a container; that comes to containers in a later step. Do not retry. Tell ${owner.id} with bots_ask.`;

/** What a shell call says where this computer cannot run one (src/platform.ts): not run, and never on another sandbox instead. */
export const shellNotHere = (why: string, owner: Owner): string => `Not run: ${why} Do not retry. Tell ${owner.id} with bots_ask.`;

/**
 * The hosts a container command may reach, or undefined for any public https site. A run that has read outside text (a
 * connection's answer made it tainted, a page made it browsed) reaches only the persona's own public `bots.shell.hosts`, none
 * listed meaning none: text of that kind must not be able to send what the persona can read to any site.
 */
export function containerHosts(run: { tainted?: boolean; browsed?: boolean } | undefined, shell: ShellSpec | undefined): string[] | undefined {
	return run?.tainted || run?.browsed ? [...(shell?.hosts ?? [])] : undefined;
}

/** Where the settings file of each running command sits: in runs/, which no sandbox reads or writes. */
export const shellSettingsDir = (house: House) => path.join(house.runsDir(), ".srt-shell");

let realGit: string | undefined;
/** The git xcrun's /usr/bin/git shim stands for: the shim writes a cache to the runtime's temp folder, closed in here. */
function gitBinary(): string | undefined {
	// Only a success is kept: a slow xcrun on a cold boot is asked again by the next command. xcrun is a Mac's: nothing is run elsewhere.
	if (realGit === undefined && host().os === "darwin")
		try {
			realGit = execFileSync("/usr/bin/xcrun", ["--find", "git"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim() || undefined;
		} catch {}
	return realGit;
}

/**
 * The status file the outer shell wrote, at most 16 bytes, or "". The command can write the scratch too, so this never
 * follows a link and never opens anything but a regular file: a FIFO there would block the runtime's only thread.
 */
function readStatus(file: string): string {
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		if (!fs.fstatSync(fd).isFile()) return "";
		const buf = Buffer.alloc(16);
		return buf.subarray(0, fs.readSync(fd, buf, 0, 16, 0)).toString("utf8").trim();
	} catch {
		return "";
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

/** The prefix of each command's scratch folder in the runtime's temp folder. */
export const SCRATCH_PREFIX = "bots-shell-";

/** Scratch folders a killed runtime left, older than the longest command: removed at startup. Returns how many. */
export function sweepScratch(now = Date.now()): number {
	let n = 0;
	let names: string[] = [];
	try {
		names = fs.readdirSync(os.tmpdir());
	} catch {
		return 0;
	}
	for (const name of names) {
		if (!name.startsWith(SCRATCH_PREFIX)) continue;
		const p = path.join(os.tmpdir(), name);
		try {
			if (now - fs.lstatSync(p).mtimeMs < 2 * MAX_TIMEOUT_MS) continue;
			fs.rmSync(p, { recursive: true, force: true });
			n++;
		} catch {}
	}
	return n;
}

/**
 * The command's whole environment: HOME, PATH (no house entries; the scratch's bin/ first, which holds the real git),
 * TMPDIR (the scratch's tmp/) and the names listed.
 */
export function shellEnv(houseRoot: string, spec: ShellSpec | undefined, scratch: string): Record<string, string> {
	const base = jobEnv(houseRoot);
	const env: Record<string, string> = { HOME: base.HOME, PATH: `${path.join(scratch, "bin")}:${base.PATH}`, TMPDIR: path.join(scratch, "tmp") };
	for (const name of spec?.env ?? []) {
		const v = process.env[name];
		if (v !== undefined && name !== "OMLX_API_KEY" && !name.startsWith("BOTS_")) env[name] = v;
	}
	return env;
}

/**
 * The outer shell every command runs in, inside the sandbox: $1 is the command, $2 the status file, $3 a folder of
 * secret files. It exports each secret under its file's name and removes the folder before the command starts: a
 * secret is never in the environment of srt's own process, which runs outside the sandbox, where any sandboxed command
 * could read it (KERN_PROCARGS2, measured), only in the sandboxed processes'. It records the
 * command's own status (srt reports a SIGTERM death as 0), then kills every process left in this sandbox with
 * `kill -KILL -1`: Seatbelt lets a sandboxed process signal only its own sandbox (measured with SIGCONT and an outside
 * canary), so a double-forked process that left the group dies too, and nothing outside it can. It reaps only when it
 * can tell it is sandboxed (srt's marker set and the home folder unreadable). A timeout's SIGTERM reaps the same way.
 */
const WRAPPER = [
	'reap() { [ "$SANDBOX_RUNTIME" = 1 ] && ! ls "$HOME" >/dev/null 2>&1 && kill -KILL -1 2>/dev/null; }',
	"trap 'reap; exit 143' TERM INT HUP",
	'if [ -d "$3" ]; then for f in "$3"/*; do [ -f "$f" ] && export "${f##*/}=$(cat "$f")"; done; rm -rf "$3"; fi',
	'/bin/sh -c "$1" & wait $!',
	"s=$?",
	'echo "$s" > "$2"',
	"reap",
	'exit "$s"',
].join("\n");

/** Where the owner keeps the shell's secrets, one file each; BOTS_TEST_SECRETS_DIR points node:test runs elsewhere. */
export const secretsDir = () => (process.env.NODE_TEST_CONTEXT && process.env.BOTS_TEST_SECRETS_DIR) || path.join(os.homedir(), ".config", "bots", "secrets");
const MAX_SECRET = 16 * 1024;

/**
 * One secret, read for one command: a regular file (no link), the owner's own, readable by no one else (0600 or tighter), at
 * most 16 KB, its value without the final newline. Otherwise why not, in a line that names the file to make.
 */
export function readSecret(dir: string, name: string, owner: string): { value?: string; why?: string } {
	const file = path.join(dir, name);
	const shown = file.startsWith(`${os.homedir()}/`) ? `~${file.slice(os.homedir().length)}` : file;
	const fix = `${cap(owner)} must create ${shown} holding the value alone, mode 600`;
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		const st = fs.fstatSync(fd);
		if (!st.isFile()) return { why: `${shown} is not a regular file; ${fix}` };
		if (typeof process.getuid === "function" && st.uid !== process.getuid()) return { why: `${shown} is not ${owner}'s; ${fix}` };
		if (st.mode & 0o077) return { why: `${shown} is readable by others (chmod 600 ${shown})` };
		// An ACL can open a 0600 file to others; ls -le lists its entries as " 0: ...".
		if (/^\s*\d+: /m.test(execFileSync("/bin/ls", ["-le", file], { encoding: "utf8", timeout: 5000 }))) return { why: `${shown} has an ACL (chmod -N ${shown})` };
		if (st.size > MAX_SECRET) return { why: `${shown} is over 16 KB` };
		const buf = Buffer.alloc(st.size);
		const value = buf
			.subarray(0, fs.readSync(fd, buf, 0, st.size, 0))
			.toString("utf8")
			.replace(/\r?\n$/, "");
		return value ? { value } : { why: `${shown} is empty; ${fix}` };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		return { why: code === "ENOENT" ? `${shown} does not exist; ${fix}` : code === "ELOOP" ? `${shown} is a symlink; ${fix}` : `${shown} cannot be read (${code ?? "error"})` };
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

/**
 * Whether a command the runner reports as stopped had in fact ended on its own: its wrapper process had exited before the
 * stop fired (the runner saw that; a command cannot fake it by writing the status file and hanging) and the status
 * file holds an exit code a command can end with.
 */
export function endedOnItsOwn(r: { endedBeforeKill?: boolean }, status: string): boolean {
	const n = Number(status);
	return r.endedBeforeKill === true && status !== "" && Number.isInteger(n) && n >= 0 && n <= 128;
}

/**
 * One command through /bin/sh in the persona's sandbox, in its own process group, so a timeout (or an aborted run)
 * kills the command and everything it started. `exit_code` is null when the command was killed. Output is capped at
 * MAX_CAPTURE. NO_PROXY is unset inside: srt exempts loopback and private ranges from its proxy, where the sandbox then
 * refuses them; without it every connection goes through the proxy and its host list, `127.0.0.1:8199` included.
 */
export async function runShell(house: House, persona: string, spec: ShellSpec | undefined, command: string, ms: number, signal?: AbortSignal, link?: ConnectionLink): Promise<ShellResult> {
	let scratch: string | undefined;
	let cap: Capability | undefined;
	try {
		scratch = fs.mkdtempSync(path.join(os.tmpdir(), SCRATCH_PREFIX));
		scratch = fs.realpathSync.native(scratch);
		fs.mkdirSync(path.join(scratch, "tmp"));
		fs.mkdirSync(path.join(scratch, "bin"));
		const git = gitBinary();
		// A script, not a symlink: git finds its helpers (remote-https, upload-pack) next to the binary it was run as.
		if (git) fs.writeFileSync(path.join(scratch, "bin", "git"), `#!/bin/sh\nexec ${JSON.stringify(git)} "$@"\n`, { mode: 0o755 });
		fs.mkdirSync(path.join(house.root, "work"), { recursive: true });
		// The connections it was given: each one's credential is read now (so a missing one is said, and masked in the output),
		// then one capability for this command alone is minted. The proxy is reached only through the listed loopback address.
		const usable: string[] = [];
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
		const proxyHost = usable.length && link ? await link.proxy.start() : undefined;
		const box = shellBox(house.root, persona, spec, scratch, proxyHost);
		// The command could overwrite the status file, which only misreports its own exit.
		const status = path.join(scratch, "status");
		const env = shellEnv(house.root, spec, scratch);
		if (proxyHost && link) {
			cap = link.proxy.mint({ persona, connections: usable, run: link.run });
			// The capability is in these files (mode 600, in the command's scratch) and nowhere else: never in argv or the
			// environment, where any sandboxed process could read it. curl takes the config file (-K) or the netrc.
			const files: Record<string, [string, string]> = {
				CONNECTIONS_TOKEN_FILE: ["connections-token", cap.token],
				CONNECTIONS_CURLRC: ["connections-curlrc", `user = "bots:${cap.token}"\n`],
				CONNECTIONS_NETRC: ["connections-netrc", `machine 127.0.0.1 login bots password ${cap.token}\n`],
			};
			for (const [name, [file, content]] of Object.entries(files)) {
				fs.writeFileSync(path.join(scratch, file), content, { mode: 0o600 });
				env[name] = path.join(scratch, file);
			}
			env.CONNECTIONS_URL = `http://${proxyHost}`;
			// git: no other helper (an empty value drops Xcode's keychain one), ours for the proxy's address, and each granted
			// connection's https URL rewritten to the proxy, so the clone's remote stays as the owner set it and holds no credential.
			const git: [string, string][] = [
				["credential.helper", ""],
				[`credential.http://${proxyHost}.helper`, `!f() { test "$1" = get && printf 'username=bots\\npassword=%s\\n' "$(cat "$CONNECTIONS_TOKEN_FILE")"; }; f`],
				...usable.flatMap((n): [string, string][] => {
					const d = link.broker.get(n);
					return d?.type === "api" ? [[`url.http://${proxyHost}/${n}.insteadOf`, d.base_url]] : [];
				}),
			];
			env.GIT_CONFIG_COUNT = String(git.length);
			git.forEach(([k, v], i) => {
				env[`GIT_CONFIG_KEY_${i}`] = k;
				env[`GIT_CONFIG_VALUE_${i}`] = v;
			});
		}
		const secretDir = path.join(scratch, "secrets");
		const secrets: [string, string][] = [];
		const missing: string[] = [];
		for (const name of spec?.secrets ?? []) {
			const s = readSecret(secretsDir(), name, house.owner.name);
			if (s.value === undefined) missing.push(`secret ${name} is not set: ${s.why}.`);
			else {
				fs.mkdirSync(secretDir, { recursive: true, mode: 0o700 });
				fs.writeFileSync(path.join(secretDir, name), s.value, { mode: 0o600 });
				secrets.push([name, s.value]);
			}
		}
		// A secret the command prints (an error quoting a URL, say) reaches the persona as its name, not its value; one
		// shorter than 8 characters is not masked, as it would mask ordinary text.
		const mask = (t: string) => {
			let out = secrets.reduce((acc, [name, v]) => (v.length >= 8 ? acc.split(v).join(`[secret ${name}]`) : acc), t);
			// The credentials of its connections, and its own capability, never reach the persona in output.
			for (const n of usable) out = link!.broker.redact(n, out);
			return cap ? out.split(cap.token).join("[secret connections]") : out;
		};
		let stdout = "";
		let stderr = "";
		const r = await realRunner(shellSettingsDir(house))(
			{
				file: "/usr/bin/env",
				args: ["-u", "NO_PROXY", "-u", "no_proxy", "/bin/sh", "-c", WRAPPER, "sh", command, status, secretDir],
				cwd: box.writable[0],
				env,
				timeoutMs: ms,
				sandbox: box.policy,
				onStdout: (c) => {
					if (stdout.length < MAX_CAPTURE) stdout += c;
				},
				onStderr: (c) => {
					if (stderr.length < MAX_CAPTURE) stderr += c;
				},
			},
			signal ?? new AbortController().signal,
		);
		let killed = r.timedOut || r.aborted;
		let code: number | null = killed ? null : r.code;
		// The pipes can close a second after the command ended (a background process holds them), and the timer or the abort may fire in that gap. The wrapper process having exited before the kill is what says the command ended (a command cannot fake that; it can write the status file), and the status file then gives its own exit code, up to 128. A command cut down mid-run keeps the wrapper alive until the kill.
		const finished = killed && endedOnItsOwn(r, readStatus(status));
		if (finished) killed = false;
		if (!killed) {
			const raw = readStatus(status);
			if (raw !== "" && Number.isInteger(Number(raw))) code = Number(raw);
			// srt or the spawn failed before the command ran: say why, from what the runner kept.
			if (r.code === null && !stdout && !stderr) stderr = r.out;
		}
		// The reap's SIGKILL can reach the outer shell itself; srt then says so, which is not the command's doing.
		stderr = stderr.replace(/\n?Process killed by signal: SIGKILL\n?$/, "\n");
		const notes = [
			box.dropped.length ? `[sandbox] Left out of this command: ${box.dropped.join("; ")}.` : "",
			...missing.map((m) => `[sandbox] The ${m}`),
			...unusable.map((m) => `[sandbox] The ${m}`),
			denialNote(code === 0 ? stderr : `${stderr}\n${stdout}`, box, house.owner) ?? "",
		].filter(Boolean);
		return { stdout: mask(stdout.trim()), stderr: mask([stderr.trim(), ...notes].filter(Boolean).join("\n")), exit_code: code, timed_out: finished ? false : r.timedOut };
	} catch (err) {
		return { stdout: "", stderr: `Not run: ${(err as Error).message}`, exit_code: null, timed_out: false };
	} finally {
		// The capability ends with the command, and what it still has in flight is aborted.
		if (cap?.served() && link) link.served = true;
		cap?.revoke();
		if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
	}
}

export function shellTool(env: ToolEnv) {
	const here = env.notHere?.("shell");
	return defineTool({
		name: "shell",
		description: here
			? `A shell command cannot run on this computer: ${here} A call is not run; do not retry. If a task needs a command, tell ${env.house.owner.id} with bots_ask.`
			: `Run one shell command on the computer bots runs on as ${env.house.owner.name}, in the sandbox the house guide describes. git, python3, the house's scripts, anything /bin/sh does inside those limits. One command per call; long work is one command (a loop), not several calls. timeout_minutes caps the run (default 10, at most 30) and a timed-out command is killed. Returns {stdout, stderr, exit_code, timed_out} as JSON; exit_code is null when killed. A refused path or host adds a [sandbox] line to stderr. Only in a workspace: background: true starts the command and returns at once with its job id; its output goes to a log file in the workspace and a message comes when it ends (timeout_minutes then defaults to 240, at most 1440). list_jobs: true lists your running background commands, stop_job: "<id>" stops one. share_port: <port> with why asks ${env.house.owner.name} on a card to open that port of your workspace on this Mac.`,
		parameters: obj({
			command: opt(str({ description: "The one command to run, e.g. `git -C ~/knowledge pull --ff-only`." })),
			timeout_minutes: opt(num({ description: "Kill the command after this many minutes. Default 10, at most 30; for a background command default 240, at most 1440." })),
			background: opt(bool({ description: "Workspace only: run it in the background and return at once; a message comes when it ends." })),
			list_jobs: opt(bool({ description: "Workspace only: list your running background commands instead of running one." })),
			stop_job: opt(str({ description: "Workspace only: the id of a background command to stop, instead of running one." })),
			share_port: opt(num({ description: "Workspace only: ask the owner, on a card, to open this port of your workspace (a dev server) on this Mac." })),
			why: opt(str({ description: "With share_port: one line saying what the owner will see there." })),
		}),
		// A command cut off by a crash or a timeout is not rerun: the result says what happened and the persona decides.
		replay: "unsafe",
		execute: async ({ command, timeout_minutes, background, list_jobs, stop_job, share_port, why }, api, context) => {
			const cmd = String(command ?? "").trim();
			const jobCall = background === true || list_jobs === true || (typeof stop_job === "string" && stop_job !== "") || share_port !== undefined;
			if (!cmd && !jobCall) return text("Not run: give a command.");
			const id = personaOf(await caller(api, context));
			const persona = id ? env.personas().personas.get(id) : undefined;
			if (!id || !persona?.tools.includes("shell")) return text("Not run: shell is not one of your tools.");
			if (jobCall) {
				if (effectiveRunsOn(persona) !== "workspace") return text(`Not run: background commands need a workspace of your own, which only ${env.house.owner.name} can give you, on your Setup page.`);
				if (share_port !== undefined) {
					if (!env.portCards) return text("Not asked: port cards are not set up in this runtime.");
					const c = await caller(api, context);
					const fixed = await api.memo<{ id: string; asked_at: string }>("port-card", newPortCardId(env.portCards.now()), context);
					return text(askPort(env.portCards, fixed, id, c.run?.runId ?? "", Number(share_port), String(why ?? "")));
				}
				if (!env.bgJobs) return text("Not run: background commands are not set up in this runtime.");
				if (list_jobs === true) return text(JSON.stringify({ running: env.bgJobs.running(id).map((j) => ({ id: j.id, command: j.command, started: j.started, log: j.log })), at_most: MAX_BACKGROUND }));
				if (typeof stop_job === "string" && stop_job !== "") return text(env.bgJobs.stop(id, stop_job.trim()) ? JSON.stringify({ stopping: stop_job.trim(), note: "A message comes when it has ended." }) : `Not stopped: you have no running background command ${escapeControls(stop_job.slice(0, 40))}. list_jobs: true lists them.`);
				if (!cmd) return text("Not run: give a command.");
				if (persona.shell?.secrets.length) return text(secretsInContainer(env.house.owner));
				const run = (await caller(api, context)).run;
				const link: ConnectionLink | undefined = env.broker && env.proxy ? { broker: env.broker, proxy: env.proxy, ...(run ? { run: run.runId } : {}) } : undefined;
				const hosts = containerHosts(run, persona.shell);
				env.log(`EVENT shell background ${escapeControls(cmd.slice(0, 80))}`);
				const r = await env.bgJobs.start(id, persona.shell, cmd, backgroundMs(timeout_minutes === undefined ? undefined : Number(timeout_minutes)), link, { ...(run ? { run: run.runId } : {}), ...(hosts ? { hosts } : {}) });
				return text(r.ok ? JSON.stringify({ job: r.rec.id, started: true, log: r.rec.log, note: "Runs in the background; a message comes when it ends. Read its log with a command meanwhile." }) : `Not run: ${r.why}`);
			}
			env.log(`EVENT shell ${escapeControls(cmd.slice(0, 80))}`);
			const run = (await caller(api, context)).run;
			const link: ConnectionLink | undefined = env.broker && env.proxy ? { broker: env.broker, proxy: env.proxy, ...(run ? { run: run.runId } : {}) } : undefined;
			let r: ShellResult;
			// Where this computer cannot run a shell at all (src/platform.ts), the answer is the one the prompt gives, whichever place the persona works in; no sandbox is started and nothing is written for one.
			const here = env.notHere?.("shell");
			if (here) r = { stdout: "", stderr: shellNotHere(here, env.house.owner), exit_code: null, timed_out: false };
			// A bot that works in a container never falls back to the Mac: when the container cannot run the command, it is not run.
			else if (effectiveRunsOn(persona) === "workspace") {
				if (!env.workspaces) r = { stdout: "", stderr: "Not run: workspaces are not set up in this runtime.", exit_code: null, timed_out: false };
				else if (persona.shell?.secrets.length) r = { stdout: "", stderr: secretsInContainer(env.house.owner), exit_code: null, timed_out: false };
				else {
					const hosts = containerHosts(run, persona.shell);
					r = await env.workspaces.run(env.house, id, persona.shell, cmd, timeoutMs(Number(timeout_minutes)), context.abortSignal, link, { ...(run ? { run: run.runId } : {}), ...(hosts ? { hosts } : {}) });
				}
			} else if (effectiveRunsOn(persona) === "container") {
				if (!env.boxes) r = { stdout: "", stderr: "Not run: the container shell is not set up in this runtime.", exit_code: null, timed_out: false };
				else if (persona.shell?.secrets.length) r = { stdout: "", stderr: secretsInContainer(env.house.owner), exit_code: null, timed_out: false };
				else {
					const hosts = containerHosts(run, persona.shell);
					r = await env.boxes.run(env.house, id, persona.shell, cmd, timeoutMs(Number(timeout_minutes)), context.abortSignal, link, { ...(run ? { run: run.runId } : {}), ...(hosts ? { hosts } : {}) });
				}
			} else r = await runShell(env.house, id, persona.shell, cmd, timeoutMs(Number(timeout_minutes)), context.abortSignal, link);
			// What a connection answered a command is outside text, as a connection_call result is: the run may not write unasked from here on.
			if (link?.served && run) await taint(api as never, context);
			return text(JSON.stringify(r));
		},
	});
}
