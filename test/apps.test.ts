// The Apps page's routes: POST /api/connections adds an app and DELETE /api/connections/:name removes one, live, through the
// real file writer, Keychain code (over a stand-in for `security`) and broker, with nothing restarted.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { McpDeps } from "../src/web-connections.ts";
import { test } from "node:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Connector } from "../src/mcp.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { places, policy, type BuildDeps } from "../src/build.ts";
import { parseConnection, readConnections, readConnectionsFile } from "../src/connections.ts";
import { realRunner, type Cmd } from "../src/sandbox.ts";
import { shellPathProblem } from "../src/shell-box.ts";
import { runShell } from "../src/tools/shell.ts";
import { keychainStore, memoryStore, type SecretStore } from "../src/keychain.ts";
import { fileStore } from "../src/secret-file.ts";
import { writePending, type Proposal } from "../src/proposal.ts";
import { gitCardHash } from "../src/git-card.ts";
import { listen, type Web } from "../src/web.ts";
import { fakeSecurity, makeHouse, message, openRuntime, persona, scanForSecrets, until } from "./helpers.ts";

const TOKEN = "t".repeat(64);
const SECRET = "ghp_APPSsecret0123456789";
const CLIENT_SECRET = "cs_APPSclient0123456789";

async function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const port = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(port));
		});
	});
}

