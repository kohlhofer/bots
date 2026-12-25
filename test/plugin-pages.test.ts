// The plugin seams beyond tools (docs/plugins.md, Pages and Services): a claimed bots.yaml key, a service with routes and a socket that the core
// checks, pages and their files, the bundled voice plugin a voice: block loads, and what the core guards on the plugin's behalf.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { loadConfig } from "../src/config.ts";
import type { Plugin, PluginSocket, ServiceEnv } from "../src/plugin-api.ts";
import { BUNDLED, claimable, claimRefusal, installPlugins, loadPlugins, pluginEnv, pluginSpecs, type PluginLoad, type Reserved } from "../src/plugin.ts";
import { listen } from "../src/web.ts";
import { makeHouse, openRuntime, persona, NO_VOICE } from "./helpers.ts";

const NONE: Reserved = { names: new Set(["shell"]), prefixes: ["bots_"] };
const TOKEN = "k".repeat(64);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "pibots-pages-"));

/** A plugin folder with an index that default-exports `code`, and a ui folder with these files. */
function folder(code: string, ui: Record<string, string> = {}): string {
	const dir = tmp();
	fs.writeFileSync(path.join(dir, "index.js"), code);
	if (Object.keys(ui).length) {
		fs.mkdirSync(path.join(dir, "ui"));
		for (const [n, t] of Object.entries(ui)) fs.writeFileSync(path.join(dir, "ui", n), t);
	}
	return dir;
}
const loaded = (plugin: Plugin, ui?: string): PluginLoad => ({ spec: plugin.name, path: "/x", plugin, ...(ui ? { ui } : {}), state: "loaded" });

// ---- loading: what a plugin may declare ----

test("a plugin may give only pages, only a service or only tools; one that gives nothing, or a key it may not have, is refused before anything runs", async () => {
	const house = makeHouse({});
	const pages = folder('export default { name: "p", ui: "ui", pages: [{ id: "main", label: "Main", module: "main.js", styles: ["main.css"] }] };', { "main.js": "", "main.css": "" });
	const service = folder('export default { name: "s", start: () => ({}) };');
	const nothing = folder('export default { name: "n" };');
	const extra = folder('export default { name: "e", start: () => ({}), hooks: [] };');
	const provider = folder('export default { name: "q", provider: { kind: "q", label: "Q", fields: [], parse: () => ({}), values: () => ({}) } };');
	const loads = await loadPlugins([pages, service, nothing, extra, provider], house.root);
	assert.deepEqual(loads.map((l) => l.state), ["loaded", "loaded", "refused", "refused", "refused"]);
	assert.match(loads[2].error!, /gives tools, house hooks, a service \(start\), pages or a model provider: it has none/);
	assert.match(loads[3].error!, /not hooks/);
	// A provider from outside the repo is refused: the model is read before plugins load.
	assert.match(loads[4].error!, /a model provider must come with bots for now/);
	assert.equal(loads[0].ui, fs.realpathSync(path.join(pages, "ui")));
});

