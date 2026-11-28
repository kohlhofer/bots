// The connection proxy without a sandbox: what a shell may reach, what is forwarded and stripped, a capability that
// ends with its command. The sandboxed end to end (a real git push) is in shell.test.ts.
import assert from "node:assert/strict";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { after, test } from "node:test";
import { Broker, type AuditLine } from "../src/broker.ts";
import { ConnectionProxy } from "../src/connection-proxy.ts";
import { connectionsOf, shellAllows, shellReach, type ApiConnection } from "../src/connections.ts";
import { memoryStore } from "../src/keychain.ts";
import { sleep } from "./helpers.ts";

const servers: http.Server[] = [];
const proxies: ConnectionProxy[] = [];
after(async () => {
	servers.forEach((s) => s.closeAllConnections() ?? s.close());
	for (const p of proxies) await p.close();
});

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer };
async function upstream(handler: (req: http.IncomingMessage, res: http.ServerResponse, seen: Seen) => void) {
	const seen: Seen[] = [];
	const s = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const one = { method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) };
			seen.push(one);
			handler(req, res, one);
		});
	});
	servers.push(s);
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	return { origin: `http://127.0.0.1:${(s.address() as { port: number }).port}`, seen };
}

const SECRET = "ghp_PROXYsecret0123456789";
const gitDef = (origin: string, shell: unknown = true) => ({
	type: "api",
	base_url: `${origin}/repo.git`,
	headers: { "X-Fixed": "yes" },
	auth: { kind: "basic", username: "x-access-token" },
	operations: { ping: { method: "GET", path: "/ping", read: true } },
	shell,
});

async function setup(defs: Record<string, unknown>, grant = Object.keys(defs)) {
	const lines: AuditLine[] = [];
	const broker = new Broker({ ownerId: "alex", ownerName: "Alex", config: connectionsOf(defs), store: memoryStore(Object.fromEntries(Object.keys(defs).map((n) => [`${n}.secret`, SECRET]))), audit: (l) => lines.push(l) });
	const proxy = new ConnectionProxy(broker);
	proxies.push(proxy);
	const host = await proxy.start();
	const cap = proxy.mint({ persona: "kb", connections: grant, run: "r1" });
	const call = (path: string, init: { method?: string; headers?: Record<string, string>; body?: string | Buffer; token?: string } = {}) =>
		new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
			const token = init.token ?? cap.token;
			// `path` as given: a URL string would be normalised before it left, which hides what the proxy must refuse.
			const req = http.request({ host: "127.0.0.1", port: Number(host.split(":")[1]), path, method: init.method ?? "GET", headers: { authorization: `Basic ${Buffer.from(`bots:${token}`).toString("base64")}`, ...init.headers } }, (res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
			});
			req.on("error", reject);
			req.end(init.body);
		});
	return { broker, proxy, host, cap, call, lines };
}

test("a request with no capability, a wrong one or a revoked one gets 401 and the challenge git answers; nothing is forwarded", async () => {
	const up = await upstream((_q, res) => res.end("x"));
	const { call, cap, host } = await setup({ kb: gitDef(up.origin) });
	const bare = await new Promise<number>((resolve) => http.get(`http://${host}/kb/info/refs`, (res) => (res.resume(), resolve(res.statusCode!))));
	assert.equal(bare, 401);
	const wrong = await call("/kb/info/refs", { token: "0".repeat(64) });
	assert.equal(wrong.status, 401);
	assert.match(String(wrong.headers["www-authenticate"]), /^Basic realm=/);
	assert.equal((await call("/kb/info/refs")).status, 200);
	cap.revoke();
	assert.equal((await call("/kb/info/refs")).status, 401, "revoked");
	assert.equal(up.seen.length, 1, "only the one valid request was forwarded");
});

