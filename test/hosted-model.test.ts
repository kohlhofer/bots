// The hosted providers (plugins/anthropic, plugins/chatgpt): an entry names only the model, which comes from pi-ai's catalog; the key is a key
// file or a sign-in kept in ~/.config/bots; the check asks the provider; and the Model form can move the entry from one provider to another,
// sign in, list a catalog's models and find a server on this computer. Nothing here reaches the network.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { readCandidate } from "../src/config-apply.ts";
import { HOSTED_WINDOW, houseModels, modelObject, parseModelEntry, probeModel } from "../src/model.ts";
import { credentialStore, readSignIn, signInFile, signOut, SignIns, type LoginRunner } from "../src/signin.ts";
import { rig } from "./settings-rig.ts";

const home = (t: { after(f: () => void): void }) => {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "bots-hosted-"));
	t.after(() => fs.rmSync(d, { recursive: true, force: true }));
	fs.mkdirSync(path.join(d, ".config", "bots"), { recursive: true, mode: 0o700 });
	return d;
};
const key = (h: string, name: string, value: string) => fs.writeFileSync(path.join(h, ".config", "bots", name), `${value}\n`, { mode: 0o600 });
const OAUTH = { type: "oauth", access: "at-1", refresh: "rt-1", expires: Date.now() + 3_600_000, clientId: "c-1", scopes: ["chatgpt.tokens.use.direct"] };

test("an anthropic entry takes its model from the catalog: window, reply, thinking and pictures, with the entry's limits checked against it", () => {
	const s = parseModelEntry({ kind: "anthropic", id: "claude-sonnet-4-5", key_file: "anthropic_key" }, "bots.yaml");
	assert.deepEqual([s.api, s.provider, s.catalog, s.keyFile, s.baseUrl], ["anthropic-messages", "anthropic", "anthropic", "anthropic_key", "https://api.anthropic.com"]);
	assert.equal(s.contextWindow, 200_000, "its own window when it is under the cap");
	assert.equal(s.images, true, "it takes pictures, so the default is yes");
	const big = parseModelEntry({ kind: "anthropic", id: "claude-opus-4-6", key_file: "k" }, "bots.yaml");
	assert.equal(big.contextWindow, HOSTED_WINDOW, "a million-token window is capped by default");
	assert.equal(modelObject(big).api, "anthropic-messages");
	assert.throws(() => parseModelEntry({ kind: "anthropic", id: "claude-nope", key_file: "k" }, "bots.yaml"), /model\.id names no Anthropic \(Claude\) model bots knows/);
	assert.throws(() => parseModelEntry({ kind: "anthropic", id: "claude-sonnet-4-5" }, "bots.yaml"), /model\.key_file is required/);
	assert.throws(() => parseModelEntry({ kind: "anthropic", id: "claude-sonnet-4-5", key_file: "k", base_url: "http://x" }, "bots.yaml"), /unknown field `model\.base_url`/);
	assert.throws(() => parseModelEntry({ kind: "anthropic", id: "claude-sonnet-4-5", key_file: "k", context_window: 300_000 }, "bots.yaml"), /at most 200000, the most claude-sonnet-4-5 holds/);
});

test("a chatgpt entry is a sign-in with no key file, and a model that does not think refuses a thinking level", () => {
	const s = parseModelEntry({ kind: "chatgpt", id: "gpt-5" }, "bots.yaml");
	assert.deepEqual([s.api, s.provider, s.catalog, s.signIn, s.keyFile], ["openai-responses", "openai", "openai", true, undefined]);
	assert.throws(() => parseModelEntry({ kind: "chatgpt", id: "gpt-5", key_file: "k" }, "bots.yaml"), /a chatgpt model takes only id/);
	assert.throws(() => parseModelEntry({ kind: "chatgpt", id: "gpt-4.1", thinking: "high" }, "bots.yaml"), /thinking must be off: gpt-4\.1 does not think/);
	assert.throws(() => parseModelEntry({ kind: "chatgpt", id: "gpt-4" }, "bots.yaml"), /names no ChatGPT plan model/, "a model with too small a window is not offered");
});

