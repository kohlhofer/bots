// `bots uninstall`: what it lists, that it asks, what it takes away and what it never touches. launchctl is a stand-in; the home is a scratch folder.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { serviceCommand, type ServiceEnv } from "../src/service.ts";
import { houseProblem, uninstallCommand, withoutPathLine } from "../src/uninstall.ts";

const LINE = 'export PATH="$HOME/.local/bin:$PATH"  # added by the bots installer';

async function rig(t: { after(f: () => void): void }, over: Partial<ServiceEnv> = {}) {
	const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bots-uninstall-")));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const root = path.join(home, ".local/share/bots");
	const put = (f: string, text = "") => {
		fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true });
		fs.writeFileSync(path.join(home, f), text);
	};
	put(".local/share/bots/versions/v1.0.0/src/cli.ts");
	put(".local/share/bots/bin/launch");
	put(".local/bin/bots", `#!/bin/sh\nexec "${root}/bin/bots" "$@"\n`);
	put(".local/bin/other", "mine");
	put(".zprofile", `export A=1\n\n${LINE}\nexport B=2\n`);
	put(".profile", `\n${LINE}\n`);
	put("Library/Logs/bots.log", "x");
	put("Library/Logs/other.log", "x");
	put("Bots/bots.yaml", "port: 7801\n");
	put("Bots/personas/ops/memory.md", "remember");
	put(".config/bots/token", "secret");
	let loaded = false;
	const said: string[] = [];
	const e: ServiceEnv = {
		home, uid: 501, platform: "darwin", env: { HOME: home }, port: 7801, node: "/n",
		copy: { kind: "installed", root, tag: "v1.0.0", dir: path.join(root, "versions/v1.0.0") },
		run: async (_c, args) => {
			if (args[0] === "print") return { code: loaded ? 0 : 1, out: "" };
			if (args[0] === "bootstrap") loaded = true;
			if (args[0] === "bootout") loaded = false;
			return { code: 0, out: "" };
		},
		out: (l) => said.push(l), err: (l) => said.push(l), listening: async () => loaded, sleep: async () => {}, ...over,
	};
	await serviceCommand(["install"], e);
	said.length = 0;
	return { e, home, root, said, has: (f: string) => fs.existsSync(path.join(home, f)) };
}

test("uninstall lists what goes and what stays, and removes the agent, the command, the PATH line, the app folder and the log, never the house or the keys", async (t) => {
	const r = await rig(t);
	assert.equal(await uninstallCommand([], r.e, { ask: async () => "yes" }), 0);
	const text = r.said.join("\n");
	for (const f of ["Library/LaunchAgents/local.bots.plist", ".local/bin/bots", ".zprofile", ".local/share/bots", "Library/Logs/bots.log"]) assert.match(text, new RegExp(path.join(r.home, f).replace(/\./g, "\\.")));
	for (const f of ["Library/LaunchAgents/local.bots.plist", ".local/bin/bots", ".local/share/bots", "Library/Logs/bots.log", ".profile"]) assert.equal(r.has(f), false, f);
	for (const f of ["Bots/personas/ops/memory.md", ".config/bots/token", ".local/bin/other", "Library/Logs/other.log"]) assert.equal(r.has(f), true, f);
	assert.equal(fs.readFileSync(path.join(r.home, ".zprofile"), "utf8"), "export A=1\nexport B=2\n");
	assert.match(text, /Your house is still in .*\/Bots/);
});

test("uninstall removes nothing on another answer, with nobody to ask, or while bots still answers", async (t) => {
	const r = await rig(t);
	assert.equal(await uninstallCommand([], r.e, { ask: async () => "y" }), 1);
	assert.equal(await uninstallCommand([], r.e, { ask: undefined }), 1);
	assert.equal(await uninstallCommand(["--force"], r.e), 64);
	assert.ok(r.has(".local/share/bots/bin/launch") && r.has("Library/LaunchAgents/local.bots.plist"));
	const busy = await rig(t);
	busy.e.listening = async () => true;
	assert.equal(await uninstallCommand(["--yes"], busy.e), 1);
	assert.match(busy.said.join("\n"), /Something still answers on port 7801/);
	assert.ok(busy.has(".local/share/bots/bin/launch"));
});

test("the house goes only with --delete-house and its own words, and only when it is a house", async (t) => {
	const r = await rig(t);
	assert.equal(await uninstallCommand(["--delete-house"], r.e, { ask: async () => "yes" }), 1);
	assert.ok(r.has("Bots/bots.yaml"));
	assert.equal(await uninstallCommand(["--delete-house"], r.e, { ask: async () => "delete my house" }), 0);
	assert.equal(r.has("Bots"), false);
	assert.equal(r.has(".config/bots/token"), true);
	assert.match(houseProblem(r.home, r.home)!, /holds your home folder/);
	assert.match(houseProblem(path.dirname(r.home), r.home)!, /holds your home folder/);
	fs.mkdirSync(path.join(r.home, "plain"));
	assert.match(houseProblem(path.join(r.home, "plain"), r.home)!, /has no bots\.yaml/);
	fs.symlinkSync(path.join(r.home, "plain"), path.join(r.home, "link"));
	assert.match(houseProblem(path.join(r.home, "link"), r.home)!, /is a link/);
});

test("a git clone is told how to go, and a profile without the line is left alone", async (t) => {
	const r = await rig(t);
	assert.equal(await uninstallCommand(["--yes"], { ...r.e, copy: { kind: "git", dir: "/src/bots" } }), 1);
	assert.match(r.said.at(-1)!, /not made by the installer/);
	assert.equal(withoutPathLine("export A=1\n"), undefined);
});