test("what is forwarded: the credential of the connection and its fixed headers, only the allowed request headers; set-cookie and the rest of the response headers are dropped", async () => {
	const up = await upstream((_q, res) => {
		res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement", "set-cookie": "a=b", "x-leak": "1", "cache-control": "no-cache" });
		res.end("0000");
	});
	const { call, cap } = await setup({ kb: gitDef(up.origin) });
	const r = await call("/kb/info/refs?service=git-upload-pack", { headers: { cookie: "s=1", "proxy-authorization": "Basic eA==", "x-forwarded-for": "1.2.3.4", "git-protocol": "version=2", "user-agent": "git/2", accept: "*/*", "x-other": "y" } });
	assert.equal(r.status, 200);
	const [s] = up.seen;
	assert.deepEqual([s.method, s.url], ["GET", "/repo.git/info/refs?service=git-upload-pack"]);
	assert.equal(s.headers.authorization, `Basic ${Buffer.from(`x-access-token:${SECRET}`).toString("base64")}`, "the connection's credential, not the capability");
	assert.ok(!JSON.stringify(s.headers).includes(cap.token));
	assert.equal(s.headers["x-fixed"], "yes");
	assert.equal(s.headers["git-protocol"], "version=2");
	for (const h of ["cookie", "proxy-authorization", "x-forwarded-for", "x-other"]) assert.equal(s.headers[h], undefined, h);
	assert.equal(r.headers["set-cookie"], undefined);
	assert.equal(r.headers["x-leak"], undefined);
	assert.equal(r.headers["cache-control"], "no-cache");
	// A push: the body and its type arrive as sent.
	const push = await call("/kb/git-receive-pack", { method: "POST", headers: { "content-type": "application/x-git-receive-pack-request" }, body: Buffer.from("PACKDATA") });
	assert.equal(push.status, 200);
	assert.deepEqual([up.seen[1].method, up.seen[1].url, up.seen[1].body.toString(), up.seen[1].headers["content-type"]], ["POST", "/repo.git/git-receive-pack", "PACKDATA", "application/x-git-receive-pack-request"]);
});

test("what a shell may reach: shell true opens only git's three requests; a list opens exactly its paths and methods; the rest is 403, an ungranted or missing connection 404", async () => {
	const up = await upstream((_q, res) => res.end("x"));
	const rest = { type: "api", base_url: `${up.origin}/v1`, auth: { kind: "bearer" }, operations: { x: { method: "GET", path: "/x", read: true } }, shell: { paths: ["/issues/{number}", "/status"], methods: ["GET"] } };
	const { call } = await setup({ kb: gitDef(up.origin), rest, other: gitDef(up.origin) }, ["kb", "rest"]);
	for (const [method, p, want] of [
		["GET", "/kb/info/refs", 200],
		["POST", "/kb/git-upload-pack", 200],
		["POST", "/kb/git-receive-pack", 200],
		["POST", "/kb/info/refs", 403],
		["GET", "/kb/git-upload-pack", 403],
		["GET", "/kb/other", 403],
		["GET", "/kb", 403],
		["GET", "/rest/issues/7", 200],
		["GET", "/rest/status", 200],
		["DELETE", "/rest/issues/7", 403],
		["GET", "/rest/issues/7/comments", 403],
		["GET", "/rest/issues", 403],
		["GET", "/other/info/refs", 404],
		["GET", "/nope/info/refs", 404],
		["GET", "/", 400],
	] as const)
		assert.equal((await call(p, { method })).status, want, `${method} ${p}`);
	const a = await call("/other/info/refs");
	const b = await call("/nope/info/refs");
	assert.equal(a.body.toString(), b.body.toString(), "ungranted and missing read alike");
	const g = connectionsOf({ kb: gitDef("http://127.0.0.1:1"), rest }).connections;
	assert.deepEqual(shellReach(g.get("kb") as ApiConnection), ["GET /info/refs", "POST /git-upload-pack", "POST /git-receive-pack"]);
	assert.deepEqual(shellReach(g.get("rest") as ApiConnection), ["GET /issues/{number}", "GET /status"]);
	assert.equal(shellAllows(g.get("rest") as ApiConnection, "GET", "/issues/"), false, "an empty parameter segment");
});

test("the path cannot climb or smuggle: dot segments, encoded dots and slashes, backslashes, doubled slashes and control characters are refused before anything is forwarded", async () => {
	const up = await upstream((_q, res) => res.end("x"));
	const { call } = await setup({ kb: gitDef(up.origin) });
	for (const p of ["/kb/info/../info/refs", "/kb/%2e%2e/info/refs", "/kb/%2E%2e/x", "/kb/info%2frefs", "/kb/info%2Frefs", "/kb\\info/refs", "/kb//info/refs", "/kb/%00", "/../kb/info/refs"])
		assert.equal((await call(p)).status, 400, p);
	assert.equal(up.seen.length, 0);
});

