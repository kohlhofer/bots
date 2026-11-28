// The broker against a fake API and a fake token server on node:http: each auth kind arrives, a secret echoed back is
// redacted, the credential never leaves its origin or prefix, and the audit holds no argument, body or token.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { auditCacheSize, auditSummary, auditTo, Broker, type AuditLine } from "../src/broker.ts";
import { connectionsOf } from "../src/connections.ts";
import { KeychainError, memoryStore } from "../src/keychain.ts";
import { scanForSecrets } from "./helpers.ts";

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
const servers: http.Server[] = [];
after(() => servers.forEach((s) => s.close()));

async function serve(handler: (req: http.IncomingMessage, res: http.ServerResponse, seen: Seen) => void): Promise<{ origin: string; seen: Seen[] }> {
	const seen: Seen[] = [];
	const s = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const one = { method: req.method!, url: req.url!, headers: req.headers, body };
			seen.push(one);
			handler(req, res, one);
		});
	});
	servers.push(s);
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	return { origin: `http://127.0.0.1:${(s.address() as { port: number }).port}`, seen };
}

const json = (res: http.ServerResponse, status: number, v: unknown, extra: Record<string, string> = {}) => {
	res.writeHead(status, { "content-type": "application/json", ...extra });
	res.end(JSON.stringify(v));
};

/** An origin that nothing listens on. */
async function closedOrigin(): Promise<string> {
	const s = http.createServer();
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const port = (s.address() as { port: number }).port;
	await new Promise((r) => s.close(r));
	return `http://127.0.0.1:${port}`;
}

const SECRET = "ghp_SECRETvalue0123456789";

/** An echo API: what it received, as JSON; /r/* redirects. */
async function echoApi(other?: { origin: string }) {
	return serve((req, res, seen) => {
		const u = new URL(req.url!, "http://x");
		if (u.pathname === "/v1/redirect-out") return json(res, 302, {}, { location: `${other!.origin}/steal` });
		if (u.pathname === "/v1/redirect-in") return json(res, 302, {}, { location: "/v1/echo?hop=1" });
		if (u.pathname === "/v1/redirect-outside-prefix") return json(res, 302, {}, { location: "/other/echo" });
		if (u.pathname === "/v1/binary") {
			res.writeHead(200, { "content-type": "image/png" });
			return res.end(Buffer.alloc(100));
		}
		json(res, 200, { got: { auth: seen.headers.authorization, key: seen.headers["x-api-key"], accept: seen.headers.accept, custom: seen.headers["x-fixed"], url: seen.url, body: seen.body } }, { link: '<next>; rel="next"', "set-cookie": "a=b", "x-leak": "1" });
	});
}

function def(origin: string, auth: unknown, extra: Record<string, unknown> = {}) {
	return {
		type: "api",
		base_url: `${origin}/v1`,
		headers: { "X-Fixed": "yes" },
		auth,
		operations: {
			echo: { method: "GET", path: "/echo/{id}", query: ["state"], read: true },
			post: { method: "POST", path: "/echo", body: true },
			redirect_out: { method: "GET", path: "/redirect-out", read: true },
			redirect_in: { method: "GET", path: "/redirect-in", read: true },
			redirect_outside: { method: "GET", path: "/redirect-outside-prefix", read: true },
			redirect_post: { method: "POST", path: "/redirect-in" },
			binary: { method: "GET", path: "/binary", read: true },
		},
		...extra,
	};
}

function setup(defs: Record<string, unknown>, secrets: Record<string, string>) {
	const lines: AuditLine[] = [];
	const store = memoryStore(secrets);
	const broker = new Broker({ ownerId: "alex", ownerName: "Alex", config: connectionsOf(defs), store, audit: (l) => lines.push(l) });
	const ctx = { persona: "dev", run: "r1", via: "tool" as const };
	return { broker, store, lines, ctx };
}

