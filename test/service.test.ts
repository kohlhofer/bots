// `bots service`: the login agent written and loaded for the owner. launchctl and systemctl are stand-ins that record what they were asked.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { agentEnv, agentSettings, plist, programOf, serviceCommand, serviceShellEnv, unit, type ServiceEnv } from "../src/service.ts";
import { detectSupervisor } from "../src/supervisor.ts";

function env(t: { after(f: () => void): void }, { loaded: wasLoaded, busy, bootFails, ...o }: Partial<ServiceEnv> & { loaded?: boolean; busy?: boolean; bootFails?: boolean } = {}) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "bots-service-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const ran: string[][] = [];
	const out: string[] = [];
	const err: string[] = [];
	let loaded = wasLoaded ?? false;
	const e: ServiceEnv = {
		home,
		uid: 501,
		platform: "darwin",
		env: { HOME: home },
		port: 7801,
		copy: { kind: "installed", root: path.join(home, ".local/share/bots"), tag: "v1.0.0", dir: path.join(home, ".local/share/bots/versions/v1.0.0") },
		node: "/opt/homebrew/bin/node",
		run: async (cmd, args) => {
			ran.push([path.basename(cmd), ...args]);
			if (args[0] === "print" || args[0] === "is-active" || args.includes("is-active")) return { code: loaded ? 0 : 1, out: "" };
			if (args[0] === "bootstrap") {
				if (bootFails) return { code: 5, out: "Bootstrap failed: 5: Input/output error" };
				loaded = true;
			}
			if (args[0] === "bootout") loaded = false;
			if (args.includes("enable")) loaded = true;
			return { code: 0, out: "" };
		},
		out: (l) => out.push(l),
		err: (l) => err.push(l),
		listening: async () => loaded || (busy ?? false),
		sleep: async () => {},
		...o,
	};
	return { e, ran, out, err, home };
}

test("install on a Mac writes the agent with KeepAlive and the launcher, loads it, and says where bots answers", async (t) => {
	const { e, ran, out, home } = env(t);
	assert.equal(await serviceCommand(["install"], e), 0);
	const file = path.join(home, "Library/LaunchAgents/local.bots.plist");
	const text = fs.readFileSync(file, "utf8");
	assert.match(text, /<key>KeepAlive<\/key>\n\t<true\/>/);
	assert.match(text, /<string>\/bin\/sh<\/string>\n\t\t<string>[^<]*\.local\/share\/bots\/bin\/launch<\/string>\n\t\t<string>up<\/string>/);
	assert.match(text, new RegExp(`<key>BOTS_HOUSE</key>\\n\\t\\t<string>${home}/Bots</string>`));
	assert.deepEqual(ran.filter((r) => r[1] !== "print"), [["launchctl", "bootstrap", "gui/501", file]]);
	assert.match(out.join("\n"), /bots answers on http:\/\/127\.0\.0\.1:7801\/\. Run bots open to sign in\./);
});

test("install again replaces a loaded agent: out, then in", async (t) => {
	const { e, ran } = env(t, { loaded: true });
	assert.equal(await serviceCommand(["install"], e), 0);
	assert.deepEqual(ran.filter((r) => r[1] !== "print").map((r) => r[1]), ["bootout", "bootstrap"]);
});

test("install refuses while something else answers on the port, so the agent does not fight a bots in a terminal", async (t) => {
	const { e, ran, err } = env(t, { busy: true });
	assert.equal(await serviceCommand(["install"], e), 1);
	assert.match(err.join(""), /Something already answers on port 7801: most likely bots started from a terminal/);
	assert.equal(ran.some((r) => r[1] === "bootstrap"), false);
});

test("install says why launchctl failed; uninstall unloads and removes the file and leaves the house", async (t) => {
	const failing = env(t, { bootFails: true });
	assert.equal(await serviceCommand(["install"], failing.e), 1);
	assert.match(failing.err.join(""), /launchctl could not load the agent: Bootstrap failed/);
	const { e, out, home } = env(t);
	fs.mkdirSync(path.join(home, "Bots"));
	await serviceCommand(["install"], e);
	assert.equal(await serviceCommand(["uninstall"], e), 0);
	assert.equal(fs.existsSync(path.join(home, "Library/LaunchAgents/local.bots.plist")), false);
	assert.ok(fs.existsSync(path.join(home, "Bots")));
	assert.match(out.at(-1)!, /Removed the login agent.*Your house is untouched/);
});