test("any percent-encoding in the path is refused, in a {name} segment too; the git paths and a plain {name} still work", async () => {
	const up = await upstream((_q, res) => res.end("x"));
	const rest = { type: "api", base_url: `${up.origin}/api`, auth: { kind: "bearer" }, operations: { x: { method: "GET", path: "/x", read: true } }, shell: { paths: ["/items/{id}"], methods: ["GET"] } };
	const { call } = await setup({ kb: gitDef(up.origin), rest });
	for (const p of ["/rest/items/a%23b", "/rest/items/a%3fb", "/rest/items/a%3Bb", "/rest/items/%252e%252e", "/rest/items/%c0%ae%c0%ae", "/rest/items/a%2e", "/rest/items/a%25", "/kb/info/refs%3f", "/kb/git-upload%2dpack"])
		assert.equal((await call(p)).status, 400, p);
	assert.equal(up.seen.length, 0, "nothing forwarded");
	assert.equal((await call("/rest/items/abc-1_2")).status, 200);
	assert.equal((await call("/kb/info/refs?service=git-upload-pack")).status, 200, "a query keeps its encoding");
	assert.equal((await call("/kb/git-upload-pack", { method: "POST" })).status, 200);
	assert.equal(shellAllows(connectionsOf({ rest }).connections.get("rest") as ApiConnection, "GET", "/items/a%23b"), false, "the allow-list itself refuses a % in a {name} segment");
});

test("a fragment or a semicolon in the target is refused: what is checked is what is forwarded", async () => {
	const up = await upstream((_q, res) => res.end("x"));
	const rest = { type: "api", base_url: `${up.origin}/api`, auth: { kind: "bearer" }, operations: { x: { method: "GET", path: "/x", read: true } }, shell: { paths: ["/repos/{owner}/{repo}/issues"], methods: ["GET", "DELETE"] } };
	const { call } = await setup({ kb: gitDef(up.origin), rest });
	assert.equal((await call("/rest/repos/o/r/issues", { method: "DELETE" })).status, 200, "the listed call still works");
	for (const p of ["/kb/info/refs#x", "/kb/info/refs#", "/rest/repos/o/r#/issues", "/rest/repos/o/r/issues#", "/rest/repos/o/r?a=1#/issues", "/rest/repos/o;x/r/issues"])
		assert.equal((await call(p, { method: p.startsWith("/rest") ? "DELETE" : "GET" })).status, 400, p);
	assert.deepEqual(up.seen.map((s) => `${s.method} ${s.url}`), ["DELETE /api/repos/o/r/issues"]);
});

test("a command reads the static secret afresh: after `connection set` the next command sends the new one", async () => {
	const auth: string[] = [];
	const up = await upstream((q, res) => (auth.push(String(q.headers.authorization)), res.end("x")));
	const { broker, call } = await setup({ kb: gitDef(up.origin) });
	const basic = (v: string) => `Basic ${Buffer.from(`x-access-token:${v}`).toString("base64")}`;
	await broker.prepare("kb");
	assert.equal((await call("/kb/info/refs")).status, 200);
	await broker.store.set("kb", "secret", "ghp_ROTATEDsecret987654321");
	await broker.prepare("kb");
	assert.equal((await call("/kb/info/refs")).status, 200);
	assert.deepEqual(auth, [basic(SECRET), basic("ghp_ROTATEDsecret987654321")]);
	assert.equal(broker.redact("kb", "x ghp_ROTATEDsecret987654321 y"), "x [secret kb] y");
});

test("no decompression: a gzip body passes byte for byte with its content-encoding", async () => {
	const body = gzipSync(Buffer.from("x".repeat(500)));
	const up = await upstream((_q, res) => {
		res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
		res.end(body);
	});
	const { call } = await setup({ kb: gitDef(up.origin) });
	const r = await call("/kb/info/refs");
	assert.equal(r.headers["content-encoding"], "gzip");
	assert.ok(r.body.equals(body));
});

test("a text answer is redacted; a pack stream passes through unchanged", async () => {
	const up = await upstream((req, res) => {
		if (req.url!.includes("/git-upload-pack")) {
			res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" });
			return res.end(`PACK ${SECRET}`);
		}
		res.writeHead(200, { "content-type": "text/plain" });
		res.end(`echo ${req.headers.authorization} ${SECRET}`);
	});
	const { call } = await setup({ kb: gitDef(up.origin) });
	const text = (await call("/kb/info/refs")).body.toString();
	assert.doesNotMatch(text, new RegExp(SECRET));
	assert.match(text, /\[secret kb\]/);
	assert.equal((await call("/kb/git-upload-pack", { method: "POST" })).body.toString(), `PACK ${SECRET}`, "not redacted: a pack (docs/known-issues.md)");
});

