// oauth2_code state: a finished sign-in moves the refresh token's generation like every other writer of it, respects the
// Settings page's barrier, caches its access token only once the refresh token is stored, and a refusal survives a restart
// on the Apps page through the audit.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import { after, test } from "node:test";
import { auditSummary, Broker, type AuditLine } from "../src/broker.ts";
import { connectionsOf } from "../src/connections.ts";
import { KeychainError, memoryStore, type SecretStore } from "../src/keychain.ts";
import { listen } from "../src/web.ts";
import { makeHouse, openRuntime, persona, until } from "./helpers.ts";

const servers: http.Server[] = [];
after(() => servers.forEach((s) => s.closeAllConnections() ?? s.close()));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A provider whose code and refresh grants answer after their own delays; every token it issues is recorded by grant. */
async function provider() {
	const p = {
		origin: "",
		grants: [] as string[],
		/** The refresh token each refresh grant presented. */
		presented: [] as string[],
		issued: [] as { grant: string; access: string; refresh?: string }[],
		apiAuth: [] as string[],
		codeDelay: 0,
		refreshDelay: 0,
		invalid: false,
		n: 0,
	};
	const s = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", async () => {
			if (req.url === "/token") {
				const form = new URLSearchParams(body);
				const grant = form.get("grant_type")!;
				p.grants.push(grant);
				if (grant === "refresh_token") p.presented.push(form.get("refresh_token")!);
				await sleep(grant === "authorization_code" ? p.codeDelay : p.refreshDelay);
				if (grant === "refresh_token" && p.invalid) {
					res.writeHead(400, { "content-type": "application/json" });
					return res.end(JSON.stringify({ error: "invalid_grant" }));
				}
				const n = ++p.n;
				const access = `access-${grant === "authorization_code" ? "CODE" : "REFRESH"}-${n}-0123456789`;
				const refresh = grant === "authorization_code" ? "refresh-CONSENT-0123456789" : `refresh-ROTATED-${n}-0123456789`;
				p.issued.push({ grant, access, refresh });
				res.writeHead(200, { "content-type": "application/json" });
				return res.end(JSON.stringify({ access_token: access, expires_in: 3600, refresh_token: refresh }));
			}
			p.apiAuth.push(String(req.headers.authorization));
			res.writeHead(200, { "content-type": "application/json" });
			res.end("{}");
		});
	});
	servers.push(s);
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	p.origin = `http://127.0.0.1:${(s.address() as { port: number }).port}`;
	return p;
}
type Provider = Awaited<ReturnType<typeof provider>>;

const def = (origin: string) => ({
	type: "api",
	base_url: `${origin}/api`,
	auth: { kind: "oauth2_code", authorize_url: `${origin}/authorize`, token_url: `${origin}/token`, client_id: "cid", scopes: ["read"], authorize_params: {}, token_auth: "basic" },
	operations: { me: { method: "GET", path: "/me", read: true } },
});
const ctx = { persona: "dev", via: "tool" as const };
const OLD = "refresh-OLD-0123456789";
const CONSENT = "refresh-CONSENT-0123456789";

/** A store over memory that records refresh-token writes, can make one wait (`hold`) and can refuse them (`refuse`). */
function storeOf(seed: Record<string, string>) {
	const inner = memoryStore({ "svc.client_secret": "client-secret-xyz", ...seed });
	const s = { inner, writes: [] as string[], refuse: undefined as KeychainError["kind"] | undefined, hold: undefined as string | undefined, release: undefined as (() => void) | undefined };
	const store: SecretStore = {
		...inner,
		set: async (c, slot, v) => {
			if (slot === "refresh_token") {
				s.writes.push(v);
				if (s.hold === v) await new Promise<void>((r) => (s.release = r));
				if (s.refuse) throw new KeychainError("refused", s.refuse);
			}
			return inner.set(c, slot, v);
		},
	};
	return { ...s, store, self: s };
}

function make(p: Provider, store: SecretStore) {
	const lines: AuditLine[] = [];
	const broker = new Broker({ ownerId: "alex", ownerName: "Alex", config: connectionsOf({ svc: def(p.origin) }), store, audit: (l) => lines.push(l) });
	return { broker, lines };
}
const stateOf = (b: Broker) => new URL(b.startConsent("svc", "http://127.0.0.1:7766/oauth/callback")).searchParams.get("state")!;
const reasonOf = async (p: Promise<unknown>) => {
	try {
		await p;
	} catch (err) {
		return (err as { reason?: string }).reason ?? "(none)";
	}
	return "(resolved)";
};