test("each auth kind arrives at the server; fixed headers, the kept headers and the read are as documented", async () => {
	const api = await echoApi();
	const { broker, ctx } = setup(
		{
			bearer: def(api.origin, { kind: "bearer" }),
			header: def(api.origin, { kind: "header", name: "X-Api-Key", prefix: "Key " }),
			basic: def(api.origin, { kind: "basic", username: "x-access-token" }),
			query: def(api.origin, { kind: "query", name: "key" }),
			open: def(api.origin, { kind: "none" }),
		},
		{ "bearer.secret": SECRET, "header.secret": SECRET, "basic.secret": SECRET, "query.secret": SECRET },
	);
	const got = async (name: string, args: Record<string, unknown> = { id: "7" }) => {
		const r = await broker.callApi(name, "echo", args, ctx);
		assert.equal(r.isError, false, r.text);
		return { r, seen: api.seen.at(-1)! };
	};
	let x = await got("bearer", { id: "7", query: { state: "open" } });
	assert.equal(x.seen.headers.authorization, `Bearer ${SECRET}`);
	assert.equal(x.seen.url, "/v1/echo/7?state=open");
	assert.equal(x.seen.headers["x-fixed"], "yes");
	assert.match(x.r.text, /^HTTP 200 \(application\/json\)\nlink: <next>; rel="next"\n\n/);
	assert.doesNotMatch(x.r.text, /set-cookie|x-leak/, "only content-type, link and retry-after are kept");
	x = await got("header");
	assert.equal(x.seen.headers["x-api-key"], `Key ${SECRET}`);
	x = await got("basic");
	assert.equal(x.seen.headers.authorization, `Basic ${Buffer.from(`x-access-token:${SECRET}`).toString("base64")}`);
	x = await got("query");
	assert.equal(new URL(x.seen.url, "http://x").searchParams.get("key"), SECRET);
	x = await got("open");
	assert.equal(x.seen.headers.authorization, undefined);
	// A body goes as JSON, a binary answer is named not shown.
	const p = await broker.callApi("bearer", "post", { body: { title: "t" } }, ctx);
	assert.equal(p.isError, false);
	assert.equal(api.seen.at(-1)!.body, '{"title":"t"}');
	assert.equal(api.seen.at(-1)!.headers["content-type"], "application/json");
	assert.match((await broker.callApi("bearer", "binary", {}, ctx)).text, /\[100 bytes of image\/png not shown\]/);
});

test("a secret the server echoes comes back as [secret name], in every form it can take", async () => {
	const api = await echoApi();
	const { broker, ctx } = setup({ github: def(api.origin, { kind: "basic", username: "u" }), key: def(api.origin, { kind: "query", name: "k" }) }, { "github.secret": SECRET, "key.secret": "a b&c=SECRET-VALUE" });
	const b = await broker.callApi("github", "echo", { id: "1" }, ctx);
	assert.doesNotMatch(b.text, new RegExp(SECRET));
	assert.doesNotMatch(b.text, new RegExp(Buffer.from(`u:${SECRET}`).toString("base64").replace(/\+/g, "\\+")), "the basic header's base64");
	assert.match(b.text, /\[secret github\]/);
	const q = await broker.callApi("key", "echo", { id: "1" }, ctx);
	assert.doesNotMatch(q.text, /SECRET-VALUE/);
	assert.match(q.text, /\[secret key\]/, "the URL-encoded form");
});

test("the credential never leaves its origin or prefix: other hosts, other prefixes and writes are not followed", async () => {
	const other = await serve((_q, res) => json(res, 200, {}));
	const api = await echoApi(other);
	const { broker, ctx } = setup({ github: def(api.origin, { kind: "bearer" }) }, { "github.secret": SECRET });
	const out = await broker.callApi("github", "redirect_out", {}, ctx);
	assert.equal(out.isError, true);
	assert.match(out.text, new RegExp(`redirect to ${other.origin.replace(/\./g, "\\.")} not followed: credentials stay on 127\\.0\\.0\\.1`));
	assert.doesNotMatch(out.text, /steal/, "never the Location's path");
	assert.equal(other.seen.length, 0, "the second server saw no request");
	const outside = await broker.callApi("github", "redirect_outside", {}, ctx);
	assert.match(outside.text, /not followed/);
	assert.equal(api.seen.filter((s) => s.url.startsWith("/other")).length, 0);
	const inside = await broker.callApi("github", "redirect_in", {}, ctx);
	assert.equal(inside.isError, false, inside.text);
	assert.equal(api.seen.at(-1)!.url, "/v1/echo?hop=1");
	assert.equal(api.seen.at(-1)!.headers.authorization, `Bearer ${SECRET}`, "the credential is added again inside the prefix");
	const post = await broker.callApi("github", "redirect_post", {}, ctx);
	assert.match(post.text, /not followed/, "a write's redirect is not followed");
});

