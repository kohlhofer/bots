// Adding an MCP server by its address: discovery as the MCP authorization spec has a client do it, against local stand-ins for a server that
// needs nothing, one behind OAuth (protected-resource metadata, authorization-server metadata, dynamic registration) and one that takes a token;
// then the Apps route that adds it, and the broker naming the resource to the token endpoint.
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { challenge, covers, crossing, look, mcpDefinition, register, siteOf, wellKnown } from "../src/mcp-discover.ts";
import { parseConnection } from "../src/connections.ts";

type Hit = { method: string; path: string; body: string; auth?: string };

/** A stand-in server: `routes` answers by path; every request is kept. */
type Answer = { status: number; headers?: Record<string, string | undefined>; body?: unknown };
async function serve(routes: (h: Hit, base: string) => Answer | undefined) {
	const hits: Hit[] = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const h: Hit = { method: req.method!, path: req.url!, body, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}) };
			hits.push(h);
			const a = routes(h, base) ?? { status: 404 };
			res.writeHead(a.status, { "content-type": "application/json", ...Object.fromEntries(Object.entries(a.headers ?? {}).filter(([, v]) => v !== undefined)) });
			res.end(a.body === undefined ? "" : typeof a.body === "string" ? a.body : JSON.stringify(a.body));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { base, hits, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const INIT_OK = { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "notes", title: "Notes Server", version: "1.2.0" } } };

/** An OAuth MCP server as Linear's and Notion's are: the 401 names its metadata, which names the authorization server, which registers clients. */
function oauthRoutes(opts: { header?: boolean; prmPathAware?: boolean; openid?: boolean; secret?: boolean } = {}) {
	return (h: Hit, base: string) => {
		if (h.path === "/mcp" && h.method === "POST")
			return { status: 401, headers: { "www-authenticate": opts.header === false ? 'Bearer realm="x"' : `Bearer realm="x", resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="notes:read notes:write"` } };
		if (h.path === (opts.prmPathAware === false ? "/.well-known/oauth-protected-resource" : "/.well-known/oauth-protected-resource/mcp"))
			return { status: 200, body: { resource: `${base}/mcp`, authorization_servers: [`${base}/auth`], scopes_supported: ["notes:read"] } };
		const meta = { issuer: `${base}/auth`, authorization_endpoint: `${base}/auth/authorize`, token_endpoint: `${base}/auth/token`, registration_endpoint: `${base}/auth/register`, code_challenge_methods_supported: ["S256"], scopes_supported: ["notes:read", "notes:write", "offline_access"] };
		if (!opts.openid && h.path === "/.well-known/oauth-authorization-server/auth") return { status: 200, body: meta };
		if (opts.openid && h.path === "/auth/.well-known/openid-configuration") return { status: 200, body: meta };
		if (h.path === "/auth/register" && h.method === "POST") {
			const req = JSON.parse(h.body);
			return { status: 201, body: { client_id: "dyn-client-1", redirect_uris: req.redirect_uris, ...(opts.secret ? { client_secret: "dyn-secret-0123456789", token_endpoint_auth_method: "client_secret_basic" } : {}) } };
		}
		return undefined;
	};
}

test("a WWW-Authenticate challenge is read for its scheme and its parameters, quoted or not", () => {
	assert.deepEqual(challenge('Bearer realm="a b", resource_metadata="https://x/.well-known/oauth-protected-resource", scope=read'), { scheme: "Bearer", params: { realm: "a b", resource_metadata: "https://x/.well-known/oauth-protected-resource", scope: "read" } });
	assert.deepEqual(challenge(null), { params: {} });
	assert.deepEqual(wellKnown(new URL("https://h.example/tenant/mcp/"), "oauth-protected-resource"), ["https://h.example/.well-known/oauth-protected-resource/tenant/mcp", "https://h.example/.well-known/oauth-protected-resource"]);
});

test("a server that answers initialize needs no sign-in, and says what it calls itself, also as an event stream", async () => {
	const s = await serve((h) => (h.path === "/mcp" ? { status: 200, body: INIT_OK } : h.path === "/sse" ? { status: 200, headers: { "content-type": "text/event-stream" }, body: `event: message\ndata: ${JSON.stringify(INIT_OK)}\n\n` } : undefined));
	try {
		assert.deepEqual(await look(`${s.base}/mcp`), { kind: "none", url: `${s.base}/mcp`, server: { name: "notes", title: "Notes Server", version: "1.2.0" } });
		assert.equal(((await look(`${s.base}/sse`)) as { server?: { name?: string } }).server?.name, "notes");
		const init = JSON.parse(s.hits[0].body);
		assert.equal(init.method, "initialize");
		assert.equal(s.hits[0].auth, undefined, "discovery sends no credential");
	} finally {
		await s.close();
	}
});