test("the credentials: a key file's key on every read, a sign-in written 0600 by a refresh and removed by a sign-out", async (t) => {
	const h = home(t);
	const env = { HOME: h };
	key(h, "anthropic_key", "sk-ant-1");
	const s = parseModelEntry({ kind: "anthropic", id: "claude-sonnet-4-5", key_file: "anthropic_key" }, "bots.yaml");
	const auth = await houseModels(s, env).getAuth("anthropic");
	assert.ok(auth, "the key file configures the provider");
	key(h, "anthropic_key", "sk-ant-2");
	const store = credentialStore({ catalog: "anthropic", key: () => fs.readFileSync(path.join(h, ".config", "bots", "anthropic_key"), "utf8").trim() }, env);
	assert.deepEqual(await store.read("anthropic"), { type: "api_key", key: "sk-ant-2" });
	assert.equal(await store.read("openai"), undefined, "only its own provider");
	const signin = credentialStore({ catalog: "openai", signIn: "chatgpt" }, env);
	assert.equal(await signin.read("openai"), undefined);
	await signin.modify("openai", async () => OAUTH as never);
	assert.equal(fs.statSync(signInFile("chatgpt", env)).mode & 0o777, 0o600);
	assert.equal((readSignIn("chatgpt", env) as { access: string }).access, "at-1");
	await signin.modify("openai", async (c) => ({ ...(c as object), access: "at-2" }) as never);
	assert.equal((readSignIn("chatgpt", env) as { access: string }).access, "at-2");
	await signin.delete("openai");
	assert.equal(readSignIn("chatgpt", env), undefined);
});

test("two stores of one sign-in refresh one at a time, the second reads the first's token, and leaving it unchanged keeps the file", async (t) => {
	const h = home(t);
	const env = { HOME: h };
	fs.writeFileSync(signInFile("chatgpt", env), JSON.stringify(OAUTH), { mode: 0o600 });
	const a = credentialStore({ catalog: "openai", signIn: "chatgpt" }, env);
	const b = credentialStore({ catalog: "openai", signIn: "chatgpt" }, env);
	const spent: string[] = [];
	let inside = 0;
	// As pi-ai's refresh: spend the refresh token when it is the old one, else nothing to do (undefined).
	const refresh = async (c: unknown) => {
		const cur = c as typeof OAUTH;
		assert.equal(++inside, 1, "one refresh at a time across stores");
		await new Promise((r) => setTimeout(r, 20));
		inside--;
		if (cur.refresh !== "rt-1") return undefined;
		spent.push(cur.refresh);
		return { ...cur, access: "at-2", refresh: "rt-2" } as never;
	};
	const [ra, rb] = await Promise.all([a.modify("openai", refresh), b.modify("openai", refresh)]);
	assert.deepEqual(spent, ["rt-1"], "the refresh token is spent once");
	assert.equal((ra as { access: string }).access, "at-2");
	assert.equal((rb as { access: string }).access, "at-2", "the second resolves with what is stored");
	assert.equal((readSignIn("chatgpt", env) as { refresh: string }).refresh, "rt-2", "an unchanged answer does not remove the sign-in");
});

test("a sign-out during a refresh wins: the refreshed token is not written back, and a later sign-in is", async (t) => {
	const h = home(t);
	const env = { HOME: h };
	fs.writeFileSync(signInFile("chatgpt", env), JSON.stringify(OAUTH), { mode: 0o600 });
	const store = credentialStore({ catalog: "openai", signIn: "chatgpt" }, env);
	let go!: () => void;
	const gate = new Promise<void>((r) => (go = r));
	let started!: () => void;
	const inFlight = new Promise<void>((r) => (started = r));
	const pending = store.modify("openai", async (c) => (started(), await gate, { ...(c as object), access: "at-late" }) as never);
	await inFlight;
	signOut("chatgpt", env);
	go();
	assert.equal(await pending, undefined);
	assert.equal(readSignIn("chatgpt", env), undefined, "the file stays removed");
	await store.modify("openai", async () => OAUTH as never);
	assert.equal((readSignIn("chatgpt", env) as { access: string }).access, "at-1", "a sign-in after the sign-out is written");
});

