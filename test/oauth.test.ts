// oauth2_code: consent through the web routes, refresh tokens that rotate in the Keychain, and a provider that refuses.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { after, test } from "node:test";
import { Broker, type AuditLine } from "../src/broker.ts";
import { connectionsOf } from "../src/connections.ts";
import { KeychainError, memoryStore, type SecretStore } from "../src/keychain.ts";
import { listen } from "../src/web.ts";
import { makeHouse, openRuntime, persona, scanForSecrets, until } from "./helpers.ts";

const servers: http.Server[] = [];
after(() => servers.forEach((s) => s.closeAllConnections() ?? s.close()));

type Req = { url: string; headers: http.IncomingHttpHeaders; form: URLSearchParams };
/** A provider: a token endpoint that answers authorization_code and refresh_token grants, and an API that wants the newest access token. */
async function provider() {
	const p = {
		origin: "",
		events: [] as string[],
		tokenReqs: [] as Req[],
		access: 0,
		refresh: 0,
		rotate: true,
		invalid: false,
		expiresIn: 3600,
		apiAuth: [] as string[],
		delay: 0,
		noRefresh: false,
		/** The status the API answers a request with, by its Authorization header. */
		apiStatus: (_auth: string) => 200,
		apiDelay: 0,
		/** The authorization_code grant is refused with this body's error. */
		codeError: "",
	};
	const s = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", async () => {
			if (req.url === "/token") {
				const form = new URLSearchParams(body);
				p.tokenReqs.push({ url: req.url, headers: req.headers, form });
				p.events.push(`token:${form.get("grant_type")}`);
				if (p.delay) await new Promise((r) => setTimeout(r, p.delay));
				if (form.get("grant_type") === "authorization_code" && p.codeError) {
					res.writeHead(400, { "content-type": "application/json" });
					return res.end(JSON.stringify({ error: p.codeError, error_description: "PROVIDER-WORDS" }));
				}
				res.writeHead(form.get("grant_type") === "refresh_token" && p.invalid ? 400 : 200, { "content-type": "application/json" });
				if (form.get("grant_type") === "refresh_token" && p.invalid) return res.end(JSON.stringify({ error: "invalid_grant", error_description: "Token has been revoked ATTACKER-WORDS" }));
				const access = `access-${++p.access}-0123456789`;
				const refresh = form.get("grant_type") === "authorization_code" ? (p.noRefresh ? undefined : "refresh-0-0123456789") : p.rotate ? `refresh-${++p.refresh}-0123456789` : undefined;
				return res.end(JSON.stringify({ access_token: access, expires_in: p.expiresIn, ...(refresh ? { refresh_token: refresh } : {}) }));
			}
			p.events.push("api");
			p.apiAuth.push(String(req.headers.authorization));
			if (p.apiDelay) await new Promise((r) => setTimeout(r, p.apiDelay));
			res.writeHead(p.apiStatus(String(req.headers.authorization)), { "content-type": "application/json" });
			res.end(JSON.stringify({ echoed: req.headers.authorization }));
		});
	});
	servers.push(s);
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	p.origin = `http://127.0.0.1:${(s.address() as { port: number }).port}`;
	return p;
}

const def = (origin: string, extra: Record<string, unknown> = {}) => ({
	type: "api",
	base_url: `${origin}/api`,
	auth: { kind: "oauth2_code", authorize_url: `${origin}/authorize`, token_url: `${origin}/token`, client_id: "cid", scopes: ["read", "write"], authorize_params: { access_type: "offline" }, token_auth: "basic", ...extra },
	operations: { me: { method: "GET", path: "/me", read: true }, create: { method: "POST", path: "/issues", body: true } },
});

function make(p: Awaited<ReturnType<typeof provider>>, store: SecretStore = memoryStore({ "svc.client_secret": "client-secret-xyz" }), extra: Partial<ConstructorParameters<typeof Broker>[0]> = {}) {
	const clock = { t: Date.parse("2026-11-16T10:00:00Z") };
	const notices: [string, string][] = [];
	const logs: string[] = [];
	const lines: AuditLine[] = [];
	const broker = new Broker({ ownerId: "alex", ownerName: "Alex", config: connectionsOf({ svc: def(p.origin) }), store, audit: (l) => lines.push(l), log: (l) => logs.push(l), now: () => clock.t, notice: (text, id) => notices.push([id, text]), ...extra });
	return { broker, store, clock, notices, logs, lines };
}
const ctx = { persona: "dev", via: "tool" as const };
const consent = async (b: Broker, redirect = "http://127.0.0.1:7766/oauth/callback") => {
	const url = new URL(b.startConsent("svc", redirect));
	return { url, state: url.searchParams.get("state")! };
};

test("consent: the URL carries a random state, PKCE S256, the scopes and the definition's extra parameters; the code is exchanged with the verifier and the refresh token lands in the store", async () => {
	const p = await provider();
	const { broker, store } = make(p);
	const { url, state } = await consent(broker);
	assert.equal(url.origin + url.pathname, `${p.origin}/authorize`);
	assert.deepEqual([url.searchParams.get("response_type"), url.searchParams.get("client_id"), url.searchParams.get("redirect_uri"), url.searchParams.get("scope"), url.searchParams.get("access_type"), url.searchParams.get("code_challenge_method")], ["code", "cid", "http://127.0.0.1:7766/oauth/callback", "read write", "offline", "S256"]);
	assert.match(state, /^[0-9a-f]{64}$/);
	assert.notEqual(state, (await consent(broker)).state, "never the same twice");
	assert.equal(await broker.finishConsent(state, "the-code"), "svc");
	const t = p.tokenReqs[0];
	assert.deepEqual([t.form.get("grant_type"), t.form.get("code"), t.form.get("redirect_uri")], ["authorization_code", "the-code", "http://127.0.0.1:7766/oauth/callback"]);
	assert.equal(createHash("sha256").update(t.form.get("code_verifier")!).digest("base64url"), url.searchParams.get("code_challenge"), "the verifier is the one the challenge came from");
	assert.equal(t.headers.authorization, `Basic ${Buffer.from("cid:client-secret-xyz").toString("base64")}`);
	assert.equal(await store.get("svc", "refresh_token"), "refresh-0-0123456789");
	// The access token from the exchange serves the first call: no second token request.
	const r = await broker.callApi("svc", "me", {}, ctx);
	assert.equal(r.isError, false, r.text);
	assert.equal(p.apiAuth[0], "Bearer access-1-0123456789");
	assert.equal(p.tokenReqs.length, 1);
	assert.doesNotMatch(r.text, /access-1/, "redacted");
	assert.deepEqual(await broker.status("svc"), { name: "svc", slots: [{ slot: "client_secret", set: true }, { slot: "refresh_token", set: true }], connected: true, needs_consent: false });
});