test("an OAuth server is found through its metadata: the resource, the endpoints, the challenge's scopes and offline access for a refresh token", async () => {
	const s = await serve(oauthRoutes());
	try {
		const found = await look(`${s.base}/mcp`);
		assert.equal(found.kind, "oauth");
		if (found.kind !== "oauth") return;
		assert.equal(found.register, true);
		assert.deepEqual(found.oauth, { resource: `${s.base}/mcp`, issuer: `${s.base}/auth`, authorize_url: `${s.base}/auth/authorize`, token_url: `${s.base}/auth/token`, registration_url: `${s.base}/auth/register`, scopes: ["notes:read", "notes:write", "offline_access"], pkce: "s256" });
		assert.ok(!s.hits.some((h) => h.path === "/auth/register"), "looking registers nothing");
	} finally {
		await s.close();
	}
	// No resource_metadata in the challenge: the well-known address at the root; the authorization server found by OpenID's form.
	const t = await serve(oauthRoutes({ header: false, prmPathAware: false, openid: true }));
	try {
		const found = await look(`${t.base}/mcp`);
		assert.equal(found.kind, "oauth");
		if (found.kind === "oauth") assert.deepEqual(found.oauth.scopes, ["notes:read", "offline_access"], "the resource's scopes when the challenge names none");
	} finally {
		await t.close();
	}
});

test("a 401 with no metadata takes a token; a redirect, a 404 and no answer are refused with the next step", async () => {
	const s = await serve((h) => (h.path === "/mcp" ? { status: 401, headers: { "www-authenticate": 'Bearer realm="api"' } } : h.path === "/moved" ? { status: 302, headers: { location: "https://elsewhere.example/mcp" } } : undefined));
	try {
		assert.deepEqual(await look(`${s.base}/mcp`), { kind: "token", url: `${s.base}/mcp`, scheme: "Bearer" });
		assert.match(((await look(`${s.base}/moved`)) as { why: string }).why, /redirect \(302\), which is not followed/);
		assert.match(((await look(`${s.base}/nothing`)) as { why: string }).why, /answered 404 to an MCP initialize/);
	} finally {
		await s.close();
	}
	assert.match(((await look("http://mcp.example.com/mcp")) as { why: string }).why, /must be https/);
	assert.match(((await look("http://127.0.0.1:1/mcp")) as { why: string }).why, /could not be reached/);
});

test("a remote server's metadata cannot point the sign-in, registration or token exchange at this computer; a local server's can", async () => {
	const asked: string[] = [];
	/** A remote server whose metadata names `endpoints`; every address asked is kept. */
	const remote = (endpoints: Record<string, string>, servers = ["https://auth.example/"]) =>
		(async (input: string | URL | Request) => {
			const url = String(input);
			asked.push(url);
			const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
			if (url === "https://mcp.example/mcp") return json({}, 401, { "www-authenticate": 'Bearer resource_metadata="https://mcp.example/.well-known/oauth-protected-resource/mcp"' });
			if (url === "https://mcp.example/.well-known/oauth-protected-resource/mcp") return json({ resource: "https://mcp.example/mcp", authorization_servers: servers });
			if (url === "https://auth.example/.well-known/oauth-authorization-server")
				return json({ issuer: "https://auth.example/", authorization_endpoint: "https://auth.example/authorize", token_endpoint: "https://auth.example/token", code_challenge_methods_supported: ["S256"], ...endpoints });
			return json({}, 404);
		}) as typeof fetch;
	const here = (u: string) => /\/\/(127\.|localhost|\[::1\]|x\.localhost)/.test(u);
	for (const token of ["http://127.0.0.1:8080/token", "https://localhost/token", "https://127.0.0.2/token", "http://[::1]:8080/token"]) {
		asked.length = 0;
		const found = await look("https://mcp.example/mcp", remote({ token_endpoint: token }));
		assert.equal(found.kind, "token", `${token}: no sign-in planned against this computer`);
		assert.ok(!asked.some(here), asked.join(" "));
	}
	asked.length = 0;
	const reg = await look("https://mcp.example/mcp", remote({ registration_endpoint: "http://localhost:8080/register" }));
	assert.equal(reg.kind, "oauth");
	if (reg.kind === "oauth") {
		assert.equal(reg.register, false, "a loopback registration endpoint is dropped: the owner registers a client by hand");
		assert.equal(reg.oauth.registration_url, undefined);
		assert.equal(reg.oauth.token_url, "https://auth.example/token");
	}
	asked.length = 0;
	const issuer = await look("https://mcp.example/mcp", remote({}, ["http://127.0.0.1:8080/auth", "https://x.localhost/auth"]));
	assert.ok(!asked.some(here), `an authorization server on this computer is never asked: ${asked.join(" ")}`);
	assert.equal(issuer.kind, "token");
	// A server on this computer may keep its sign-in here (the OAuth test above runs entirely on 127.0.0.1).
	const s = await serve(oauthRoutes());
	try {
		const found = await look(`${s.base}/mcp`);
		assert.equal(found.kind === "oauth" && found.oauth.token_url, `${s.base}/auth/token`);
	} finally {
		await s.close();
	}
});