test("pages are checked against the ui folder: the module and styles are plain names there, the folder is inside the plugin's own, ids do not repeat", async () => {
	const house = makeHouse({});
	const page = (p: string, ui: Record<string, string> = { "a.js": "", "a.css": "" }, uiKey = '"ui"') => folder(`export default { name: "p", ui: ${uiKey}, pages: [${p}] };`, ui);
	const cases: [string, RegExp][] = [
		[page('{ id: "a", label: "A", module: "missing.js" }'), /missing\.js is not in its ui folder/],
		[page('{ id: "a", label: "A", module: "A.js" }'), /A\.js is not a file name/],
		[page('{ id: "a", label: "A", module: "a.css" }'), /module is a \.js file/],
		[page('{ id: "a", label: "A", module: "a.js", styles: ["a.js"] }'), /styles are \.css files/],
		[page('{ id: "a", label: "A", module: "a.js" }, { id: "a", label: "B", module: "a.js" }'), /not repeat/],
		[page('{ id: "a", label: "Line\\nbreak", module: "a.js" }'), /label must be one plain line/],
		[page('{ id: "a", label: "A", module: "a.js", hook: 1 }'), /not hook/],
		[page('{ id: "a", label: "A", module: "a.js" }', {}, '".."'), /must be inside the plugin's own folder/],
		[page('{ id: "a", label: "A", module: "a.js" }', {}, '"/tmp"'), /ui must be a folder inside the plugin's/],
		[page('{ id: "a", label: "A", module: "a.js" }', {}, '"gone"'), /ui folder gone is not there/],
		[page('{ id: "a", label: "A", module: "a.js", place: "footer" }'), /place is "sidebar", "apps", "home", "chat", "settings" or "navigation"/],
		[page('{ id: "a", label: "A", module: "a.js", place: "home", alias: "a" }'), /a section on Home or in the chat has no alias or icon/],
		[page('{ id: "a", label: "A", module: "a.js", place: "settings", icon: "plug" }'), /a Settings tab has no alias or icon/],
	];
	const loads = await loadPlugins(cases.map(([d]) => d), house.root);
	loads.forEach((l, i) => {
		assert.equal(l.state, "refused", cases[i][0]);
		assert.match(l.error!, cases[i][1]);
	});
});

test("a config key must be a plain name that is not the core's, with a parse function", async () => {
	const house = makeHouse({});
	const cfg = (c: string) => folder(`export default { name: "c", start: () => ({}), config: ${c} };`);
	const loads = await loadPlugins([cfg('{ key: "model", parse: (x) => x }'), cfg('{ key: "Bad-Key", parse: (x) => x }'), cfg('{ key: "mine" }'), cfg('{ key: "mine", parse: (x) => x, extra: 1 }'), cfg('{ key: "mine", parse: (x) => x }')], house.root);
	assert.deepEqual(loads.map((l) => l.state), ["refused", "refused", "refused", "refused", "loaded"]);
	assert.match(loads[0].error!, /config\.key model is a bots\.yaml key of the core/);
	assert.match(loads[1].error!, /config\.key must be a-z/);
	assert.match(loads[2].error!, /config\.parse must be a function/);
	assert.match(loads[3].error!, /not extra/);
});

// ---- claims ----

test("bots.yaml leaves a key it does not know for a plugin; the plugin that claims it parses it, a second claim and a bad value refuse, and an unclaimed key refuses the start", () => {
	const house = makeHouse({}, "model:\n  base_url: http://127.0.0.1:9/v1\n  id: m\nmine:\n  level: 3\n");
	const config = loadConfig(house.root, {});
	assert.deepEqual(config.extra, { mine: { level: 3 } });
	const yaml = claimable(config);
	assert.equal(yaml.model?.baseUrl, "http://127.0.0.1:9/v1");
	let seen: unknown;
	const mine: Plugin = { name: "mine", config: { key: "mine", parse: (raw, ctx) => ((seen = ctx), { level: (raw as { level: number }).level * 2 }) }, start: () => undefined };
	const again: Plugin = { name: "again", config: { key: "mine", parse: (x) => x }, start: () => undefined };
	const env = pluginEnv(house, () => {}, Date.now);
	const got = installPlugins([loaded(mine), loaded(again)], env, NONE, yaml);
	assert.deepEqual(got.active.map((a) => [a.name, a.config]), [["mine", { level: 6 }]]);
	assert.equal((seen as { file: string }).file, path.join(house.root, "bots.yaml"));
	assert.equal(got.report[1].state, "refused");
	assert.match(got.report[1].error!, /the bots\.yaml key mine is claimed by mine, listed earlier/);
	assert.equal(got.claims.get("mine"), "mine");
	assert.equal(claimRefusal(yaml, got), undefined);

	const bad: Plugin = { name: "mine", config: { key: "mine", parse: () => { throw new Error("parsing bots.yaml: mine.level must be small"); } }, start: () => undefined };
	const refused = installPlugins([loaded(bad)], env, NONE, yaml);
	assert.equal(refused.report[0].state, "refused");
	assert.equal(refused.report[0].error, "parsing bots.yaml: mine.level must be small");

	const none = installPlugins([], env, NONE, yaml);
	assert.match(claimRefusal(yaml, none)!, /unknown field `mine`: no core key, and no plugin listed in plugins: claims it/);
	// The Settings page checks a candidate the same way: a bad value of a claimed key is refused before it is written.
	assert.match(claimRefusal({ ...yaml, extra: { mine: "x" } }, installPlugins([loaded(bad)], env, NONE, { file: "f" }))!, /mine\.level must be small/);
});

test("a start refuses a key no plugin claims, as an unknown key always was", async () => {
	const house = makeHouse({ chief: persona("Chief.") }, "speling: 1\n");
	await assert.rejects(openRuntime(house, [], { plugins: [] }), /unknown field `speling`/);
});

test("a voice: block loads the bundled voice plugin, listed or not, once; no block, or an empty one, loads nothing more", { skip: NO_VOICE }, () => {
	const voice = BUNDLED.find((b) => b.key === "voice")!.dir;
	assert.ok(fs.existsSync(path.join(voice, "index.ts")));
	assert.deepEqual(pluginSpecs({ plugins: ["/a"], extra: { voice: { id: "x" } } }), ["/a", voice]);
	assert.deepEqual(pluginSpecs({ plugins: ["/a", voice], extra: { voice: { id: "x" } } }), ["/a", voice], "listed: not twice");
	assert.deepEqual(pluginSpecs({ extra: { voice: { id: "x" } } }), [voice], "plugins: absent still loads it");
	assert.deepEqual(pluginSpecs({ plugins: ["/a"], extra: { voice: null } }), ["/a"]);
	assert.deepEqual(pluginSpecs({ plugins: ["/a"] }), ["/a"]);
	// Unloaded, its key is not an unknown field: a start loads the plugin it belongs to.
	assert.equal(claimRefusal({ file: "f", extra: { voice: { id: "x" } } }, { active: [], claims: new Map() }), undefined);
});

test("the voice plugin in this repo loads through the loader as a start loads it, claims voice:, and has its page and files", { skip: NO_VOICE }, async () => {
	const house = makeHouse({ chief: persona("Chief.") }, "model:\n  base_url: http://127.0.0.1:9/v1\n  id: m\nvoice:\n  id: rt\n  persona: chief\n");
	const config = loadConfig(house.root, {});
	const loads = await loadPlugins(pluginSpecs(config), house.root);
	assert.deepEqual(loads.map((l) => [l.state, l.error]), [["loaded", undefined]]);
	const got = installPlugins(loads, pluginEnv(house, () => {}, Date.now), NONE, claimable(config));
	assert.equal(got.report[0].state, "loaded", got.report[0].error);
	assert.equal(got.claims.get("voice"), "voice");
	assert.deepEqual(got.active[0].config, { id: "rt", baseUrl: "http://127.0.0.1:9/v1", persona: "chief", sharesModel: true });
	assert.deepEqual([...got.active[0].files.keys()].sort(), ["/ui/plugins/voice/tap.js", "/ui/plugins/voice/voice.css", "/ui/plugins/voice/voice.js"]);
	assert.equal(claimRefusal(claimable(config), got), undefined);
});

// ---- the web side ----

const freePort = (): Promise<number> =>
	new Promise((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});

/** A house running one plugin, served on a free port. */
async function serve(plugin: Plugin, ui?: Record<string, string>) {
	const port = await freePort();
	const house = makeHouse({ chief: persona("Chief.") }, `port: ${port}\n`);
	let dir: string | undefined;
	if (ui) {
		dir = tmp();
		for (const [n, t] of Object.entries(ui)) fs.writeFileSync(path.join(dir, n), t);
	}
	const t = await openRuntime(house, [], { plugins: [loaded(plugin, dir)] });
	const web = await listen({ ...t.rt.config, port }, TOKEN);
	web.attach(t.rt);
	const call = (route: string, init: RequestInit & { token?: string | null } = {}) =>
		fetch(`http://127.0.0.1:${port}${route}`, { ...init, headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", ...(init.token === null ? {} : { authorization: `Bearer ${init.token ?? TOKEN}` }) } });
	const close = async () => {
		await web.close();
		await t.rt.close();
	};
	return { ...t, port, call, close };
}

test("a route's local is the owner's own device: true from this Mac and from the tailnet through Tailscale Serve, false behind any other proxy", async () => {
	const seen: { local: boolean }[] = [];
	const plugin: Plugin = { name: "echo", start: () => ({ route: (req) => (seen.push(req), { body: { ok: true } }) }) };
	const port = await freePort();
	const t = await openRuntime(makeHouse({ chief: persona("Chief.") }, `port: ${port}\n`), [], { plugins: [loaded(plugin)] });
	const web = await listen({ ...t.rt.config, port, allowedHosts: [`bots.test:${port}`] }, TOKEN);
	web.attach(t.rt);
	// node:http, because fetch does not let a request choose its Host.
	const get = (host: string, extra: Record<string, string> = {}) =>
		new Promise<boolean>((resolve, reject) => {
			const req = http.request({ host: "127.0.0.1", port, path: "/api/plugins/echo/x", headers: { host, authorization: `Bearer ${TOKEN}`, ...extra } }, (res) => {
				res.resume();
				res.on("end", () => (res.statusCode === 200 ? resolve(seen.at(-1)!.local) : reject(new Error(String(res.statusCode)))));
			});
			req.on("error", reject);
			req.end();
		});
	try {
		assert.equal(await get(`127.0.0.1:${port}`), true, "this Mac");
		assert.equal(await get(`bots.test:${port}`, { "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.64.0.9" }), true, "the owner's device on the tailnet");
		assert.equal(await get(`bots.test:${port}`, { "x-forwarded-for": "100.64.0.9" }), false, "a proxy that names no tailnet user");
		assert.equal(await get(`bots.test:${port}`, { "tailscale-user-login": "owner@example.com", "tailscale-funnel-request": "?1" }), false, "Funnel");
	} finally {
		await web.close();
		await t.rt.close();
	}
});

test("a service's routes answer behind the token with the parsed request; a throw is a plain 500, a reply holding the token is held back, and a body over 64 KB is refused", async () => {
	const seen: unknown[] = [];
	let env!: ServiceEnv;
	const plugin: Plugin = {
		name: "echo",
		start: (e) => {
			env = e;
			return {
				route: (req) => {
					seen.push(req);
					if (req.path === "boom") throw new Error("secret detail");
					if (req.path === "leak") return { body: { said: TOKEN.slice(3, 40) } };
					if (req.path === "relay") return { body: env.relay("chief", String((req.body as { text?: string })?.text ?? ""), { session: env.ulid() }) };
					return { status: 201, body: { ok: true } };
				},
			};
		},
	};
	const r = await serve(plugin);
	try {
		assert.equal((await r.call("/api/plugins/echo/hello", { token: null })).status, 401);
		const ok = await r.call("/api/plugins/echo/a/b?x=1&x=2&y=", {});
		assert.equal(ok.status, 201);
		assert.equal(ok.headers.get("cache-control"), "no-store");
		assert.match(String((seen.at(-1) as { host?: string }).host), /^127\.0\.0\.1:\d+$/, "the Host the core checked");
		assert.deepEqual(seen.at(-1), { method: "GET", path: "a/b", query: { x: "1", y: "" }, local: true, host: (seen.at(-1) as { host: string }).host });
		await r.call("/api/plugins/echo/post", { method: "POST", body: JSON.stringify({ n: 1 }) });
		assert.deepEqual(seen.at(-1), { method: "POST", path: "post", query: {}, local: true, host: (seen.at(-1) as { host: string }).host, body: { n: 1 } });
		assert.equal((await r.call("/api/plugins/echo/post", { method: "POST", body: "{nope" })).status, 400);
		assert.equal((await r.call("/api/plugins/echo/post", { method: "POST", body: JSON.stringify({ s: "x".repeat(70_000) }) })).status, 413);
		const boom = await r.call("/api/plugins/echo/boom");
		assert.equal(boom.status, 500);
		assert.ok(!(await boom.text()).includes("secret detail"));
		const leak = await r.call("/api/plugins/echo/leak");
		assert.equal(leak.status, 500);
		assert.ok(!(await leak.text()).includes(TOKEN.slice(3, 40)), "the token never leaves in a plugin's reply");
		assert.equal((await r.call("/api/plugins/other/x")).status, 404);
		assert.equal((await r.call("/api/plugins/echo/socket/ticket", { method: "POST" })).status, 404, "no socket declared");
		// relay writes a voice message from bots: never the owner's words, and the persona is woken for it.
		const relayed = (await (await r.call("/api/plugins/echo/relay", { method: "POST", body: JSON.stringify({ text: "what is on today" }) })).json()) as { ok: boolean; id: string };
		assert.equal(relayed.ok, true);
		const m = env.message("chief", relayed.id)!;
		assert.equal(m.from, "bots");
		assert.equal(m.kind, "voice");
		assert.equal(env.personaProblem("chief"), undefined);
		assert.equal(env.personaProblem("nobody"), "missing");
		assert.equal(env.message("../etc", relayed.id), undefined, "a box that is not the owner's or a persona's reads nothing");
		// personas (API 12): every persona with its name and the face the page draws; the relayed request has woken chief or it has answered.
		const faces = await env.personas();
		const chief = faces.find((p) => p.id === "chief");
		assert.ok(chief, "chief is listed");
		assert.equal(typeof chief.name, "string");
		assert.ok(["working", "unread", "idle"].includes(chief.face), `chief's face is ${chief.face}`);
		assert.ok(faces.every((p) => ["failed", "waiting", "working", "unread", "asleep", "idle"].includes(p.face)));
	} finally {
		await r.close();
	}
});

test("a page's files are served open from its ui folder, its entry is listed while nav() says so, and a start that throws leaves the files without a service", async () => {
	let shown = true;
	const plugin: Plugin = { name: "pg", ui: "ui", pages: [{ id: "main", label: "Main", module: "main.js", styles: ["main.css"] }], start: () => ({ nav: () => shown }) };
	const r = await serve(plugin, { "main.js": "export function view() {}", "main.css": ".x{}" });
	try {
		const js = await r.call("/ui/plugins/pg/main.js", { token: null });
		assert.equal(js.status, 200);
		assert.equal(js.headers.get("content-type"), "text/javascript; charset=utf-8");
		assert.equal((await r.call("/ui/plugins/pg/other.js", { token: null })).status, 401);
		const pages = async () => ((await (await r.call("/api/personas")).json()) as { pages: unknown[] }).pages;
		assert.deepEqual(await pages(), [{ plugin: "pg", id: "main", label: "Main", module: "main.js", styles: ["main.css"], place: "sidebar" }]);
		shown = false;
		assert.deepEqual(await pages(), []);
	} finally {
		await r.close();
	}
	const broken = await serve({ name: "br", ui: "ui", pages: [{ id: "main", label: "Main", module: "main.js" }], start: () => { throw new Error("no"); } }, { "main.js": "" });
	try {
		assert.equal((await broken.call("/ui/plugins/br/main.js", { token: null })).status, 200);
		assert.equal((await broken.call("/api/plugins/br/x")).status, 404);
		assert.ok(broken.logs.some((l) => /plugin br: start failed: no/.test(l)));
		const report = broken.rt.plugins.report.find((x) => x.name === "br")!;
		assert.deepEqual([report.state, report.problems], ["loaded", ["its service did not start: no"]], "it stays loaded, and its report says what did not start");
	} finally {
		await broken.close();
	}
});

test("a plugin whose house() throws, or whose message kind an earlier plugin has, stays loaded with the problem on its report; one that started has none", async () => {
	const ok: Plugin = { name: "first", kinds: ["job-x"], house: () => ({}) };
	const clash: Plugin = { name: "second", kinds: ["job-x"], house: () => ({}) };
	const throws: Plugin = { name: "third", house: () => { throw new Error("no data folder"); } };
	const t = await openRuntime(makeHouse({ chief: persona("Chief.") }), [], { plugins: [loaded(ok), loaded(clash), loaded(throws)] });
	try {
		const of = (n: string) => t.rt.plugins.report.find((x) => x.name === n)!;
		assert.equal(of("first").problems, undefined);
		assert.deepEqual([of("second").state, of("second").problems], ["loaded", ["its message kind job-x is first's, so its house hooks are off"]]);
		assert.deepEqual([of("third").state, of("third").problems], ["loaded", ["its house hooks did not start, so they are off: no data folder"]]);
	} finally {
		await t.rt.close();
	}
});

test("a socket opens only with a fresh ticket from this page's own origin; the plugin gets it checked, and a frame holding the token is never sent", async () => {
	let socket!: PluginSocket;
	const got: unknown[] = [];
	const plugin: Plugin = {
		name: "sock",
		start: () => ({ socket: { maxPayload: 1024, accept: (s) => ((socket = s), s.onJson((m) => got.push(m)), s.onBinary((b) => got.push(b.length))) } }),
	};
	const r = await serve(plugin);
	const open = (ticket: string, origin = `http://127.0.0.1:${r.port}`): Promise<WebSocket | string> =>
		new Promise((resolve) => {
			const ws = new WebSocket(`ws://127.0.0.1:${r.port}/api/plugins/sock/socket`, ["bots-plugin", `ticket.${ticket}`], { headers: { host: `127.0.0.1:${r.port}`, origin } });
			ws.on("open", () => resolve(ws));
			ws.on("unexpected-response", (_q, res) => resolve(String(res.statusCode)));
			ws.on("error", (e) => resolve(e.message));
		});
	const ticket = async () => ((await (await r.call("/api/plugins/sock/socket/ticket", { method: "POST" })).json()) as { ticket: string }).ticket;
	try {
		assert.equal((await r.call("/api/plugins/sock/socket/ticket", { method: "POST", token: null })).status, 401);
		assert.equal(await open("never-made"), "401");
		const t = await ticket();
		assert.equal(await open(t, "http://evil.example"), "403");
		const ws = (await open(t)) as WebSocket;
		assert.equal(typeof ws, "object");
		assert.equal(await open(t), "401", "a ticket is spent once");
		const frames: string[] = [];
		ws.on("message", (d) => frames.push(String(d)));
		ws.send(JSON.stringify({ hi: 1 }));
		ws.send("not json");
		ws.send(new Uint8Array(10), { binary: true });
		const until = async (f: () => boolean) => { for (let i = 0; i < 100 && !f(); i++) await new Promise((x) => setTimeout(x, 10)); };
		await until(() => got.length === 2);
		assert.deepEqual(got, [{ hi: 1 }, 10], "JSON parsed, a frame that is not JSON dropped");
		socket.json({ said: `here ${TOKEN.slice(10, 30)}` });
		socket.json({ said: "fine" });
		await until(() => frames.length === 1);
		assert.deepEqual(frames, ['{"said":"fine"}'], "the frame with the token was withheld");
		assert.ok(r.logs.some((l) => /held the bots token and was not sent/.test(l)));
		ws.close();
	} finally {
		await r.close();
	}
});

test("plugins_off: a listed or bundled folder there is not loaded, its entry stays, and a key an off plugin may own is not refused", () => {
	const voice = BUNDLED.find((b) => b.key === "voice")!.dir;
	const house = makeHouse({}, `plugins:\n  - /a\n  - /b\nplugins_off:\n  - /b\n  - ${voice}\nvoice:\n  id: rt\nmine: 1\n`);
	const config = loadConfig(house.root, {});
	assert.deepEqual(config.pluginsOff, ["/b", voice]);
	assert.deepEqual(config.plugins, ["/a", "/b"]);
	assert.deepEqual(pluginSpecs(config), ["/a"], "off wins over listed, and over the key that would load a bundled plugin");
	assert.equal(claimRefusal(claimable(config), { active: [], claims: new Map() }), undefined, "mine: may belong to /b, whose code does not run to say");
	assert.throws(() => loadConfig(makeHouse({}, "plugins_off: x\n").root, {}), /plugins_off must be a list of folders/);
});

// ---- declarative pages (API 9): a view the core draws, and the actions its buttons run ----

test("a declarative page names a view and needs no ui folder; a query with a module, a bad name, or no service to answer it is refused", async () => {
	const house = makeHouse({});
	const ok = folder('export default { name: "d", api: 9, start: () => ({ views: { main: () => null } }), pages: [{ id: "main", label: "Main", query: "main" }, { id: "home", label: "Home bit", query: "main", place: "home" }] };');
	const both = folder('export default { name: "b", ui: "ui", start: () => ({}), pages: [{ id: "a", label: "A", query: "a", module: "a.js" }] };', { "a.js": "" });
	const badName = folder('export default { name: "n", start: () => ({}), pages: [{ id: "a", label: "A", query: "No Way" }] };');
	const noService = folder('export default { name: "s", pages: [{ id: "a", label: "A", query: "a" }] };');
	const mixed = folder('export default { name: "m", ui: "ui", start: () => ({}), pages: [{ id: "a", label: "A", query: "a" }, { id: "b", label: "B", module: "b.js" }] };', { "b.js": "" });
	const loads = await loadPlugins([ok, both, badName, noService, mixed], house.root);
	assert.deepEqual(loads.map((l) => l.state), ["loaded", "refused", "refused", "refused", "loaded"]);
	assert.match(loads[1].error!, /a query or a module, not both/);
	assert.match(loads[2].error!, /query must name one of the service's views/);
	assert.match(loads[3].error!, /a query page needs a service \(start\)/);
});

test("a view is checked before the page gets it; an action gets its checked arguments and where it was pressed, and answers a short line or a refusal", async () => {
	const pressed: unknown[] = [];
	let view: unknown = { c: "Card", title: "Today", children: [{ c: "EntityList", items: [{ c: "Item", title: "A​task https://x.com/a " + "y".repeat(300), href: "#/board/t1", persona: "chief" }] }, { c: "Button", label: "Go", action: "go", args: { id: "t1", n: 2 } }] };
	const plugin: Plugin = {
		name: "dv",
		api: 9,
		pages: [{ id: "main", label: "Main", query: "main" }, { id: "chat", label: "Chat bit", query: "main", place: "chat" }],
		start: () => ({
			views: { main: (req) => (pressed.push({ view: req }), view as never) },
			actions: {
				go: (req) => (pressed.push(req), req.args.id === "t1" ? { ok: true, notice: "Done   it." } : { ok: false, error: "No such task." }),
				boom: () => { throw new Error("secret detail"); },
				leak: () => ({ ok: true, notice: TOKEN.slice(0, 30) }),
			},
			route: () => ({ body: { mine: true } }),
		}),
	};
	const r = await serve(plugin);
	try {
		const pages = ((await (await r.call("/api/personas")).json()) as { pages: unknown[] }).pages;
		assert.deepEqual(pages[0], { plugin: "dv", id: "main", label: "Main", query: "main", styles: [], place: "sidebar" }, "the page names its view, not a module");
		assert.equal((await r.call("/api/plugins/dv/views/main", { token: null })).status, 401, "behind the token");
		const got = (await (await r.call("/api/plugins/dv/views/main?persona=chief&path=t1/more")).json()) as { view: { children: { items: { title: string; href: string; persona: string }[] }[] } };
		const item = got.view.children[0].items[0];
		assert.ok(!item.title.includes("​"), "hidden characters dropped");
		assert.equal([...item.title].length, 200, "cut to 200 with an ellipsis");
		assert.ok(item.title.endsWith("…") && item.title.includes("https://x.com/a"), "a web address in a plugin's text stays plain text");
		assert.deepEqual([item.href, item.persona], ["#/board/t1", "chief"]);
		assert.deepEqual((pressed.at(-1) as { view: { persona: string; path: string[] } }).view.persona, "chief");
		assert.deepEqual((pressed.at(-1) as { view: { path: string[] } }).view.path, ["t1", "more"]);
		// A view the catalog refuses is an error the page shows, naming where and why.
		view = { c: "Card", children: [{ c: "Link", label: "out", href: "https://evil.example/" }] };
		const refused = await r.call("/api/plugins/dv/views/main");
		assert.equal(refused.status, 500);
		assert.match(((await refused.json()) as { error: string }).error, /view main could not be shown: \/view\/children\/0\/href: must be an address in the page/);
		view = null;
		assert.deepEqual(await (await r.call("/api/plugins/dv/views/main")).json(), { view: null }, "null: nothing to show");
		assert.equal((await r.call("/api/plugins/dv/views/nope")).status, 404);
		assert.equal((await r.call("/api/plugins/dv/views/main", { method: "POST", body: "{}" })).status, 405);
		// Actions.
		const go = await r.call("/api/plugins/dv/actions/go", { method: "POST", body: JSON.stringify({ args: { id: "t1" }, persona: "chief", path: ["t1"] }) });
		assert.deepEqual(await go.json(), { ok: true, notice: "Done it." });
		assert.deepEqual(pressed.at(-1), { persona: "chief", path: ["t1"], local: true, host: (pressed.at(-1) as { host: string }).host, args: { id: "t1" } });
		assert.deepEqual(await (await r.call("/api/plugins/dv/actions/go", { method: "POST", body: JSON.stringify({ args: { id: "zz" } }) })).json(), { ok: false, error: "No such task." });
		assert.equal((await r.call("/api/plugins/dv/actions/go", { method: "POST", body: JSON.stringify({ args: { id: { deep: 1 } } }) })).status, 400, "arguments are plain values only");
		// A Reply's line (API 19) comes as text, whole; it is text only, and has a longest.
		await r.call("/api/plugins/dv/actions/go", { method: "POST", body: JSON.stringify({ args: { id: "t1" }, text: "the blue one" }) });
		assert.equal((pressed.at(-1) as { text?: string }).text, "the blue one");
		for (const text of [7, "x".repeat(4001)]) assert.equal((await r.call("/api/plugins/dv/actions/go", { method: "POST", body: JSON.stringify({ args: { id: "t1" }, text }) })).status, 400);
		assert.equal((await r.call("/api/plugins/dv/actions/go")).status, 405, "POST only");
		const boom = await r.call("/api/plugins/dv/actions/boom", { method: "POST", body: "{}" });
		assert.equal(boom.status, 500);
		assert.ok(!(await boom.text()).includes("secret detail"));
		const leak = await r.call("/api/plugins/dv/actions/leak", { method: "POST", body: "{}" });
		assert.equal(leak.status, 500, "a notice holding the token is held back");
		assert.deepEqual(await (await r.call("/api/plugins/dv/other")).json(), { mine: true }, "the plugin's own routes still answer");
	} finally {
		await r.close();
	}
});
