// `fixture`: the throwaway house for a check. The refusals run in this process with a scratch "real home", so nothing here reads or
// writes the user's ~/Bots; the happy path starts the real command as a child, reads where it is, asks /api/status and stops it with SIGINT.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fixtureCommand } from "../src/fixture.ts";

const CLI = path.join(import.meta.dirname, "..", "src", "cli.ts");
const scratch = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-fixture-")));

async function run(args: string[], opts: { env?: NodeJS.ProcessEnv; realHome: string; inUse?: boolean }) {
	const out: string[] = [];
	const err: string[] = [];
	const code = await fixtureCommand(args, { out: (l) => out.push(l), err: (l) => err.push(l), env: opts.env ?? { HOME: opts.realHome }, realHome: opts.realHome, signals: new EventEmitter(), portInUse: async () => opts.inUse ?? false });
	return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A scratch home with a default house in it, its bots.yaml naming port 7801. */
function homeWithHouse(): string {
	const home = scratch();
	fs.mkdirSync(path.join(home, "Bots"));
	fs.writeFileSync(path.join(home, "Bots", "bots.yaml"), "port: 7801\n");
	return home;
}

test("fixture refuses port 7766, the default house's port and a port in use", async () => {
	const home = homeWithHouse();
	for (const [args, why, inUse] of [
		[["--port", "7766"], /default port/, false],
		[["--port", "7801"], /the default house names/, false],
		[["--port", "7802"], /already listens/, true],
	] as const) {
		const dir = path.join(scratch(), "fx");
		const r = await run([...args, "--dir", dir], { realHome: home, inUse });
		assert.equal(r.code, 1);
		assert.match(r.err, why);
		assert.equal(fs.existsSync(dir), false, "nothing written");
	}
});

test("fixture refuses the default house, a folder holding it or inside it, and BOTS_HOUSE", async () => {
	const home = homeWithHouse();
	const before = fs.readdirSync(path.join(home, "Bots"));
	for (const dir of [path.join(home, "Bots"), home, path.join(home, "Bots", "sub"), path.join(home, ".local", "share", "bots")]) {
		const r = await run(["--dir", dir], { realHome: home });
		assert.equal(r.code, 1, dir);
		assert.match(r.err, /refused: .*(inside|holds)/);
	}
	// HOME pointing elsewhere does not hide the real home's house.
	const other = scratch();
	assert.match((await run(["--dir", path.join(home, "Bots")], { realHome: home, env: { HOME: other } })).err, /inside/);
	// Nor does a BOTS_HOUSE outside both.
	const live = path.join(scratch(), "live");
	fs.mkdirSync(live);
	assert.match((await run(["--dir", live], { realHome: home, env: { HOME: home, BOTS_HOUSE: live } })).err, /inside/);
	assert.deepEqual(fs.readdirSync(path.join(home, "Bots")), before);
});

test("fixture refuses a house whose lock a live process holds, and a folder that is not empty", async () => {
	const home = scratch();
	const dir = scratch();
	fs.writeFileSync(path.join(dir, ".bots-fixture"), "");
	fs.mkdirSync(path.join(dir, "house", "runs"), { recursive: true });
	fs.writeFileSync(path.join(dir, "house", "runs", "pi-bots.lock"), String(process.pid));
	const r = await run(["--dir", dir], { realHome: home });
	assert.equal(r.code, 1);
	assert.match(r.err, new RegExp(`locked by a running bots \\(pid ${process.pid}\\)`));

	const full = scratch();
	fs.writeFileSync(path.join(full, "notes.txt"), "mine");
	const r2 = await run(["--dir", full], { realHome: home });
	assert.match(r2.err, /not empty and is not a fixture/);
	assert.deepEqual(fs.readdirSync(full), ["notes.txt"]);
});

test("fixture refuses bad flags with the usage", async () => {
	const home = scratch();
	for (const args of [["--port", "x"], ["--model-id", "m"], ["--no-model", "--model-url", "http://127.0.0.1:1/v1"], ["--bogus"]]) {
		const r = await run(args, { realHome: home });
		assert.equal(r.code, 64, args.join(" "));
		assert.match(r.err, /usage: node src\/cli\.ts fixture/);
	}
});

test("fixture starts a house on a free port, answers /api/status, and removes it all on SIGINT", { timeout: 90_000 }, async () => {
	const home = scratch();
	// Without node:test's marker, as a person's shell would run it: its up makes a Keychain store, which refuses under a test. The fixture gives it items of its own.
	const env = { ...process.env };
	delete env.NODE_TEST_CONTEXT;
	const child = spawn(process.execPath, [CLI, "fixture", "--json"], { env: { ...env, HOME: home, BOTS_HOUSE: path.join(home, "Bots"), BOTS_PORT: "7766" }, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stderr.on("data", (d) => (stderr += d));
	const exited = new Promise<number | null>((resolve) => child.once("exit", (c) => resolve(c)));
	try {
		const info = await new Promise<{ url: string; port: number; dir: string; house: string; home: string; pid: number; token: string; signin?: string }>((resolve, reject) => {
			child.stdout.on("data", (d) => {
				stdout += d;
				const line = stdout.split("\n").find((l) => l.startsWith("{"));
				if (line) resolve(JSON.parse(line));
			});
			void exited.then((c) => reject(new Error(`fixture exited ${c}: ${stderr}`)));
		});
		assert.notEqual(info.port, 7766, "BOTS_PORT of the caller is not taken");
		assert.equal(info.url, `http://127.0.0.1:${info.port}/`);
		assert.ok(info.house.startsWith(info.dir) && info.home.startsWith(info.dir));
		assert.ok(!info.house.startsWith(home), "not the caller's BOTS_HOUSE");
		assert.match(info.signin ?? "", /#\/signin\//);
		const status = (await (await fetch(`${info.url}api/status`)).json()) as { house: string; model_configured: boolean };
		assert.equal(status.house, info.house);
		assert.equal(status.model_configured, true, "a model block that points at a dead port");
		const yaml = fs.readFileSync(path.join(info.house, "bots.yaml"), "utf8");
		assert.match(yaml, /base_url: "http:\/\/127\.0\.0\.1:\d+\/v1"/);
		assert.equal(fs.readFileSync(path.join(info.home, ".config", "bots", "token"), "utf8").trim(), info.token);
		child.kill("SIGINT");
		assert.equal(await exited, 0, stderr);
		assert.equal(fs.existsSync(info.dir), false, "removed on SIGINT");
		assert.throws(() => process.kill(info.pid, 0), "its up ended too");
		assert.equal(fs.existsSync(path.join(home, "Bots")), false, "the caller's house untouched");
	} finally {
		child.kill("SIGKILL");
	}
});