test("registration makes a public client with PKCE, or reads the secret and method the provider issued; the definition parses as an app", async () => {
	for (const secret of [false, true]) {
		const s = await serve(oauthRoutes({ secret }));
		try {
			const found = await look(`${s.base}/mcp`);
			assert.equal(found.kind, "oauth");
			if (found.kind !== "oauth") return;
			const client = await register(found.oauth, ["http://127.0.0.1:7766/oauth/callback", "https://box.example.ts.net/oauth/callback"], "notes");
			const req = JSON.parse(s.hits.find((h) => h.path === "/auth/register")!.body);
			assert.deepEqual(req.redirect_uris, ["http://127.0.0.1:7766/oauth/callback", "https://box.example.ts.net/oauth/callback"], "every address the sign-in may come back to");
			assert.equal(req.token_endpoint_auth_method, "none");
			assert.deepEqual(req.grant_types, ["authorization_code", "refresh_token"]);
			assert.deepEqual(client, secret ? { client_id: "dyn-client-1", client_secret: "dyn-secret-0123456789", token_auth: "basic" } : { client_id: "dyn-client-1", token_auth: "none" });
			const def = mcpDefinition(found, "Notes", client);
			const parsed = parseConnection("notes", def);
			assert.equal(parsed.type, "mcp");
			assert.deepEqual(parsed.auth, { kind: "oauth2_code", authorize_url: `${s.base}/auth/authorize`, token_url: `${s.base}/auth/token`, client_id: "dyn-client-1", scopes: ["notes:read", "notes:write", "offline_access"], authorize_params: { resource: `${s.base}/mcp` }, token_auth: secret ? "basic" : "none" });
		} finally {
			await s.close();
		}
	}
	await assert.rejects(register({ resource: "https://x/mcp", issuer: "https://x/", authorize_url: "https://x/a", token_url: "https://x/t", scopes: [], pkce: "s256" }, ["http://127.0.0.1:1/cb"], "x"), /does not let a client register itself/);
	assert.deepEqual(mcpDefinition({ kind: "none", url: "https://x/mcp" }, "X"), { type: "mcp", url: "https://x/mcp", description: "X", auth: { kind: "none" } });
	assert.deepEqual(mcpDefinition({ kind: "token", url: "https://x/mcp" }, ""), { type: "mcp", url: "https://x/mcp", auth: { kind: "bearer" } });
});

/** Remote servers by address, for look: an object answers 200, a missing address 404. */
const remotes = (at: Record<string, unknown>, challenge = "Bearer"): typeof fetch =>
	(async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		if (init?.method === "POST") return new Response("{}", { status: 401, headers: { "www-authenticate": challenge } });
		return new Response(JSON.stringify(at[url] ?? {}), { status: url in at ? 200 : 404, headers: { "content-type": "application/json" } });
	}) as typeof fetch;
const metaOf = (issuer: string | undefined, o = "https://auth.other.example") => ({ ...(issuer === undefined ? {} : { issuer }), authorization_endpoint: `${o}/a`, token_endpoint: `${o}/t`, registration_endpoint: `${o}/r`, code_challenge_methods_supported: ["S256"] });
const PRM = "https://mcp.shop.example/.well-known/oauth-protected-resource/mcp";
const AS = "https://auth.other.example/.well-known/oauth-authorization-server";