test("the check: Anthropic is asked for its model list with the key; a refused key and no sign-in are each said", async (t) => {
	const h = home(t);
	const env = { HOME: h };
	const s = parseModelEntry({ kind: "anthropic", id: "claude-sonnet-4-5", key_file: "anthropic_key" }, "bots.yaml");
	assert.equal((await probeModel(s, env)).ok, false);
	key(h, "anthropic_key", "sk-ant-1");
	const asked: { url: string; headers: Record<string, string> }[] = [];
	const answer = (status: number) => (async (url: string, init: { headers: Record<string, string> }) => (asked.push({ url, headers: init.headers }), new Response("{}", { status }))) as unknown as typeof fetch;
	const ok = await probeModel(s, env, answer(200));
	assert.equal(ok.ok, true);
	assert.deepEqual([asked[0].url, asked[0].headers["x-api-key"], asked[0].headers["anthropic-version"]], ["https://api.anthropic.com/v1/models", "sk-ant-1", "2023-06-01"]);
	const no = await probeModel(s, env, answer(401));
	assert.deepEqual([no.ok, !no.ok && no.kind], [false, "refused"]);
	const c = parseModelEntry({ kind: "chatgpt", id: "gpt-5" }, "bots.yaml");
	const out = await probeModel(c, env);
	assert.ok(!out.ok && out.kind === "key" && /not signed in to the ChatGPT plan/.test(out.why));
	fs.writeFileSync(signInFile("chatgpt", env), JSON.stringify(OAUTH), { mode: 0o600 });
	assert.equal((await probeModel(c, env)).ok, true);
});

test("a sign-in names OpenAI's address, takes the pasted address in place of the callback, and says when it is done or cancelled", async () => {
	let signed = false;
	const login = (): LoginRunner => async (i) => {
		i.notify({ type: "auth_url", url: "https://auth.example/authorize?x=1" });
		const pasted = await i.prompt({ type: "manual_code", message: "paste", signal: i.signal } as never);
		if (pasted !== "http://127.0.0.1:1455/auth/callback?code=c&state=s") throw new Error("wrong address");
		signed = true;
	};
	const ins = new SignIns(login, () => signed);
	assert.deepEqual(ins.view("chatgpt"), { state: "idle", signed_in: false });
	const started = await ins.start("chatgpt");
	assert.equal(started.state, "waiting");
	assert.equal(started.state === "waiting" && started.url, "https://auth.example/authorize?x=1");
	ins.code("chatgpt", "http://127.0.0.1:1455/auth/callback?code=c&state=s");
	for (let i = 0; i < 20 && ins.view("chatgpt").state !== "done"; i++) await new Promise((r) => setImmediate(r));
	assert.deepEqual(ins.view("chatgpt"), { state: "done", signed_in: true, said: "Signed in. bots uses your plan from the next run." });
	signed = false;
	await ins.start("chatgpt");
	ins.cancel("chatgpt");
	for (let i = 0; i < 20 && ins.view("chatgpt").state !== "failed"; i++) await new Promise((r) => setImmediate(r));
	assert.match((ins.view("chatgpt") as { said: string }).said, /cancelled or took longer than ten minutes/);
	assert.equal(ins.code("chatgpt", "x").state, "failed", "no sign-in waits");
});