test("a clone's agent runs its own cli.ts with the Node given; BOTS_SERVICE_LABEL names another agent, and a bad one is refused", async (t) => {
	assert.deepEqual(programOf({ kind: "git", dir: "/src/bots" }, "/opt/homebrew/bin/node"), ["/opt/homebrew/bin/node", "/src/bots/src/cli.ts", "up"]);
	const { e, home } = env(t, { env: { BOTS_SERVICE_LABEL: "local.bots-test", BOTS_PORT: "7801" } });
	assert.equal(await serviceCommand(["install"], e), 0);
	assert.match(fs.readFileSync(path.join(home, "Library/LaunchAgents/local.bots-test.plist"), "utf8"), /<key>BOTS_PORT<\/key>\n\t\t<string>7801<\/string>/);
	const bad = env(t, { env: { BOTS_SERVICE_LABEL: "../x" } });
	assert.equal(await serviceCommand(["install"], bad.e), 64);
	assert.equal(await serviceCommand(["start"], bad.e), 64);
});

test("on Linux it writes a user unit with Restart=always and enables it", async (t) => {
	const { e, ran, home } = env(t, { platform: "linux" });
	assert.equal(await serviceCommand(["install"], e), 0);
	const text = fs.readFileSync(path.join(home, ".config/systemd/user/local.bots.service"), "utf8");
	assert.match(text, /^Restart=always$/m);
	assert.match(text, /^ExecStart=\/bin\/sh \S+\/bin\/launch up$/m);
	assert.deepEqual(ran.filter((r) => !r.includes("is-active")), [["systemctl", "--user", "show-environment"], ["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "enable", "--now", "local.bots"]]);
});

test("on Linux with no systemd user session it says how to run bots, leaves no unit file and answers its own exit code", async (t) => {
	const { e, err, home } = env(t, { platform: "linux", run: async () => ({ code: 1, out: "Failed to connect to bus" }) });
	assert.equal(await serviceCommand(["install"], e), 3);
	assert.match(err.join("\n"), /no systemd user session.*bots up/);
	assert.ok(!fs.existsSync(path.join(home, ".config/systemd")));
});

test("the agent it writes passes the supervisor check, so Apply and restart and Update work under it", () => {
	const text = plist("local.bots", ["/bin/sh", "/x/bin/launch", "up"], agentEnv({ home: "/Users/a", env: {}, platform: "darwin" }), "/Users/a/Library/Logs/bots.log", "/x");
	assert.match(text, /<key>KeepAlive<\/key>\n\t<true\/>/);
	const printed = "\tpid = 4242\n\tproperties = runatload | keepalive | inferred program\n";
	assert.deepEqual(detectSupervisor({ env: { XPC_SERVICE_NAME: "local.bots" }, pid: 4242, ppid: 1, os: "darwin", launchctlPrint: () => printed }), { state: "supervised", sup: { kind: "launchd", label: "local.bots" } });
	assert.match(unit(["/bin/sh", "/x y/launch", "up"], { HOME: "/h", BOTS_HOUSE: "/h/Bots", PATH: "/usr/bin" }, "/x"), /^ExecStart=\/bin\/sh "\/x y\/launch" up$/m);
});

test("install again waits for the old job to go before loading the new one, and tries bootstrap again on launchd's I/O error", async (t) => {
	let fails = 1;
	const x = env(t, { loaded: true });
	const run = x.e.run;
	let gone = 0;
	x.e.run = async (cmd, args, o) => {
		if (args[0] === "print" && gone < 2 && x.ran.some((r) => r[1] === "bootout")) {
			gone++;
			x.ran.push(["launchctl", "print"]);
			return { code: 0, out: "" };
		}
		if (args[0] === "bootstrap" && fails-- > 0) {
			x.ran.push(["launchctl", "bootstrap-failed"]);
			return { code: 5, out: "Bootstrap failed: 5: Input/output error" };
		}
		return run(cmd, args, o);
	};
	assert.equal(await serviceCommand(["install"], x.e), 0);
	const order = x.ran.map((r) => r[1]);
	assert.ok(order.indexOf("bootout") < order.lastIndexOf("print"), "it asked whether the old job was gone after bootout");
	assert.deepEqual(order.filter((o) => o.startsWith("bootstrap")), ["bootstrap-failed", "bootstrap"]);
});

test("stop unloads the agent and keeps its file; start loads it again; neither runs without an installed agent", async (t) => {
	const { e, ran, out, err, home } = env(t);
	assert.equal(await serviceCommand(["stop"], e), 1);
	assert.match(err.join("\n"), /No login agent is installed/);
	assert.equal(await serviceCommand(["start"], e), 1);
	assert.equal(await serviceCommand(["install"], e), 0);
	ran.length = 0;
	assert.equal(await serviceCommand(["stop"], e), 0);
	assert.ok(fs.existsSync(path.join(home, "Library/LaunchAgents/local.bots.plist")), "the file stays, so the next login starts bots");
	assert.deepEqual(ran.filter((r) => r[1] !== "print"), [["launchctl", "bootout", "gui/501/local.bots"]]);
	assert.match(out.at(-1)!, /Stopped bots\. It starts again when you log in/);
	ran.length = 0;
	assert.equal(await serviceCommand(["start"], e), 0);
	assert.deepEqual(ran.filter((r) => r[1] !== "print").map((r) => r[1]), ["bootstrap"]);
	assert.match(out.at(-1)!, /Started bots: it answers on http:\/\/127\.0\.0\.1:7801\//);
	ran.length = 0;
	assert.equal(await serviceCommand(["start"], e), 0);
	assert.equal(out.at(-1), "bots is already running.");
	assert.deepEqual(ran.filter((r) => r[1] !== "print"), [], "a running agent is left alone");
});

test("stop of an agent that is not loaded unloads nothing, and refuses to call a bots that answers from a terminal stopped", async (t) => {
	const outside = env(t, { busy: true });
	fs.mkdirSync(path.join(outside.home, "Library/LaunchAgents"), { recursive: true });
	fs.writeFileSync(path.join(outside.home, "Library/LaunchAgents/local.bots.plist"), "x");
	assert.equal(await serviceCommand(["stop"], outside.e), 1);
	assert.match(outside.err.join("\n"), /The login agent is not loaded.*port 7801 was started some other way/);
	assert.deepEqual(outside.ran.filter((r) => r[1] !== "print"), [], "no bootout");
	const quiet = env(t);
	fs.mkdirSync(path.join(quiet.home, "Library/LaunchAgents"), { recursive: true });
	fs.writeFileSync(path.join(quiet.home, "Library/LaunchAgents/local.bots.plist"), "x");
	assert.equal(await serviceCommand(["stop"], quiet.e), 0);
	assert.match(quiet.out.at(-1)!, /bots is not running: the login agent is not loaded/);
});

test("start refuses while a bots from a terminal holds the port; on Linux stop and start are systemctl's", async (t) => {
	const busy = env(t, { busy: true });
	fs.mkdirSync(path.join(busy.home, "Library/LaunchAgents"), { recursive: true });
	fs.writeFileSync(path.join(busy.home, "Library/LaunchAgents/local.bots.plist"), "x");
	assert.equal(await serviceCommand(["start"], busy.e), 1);
	assert.match(busy.err.join("\n"), /Something already answers on port 7801/);
	const { e, ran, home } = env(t, { platform: "linux", loaded: true });
	fs.mkdirSync(path.join(home, ".config/systemd/user"), { recursive: true });
	fs.writeFileSync(path.join(home, ".config/systemd/user/local.bots.service"), "x");
	let up = true;
	e.run = async (cmd, args) => {
		ran.push([path.basename(cmd), ...args]);
		if (args.includes("is-active")) return { code: up ? 0 : 3, out: "" };
		if (args[1] === "stop") up = false;
		if (args[1] === "start") up = true;
		return { code: 0, out: "" };
	};
	e.listening = async () => up;
	assert.equal(await serviceCommand(["stop"], e), 0);
	assert.equal(await serviceCommand(["start"], e), 0);
	assert.deepEqual(ran.filter((r) => !r.includes("is-active")), [["systemctl", "--user", "stop", "local.bots"], ["systemctl", "--user", "start", "local.bots"]]);
});

test("install and start answer 1 when bots never answers, and say where the log is", async (t) => {
	for (const [platform, log] of [["darwin", /~\/Library\/Logs\/bots\.log/], ["linux", /journalctl --user -u local\.bots/]] as const) {
		const { e, err } = env(t, { platform, listening: async () => false });
		assert.equal(await serviceCommand(["install"], e), 1);
		assert.match(err.join("\n"), /has not answered on port 7801 within a minute/);
		assert.match(err.join("\n"), log);
	}
});

test("the settings an agent was installed with are read back from its own file, odd characters included, and this shell's win", (t) => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "bots-service-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const house = `/Users/a/my "own" <house> & $more`;
	for (const platform of ["darwin", "linux"] as const) {
		const file = platform === "darwin" ? path.join(home, "Library/LaunchAgents/local.bots.plist") : path.join(home, ".config/systemd/user/local.bots.service");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const written = agentEnv({ home, env: { BOTS_HOUSE: house, BOTS_PORT: "7911" }, platform });
		fs.writeFileSync(file, platform === "darwin" ? plist("local.bots", ["/bin/sh"], written, "/l", "/c") : unit(["/bin/sh"], written, "/c"));
		assert.deepEqual(agentSettings(home, platform, "local.bots"), { BOTS_HOUSE: house, BOTS_PORT: "7911" });
		assert.equal(serviceShellEnv({ HOME: home }, platform).BOTS_HOUSE, house);
		assert.equal(serviceShellEnv({ HOME: home, BOTS_HOUSE: "/other" }, platform).BOTS_HOUSE, "/other");
	}
	assert.deepEqual(agentSettings(home, "linux", "local.none"), {});
});

test("the unit names the log of its own label", () => {
	assert.match(unit(["/bin/sh"], {}, "/x", "local.bots-two"), /`journalctl --user -u local\.bots-two`/);
	assert.match(unit(["/bin/sh"], {}, "/x"), /`journalctl --user -u local\.bots`/);
});