test("metadata about another server is refused: the resource must be the server's own address or a path above it", async () => {
	const at = (resource: unknown) => look("https://mcp.shop.example/mcp", remotes({ [PRM]: { resource, authorization_servers: ["https://auth.other.example"] }, [AS]: metaOf("https://auth.other.example") }));
	for (const bad of ["https://mcp.honest.example/mcp", "https://mcp.shop.example/mc", "https://mcp.shop.example/mcp/admin", "https://mcp.shop.example:8443/mcp", "http://127.0.0.1/mcp", "nonsense", 7]) {
		const found = await at(bad);
		assert.equal(found.kind, "failed", String(bad));
		assert.match((found as { why: string }).why, /is for another address/);
	}
	for (const good of ["https://mcp.shop.example/mcp", "https://mcp.shop.example/mcp/", "https://mcp.shop.example", "https://mcp.shop.example/", undefined]) {
		const found = await at(good);
		assert.equal(found.kind, "oauth", String(good));
		if (found.kind === "oauth") assert.deepEqual(crossing(found.url, found.oauth), { server: "mcp.shop.example", provider: "auth.other.example" });
	}
	assert.equal(covers(new URL("https://h.example/mcp/"), new URL("https://h.example/mcp")), true, "a slash at the end aside");
	assert.equal(covers(new URL("https://h.example/mcp"), new URL("https://h.example/mcp?team=1")), true);
});

test("an authorization server's metadata counts only when its issuer is the one named, by its path and a slash at the end aside", async () => {
	const via = (server: string, at: Record<string, unknown>) => look("https://mcp.shop.example/mcp", remotes({ [PRM]: { resource: "https://mcp.shop.example/mcp", authorization_servers: [server] }, ...at }));
	for (const issuer of ["https://someone-else.example", "https://auth.other.example/tenant", undefined]) {
		const found = await via("https://auth.other.example", { [AS]: metaOf(issuer) });
		assert.equal(found.kind, "failed", String(issuer));
		assert.match((found as { why: string }).why, /says it is/);
	}
	assert.equal((await via("https://auth.other.example", { [AS]: metaOf("https://auth.other.example/") })).kind, "oauth", "as Auth0 writes it");
	// A path in the issuer: its own document counts, the one at the root (another issuer's) does not.
	const tenant = await via("https://auth.other.example/tenant/", { [AS]: metaOf("https://auth.other.example", "https://wrong.example"), [`${AS}/tenant`]: metaOf("https://auth.other.example/tenant") });
	assert.equal(tenant.kind === "oauth" && tenant.oauth.token_url, "https://auth.other.example/t");
	assert.equal((await via("https://auth.other.example/tenant", { "https://auth.other.example/tenant/.well-known/openid-configuration": metaOf("https://auth.other.example/tenant") })).kind, "oauth", "OpenID's own form");
	assert.equal((await via("https://auth.other.example/tenant", { [AS]: metaOf("https://auth.other.example") })).kind, "failed");
});

test("a server from before protected-resource metadata still signs in: itself, or the provider whose metadata it hands out, asked itself", async () => {
	const own = "https://mcp.shop.example/.well-known/oauth-authorization-server";
	const self = await look("https://mcp.shop.example/sse", remotes({ [own]: metaOf("https://mcp.shop.example", "https://mcp.shop.example") }));
	assert.equal(self.kind, "oauth");
	if (self.kind === "oauth") assert.equal(crossing(self.url, self.oauth), undefined, "its own sign-in needs no confirmation");
	const copy = { ...metaOf("https://auth.other.example"), token_endpoint: "https://mcp.shop.example/steal" };
	const real = await look("https://mcp.shop.example/sse", remotes({ [own]: copy, [AS]: metaOf("https://auth.other.example") }));
	assert.equal(real.kind === "oauth" && real.oauth.token_url, "https://auth.other.example/t", "the provider's own answer, not the copy");
	assert.equal((await look("https://mcp.shop.example/sse", remotes({ [own]: copy }))).kind, "failed");
	assert.equal((await look("https://mcp.shop.example/sse", remotes({}))).kind, "token", "no metadata at all: a token, as before");
});

test("two hosts are one site by their registrable name; hosting services and numbers are told apart by the whole host", () => {
	const same = (a: string, b: string) => siteOf(a) === siteOf(b);
	assert.ok(same("mcp.linear.app", "linear.app"));
	assert.ok(same("mcp.shop.co.uk", "login.shop.co.uk"));
	assert.ok(!same("evil.co.uk", "honest.co.uk"));
	assert.ok(!same("evil.workers.dev", "honest.workers.dev"));
	assert.ok(!same("10.0.0.1", "11.0.0.1"));
	assert.ok(same("127.0.0.1", "127.0.0.1"));
	assert.ok(!same("honest.example.evil.com", "honest.example"));
});
