// `bots model`: a first model set from a terminal, with bots stopped (the file, through applyCandidate) and running (its own routes), and a key that is never an argument.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { readCandidate } from "../src/config-apply.ts";
import { modelCommand } from "../src/model-cli.ts";
import type { Api } from "../src/update-cli.ts";

const down: Api = async () => { throw Object.assign(new Error("fetch failed"), { cause: new Error("connect ECONNREFUSED") }); };
function rig(yaml = "# mine\nconcurrency: 1  # one\n") {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-modelcli-"));
	const house = path.join(home, "Bots");
	fs.mkdirSync(house);
	fs.writeFileSync(path.join(house, "bots.yaml"), yaml);
	const said: string[] = [];
	const run = (args: string[], api: Api = down, key = "") => modelCommand(house, args, { api, env: { HOME: home }, out: (l) => said.push(l), err: (l) => said.push(l), readKey: async () => key });
	return { home, house, said, run, text: () => fs.readFileSync(path.join(house, "bots.yaml"), "utf8") };
}

test("with bots stopped, set writes the block and keeps every other line; a second set moves it to another provider", async () => {
	const r = rig();
	assert.equal(await r.run([]), 1);
	assert.equal(await r.run(["set", "--url", "http://127.0.0.1:1234/v1", "--id", "m", "--context", "131072"]), 0, r.said.join("\n"));
	assert.ok(r.text().startsWith("# mine\nconcurrency: 1  # one\n"));
	assert.deepEqual(YAML.parse(r.text()).model, { id: "m", base_url: "http://127.0.0.1:1234/v1", context_window: 131072 });
	assert.equal(readCandidate(r.house), undefined);
	const id = (await (async () => { await r.run(["list", "--kind", "anthropic"]); return r.said.at(-1)!; })());
	assert.equal(await r.run(["set", "--kind", "anthropic", "--id", id, "--key-file", "a_key"]), 0, r.said.join("\n"));
	assert.equal(YAML.parse(r.text()).model.base_url, undefined);
	assert.match(r.said.at(-1)!, /model key a_key$/);
	assert.equal(await r.run([]), 0);
	assert.equal(await r.run(["set", "--url", "https://h.example/v1", "--id", "m", "--key-file", "h_key"]), 0, r.said.join("\n"));
	assert.deepEqual([YAML.parse(r.text()).model.kind ?? "openai", YAML.parse(r.text()).model.key_file], ["openai", "h_key"]);
	assert.equal(await r.run(["set", "--url", "http://127.0.0.1:1234/v1", "--id", "m"]), 0, r.said.join("\n"));
	assert.equal(YAML.parse(r.text()).model.key_file, undefined, "the last server's key is not sent to the next one");
});

test("set refuses what a start would, and leaves the file as it was", async () => {
	const r = rig();
	const before = r.text();
	for (const [args, code] of [[["--id", "m"], 1], [["--kind", "nope", "--id", "m"], 1], [["--kind", "anthropic", "--id", "no-such", "--key-file", "k"], 1], [["--url", "http://h.example/v1", "--id", "m", "--key-file", "k"], 1], [["--url", "http://127.0.0.1:1/v1"], 64], [["--key", "sk"], 64]] as [string[], number][]) assert.equal(await r.run(["set", ...args]), code, `${args.join(" ")}: ${r.said.at(-1)}`);
	assert.equal(r.text(), before);
	assert.equal(readCandidate(r.house), undefined);
});

test("with bots running, set asks it to stage and restart, and touches neither when other changes wait", async () => {
	const r = rig();
	const asked: unknown[] = [];
	let staged: unknown = null;
	const api: Api = async (m, route, body) => {
		if (m === "POST") asked.push([route, body]);
		return route === "/api/settings" ? { edit: { staged, version: "v", candidate: null } } : route === "/api/settings/model" ? { staged: true, version: "v", candidate: "c" } : { restarting: true };
	};
	assert.equal(await r.run(["set", "--url", "http://127.0.0.1:1/v1", "--id", "m"], api), 0);
	assert.deepEqual(asked, [["/api/settings/model", { block: { kind: "openai", key_file: null, base_url: "http://127.0.0.1:1/v1", id: "m" } }], ["/api/settings/restart", { version: "v", candidate: "c" }]]);
	staged = {};
	asked.length = 0;
	assert.equal(await r.run(["set", "--id", "m"], api), 1);
	assert.deepEqual(asked, []);
});

test("key saves what it reads for the owner alone, never says it, and refuses a name or a value that is not one", async () => {
	const r = rig();
	assert.equal(await r.run(["key", "a_key"], down, "sk-secret\n"), 0);
	const f = path.join(r.home, ".config", "bots", "a_key");
	assert.equal(fs.readFileSync(f, "utf8").trim(), "sk-secret");
	assert.equal(fs.statSync(f).mode & 0o777, 0o600);
	assert.equal(await r.run(["key", "a_key"], down, "two words"), 1);
	assert.equal(await r.run(["key", "token"], down, "x"), 1);
	assert.equal(await r.run(["key", "../x"], down, "x"), 1);
	assert.ok(!r.said.join("\n").includes("sk-secret"));
});
