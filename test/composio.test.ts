// The Composio plugin end to end, against a stand-in for Composio's API: the key is tried before it is kept, the catalogue is read, Connect
// opens a sign-in, and an account that turns active becomes an MCP app in connections.json, its read-only tools as reads and the key in its
// Keychain slot. The Apps page then gives it to a bot (bots.mcp, with the card's sentences first), a held app cannot be removed, and removing
// one clears it at Composio too. Also the seam itself: a plugin adds only `<plugin>-...` apps, and the page adds none of those.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readConnections } from "../src/connections.ts";
import { keychainStore } from "../src/keychain.ts";
import type { PluginLoad } from "../src/plugin.ts";
import { listen, type Web } from "../src/web.ts";
import { appName, backTo, composioPlugin, definition, parseConfig } from "../plugins/composio/index.ts";
import { mcpAddress } from "../plugins/composio/client.ts";
import { fakeSecurity, makeHouse, openRuntime, persona, sleep } from "./helpers.ts";

const TOKEN = "t".repeat(64);
const KEY = "ak_composioTEST0123456789";

async function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const port = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(port));
		});
	});
}

/** Composio's API as far as the plugin uses it. Every request must carry the right key; `seen` records method and path. */
async function fakeComposio() {
	const seen: string[] = [];
	const state = { status: "INITIATED", authConfigs: [] as { id: string; slug: string }[], callback: "", accounts: 0, servers: 0, statusOf: {} as Record<string, string>, delayOf: {} as Record<string, number> };
	const server = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			const url = new URL(req.url ?? "/", "http://x");
			const p = url.pathname.replace(/^\/api\/v3\.1/, "");
			seen.push(`${req.method} ${p}`);
			const send = (status: number, body: unknown) => {
				res.writeHead(status, { "content-type": "application/json" });
				res.end(JSON.stringify(body));
			};
			if (req.headers["x-api-key"] !== KEY) return send(401, { error: { message: "Invalid API key" } });
			const body = raw ? JSON.parse(raw) : {};
			const gmail = { slug: "gmail", name: "Gmail", auth_schemes: ["OAUTH2"], composio_managed_auth_schemes: ["OAUTH2"], no_auth: false, meta: { logo: "https://logos.example/gmail.png", description: "Mail", categories: [{ name: "Email" }], tools_count: 3 } };
			const own = { slug: "acme", name: "Acme", auth_schemes: ["API_KEY"], composio_managed_auth_schemes: [], no_auth: false, meta: { description: "Needs its own config" } };
			if (req.method === "GET" && p === "/toolkits") return send(200, { items: url.searchParams.get("search") === "acme" ? [own] : [gmail, own], next_cursor: null });
			if (req.method === "GET" && p === "/toolkits/gmail") return send(200, gmail);
			if (req.method === "GET" && p === "/auth_configs") return send(200, { items: state.authConfigs.map((a) => ({ id: a.id, toolkit: { slug: a.slug }, is_composio_managed: true, status: "ENABLED" })) });
			if (req.method === "POST" && p === "/auth_configs") {
				assert.deepEqual(body, { toolkit: { slug: "gmail" }, auth_config: { type: "use_composio_managed_auth" } });
				state.authConfigs.push({ id: "ac_1", slug: "gmail" });
				return send(201, { toolkit: { slug: "gmail" }, auth_config: { id: "ac_1" } });
			}
			if (req.method === "POST" && p === "/connected_accounts/link") {
				assert.equal(body.auth_config_id, "ac_1");
				assert.equal(body.user_id, "tester");
				state.callback = body.callback_url;
				state.accounts++;
				return send(201, { redirect_url: "https://connect.composio.dev/link/abc", connected_account_id: `ca_${state.accounts}` });
			}
			const acct = /^\/connected_accounts\/(ca_\d+)$/.exec(p);
			if (req.method === "GET" && acct) return void setTimeout(() => send(200, { id: acct[1], status: state.statusOf[acct[1]] ?? state.status, toolkit: { slug: "gmail" }, auth_config: { id: "ac_1" } }), state.delayOf[acct[1]] ?? 0);
			if (req.method === "DELETE" && acct) return send(200, { success: true });
			if (req.method === "GET" && p === "/tools") {
				assert.equal(url.searchParams.get("toolkit_slug"), "gmail");
				return send(200, { items: [{ slug: "GMAIL_FETCH_EMAILS", tags: ["readOnlyHint"] }, { slug: "GMAIL_SEND_EMAIL", tags: ["destructiveHint"] }, { slug: "GMAIL_CREATE_DRAFT", tags: [] }], next_cursor: null });
			}
			if (req.method === "POST" && p === "/mcp/servers/custom") {
				assert.deepEqual(body.toolkits, ["gmail"]);
				assert.deepEqual(body.auth_config_ids, ["ac_1"]);
				assert.deepEqual(body.allowed_tools, ["GMAIL_FETCH_EMAILS", "GMAIL_SEND_EMAIL", "GMAIL_CREATE_DRAFT"]);
				state.servers++;
				return send(201, { id: "mcp_1" });
			}
			if (req.method === "POST" && p === "/mcp/servers/generate") {
				assert.equal(body.mcp_server_id, "mcp_1");
				const ca = body.connected_account_ids[0];
				return send(200, { connected_account_urls: [`https://backend.composio.dev/v3/mcp/mcp_1?include_composio_helper_actions=true&connected_account_id=${ca}`], user_ids_url: [], mcp_url: "https://backend.composio.dev/v3/mcp/mcp_1" });
			}
			if (req.method === "DELETE" && p === "/mcp/mcp_1") return send(200, { deleted: true });
			send(404, { error: { message: "no such route" } });
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { seen, state, base: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/api/v3.1`, close: () => server.closeAllConnections() ?? server.close() };
}

async function start(opts: { block?: boolean } = {}) {
	const fake = await fakeComposio();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-composio-"));
	const file = path.join(dir, "config", "connections.json");
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	fs.writeFileSync(file, JSON.stringify({ connections: {} }), { mode: 0o600 });
	const store = keychainStore({ bin: fakeSecurity(dir), timeoutMs: 500 });
	const port = await freePort();
	const house = makeHouse({ dev: persona("D.", "  session: fresh\n"), chief: persona("C.") }, opts.block === false ? `port: ${port}\n` : `port: ${port}\ncomposio:\n  base_url: ${fake.base}\n  user_id: tester\n`);
	const stateFile = path.join(dir, "config", "composio.json");
	const logoFetch = (async () => new Response(Buffer.from("PNG"), { headers: { "content-type": "image/png" } })) as unknown as typeof fetch;
	const pdir = path.join(import.meta.dirname, "..", "plugins", "composio");
	const load: PluginLoad = { spec: pdir, path: pdir, entry: path.join(pdir, "index.ts"), ui: path.join(pdir, "ui"), plugin: composioPlugin({ stateFile, fetcher: ((u: URL | string, i?: RequestInit) => (String(u).startsWith("https://logos.example/") ? logoFetch(u, i) : fetch(u, i))) as typeof fetch }), state: "loaded" };
	const { rt } = await openRuntime(house, [], { plugins: [load], connections: { config: readConnections(file), secrets: store, file }, mcp: { config: { file: "(test)", servers: new Map(), skipped: [] } } });
	const web: Web = await listen({ ...rt.config, port }, TOKEN);
	web.attach(rt);
	const call = async (route: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
		const res = await fetch(`http://127.0.0.1:${port}${route}`, { method: init.method ?? "GET", headers: { authorization: `Bearer ${TOKEN}`, ...init.headers, ...(init.body === undefined ? {} : { "content-type": "application/json" }) }, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
		return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> };
	};
	const plug = (p: string, init: Parameters<typeof call>[1] = {}) => call(`/api/plugins/composio/${p}`, init);
	const close = async () => {
		await web.close();
		await rt.close();
		fake.close();
	};
	return { rt, fake, house, file, stateFile, store, call, plug, close, onDisk: () => JSON.parse(fs.readFileSync(file, "utf8")).connections as Record<string, any> };
}