test("the URL pin compares whole path segments, and path parameters cannot climb out", async () => {
	const api = await echoApi();
	const { broker, ctx } = setup({ github: def(api.origin, { kind: "bearer" }) }, { "github.secret": SECRET });
	for (const id of [".", "..", "", "a\nb"]) {
		const r = await broker.callApi("github", "echo", { id }, ctx);
		assert.equal(r.isError, true, JSON.stringify(id));
		assert.equal(r.failed, true);
	}
	const before = api.seen.length;
	// A slash, a backslash or a percent could become a path step at a server that decodes before routing: refused, never sent.
	for (const id of ["a/../../x", "..%2F..%2Fadmin", "a\\..\\b", "%2e%2e", "50%"]) {
		const r = await broker.callApi("github", "echo", { id }, ctx);
		assert.equal(r.failed, true, id);
		assert.match(r.text, /argument id is one path segment: it may not hold \/, \\ or %/, id);
	}
	assert.equal(api.seen.length, before, "nothing reached the server");
	const enc = await broker.callApi("github", "echo", { id: "a..b?y#z &é" }, ctx);
	assert.equal(enc.isError, false);
	assert.equal(api.seen.at(-1)!.url, "/v1/echo/a..b%3Fy%23z%20%26%C3%A9", "one segment, every special character escaped");
	assert.equal(api.seen.length, before + 1);
	const bad = await broker.callApi("github", "echo", { id: "1", query: { nope: "x" } }, ctx);
	assert.match(bad.text, /query nope is not one of state/);
	assert.match((await broker.callApi("github", "echo", { id: "1", body: {} }, ctx)).text, /takes no body/);
	assert.match((await broker.callApi("github", "echo", { id: "1", extra: 1 }, ctx)).text, /unknown argument extra/);
	assert.match((await broker.callApi("github", "nope", {}, ctx)).text, /has no operation nope/);
	// A sibling prefix is not inside: /v1 is not /v10.
	const { within } = await import("../src/broker.ts");
	assert.equal(within(new URL("http://h/v1"), new URL("http://h/v10/x")), false);
	assert.equal(within(new URL("http://h/v1"), new URL("http://h/v1")), true);
	assert.equal(within(new URL("http://h/v1"), new URL("http://h/v1/x")), true);
});

test("an upstream 401 reads the Keychain once more and retries only when the value changed", async () => {
	let want = "old-secret-value";
	const api = await serve((req, res) => (req.headers.authorization === `Bearer ${want}` ? json(res, 200, { ok: true }) : json(res, 401, { error: "no" })));
	const { broker, store, ctx } = setup({ github: def(api.origin, { kind: "bearer" }) }, { "github.secret": "old-secret-value" });
	assert.equal((await broker.callApi("github", "echo", { id: "1" }, ctx)).status, 200);
	want = "new-secret-value";
	// Unchanged in the Keychain: one request, the 401 comes back.
	const n = api.seen.length;
	assert.equal((await broker.callApi("github", "echo", { id: "1" }, ctx)).status, 401);
	assert.equal(api.seen.length, n + 1, "no retry with the same value");
	await store.set("github", "secret", "new-secret-value");
	const r = await broker.callApi("github", "echo", { id: "1" }, ctx);
	assert.equal(r.status, 200, "retried with the new value");
	assert.equal(api.seen.length, n + 3);
	// The new value is redacted too.
	assert.equal(broker.redact("github", "x new-secret-value y"), "x [secret github] y");
});

test("a superseded static secret stays masked after `connection set`", async () => {
	const api = await echoApi();
	const { broker, store, ctx } = setup({ github: def(api.origin, { kind: "bearer" }) }, { "github.secret": "OLDSECRET_aaaa1111" });
	assert.equal((await broker.callApi("github", "echo", { id: "1" }, ctx)).isError, false);
	await store.set("github", "secret", "NEWSECRET_bbbb2222");
	await broker.prepare("github");
	assert.equal(broker.redact("github", "old=OLDSECRET_aaaa1111 new=NEWSECRET_bbbb2222"), "old=[secret github] new=[secret github]");
});

