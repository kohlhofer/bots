// bots on Pi Durable.
//   node src/cli.ts up                    run the house (BOTS_HOUSE, default ~/Bots; BOTS_PORT overrides bots.yaml)
//   node src/cli.ts status                what the running runtime says
//   node src/cli.ts init [path] [flags]  make a house from house-template/ with the owner's name, a model block and the token
//   node src/cli.ts send <to> <text...>   a message from the owner into a persona's inbox
//   node src/cli.ts run <persona>         a manual run at the owner's priority
//   node src/cli.ts pause [persona] | resume [persona]   the owner's pause of one persona, or with no persona of the whole house
//   node src/cli.ts config check [--no-probe]  load bots.yaml, print the model it resolves to (no key) and ask the server; exit 1 file, 2 server
//   node src/cli.ts model [list | key <name> | set --kind k --id m ...]   the default model, chosen without the page (src/model-cli.ts)
//   node src/cli.ts migrate-reflect       remove every persona's own tidy-memory schedule (the weekly review does it)
//   node src/cli.ts connection list | set <name> [slot] | delete <name> [slot]
//                                         the secrets behind ~/.config/bots/connections.json, in the Keychain
//   node src/cli.ts plugins [folder]     load bots.yaml's plugins (or just that folder, listed or not) as the runtime would and list their tools; exit 1 when one does not load, a tool is left out or a persona names a tool none gives
//   node src/cli.ts browser setup        check the container tool, pull the browser's image, run a smoke test
//   node src/cli.ts version | update [--check] [--to <tag>] | open | service install|uninstall|status
//                                         what runs, a new release, a signed-in browser, the login agent (src/update-cli.ts, src/service.ts)
//   node src/cli.ts uninstall [--yes] [--delete-house]   what the installer put on this computer, listed, confirmed and removed (src/uninstall.ts)
//   node src/cli.ts backup [file] | restore <file> <new folder>   the house in one .tar.gz without keys, and a house from one (src/backup.ts)
//   node src/cli.ts skill import <persona> <path> [--name x] [--summary y] [--replace]
//                                         an agentskills.io SKILL.md, local and text only, as a persona's skill
//   node src/cli.ts fixture [--dir d] [--port n] [--model-url u [--model-id i] | --no-model] [--keep] [--json]
//                                         a throwaway house for a check on a free port, removed on Ctrl-C (src/fixture.ts)
//   node src/cli.ts persona export <persona> [folder|file.zip] | persona import <folder|file.zip|github url> [--as id]
//                                         a persona to share, and one shared, as a card on Approvals (src/persona-share.ts)
import "./pool-size.ts";
import fs from "node:fs";
import path from "node:path";
import { ensureToken, loadConfig, tokenPath } from "./config.ts";
import { backupCommand, restoreCommand } from "./backup.ts";
import { browserCommand } from "./browser-cli.ts";
import { CMD } from "./cmd-name.ts";
import { configCommand } from "./config-cli.ts";
import { connectionCommand } from "./connection-cli.ts";
import { fixtureCommand } from "./fixture.ts";
import { initCommand } from "./init.ts";
import { House, PERSONA, TOKEN, ulid } from "./house.ts";
import { modelCommand } from "./model-cli.ts";
import { pluginCommand } from "./plugin-cli.ts";
import { checkListener } from "./prove.ts";
import { migrateReflect } from "./reflect.ts";
import { skillCommand } from "./skill-import.ts";
import { personaCommand } from "./persona-share.ts";
import { realServiceEnv, serviceCommand, serviceShellEnv } from "./service.ts";
import { uninstallCommand } from "./uninstall.ts";
import { onCrash, startUp, type Started } from "./up.ts";
import { openCommand, updateCommand, versionCommand } from "./update-cli.ts";

const HELP = `bots: a house of personas on this computer. Usage: ${CMD} <command>

Every day
  open                        open bots in the browser, signed in
  status                      what is running, and whether the model answers (JSON)
  send <persona> <text>       write to a persona as you
  run <persona>               start a run now
  pause [persona]             hold one persona, or all of them; resume [persona] lifts it

Setting up
  model                       the model bots uses; model list, model set, model key choose one
  config check                check bots.yaml and ask the model's server
  plugins [folder]            load the plugins and list their tools, or check one folder
  connection list|set|delete  the secrets of your connections
  browser setup               get the container browser ready (macOS 26)
  init [path]                 make another house

Running
  service install|uninstall|start|stop|status   keep bots running from login
  up                          run bots in this terminal
  update [--check] [--to <tag>]                 take the newest release
  version                     what is installed
  backup [file]               the whole house in one file, also while bots runs; keys are not in it
  restore <file> <folder>     a house from a backup, in a new folder
  uninstall [--delete-house]  take bots off this computer; your house stays unless you say so

Sharing
  persona export <persona> [folder|file.zip]    persona import <folder|file.zip|GitHub address>
  skill import <persona> <path>

For work on bots itself: fixture (a throwaway house), migrate-reflect.
The house is ~/Bots, or BOTS_HOUSE. The guide: https://github.com/kohlhofer/bots/blob/main/docs/README.md`;

const houseDir = process.env.BOTS_HOUSE ?? path.join(process.env.HOME ?? "/", "Bots");
const [cmd, ...args] = process.argv.slice(2);