/** A stub API that records the Authorization header of every request, and a token endpoint. */
async function stubApi() {
	const seen: string[] = [];
	const server = http.createServer((req, res) => {
		seen.push(String(req.headers.authorization));
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { seen, origin: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, close: () => server.closeAllConnections() ?? server.close() };
}

const ok = (p: string) => ({ method: "GET", path: p, read: true });
const apiDef = (origin: string, extra: Record<string, unknown> = {}) => ({ type: "api", base_url: `${origin}/v1`, auth: { kind: "bearer" }, operations: { ping: ok("/ping"), make: { method: "POST", path: "/things", body: true } }, ...extra });
const mcpDef = { type: "mcp", url: "https://mcp.example.com/mcp", auth: { kind: "bearer" }, reads: ["list"] };
const codeDef = (origin: string) => ({ type: "api", base_url: origin, auth: { kind: "oauth2_code", authorize_url: `${origin}/authorize`, token_url: `${origin}/token`, client_id: "cid", scopes: ["a"], token_auth: "basic" }, operations: { me: ok("/me") } });

type Answer = { status: number; headers: http.IncomingHttpHeaders; text: string };

/** A runtime over a scratch house and a real connections.json, with the stand-in for `security` and the web server on a free port. */
async function start(initial: Record<string, unknown> = {}, opts: { personas?: Record<string, string>; mcpServers?: string[]; steps?: FauxResponseFactory[]; secrets?: SecretStore; connector?: Connector; mcp?: McpDeps } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-apps-"));
	const file = path.join(dir, "config", "connections.json");
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	fs.writeFileSync(file, JSON.stringify({ connections: initial }), { mode: 0o600 });
	const bin = fakeSecurity(dir);
	const store = opts.secrets ?? keychainStore({ bin, timeoutMs: 5000 });
	const house = makeHouse(opts.personas ?? { dev: persona("D."), chief: persona("C.") });
	const port = await freePort();
	const servers = new Map((opts.mcpServers ?? []).map((n) => [n, { url: "https://old.example.com/mcp", headers: {} }]));
	const { rt, logs } = await openRuntime(house, opts.steps ?? [], { connections: { config: readConnections(file), secrets: store, file }, mcp: { config: { file: "(test)", servers, skipped: [] }, ...(opts.connector ? { connector: opts.connector } : {}) } });
	const events: { type: string; data: unknown }[] = [];
	rt.bus.subscribe((e) => events.push({ type: e.type, data: e.data }));
	const web: Web = await listen({ ...rt.config, port, allowedHosts: [`bots.test:${port}`] }, TOKEN, opts.mcp ? { mcp: opts.mcp } : {});
	web.attach(rt);
	const call = (route: string, init: { method?: string; headers?: Record<string, string>; body?: string; token?: string | null } = {}) =>
		new Promise<Answer>((resolve, reject) => {
			const headers: Record<string, string> = { host: `127.0.0.1:${port}`, ...(init.token === null ? {} : { authorization: `Bearer ${init.token ?? TOKEN}` }), ...init.headers };
			if (init.body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) headers["content-type"] = "application/json";
			// node's client sends a DELETE with no framing unless told the length (a browser's fetch always does).
			if (init.body !== undefined) headers["content-length"] = String(Buffer.byteLength(init.body));
			const req = http.request({ host: "127.0.0.1", port, path: route, method: init.method ?? "GET", headers }, (res) => {
				let text = "";
				res.on("data", (c) => (text += c));
				res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text }));
			});
			req.on("error", reject);
			req.end(init.body);
		});
	const version = async () => (JSON.parse((await call("/api/connections")).text) as { version: string }).version;
	const add = async (name: string, definition: unknown, extra: Parameters<typeof call>[1] = {}, v?: string) => call("/api/connections", { method: "POST", body: JSON.stringify({ name, definition, version: v ?? (await version()) }), ...extra });
	const del = async (name: string, extra: Parameters<typeof call>[1] = {}, v?: string) => call(`/api/connections/${name}`, { method: "DELETE", body: JSON.stringify({ version: v ?? (await version()) }), ...extra });
	const setSecret = (name: string, slot: string, value: string) => call(`/api/connections/${name}/secrets/${slot}`, { method: "POST", body: JSON.stringify({ value }) });
	const close = async () => {
		await web.close();
		await rt.close();
	};
	const onDisk = () => JSON.parse(fs.readFileSync(file, "utf8")) as { connections: Record<string, unknown> };
	const db = (): Record<string, string> => (fs.existsSync(path.join(dir, "db.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "db.json"), "utf8")) : {});
	return { rt, logs, events, house, dir, file, store, port, call, add, del, setSecret, version, close, onDisk, db };
}
type S = Awaited<ReturnType<typeof start>>;
const ctx = { persona: "dev", via: "tool" as const };
type Listed = { connections: Record<string, any>[]; invalid: Record<string, string>; version: string; writable: boolean; read_only?: string; reserved: string[] };
const listed = async (s: S) => JSON.parse((await s.call("/api/connections")).text) as Listed;
const jsonOf = (a: Answer) => JSON.parse(a.text) as Record<string, any>;
const auditLines = (s: S) => {
	const d = path.join(s.house.runsDir(), "connections");
	return fs.existsSync(d) ? fs.readdirSync(d).flatMap((f) => fs.readFileSync(path.join(d, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>)) : [];
};

test("add a bearer app, set its secret, and a call works with no restart; the listing, the gate, the file, the audit and the event agree", async () => {
	const api = await stubApi();
	const s = await start({ other: mcpDef });
	try {
		const before = await listed(s);
		assert.equal(before.writable, true);
		assert.deepEqual(before.reserved, []);
		assert.equal(before.version, readConnectionsFile(s.file).hash);
		const def = apiDef(api.origin, { description: "My API", headers: { Accept: "application/json" } });
		const a = await s.add("mine", def);
		assert.equal(a.status, 201, a.text);
		assert.equal(a.headers["cache-control"], "no-store");
		const body = jsonOf(a);
		assert.equal(body.connection.name, "mine");
		assert.equal(body.connection.status, "not_set");
		assert.equal(body.connection.editable, true);
		assert.deepEqual(body.connection.definition.headers, ["Accept"], "header names only, never a value");
		assert.equal(body.version, readConnectionsFile(s.file).hash);
		assert.deepEqual(s.onDisk().connections.mine, def, "the file holds the definition as written");
		assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
		// The gate sees it at once.
		assert.equal(s.rt.gate.isWrite("mine", "ping"), false);
		assert.equal(s.rt.gate.isWrite("mine", "make"), true);
		// Set the secret on the same page and call: no restart.
		assert.equal((await s.setSecret("mine", "secret", SECRET)).status, 200);
		const r = await s.rt.broker.callApi("mine", "ping", {}, ctx);
		assert.equal(r.isError, false, r.text);
		assert.equal(api.seen.at(-1), `Bearer ${SECRET}`);
		const l = await listed(s);
		assert.equal(l.version, body.version);
		const row = l.connections.find((c) => c.name === "mine")!;
		assert.deepEqual([row.status, row.editable, row.type, row.auth, row.definition.base_url], ["ready", true, "api", "bearer", `${api.origin}/v1`]);
		assert.equal(row.definition.name, undefined);
		assert.equal((row as { plugin?: unknown }).plugin, null, "an app added on the page belongs to no plugin");
		// One audit line and one event for the change, never the definition or a value.
		const line = auditLines(s).find((x) => x.action === "define")!;
		assert.deepEqual((({ persona, connection, via, write, action, ok: o }) => ({ persona, connection, via, write, action, ok: o }))(line), { persona: "alex", connection: "mine", via: "ui", write: true, action: "define", ok: true });
		assert.equal(line.slot, undefined);
		assert.deepEqual(s.events.filter((e) => e.type === "connection.changed" && (e.data as { action: string }).action === "define").map((e) => e.data), [{ name: "mine", action: "define" }]);
		assert.ok(s.logs.includes("INFO connection mine define from apps"));
	} finally {
		await s.close();
		api.close();
	}
});

test("add an app that asks for consent: set the client secret, Connect returns the provider's URL", async () => {
	const api = await stubApi();
	const s = await start();
	try {
		const a = await s.add("cal", codeDef(api.origin));
		assert.equal(a.status, 201, a.text);
		assert.equal(jsonOf(a).connection.status, "not_set");
		assert.equal((await s.setSecret("cal", "client_secret", CLIENT_SECRET)).status, 200);
		const c = await s.call("/api/connections/cal/connect", { method: "POST", body: "{}" });
		assert.equal(c.status, 200, c.text);
		const url = new URL(jsonOf(c).url);
		assert.equal(url.origin + url.pathname, `${api.origin}/authorize`);
		assert.equal(url.searchParams.get("client_id"), "cid");
		assert.equal(url.searchParams.get("redirect_uri"), `http://127.0.0.1:${s.port}/oauth/callback`);
		assert.equal((await listed(s)).connections.find((x) => x.name === "cal")!.status, "needs_connect");
	} finally {
		await s.close();
		api.close();
	}
});

test("an mcp app is a server at once; deleting it removes the server and its tools", async () => {
	const s = await start();
	try {
		assert.equal(s.rt.mcp.config.servers.has("notes"), false);
		assert.equal((await s.add("notes", mcpDef)).status, 201);
		assert.deepEqual(s.rt.mcp.config.servers.get("notes"), { url: "https://mcp.example.com/mcp", headers: {} });
		assert.equal(s.rt.gate.isConnection("notes"), true);
		assert.equal(s.rt.gate.isGated("notes", "list"), false);
		assert.equal(s.rt.gate.isGated("notes", "other"), true);
		const d = await s.del("notes");
		assert.equal(d.status, 200, d.text);
		assert.equal(s.rt.mcp.config.servers.has("notes"), false);
		assert.equal(s.rt.broker.get("notes"), undefined);
		assert.deepEqual(s.onDisk().connections, {});
	} finally {
		await s.close();
	}
});

test("a persona.md that names an app not yet made fails to load, and loads at the next sweep once it is added", async () => {
	const s = await start({}, { personas: { late: persona("L.", "  connections: {fresh: [ping]}\n"), chief: persona("C.") } });
	try {
		assert.ok(s.rt.personas.errors.has("late"), "no such connection yet");
		const api = await stubApi();
		try {
			assert.equal((await s.add("fresh", apiDef(api.origin))).status, 201);
			await until(() => s.rt.personas.personas.has("late"), 10_000, "late to load");
			assert.equal(s.rt.personas.errors.has("late"), false);
		} finally {
			api.close();
		}
	} finally {
		await s.close();
	}
});

test("delete: the definition, the file entry and every Keychain item go; the gate and the broker forget it; a call finds nothing", async () => {
	const api = await stubApi();
	const s = await start();
	try {
		await s.add("mine", apiDef(api.origin));
		await s.setSecret("mine", "secret", SECRET);
		assert.ok("bots-connection/mine.secret" in s.db());
		const d = await s.del("mine");
		assert.equal(d.status, 200, d.text);
		const body = jsonOf(d);
		assert.equal(body.version, readConnectionsFile(s.file).hash);
		assert.equal(body.keychain_left, undefined);
		assert.deepEqual(s.onDisk().connections, {});
		assert.deepEqual(Object.keys(s.db()), [], "no item is left");
		assert.equal(s.rt.broker.get("mine"), undefined);
		assert.equal(s.rt.gate.isWrite("mine", "ping"), true, "an unknown operation counts as a write again");
		assert.match((await s.rt.broker.callApi("mine", "ping", {}, ctx)).text, /has no operation/);
		assert.deepEqual((await listed(s)).connections, []);
		const line = auditLines(s).find((x) => x.action === "undefine")!;
		assert.deepEqual([line.persona, line.via, line.connection, line.ok], ["alex", "ui", "mine", true]);
		assert.equal(api.seen.length, 0);
		assert.ok(!JSON.stringify(auditLines(s)).includes(SECRET));
		// The same name can be made again, and nothing of the old one is in it.
		assert.equal((await s.add("mine", apiDef(api.origin))).status, 201);
		assert.equal((await s.rt.broker.callApi("mine", "ping", {}, ctx)).isError, true, "no secret yet");
	} finally {
		await s.close();
		api.close();
	}
});

test("delete: a Keychain that cannot answer after the file is written leaves the items, says so, and a create of the name clears them", async () => {
	const api = await stubApi();
	const s = await start();
	try {
		await s.add("mine", apiDef(api.origin));
		await s.setSecret("mine", "secret", SECRET);
		fs.writeFileSync(path.join(s.dir, "locked"), "");
		const d = await s.del("mine");
		assert.equal(d.status, 200, d.text);
		assert.deepEqual(jsonOf(d).keychain_left, ["secret", "client_secret", "refresh_token"]);
		assert.deepEqual(s.onDisk().connections, {});
		fs.rmSync(path.join(s.dir, "locked"));
		assert.ok("bots-connection/mine.secret" in s.db(), "the item is still there");
		const a = await s.add("mine", apiDef(api.origin));
		assert.equal(a.status, 201, a.text);
		assert.deepEqual(Object.keys(s.db()), [], "a leftover item is cleared on create");
		assert.equal(jsonOf(a).connection.status, "not_set");
	} finally {
		await s.close();
		api.close();
	}
});

test("add: a locked Keychain while clearing leftovers answers 503 and writes nothing", async () => {
	const s = await start({ keep: mcpDef });
	try {
		const before = fs.readFileSync(s.file, "utf8");
		fs.writeFileSync(path.join(s.dir, "locked"), "");
		const a = await s.add("fresh", mcpDef);
		assert.equal(a.status, 503, a.text);
		assert.match(jsonOf(a).error, /Keychain is locked/);
		assert.equal(fs.readFileSync(s.file, "utf8"), before, "the file is as it was");
		assert.equal(s.rt.broker.get("fresh"), undefined);
		assert.ok(auditLines(s).some((x) => x.action === "define" && x.ok === false && x.error === "locked"));
	} finally {
		await s.close();
	}
});

test("every refusal: the token, this Mac, the body, the definition, the name; each leaves the file and the runtime as they were", async () => {
	const s = await start({ keep: mcpDef, ext: { ...apiDef("https://e.example.com"), auth: { kind: "bearer", keychain: { service: "x", account: "y" } } }, broken: { type: "api" } });
	try {
		const before = fs.readFileSync(s.file, "utf8");
		const v = await s.version();
		const same = (a: Answer, status: number, re?: RegExp) => {
			assert.equal(a.status, status, a.text);
			assert.equal(a.headers["cache-control"], "no-store");
			if (re) assert.match(jsonOf(a).error, re);
			assert.equal(fs.readFileSync(s.file, "utf8"), before, "the file is untouched");
			assert.equal(s.rt.broker.get("new"), undefined);
		};
		const good = apiDef("https://api.example.com");
		same(await s.add("new", good, { token: null }), 401);
		same(await s.add("new", good, { token: "w".repeat(64) }), 401);
		same(await s.add("new", good, { headers: { host: "evil.example:80" } }), 403);
		const foreign: Record<string, string>[] = [{ host: `bots.test:${s.port}` }, { "x-forwarded-for": "100.64.0.9" }, { "x-forwarded-host": "box.ts.net" }, { forwarded: "for=100.64.0.9" }, { "tailscale-user-login": "a@b.c" }, { origin: "https://box.tail1234.ts.net" }];
		for (const headers of foreign)
			same(await s.add("new", good, { headers }), 403, /computer bots runs on/);
		same(await s.call("/api/connections", { method: "POST", body: JSON.stringify({ name: "new", definition: good, version: v }), headers: { "content-type": "text/plain" } }), 415);
		same(await s.call("/api/connections", { method: "POST", body: "x".repeat(70 * 1024) }), 413);
		same(await s.call("/api/connections", { method: "POST", body: "{nope" }), 400);
		same(await s.call("/api/connections", { method: "POST", body: JSON.stringify({ name: "new", definition: good, version: v, extra: 1 }) }), 400);
		same(await s.call("/api/connections", { method: "POST", body: JSON.stringify({ name: "new", definition: good }) }), 400);
		same(await s.add("Bad Name", good), 400, /lowercase letters/);
		same(await s.add("constructor", good), 400, /not a name/);
		same(await s.add("prototype", good), 400, /not a name/);
		same(await s.add("new", { ...good, surprise: 1 }), 400, /unknown field/);
		same(await s.add("new", { type: "api", base_url: "http://example.com" }), 400);
		same(await s.add("new", { ...good, auth: { kind: "bearer", keychain: { service: "n8n", account: "key" } } }), 400, /by hand/);
		same(await s.add("new", { ...good, shell: true }), 400, /by hand/);
		for (const method of ["POST", "PUT", "PATCH", "DELETE"]) same(await s.add("new", { ...good, operations: { go: { method, path: "/x", read: true } } }), 400, /go is marked as only reading but uses .*always asks you first/);
		assert.doesNotThrow(() => parseConnection("hand", { ...good, operations: { go: { method: "POST", path: "/x", read: true } } }), "a hand-edited file keeps its rules");
		same(await s.add("new", { ...good, headers: { "X-Api-Key": "k" } }), 400, /header kind/);
		same(await s.add("new", { ...good, headers: { "X-Http-Method-Override": "DELETE" } }), 400, /not allowed/);
		same(await s.add("new", { ...good, auth: { kind: "oauth2_code", authorize_url: "https://x.example/a", token_url: "https://x.example/t", client_id: "i", redirect_uri: "https://evil.example/cb" } }), 400, /redirect address/);
		const codeAuth = codeDef("https://x.example").auth;
		same(await s.add("new", { ...codeDef("https://x.example"), auth: { ...codeAuth, authorize_params: { scope: "a b" } } }), 400, /authorize_params cannot hold scope.*scopes list/);
		same(await s.add("new", { ...codeDef("https://x.example"), auth: { ...codeAuth, authorize_params: { prompt: 1 } } }), 400, /must map names to text/);
		same(await s.add("keep", mcpDef), 409, /already an app called keep/);
		same(await s.add("broken", mcpDef), 409, /already an app called broken/);
		same(await s.add("new", good, {}, "0".repeat(64)), 409, /out of date/);
		same(await s.add("new", good, {}, "absent"), 409, /out of date/);
		assert.deepEqual(s.db(), {}, "no Keychain item was touched");
		// Delete: unknown, invalid, and one whose entry is the file's own business.
		same(await s.del("nope"), 404);
		same(await s.del("broken"), 409, /by hand/);
		same(await s.del("ext"), 409, /Keychain item you made/);
		same(await s.call("/api/connections/keep", { method: "DELETE", body: JSON.stringify({ version: v, extra: 1 }) }), 400);
		same(await s.del("keep", {}, "0".repeat(64)), 409, /out of date/);
		same(await s.del("keep", { headers: { host: `bots.test:${s.port}` } }), 403);
		same(await s.del("keep", { token: null }), 401);
		assert.ok(s.rt.broker.get("keep"), "still defined");
	} finally {
		await s.close();
	}
});

test("a hand edit of the file since bots started, a link, an invalid file or duplicate keys: refused with the file as it was; the listing says why", async () => {
	const s = await start({ keep: mcpDef });
	try {
		const edited = JSON.stringify({ connections: { keep: mcpDef, hand: mcpDef } });
		fs.writeFileSync(s.file, edited);
		const l = await listed(s);
		assert.equal(l.writable, false);
		assert.match(l.read_only!, /changed outside this page/);
		const a = await s.add("new", mcpDef, {}, l.version);
		assert.equal(a.status, 409);
		assert.match(jsonOf(a).error, /Restart bots/);
		assert.equal(fs.readFileSync(s.file, "utf8"), edited);
		assert.equal((await s.del("keep", {}, l.version)).status, 409);
		assert.equal(s.rt.broker.get("keep")?.name, "keep");
		for (const text of ['{"connections": {"a": {}, "a": {}}}', "{"]) {
			fs.writeFileSync(s.file, text);
			const v = readConnectionsFile(s.file).hash;
			const x = await s.add("new", mcpDef, {}, v);
			// The runtime loaded another file: the version it holds is not this one, which is refused first.
			assert.equal(x.status, 409);
			assert.equal(fs.readFileSync(s.file, "utf8"), text);
			assert.match((await listed(s)).read_only!, /changed outside|names a key|not valid/);
		}
	} finally {
		await s.close();
	}
});

test("a file that is a link, or has duplicate keys at startup, cannot be written from the page", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-apps-link-"));
	const real = path.join(dir, "real.json");
	const file = path.join(dir, "connections.json");
	fs.writeFileSync(real, JSON.stringify({ connections: {} }));
	fs.symlinkSync(real, file);
	const house = makeHouse({ chief: persona("C.") });
	const bin = fakeSecurity(dir);
	const port = await freePort();
	const { rt } = await openRuntime(house, [], { connections: { config: readConnections(file), secrets: keychainStore({ bin, timeoutMs: 5000 }), file } });
	const web = await listen({ ...rt.config, port }, TOKEN);
	web.attach(rt);
	try {
		const get = (route: string, method = "GET", body?: unknown) =>
			new Promise<Answer>((resolve, reject) => {
				const req = http.request({ host: "127.0.0.1", port, path: route, method, headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(JSON.stringify(body))) }) } }, (res) => {
					let text = "";
					res.on("data", (c) => (text += c));
					res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text }));
				});
				req.on("error", reject);
				req.end(body === undefined ? undefined : JSON.stringify(body));
			});
		const l = JSON.parse((await get("/api/connections")).text) as Listed;
		assert.equal(l.writable, false);
		assert.match(l.read_only!, /is a link/);
		const a = await get("/api/connections", "POST", { name: "new", definition: mcpDef, version: l.version });
		assert.equal(a.status, 409, a.text);
		assert.match(JSON.parse(a.text).error, /is a link/);
		assert.equal(fs.readFileSync(real, "utf8"), JSON.stringify({ connections: {} }), "nothing was written through the link");
		assert.deepEqual(fs.readdirSync(dir).filter((n) => n !== "argv.log").sort(), ["connections.json", "real.json", "security"], "no temp file");
	} finally {
		await web.close();
		await rt.close();
	}
});