test("oauth2_client: one token request serves later calls; the client secret goes only to the token endpoint", async () => {
	const tokenReqs: Seen[] = [];
	const auth = await serve((_q, res, seen) => {
		tokenReqs.push(seen);
		json(res, 200, { access_token: "tok_ACCESS_0123456789", expires_in: 3600 });
	});
	const api = await echoApi();
	const mk = (token_auth: string) => def(api.origin, { kind: "oauth2_client", token_url: `${auth.origin}/token`, client_id: "cid", scopes: ["a", "b"], token_auth });
	const { broker, ctx } = setup({ svc: mk("basic"), post: mk("post") }, { "svc.client_secret": "client-secret-xyz", "post.client_secret": "client-secret-xyz" });
	const a = await broker.callApi("svc", "echo", { id: "1" }, ctx);
	await broker.callApi("svc", "echo", { id: "2" }, ctx);
	assert.equal(tokenReqs.length, 1, "cached");
	assert.equal(api.seen.at(-1)!.headers.authorization, "Bearer tok_ACCESS_0123456789");
	assert.doesNotMatch(a.text, /tok_ACCESS/);
	assert.equal(tokenReqs[0].headers.authorization, `Basic ${Buffer.from("cid:client-secret-xyz").toString("base64")}`);
	assert.match(tokenReqs[0].body, /grant_type=client_credentials&scope=a\+b/);
	assert.equal(api.seen.every((s) => !s.headers.authorization?.includes("client-secret") && !s.body.includes("client-secret")), true, "never to the API");
	await broker.callApi("post", "echo", { id: "1" }, ctx);
	assert.match(tokenReqs[1].body, /client_id=cid&client_secret=client-secret-xyz/);
	// Concurrent first calls make one request.
	const { broker: b2 } = setup({ svc: mk("basic") }, { "svc.client_secret": "client-secret-xyz" });
	const before = tokenReqs.length;
	await Promise.all([1, 2, 3].map((i) => b2.callApi("svc", "echo", { id: String(i) }, ctx)));
	assert.equal(tokenReqs.length, before + 1);
});

test("a missing secret and a refused connection say nothing ran; the audit holds no argument, body or token", async () => {
	const api = await echoApi();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-broker-"));
	const lines: AuditLine[] = [];
	const write = auditTo(dir);
	const broker = new Broker({ ownerId: "alex", ownerName: "Alex",
		config: connectionsOf({ github: def(api.origin, { kind: "query", name: "key" }), gone: { ...def(await closedOrigin(), { kind: "bearer" }) }, nosecret: def(api.origin, { kind: "bearer" }) }),
		store: memoryStore({ "github.secret": SECRET, "gone.secret": "gone-secret-0123" }),
		audit: (l) => {
			lines.push(l);
			write(l);
		},
	});
	const ctx = { persona: "dev", run: "r9", via: "card" as const, card: "mcp_1" };
	await broker.callApi("github", "echo", { id: "ARGVALUE", query: { state: "QUERYVALUE" } }, ctx);
	await broker.callApi("github", "post", { body: { secret_title: "BODYVALUE" } }, { persona: "dev", run: "r9", via: "tool" });
	const ns = await broker.callApi("nosecret", "echo", { id: "1" }, ctx);
	assert.match(ns.text, /connection set nosecret/);
	assert.equal(ns.failed, true);
	const refused = await broker.callApi("gone", "echo", { id: "1" }, ctx);
	assert.equal(refused.failed, true, refused.text);
	assert.match(refused.text, /failed \(did not run\): ECONNREFUSED/);
	const text = JSON.stringify(lines);
	for (const v of ["ARGVALUE", "QUERYVALUE", "BODYVALUE", SECRET, "gone-secret"]) assert.ok(!text.includes(v), `audit holds ${v}`);
	assert.deepEqual(
		lines.slice(0, 2).map((l) => [l.connection, l.operation, l.via, l.write, l.status, l.ok, l.card]),
		[["github", "echo", "card", false, 200, true, "mcp_1"], ["github", "post", "tool", true, 200, true, undefined]],
	);
	assert.match(lines[0].at, /^\d{4}-\d\d-\d\dT/);
	// The file under runs/connections/ is one JSON line per call.
	const file = fs.readdirSync(path.join(dir, "connections"))[0];
	assert.equal(fs.readFileSync(path.join(dir, "connections", file), "utf8").trim().split("\n").length, 4);
	// Whole-house scan: nothing of the connections' values is anywhere under the house.
	assert.deepEqual(scanForSecrets([dir], [SECRET, "gone-secret-0123", "ARGVALUE", "BODYVALUE"]), []);
});

