// Whether something outside this process starts it again when it exits, decided conservatively: a restart from the Settings page ends the process
// and trusts a supervisor, and a process nothing restarts would stay down. So "supervised" is claimed only on evidence that it is this process the
// supervisor runs AND that the supervisor's own policy restarts it after an exit; anything less writes the file and tells the owner to restart by hand.
//   launchd: the parent is launchd (pid 1), XPC_SERVICE_NAME names a job, and the job's own `launchctl print` text (read only: it loads, unloads,
//            kickstarts and signals nothing) says that its pid is this process and that its properties line has `keepalive`. A terminal's children
//            inherit an `application.` name or "0", and an orphan of another job inherits that job's label, so only the label's own process passes.
//            A plist without KeepAlive prints no `keepalive` property and is not claimed; a KeepAlive with conditions (a dictionary: Crashed,
//            SuccessfulExit) is not claimed either, since it may not restart after exit 75.
//   systemd: INVOCATION_ID (set for each unit start), the parent's own name is systemd (a user unit's parent is the user manager, not pid 1),
//            SYSTEMD_EXEC_PID, which systemd 248 and later set to the pid it executed, is this process, and the unit (the last .service in this process's
//            cgroup) has `systemctl --user show -p Restart --value` of `always` or `on-failure`. Restart=no (the default), on-success, on-abnormal and
//            on-abort do not restart after exit 75, and a unit that cannot be found is not supervised.
//   declared: BOTS_SUPERVISED=restart-on-exit, set by the owner in their own supervisor (runit, a shell loop, a container's restart policy) to say
//             that it starts `node src/cli.ts up` again whenever it exits, whatever the status. Taken on the owner's word.
// Both templates (launchd/bots.plist KeepAlive true, systemd/bots.service Restart=always) pass; RESTART_STATUS (src/up.ts) is 75.
import { execFileSync } from "node:child_process";
import fs from "node:fs";

export type Supervisor = { kind: "launchd" | "systemd" | "declared"; label?: string };

export type SupervisorFacts = {
	env: NodeJS.ProcessEnv;
	pid: number;
	ppid: number;
	os: "darwin" | "linux" | "other";
	/** The name of the parent process, or undefined when it cannot be read. */
	parentName?: () => string | undefined;
	/** The text `launchctl print gui/<uid>/<label>` gives for the job with this label, or undefined. */
	launchctlPrint?: (label: string) => string | undefined;
	/** The text of /proc/self/cgroup, or undefined. */
	cgroup?: () => string | undefined;
	/** `systemctl --user show -p Restart --value <unit>`, or undefined when it cannot be asked. */
	restartPolicy?: (unit: string) => string | undefined;
};

/** What `launchctl print` says of a job: its pid, whether it is kept alive, and whether its KeepAlive has conditions. Only the job's own lines (one tab in) are read, never its environment's. */
export function readLaunchctl(out: string): { pid?: number; keepAlive: boolean; conditional: boolean } {
	const pid = /^\tpid = (\d+)\s*$/m.exec(out)?.[1];
	const props = /^\tproperties = (.*)$/m.exec(out)?.[1] ?? "";
	return { ...(pid ? { pid: Number(pid) } : {}), keepAlive: props.split("|").some((p) => p.trim() === "keepalive"), conditional: /^\tkeepalive = \{/im.test(out) };
}

/** The unit a process runs in: the last path segment of its cgroup that is a plain `name.service`. */
function unitOf(cgroup: string | undefined): string | undefined {
	const line = cgroup?.split("\n").find((l) => l.startsWith("0::")) ?? cgroup?.split("\n")[0];
	const last = line?.split("/").filter(Boolean).pop()?.trim();
	return last && /^[A-Za-z0-9:_.@\\-]+\.service$/.test(last) && !/^user@\d+\.service$/.test(last) ? last : undefined;
}

/**
 * What detection found: a supervisor that restarts this process, none (no supervisor's markers: started from a terminal, so no watcher restarts it),
 * or unknown (the markers are there but the supervisor could not be asked in time, so whether it restarts this process is not known).
 */
export type Detected = { state: "supervised"; sup: Supervisor } | { state: "none" } | { state: "unknown" };

const NONE: Detected = { state: "none" };
const UNKNOWN: Detected = { state: "unknown" };

export function detectSupervisor(f: SupervisorFacts): Detected {
	if (f.env.BOTS_SUPERVISED === "restart-on-exit") return { state: "supervised", sup: { kind: "declared" } };
	const label = f.env.XPC_SERVICE_NAME;
	if (f.os === "darwin" && f.ppid === 1 && label && label !== "0" && !label.startsWith("application.")) {
		const text = f.launchctlPrint?.(label);
		// The call timed out or failed: launchd may well supervise this process, and nothing here can say.
		if (text === undefined) return UNKNOWN;
		const job = readLaunchctl(text);
		return job.pid === f.pid && job.keepAlive && !job.conditional ? { state: "supervised", sup: { kind: "launchd", label } } : NONE;
	}
	if (f.os === "linux" && f.env.INVOCATION_ID && f.env.SYSTEMD_EXEC_PID === String(f.pid)) {
		const parent = f.parentName?.();
		if (parent === undefined) return UNKNOWN;
		if (parent !== "systemd") return NONE;
		const cgroup = f.cgroup?.();
		if (cgroup === undefined) return UNKNOWN;
		const unit = unitOf(cgroup);
		if (!unit) return NONE;
		const raw = f.restartPolicy?.(unit);
		if (raw === undefined) return UNKNOWN;
		const policy = raw.trim();
		return policy === "always" || policy === "on-failure" ? { state: "supervised", sup: { kind: "systemd", label: unit } } : NONE;
	}
	return NONE;
}

/** The facts of this process, read now. */
export function thisProcess(): SupervisorFacts {
	return {
		env: process.env,
		pid: process.pid,
		ppid: process.ppid,
		launchctlPrint: (label) => {
			try {
				return execFileSync("/bin/launchctl", ["print", `gui/${process.getuid?.() ?? 0}/${label}`], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
			} catch {
				return undefined;
			}
		},
		cgroup: () => {
			try {
				return fs.readFileSync("/proc/self/cgroup", "utf8");
			} catch {
				return undefined;
			}
		},
		restartPolicy: (unit) => {
			try {
				return execFileSync("systemctl", ["--user", "show", "-p", "Restart", "--value", unit], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
			} catch {
				return undefined;
			}
		},
		os: process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : "other",
		parentName: () => {
			try {
				return fs.readFileSync(`/proc/${process.ppid}/comm`, "utf8").trim();
			} catch {
				return undefined;
			}
		},
	};
}

/** How the page names a supervisor. */
export const supervisorName = (s: Supervisor): string => (s.kind === "launchd" ? "launchd" : s.kind === "systemd" ? "systemd" : "your supervisor");