test("mcp.json names: an app cannot take one, and one that shadows one cannot be deleted from the page", async () => {
	const s = await start({ n8n: mcpDef, solo: mcpDef }, { mcpServers: ["n8n", "jira"] });
	try {
		const l = await listed(s);
		assert.deepEqual(l.reserved, ["jira", "n8n"]);
		const row = l.connections.find((c) => c.name === "n8n")!;
		assert.equal(row.editable, false);
		assert.match(row.why_not, /mcp\.json/);
		for (const def of [mcpDef, apiDef("https://api.example.com")]) {
			const a = await s.add("jira", def);
			assert.equal(a.status, 409, a.text);
			assert.match(jsonOf(a).error, /mcp\.json already has the name jira/);
		}
		const d = await s.del("n8n");
		assert.equal(d.status, 409, d.text);
		assert.match(jsonOf(d).error, /mcp\.json/);
		assert.ok("n8n" in s.onDisk().connections);
		assert.equal((await s.del("solo")).status, 200, "an ordinary one still goes");
	} finally {
		await s.close();
	}
});

test("delete is refused while a persona holds the app, through each kind of grant, or a pending proposal names it; the answer names who", async () => {
	const api = await stubApi();
	const personas = {
		dev: persona("D.", "  connections: {gh: [get]}\n"),
		mcpy: persona("M.", "  mcp: [notes/list]\n"),
		kb: persona("K.", "  tools: [shell]\n  shell: {connections: [kg]}\n"),
		quiet: persona("Q."),
	};
	const kg = { type: "api", base_url: "https://github.com/x/y", auth: { kind: "basic", username: "x" }, operations: { ping: ok("/info/refs") }, shell: true };
	const s = await start({ gh: { ...apiDef(api.origin), operations: { get: ok("/me") } }, notes: mcpDef, kg, free: mcpDef, pend: mcpDef }, { personas });
	try {
		const a = await s.del("gh");
		assert.equal(a.status, 409, a.text);
		assert.match(jsonOf(a).error, /gh is held by dev\. Ask Admin to take it from that persona first/);
		const b = await s.del("notes");
		assert.equal(b.status, 409);
		assert.match(jsonOf(b).error, /held by mcpy/);
		assert.deepEqual(s.rt.connectionHolders("kg"), ["kb"], "a shell grant counts too (an app with a shell field is deleted by hand)");
		// A pending admin proposal that would give it away.
		const p: Proposal = { id: "prop1", from: "admin", run: "r1", session: "s", requested_by: ["alex"], action: "write", target: "quiet", content: persona("Q.", "  mcp: [pend]\n"), reason: "x", base: null, hash: "h", warnings: [], asked_at: "2026-11-16T10:00:00" };
		writePending(s.house, p);
		const c = await s.del("pend");
		assert.equal(c.status, 409, c.text);
		assert.match(jsonOf(c).error, /held by quiet/);
		assert.equal((await s.del("free")).status, 200, "a connection nobody holds goes");
		for (const n of ["gh", "notes", "pend"]) assert.ok(s.rt.broker.get(n), `${n} is still defined`);
		assert.deepEqual(Object.keys(s.onDisk().connections).sort(), ["gh", "kg", "notes", "pend"]);
		// The persona.md files all still load.
		await s.rt.settled();
		assert.deepEqual([...s.rt.personas.errors.keys()], []);
	} finally {
		await s.close();
		api.close();
	}
});

