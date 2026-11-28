import assert from "node:assert/strict";
import { test } from "node:test";
import { detectSupervisor as detect, type SupervisorFacts } from "../src/supervisor.ts";

/** The supervisor claimed; {kind: "unknown"} when it could not be asked; undefined when there is none. */
const detectSupervisor = (f: SupervisorFacts): { kind?: string; label?: string } | undefined => {
	const d = detect(f);
	return d.state === "supervised" ? d.sup : d.state === "unknown" ? { kind: "unknown" } : undefined;
};
const facts = (over: Partial<SupervisorFacts> & { env?: NodeJS.ProcessEnv }): SupervisorFacts => ({ env: {}, pid: 900, ppid: 4242, os: "darwin", ...over });

// `launchctl print` text, made up: the real one carries the job's environment, which no test needs to hold. Only the lines the parser reads are here.
const printed = (o: { pid?: number; properties?: string; extra?: string } = {}) =>
	`gui/501/local.bots = {\n\tactive count = 1\n\tstate = running\n\n\tenvironment = {\n\t\tPATH => /usr/bin\n\t}\n\n\truns = 3\n${o.pid === undefined ? "" : `\tpid = ${o.pid}\n`}\tlast exit code = 0\n${o.extra ?? ""}\n\tjob state = running\n\n\tproperties = ${o.properties ?? "keepalive | runatload | inferred program"}\n}\n`;
const job = (text: string | undefined) => (label: string) => (label === "local.bots" ? text : undefined);

test("launchd is claimed only for the process launchd itself says runs the job, and only when the job is kept alive: not a terminal's child, an orphan, or a job with no KeepAlive", () => {
	const env = { XPC_SERVICE_NAME: "local.bots" };
	assert.deepEqual(detectSupervisor(facts({ ppid: 1, env, launchctlPrint: job(printed({ pid: 900 })) })), { kind: "launchd", label: "local.bots" });
	assert.equal(detectSupervisor(facts({ ppid: 1, env, launchctlPrint: job(printed({ pid: 777 })) })), undefined, "an orphan of the job that inherited its label: launchd says the job is another pid");
	assert.deepEqual(detectSupervisor(facts({ ppid: 1, env, launchctlPrint: () => undefined })), { kind: "unknown" }, "launchd cannot be asked (timed out or failed): not the same as no supervisor");
	assert.equal(detectSupervisor(facts({ ppid: 4242, env, launchctlPrint: job(printed({ pid: 900 })) })), undefined, "a shell's child that inherited a label");
	assert.equal(detectSupervisor(facts({ ppid: 1, env: { XPC_SERVICE_NAME: "application.com.apple.Terminal.123" }, launchctlPrint: () => printed({ pid: 900 }) })), undefined, "an orphan from a terminal");
	assert.equal(detectSupervisor(facts({ ppid: 1, env: { XPC_SERVICE_NAME: "0" }, launchctlPrint: () => printed({ pid: 900 }) })), undefined);
	assert.equal(detectSupervisor(facts({ ppid: 1, env: {}, launchctlPrint: () => printed({ pid: 900 }) })), undefined);
	assert.equal(detectSupervisor(facts({ ppid: 1, os: "linux", env, launchctlPrint: job(printed({ pid: 900 })) })), undefined, "the label means launchd on a Mac only");
});

test("launchd: restart on exit is read from the job's properties line; a plist with no KeepAlive, or a conditional one, is not supervision", () => {
	const env = { XPC_SERVICE_NAME: "local.bots" };
	const at = (text: string) => detectSupervisor(facts({ ppid: 1, env, launchctlPrint: job(text) }));
	assert.equal(at(printed({ pid: 900, properties: "runatload | inferred program | managed LWCR" }))?.kind, undefined, "RunAtLoad alone starts it once and never again");
	assert.equal(at(printed({ pid: 900, properties: "" }))?.kind, undefined);
	assert.equal(at(printed({ pid: 900 }).replace(/\tproperties = .*\n/, ""))?.kind, undefined, "no properties line at all");
	assert.equal(at(printed({ pid: 900, properties: "keepalive | runatload" }))?.kind, "launchd");
	assert.equal(at(printed({ pid: 900, properties: "runatload|keepalive" }))?.kind, "launchd", "no spaces around the bar");
	assert.equal(at(printed({ pid: 900, properties: "notkeepalive | runatload" }))?.kind, undefined, "the whole word");
	assert.equal(at(printed({ pid: 900, extra: "\tkeepalive = {\n\t\t\"Crashed\" => true\n\t}\n" }))?.kind, undefined, "a KeepAlive with conditions is not claimed: it may not restart on exit 75");
	// A line of the job's environment that looks like the others is not read as one.
	assert.equal(at(printed({ pid: 900, properties: "runatload", extra: "\tenvironment = {\n\t\tproperties = keepalive\n\t}\n" }))?.kind, undefined);
});