test("a state that is unknown, reused or expired exchanges nothing and stores nothing", async () => {
	const p = await provider();
	const { broker, store, clock } = make(p);
	await assert.rejects(broker.finishConsent("0".repeat(64), "c"), /not one that is waiting/);
	const a = await consent(broker);
	await broker.finishConsent(a.state, "c");
	const sent = p.tokenReqs.length;
	await store.delete("svc", "refresh_token");
	await assert.rejects(broker.finishConsent(a.state, "c"), /not one that is waiting/, "single use");
	const b = await consent(broker);
	clock.t += 11 * 60_000;
	await assert.rejects(broker.finishConsent(b.state, "c"), /not one that is waiting/, "ten minutes");
	assert.equal(p.tokenReqs.length, sent, "no request to the provider for either");
	assert.equal(await store.has("svc", "refresh_token"), false);
});

test("only a finished sign-in's ok line says action connect; a token refresh writes the same line without it", async () => {
	const p = await provider();
	const { broker, clock, lines } = make(p);
	await broker.finishConsent((await consent(broker)).state, "c");
	assert.deepEqual(lines.filter((l) => l.via === "oauth" && l.ok).map((l) => l.action), ["connect"]);
	clock.t += 2 * 3600_000;
	assert.equal((await broker.callApi("svc", "me", {}, ctx)).isError, false);
	const oauth = lines.filter((l) => l.via === "oauth" && l.ok);
	assert.equal(oauth.length, 2, "the refresh wrote an ok oauth line");
	assert.equal(oauth[1].action, undefined);
});

test("a rotated refresh token is stored before the new access token is used; two calls at once make one refresh", async () => {
	const p = await provider();
	const events: string[] = [];
	const inner = memoryStore({ "svc.client_secret": "client-secret-xyz" });
	const store: SecretStore = { ...inner, set: async (c, s, v) => (events.push(`store:${s}`), p.events.push(`store:${s}`), inner.set(c, s, v)) };
	const { broker, clock } = make(p, store);
	await broker.finishConsent((await consent(broker)).state, "c");
	p.events.length = 0;
	clock.t += 2 * 3600_000;
	p.delay = 50;
	const [a, b] = await Promise.all([broker.callApi("svc", "me", {}, ctx), broker.callApi("svc", "me", {}, ctx)]);
	assert.equal(a.isError || b.isError, false);
	assert.deepEqual(p.events.filter((e) => e !== "api"), ["token:refresh_token", "store:refresh_token"], "one refresh, the new refresh token stored");
	assert.ok(p.events.indexOf("store:refresh_token") < p.events.indexOf("api"), "stored before the call that uses the new access token");
	assert.equal(await inner.get("svc", "refresh_token"), "refresh-1-0123456789");
	assert.equal(p.tokenReqs.at(-1)!.form.get("refresh_token"), "refresh-0-0123456789");
	// The next refresh presents the rotated one.
	clock.t += 2 * 3600_000;
	await broker.callApi("svc", "me", {}, ctx);
	assert.equal(p.tokenReqs.at(-1)!.form.get("refresh_token"), "refresh-1-0123456789");
	assert.match(JSON.stringify(broker.redact("svc", "x refresh-2-0123456789 y")), /\[secret svc\]/, "the newest refresh token is redacted too");
	assert.equal(broker.redact("svc", "old=refresh-0-0123456789 mid=refresh-1-0123456789"), "old=[secret svc] mid=[secret svc]", "a superseded refresh token is still masked");
});

test("a rotated token the Keychain refuses is an ERROR and one notice, and the runtime goes on with it in memory", async () => {
	const p = await provider();
	const inner = memoryStore({ "svc.client_secret": "client-secret-xyz" });
	let failing = false;
	const store: SecretStore = { ...inner, set: async (c, s, v) => (failing ? Promise.reject(new Error("the login Keychain is locked")) : inner.set(c, s, v)) };
	const { broker, clock, notices, logs } = make(p, store);
	await broker.finishConsent((await consent(broker)).state, "c");
	failing = true;
	clock.t += 2 * 3600_000;
	assert.equal((await broker.callApi("svc", "me", {}, ctx)).isError, false);
	assert.ok(logs.some((l) => /ERROR connection svc: the rotated refresh token could not be stored: the login Keychain is locked/.test(l)));
	assert.equal(notices.length, 1);
	clock.t += 2 * 3600_000;
	await broker.callApi("svc", "me", {}, ctx);
	assert.equal(p.tokenReqs.at(-1)!.form.get("refresh_token"), "refresh-1-0123456789", "the in-memory one is presented");
	assert.equal(notices.length, 1, "one notice for the day");
	assert.equal(await inner.get("svc", "refresh_token"), "refresh-0-0123456789", "the old one is what the Keychain still holds");
});

test("invalid_grant puts the connection in needs_consent: calls say reconnect, one notice a day, no more requests; consent clears it", async () => {
	const p = await provider();
	const { broker, clock, notices } = make(p);
	await broker.finishConsent((await consent(broker)).state, "c");
	clock.t += 2 * 3600_000;
	p.invalid = true;
	const first = await broker.callApi("svc", "me", {}, ctx);
	assert.equal(first.isError, true);
	assert.match(first.text, /Alex must reconnect it on the Setup page/);
	assert.doesNotMatch(first.text, /ATTACKER-WORDS/, "the provider's own text is never passed on");
	const sent = p.tokenReqs.length;
	const second = await broker.callApi("svc", "me", {}, ctx);
	assert.match(second.text, /Alex must reconnect it/);
	assert.equal(p.tokenReqs.length, sent, "refused connections are not asked again");
	assert.equal(notices.length, 1);
	assert.match(notices[0][0], /^conn-svc-\d{4}-\d\d-\d\d$/);
	assert.equal((await broker.status("svc")).needs_consent, true);
	p.invalid = false;
	await broker.finishConsent((await consent(broker)).state, "c2");
	assert.equal((await broker.status("svc")).needs_consent, false);
	assert.equal((await broker.callApi("svc", "me", {}, ctx)).isError, false);
	// The next day is another notice.
	clock.t += 2 * 3600_000;
	p.invalid = true;
	await broker.callApi("svc", "me", {}, ctx);
	clock.t += 24 * 3600_000;
	await broker.finishConsent((await consent(broker)).state, "c3");
	clock.t += 2 * 3600_000;
	await broker.callApi("svc", "me", {}, ctx);
	assert.equal(notices.length, 2);
});

async function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const port = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(port));
		});
	});
}