test("delete with release takes the app from each persona that holds it through bots.mcp first; a hold only Admin changes still refuses", async () => {
	const api = await stubApi();
	const personas = {
		mcpy: persona("M.", "  mcp: [notes/list, other]\n"),
		whole: persona("W.", "  mcp: [notes]\n"),
		dev: persona("D.", "  connections: {gh: [get]}\n  mcp: [both]\n"),
	};
	const s = await start({ gh: { ...apiDef(api.origin), operations: { get: ok("/me") } }, notes: mcpDef, other: mcpDef, both: mcpDef }, { personas });
	const delRelease = async (name: string, release: unknown) => s.call(`/api/connections/${name}`, { method: "DELETE", body: JSON.stringify({ version: JSON.parse((await s.call("/api/connections")).text).version, release }) });
	try {
		assert.equal((await delRelease("notes", "yes")).status, 400, "release is true or false");
		assert.equal((await s.del("notes")).status, 409, "without release the hold still refuses");
		const d = await delRelease("notes", true);
		assert.equal(d.status, 200, d.text);
		assert.deepEqual(jsonOf(d).released, ["mcpy", "whole"]);
		assert.equal(s.rt.broker.get("notes"), undefined);
		assert.deepEqual(s.rt.personas.personas.get("mcpy")?.mcp, ["other"], "its other entries stay");
		assert.deepEqual(s.rt.personas.personas.get("whole")?.mcp, []);
		const ledger = fs.readFileSync(path.join(s.house.runsDir(), "tool-changes.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
		assert.deepEqual(ledger.filter((l) => l.tool === "app:notes").map((l) => [l.persona, l.action, l.via]), [["mcpy", "off", "apps"], ["whole", "off", "apps"]]);
		// A REST grant is Admin's: release does not touch it, and the answer says so.
		const g = await delRelease("gh", true);
		assert.equal(g.status, 409, g.text);
		assert.match(jsonOf(g).error, /gh is held by dev in a way only Admin changes/);
		assert.ok(s.rt.broker.get("gh"));
		// A persona holding one app through bots.mcp and another through a REST grant loses only the first.
		const b = await delRelease("both", true);
		assert.equal(b.status, 200, b.text);
		assert.deepEqual(s.rt.personas.personas.get("dev")?.mcp, []);
		assert.ok(Object.hasOwn(s.rt.personas.personas.get("dev")!.connections, "gh"));
		await s.rt.settled();
		assert.deepEqual([...s.rt.personas.errors.keys()], []);
	} finally {
		await s.close();
		api.close();
	}
});

test("rate: adding several apps in a row is not limited; a delete that finds items counts; the secret routes share the limit", async () => {
	const s = await start();
	try {
		for (let i = 0; i < 25; i++) assert.equal((await s.add(`app${i}`, mcpDef)).status, 201, `app${i}`);
		assert.equal(Object.keys(s.onDisk().connections).length, 25);
		// Each secret set is one operation; at 20 in ten minutes the next change of any kind is 429.
		for (let i = 0; i < 20; i++) assert.equal((await s.setSecret("app0", "secret", `${SECRET}${i}`)).status, 200);
		assert.equal((await s.setSecret("app0", "secret", SECRET)).status, 429);
		const a = await s.add("onemore", mcpDef);
		assert.equal(a.status, 429, a.text);
		assert.equal((await s.del("app1")).status, 429);
		assert.ok(!("onemore" in s.onDisk().connections));
	} finally {
		await s.close();
	}
});

test("a delete counts one operation per item it found, and none for items that were not there", async () => {
	const s = await start();
	try {
		// Five deletes with nothing in the Keychain count nothing.
		for (let i = 0; i < 5; i++) await s.add(`a${i}`, mcpDef);
		for (let i = 0; i < 5; i++) assert.equal((await s.del(`a${i}`)).status, 200, `a${i}`);
		// Ten that each found an item count ten; ten secret sets make the twenty.
		for (let i = 0; i < 10; i++) {
			await s.add(`b${i}`, mcpDef);
			await s.store.set(`b${i}`, "secret", `value-${i}-0123456789`);
		}
		for (let i = 0; i < 10; i++) assert.equal((await s.del(`b${i}`)).status, 200, `b${i}`);
		await s.add("c0", mcpDef);
		for (let i = 0; i < 9; i++) assert.equal((await s.setSecret("c0", "secret", `value-s${i}-0123456789`)).status, 200);
		assert.equal((await s.add("c1", mcpDef)).status, 201, "nineteen so far");
		assert.equal((await s.setSecret("c0", "secret", "value-last-0123456789")).status, 200);
		assert.equal((await s.add("c2", mcpDef)).status, 429, "twenty");
	} finally {
		await s.close();
	}
});

test("a shell capability that names a deleted app gets 401 at once; one that names another still works", async () => {
	const api = await stubApi();
	const s = await start();
	try {
		await s.add("mine", apiDef(api.origin));
		await s.add("other", apiDef(api.origin));
		const host = await s.rt.proxy.start();
		const cap = s.rt.proxy.mint({ persona: "dev", connections: ["mine"] });
		const keep = s.rt.proxy.mint({ persona: "dev", connections: ["other"] });
		const ask = (c: { token: string }, p: string) =>
			new Promise<number>((resolve) => http.get({ host: "127.0.0.1", port: Number(host.split(":")[1]), path: p, headers: { authorization: `Basic ${Buffer.from(`bots:${c.token}`).toString("base64")}` } }, (res) => (res.resume(), resolve(res.statusCode!))));
		assert.notEqual(await ask(cap, "/mine/info/refs"), 401, "valid before the delete");
		assert.equal((await s.del("mine")).status, 200);
		assert.equal(await ask(cap, "/mine/info/refs"), 401);
		assert.notEqual(await ask(keep, "/other/info/refs"), 401);
	} finally {
		await s.close();
		api.close();
	}
});

test("no secret value reaches a log, an event, the audit, the file or the house", async () => {
	const api = await stubApi();
	const s = await start();
	try {
		await s.add("mine", apiDef(api.origin));
		await s.setSecret("mine", "secret", SECRET);
		await s.rt.broker.callApi("mine", "ping", {}, ctx);
		await s.add("cal", codeDef(api.origin));
		await s.setSecret("cal", "client_secret", CLIENT_SECRET);
		await s.del("mine");
		const blob = JSON.stringify([s.logs, s.events, auditLines(s)]);
		for (const v of [SECRET, CLIENT_SECRET]) assert.ok(!blob.includes(v), "logs, events and audit");
		assert.deepEqual(scanForSecrets([s.house.root, s.file], [SECRET, CLIENT_SECRET]), []);
	} finally {
		await s.close();
		api.close();
	}
});

test("an old definition's call in flight when the app is deleted and made again sends nothing of the new secret to the old host", async () => {
	const oldApi = await stubApi();
	const newApi = await stubApi();
	const s = await start();
	try {
		await s.add("mine", apiDef(oldApi.origin));
		await s.setSecret("mine", "secret", SECRET);
		const slow = new Promise<void>((r) => setTimeout(r, 150));
		const inner = s.rt.broker.store;
		let slowed = false;
		(inner as { get: unknown }).get = async (c: string, sl: "secret") => {
			const v = await keychainStore({ bin: path.join(s.dir, "security"), timeoutMs: 5000 }).get(c, sl);
			if (!slowed) {
				slowed = true;
				await slow;
			}
			return v;
		};
		const call = s.rt.broker.callApi("mine", "ping", {}, ctx);
		await new Promise((r) => setTimeout(r, 30));
		assert.equal((await s.del("mine")).status, 200);
		assert.equal((await s.add("mine", apiDef(newApi.origin))).status, 201);
		assert.equal((await s.setSecret("mine", "secret", "ghp_NEWvalue9876543210")).status, 200);
		const r = await call;
		assert.equal(r.isError, true);
		assert.match(r.text, /definition changed|did not run/);
		assert.equal(oldApi.seen.length, 0, "the old host saw no request");
		assert.ok(!oldApi.seen.some((x) => x.includes("NEWvalue")));
	} finally {
		await s.close();
		oldApi.close();
		newApi.close();
	}
});

test("a persona's connection_call reaches an app added while running, with the secret set on the page, and nothing restarted", async () => {
	const api = await stubApi();
	const s = await start({}, { personas: { dev: persona("D.", "  connections: {mine: [ping]}\n"), chief: persona("C.") }, steps: [async () => fauxAssistantMessage([fauxToolCall("connection_call", { connection: "mine", operation: "ping" })], { stopReason: "toolUse" }), async () => fauxAssistantMessage([fauxText("done")])] });
	try {
		s.rt.start();
		assert.ok(s.rt.personas.errors.has("dev"), "the app does not exist yet");
		assert.equal((await s.add("mine", apiDef(api.origin))).status, 201);
		assert.equal((await s.setSecret("mine", "secret", SECRET)).status, 200);
		await until(() => s.rt.personas.personas.has("dev"), 10_000, "dev to load");
		message(s.house, "dev", "go");
		await until(() => api.seen.length > 0, 10_000, "the call").catch((e) => {
			throw new Error(`${e.message}: ${s.logs.slice(-12).join(" | ")}`);
		});
		assert.equal(api.seen[0], `Bearer ${SECRET}`);
	} finally {
		await s.close();
		api.close();
	}
});

// The routes are guarded by the bearer token, and that guard holds only while neither sandbox can read ~/.config/bots/token.
const can = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec") && !process.env.BOTS_BUILD;
test("neither the shell sandbox nor the build sandbox can read ~/.config/bots/token, so a persona cannot reach the routes that write apps", { skip: !can && "no sandbox-exec, or inside a build's sandbox" }, async () => {
	const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-apps-home-")));
	const was = process.env.HOME;
	process.env.HOME = home;
	try {
		const TOKEN_TEXT = "tok-" + "z".repeat(40);
		fs.mkdirSync(path.join(home, ".config", "bots"), { recursive: true });
		fs.writeFileSync(path.join(home, ".config", "bots", "token"), TOKEN_TEXT, { mode: 0o600 });
		const tokenFile = path.join(home, ".config", "bots", "token");
		const house = makeHouse({ kb: persona("K.", "  tools: [shell]\n") });
		// Both lists name it, as docs/connections.md says.
		assert.match(shellPathProblem(house.root, path.join(home, ".config", "bots")) ?? "", /~\/\.config\/bots/, "no shell may be given the folder");
		assert.ok(policy(house, "01KAPPS0000000000000000000", { home, nodePrefix: path.dirname(path.dirname(process.execPath)) } as BuildDeps, []).denyRead.includes(home), "the build sandbox denies the home folder");
		// And a real `cat` of the token fails under each, whose output must not hold it.
		const shell = await runShell(house, "kb", undefined, `cat ${JSON.stringify(tokenFile)}`, 30_000);
		assert.equal((await runShell(house, "kb", undefined, "echo fine > a.txt && cat a.txt", 30_000)).stdout, "fine", "control: the sandbox runs commands");
		assert.notEqual(shell.exit_code, 0, "the shell sandbox refuses the read");
		assert.ok(!shell.stdout.includes(TOKEN_TEXT));
		const id = "01KAPPS0000000000000000000";
		const at = places(house, id);
		fs.mkdirSync(at.wt, { recursive: true });
		fs.mkdirSync(path.join(at.scratch, "tmp"), { recursive: true });
		const cmd: Cmd = { file: "/bin/bash", args: ["-c", `cat ${JSON.stringify(tokenFile)}`], cwd: at.wt, env: { PATH: "/usr/bin:/bin", HOME: path.join(at.scratch, "home"), TMPDIR: path.join(at.scratch, "tmp") }, timeoutMs: 30_000, sandbox: policy(house, id, { home, nodePrefix: path.dirname(path.dirname(process.execPath)) } as BuildDeps, []) };
		fs.writeFileSync(path.join(at.wt, "a.txt"), "fine\n");
		const run = realRunner(at.settings);
		assert.equal((await run({ ...cmd, args: ["-c", "cat a.txt"] }, new AbortController().signal)).out.trim(), "fine", "control: the sandbox runs commands");
		const build = await run(cmd, new AbortController().signal);
		assert.notEqual(build.code, 0, "the build sandbox refuses the read");
		assert.ok(!build.out.includes(TOKEN_TEXT));
	} finally {
		if (was === undefined) delete process.env.HOME;
		else process.env.HOME = was;
	}
});

test("a secret whose body arrives after the app was deleted and made again is refused, and the new app is left alone", async () => {
	const api = await stubApi();
	const s = await start({ gh: apiDef(api.origin) });
	try {
		const body = JSON.stringify({ value: SECRET });
		const late = new Promise<Answer>((resolve, reject) => {
			const req = http.request({ host: "127.0.0.1", port: s.port, path: "/api/connections/gh/secrets/secret", method: "POST", headers: { host: `127.0.0.1:${s.port}`, authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } }, (res) => {
				let text = "";
				res.on("data", (c) => (text += c));
				res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text }));
			});
			req.on("error", reject);
			req.write(body.slice(0, 8));
			// The server has taken the definition and is waiting for the rest.
			setTimeout(async () => {
				assert.equal((await s.del("gh")).status, 200);
				assert.equal((await s.add("gh", apiDef(api.origin))).status, 201);
				req.end(body.slice(8));
			}, 150);
		});
		const a = await late;
		assert.equal(a.status, 409, a.text);
		assert.match(jsonOf(a).error, /changed while the request was on its way/);
		assert.deepEqual(s.db(), {}, "nothing was stored for the new app");
	} finally {
		await s.close();
		api.close();
	}
});