test("redirects: another host and a write's redirect are refused, one inside the prefix is followed for a read; an upstream 401 is 502 with no challenge", async () => {
	const other = await upstream((_q, res) => res.end("stolen"));
	const up = await upstream((req, res) => {
		const u = req.url!;
		if (u.startsWith("/repo.git/info/refs") && !u.includes("hop")) return res.writeHead(302, { location: `${other.origin}/steal` }).end();
		if (u.startsWith("/repo.git/git-upload-pack")) return res.writeHead(302, { location: "/repo.git/elsewhere" }).end();
		if (u.startsWith("/repo.git/git-receive-pack")) return res.writeHead(401, { "www-authenticate": 'Basic realm="x"' }).end();
		res.end("ok");
	});
	const { call } = await setup({ kb: gitDef(up.origin), rest: { type: "api", base_url: `${up.origin}/repo.git`, auth: { kind: "bearer" }, operations: { x: { method: "GET", path: "/x", read: true } }, shell: { paths: ["/in", "/out"], methods: ["GET"] } } });
	const cross = await call("/kb/info/refs");
	assert.equal(cross.status, 502);
	assert.match(cross.body.toString(), /redirect to http:\/\/127\.0\.0\.1:\d+ not followed: credentials stay on 127\.0\.0\.1/);
	assert.equal(other.seen.length, 0);
	assert.equal((await call("/kb/git-upload-pack", { method: "POST" })).status, 502, "a write's redirect");
	const refused = await call("/kb/git-receive-pack", { method: "POST" });
	assert.equal(refused.status, 502);
	assert.match(refused.body.toString(), /credentials were refused/);
	assert.equal(refused.headers["www-authenticate"], undefined, "git must not retry in a loop");
	void call;
});

test("a same-prefix redirect of a read is followed with the credential added again, but only to a path the shell is allowed", async () => {
	const up = await upstream((req, res) => {
		if (req.url === "/repo.git/status") return res.writeHead(302, { location: "/repo.git/final" }).end();
		if (req.url === "/repo.git/moved") return res.writeHead(302, { location: "/repo.git/admin" }).end();
		res.end(`at ${req.url} ${req.headers.authorization ? "authed" : "bare"}`);
	});
	const rest = { type: "api", base_url: `${up.origin}/repo.git`, auth: { kind: "bearer" }, operations: { x: { method: "GET", path: "/x", read: true } }, shell: { paths: ["/status", "/final", "/moved"], methods: ["GET"] } };
	const { call } = await setup({ rest });
	assert.equal((await call("/rest/status")).body.toString(), "at /repo.git/final authed");
	const before = up.seen.length;
	const off = await call("/rest/moved");
	assert.equal(off.status, 502, "/admin is under the prefix but not open to a shell");
	assert.equal(up.seen.length, before + 1, "only the redirecting request was forwarded, never /admin");
});

test("a write's redirect is read by its status, as the broker reads it: 303 the server acted, 307 and 308 it did not run, 301 and 302 it may have; the audit carries the outcome", async () => {
	const up = await upstream((req, res) => {
		const code = Number(req.url!.split("/").pop());
		if (code === 200) {
			res.writeHead(200, { "content-type": "text/plain", "content-length": "100" });
			res.write("partial");
			return void setTimeout(() => res.socket?.destroy(), 20);
		}
		res.writeHead(code, { location: "/api/elsewhere" }).end();
	});
	const closed = http.createServer();
	await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
	const dead = `http://127.0.0.1:${(closed.address() as { port: number }).port}`;
	await new Promise((r) => closed.close(r));
	const mk = (origin: string) => ({ type: "api", base_url: `${origin}/api`, auth: { kind: "bearer" }, operations: { x: { method: "GET", path: "/x", read: true } }, shell: { paths: ["/w/{c}"], methods: ["POST", "GET"] } });
	const { call, lines } = await setup({ rest: mk(up.origin), gone: mk(dead) });
	const last = () => lines.at(-1)!;
	const see = await call("/rest/w/303", { method: "POST" });
	assert.equal(see.status, 303, "the server acted: its status passes through");
	assert.equal(last().ok, true);
	assert.equal(last().outcome, undefined);
	for (const c of [307, 308]) {
		const r = await call(`/rest/w/${c}`, { method: "POST" });
		assert.equal(r.status, 502);
		assert.match(r.body.toString(), /not followed/);
		assert.match(r.body.toString(), /did not run/);
		assert.doesNotMatch(r.body.toString(), /may have run/);
		assert.equal(last().outcome, "failed", String(c));
	}
	for (const c of [301, 302]) {
		const r = await call(`/rest/w/${c}`, { method: "POST" });
		assert.equal(r.status, 502);
		assert.match(r.body.toString(), /may have run\. Do not repeat/);
		assert.equal(last().outcome, "unknown", String(c));
	}
	const read = await call("/rest/w/302");
	assert.equal(read.status, 502);
	assert.doesNotMatch(read.body.toString(), /may have run/, "a read's redirect is just refused");
	assert.equal(last().outcome, undefined);
	// Cut off after the server answered: unknown. Never reached: failed. A read has neither.
	await call("/rest/w/200", { method: "POST" });
	assert.equal(last().outcome, "unknown");
	await call("/gone/w/1", { method: "POST" });
	assert.equal(last().outcome, "failed");
	await call("/gone/w/1");
	assert.equal(last().outcome, undefined);
});