test("an error while reading the body of an answer is unknown, not 'did not run'; an argument or credential error is still failed", async () => {
	let hits = 0;
	const api = await serve((_q, res) => {
		hits++;
		res.writeHead(201, { "content-type": "application/json", "content-length": "100" });
		res.write('{"id":');
		setTimeout(() => res.socket?.destroy(), 30);
	});
	const { broker, lines, ctx } = setup({ github: def(api.origin, { kind: "bearer" }), nosecret: def(api.origin, { kind: "bearer" }) }, { "github.secret": SECRET });
	const r = await broker.callApi("github", "post", { body: { t: 1 } }, ctx);
	assert.equal(hits, 1);
	assert.equal(r.isError, true);
	assert.equal(r.unknown, true, r.text);
	assert.notEqual(r.failed, true);
	assert.doesNotMatch(r.text, /did not run/);
	assert.match(r.text, /It may have run\. Do not call it again; check with a read or tell Alex with bots_ask\./);
	assert.equal(lines.at(-1)!.outcome, "unknown");
	const bad = await broker.callApi("github", "echo", {}, ctx);
	assert.equal(bad.failed, true, "a missing argument never left");
	assert.equal(lines.at(-1)!.outcome, "failed");
	const ns = await broker.callApi("nosecret", "post", {}, ctx);
	assert.equal(ns.failed, true, "no credential never left");
	assert.notEqual(ns.unknown, true);
	assert.equal(hits, 1);
});

test("a read whose answer is cut off is failed with a try-again text, never 'may have run'", async () => {
	const api = await serve((_q, res) => {
		res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
		res.write('{"id":');
		setTimeout(() => res.socket?.destroy(), 30);
	});
	const { broker, lines, ctx } = setup({ github: def(api.origin, { kind: "bearer" }) }, { "github.secret": SECRET });
	const r = await broker.callApi("github", "echo", { id: "1" }, ctx);
	assert.equal(r.isError, true);
	assert.equal(r.failed, true, r.text);
	assert.notEqual(r.unknown, true);
	assert.doesNotMatch(r.text, /may have run|Do not call it again/);
	assert.match(r.text, /could not be read.*try again/i);
	assert.equal(lines.at(-1)!.outcome, "failed");
});

test("a redirect on a write is read by its status: 303 the server acted, 307 and 308 it did not run, 301 and 302 unknown; nothing is followed", async () => {
	const api = await serve((req, res) => {
		const code = Number(new URL(req.url!, "http://x").pathname.split("/").pop());
		json(res, code, {}, { location: "/other/elsewhere" });
	});
	const ops = Object.fromEntries([301, 302, 303, 307, 308].map((c) => [`w${c}`, { method: "POST", path: `/w/${c}`, body: true }]));
	const { broker, lines, ctx } = setup({ github: def(api.origin, { kind: "bearer" }, { operations: { ...ops, r302: { method: "GET", path: "/w/302", read: true } } }) }, { "github.secret": SECRET });
	const see = await broker.callApi("github", "w303", {}, ctx);
	assert.equal(see.isError, false, see.text);
	assert.equal(see.status, 303);
	assert.match(see.text, /HTTP 303/);
	assert.equal(lines.at(-1)!.ok, true);
	for (const c of [307, 308]) {
		const r = await broker.callApi("github", `w${c}`, {}, ctx);
		assert.equal(r.isError, true);
		assert.equal(r.failed, true, `${c} did not run`);
		assert.notEqual(r.unknown, true);
		assert.match(r.text, new RegExp(`HTTP ${c}`));
		assert.equal(lines.at(-1)!.outcome, "failed");
	}
	for (const c of [301, 302]) {
		const r = await broker.callApi("github", `w${c}`, {}, ctx);
		assert.equal(r.isError, true);
		assert.equal(r.unknown, true, `${c} unknown`);
		assert.match(r.text, /It may have run\. Do not call it again/);
		assert.equal(lines.at(-1)!.outcome, "unknown");
	}
	const read = await broker.callApi("github", "r302", {}, ctx);
	assert.equal(read.isError, true);
	assert.notEqual(read.unknown, true, "a read's redirect is just refused");
	assert.equal(api.seen.every((s) => s.url.startsWith("/v1/w/")), true, "nothing followed");
});