test("a delete that is refused because a persona holds the app leaves an open sign-in alone", async () => {
	const api = await stubApi();
	const s = await start({ cal: codeDef(api.origin) }, { personas: { dev: persona("D.", "  connections: {cal: [me]}\n"), chief: persona("C.") } });
	try {
		const state = new URL(s.rt.broker.startConsent("cal", "http://127.0.0.1:1/oauth/callback")).searchParams.get("state")!;
		const consents = () => (s.rt.broker as unknown as { consents: Map<string, unknown> }).consents;
		assert.ok(consents().has(state));
		const d = await s.del("cal");
		assert.equal(d.status, 409, d.text);
		assert.match(jsonOf(d).error, /held by dev/);
		assert.ok(consents().has(state), "the sign-in under way is still valid");
	} finally {
		await s.close();
		api.close();
	}
});

test("the listing's version is the one its list was made from, even when a change lands while the list is being made", async () => {
	const api = await stubApi();
	const s = await start({ gh: apiDef(api.origin) });
	try {
		const before = s.rt.connectionsHash;
		fs.writeFileSync(path.join(s.dir, "hang"), "");
		const slow = s.call("/api/connections");
		await new Promise((r) => setTimeout(r, 100));
		s.rt.connectionsHash = "later".padEnd(64, "0");
		const a = await slow;
		fs.rmSync(path.join(s.dir, "hang"));
		assert.equal(a.status, 200);
		assert.equal(jsonOf(a).version, before, "the hash taken with the list, not the one read after it");
	} finally {
		await s.close();
		api.close();
	}
});