test("the web routes: Connect returns a URL, the callback is the one open route and answers a fixed page; a reused state and a provider error store nothing", async () => {
	const p = await provider();
	const store = memoryStore({ "svc.client_secret": "client-secret-xyz" });
	const house = makeHouse({ dev: persona("D.") });
	const { rt } = await openRuntime(house, [], { connections: { config: connectionsOf({ svc: def(p.origin), key: { type: "api", base_url: "https://api.example.com", auth: { kind: "bearer" }, operations: { x: { method: "GET", path: "/x", read: true } } } }), secrets: store } });
	const TOKEN = "t".repeat(64);
	const port = await freePort();
	const web = await listen({ ...rt.config, port }, TOKEN);
	web.attach(rt);
	const call = (route: string, init: RequestInit & { token?: string | null; host?: string } = {}) =>
		fetch(`http://127.0.0.1:${port}${route}`, { ...init, redirect: "manual", headers: { host: init.host ?? `127.0.0.1:${port}`, ...(init.token === null ? {} : { authorization: `Bearer ${init.token ?? TOKEN}` }), "content-type": "application/json" } });
	try {
		assert.equal((await call("/api/connections/svc/connect", { method: "POST", token: null })).status, 401);
		assert.equal((await call("/api/connections/key/connect", { method: "POST" })).status, 404, "a connection that asks for no consent");
		assert.equal((await call("/api/connections/nope/connect", { method: "POST" })).status, 404);
		const { url } = (await (await call("/api/connections/svc/connect", { method: "POST" })).json()) as { url: string };
		const u = new URL(url);
		assert.equal(u.searchParams.get("redirect_uri"), `http://127.0.0.1:${port}/oauth/callback`);
		const state = u.searchParams.get("state")!;
		// The callback needs no bearer token, but the Host check still holds.
		const evil = await new Promise<number>((resolve) => http.get({ host: "127.0.0.1", port, path: `/oauth/callback?code=c&state=${state}`, headers: { host: "evil.example:80" } }, (res) => (res.resume(), resolve(res.statusCode!))));
		assert.equal(evil, 403);
		const ok = await call(`/oauth/callback?code=the-code&state=${state}&error_description=%3Cscript%3E`, { token: null });
		assert.equal(ok.status, 200);
		assert.equal(await ok.text(), '<!doctype html><meta charset="utf-8"><title>Connection</title><p>Connected svc. You can close this tab.</p>');
		assert.deepEqual([ok.headers.get("cache-control"), ok.headers.get("referrer-policy"), ok.headers.get("content-security-policy")], ["no-store", "no-referrer", "default-src 'none'"]);
		assert.equal(await store.get("svc", "refresh_token"), "refresh-0-0123456789");
		const again = await call(`/oauth/callback?code=the-code&state=${state}`, { token: null });
		assert.equal(again.status, 400);
		assert.match(await again.text(), /expired or was already used/);
		const denied = await call("/oauth/callback?error=access_denied&error_description=EVIL-WORDS", { token: null });
		assert.equal(denied.status, 400);
		const dtext = await denied.text();
		assert.match(dtext, /Access was denied/);
		assert.ok(!dtext.includes("EVIL-WORDS") && !dtext.includes("access_denied"), "nothing of the query is reflected");
		assert.equal((await call("/oauth/callback", { token: null })).status, 400);
		const list = (await (await call("/api/connections")).json()) as { connections: { name: string; connected?: boolean; slots: { slot: string; set: boolean }[] }[] };
		assert.deepEqual(list.connections.map((c) => [c.name, c.connected ?? null]), [["svc", true], ["key", null]]);
		assert.ok(!JSON.stringify(list).includes("refresh-0"), "the status holds no value");
		assert.deepEqual(scanForSecrets([house.root], ["refresh-0-0123456789", "client-secret-xyz"]), []);
	} finally {
		await web.close();
		await rt.close();
	}
});

test("a provider that sends no refresh token, or refuses the code, leaves the connection unconnected and says why without its own words", async () => {
	const p = await provider();
	const { broker, store } = make(p);
	p.noRefresh = true;
	await assert.rejects(broker.finishConsent((await consent(broker)).state, "c"), /sent no refresh token/);
	assert.equal(await store.has("svc", "refresh_token"), false);
	const miss = await broker.callApi("svc", "me", {}, ctx);
	assert.match(miss.text, /is not connected: Alex must connect it on the Setup page/);
	assert.equal(miss.failed, true);
});

test("a refresh token deleted or set while running is honoured: absent means revoked and is never written back, a newer one is used, an unreadable Keychain is neither", async () => {
	const p = await provider();
	const inner = memoryStore({ "svc.client_secret": "client-secret-xyz" });
	let locked = false;
	const store: SecretStore = { ...inner, get: async (c, s) => (locked && s === "refresh_token" ? Promise.reject(new Error("the login Keychain is locked")) : inner.get(c, s)) };
	const { broker, clock } = make(p, store);
	await broker.finishConsent((await consent(broker)).state, "c");
	// Alex runs `connection set` with a newer token: the next refresh presents it.
	await inner.set("svc", "refresh_token", "refresh-set-by-alex-01");
	clock.t += 2 * 3600_000;
	assert.equal((await broker.callApi("svc", "me", {}, ctx)).isError, false);
	assert.equal(p.tokenReqs.at(-1)!.form.get("refresh_token"), "refresh-set-by-alex-01");
	assert.equal(await inner.get("svc", "refresh_token"), "refresh-1-0123456789", "the rotation is stored as before");
	// A locked Keychain is not a revocation: the token held in memory is used and nothing flips.
	locked = true;
	clock.t += 2 * 3600_000;
	assert.equal((await broker.callApi("svc", "me", {}, ctx)).isError, false);
	assert.equal(p.tokenReqs.at(-1)!.form.get("refresh_token"), "refresh-1-0123456789");
	assert.equal((await broker.status("svc")).needs_consent, false);
	locked = false;
	// `connection delete svc refresh_token`: the next refresh asks the provider nothing and writes nothing back.
	const stored = await inner.get("svc", "refresh_token");
	await inner.delete("svc", "refresh_token");
	const asked = p.tokenReqs.length;
	clock.t += 2 * 3600_000;
	const r = await broker.callApi("svc", "me", {}, ctx);
	assert.equal(r.isError, true);
	assert.match(r.text, /Alex must (re)?connect/);
	assert.equal(p.tokenReqs.length, asked, "no refresh with a token Alex deleted");
	assert.equal(await inner.get("svc", "refresh_token"), undefined, `the deleted ${stored} is not written back`);
	assert.equal((await broker.status("svc")).needs_consent, true);
	assert.equal(broker.redact("svc", `x ${stored} y`), "x [secret svc] y", "a deleted token is still redacted");
});

test("a rotation the Keychain refused keeps the only valid token: an absent item then is not a revocation", async () => {
	const p = await provider();
	const inner = memoryStore({ "svc.client_secret": "client-secret-xyz" });
	let failing = false;
	const store: SecretStore = { ...inner, set: async (c, s, v) => (failing ? Promise.reject(new Error("the login Keychain is locked")) : inner.set(c, s, v)) };
	const { broker, clock } = make(p, store);
	await broker.finishConsent((await consent(broker)).state, "c");
	failing = true;
	clock.t += 2 * 3600_000;
	assert.equal((await broker.callApi("svc", "me", {}, ctx)).isError, false);
	await inner.delete("svc", "refresh_token");
	clock.t += 2 * 3600_000;
	assert.equal((await broker.callApi("svc", "me", {}, ctx)).isError, false);
	assert.equal(p.tokenReqs.at(-1)!.form.get("refresh_token"), "refresh-1-0123456789", "the unsaved rotation is presented");
	assert.equal((await broker.status("svc")).needs_consent, false);
});