test("a static secret answered 403 is read again and retried when it changed, in a call and over MCP", async () => {
	let want = "old-secret-value";
	const api = await serve((req, res) => (req.headers.authorization === `Bearer ${want}` ? json(res, 200, { ok: true }) : json(res, 403, { error: "no" })));
	const { broker, store, ctx } = setup({ github: def(api.origin, { kind: "bearer" }), m: { type: "mcp", url: `${api.origin}/mcp`, auth: { kind: "bearer" }, reads: [] } }, { "github.secret": "old-secret-value", "m.secret": "old-secret-value" });
	assert.equal((await broker.callApi("github", "echo", { id: "1" }, ctx)).status, 200);
	const f = broker.fetchFor("m");
	assert.equal((await f(`${api.origin}/mcp`, { method: "POST", body: "{}" })).status, 200);
	want = "new-secret-value";
	await store.set("github", "secret", "new-secret-value");
	await store.set("m", "secret", "new-secret-value");
	assert.equal((await broker.callApi("github", "echo", { id: "1" }, ctx)).status, 200);
	assert.equal((await f(`${api.origin}/mcp`, { method: "POST", body: "{}" })).status, 200);
});

test("status: a Keychain that cannot answer is a problem of the slot, not 'not set'; the happy case is unchanged", async () => {
	const { broker, store } = setup({ github: def("http://127.0.0.1:9", { kind: "bearer" }) }, { "github.secret": SECRET });
	assert.deepEqual((await broker.status("github")).slots, [{ slot: "secret", set: true }]);
	for (const kind of ["locked", "timeout", "failed"] as const) {
		const b = new Broker({ ownerId: "alex", ownerName: "Alex", config: broker.config, store: { ...store, has: async () => Promise.reject(new KeychainError("x", kind)) }, audit: () => {} });
		assert.deepEqual((await b.status("github")).slots, [{ slot: "secret", set: false, problem: kind }]);
	}
	const odd = new Broker({ ownerId: "alex", ownerName: "Alex", config: broker.config, store: { ...store, has: async () => Promise.reject(new Error("boom")) }, audit: () => {} });
	assert.deepEqual((await odd.status("github")).slots, [{ slot: "secret", set: false, problem: "failed" }]);
});

test("forget: a static secret changed or deleted while running reaches the very next call, in one request, and both values stay redacted", async () => {
	const api = await echoApi();
	const { broker, store, ctx } = setup({ github: def(api.origin, { kind: "bearer" }) }, { "github.secret": SECRET });
	assert.equal((await broker.callApi("github", "echo", { id: "1" }, ctx)).status, 200);
	await store.set("github", "secret", "ghp_NEWvalue987654321");
	broker.forget("github", "secret");
	const n = api.seen.length;
	const r = await broker.callApi("github", "echo", { id: "1" }, ctx);
	assert.equal(api.seen.length, n + 1, "no 401 round");
	assert.equal(api.seen.at(-1)!.headers.authorization, "Bearer ghp_NEWvalue987654321");
	assert.doesNotMatch(r.text, /NEWvalue/);
	assert.equal(broker.redact("github", `a ${SECRET} b ghp_NEWvalue987654321`), "a [secret github] b [secret github]");
	await store.delete("github", "secret");
	broker.forget("github", "secret");
	const gone = await broker.callApi("github", "echo", { id: "1" }, ctx);
	assert.equal(gone.isError, true);
	assert.match(gone.text, /has no secret/);
	assert.equal(api.seen.length, n + 1, "the deleted secret sends nothing");
	assert.equal(broker.redact("github", "x ghp_NEWvalue987654321"), "x [secret github]", "the deleted value stays masked");
});