test("the bots.yaml block, the app name and the definition", () => {
	assert.deepEqual(parseConfig({}, { file: "b.yaml" }), { baseUrl: "https://backend.composio.dev/api/v3.1" });
	assert.deepEqual(parseConfig({ user_id: "me", base_url: "http://127.0.0.1:9/x/" }, { file: "b.yaml" }), { baseUrl: "http://127.0.0.1:9/x", user: "me" });
	assert.throws(() => parseConfig({ base_url: "http://example.com" }, { file: "b.yaml" }), /composio\.base_url must be https/);
	assert.throws(() => parseConfig({ key: "x" }, { file: "b.yaml" }), /composio\.key is not a field/);
	assert.throws(() => parseConfig("yes", { file: "b.yaml" }), /composio must be a block/);
	// Composio's generated address, as measured: no /mcp at the end (it redirects there) and its helper tools on.
	assert.equal(mcpAddress("https://backend.composio.dev/v3/mcp/abc-1?include_composio_helper_actions=true&user_id=u"), "https://backend.composio.dev/v3/mcp/abc-1/mcp?user_id=u");
	assert.equal(mcpAddress("https://backend.composio.dev/v3/mcp/abc-1/mcp?user_id=u"), "https://backend.composio.dev/v3/mcp/abc-1/mcp?user_id=u");
	assert.equal(mcpAddress("http://backend.composio.dev/v3/mcp/abc-1"), undefined);
	// After the sign-in Composio sends the browser back to the address the page was opened on, if that is the host the core checked.
	assert.equal(backTo("https://studio.tail1234.ts.net", "studio.tail1234.ts.net", 7766), "https://studio.tail1234.ts.net/#/settings/plugin/composio/catalogue");
	assert.equal(backTo("https://evil.example", "studio.tail1234.ts.net", 7766), "http://127.0.0.1:7766/#/settings/plugin/composio/catalogue");
	assert.equal(backTo(undefined, "127.0.0.1:7766", 7766), "http://127.0.0.1:7766/#/settings/plugin/composio/catalogue");
	assert.equal(backTo("javascript:alert(1)", "127.0.0.1:7766", 7766), "http://127.0.0.1:7766/#/settings/plugin/composio/catalogue");
	assert.equal(appName("gmail"), "composio-gmail");
	assert.equal(appName("googlecalendar"), "composio-googlecalendar");
	assert.equal(appName("a".repeat(30)), undefined, "a connection name is at most 32");
	assert.deepEqual(definition("Gmail", "https://x/mcp", ["A"]), { type: "mcp", url: "https://x/mcp", description: "Gmail through Composio", auth: { kind: "header", name: "x-api-key" }, reads: ["A"] });
});