async function api(method: string, route: string, body?: unknown): Promise<unknown> {
	const cfg = loadConfig(houseDir);
	const token = ensureToken(tokenPath());
	// The status is open to anyone on this computer; everything else carries the token, and only to a listener that has it already.
	const open = method === "GET" && route === "/api/status";
	if (!open) await checkListener(token, cfg.port);
	const res = await fetch(`http://127.0.0.1:${cfg.port}${route}`, {
		method,
		redirect: "error",
		headers: { ...(open ? {} : { authorization: `Bearer ${token}` }), "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const out = await res.json();
	if (!res.ok) throw new Error(`${res.status}: ${(out as { error?: string }).error ?? JSON.stringify(out)}`);
	return out;
}

/** The port the house's bots listens on, or the default when bots.yaml cannot be read. */
function portOf(house = houseDir, env = process.env): number {
	try {
		return loadConfig(house, env).port;
	} catch {
		return Number(env.BOTS_PORT) || 7766;
	}
}

/** What `service` and `uninstall` work on: the house and port of the login agent that is there, unless this shell names others. */
function serviceEnv() {
	const env = serviceShellEnv();
	return realServiceEnv(portOf(env.BOTS_HOUSE ?? houseDir, env), env);
}

async function up(): Promise<void> {
	// One handler for a start that fails: reading bots.yaml, the lock and the port, and opening the runtime all throw to here (src/up.ts).
	let started: Started;
	onCrash();
	try {
		started = await startUp(houseDir);
	} catch (err) {
		console.error(`bots did not start: ${(err as Error).message}`);
		process.exit(1);
	}
	process.on("SIGTERM", () => void started.stop("SIGTERM"));
	process.on("SIGINT", () => void started.stop("SIGINT"));
}

function send(to: string | undefined, words: string[]): void {
	const house = new House(houseDir);
	if (!to || to === house.owner.id || !PERSONA.test(to) || !fs.existsSync(house.personaDir(to)) || !words.length) throw new Error("usage: send <persona> <text...>");
	const thread = process.env.BOTS_THREAD;
	if (thread !== undefined && !TOKEN.test(thread)) throw new Error(`bad thread ${JSON.stringify(thread)}`);
	const id = ulid();
	house.write({ id, from: house.owner.id, to, thread: thread ?? id, hop: 0, created: new Date().toISOString(), kind: "message" }, `${words.join(" ")}\n`);
	console.log(id);
}

switch (cmd) {
	case "init":
		process.exitCode = await initCommand(args, houseDir);
		break;
	case "up":
		await up();
		break;
	case "fixture":
		process.exitCode = await fixtureCommand(args);
		break;
	case "status":
		console.log(JSON.stringify(await api("GET", "/api/status"), null, 2));
		break;
	case "send":
		send(args[0], args.slice(1));
		break;
	case "run":
		console.log(JSON.stringify(await api("POST", "/api/runs", { persona: args[0] })));
		break;
	case "pause":
	case "resume":
		if (args.length > 1 || (args[0] !== undefined && !PERSONA.test(args[0]))) throw new Error(`usage: ${cmd} [persona]`);
		console.log(JSON.stringify(await api("POST", `/api/${cmd}`, args[0] === undefined ? { all: true } : { persona: args[0] })));
		break;
	case "migrate-reflect": {
		const lines = migrateReflect(new House(houseDir));
		console.log(lines.length ? lines.join("\n") : "Nothing to remove: no persona has a tidy-memory schedule.");
		break;
	}
	case "config":
		process.exitCode = await configCommand(houseDir, args);
		break;
	case "connection":
		process.exitCode = await connectionCommand(args);
		break;
	case "skill":
		process.exitCode = skillCommand(houseDir, args);
		break;
	case "persona": {
		let token: string | undefined;
		try {
			token = fs.readFileSync(tokenPath(), "utf8").trim();
		} catch {}
		process.exitCode = await personaCommand(new House(houseDir), args, { api, out: (l) => console.log(l), err: (l) => console.error(l), token });
		break;
	}
	case "browser":
		process.exitCode = await browserCommand(houseDir, args);
		break;
	case "plugins":
		process.exitCode = await pluginCommand(houseDir, args);
		break;
	case "version":
	case "--version":
		process.exitCode = versionCommand({ out: (l) => console.log(l) });
		break;
	case "update":
		process.exitCode = await updateCommand(args, { api, out: (l) => console.log(l), err: (l) => console.error(l), port: portOf() });
		break;
	case "open":
		process.exitCode = await openCommand({ api, out: (l) => console.log(l), err: (l) => console.error(l), port: portOf() });
		break;
	case "service":
		process.exitCode = await serviceCommand(args, serviceEnv());
		break;
	case "uninstall":
		process.exitCode = await uninstallCommand(args, serviceEnv());
		break;
	case "backup":
		process.exitCode = await backupCommand(houseDir, args, { out: (l) => console.log(l), err: (l) => console.error(l) });
		break;
	case "restore":
		process.exitCode = await restoreCommand(args, { out: (l) => console.log(l), err: (l) => console.error(l) });
		break;
	case "model":
		process.exitCode = await modelCommand(houseDir, args, { api, out: (l) => console.log(l), err: (l) => console.error(l) });
		break;
	case "help":
	case "--help":
	case "-h":
		console.log(HELP);
		break;
	default:
		console.error(cmd === undefined ? HELP : `bots has no command ${cmd}. ${CMD} help lists them.`);
		process.exit(2);
}