test("a consent that finishes while a refresh is on the wire wins: the refresh's rotated token and access token are discarded", async () => {
	const p = await provider();
	const s = storeOf({ "svc.refresh_token": OLD });
	const { broker } = make(p, s.store);
	p.refreshDelay = 200;
	const call = broker.callApi("svc", "me", {}, ctx);
	await until(() => p.grants.includes("refresh_token"));
	await broker.finishConsent(stateOf(broker), "c");
	await call;
	assert.equal(await s.inner.get("svc", "refresh_token"), CONSENT, "the Keychain holds the consent's refresh token");
	assert.deepEqual(s.writes, [CONSENT], "the refresh wrote no rotated token");
	const code = p.issued.find((i) => i.grant === "authorization_code")!;
	const tokens = p.grants.length;
	const next = await broker.callApi("svc", "me", {}, ctx);
	assert.equal(next.isError, false, next.text);
	assert.equal(p.apiAuth.at(-1), `Bearer ${code.access}`, "the consent's access token serves the next call");
	assert.equal(p.grants.length, tokens, "no further token request");
	assert.equal(broker.needsConsent("svc"), false);
});

test("a consent while the page is changing the refresh token exchanges nothing and writes nothing", async () => {
	const p = await provider();
	const s = storeOf({ "svc.refresh_token": OLD });
	const { broker } = make(p, s.store);
	const state = stateOf(broker);
	broker.forget("svc", "refresh_token", true);
	assert.equal(await reasonOf(broker.finishConsent(state, "c")), "changing");
	assert.deepEqual(p.grants, [], "the code was not spent");
	assert.deepEqual(s.writes, []);
	broker.settle("svc");
	assert.equal(await s.inner.get("svc", "refresh_token"), OLD);
});

test("a refresh token the page changes while the code is being exchanged is not overwritten by the consent", async () => {
	const p = await provider();
	const s = storeOf({ "svc.refresh_token": OLD });
	const { broker } = make(p, s.store);
	p.codeDelay = 150;
	const done = reasonOf(broker.finishConsent(stateOf(broker), "c"));
	await until(() => p.grants.includes("authorization_code"));
	// What secretChange does: forget with the barrier, write, forget, settle.
	broker.forget("svc", "refresh_token", true);
	await s.inner.set("svc", "refresh_token", "refresh-ALEX-0123456789");
	broker.forget("svc", "refresh_token");
	broker.settle("svc");
	assert.equal(await done, "changing");
	assert.equal(await s.inner.get("svc", "refresh_token"), "refresh-ALEX-0123456789", "the page's value stays");
	assert.deepEqual(s.writes, []);
	const r = await broker.callApi("svc", "me", {}, ctx);
	assert.equal(r.isError, false, r.text);
	assert.ok(!p.apiAuth.includes(`Bearer ${p.issued[0].access}`), "the consent's access token is never used");
});

test("while a consent writes, calls are told the token is being changed; a page change that lands then keeps its own barrier", async () => {
	const p = await provider();
	const s = storeOf({ "svc.refresh_token": OLD });
	const { broker } = make(p, s.store);
	s.self.hold = CONSENT;
	const done = reasonOf(broker.finishConsent(stateOf(broker), "c"));
	await until(() => s.self.release !== undefined);
	assert.match((await broker.callApi("svc", "me", {}, ctx)).text, /being changed/, "no refresh starts during the consent's write");
	broker.forget("svc", "refresh_token", true); // the page begins its change during the write
	s.self.release!();
	assert.equal(await done, "changing", "the consent does not count as connected over the page's change");
	assert.match((await broker.callApi("svc", "me", {}, ctx)).text, /being changed/, "the consent did not release the page's barrier");
	broker.settle("svc");
	const r = await broker.callApi("svc", "me", {}, ctx);
	assert.equal(r.isError, false, r.text);
	assert.ok(!p.apiAuth.includes(`Bearer ${p.issued[0].access}`), "the consent's access token was never cached");
});