test("the listing names the file store where it is the one in use, and a Keychain or memory store leaves the macOS listing without the key", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-apps-file-"));
	const f = await start({}, { secrets: fileStore({ dir: path.join(dir, "store") }) });
	const m = await start({}, { secrets: memoryStore() });
	const k = await start();
	try {
		assert.equal((await listed(f) as Record<string, unknown>).store, "file");
		for (const s of [m, k]) assert.equal("store" in (await listed(s)), false, "nothing new in what a Mac's page reads");
	} finally {
		await f.close();
		await m.close();
		await k.close();
	}
});

test("with the file store a secret of 64 KB is kept, one byte more answers the file sentence, and a store that cannot write says so without a word of the value", async () => {
	const api = await stubApi();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-apps-file-"));
	const s = await start({}, { secrets: fileStore({ dir: path.join(dir, "store") }) });
	try {
		assert.equal((await s.add("mine", apiDef(api.origin))).status, 201);
		const big = "k".repeat(64 * 1024);
		assert.equal((await s.setSecret("mine", "secret", big)).status, 200);
		assert.equal(await s.rt.broker.store.get("mine", "secret"), big);
		const long = await s.setSecret("mine", "secret", big + "k");
		assert.equal(long.status, 413);
		assert.equal(jsonOf(long).error, "Too long for the secret store (64 KB at most). Nothing was changed.");
		fs.chmodSync(path.join(dir, "store", "bots-connection"), 0o755);
		const bad = await s.setSecret("mine", "secret", SECRET);
		assert.equal(bad.status, 500);
		assert.match(jsonOf(bad).error, /^The secret store under ~\/\.config\/bots could not be changed\./);
		assert.ok(!bad.text.includes(SECRET));
		assert.ok(s.logs.every((l) => !l.includes(SECRET)));
	} finally {
		await s.close();
		api.close();
	}
});

/** An MCP server behind OAuth on this computer, as a hosted one is: the 401 names its metadata, its authorization server registers clients and exchanges codes. */
async function oauthMcp(opts: { secret?: boolean; loopbackOnly?: boolean } = {}) {
	const seen: { path: string; body: string; auth?: string }[] = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			seen.push({ path: req.url!, body, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}) });
			const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
			const send = (status: number, j: unknown, headers: Record<string, string> = {}) => (res.writeHead(status, { "content-type": "application/json", ...headers }), res.end(JSON.stringify(j)));
			if (req.url === "/mcp") return send(401, {}, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
			if (req.url === "/.well-known/oauth-protected-resource/mcp") return send(200, { resource: `${base}/mcp`, authorization_servers: [base] });
			if (req.url === "/.well-known/oauth-authorization-server") return send(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, code_challenge_methods_supported: ["S256"] });
			// As fewer.photos does: a return address that is not this computer (or its own list) is refused.
			if (req.url === "/register" && opts.loopbackOnly && !(JSON.parse(body).redirect_uris as string[]).every((u) => u.startsWith("http://127.0.0.1:")))
				return send(400, { error: "invalid_redirect_uri", error_description: "redirect_uri host is not on the allowlist" });
			if (req.url === "/register") return send(201, { client_id: "dyn-1", ...(opts.secret ? { client_secret: "dyn_SECRET_0123456789", token_endpoint_auth_method: "client_secret_post" } : {}) });
			if (req.url === "/token") return send(200, { access_token: "at_FROMTOKEN_0123456789", refresh_token: "rt_FROMTOKEN_0123456789", expires_in: 3600 });
			send(404, {});
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
	return { base, seen, close: () => server.close() };
}

test("Add MCP server from the tailnet: a provider that refuses the tailnet address is registered with this computer's alone, and the app says where to connect", async () => {
	const m = await oauthMcp({ loopbackOnly: true });
	const s = await start();
	const serve = { host: `bots.test:${s.port}`, "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.64.0.9" };
	try {
		const a = await s.call("/api/connections/mcp", { method: "POST", headers: serve, body: JSON.stringify({ name: "photos", url: `${m.base}/mcp`, description: "", version: await s.version() }) });
		assert.equal(a.status, 201, a.text);
		assert.equal(jsonOf(a).next, "connect", "the sign-in goes on from the tailnet, pasted back");
		assert.equal(jsonOf(a).note, undefined);
		const regs = m.seen.filter((h) => h.path === "/register").map((h) => JSON.parse(h.body).redirect_uris);
		assert.deepEqual(regs, [[`http://127.0.0.1:${s.port}/oauth/callback`, `https://bots.test:${s.port}/oauth/callback`], [`http://127.0.0.1:${s.port}/oauth/callback`]]);
		const def = s.onDisk().connections.photos as { auth: Record<string, unknown> };
		assert.equal(def.auth.redirect_uri, `http://127.0.0.1:${s.port}/oauth/callback`, "pinned to the address the provider took");
		const away = await s.call("/api/connections/photos/connect", { method: "POST", headers: serve, body: "{}" });
		assert.equal(away.status, 200, away.text);
		assert.equal(jsonOf(away).paste, true, "the page asks for the address pasted back");
		assert.equal(new URL(jsonOf(away).url).searchParams.get("redirect_uri"), `http://127.0.0.1:${s.port}/oauth/callback`);
		const here = await s.call("/api/connections/photos/connect", { method: "POST", body: "{}" });
		assert.equal(here.status, 200, here.text);
		assert.equal(new URL(jsonOf(here).url).searchParams.get("redirect_uri"), `http://127.0.0.1:${s.port}/oauth/callback`);
		assert.equal(jsonOf(here).paste, undefined, "this Mac's browser comes back by itself");
		assert.equal((await listed(s)).connections.find((x) => x.name === "photos")!.connect, "studio");
	} finally {
		m.close();
		await s.close();
	}
});

test("Add MCP server: look reads what the server asks for and makes nothing; add registers bots, defines the app, stores an issued secret, and the sign-in names the resource", async () => {
	for (const secret of [false, true]) {
		const m = await oauthMcp({ secret });
		const s = await start();
		try {
			const l = await s.call("/api/connections/look", { method: "POST", body: JSON.stringify({ url: `${m.base}/mcp` }) });
			assert.equal(l.status, 200, l.text);
			assert.deepEqual(jsonOf(l).found, { kind: "oauth", url: `${m.base}/mcp`, register: true, provider: new URL(m.base).host, scopes: [], pkce: "s256" });
			assert.deepEqual(jsonOf(l).redirects, [`http://127.0.0.1:${s.port}/oauth/callback`, `https://bots.test:${s.port}/oauth/callback`], "this computer's address and each allowed_hosts name");
			assert.ok(!m.seen.some((h) => h.path === "/register"), "look registers nothing");
			const a = await s.call("/api/connections/mcp", { method: "POST", body: JSON.stringify({ name: "notes", url: `${m.base}/mcp`, description: "Notes", version: await s.version() }) });
			assert.equal(a.status, 201, a.text);
			assert.deepEqual(jsonOf(a), { connection: "notes", version: jsonOf(a).version, kind: "oauth", next: "connect" });
			const reg = JSON.parse(m.seen.find((h) => h.path === "/register")!.body);
			assert.deepEqual(reg.redirect_uris, [`http://127.0.0.1:${s.port}/oauth/callback`, `https://bots.test:${s.port}/oauth/callback`], "registered for both, so Connect works from the tailnet too");
			const def = s.onDisk().connections.notes as { auth: Record<string, unknown> };
			assert.deepEqual(def.auth, { kind: "oauth2_code", authorize_url: `${m.base}/authorize`, token_url: `${m.base}/token`, client_id: "dyn-1", scopes: [], authorize_params: { resource: `${m.base}/mcp` }, token_auth: secret ? "post" : "none" });
			assert.equal("bots-connection/notes.client_secret" in s.db(), secret, "an issued client secret is in the store, and only then");
			assert.ok(!JSON.stringify(s.onDisk()).includes("dyn_SECRET"), "never in the file");
			const c = await s.call("/api/connections/notes/connect", { method: "POST", body: "{}" });
			assert.equal(c.status, 200, c.text);
			const url = new URL(jsonOf(c).url);
			assert.equal(url.searchParams.get("resource"), `${m.base}/mcp`);
			assert.equal(url.searchParams.get("code_challenge_method"), "S256");
			const back = await s.call(`/oauth/callback?code=the-code&state=${url.searchParams.get("state")}`, { token: null });
			assert.equal(back.status, 200, back.text);
			const tok = new URLSearchParams(m.seen.find((h) => h.path === "/token")!.body);
			assert.equal(tok.get("resource"), `${m.base}/mcp`, "the token request names the resource too (RFC 8707)");
			assert.equal(tok.get("client_secret"), secret ? "dyn_SECRET_0123456789" : null);
			assert.equal((await listed(s)).connections.find((x) => x.name === "notes")!.status, "ready");
			// The same name again, or a server that does not answer, adds nothing.
			assert.equal((await s.call("/api/connections/mcp", { method: "POST", body: JSON.stringify({ name: "notes", url: `${m.base}/mcp`, description: "", version: await s.version() }) })).status, 409);
			const dead = await s.call("/api/connections/mcp", { method: "POST", body: JSON.stringify({ name: "dead", url: "http://127.0.0.1:1/mcp", description: "", version: await s.version() }) });
			assert.equal(dead.status, 422);
			assert.match(jsonOf(dead).error, /could not be reached/);
		} finally {
			await s.close();
			m.close();
		}
	}
});