test("systemd is claimed for a unit's own process whose Restart= is always or on-failure: INVOCATION_ID, a parent called systemd, SYSTEMD_EXEC_PID equal to this pid, and the policy", () => {
	const unit = "bots.service";
	const linux = { os: "linux" as const, ppid: 912, parentName: () => "systemd", cgroup: () => "0::/user.slice/user-1000.slice/user@1000.service/app.slice/bots.service\n", restartPolicy: (u: string) => (u === unit ? "always" : undefined) };
	const env = { INVOCATION_ID: "abc", SYSTEMD_EXEC_PID: "900" };
	assert.deepEqual(detectSupervisor(facts({ ...linux, env })), { kind: "systemd", label: unit });
	assert.equal(detectSupervisor(facts({ ...linux, env, restartPolicy: () => "on-failure" }))?.kind, "systemd", "exit 75 is a failure to it");
	for (const policy of ["no", "on-success", "on-abnormal", "on-abort", "on-watchdog", ""]) assert.equal(detectSupervisor(facts({ ...linux, env, restartPolicy: () => policy })), undefined, `Restart=${policy}`);
	assert.deepEqual(detectSupervisor(facts({ ...linux, env, restartPolicy: () => undefined })), { kind: "unknown" }, "systemctl timed out or failed");
	assert.deepEqual(detectSupervisor(facts({ ...linux, env, cgroup: () => undefined })), { kind: "unknown" }, "the cgroup cannot be read");
	assert.equal(detectSupervisor(facts({ ...linux, env, cgroup: () => "0::/user.slice/user-1000.slice/session-3.scope\n" })), undefined, "a login session's scope is no unit");
	assert.equal(detectSupervisor(facts({ ...linux, env, cgroup: () => "0::/system.slice/evil name.service\n" })), undefined, "only a plain unit name is asked about");
	assert.equal(detectSupervisor(facts({ ...linux, env: { ...env, SYSTEMD_EXEC_PID: "801" } })), undefined, "an orphan of another unit's process inherited its parent's pid");
	assert.equal(detectSupervisor(facts({ ...linux, env: { INVOCATION_ID: "abc" } })), undefined, "systemd before 248 sets no SYSTEMD_EXEC_PID: nothing is claimed");
	assert.equal(detectSupervisor(facts({ ...linux, env, parentName: () => "bash" })), undefined);
	assert.equal(detectSupervisor(facts({ ...linux, env: { SYSTEMD_EXEC_PID: "900" } })), undefined);
	assert.deepEqual(detectSupervisor(facts({ ...linux, env, parentName: undefined })), { kind: "unknown" }, "a parent that cannot be read, with the unit's markers present");
});

test("an owner's own supervisor is claimed only when it says it restarts on any exit", () => {
	assert.deepEqual(detectSupervisor(facts({ env: { BOTS_SUPERVISED: "restart-on-exit" } })), { kind: "declared" });
	for (const v of ["1", "true", "yes", ""]) assert.equal(detectSupervisor(facts({ env: { BOTS_SUPERVISED: v } })), undefined, JSON.stringify(v));
});

test("three outcomes, told apart: supervised, none (no marker of any supervisor), unknown (markers present, the supervisor could not be asked)", () => {
	const env = { XPC_SERVICE_NAME: "local.bots" };
	assert.equal(detect(facts({ ppid: 1, env, launchctlPrint: job(printed({ pid: 900 })) })).state, "supervised");
	assert.deepEqual(detect(facts({ ppid: 4242, env: {} })), { state: "none" }, "started from a terminal");
	assert.deepEqual(detect(facts({ ppid: 1, env: { XPC_SERVICE_NAME: "application.com.apple.Terminal.1" }, launchctlPrint: () => undefined })), { state: "none" }, "a terminal's orphan is not asked about");
	assert.deepEqual(detect(facts({ ppid: 1, env, launchctlPrint: () => undefined })), { state: "unknown" });
});