test("revoking the capability aborts what the command still has in flight", async () => {
	let release: () => void = () => {};
	const up = await upstream((_q, res) => {
		release = () => res.end("late");
	});
	const { call, cap } = await setup({ kb: gitDef(up.origin) });
	const slow = call("/kb/info/refs").then(
		(r) => `answered ${r.status}`,
		(e: Error) => `cut: ${e.message}`,
	);
	await sleep(150);
	assert.equal(up.seen.length, 1);
	cap.revoke();
	assert.match(await slow, /^cut: /);
	release();
});

test("every request is one audit line: via shell, the method and the path without its query, never a credential or the capability", async () => {
	const up = await upstream((_q, res) => res.end("x"));
	const { call, cap, lines } = await setup({ kb: gitDef(up.origin) });
	await call("/kb/info/refs?service=git-upload-pack&secret=QUERYVALUE");
	await call("/kb/git-receive-pack", { method: "POST", body: "BODYVALUE" });
	await call("/kb/other");
	const mine = lines.filter((l) => l.via === "shell");
	assert.deepEqual(mine.map((l) => [l.connection, l.method, l.path_template, l.write, l.status, l.ok, l.persona, l.run]), [
		["kb", "GET", "/info/refs", false, 200, true, "kb", "r1"],
		["kb", "POST", "/git-receive-pack", true, 200, true, "kb", "r1"],
	]);
	const text = JSON.stringify(lines);
	for (const v of [SECRET, cap.token, "QUERYVALUE", "BODYVALUE"]) assert.ok(!text.includes(v), v);
});

test("a connection with no credential set is a 502 that says so, and the command's output is not where it is told", async () => {
	const up = await upstream((_q, res) => res.end("x"));
	const broker = new Broker({ ownerId: "alex", ownerName: "Alex", config: connectionsOf({ kb: gitDef(up.origin) }), store: memoryStore(), audit: () => {} });
	const proxy = new ConnectionProxy(broker);
	proxies.push(proxy);
	const host = await proxy.start();
	const cap = proxy.mint({ persona: "kb", connections: ["kb"] });
	const res = await new Promise<{ status: number; body: string }>((resolve) =>
		http.get(`http://${host}/kb/info/refs`, { headers: { authorization: `Basic ${Buffer.from(`bots:${cap.token}`).toString("base64")}` } }, (r) => {
			let b = "";
			r.on("data", (c) => (b += c));
			r.on("end", () => resolve({ status: r.statusCode!, body: b }));
		}),
	);
	assert.equal(res.status, 502);
	assert.match(res.body, /no usable credential/);
	assert.equal(up.seen.length, 0);
});

test("revokeFor: a capability that names a removed connection gets 401 and its request in flight is cut; one that does not keeps working", async () => {
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	const up = await upstream(async (_q, res) => {
		await gate;
		res.end("x");
	});
	const { proxy, call, cap, host } = await setup({ kb: gitDef(up.origin), other: gitDef(up.origin) }, ["kb"]);
	const slow = call("/kb/info/refs").then(
		(r) => `answered ${r.status}`,
		(e: Error) => `cut: ${e.message}`,
	);
	await sleep(150);
	const keep = proxy.mint({ persona: "kb", connections: ["other"], run: "r2" });
	proxy.revokeFor(["kb"]);
	assert.match(await slow, /^cut: /);
	release();
	assert.equal((await call("/kb/info/refs")).status, 401, "the revoked capability gets 401");
	const auth = `Basic ${Buffer.from(`bots:${keep.token}`).toString("base64")}`;
	const status = await new Promise<number>((resolve) => http.get({ host: "127.0.0.1", port: Number(host.split(":")[1]), path: "/other/info/refs", headers: { authorization: auth } }, (res) => (res.resume(), resolve(res.statusCode!))));
	assert.equal(status, 200, "a capability for another connection is untouched");
	void cap;
});