test("oauth: a 403 is not an expired token: one request, no refresh, no rotation; a 401 refreshes once per failed token, however many calls fail at once", async () => {
	const p = await provider();
	const { broker, store, clock } = make(p);
	await broker.finishConsent((await consent(broker)).state, "c");
	await broker.callApi("svc", "create", { body: { t: 1 } }, ctx);
	const tokens = p.tokenReqs.length;
	const posts = p.apiAuth.length;
	const kept = await store.get("svc", "refresh_token");
	p.apiStatus = () => 403;
	const r = await broker.callApi("svc", "create", { body: { t: 1 } }, ctx);
	assert.equal(r.status, 403);
	assert.equal(p.apiAuth.length - posts, 1, "exactly one POST");
	assert.equal(p.tokenReqs.length, tokens, "no refresh");
	assert.equal(await store.get("svc", "refresh_token"), kept, "no rotation");
	// A 401 on a token the provider no longer accepts: the whole burst costs one refresh.
	p.apiStatus = (auth) => (auth === `Bearer access-${p.access}-0123456789` ? 200 : 401);
	p.access += 1; // the token the broker holds is now stale
	p.apiDelay = 20;
	const before = p.tokenReqs.length;
	const rs = await Promise.all(Array.from({ length: 5 }, (_, i) => new Promise((r) => setTimeout(r, i * 15)).then(() => broker.callApi("svc", "me", {}, ctx))));
	assert.deepEqual(rs.map((x) => x.status), [200, 200, 200, 200, 200]);
	assert.equal(p.tokenReqs.length - before, 1, "one refresh for the burst");
	clock.t += 1;
});

test("oauth over MCP: fetchFor refreshes on a 401 only, and a 403 passes through untouched", async () => {
	const p = await provider();
	const o = def(p.origin).auth;
	const store = memoryStore({ "svc.client_secret": "client-secret-xyz", "m.refresh_token": "refresh-0-0123456789", "m.client_secret": "client-secret-xyz" });
	const broker = new Broker({ ownerId: "alex", ownerName: "Alex", config: connectionsOf({ m: { type: "mcp", url: `${p.origin}/mcp`, auth: o, reads: [] } }), store, audit: () => {} });
	const f = broker.fetchFor("m");
	assert.equal((await f(`${p.origin}/mcp`, { method: "POST", body: "{}" })).status, 200);
	const tokens = p.tokenReqs.length;
	p.apiStatus = () => 403;
	const n = p.apiAuth.length;
	assert.equal((await f(`${p.origin}/mcp`, { method: "POST", body: "{}" })).status, 403);
	assert.equal(p.apiAuth.length - n, 1, "one request");
	assert.equal(p.tokenReqs.length, tokens, "no refresh on a 403");
	p.apiStatus = (auth) => (auth.includes("access-1-") ? 401 : 200);
	assert.equal((await f(`${p.origin}/mcp`, { method: "POST", body: "{}" })).status, 200, "a 401 refreshes and retries");
	assert.equal(p.tokenReqs.length - tokens, 1);
});

test("the callback page names the next step for each way consent fails, in fixed sentences with nothing of the provider's", async () => {
	const p = await provider();
	const store = memoryStore({ "svc.client_secret": "client-secret-xyz" });
	const house = makeHouse({ dev: persona("D.") });
	const { rt } = await openRuntime(house, [], { connections: { config: connectionsOf({ svc: def(p.origin) }), secrets: store } });
	const port = await freePort();
	const web = await listen({ ...rt.config, port }, "t".repeat(64));
	web.attach(rt);
	const start = async () => new URL(((await (await fetch(`http://127.0.0.1:${port}/api/connections/svc/connect`, { method: "POST", headers: { authorization: `Bearer ${"t".repeat(64)}` } })).json()) as { url: string }).url).searchParams.get("state")!;
	const back = async (query: string) => {
		const r = await fetch(`http://127.0.0.1:${port}/oauth/callback?${query}`);
		return { status: r.status, text: (await r.text()).replace(/^.*<p>|<\/p>$/g, "") };
	};
	try {
		const none = await back("code=c&state=" + "0".repeat(64));
		assert.equal(none.status, 400);
		assert.match(none.text, /expired or was already used.*press Connect on the Apps page again/i);
		p.noRefresh = true;
		const noRefresh = await back(`code=c&state=${await start()}`);
		assert.match(noRefresh.text, /sent no refresh token.*offline access/);
		p.noRefresh = false;
		p.codeError = "invalid_client";
		const refused = await back(`code=c&state=${await start()}`);
		assert.match(refused.text, /did not accept the sign-in.*Connect on the Apps page.*client id or secret may be wrong/);
		p.codeError = "";
		const prov = await back("error=server_error&error_description=PROVIDER-WORDS");
		assert.match(prov.text, /provider refused the sign-in/);
		await store.delete("svc", "client_secret");
		const missing = await back(`code=c&state=${await start()}`);
		assert.equal(missing.status, 400);
		assert.match(missing.text, /Set the client secret on the Apps page, then press Connect there/);
		assert.doesNotMatch(missing.text, /node src|terminal|Studio/, "no command line in the callback text");
		for (const t of [none, noRefresh, refused, prov, missing]) assert.doesNotMatch(t.text, /PROVIDER-WORDS|invalid_client|server_error|client-secret-xyz/, "nothing of the provider or a secret");
		assert.equal(await store.has("svc", "refresh_token"), false);
	} finally {
		await web.close();
		await rt.close();
	}
});

test("forget: a changed client secret drops the cached token; a deleted refresh token leaves the connection not connected, with no token request", async () => {
	const p = await provider();
	const { broker, store } = make(p);
	await broker.finishConsent((await consent(broker)).state, "c");
	assert.equal((await broker.callApi("svc", "me", {}, ctx)).isError, false);
	assert.equal(p.tokenReqs.length, 1);
	await store.set("svc", "client_secret", "client-secret-NEW1");
	broker.forget("svc", "client_secret");
	assert.equal((await broker.callApi("svc", "me", {}, ctx)).isError, false);
	assert.equal(p.tokenReqs.length, 2, "a token was fetched afresh");
	assert.equal(p.tokenReqs[1].headers.authorization, `Basic ${Buffer.from("cid:client-secret-NEW1").toString("base64")}`);
	await store.delete("svc", "refresh_token");
	broker.forget("svc", "refresh_token");
	const r = await broker.callApi("svc", "me", {}, ctx);
	assert.equal(r.isError, true);
	assert.match(r.text, /not connected/);
	assert.equal(p.tokenReqs.length, 2, "no token request without a refresh token");
	const st = await broker.status("svc");
	assert.equal(st.connected, false);
	assert.equal(st.needs_consent, false);
});