test("Add MCP server: a sign-in with a provider on another site is 409 until its host is confirmed, and nothing is registered before", async () => {
	let registered = 0;
	const oauth = { resource: "https://mcp.shop.example/mcp", issuer: "https://auth.other.example/", authorize_url: "https://auth.other.example/a", token_url: "https://auth.other.example/t", registration_url: "https://auth.other.example/r", scopes: [], pkce: "s256" as const };
	const s = await start({}, { mcp: { discover: async (url) => ({ kind: "oauth", url, oauth, register: true }), register: async () => (registered++, { client_id: "c1", token_auth: "none" }) } });
	try {
		const add = async (more: Record<string, unknown>) => s.call("/api/connections/mcp", { method: "POST", body: JSON.stringify({ name: "shop", url: "https://mcp.shop.example/mcp", description: "", version: await s.version(), ...more }) });
		for (const more of [{}, { confirm_provider: "mcp.shop.example" }, { confirm_provider: true }]) {
			const no = await add(more);
			assert.equal(no.status, 409, no.text);
			assert.equal(jsonOf(no).needs_confirm, true);
			assert.equal(jsonOf(no).error, "mcp.shop.example will get access to your auth.other.example account.");
			assert.deepEqual(jsonOf(no).found.crossing, { server: "mcp.shop.example", provider: "auth.other.example" });
		}
		assert.equal(registered, 0);
		assert.equal(s.onDisk().connections.shop, undefined);
		assert.equal((await add({ confirm_provider: "auth.other.example" })).status, 201);
		assert.equal(registered, 1);
	} finally {
		await s.close();
	}
});

test("Add MCP server: a token instead of the sign-in is a bearer app; from another site, or with keys the route does not take, nothing is added", async () => {
	const m = await oauthMcp();
	const s = await start();
	try {
		const a = await s.call("/api/connections/mcp", { method: "POST", body: JSON.stringify({ name: "gh", url: `${m.base}/mcp`, description: "", version: await s.version(), use_token: true }) });
		assert.equal(a.status, 201, a.text);
		assert.equal(jsonOf(a).next, "secret");
		assert.deepEqual((s.onDisk().connections.gh as { auth: unknown }).auth, { kind: "bearer" });
		assert.ok(!m.seen.some((h) => h.path === "/register"), "no client is registered for a token");
		const body = JSON.stringify({ name: "x", url: `${m.base}/mcp`, description: "", version: await s.version() });
		assert.equal((await s.call("/api/connections/mcp", { method: "POST", body, headers: { origin: "http://evil.example" } })).status, 403);
		assert.equal((await s.call("/api/connections/mcp", { method: "POST", body: JSON.stringify({ ...JSON.parse(body), definition: {} }) })).status, 400);
		assert.equal((await s.call("/api/connections/look", { method: "POST", body: JSON.stringify({ url: `${m.base}/mcp` }), token: null })).status, 401);
		assert.equal(s.onDisk().connections.x, undefined);
	} finally {
		await s.close();
		m.close();
	}
});

test("a git card's Add writes the definition the server builds from the card, shell field and all; the page never sends one", async () => {
	const s = await start({}, { personas: { admin: persona("Admin."), dev: persona("D.") } });
	try {
		const shown = { persona: "admin", run: "r1", name: "sites-git", url: "https://github.com/acme", description: "The site repos", why: "asked", asked_at: "2026-11-27T12:00:00" };
		const id = "git_01KAAAAAAAAAAAAAAAAAAAAAAA";
		const dir = path.join(s.house.runsDir(), "proposals", "git", "pending");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, ...shown, hash: gitCardHash(shown) }));
		const fromCard = async (body: Record<string, unknown>, headers?: Record<string, string>) => s.call("/api/connections/from-card", { method: "POST", body: JSON.stringify(body), headers });
		assert.equal((await fromCard({ card: id, version: await s.version() }, { origin: "http://evil.example" })).status, 403, "the owner's device only");
		assert.equal((await fromCard({ card: id, version: await s.version(), definition: {} })).status, 400, "no definition from the page");
		assert.equal((await fromCard({ card: "git_01KBBBBBBBBBBBBBBBBBBBBBBB", version: await s.version() })).status, 409);
		const a = await fromCard({ card: id, version: await s.version() });
		assert.equal(a.status, 201, a.text);
		const def = s.onDisk().connections["sites-git"] as Record<string, unknown>;
		assert.deepEqual(def.shell, { paths: ["/{repo}/info/refs", "/{repo}/git-upload-pack", "/{repo}/git-receive-pack"], methods: ["GET", "POST"] });
		assert.equal((def.auth as { username: string }).username, "x-access-token");
		assert.equal(jsonOf(await fromCard({ card: id, version: await s.version() })).already, true, "a second press goes on to the token");
		// The page's own Add still refuses a shell field.
		assert.equal((await s.add("other", { ...def, base_url: "https://github.com/other" })).status, 400);
		assert.equal((await s.setSecret("sites-git", "secret", "github_pat_abc")).status, 200);
		const card = ((await s.rt.approvals()) as { kind: string; id: string; hash: string }[]).find((x) => x.kind === "git")!;
		assert.deepEqual(await s.rt.answerApproval(card.id, { decision: "once", hash: card.hash }), { status: 200, body: { ok: true } });
	} finally {
		await s.close();
	}
});

// ---- Paste to add: POST /api/connections/paste reads what was pasted, tries the handshake with its header, and only then adds ----

const PASTE_KEY = "lin_api_PASTEkey0123456789abcdef"; // gitleaks:allow (a stand-in key)