test("a consent whose Keychain write is refused caches no access token and leaves the connection not connected", async () => {
	const p = await provider();
	const s = storeOf({});
	const { broker } = make(p, s.store);
	s.self.refuse = "locked";
	assert.equal(await reasonOf(broker.finishConsent(stateOf(broker), "c")), "store");
	const st = await broker.status("svc");
	assert.equal(st.connected, false);
	const r = await broker.callApi("svc", "me", {}, ctx);
	assert.match(r.text, /not connected/, "not being changed: the barrier is released");
	assert.deepEqual(p.apiAuth, [], "the consent's access token was never sent");
});

test("a refused consent write keeps an unsaved rotated token, the only valid one", async () => {
	const p = await provider();
	const s = storeOf({ "svc.refresh_token": OLD });
	const { broker } = make(p, s.store);
	s.self.refuse = "failed";
	assert.equal((await broker.callApi("svc", "me", {}, ctx)).isError, false, "the rotation is refused by the Keychain; the token in memory serves");
	const rotated = p.issued[0].refresh!;
	assert.equal(await reasonOf(broker.finishConsent(stateOf(broker), "c")), "store");
	s.self.refuse = undefined;
	(broker as unknown as { tokens: Map<string, unknown> }).tokens.delete("svc");
	assert.equal((await broker.callApi("svc", "me", {}, ctx)).isError, false);
	assert.deepEqual(p.presented, [OLD, rotated], "the next refresh presents the unsaved token, not the Keychain's stale one");
	assert.equal(await s.inner.get("svc", "refresh_token"), p.issued.at(-1)!.refresh);
});

test("a refusal answered while the page changes the refresh token, and read against the old one, marks nothing refused", async () => {
	const p = await provider();
	const inner = memoryStore({ "svc.client_secret": "client-secret-xyz", "svc.refresh_token": OLD });
	let reads = 0;
	let waiting: (() => void) | undefined;
	// The second refresh-token read (the invalid_grant retry's) answers with what it read, after a pause.
	const store: SecretStore = { ...inner, get: async (c, slot) => { const v = await inner.get(c, slot); if (slot === "refresh_token" && ++reads === 2) await new Promise<void>((r) => (waiting = r)); return v; } };
	const notices: string[] = [];
	const broker = new Broker({ ownerId: "alex", ownerName: "Alex", config: connectionsOf({ svc: def(p.origin) }), store, audit: () => {}, notice: (_t, id) => notices.push(id) });
	p.invalid = true;
	const call = broker.callApi("svc", "me", {}, ctx);
	await until(() => waiting !== undefined);
	broker.forget("svc", "refresh_token", true);
	await inner.set("svc", "refresh_token", "refresh-ALEX-0123456789");
	broker.forget("svc", "refresh_token");
	broker.settle("svc");
	waiting!();
	assert.match((await call).text, /changed while this was going on/);
	assert.equal(broker.needsConsent("svc"), false, "Alex's new token is not taken for refused");
	assert.deepEqual(notices, []);
});

test("the oauth line of a refusal says refused; auditSummary reports a refusal until a later ok token line, a connect or a refresh_token change", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-refused-"));
	const runs = path.join(dir, "runs");
	fs.mkdirSync(path.join(runs, "connections"), { recursive: true });
	const line = (o: Record<string, unknown>) => JSON.stringify({ ms: 1, write: false, ok: true, persona: "-", connection: "svc", via: "oauth", ...o });
	const write = (lines: string[]) => fs.writeFileSync(path.join(runs, "connections", "2026-11-20.jsonl"), lines.join("\n") + "\n");
	const refused = line({ at: "2026-11-20T10:00:00", ok: false, status: 400, error: "was refused", refused: true });
	write([line({ at: "2026-11-20T09:00:00" }), refused]);
	assert.equal(auditSummary(runs).get("svc")!.refused, true);
	write([refused, line({ at: "2026-11-20T10:05:00", ok: false, error: "could not get a token: the token endpoint answered 503" })]);
	assert.equal(auditSummary(runs).get("svc")!.refused, true, "a failure that is not a refusal says nothing about it");
	for (const later of [line({ at: "2026-11-20T11:00:00" }), line({ at: "2026-11-20T11:00:00", action: "connect" }), line({ at: "2026-11-20T11:00:00", via: "ui", persona: "alex", write: true, slot: "refresh_token", action: "set" }), line({ at: "2026-11-20T11:00:00", via: "ui", persona: "alex", write: true, action: "define" })]) {
		write([refused, later]);
		assert.equal(auditSummary(runs).get("svc")!.refused, undefined, later);
	}
	write([refused, line({ at: "2026-11-20T11:00:00", via: "ui", persona: "alex", write: true, slot: "client_secret", action: "set" })]);
	assert.equal(auditSummary(runs).get("svc")!.refused, true, "a client secret change does not clear it");
});