test("forget: a refresh that is answered after the refresh token was deleted or replaced cannot write it back or cache its token", async () => {
	const p = await provider();
	const inner = memoryStore({ "svc.client_secret": "client-secret-xyz" });
	const writes: string[] = [];
	const store: SecretStore = { ...inner, set: async (c, s, v) => (writes.push(`${s}=${v}`), inner.set(c, s, v)) };
	const { broker, clock } = make(p, store);
	await broker.finishConsent((await consent(broker)).state, "c");
	writes.length = 0;
	clock.t += 2 * 3600_000;
	p.delay = 150;
	const inflight = broker.callApi("svc", "me", {}, ctx);
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(p.tokenReqs.at(-1)!.form.get("grant_type"), "refresh_token", "the refresh is on the wire");
	await store.delete("svc", "refresh_token");
	broker.forget("svc", "refresh_token");
	const r = await inflight;
	assert.equal(r.isError, true, "the call that was refreshing fails");
	assert.deepEqual(writes, [], "the rotated token is not written");
	assert.equal(await store.has("svc", "refresh_token"), false, "the deleted item stays deleted");
	p.delay = 0;
	const after = await broker.callApi("svc", "me", {}, ctx);
	assert.match(after.text, /not connected/);
	assert.equal(p.apiAuth.length, 0, "the stale token was never used");
});

test("forget: a client token fetched with the old client secret is not cached when the secret changed meanwhile", async () => {
	const p = await provider();
	const store = memoryStore({ "cl.client_secret": "client-secret-OLD1" });
	const lines: AuditLine[] = [];
	const config = connectionsOf({ cl: { type: "api", base_url: `${p.origin}/api`, auth: { kind: "oauth2_client", token_url: `${p.origin}/token`, client_id: "cid", scopes: [], token_auth: "basic" }, operations: { me: { method: "GET", path: "/me", read: true } } } });
	const broker = new Broker({ ownerId: "alex", ownerName: "Alex", config, store, audit: (l) => lines.push(l) });
	p.delay = 150;
	const inflight = broker.callApi("cl", "me", {}, ctx);
	await new Promise((r) => setTimeout(r, 40));
	await store.set("cl", "client_secret", "client-secret-NEW1");
	broker.forget("cl", "client_secret");
	assert.equal((await inflight).isError, true);
	assert.equal(p.apiAuth.length, 0, "the token made with the old secret was never used");
	p.delay = 0;
	assert.equal((await broker.callApi("cl", "me", {}, ctx)).isError, false);
	assert.equal(p.tokenReqs.at(-1)!.headers.authorization, `Basic ${Buffer.from("cid:client-secret-NEW1").toString("base64")}`);
});

test("forget: a client secret set while a refresh is in flight keeps the rotated refresh token and never marks the connection refused", async () => {
	const p = await provider();
	const { broker, store, clock } = make(p);
	await broker.finishConsent((await consent(broker)).state, "c");
	clock.t += 2 * 3600_000;
	p.delay = 150;
	const inflight = broker.callApi("svc", "me", {}, ctx);
	await new Promise((r) => setTimeout(r, 40));
	await store.set("svc", "client_secret", "client-secret-NEW1");
	broker.forget("svc", "client_secret");
	await inflight;
	assert.equal(await store.get("svc", "refresh_token"), "refresh-1-0123456789", "the rotated token the provider issued is kept");
	assert.equal(broker.needsConsent("svc"), false);
	p.delay = 0;
	const r = await broker.callApi("svc", "me", {}, ctx);
	assert.equal(r.isError, false, r.text);
	const last = p.tokenReqs.at(-1)!;
	assert.equal(last.form.get("refresh_token"), "refresh-1-0123456789");
	assert.equal(last.headers.authorization, `Basic ${Buffer.from("cid:client-secret-NEW1").toString("base64")}`);
});

test("forget: a client secret change does not start a second refresh beside the one in flight", async () => {
	const p = await provider();
	const { broker, store, clock } = make(p);
	await broker.finishConsent((await consent(broker)).state, "c");
	clock.t += 2 * 3600_000;
	p.delay = 150;
	const a = broker.callApi("svc", "me", {}, ctx);
	await new Promise((r) => setTimeout(r, 40));
	await store.set("svc", "client_secret", "client-secret-NEW1");
	broker.forget("svc", "client_secret");
	const b = broker.callApi("svc", "me", {}, ctx);
	await Promise.all([a, b]);
	assert.equal(p.tokenReqs.filter((t) => t.form.get("grant_type") === "refresh_token").length, 1, "one refresh token, spent once");
});