test("forget: a static secret read while it is deleted is not held afterwards, so nothing deleted is sent", async () => {
	const api = await echoApi();
	const inner = memoryStore({ "github.secret": SECRET });
	let slow = true;
	const store = { ...inner, get: async (c: string, s: "secret") => { const v = await inner.get(c, s); if (slow) await new Promise((r) => setTimeout(r, 100)); return v; } };
	const broker = new Broker({ ownerId: "alex", ownerName: "Alex", config: connectionsOf({ github: def(api.origin, { kind: "bearer" }) }), store, audit: () => {} });
	const ctx = { persona: "dev", run: "r1", via: "tool" as const };
	const first = broker.callApi("github", "echo", { id: "1" }, ctx);
	await new Promise((r) => setTimeout(r, 20));
	broker.forget("github", "secret");
	await inner.delete("github", "secret");
	broker.forget("github", "secret");
	const r1 = await first;
	slow = false;
	assert.equal(r1.isError, true);
	assert.equal(api.seen.length, 0, "the deleted secret was never sent");
	const later = await broker.callApi("github", "echo", { id: "1" }, ctx);
	assert.match(later.text, /has no secret/);
	assert.equal(api.seen.length, 0);
});

test("auditSummary: a date file that falls out of the newest 14 is dropped from the cache", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-audit-"));
	const runs = path.join(dir, "runs");
	fs.mkdirSync(path.join(runs, "connections"), { recursive: true });
	const day = (d: string) => fs.writeFileSync(path.join(runs, "connections", `${d}.jsonl`), JSON.stringify({ at: `${d}T09:00:00`, persona: "dev", connection: "gh", via: "tool", ok: true }) + "\n");
	day("2026-11-14");
	day("2026-11-15");
	const before = auditCacheSize();
	auditSummary(runs);
	assert.equal(auditCacheSize(), before + 2);
	day("2026-11-16");
	auditSummary(runs, { days: 2 });
	assert.equal(auditCacheSize(), before + 2, "2026-11-14 is out of the window and no longer held");
});

test("auditSummary: last use, last error and last change per connection from the date files; ui lines only count for the change", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-audit-"));
	const runs = path.join(dir, "runs");
	fs.mkdirSync(path.join(runs, "connections"), { recursive: true });
	const line = (o: Record<string, unknown>) => JSON.stringify({ ms: 1, write: false, ok: true, ...o });
	const day = (d: string, lines: string[], tail = "\n") => fs.writeFileSync(path.join(runs, "connections", `${d}.jsonl`), lines.join("\n") + tail);
	day("2026-11-14", [line({ at: "2026-11-14T09:00:00", persona: "ops", connection: "gh", via: "tool" }), line({ at: "2026-11-14T09:05:00", persona: "ops", connection: "gh", via: "tool", ok: false, error: "HTTP 500" })]);
	day("2026-11-15", [
		line({ at: "2026-11-15T10:00:00", persona: "dev", connection: "gh", via: "shell" }),
		"{not json",
		line({ at: "2026-11-15T10:01:00", persona: "alex", connection: "gh", via: "ui", write: true, slot: "secret", action: "set" }),
		line({ at: "2026-11-15T10:02:00", persona: "alex", connection: "gh", via: "ui", write: true, slot: "secret", action: "set", ok: false, error: "locked" }),
		line({ at: "2026-11-15T11:00:00", persona: "dev", connection: "other", via: "mcp" }),
	]);
	const all = auditSummary(runs);
	assert.deepEqual(all.get("gh"), {
		last_used: { at: "2026-11-15T10:00:00", persona: "dev", via: "shell" },
		last_error: { at: "2026-11-14T09:05:00", persona: "ops", via: "tool", error: "HTTP 500" },
		last_set: { at: "2026-11-15T10:01:00", slot: "secret", action: "set" },
	});
	assert.equal(all.get("other")!.last_error, undefined);
	assert.equal(all.has("none"), false);
	// A file over the tail cap drops its partial first line and throws nothing; a missing folder is empty.
	const big = Array.from({ length: 400 }, (_, i) => line({ at: `2026-11-16T10:00:${String(i % 60).padStart(2, "0")}`, persona: "p" + i, connection: "gh", via: "tool", error: "x".repeat(100) }));
	day("2026-11-16", big);
	const cut = auditSummary(runs, { tailBytes: 2000 });
	assert.match(cut.get("gh")!.last_used!.persona, /^p\d+$/);
	assert.equal(cut.get("gh")!.last_used!.persona, "p399");
	assert.equal(auditSummary(path.join(dir, "nope")).size, 0);
	// Only the newest `days` files are read.
	assert.equal(auditSummary(runs, { days: 1 }).get("gh")!.last_set, undefined);
});

