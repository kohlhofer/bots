// The Model form's two routes: the pasted key written to its file and never returned, and the models a server lists, asked before anything is saved.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { listModels } from "../src/model.ts";
import { rig, TOKEN } from "./settings-rig.ts";

test("the key goes into ~/.config/bots/<file> with mode 0600 and is never in the answer", async () => {
	const r = await rig();
	try {
		const a = await r.call("POST", "/api/settings/model/key", { file: "openrouter_key", key: "sk-or-v1-abc" });
		assert.deepEqual([a.status, a.body], [200, { saved: true, file: "openrouter_key" }]);
		const file = path.join(r.home, ".config", "bots", "openrouter_key");
		assert.equal(fs.readFileSync(file, "utf8"), "sk-or-v1-abc\n");
		assert.equal(fs.statSync(file).mode & 0o777, 0o600);
		assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
		assert.deepEqual(fs.readdirSync(path.dirname(file)), ["openrouter_key"], "no temporary file is left");
	} finally {
		await r.close();
	}
});

test("the key route refuses a path, the token's file and the token itself, a key with a space or a line, and a tailnet request without Serve", async () => {
	const r = await rig();
	try {
		for (const file of ["../x", "a/b", "token", "Token", "connections.json", "store.key", "device-id", "signin-chatgpt.json", "push-vapid.json", "composio.json", "secrets", ".hidden", ""]) assert.equal((await r.call("POST", "/api/settings/model/key", { file, key: "k" })).status, 400, file);
		for (const key of ["two words", "line\nbreak", "", "x".repeat(5000)]) assert.equal((await r.call("POST", "/api/settings/model/key", { file: "k", key })).status, 400, JSON.stringify(key).slice(0, 20));
		const tok = await r.call("POST", "/api/settings/model/key", { file: "k", key: TOKEN });
		assert.match(tok.body.error, /page's own access token/);
		assert.equal((await r.call("POST", "/api/settings/model/key", { file: "k", key: "k" }, { headers: { "x-forwarded-for": "100.64.0.9" } })).status, 403);
		assert.equal(fs.existsSync(path.join(r.home, ".config", "bots", "k")), false);
	} finally {
		await r.close();
	}
});

test("List models refuses an address that is not http(s) or carries a user, and a key over plain http to another computer", async () => {
	let asked = 0;
	const r = await rig({ hooks: { listModels: async () => { asked++; return { ok: true, models: [{ id: "m", context: null, tools: null }] }; } } });
	try {
		for (const base_url of ["file:///etc", "ftp://x/v1", "http://u:p@x/v1", "http://x/v1?a=1", "nope"]) assert.equal((await r.call("POST", "/api/settings/model/list", { base_url, key_file: null })).status, 400, base_url);
		const plain = await r.call("POST", "/api/settings/model/list", { base_url: "http://10.0.0.5:1234/v1", key_file: "k" });
		assert.equal(plain.status, 400);
		assert.equal(asked, 0);
		const ok = await r.call("POST", "/api/settings/model/list", { base_url: "http://127.0.0.1:1234/v1/", key_file: null });
		assert.deepEqual(ok.body, { models: [{ id: "m", context: null, tools: null }] });
	} finally {
		await r.close();
	}
});

test("List models sends only a key file bots.yaml names or the page just wrote", async () => {
	const asked: (string | undefined)[] = [];
	const r = await rig({ yaml: "model:\n  base_url: https://models.example/v1\n  id: m\n  key_file: house_key\n", hooks: { listModels: async (_base, keyFile) => { asked.push(keyFile); return { ok: true, models: [] }; } } });
	try {
		const list = (key_file: string) => r.call("POST", "/api/settings/model/list", { base_url: "https://elsewhere.example/v1", key_file });
		for (const file of ["composio_key", "signin-chatgpt.json", "device-id"]) assert.match((await list(file)).body.error, /not a key file bots.yaml names/, file);
		assert.deepEqual(asked, []);
		assert.equal((await list("house_key")).status, 200);
		assert.equal((await r.call("POST", "/api/settings/model/key", { file: "fresh_key", key: "sk-1" })).status, 200);
		assert.equal((await list("fresh_key")).status, 200);
		assert.deepEqual(asked, ["house_key", "fresh_key"]);
	} finally {
		await r.close();
	}
});

test("listModels reads ids, context and tool support, sorts them, sends the key file's key, and says why when it cannot", async (t) => {
	const home = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "bots-list-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	fs.mkdirSync(path.join(home, ".config", "bots"), { recursive: true, mode: 0o700 });
	fs.writeFileSync(path.join(home, ".config", "bots", "k"), "sk-1\n", { mode: 0o600 });
	let auth = "";
	let answer: { status: number; body: unknown } = { status: 200, body: { data: [{ id: "z", context_length: 131072, supported_parameters: ["tools"] }, { id: "a", max_context_length: 32768 }, { id: "no", supported_parameters: ["temperature"] }, { nope: 1 }] } };
	const server = http.createServer((req, res) => {
		auth = req.headers.authorization ?? "";
		res.writeHead(answer.status, { "content-type": "application/json" });
		res.end(JSON.stringify(answer.body));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => server.close());
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
	const env = { HOME: home };
	assert.deepEqual(await listModels(base, "k", env), { ok: true, models: [{ id: "a", context: 32768, tools: null }, { id: "no", context: null, tools: false }, { id: "z", context: 131072, tools: true }] });
	assert.equal(auth, "Bearer sk-1");
	await listModels(base, undefined, env);
	assert.equal(auth, "Bearer none");
	answer = { status: 401, body: {} };
	assert.deepEqual(await listModels(base, "k", env), { ok: false, why: "the server refused the key (401)" });
	answer = { status: 200, body: { data: [] } };
	assert.match((await listModels(base, "k", env) as { why: string }).why, /lists no models/);
	assert.match((await listModels(base, "missing", env) as { why: string }).why, /missing or empty: paste the key first/);
	assert.match((await listModels("http://127.0.0.1:9/v1", undefined, env) as { why: string }).why, /not reachable|did not answer/);
});

test("reads (List models, finding servers, a sign-in's status) leave the thirty changes in ten minutes alone; writes still stop at thirty", async () => {
	const r = await rig({ hooks: { listModels: async () => ({ ok: true, models: [] }), detectFetch: (async () => new Response("{}", { status: 404 })) as typeof fetch } });
	try {
		for (let i = 0; i < 40; i++) {
			assert.equal((await r.call("POST", "/api/settings/model/list", { base_url: "http://127.0.0.1:1234/v1", key_file: null })).status, 200, `list ${i}`);
			assert.equal((await r.call("POST", "/api/settings/model/detect", {})).status, 200, `detect ${i}`);
			assert.equal((await r.call("POST", "/api/settings/model/signin", { kind: "chatgpt", action: "status" })).status, 200, `status ${i}`);
		}
		for (let i = 0; i < 30; i++) assert.equal((await r.call("POST", "/api/settings/model/key", { file: "k", key: `k${i}` })).status, 200, `write ${i}`);
		const over = await r.call("POST", "/api/settings/model/key", { file: "k", key: "k" });
		assert.equal(over.status, 429);
		assert.match(over.body.error, /Too many changes/);
		assert.equal((await r.call("POST", "/api/settings/model/list", { base_url: "http://127.0.0.1:1234/v1", key_file: null })).status, 200, "a read still answers");
	} finally {
		await r.close();
	}
});