test("forget: a refresh-token read that is under way when the item is deleted does not bring the old token back", async () => {
	const p = await provider();
	const inner = memoryStore({ "svc.client_secret": "client-secret-xyz", "svc.refresh_token": "refresh-0-0123456789" });
	let slow = true;
	const store: SecretStore = { ...inner, get: async (c, s) => { const v = await inner.get(c, s); if (slow && s === "refresh_token") await new Promise((r) => setTimeout(r, 100)); return v; } };
	const { broker } = make(p, store);
	const first = broker.callApi("svc", "me", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	await inner.delete("svc", "refresh_token");
	broker.forget("svc", "refresh_token");
	await first;
	slow = false;
	const next = await broker.callApi("svc", "me", {}, ctx);
	assert.match(next.text, /not connected/);
	assert.equal(broker.needsConsent("svc"), false);
	assert.equal(p.tokenReqs.length, 0, "the deleted token was never sent");
});

test("forget: the undo of a refresh_token forget puts back what was held and the unsaved flag, and never overwrites a newer read", async () => {
	const p = await provider();
	const inner = memoryStore({ "svc.client_secret": "client-secret-xyz" });
	let refuse = false;
	const store: SecretStore = { ...inner, set: async (c, s, v) => { if (refuse && s === "refresh_token") throw new KeychainError("x", "failed"); return inner.set(c, s, v); } };
	const { broker, clock } = make(p, store);
	await broker.finishConsent((await consent(broker)).state, "c");
	clock.t += 2 * 3600_000;
	refuse = true;
	assert.equal((await broker.callApi("svc", "me", {}, ctx)).isError, false, "the rotation is refused by the Keychain, the token in memory serves");
	refuse = false;
	const undo = broker.forget("svc", "refresh_token");
	undo();
	clock.t += 2 * 3600_000;
	assert.equal((await broker.callApi("svc", "me", {}, ctx)).isError, false);
	assert.equal(p.tokenReqs.at(-1)!.form.get("refresh_token"), "refresh-1-0123456789", "the unsaved rotated token is the one used, not the Keychain's stale one");
});

test("a refresh_token set the Keychain refuses puts back the token held, unsaved flag included, for locked and failed; a timeout does not", async () => {
	const p = await provider();
	const inner = memoryStore({ "svc.client_secret": "client-secret-xyz" });
	let refuse: KeychainError["kind"] | undefined;
	let writes = 0;
	const store: SecretStore = { ...inner, set: async (c, s, v) => { if (s === "refresh_token" && refuse) { writes++; throw new KeychainError("x", refuse); } return inner.set(c, s, v); } };
	const house = makeHouse({ dev: persona("D.") });
	const { rt } = await openRuntime(house, [], { connections: { config: connectionsOf({ svc: def(p.origin) }), secrets: store } });
	const TOKEN = "t".repeat(64);
	const port = await freePort();
	const web = await listen({ ...rt.config, port }, TOKEN);
	web.attach(rt);
	const put = (value: string) => fetch(`http://127.0.0.1:${port}/api/connections/svc/secrets/refresh_token`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ value }) });
	const b = rt.broker;
	try {
		await b.finishConsent(new URL(b.startConsent("svc", `http://127.0.0.1:${port}/oauth/callback`)).searchParams.get("state")!, "c");
		// The first rotation is refused by the Keychain: the rotated token lives only in memory.
		const age = () => ((b as unknown as { tokens: Map<string, unknown> }).tokens.delete("svc"));
		refuse = "failed";
		age();
		assert.equal((await b.callApi("svc", "me", {}, ctx)).isError, false);
		assert.equal(await inner.get("svc", "refresh_token"), "refresh-0-0123456789", "the Keychain still holds the stale one");
		for (const kind of ["locked", "failed"] as const) {
			refuse = kind;
			const issued = `refresh-${p.refresh}-0123456789`;
			assert.notEqual((await put("refresh-9-0123456789")).status, 200);
			age();
			assert.equal((await b.callApi("svc", "me", {}, ctx)).isError, false, kind);
			assert.equal(p.tokenReqs.at(-1)!.form.get("refresh_token"), issued, `${kind}: the unsaved token is still the one used`);
		}
		refuse = "timeout";
		assert.equal((await put("refresh-9-0123456789")).status, 504);
		age();
		await b.callApi("svc", "me", {}, ctx);
		assert.equal(p.tokenReqs.at(-1)!.form.get("refresh_token"), "refresh-0-0123456789", "after a timeout the Keychain is asked, not the memory");
		assert.ok(writes >= 4);
	} finally {
		await web.close();
		await rt.close();
	}
});