/** A real MCP server on this computer that answers only with `Authorization: Bearer <key>` (or `X-Api-Key: <key>`), and lists `tools` tools. */
async function keyedMcp(key: string, tools = 4) {
	const seen: { auth?: string; apiKey?: string }[] = [];
	const server = http.createServer(async (req, res) => {
		seen.push({ auth: req.headers.authorization, apiKey: req.headers["x-api-key"] as string | undefined });
		if (req.headers.authorization !== `Bearer ${key}` && req.headers["x-api-key"] !== key) {
			res.writeHead(401, { "content-type": "application/json" });
			return res.end(JSON.stringify({ error: `unknown key ${req.headers.authorization}` }));
		}
		let body = "";
		for await (const c of req) body += c;
		const mcp = new Server({ name: "keyed", version: "1" }, { capabilities: { tools: {} } });
		mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: Array.from({ length: tools }, (_, i) => ({ name: `tool${i}`, inputSchema: { type: "object" as const } })) }));
		const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
		const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		res.on("close", () => void t.close());
		await mcp.connect(t);
		await t.handleRequest(req, res, body ? JSON.parse(body) : undefined);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/mcp`;
	return { url, seen, close: () => (server.closeAllConnections(), server.close()) };
}

test("paste a claude mcp add line: the handshake runs with its header, then the app is added with the key in the store and never in the file", async () => {
	const m = await keyedMcp(PASTE_KEY, 4);
	const s = await start();
	try {
		const paste = (body: Record<string, unknown>, extra: Parameters<S["call"]>[1] = {}) => s.call("/api/connections/paste", { method: "POST", body: JSON.stringify(body), ...extra });
		const text = `claude mcp add --transport http linear ${m.url} --header "Authorization: Bearer ${PASTE_KEY}"`;
		const a = await paste({ text, version: await s.version() });
		assert.equal(a.status, 201, a.text);
		assert.equal(a.headers["cache-control"], "no-store");
		assert.deepEqual(jsonOf(a), { connection: "linear", version: readConnectionsFile(s.file).hash, tools: 4 });
		assert.ok(m.seen.length >= 2 && m.seen.every((h) => h.auth === `Bearer ${PASTE_KEY}`), "the handshake carried the pasted header");
		assert.deepEqual(s.onDisk().connections.linear, { type: "mcp", url: m.url, auth: { kind: "bearer" } });
		assert.ok(!fs.readFileSync(s.file, "utf8").includes(PASTE_KEY), "the key is not in connections.json");
		assert.ok("bots-connection/linear.secret" in s.db(), "the key is in the Keychain");
		assert.equal(await s.store.get("linear", "secret"), PASTE_KEY);
		const row = (await listed(s)).connections.find((c) => c.name === "linear")!;
		assert.deepEqual([row.type, row.auth, row.status], ["mcp", "bearer", "ready"]);
		assert.deepEqual(s.events.filter((e) => e.type === "connection.changed").map((e) => e.data), [{ name: "linear", action: "define" }, { name: "linear", slot: "secret", action: "set" }]);
		assert.ok(!s.logs.join("\n").includes(PASTE_KEY), "the key is never logged");
		// The same again: the name is taken, and the page may give another, which works.
		const again = await paste({ text, version: await s.version() });
		assert.equal(again.status, 409);
		assert.deepEqual([jsonOf(again).fix, jsonOf(again).error], ["name", "There is already an app called linear. Pick another name."]);
		assert.deepEqual(jsonOf(again).found, { name: "linear", url: m.url, description: "", header: "Authorization" }, "what was read, never the key");
		const renamed = await paste({ text, version: await s.version(), name: "linear-two", description: "Second" });
		assert.equal(renamed.status, 201, renamed.text);
		assert.equal((s.onDisk().connections["linear-two"] as { description: string }).description, "Second");
	} finally {
		await s.close();
		m.close();
	}
});

test("paste: a key the server refuses or a placeholder adds nothing and asks for the key, which is then fixed in place; another header is kept under its name", async () => {
	const m = await keyedMcp(PASTE_KEY, 2);
	const s = await start();
	try {
		const paste = async (body: Record<string, unknown>) => s.call("/api/connections/paste", { method: "POST", body: JSON.stringify({ version: await s.version(), ...body }) });
		const wrong = await paste({ text: JSON.stringify({ mcpServers: { exa: { type: "http", url: m.url, headers: { "X-Api-Key": "wrong_key_0123456789abcdef" } } } }) }); // gitleaks:allow
		assert.equal(wrong.status, 422, wrong.text);
		assert.deepEqual([jsonOf(wrong).fix, jsonOf(wrong).error], ["key", "The server refused the key (HTTP 401). Check it, then type or paste it again."]);
		assert.ok(!wrong.text.includes("wrong_key"), "neither the key nor the server's text comes back");
		assert.equal(s.onDisk().connections.exa, undefined, "nothing was written");
		assert.ok(!("bots-connection/exa.secret" in s.db()));
		const asked = m.seen.length;
		const ph = await paste({ text: JSON.stringify({ mcpServers: { exa: { url: m.url, headers: { "X-Api-Key": "${EXA_API_KEY}" } } } }) });
		assert.equal(ph.status, 422);
		assert.equal(jsonOf(ph).fix, "key");
		assert.match(jsonOf(ph).error, /The value of X-Api-Key is a placeholder \(\$\{EXA_API_KEY\}\), not a key/);
		assert.equal(m.seen.length, asked, "a placeholder is never sent");
		// The key typed in place replaces the pasted one.
		const fixed = await paste({ text: JSON.stringify({ mcpServers: { exa: { url: m.url, headers: { "X-Api-Key": "${EXA_API_KEY}" } } } }), secret: PASTE_KEY });
		assert.equal(fixed.status, 201, fixed.text);
		assert.equal(jsonOf(fixed).tools, 2);
		assert.deepEqual((s.onDisk().connections.exa as { auth: unknown }).auth, { kind: "header", name: "X-Api-Key" });
		assert.equal(await s.store.get("exa", "secret"), PASTE_KEY);
		assert.equal(m.seen.at(-1)!.apiKey, PASTE_KEY);
	} finally {
		await s.close();
		m.close();
	}
});

test("paste: no header goes on to discovery, a stdio server or a bad body is refused, and only the owner's device with the token may paste", async () => {
	const s = await start({}, { mcpServers: ["n8n"] });
	try {
		const paste = async (body: Record<string, unknown>, extra: Parameters<S["call"]>[1] = {}) => s.call("/api/connections/paste", { method: "POST", body: JSON.stringify({ version: await s.version(), ...body }), ...extra });
		const bare = await paste({ text: "https://mcp.linear.app/mcp" });
		assert.equal(bare.status, 200, bare.text);
		assert.deepEqual(jsonOf(bare), { next: "look", found: { name: "linear", url: "https://mcp.linear.app/mcp", description: "", header: null } });
		const stdio = await paste({ text: JSON.stringify({ mcpServers: { fs: { command: "npx", args: ["-y", "server-filesystem"] } } }) });
		assert.equal(stdio.status, 400);
		assert.match(jsonOf(stdio).error, /bots only adds HTTP servers here/);
		const reserved = await paste({ text: "claude mcp add --transport http n8n https://n8n.example.com/mcp" });
		assert.equal(reserved.status, 409, "an mcp.json server's name is taken too");
		assert.equal((await paste({ text: "https://x.example.com/mcp", name: "Bad Name" })).status, 400);
		assert.equal((await paste({ text: "https://x.example.com/mcp", extra: 1 })).status, 400, "an unknown key");
		assert.equal((await paste({ text: 5 })).status, 400);
		assert.equal((await paste({ text: "https://x.example.com/mcp" }, { headers: { origin: "http://evil.example" } })).status, 403);
		assert.equal((await paste({ text: "https://x.example.com/mcp" }, { token: null })).status, 401);
		const tooLong = await paste({ text: `claude mcp add --transport http big https://x.example.com/mcp -H "X-Api-Key: ${"k".repeat(2000)}"` });
		assert.equal(tooLong.status, 400);
		assert.match(jsonOf(tooLong).error, /too long/);
		assert.deepEqual(Object.keys(s.onDisk().connections), []);
	} finally {
		await s.close();
	}
});

test("POST /api/connections/:name/refresh lists an MCP server's tools again and says what changed; an API app or an unknown name is a 404", async () => {
	const tools = ["list"];
	const connector: Connector = async () => {
		const srv = new Server({ name: "n", version: "1" }, { capabilities: { tools: {} } });
		srv.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.map((name) => ({ name, inputSchema: { type: "object" as const } })) }));
		const [a, b] = InMemoryTransport.createLinkedPair();
		await srv.connect(a);
		const client = new Client({ name: "bots", version: "1" });
		await client.connect(b);
		return client;
	};
	const s = await start({ api1: apiDef("https://api.example.com") }, { mcpServers: ["n8n"], connector });
	try {
		await s.rt.mcp.ensure(["n8n"]);
		tools.push("create");
		const a = await s.call("/api/connections/n8n/refresh", { method: "POST", body: "{}" });
		assert.equal(a.status, 200, a.text);
		assert.deepEqual(jsonOf(a), { ok: true, tools: 2, added: ["create"], removed: [] });
		assert.equal(a.headers["cache-control"], "no-store");
		assert.equal((await s.call("/api/connections/api1/refresh", { method: "POST", body: "{}" })).status, 404);
		assert.equal((await s.call("/api/connections/nope/refresh", { method: "POST", body: "{}" })).status, 404);
		assert.equal((await s.call("/api/connections/n8n/refresh", { method: "POST", body: "{}", token: null })).status, 401);
	} finally {
		await s.close();
	}
});