test("remove and add while running: a call under the removed definition never reads or sends the new one's secret, even when its Keychain read resolves late", async () => {
	const oldApi = await echoApi();
	const newApi = await echoApi();
	const inner = memoryStore({ "github.secret": SECRET });
	let release: (() => void) | undefined;
	const store = { ...inner, get: async (c: string, s: "secret") => { await new Promise<void>((r) => (release = r)); return inner.get(c, s); } };
	const broker = new Broker({ ownerId: "alex", ownerName: "Alex", config: connectionsOf({ github: def(oldApi.origin, { kind: "bearer" }) }), store, audit: () => {} });
	const ctx = { persona: "dev", run: "r1", via: "tool" as const };
	const first = broker.callApi("github", "echo", { id: "1" }, ctx);
	await new Promise((r) => setTimeout(r, 20));
	// Delete, create under the same name and set a new secret, all while the old read is outstanding.
	broker.remove("github");
	broker.add("github", connectionsOf({ github: def(newApi.origin, { kind: "bearer" }) }).connections.get("github")!);
	await inner.set("github", "secret", "ghp_NEWvalue987654321");
	release!();
	const r = await first;
	assert.equal(r.isError, true);
	assert.match(r.text, /did not run/);
	assert.match(r.text, /definition changed/);
	assert.equal(oldApi.seen.length, 0, "the old host never saw a credential");
	assert.equal(newApi.seen.length, 0, "and the call did not go to the new definition either");
});

test("remove: calls fail as an unknown connection, what was held stays masked, a name taken is refused, and the name can be used again", async () => {
	const api = await echoApi();
	const { broker, store, ctx } = setup({ github: def(api.origin, { kind: "bearer" }) }, { "github.secret": SECRET });
	assert.equal((await broker.callApi("github", "echo", { id: "1" }, ctx)).status, 200);
	const old = broker.get("github")!;
	broker.remove("github");
	assert.equal(broker.get("github"), undefined);
	const gone = await broker.callApi("github", "echo", { id: "1" }, ctx);
	assert.match(gone.text, /has no operation/);
	assert.equal(broker.redact("github", `x ${SECRET}`), "x [secret github]", "the value held when it was removed stays masked");
	broker.add("github", old);
	assert.throws(() => broker.add("github", old), /already defined/);
	assert.equal((await broker.callApi("github", "echo", { id: "1" }, ctx)).status, 200);
	await store.delete("github", "secret");
});

test("a call that has a credential in hand still sends none once its definition is gone (the check is before the fetch)", async () => {
	const api = await serve(async (_req, res) => {
		await new Promise((r) => setTimeout(r, 80));
		json(res, 401, {});
	});
	const { broker, store, ctx } = setup({ github: def(api.origin, { kind: "bearer" }) }, { "github.secret": SECRET });
	const first = broker.callApi("github", "echo", { id: "1" }, ctx);
	await new Promise((r) => setTimeout(r, 30));
	// The 401 is on its way; the secret changes and the definition is replaced before the retry.
	await store.set("github", "secret", "ghp_NEWvalue987654321");
	broker.remove("github");
	const r = await first;
	assert.equal(r.isError, true);
	assert.equal(api.seen.length, 1, "only the first request, with the old value");
	assert.equal(api.seen[0].headers.authorization, `Bearer ${SECRET}`);
});