test("Connect from another address: a loopback redirect says to use the browser on the computer bots runs on (409), a public redirect_uri works, and a finished consent announces itself", async () => {
	const p = await provider();
	const store = memoryStore({ "svc.client_secret": "client-secret-xyz", "pub.client_secret": "client-secret-xyz" });
	const house = makeHouse({ dev: persona("D.") });
	const config = connectionsOf({ svc: def(p.origin), pub: def(p.origin, { redirect_uri: "https://bots.test/oauth/callback" }) });
	const { rt } = await openRuntime(house, [], { connections: { config, secrets: store } });
	const events: { type: string; data: unknown }[] = [];
	rt.bus.subscribe((e) => events.push({ type: e.type, data: e.data }));
	const TOKEN = "t".repeat(64);
	const port = await freePort();
	const web = await listen({ ...rt.config, port, allowedHosts: [`bots.test:${port}`] }, TOKEN);
	web.attach(rt);
	// node:http, because fetch does not let a request choose its Host.
	const call = (route: string, host: string, extra: Record<string, string> = {}) =>
		new Promise<{ status: number; json(): Promise<any> }>((resolve, reject) => {
			const get = route.startsWith("/oauth");
			const req = http.request({ host: "127.0.0.1", port, path: route, method: get ? "GET" : "POST", headers: { host, authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...extra } }, (res) => {
				let text = "";
				res.on("data", (c) => (text += c));
				res.on("end", () => resolve({ status: res.statusCode!, json: async () => JSON.parse(text) }));
			});
			req.on("error", reject);
			req.end(get ? undefined : "{}");
		});
	try {
		const remote = await call("/api/connections/svc/connect", `bots.test:${port}`);
		assert.equal(remote.status, 409);
		const said = ((await remote.json()) as { error: string }).error;
		assert.match(said, /Connect from the computer bots runs on \(http:\/\/127\.0\.0\.1:\d+\/#\/settings\/apps\)/);
		assert.equal((await call("/api/connections/svc/connect", `127.0.0.1:${port}`, { "x-forwarded-for": "100.64.0.9" })).status, 409, "a proxy header makes it remote");
		// The owner's own device through Tailscale Serve: the sign-in comes back to the page's own https address, and the code is exchanged for it.
		const serve = { "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.64.0.9" };
		assert.equal((await call("/api/connections/svc/connect", `bots.test:${port}`, { ...serve, "tailscale-funnel-request": "?1" })).status, 409, "Funnel is not the owner's device");
		const tail = await call("/api/connections/svc/connect", `bots.test:${port}`, serve);
		assert.equal(tail.status, 200);
		const tailUrl = new URL(((await tail.json()) as { url: string }).url);
		assert.equal(tailUrl.searchParams.get("redirect_uri"), `https://bots.test:${port}/oauth/callback`);
		assert.equal((await call(`/oauth/callback?code=c&state=${tailUrl.searchParams.get("state")}`, `bots.test:${port}`)).status, 200, "the callback through Serve");
		assert.equal(p.tokenReqs.at(-1)!.form.get("redirect_uri"), `https://bots.test:${port}/oauth/callback`, "the token request names the same address");
		events.length = 0;
		const pub = await call("/api/connections/pub/connect", `bots.test:${port}`);
		assert.equal(pub.status, 200, "a redirect that names its own address works from anywhere");
		assert.equal(new URL(((await pub.json()) as { url: string }).url).searchParams.get("redirect_uri"), "https://bots.test/oauth/callback");
		const here = await call("/api/connections/svc/connect", `127.0.0.1:${port}`);
		assert.equal(here.status, 200);
		const state = new URL(((await here.json()) as { url: string }).url).searchParams.get("state")!;
		assert.deepEqual(events.filter((e) => e.type === "connection.changed"), []);
		assert.equal((await call(`/oauth/callback?code=c&state=${state}`, `127.0.0.1:${port}`)).status, 200);
		assert.deepEqual(events.filter((e) => e.type === "connection.changed").map((e) => e.data), [{ name: "svc", action: "connected" }]);
		await call(`/oauth/callback?code=c&state=${state}`, `127.0.0.1:${port}`);
		assert.equal(events.filter((e) => e.type === "connection.changed").length, 1, "a refused callback announces nothing");
	} finally {
		await web.close();
		await rt.close();
	}
});

test("Connect from the tailnet with a loopback redirect: the address the browser ended on, pasted back, finishes the sign-in once, and only from the owner's device", async () => {
	const p = await provider();
	const port = await freePort();
	const store = memoryStore({ "svc.client_secret": "client-secret-xyz" });
	const house = makeHouse({ dev: persona("D.") });
	const loop = `http://127.0.0.1:${port}/oauth/callback`;
	const { rt } = await openRuntime(house, [], { connections: { config: connectionsOf({ svc: def(p.origin, { redirect_uri: loop }) }), secrets: store } });
	const events: { type: string; data: unknown }[] = [];
	rt.bus.subscribe((e) => events.push({ type: e.type, data: e.data }));
	const TOKEN = "t".repeat(64);
	const web = await listen({ ...rt.config, port, allowedHosts: [`bots.test:${port}`] }, TOKEN);
	web.attach(rt);
	const serve = { "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.64.0.9" };
	const post = (route: string, body: unknown, extra: Record<string, string>) =>
		new Promise<{ status: number; json: any }>((resolve, reject) => {
			const req = http.request({ host: "127.0.0.1", port, path: route, method: "POST", headers: { host: `bots.test:${port}`, authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...extra } }, (res) => {
				let text = "";
				res.on("data", (c) => (text += c));
				res.on("end", () => resolve({ status: res.statusCode!, json: JSON.parse(text) }));
			});
			req.on("error", reject);
			req.end(JSON.stringify(body));
		});
	try {
		const start = await post("/api/connections/svc/connect", {}, serve);
		assert.equal(start.status, 200);
		assert.equal(start.json.paste, true);
		const url = new URL(start.json.url);
		assert.equal(url.searchParams.get("redirect_uri"), loop);
		const address = `${loop}?code=c&state=${url.searchParams.get("state")}`;
		assert.equal((await post("/api/connections/svc/finish", { address }, {})).status, 403, "not the owner's device");
		assert.equal((await post("/api/connections/svc/finish", { address: address.replace("127.0.0.1", "evil.test") }, serve)).status, 400, "only a loopback address");
		assert.equal((await post("/api/connections/svc/finish", { address: "not a url" }, serve)).status, 400);
		const done = await post("/api/connections/svc/finish", { address }, serve);
		assert.equal(done.status, 200, JSON.stringify(done.json));
		assert.deepEqual(done.json, { ok: true, name: "svc" });
		assert.equal(p.tokenReqs.at(-1)!.form.get("redirect_uri"), loop, "the code is exchanged for the address it was issued to");
		assert.deepEqual(events.filter((e) => e.type === "connection.changed").map((e) => e.data), [{ name: "svc", action: "connected" }]);
		const again = await post("/api/connections/svc/finish", { address }, serve);
		assert.equal(again.status, 400, "the state is single use");
		assert.equal(typeof again.json.error, "string");
	} finally {
		await web.close();
		await rt.close();
	}
});

/** The web server over a runtime on `store`, with the page's route for one slot of svc. */
async function page(p: Awaited<ReturnType<typeof provider>>, store: SecretStore) {
	const house = makeHouse({ dev: persona("D.") });
	const { rt } = await openRuntime(house, [], { connections: { config: connectionsOf({ svc: def(p.origin) }), secrets: store } });
	const TOKEN = "t".repeat(64);
	const port = await freePort();
	const web = await listen({ ...rt.config, port }, TOKEN);
	web.attach(rt);
	const change = (method: "POST" | "DELETE", slot: string, value = "refresh-ALEX-0123456789") =>
		fetch(`http://127.0.0.1:${port}/api/connections/svc/secrets/${slot}`, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify({ value }) } : {}) });
	const age = () => (rt.broker as unknown as { tokens: Map<string, unknown> }).tokens.delete("svc");
	return { rt, b: rt.broker, change, age, close: async () => (await web.close(), await rt.close()) };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a refresh_token deleted on the page is not written back by a refresh that began during the delete", async () => {
	const p = await provider();
	p.delay = 50;
	let deleting = false;
	const inner = memoryStore({ "svc.client_secret": "client-secret-xyz", "svc.refresh_token": "refresh-0-0123456789" });
	const store: SecretStore = { ...inner, set: async (c, s, v) => (await sleep(100), inner.set(c, s, v)), delete: async (c, s) => ((deleting = true), await sleep(120), inner.delete(c, s)) };
	const w = await page(p, store);
	try {
		const del = w.change("DELETE", "refresh_token");
		await until(() => deleting, 5000, "the delete to begin");
		const call = await w.b.callApi("svc", "me", {}, ctx); // a persona's call while the delete runs
		assert.equal(call.isError, true);
		assert.match(call.text, /being changed/);
		assert.equal(p.tokenReqs.length, 0, "no token request while the page changes the slot");
		assert.equal((await del).status, 200);
		await sleep(150);
		assert.equal(await inner.get("svc", "refresh_token"), undefined, "still deleted");
		assert.match((await w.b.callApi("svc", "me", {}, ctx)).text, /not connected/, "released: the connection is simply not connected");
	} finally {
		await w.close();
	}
});

test("the barrier of a refresh_token change is released on every path: a refused write, a throw that is not the Keychain's, and a timeout", async () => {
	const p = await provider();
	const inner = memoryStore({ "svc.client_secret": "client-secret-xyz", "svc.refresh_token": "refresh-0-0123456789" });
	let how: "locked" | "throw" | "timeout" | undefined;
	const store: SecretStore = {
		...inner,
		set: async (c, s, v) => {
			if (how === "throw") throw new TypeError("not a KeychainError");
			if (how) throw new KeychainError("x", how);
			return inner.set(c, s, v);
		},
	};
	const w = await page(p, store);
	try {
		for (const h of ["locked", "throw", "timeout"] as const) {
			how = h;
			assert.notEqual((await w.change("POST", "refresh_token")).status, 200, h);
			w.age();
			const r = await w.b.callApi("svc", "me", {}, ctx);
			assert.equal(r.isError, false, `${h}: ${r.text}`);
		}
	} finally {
		await w.close();
	}
});

test("a call during a refused refresh_token write cannot cost the only valid token: the undo still puts it back", async () => {
	const p = await provider();
	const inner = memoryStore({ "svc.client_secret": "client-secret-xyz", "svc.refresh_token": "refresh-0-0123456789" });
	let mode: "rotate-fail" | "page-fail" | undefined;
	const store: SecretStore = {
		...inner,
		set: async (c, s, v) => {
			if (s === "refresh_token" && mode === "rotate-fail") throw new KeychainError("x", "failed");
			if (s === "refresh_token" && mode === "page-fail") {
				await sleep(150);
				throw new KeychainError("x", "locked");
			}
			return inner.set(c, s, v);
		},
	};
	const w = await page(p, store);
	// The provider revokes a refresh token once it has been used.
	const used = new Set<string>();
	p.rotate = true;
	try {
		mode = "rotate-fail";
		assert.equal((await w.b.callApi("svc", "me", {}, ctx)).isError, false);
		used.add("refresh-0-0123456789");
		assert.equal(await inner.get("svc", "refresh_token"), "refresh-0-0123456789", "the Keychain holds the stale one");
		mode = "page-fail";
		const put = w.change("POST", "refresh_token");
		await sleep(40);
		w.age();
		await w.b.callApi("svc", "me", {}, ctx); // during the write: refused, reads nothing
		assert.equal((await put).status, 503);
		mode = undefined;
		w.age();
		const after = await w.b.callApi("svc", "me", {}, ctx);
		assert.equal(after.isError, false, after.text);
		assert.equal(w.b.needsConsent("svc"), false);
		assert.equal(p.tokenReqs.at(-1)!.form.get("refresh_token"), "refresh-1-0123456789", "the unsaved token, not the stale Keychain one");
	} finally {
		await w.close();
	}
});

