// A stand-in for Apple's `container` CLI in `dir`, for the container shell (src/shell-container.ts); test/browser-fake.ts is the
// browser's and is left alone. It keeps its containers as files (c-<name>.json with the pid of a helper process whose argv carries
// `--uuid <name>`, which is what a real container's runtime looks like to `pgrep -f`), logs every argv to `dir/argv.log`, and
// always lists `hermes`, which nothing of ours may touch. A file `c-<name>.json` with `fixture: true` is listed as it stands and
// `delete` only removes its file: the tests seed a browser's container and another house's this way.
//
// `run` is also the guest: it starts the guest agent it was given (`node -e <text>`, the last argument) on the host, with
// BOX_SOCKET the source of the `-v` that mounts /run/s.sock, BOX_TMP the folder `dir/guest.json` names (the container's /tmp:
// nothing of a test goes into the host's), BOX_PROXY_PORT and BOX_CONN_PORT the ports it names. The commands then really run on the host, at the
// same paths. A `delete` or a `kill` ends the helper, and the guest and the command's process group with it.
//
// `volume create|inspect|rm <name>` keep a volume as a file v-<name>; a `run` with no socket mounted (a workspace's chown of its
// volume) only logs and exits 0.
//
// Flags (files in `dir`): `down` and `noimage` are what the probe reads (`system start` removes `down`, unless `nostart` is there too), `hang` makes every call but `run` hang, `stuck` makes
// kill and delete do nothing (the close ladder ends in a SIGKILL of the helper), `runexit` makes `run` exit at once with the code
// in it, `noguest` makes `run` start no guest, `failonce` makes the next `run` (only) exit 1 at once.
import fs from "node:fs";
import path from "node:path";
import { IMAGE_DIGEST } from "../src/browser.ts";

export function fakeShellContainer(dir: string): string {
	const bin = path.join(dir, "container");
	fs.writeFileSync(
		bin,
		`#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const dir = path.dirname(process.argv[1]);
const args = process.argv.slice(2);
const flag = (n) => fs.existsSync(path.join(dir, n));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const files = () => fs.readdirSync(dir).filter((f) => f.startsWith("c-") && f.endsWith(".json")).flatMap((f) => { try { return [JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"))]; } catch { return []; } });
const opt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
// Every process of this fake ends once the test process that wrote it is gone, or after ten minutes, so a test that is killed
// leaves none behind: the helper is detached, so its parent says nothing, and the test's pid is written in. It ends by SIGTERM,
// so a run stops its guest first.
const owner = ${process.pid};
const born = Date.now();
setInterval(() => { if (!alive(owner) || Date.now() - born > 600_000) process.kill(process.pid, "SIGTERM"); }, 200).unref();
if (args[0] === "__runtime") { setInterval(() => { if (!fs.existsSync(dir)) process.exit(0); }, 200); }
else {
	fs.appendFileSync(path.join(dir, "argv.log"), JSON.stringify(args) + "\\n");
	if (args[0] !== "run" && flag("hang")) setTimeout(() => {}, 60000);
	else if (args[0] === "system" && args[1] === "start") { if (!flag("nostart")) fs.rmSync(path.join(dir, "down"), { force: true }); process.exit(flag("nostart") ? 1 : 0); }
	else if (args[0] === "system") { console.log(flag("down") ? "status  stopped" : "status  running"); process.exit(flag("down") ? 1 : 0); }
	else if (args[0] === "image") { console.log(JSON.stringify(flag("noimage") ? [] : [{ configuration: { name: "x", descriptor: { digest: ${JSON.stringify(IMAGE_DIGEST)} } } }])); }
	else if (args[0] === "ls") {
		const mine = files().filter((c) => c.fixture || alive(c.pid)).map((c) => ({ configuration: { id: c.id, labels: c.labels }, status: { state: "running" } }));
		console.log(JSON.stringify([{ configuration: { id: "hermes", labels: {} }, status: { state: "running" } }, ...mine]));
	}
	else if (args[0] === "kill" || args[0] === "delete") {
		const name = args[args.length - 1];
		const f = path.join(dir, "c-" + name + ".json");
		if (!fs.existsSync(f)) { console.error("notFound"); process.exit(1); }
		if (!flag("stuck")) {
			const c = JSON.parse(fs.readFileSync(f, "utf8"));
			if (!c.fixture) { try { process.kill(c.pid, "SIGKILL"); } catch {} }
			if (args[0] === "delete") fs.rmSync(f);
		}
	}
	else if (args[0] === "volume") {
		const name = args[args.length - 1];
		const f = path.join(dir, "v-" + name);
		if (args[1] === "inspect") process.exit(fs.existsSync(f) ? 0 : 1);
		else if (args[1] === "create") fs.writeFileSync(f, JSON.stringify(args));
		else if (args[1] === "rm") { if (!fs.existsSync(f)) process.exit(1); fs.rmSync(f); }
	}
	else if (args[0] === "run" && !args.some((a) => a.endsWith(":/run/s.sock"))) process.exit(0);
	else if (args[0] === "run") {
		const name = opt("--name");
		if (flag("failonce")) { fs.rmSync(path.join(dir, "failonce")); process.exit(1); }
		if (flag("runexit")) process.exit(Number(fs.readFileSync(path.join(dir, "runexit"), "utf8")) || 0);
		const labels = {};
		args.forEach((a, i) => { if (a === "--label") { const [k, v] = args[i + 1].split("="); labels[k] = v; } });
		const helper = cp.spawn(process.execPath, [process.argv[1], "__runtime", "--uuid", name], { detached: true, stdio: "ignore" });
		helper.unref();
		fs.writeFileSync(path.join(dir, ".c-" + name), JSON.stringify({ id: name, labels, pid: helper.pid }));
		fs.renameSync(path.join(dir, ".c-" + name), path.join(dir, "c-" + name + ".json"));
		let g;
		if (!flag("noguest")) {
			const sockMount = args.flatMap((a, i) => (a === "-v" ? [args[i + 1]] : [])).find((v) => v.endsWith(":/run/s.sock"));
			const cfg = fs.existsSync(path.join(dir, "guest.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "guest.json"), "utf8")) : {};
			if (cfg.tmp) fs.mkdirSync(cfg.tmp, { recursive: true });
			g = cp.spawn(process.execPath, ["-e", args[args.length - 1]], { env: { PATH: process.env.PATH, HOME: process.env.HOME, BOX_SOCKET: sockMount.slice(0, -":/run/s.sock".length), BOX_TMP: cfg.tmp || "/tmp", BOX_PROXY_PORT: String(cfg.proxy || 3128), BOX_CONN_PORT: String(cfg.conn || 3129) }, stdio: ["ignore", "ignore", "inherit"] });
			g.on("exit", () => process.exit(0));
		}
		const stop = () => { try { g && g.kill("SIGTERM"); } catch {} setTimeout(() => process.exit(0), 300); };
		process.on("SIGTERM", stop);
		setInterval(() => { if (!alive(helper.pid)) stop(); }, 50);
	}
}
`,
		{ mode: 0o755 },
	);
	return bin;
}

/** Writes a container record the CLI lists but never kills: another container of the Mac, a browser's, or another house's. */
export function seedContainer(dir: string, id: string, labels: Record<string, string>): void {
	fs.writeFileSync(path.join(dir, `c-${id}.json`), JSON.stringify({ id, labels, pid: 0, fixture: true }));
}

/** What the fake logged: each `run`'s argv, and every call. */
export const calls = (dir: string): string[][] => {
	try {
		return fs
			.readFileSync(path.join(dir, "argv.log"), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as string[]);
	} catch {
		return [];
	}
};
