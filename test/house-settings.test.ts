// GET /api/settings and POST /api/settings/model/check over a real listener and a runtime with the repo's plugins: the guards, the shape, that no key
// material leaves, and what Check now asks, shares and reuses. The model's server is a local http server.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { probeFor, resolveModel } from "../src/model.ts";
import { loadPlugins } from "../src/plugin.ts";
import { listen } from "../src/web.ts";
import { LOCAL_TOOLS, makeHouse, openRuntime, persona, until } from "./helpers.ts";

const TOKEN = "t".repeat(64);
const SECRET = "sk-scratch-key-DO-NOT-SHOW-9f3a";
const MOON = path.join(import.meta.dirname, "..", "plugins", "moon");

const freePort = () =>
	new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});

/** A model server that lists `ids`, counting each GET /v1/models; it can be told to wait before it answers. */
async function modelServer(ids: () => string[], delayMs = 0) {
	const seen: string[] = [];
	const srv = http.createServer((req, res) => {
		seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
		setTimeout(() => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: ids().map((id) => ({ id })) }));
		}, delayMs);
	});
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
	return { seen, port: (srv.address() as net.AddressInfo).port, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

/** A runtime on a scratch HOME holding a known fake key, with moon and local-tools loaded, a persona that uses moon and one that names a tool nothing gives. */
async function setup(model: { port: number; id?: string } | null, clock?: { t: number }) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-hs-home-"));
	fs.mkdirSync(path.join(home, ".config", "bots"), { recursive: true });
	fs.writeFileSync(path.join(home, ".config", "bots", "model_key"), `${SECRET}\n`);
	const house = makeHouse({
		ops: persona("Ops.", "  tools: [moon_phase]\n"),
		news: persona("News.", "  tools: [oc, nothing_gives_this]\n"),
	}, `plugins:\n  - ${MOON}\n  - ${LOCAL_TOOLS}\n${model ? `model:\n  base_url: http://127.0.0.1:${model.port}/v1\n  id: ${model.id ?? "qwen"}\n  key_file: model_key\n` : ""}`);
	const env = { HOME: home };
	const config = loadConfig(house.root, env);
	const choice = resolveModel(config);
	const plugins = await loadPlugins([MOON, LOCAL_TOOLS], house.root);
	const { rt } = await openRuntime(house, [], { plugins, modelChoice: choice, env, probe: probeFor(choice, env), ...(clock ? { now: () => clock.t } : {}) });
	const port = await freePort();
	const web = await listen({ ...rt.config, port }, TOKEN);
	web.attach(rt);
	const base = `http://127.0.0.1:${port}`;
	const call = (route: string, init: RequestInit & { token?: string | null; type?: string | null } = {}) =>
		fetch(base + route, {
			...init,
			headers: { ...(init.token === null ? {} : { authorization: `Bearer ${init.token ?? TOKEN}` }), ...(init.type === null ? {} : { "content-type": init.type ?? "application/json" }) },
		});
	return { rt, web, call, home, port, house };
}
const post = (body: string = "{}") => ({ method: "POST", body });

test("the settings routes need the token and a known Host, and are never cached", async () => {
	const m = await modelServer(() => ["qwen"]);
	const { rt, web, call, port } = await setup({ port: m.port });
	try {
		assert.equal((await call("/api/settings", { token: null })).status, 401);
		assert.equal((await call("/api/settings/model/check", { ...post(), token: null })).status, 401);
		const ok = await call("/api/settings");
		assert.equal(ok.status, 200);
		assert.equal(ok.headers.get("cache-control"), "no-store");
		const checked = await call("/api/settings/model/check", post());
		assert.equal(checked.headers.get("cache-control"), "no-store");
		for (const [method, route] of [["GET", "/api/settings"], ["POST", "/api/settings/model/check"]]) {
			const status = await new Promise<number>((resolve) => {
				const req = http.request({ host: "127.0.0.1", port, path: route, method, headers: { host: "evil.example:7799", authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } }, (res) => resolve(res.statusCode ?? 0));
				req.end("{}");
			});
			assert.equal(status, 403, `${method} ${route} with a foreign Host`);
		}
	} finally {
		await web.close();
		await rt.close();
		await m.close();
	}
});

test("GET /api/settings shows the model, the plugins with who uses each tool, what no plugin gives, and this computer", async () => {
	const m = await modelServer(() => ["qwen"]);
	const { rt, web, call, house } = await setup({ port: m.port });
	try {
		const body = (await (await call("/api/settings")).json()) as Record<string, any>;
		assert.deepEqual(Object.keys(body).sort(), ["computer", "edit", "model", "plugins", "update"]);
		assert.equal(body.model.configured, true);
		assert.equal(body.model.id, "qwen");
		assert.equal(body.model.base_url, `http://127.0.0.1:${m.port}/v1`);
		assert.deepEqual(body.model.key, { source: "file", file: "model_key", found: true });
		assert.equal(body.plugins.key, "listed");
		const moon = body.plugins.items.find((i: { name: string }) => i.name === "moon");
		assert.equal(moon.in_repo, true);
		assert.equal(moon.tools[0].name, "moon_phase");
		assert.equal(moon.tools[0].available, null);
		assert.deepEqual(moon.tools[0].used_by, [{ id: "ops", name: "ops" }]);
		assert.ok(body.plugins.items.some((i: { name: string }) => i.name === "local-tools"));
		assert.deepEqual(body.plugins.missing, [{ persona: "news", name: "news", tools: ["nothing_gives_this"] }]);
		assert.equal(body.computer.house, house.root);
		assert.equal(body.computer.secrets.kind, "memory", "the suite's runtime keeps its secrets in memory");
		assert.deepEqual(Object.keys(body.computer).sort(), ["house", "secrets", "sha", "started_at", "version"]);
	} finally {
		await web.close();
		await rt.close();
		await m.close();
	}
});

test("no response of the settings routes holds the model's key, the page token or a path under ~/.config", async () => {
	const m = await modelServer(() => ["qwen"]);
	const { rt, web, call, home } = await setup({ port: m.port });
	try {
		const texts = [await (await call("/api/settings")).text(), await (await call("/api/settings/model/check", post())).text()];
		const down = await setup({ port: await freePort() });
		try {
			texts.push(await (await down.call("/api/settings/model/check", post())).text());
			texts.push(await (await down.call("/api/settings")).text());
		} finally {
			await down.web.close();
			await down.rt.close();
		}
		assert.equal(texts.length, 4);
		for (const t of texts) {
			assert.ok(t.length > 20);
			for (const secret of [SECRET, TOKEN, home, ".config", "model_key\n"]) assert.ok(!t.includes(secret), `a response holds ${secret === SECRET ? "the key" : secret === TOKEN ? "the token" : secret}`);
		}
		// The key is what the server was sent, so the stub did see it: the point is that nothing came back.
		assert.match(m.seen[0], new RegExp(`Bearer ${SECRET}`));
	} finally {
		await web.close();
		await rt.close();
		await m.close();
	}
});

test("Check now: a server that lists the model is ready", async () => {
	const m = await modelServer(() => ["qwen"]);
	const { rt, web, call } = await setup({ port: m.port });
	try {
		const r = await call("/api/settings/model/check", post());
		assert.equal(r.status, 200);
		const b = (await r.json()) as Record<string, unknown>;
		assert.equal(b.ok, true);
		assert.equal(b.url, `http://127.0.0.1:${m.port}/v1/models`);
		assert.equal(b.said, "answered 200 and lists qwen");
		assert.match(String(b.not_checked), /^Not checked: that the model calls tools/);
		assert.match(String(b.checked_at), /^\d{4}-\d{2}-\d{2}T/);
		assert.equal(b.cached, false);
	} finally {
		await web.close();
		await rt.close();
		await m.close();
	}
});

test("Check now: while a key refusal is held, the verdict says why runs still wait, and without one it does not", async () => {
	const m = await modelServer(() => ["qwen"]);
	const clock = { t: Date.now() };
	const { rt, web, call } = await setup({ port: m.port }, clock);
	try {
		const plain = (await (await call("/api/settings/model/check", post())).json()) as Record<string, unknown>;
		assert.equal(plain.held, undefined);
		const priv = rt as unknown as { health: { refused?: unknown }; modelKeyNow(): string | undefined; checking?: unknown };
		priv.health.refused = { code: 401, key: priv.modelKeyNow(), why: "the model's server refused the key (401): fix the key file or the account, then restart bots" };
		priv.checking = undefined;
		clock.t += 6_000;
		const held = (await (await call("/api/settings/model/check", post())).json()) as Record<string, unknown>;
		assert.equal(held.ok, true);
		assert.match(String(held.held), /^the model's server refused the key \(401\)/);
		priv.health.refused = { code: 401, key: "another key", why: "the model's server refused the key (401): fix the key file or the account, then restart bots" };
		priv.checking = undefined;
		clock.t += 6_000;
		assert.equal(((await (await call("/api/settings/model/check", post())).json()) as Record<string, unknown>).held, undefined, "a key written since lifts the hold");
	} finally {
		await web.close();
		await rt.close();
		await m.close();
	}
});

test("Check now: an unlisted model gives 20 of the ids with the count, cleaned", async () => {
	const ids = Array.from({ length: 25 }, (_, i) => (i === 0 ? "bad\u001b[2Jid" : `m${i}`));
	const m = await modelServer(() => ids);
	const { rt, web, call } = await setup({ port: m.port });
	try {
		const b = (await (await call("/api/settings/model/check", post())).json()) as { ok: boolean; kind: string; listed: string[]; listed_count: number; said: string };
		assert.equal(b.ok, false);
		assert.equal(b.kind, "unlisted");
		assert.equal(b.said, "answered 200 and does not list qwen");
		assert.equal(b.listed.length, 20);
		assert.equal(b.listed_count, 25);
		assert.ok(!b.listed.join("").includes("\u001b"), "a control character in an id is made visible");
	} finally {
		await web.close();
		await rt.close();
		await m.close();
	}
});

test("Check now: a server that is down says so, with the reason's code", async () => {
	const { rt, web, call } = await setup({ port: await freePort() });
	try {
		const b = (await (await call("/api/settings/model/check", post())).json()) as { ok: boolean; kind: string; said: string };
		assert.equal(b.ok, false);
		assert.equal(b.kind, "down");
		assert.match(b.said, /^no answer \(ECONNREFUSED\)$/);
	} finally {
		await web.close();
		await rt.close();
	}
});

test("two presses at once reach the server once, and a press within 5 seconds is answered from the last", async () => {
	const m = await modelServer(() => ["qwen"], 100);
	const clock = { t: 1_000_000 };
	const { rt, web, call } = await setup({ port: m.port }, clock);
	try {
		await rt.probeNow(); // the runtime's own verdict is in, so a check that agrees asks nothing more
		const probesBefore = m.seen.length;
		const [a, b] = await Promise.all([call("/api/settings/model/check", post()), call("/api/settings/model/check", post())]);
		const [ja, jb] = [(await a.json()) as { cached: boolean }, (await b.json()) as { cached: boolean }];
		assert.deepEqual([ja.cached, jb.cached].sort(), [false, true]);
		assert.equal(m.seen.length - probesBefore, 1, "one request to the model's server");
		clock.t += 4_000;
		assert.equal(((await (await call("/api/settings/model/check", post())).json()) as { cached: boolean }).cached, true);
		assert.equal(m.seen.length - probesBefore, 1);
		clock.t += 2_000;
		assert.equal(((await (await call("/api/settings/model/check", post())).json()) as { cached: boolean }).cached, false);
		assert.equal(m.seen.length - probesBefore, 2, "6 seconds on, it asks again");
	} finally {
		await web.close();
		await rt.close();
		await m.close();
	}
});

test("a check that finds the model ready moves a runtime that held it down, so runs stop waiting", async () => {
	const m = await modelServer(() => ["qwen"]);
	const { rt, web, call } = await setup({ port: m.port });
	try {
		rt.model = "the model's server is unreachable: ECONNREFUSED";
		const r = await call("/api/settings/model/check", post());
		assert.equal(r.status, 200);
		await until(() => rt.model === true, 5_000, "the runtime to follow the check");
	} finally {
		await web.close();
		await rt.close();
		await m.close();
	}
});

test("Check now with no model block is a 409, a body that is not JSON a 415, and one over 1 KB a 413", async () => {
	const { rt, web, call } = await setup(null);
	try {
		const none = await call("/api/settings/model/check", post());
		assert.equal(none.status, 409);
		assert.match(((await none.json()) as { error: string }).error, /^No model is set up yet: choose one with Edit, then Apply and restart\./);
		assert.equal((await call("/api/settings/model/check", { ...post("x"), type: "text/plain" })).status, 415);
		assert.equal((await call("/api/settings/model/check", post(`{"a":"${"x".repeat(2000)}"}`))).status, 413);
		const model = ((await (await call("/api/settings")).json()) as { model: { configured: boolean } }).model;
		assert.equal(model.configured, false);
	} finally {
		await web.close();
		await rt.close();
	}
});