test("the Model form moves an OpenAI-compatible entry to Anthropic: the server keys go, kind and the key file come, the core keys stay", async () => {
	const r = await rig({ yaml: "# the house\nconcurrency: 1\nmodel:\n  base_url: http://127.0.0.1:9999/v1\n  id: local-model\n  provider: house\n  key_file: local_key\n  thinking: low\n" });
	try {
		const a = await r.call("POST", "/api/settings/model", { block: { kind: "anthropic", key_file: "anthropic_key", id: "claude-sonnet-4-5", thinking: "low", images: true, context_window: null } });
		assert.equal(a.status, 200, JSON.stringify(a.body));
		const m = (YAML.parse(readCandidate(r.root)!.text) as { model: Record<string, unknown> }).model;
		assert.deepEqual(m, { id: "claude-sonnet-4-5", thinking: "low", kind: "anthropic", key_file: "anthropic_key", images: true });
		const back = await r.call("POST", "/api/settings/model", { block: { kind: "nope", id: "x" } });
		assert.equal(back.status, 400);
		assert.match(back.body.error, /kind must be one of openai, chatgpt, anthropic/);
	} finally {
		await r.close();
	}
});

test("compatibility flags written as a block are the owner's by hand: the move says so and stages nothing", async () => {
	const c = await rig({ yaml: "concurrency: 1\nmodel:\n  base_url: http://127.0.0.1:9999/v1\n  id: m\n  compat:\n    supportsStore: false\n" });
	try {
		const a = await c.call("POST", "/api/settings/model", { block: { kind: "chatgpt", id: "gpt-5" } });
		assert.deepEqual([a.status, a.body.by_hand], [409, true]);
		assert.equal(readCandidate(c.root), undefined);
	} finally {
		await c.close();
	}
});

test("List models gives a hosted provider's catalog, detect finds the usual servers on this computer, and sign-in goes through its route", async () => {
	let started = 0;
	const fake = new SignIns(() => async (i) => {
		started++;
		i.notify({ type: "auth_url", url: "https://auth.example/a" });
		await new Promise(() => {});
	}, () => false);
	const detectFetch = (async (url: string) => (url.startsWith("http://127.0.0.1:1234/") ? new Response(JSON.stringify({ data: [{ id: "a" }, { id: "b" }] }), { status: 200 }) : Promise.reject(new TypeError("fetch failed")))) as unknown as typeof fetch;
	const r = await rig({ hooks: { signIns: fake, detectFetch } });
	try {
		const list = await r.call("POST", "/api/settings/model/list", { kind: "anthropic" });
		assert.equal(list.status, 200);
		assert.ok(list.body.models.some((m: { id: string; tools: boolean }) => m.id === "claude-sonnet-4-5" && m.tools));
		assert.equal((await r.call("POST", "/api/settings/model/list", { kind: "nope" })).status, 400);
		const found = await r.call("POST", "/api/settings/model/detect", {});
		assert.deepEqual(found.body.found, [{ label: "LM Studio", base_url: "http://127.0.0.1:1234/v1", models: 2 }]);
		const s = await r.call("POST", "/api/settings/model/signin", { kind: "chatgpt", action: "start" });
		assert.deepEqual([s.status, s.body.state, s.body.url], [200, "waiting", "https://auth.example/a"]);
		assert.equal(started, 1);
		assert.equal((await r.call("POST", "/api/settings/model/signin", { kind: "anthropic", action: "start" })).status, 400, "Anthropic takes a key, not a sign-in");
		assert.equal((await r.call("POST", "/api/settings/model/signin", { kind: "chatgpt", action: "start" }, { headers: { "x-forwarded-for": "100.64.0.9" } })).status, 403);
		fs.mkdirSync(path.join(r.home, ".config", "bots"), { recursive: true });
		fs.writeFileSync(signInFile("chatgpt", { HOME: r.home }), JSON.stringify(OAUTH), { mode: 0o600 });
		const out = await r.call("POST", "/api/settings/model/signin", { kind: "chatgpt", action: "out" });
		assert.equal(out.status, 200);
		assert.equal(fs.existsSync(signInFile("chatgpt", { HOME: r.home })), false);
		fake.cancel("chatgpt");
	} finally {
		await r.close();
	}
});