test("added from Settings with no composio: block, it starts on the defaults", async () => {
	const s = await start({ block: false });
	try {
		const st = await s.plug("status");
		assert.equal(st.status, 200);
		assert.deepEqual(st.body, { key: false, local: true, port: s.rt.config.port, apps: [], pending: [] });
	} finally {
		await s.close();
	}
});

test("key, catalogue, Connect, sign-in, app; given to a bot from Apps with the card's sentences first; a held app stays; removing clears Composio", async () => {
	const s = await start();
	try {
		assert.deepEqual((await s.plug("status")).body, { key: false, local: true, port: s.rt.config.port, apps: [], pending: [] });
		// A key Composio refuses is not kept.
		// From elsewhere (a proxy that is not Serve), the page may look and change nothing: the core refuses before the plugin is asked.
		const away = { headers: { "x-forwarded-for": "192.168.1.9" } };
		assert.equal((await s.plug("status", away)).body.local, false);
		for (const p of ["key", "connect", "remove", "forget"]) assert.equal((await s.plug(p, { method: "POST", body: { value: KEY, toolkit: "gmail" }, ...away })).status, 403, p);
		assert.equal((await s.plug("poll?account=x", away)).status, 403);
		const wrong = await s.plug("key", { method: "POST", body: { value: "ak_wrong" } });
		assert.equal(wrong.status, 409);
		assert.match(wrong.body.error, /refused the API key/);
		assert.equal(await s.store.get("composio", "secret"), undefined);
		assert.equal((await s.plug("key", { method: "POST", body: { value: KEY } })).status, 200);
		assert.equal(await s.store.get("composio", "secret"), KEY);

		const kits = (await s.plug("toolkits?search=")).body;
		assert.deepEqual(kits.items.map((k: any) => [k.slug, k.managed, k.app]), [["gmail", true, "composio-gmail"], ["acme", false, "composio-acme"]]);
		const logo = (await s.plug(`logo?slug=gmail&url=${encodeURIComponent("https://logos.example/gmail.png")}`)).body;
		assert.deepEqual(logo, { type: "image/png", data: Buffer.from("PNG").toString("base64") });
		// An app Composio does not sign in to for you is refused before anything is made.
		assert.match((await s.plug("connect", { method: "POST", body: { toolkit: "acme" } })).body.error ?? "", /./);

		const c = await s.plug("connect", { method: "POST", body: { toolkit: "gmail", origin: `http://127.0.0.1:${s.rt.config.port}` } });
		assert.equal(c.status, 200, JSON.stringify(c.body));
		assert.deepEqual(c.body, { url: "https://connect.composio.dev/link/abc", account: "ca_1" });
		assert.equal(s.fake.state.callback, `http://127.0.0.1:${s.rt.config.port}/#/settings/plugin/composio/catalogue`, "back to the page's own address");
		assert.deepEqual((await s.plug("status")).body.pending, [{ account: "ca_1", slug: "gmail", name: "Gmail", app: "composio-gmail" }]);
		assert.deepEqual((await s.plug("poll?account=ca_1")).body, { state: "waiting" });
		assert.deepEqual(s.onDisk(), {}, "nothing is added until the sign-in is done");

		s.fake.state.status = "ACTIVE";
		const done = await s.plug("poll?account=ca_1");
		assert.deepEqual(done.body, { state: "ready", app: "composio-gmail", tools: 3, reads: 1 });
		assert.deepEqual(s.onDisk()["composio-gmail"], { type: "mcp", url: `https://backend.composio.dev/v3/mcp/mcp_1/mcp?connected_account_id=ca_1&user_id=tester`, description: "Gmail through Composio", auth: { kind: "header", name: "x-api-key" }, reads: ["GMAIL_FETCH_EMAILS"] });
		assert.equal(await s.store.get("composio-gmail", "secret"), KEY, "the app sends the key as x-api-key");
		assert.equal(s.rt.gate.isGated("composio-gmail", "GMAIL_FETCH_EMAILS"), false);
		assert.equal(s.rt.gate.isGated("composio-gmail", "GMAIL_SEND_EMAIL"), true);
		assert.deepEqual((await s.plug("status")).body.apps, [{ slug: "gmail", name: "Gmail", app: "composio-gmail", here: true }]);
		const saved = JSON.parse(fs.readFileSync(s.stateFile, "utf8"));
		assert.equal(saved.apps["composio-gmail"].bound, true, "its address names the account");
		assert.equal(fs.statSync(s.stateFile).mode & 0o777, 0o600);

		// The Apps listing has a row per bot (Admin has none); giving it asks first with the card's own sentences.
		const row = (await s.call("/api/connections")).body.connections.find((x: any) => x.name === "composio-gmail");
		assert.equal(row.plugin, "composio", "listed with the plugin that added it, for its Settings tab");
		assert.deepEqual(row.grants.map((g: any) => [g.persona, g.on, g.can]), [["chief", false, true], ["dev", false, true]]);
		const dev = row.grants.find((g: any) => g.persona === "dev");
		assert.match(dev.warnings[0], /^gives dev all of composio-gmail \(Gmail through Composio\): 1 tool only reads, and every other tool asks you first/);
		const ask = await s.call("/api/personas/dev/apps", { method: "POST", body: { app: "composio-gmail", on: true, hash: dev.hash } });
		assert.equal(ask.status, 409);
		assert.deepEqual(ask.body.warnings, dev.warnings);
		const gave = await s.call("/api/personas/dev/apps", { method: "POST", body: { app: "composio-gmail", on: true, hash: dev.hash, confirm: true } });
		assert.equal(gave.status, 200, JSON.stringify(gave.body));
		assert.match(fs.readFileSync(path.join(s.house.personaDir("dev"), "persona.md"), "utf8"), /^  mcp: \[composio-gmail\]$/m);
		assert.deepEqual(s.rt.personas.personas.get("dev")?.mcp, ["composio-gmail"]);
		const held = (await s.call("/api/connections")).body.connections.find((x: any) => x.name === "composio-gmail");
		assert.deepEqual(held.held_by.map((g: any) => [g.persona, g.via]), [["dev", "mcp"]]);
		assert.equal(held.grants.find((g: any) => g.persona === "dev").on, true);
		// A stale hash is refused; a repeat is answered as already done.
		assert.equal((await s.call("/api/personas/chief/apps", { method: "POST", body: { app: "composio-gmail", on: true, hash: "old", confirm: true } })).status, 409);
		assert.equal((await s.call("/api/personas/dev/apps", { method: "POST", body: { app: "composio-gmail", on: true, hash: "old" } })).body.already, true);
		assert.equal((await s.call("/api/personas/admin/apps", { method: "POST", body: { app: "composio-gmail", on: true, hash: "x" } })).status, 403);
		assert.equal((await s.call("/api/personas/dev/apps", { method: "POST", body: { app: "nope", on: true, hash: "x" } })).status, 400);

		// Held by a bot: removing is refused with who holds it, and nothing at Composio is touched.
		const refused = await s.plug("remove", { method: "POST", body: { app: "composio-gmail" } });
		assert.equal(refused.status, 409);
		assert.match(refused.body.error, /held by dev/);
		assert.ok(!s.fake.seen.includes("DELETE /mcp/mcp_1"));

		const now = (await s.call("/api/connections")).body.connections.find((x: any) => x.name === "composio-gmail").grants.find((g: any) => g.persona === "dev");
		assert.equal((await s.call("/api/personas/dev/apps", { method: "POST", body: { app: "composio-gmail", on: false, hash: now.hash } })).status, 200);
		assert.deepEqual(s.rt.personas.personas.get("dev")?.mcp, []);
		// A second account of the same app needs a label, gets its own app and address on the same server, and keeps the server when removed first.
		assert.match((await s.plug("connect", { method: "POST", body: { toolkit: "gmail" } })).body.error, /Give this account a short label/);
		assert.match((await s.plug("connect", { method: "POST", body: { toolkit: "gmail", label: "@example.com" } })).body.error, /needs a letter or digit before any @/);
		assert.match((await s.plug("connect", { method: "POST", body: { toolkit: "gmail", label: "a\nb" } })).body.error, /one line of at most 100/);
		// An email is taken as it is: its first part names the app, the whole of it describes the account.
		const byEmail = await s.plug("connect", { method: "POST", body: { toolkit: "gmail", label: "Sam.Lee@Example.com" } });
		assert.equal(byEmail.status, 200, JSON.stringify(byEmail.body));
		assert.equal(JSON.parse(fs.readFileSync(s.stateFile, "utf8")).pending[byEmail.body.account].app, "composio-gmail-samlee");
		assert.equal(JSON.parse(fs.readFileSync(s.stateFile, "utf8")).pending[byEmail.body.account].label, "Sam.Lee@Example.com");
		assert.match((await s.plug("connect", { method: "POST", body: { toolkit: "gmail", label: "samlee@other.example" } })).body.error, /composio-gmail-samlee is already an app here/, "a sign-in still waiting holds its name");
		await s.plug("forget", { method: "POST", body: { account: byEmail.body.account } });
		const second = await s.plug("connect", { method: "POST", body: { toolkit: "gmail", label: "work" } });
		assert.equal(second.body.account, "ca_3");
		const two = await s.plug("poll?account=ca_3");
		assert.deepEqual(two.body, { state: "ready", app: "composio-gmail-work", tools: 3, reads: 1 });
		assert.equal(s.onDisk()["composio-gmail-work"].url, `https://backend.composio.dev/v3/mcp/mcp_1/mcp?connected_account_id=ca_3&user_id=tester`, "the address names the account and its user: Composio refuses the account alone");
		assert.equal(s.onDisk()["composio-gmail-work"].description, "Gmail (work) through Composio");
		assert.equal(s.fake.state.servers, 1, "one server per app, an address per account");
		assert.equal((await s.plug("remove", { method: "POST", body: { app: "composio-gmail-work" } })).status, 200);
		assert.ok(!s.fake.seen.includes("DELETE /mcp/mcp_1"), "the first account still uses the server");
		assert.ok(s.fake.seen.includes("DELETE /connected_accounts/ca_3"));
		// Given to dev again, then removed from the page's dialog (release): dev loses it first, and the removal goes through.
		const again = (await s.call("/api/connections")).body.connections.find((x: any) => x.name === "composio-gmail").grants.find((g: any) => g.persona === "dev");
		assert.equal((await s.call("/api/personas/dev/apps", { method: "POST", body: { app: "composio-gmail", on: true, hash: again.hash, confirm: true } })).status, 200);
		const gone = await s.plug("remove", { method: "POST", body: { app: "composio-gmail", release: true } });
		assert.deepEqual(s.rt.personas.personas.get("dev")?.mcp, [], "released from dev");
		assert.equal(gone.status, 200, JSON.stringify(gone.body));
		assert.deepEqual(s.onDisk(), {});
		assert.equal(await s.store.get("composio-gmail", "secret"), undefined);
		assert.ok(s.fake.seen.includes("DELETE /mcp/mcp_1") && s.fake.seen.includes("DELETE /connected_accounts/ca_1"));
		assert.deepEqual((await s.plug("status")).body.apps, []);
		// Both changes are in Activity's ledger.
		const ledger = fs.readFileSync(path.join(s.house.runsDir(), "tool-changes.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
		assert.deepEqual(ledger.map((l) => [l.via, l.tool, l.action]), [["apps", "app:composio-gmail", "on"], ["apps", "app:composio-gmail", "off"], ["apps", "app:composio-gmail", "on"], ["apps", "app:composio-gmail", "off"]], "the release on remove is a ledger line like any switch");
	} finally {
		await s.close();
	}
});

test("two tabs polling at once: a sign-in that failed, answered late, does not write back over another that finished meanwhile", async () => {
	const s = await start();
	try {
		assert.equal((await s.plug("key", { method: "POST", body: { value: KEY } })).status, 200);
		const one = await s.plug("connect", { method: "POST", body: { toolkit: "gmail" } });
		const two = await s.plug("connect", { method: "POST", body: { toolkit: "gmail", label: "work" } });
		assert.deepEqual([one.body.account, two.body.account], ["ca_1", "ca_2"]);
		s.fake.state.statusOf = { ca_1: "ACTIVE", ca_2: "FAILED" };
		s.fake.state.delayOf = { ca_2: 400 };
		const late = s.plug("poll?account=ca_2");
		await sleep(50);
		assert.equal((await s.plug("poll?account=ca_1")).body.state, "ready");
		assert.equal((await late).body.state, "failed");
		const saved = JSON.parse(fs.readFileSync(s.stateFile, "utf8"));
		assert.deepEqual(Object.keys(saved.apps), ["composio-gmail"], "the app the first sign-in added is still known");
		assert.deepEqual(saved.pending, {}, "both sign-ins are done");
		assert.deepEqual((await s.plug("status")).body.apps.map((a: any) => [a.app, a.here]), [["composio-gmail", true]]);
	} finally {
		await s.close();
	}
});

test("the seam: the page adds no app under a plugin's name, and the key is set only from this computer", async () => {
	const s = await start();
	try {
		const version = (await s.call("/api/connections")).body.version;
		const add = await s.call("/api/connections", { method: "POST", body: { name: "composio-mine", definition: { type: "mcp", url: "https://x.example/mcp", auth: { kind: "bearer" } }, version } });
		assert.equal(add.status, 409);
		assert.match(add.body.error, /keeps names that start with composio/);
		const other = await s.call("/api/connections", { method: "POST", body: { name: "composio", definition: { type: "mcp", url: "https://x.example/mcp", auth: { kind: "bearer" } }, version } });
		assert.equal(other.status, 409, "the plugin's own secret lives under its name");
		// From another address the key is refused.
		const res = await fetch(`http://127.0.0.1:${s.rt.config.port}/api/plugins/composio/key`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-forwarded-for": "100.64.0.9" }, body: JSON.stringify({ value: KEY }) });
		assert.equal(res.status, 403);
	} finally {
		await s.close();
	}
});

test("an app from the first release (keyed by toolkit, its address naming the user) is read, listed and removed; a second account waits until it is connected again", async () => {
	const s = await start();
	try {
		fs.writeFileSync(s.stateFile, JSON.stringify({ user: "tester", apps: { gmail: { slug: "gmail", name: "Gmail", app: "composio-gmail", account: "ca_9", authConfig: "ac_1", server: "mcp_1", at: "2026-11-24T06:19:44.347Z" } }, pending: {} }));
		assert.equal((await s.plug("key", { method: "POST", body: { value: KEY } })).status, 200);
		assert.deepEqual((await s.plug("status")).body.apps, [{ slug: "gmail", name: "Gmail", app: "composio-gmail", here: false }]);
		assert.match((await s.plug("connect", { method: "POST", body: { toolkit: "gmail", label: "work" } })).body.error, /Remove it and connect it again first/);
		assert.equal((await s.plug("remove", { method: "POST", body: { app: "composio-gmail" } })).status, 200);
		assert.ok(s.fake.seen.includes("DELETE /mcp/mcp_1"));
	} finally {
		await s.close();
	}
});