async function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const port = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(port));
		});
	});
}

/** The web server over a runtime on this house and store. */
async function page(p: Provider, house: ReturnType<typeof makeHouse>, store: SecretStore) {
	const { rt } = await openRuntime(house, [], { connections: { config: connectionsOf({ svc: def(p.origin) }), secrets: store } });
	const TOKEN = "t".repeat(64);
	const port = await freePort();
	const web = await listen({ ...rt.config, port }, TOKEN);
	web.attach(rt);
	const api = (route: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${route}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } });
	const row = async () => ((await (await api("/api/connections")).json()) as { connections: { name: string; status: string; connected?: boolean; needs_consent?: boolean }[] }).connections.find((c) => c.name === "svc")!;
	return { rt, b: rt.broker, api, row, close: async () => (await web.close(), await rt.close()) };
}

test("a connection its provider refused still reads as needing a reconnect after a restart, until a token is accepted", async () => {
	const p = await provider();
	const s = storeOf({ "svc.refresh_token": OLD });
	const house = makeHouse({ dev: persona("D.") });
	const one = await page(p, house, s.store);
	try {
		p.invalid = true;
		assert.match((await one.b.callApi("svc", "me", {}, ctx)).text, /reconnect/);
		assert.equal((await one.row()).status, "needs_reconnect");
	} finally {
		await one.close();
	}
	const two = await page(p, house, s.store);
	try {
		const row = await two.row();
		assert.equal(row.status, "needs_reconnect", "after the restart");
		assert.equal(row.needs_consent, true);
		assert.equal(row.connected, false);
		// Alex set a new token with the CLI while it was stopped: the next refresh is accepted and clears it.
		p.invalid = false;
		await s.inner.set("svc", "refresh_token", "refresh-CLI-0123456789");
		assert.equal((await two.b.callApi("svc", "me", {}, ctx)).isError, false);
		assert.equal((await two.row()).status, "ready");
	} finally {
		await two.close();
	}
});

test("the page refuses a refresh_token change while a consent writes, and a client_secret change does not release the consent's barrier", async () => {
	const p = await provider();
	const s = storeOf({ "svc.refresh_token": OLD });
	const w = await page(p, makeHouse({ dev: persona("D.") }), s.store);
	try {
		// A sign-in while the page holds the barrier: the fixed sentence, nothing exchanged.
		const early = new URL(w.b.startConsent("svc", "http://127.0.0.1:7766/oauth/callback")).searchParams.get("state")!;
		w.b.forget("svc", "refresh_token", true);
		const refused = await w.api(`/oauth/callback?code=c&state=${early}`);
		w.b.settle("svc");
		assert.equal(refused.status, 400);
		assert.match(await refused.text(), /being changed on the Apps page at the same time, so nothing was connected/);
		assert.deepEqual(p.grants, []);
		s.self.hold = CONSENT;
		const state = new URL(w.b.startConsent("svc", "http://127.0.0.1:7766/oauth/callback")).searchParams.get("state")!;
		const cb = w.api(`/oauth/callback?code=c&state=${state}`);
		await until(() => s.self.release !== undefined);
		assert.equal((await w.api("/api/connections/svc/secrets/refresh_token", { method: "POST", body: JSON.stringify({ value: "refresh-ALEX-0123456789" }) })).status, 429);
		assert.equal((await w.api("/api/connections/svc/secrets/client_secret", { method: "POST", body: JSON.stringify({ value: "client-secret-NEW" }) })).status, 200);
		assert.match((await w.b.callApi("svc", "me", {}, ctx)).text, /being changed/, "still barred: the client secret change did not settle it");
		s.self.release!();
		assert.equal((await cb).status, 200);
		assert.equal(await s.inner.get("svc", "refresh_token"), CONSENT);
		assert.equal((await w.row()).status, "ready");
	} finally {
		await w.close();
	}
});