test("a rotation write that fails after the page changed the refresh token leaves unsaved alone, so the Keychain's new token is used", async () => {
	const p = await provider();
	const inner = memoryStore({ "svc.client_secret": "client-secret-xyz", "svc.refresh_token": "refresh-0-0123456789" });
	let hang = true;
	let release: () => void = () => {};
	const store: SecretStore = {
		...inner,
		set: async (c, s, v) => {
			if (hang && s === "refresh_token" && v.startsWith("refresh-1")) {
				await new Promise<void>((r) => (release = r));
				throw new KeychainError("x", "locked");
			}
			return inner.set(c, s, v);
		},
	};
	const { broker, clock } = make(p, store);
	const first = broker.callApi("svc", "me", {}, ctx);
	await sleep(100);
	broker.forget("svc", "refresh_token");
	await inner.set("svc", "refresh_token", "refresh-ALEX-0123456789");
	broker.forget("svc", "refresh_token");
	release();
	await first;
	hang = false;
	clock.t += 2 * 3600_000;
	const r = await broker.callApi("svc", "me", {}, ctx);
	assert.equal(r.isError, false, r.text);
	assert.equal(p.tokenReqs.at(-1)!.form.get("refresh_token"), "refresh-ALEX-0123456789");
});

test("a refresh_token write that landed but was reported failed does not get the old token put back", async () => {
	const p = await provider();
	const inner = memoryStore({ "svc.client_secret": "client-secret-xyz", "svc.refresh_token": "refresh-0-0123456789" });
	let mode: "rotate-fail" | "landed" | undefined = "rotate-fail";
	const store: SecretStore = {
		...inner,
		set: async (c, s, v) => {
			if (s === "refresh_token" && mode === "rotate-fail") throw new KeychainError("x", "failed");
			await inner.set(c, s, v);
			if (s === "refresh_token" && mode === "landed") throw new KeychainError("x", "failed");
		},
	};
	const w = await page(p, store);
	try {
		assert.equal((await w.b.callApi("svc", "me", {}, ctx)).isError, false); // refresh-1 only in memory
		mode = "landed";
		assert.equal((await w.change("POST", "refresh_token")).status, 500);
		assert.equal(await inner.get("svc", "refresh_token"), "refresh-ALEX-0123456789");
		mode = undefined;
		w.age();
		const r = await w.b.callApi("svc", "me", {}, ctx);
		assert.equal(r.isError, false, r.text);
		assert.equal(p.tokenReqs.at(-1)!.form.get("refresh_token"), "refresh-ALEX-0123456789", "the Keychain's token, not the unsaved one");
	} finally {
		await w.close();
	}
});

test("remove: a consent exchange that finishes after the delete leaves no Keychain item; a pending sign-in is cancelled by quiesce", async () => {
	const p = await provider();
	const inner = memoryStore({ "svc.client_secret": "client-secret-xyz" });
	let hold: (() => void) | undefined;
	const store: SecretStore = { ...inner, set: async (c, s, v) => { if (s === "refresh_token") await new Promise<void>((r) => (hold = r)); return inner.set(c, s, v); } };
	const { broker } = make(p, store);
	// 1. The delete lands while the token endpoint is still answering: nothing is written.
	p.delay = 150;
	const a = await consent(broker);
	const slowToken = broker.finishConsent(a.state, "c1");
	await new Promise((r) => setTimeout(r, 40));
	broker.remove("svc");
	await assert.rejects(slowToken, /definition changed/);
	assert.equal(await inner.has("svc", "refresh_token"), false);
	// 2. The delete lands while the Keychain write is under way: what it wrote is deleted again.
	p.delay = 0;
	broker.add("svc", connectionsOf({ svc: def(p.origin) }).connections.get("svc")!);
	const b = await consent(broker);
	const writing = broker.finishConsent(b.state, "c2");
	await until(() => hold !== undefined);
	broker.remove("svc");
	hold!();
	await assert.rejects(writing, /definition changed/);
	assert.equal(await inner.has("svc", "refresh_token"), false, "no item survives the delete");
	// 3. quiesce cancels a pending sign-in.
	broker.add("svc", connectionsOf({ svc: def(p.origin) }).connections.get("svc")!);
	const c = await consent(broker);
	await broker.quiesce("svc");
	await assert.rejects(broker.finishConsent(c.state, "c3"), /not one that is waiting/);
});

for (const [ownerName, who] of [["Alex", "Alex"], ["Sam", "Sam"], ["the owner", "The owner"]] as const) {
	test(`a broker text names ${ownerName} where a sentence starts after its colon: ${who}`, async () => {
		const own = { ownerName, ownerId: ownerName === "Alex" ? "alex" : "owner" };
		// Refused by the provider, then asked again, then reconnect cleared.
		const p = await provider();
		const a = make(p, undefined, own);
		await a.broker.finishConsent((await consent(a.broker)).state, "c");
		a.clock.t += 2 * 3600_000;
		p.invalid = true;
		assert.match((await a.broker.callApi("svc", "me", {}, ctx)).text, new RegExp(`was refused: ${who} must reconnect it on the Setup page`));
		assert.match((await a.broker.callApi("svc", "me", {}, ctx)).text, new RegExp(`svc was refused: ${who} must reconnect it on the Setup page`));
		// The item deleted while running.
		const p2 = await provider();
		const inner = memoryStore({ "svc.client_secret": "client-secret-xyz" });
		const b = make(p2, inner, own);
		await b.broker.finishConsent((await consent(b.broker)).state, "c");
		await inner.delete("svc", "refresh_token");
		b.clock.t += 2 * 3600_000;
		assert.match((await b.broker.callApi("svc", "me", {}, ctx)).text, new RegExp(`svc was deleted: ${who} must reconnect it on the Setup page`));
		// Never connected.
		const p3 = await provider();
		const c = make(p3, undefined, own);
		assert.match((await c.broker.callApi("svc", "me", {}, ctx)).text, new RegExp(`svc is not connected: ${who} must connect it on the Setup page`));
		// No client secret: the exchange cannot be made.
		const p4 = await provider();
		const d = make(p4, memoryStore({}), own);
		await assert.rejects(d.broker.finishConsent((await consent(d.broker)).state, "c"), new RegExp(`svc has no client_secret: ${who} must run`));
	});
}
