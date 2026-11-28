// connections.json definitions, the Keychain store (against a stand-in for `security`, never the real one), the
// `connection` CLI and the whole-house secret scan every later commit extends.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { readCard, readPendingCards } from "../src/approval.ts";
import { connectionCommand } from "../src/connection-cli.ts";
import { connectionsOf, operationSchema, parseConnection, readConnections, slotsOf, type ApiConnection } from "../src/connections.ts";
import { keychainStore, KeychainError, memoryStore, SECURITY } from "../src/keychain.ts";
import { callTools, fakeSecurity, makeHouse, openRuntime, persona, scanForSecrets, shellScratches, until } from "./helpers.ts";

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-conn-")));

const github = {
	type: "api",
	base_url: "https://api.github.com/",
	description: "GitHub REST",
	headers: { Accept: "application/vnd.github+json" },
	auth: { kind: "bearer" },
	operations: {
		get_issue: { method: "get", path: "/repos/{owner}/{repo}/issues/{number}", read: true, query: ["state"] },
		create_issue: { method: "POST", path: "/repos/{owner}/{repo}/issues", body: true },
	},
};
const n8n = { type: "mcp", url: "https://n8n.example.com/mcp", auth: { kind: "bearer" }, reads: ["search_workflows"] };

test("definitions: an api and an mcp connection parse; an operation is a write unless it says read", () => {
	const c = connectionsOf({ github, n8n });
	assert.deepEqual([...c.invalid], []);
	const g = c.connections.get("github") as ApiConnection;
	assert.equal(g.base_url, "https://api.github.com");
	assert.equal(g.operations.get_issue.method, "GET");
	assert.equal(g.operations.get_issue.read, true);
	assert.equal(g.operations.create_issue.read, false, "default-deny");
	assert.deepEqual(slotsOf(g), ["secret"]);
	assert.deepEqual(operationSchema(g.operations.get_issue), {
		type: "object",
		properties: { owner: { type: "string", minLength: 1 }, repo: { type: "string", minLength: 1 }, number: { type: "string", minLength: 1 }, query: { type: "object", properties: { state: { type: "string" } }, additionalProperties: false } },
		required: ["owner", "repo", "number"],
		additionalProperties: false,
	});
	assert.deepEqual((operationSchema(g.operations.create_issue).properties as Record<string, unknown>).body, { type: "object" });
	assert.deepEqual(slotsOf(connectionsOf({ a: { ...github, auth: { kind: "none" } } }).connections.get("a")!), []);
	assert.deepEqual(slotsOf(connectionsOf({ a: { ...github, auth: { kind: "bearer", keychain: { service: "n8n", account: "key" } } } }).connections.get("a")!), [], "an item Alex made elsewhere is not ours to set");
	const o = connectionsOf({ a: { ...github, auth: { kind: "oauth2_code", authorize_url: "https://x.example/auth", token_url: "https://x.example/token", client_id: "id", scopes: ["a", "b"] } } });
	assert.deepEqual(slotsOf(o.connections.get("a")!), ["client_secret", "refresh_token"]);
});

test("definitions: one bad definition is listed with its reason and does not break the others", () => {
	const bad = (patch: Record<string, unknown>) => ({ ...github, ...patch });
	const c = connectionsOf({
		good: github,
		"Bad Name": github,
		plain_http: bad({ base_url: "http://api.example.com" }),
		unknown_key: bad({ extra: 1 }),
		bad_param: bad({ operations: { x: { method: "GET", path: "/a/{Owner}" } } }),
		dot: bad({ operations: { x: { method: "GET", path: "/a/../b" } } }),
		get_body: bad({ operations: { x: { method: "GET", path: "/a", body: true } } }),
		auth_header: bad({ headers: { Authorization: "Bearer x" } }),
		creds_in_url: bad({ base_url: "https://u:p@api.example.com" }),
		query_url: bad({ base_url: "https://api.example.com/x?k=v" }),
		no_ops: bad({ operations: {} }),
		shell_empty: bad({ shell: { paths: [], methods: ["GET"] } }),
		mcp_query: { ...n8n, auth: { kind: "query", name: "k" } },
	});
	assert.deepEqual([...c.connections.keys()], ["good"]);
	const why = Object.fromEntries(c.invalid);
	assert.match(why["Bad Name"], /the name is lowercase/);
	assert.match(why.plain_http, /must be https/);
	assert.match(why.unknown_key, /unknown field `extra`/);
	assert.match(why.bad_param, /parameter \{Owner\}/);
	assert.match(why.dot, /dot segment/);
	assert.match(why.get_body, /GET takes no body/);
	assert.match(why.auth_header, /never the credential/);
	assert.match(why.creds_in_url, /user name or password/);
	assert.match(why.query_url, /query or fragment/);
	assert.match(why.no_ops, /at least one operation/);
	assert.match(why.shell_empty, /shell.paths/);
	assert.match(why.mcp_query, /api connections/);
	// http is fine on this Mac, and a shell may be given true or an exact list.
	const ok = connectionsOf({ local: bad({ base_url: "http://127.0.0.1:8199/api", shell: { paths: ["/info/refs"], methods: ["GET"] } }), git: bad({ shell: true }) });
	assert.deepEqual([...ok.invalid], []);
});

test("readConnections: no file is no connections; a broken file is an error, not a crash", () => {
	const dir = tmp();
	assert.deepEqual(readConnections(path.join(dir, "none.json")).error, undefined);
	fs.writeFileSync(path.join(dir, "bad.json"), "{");
	assert.match(readConnections(path.join(dir, "bad.json")).error ?? "", /is unreadable/);
	fs.writeFileSync(path.join(dir, "shape.json"), "[]");
	assert.match(readConnections(path.join(dir, "shape.json")).error ?? "", /no connections mapping/);
	fs.writeFileSync(path.join(dir, "ok.json"), JSON.stringify({ connections: { github, broken: { type: "x" } } }));
	const c = readConnections(path.join(dir, "ok.json"));
	assert.deepEqual([...c.connections.keys()], ["github"]);
	assert.match(c.invalid.get("broken") ?? "", /type must be/);
});

/** A value with spaces, quotes, a dollar, a backslash, a newline and non-ASCII. */
const TRICKY = "p \"q\" 'r' $s \\t\nsecond-line \u00e9\u00e8 end";

function fake() {
	const dir = tmp();
	const bin = fakeSecurity(dir);
	const argv = () => (fs.existsSync(path.join(dir, "argv.log")) ? fs.readFileSync(path.join(dir, "argv.log"), "utf8") : "");
	return { dir, bin, argv, store: keychainStore({ bin, timeoutMs: 1500 }) };
}

test("keychain: set then get round-trips a tricky value; no argv holds it; a missing item is undefined", async () => {
	const { store, argv, dir } = fake();
	assert.equal(await store.get("github", "secret"), undefined);
	assert.equal(await store.has("github", "secret"), false);
	await store.set("github", "secret", TRICKY);
	assert.equal(await store.get("github", "secret"), TRICKY);
	assert.equal(await store.has("github", "secret"), true);
	await store.set("github", "secret", "second");
	assert.equal(await store.get("github", "secret"), "second", "-U replaces");
	const log = argv();
	for (const form of [TRICKY, Buffer.from(TRICKY).toString("base64"), Buffer.from(TRICKY).toString("hex"), "second"]) assert.ok(!log.includes(JSON.stringify(form).slice(1, -1)), `argv holds ${form.slice(0, 8)}`);
	assert.ok(log.includes("find-generic-password"));
	// What the Keychain holds is the envelope, printable, so `find -w` returns it as written.
	assert.match(JSON.parse(fs.readFileSync(path.join(dir, "db.json"), "utf8"))["bots-connection/github.secret"], /^b64:/);
	assert.equal(await store.delete("github", "secret"), true);
	assert.equal(await store.delete("github", "secret"), false);
	assert.equal(await store.get("github", "secret"), undefined);
});

test("keychain: a service override keeps a scratch run on its own items; the environment names it; a bad name is refused", async () => {
	const { bin, dir } = fake();
	const scratch = keychainStore({ bin, service: "bots-connection-scratch" });
	await scratch.set("github", "secret", "scratch-value");
	const db = () => JSON.parse(fs.readFileSync(path.join(dir, "db.json"), "utf8"));
	assert.deepEqual(Object.keys(db()), ["bots-connection-scratch/github.secret"]);
	assert.equal(await keychainStore({ bin }).get("github", "secret"), undefined, "the live service never sees it");
	process.env.BOTS_KEYCHAIN_SERVICE = "bots-connection-env";
	try {
		await keychainStore({ bin }).set("other", "secret", "v");
		assert.ok("bots-connection-env/other.secret" in db());
		process.env.BOTS_KEYCHAIN_SERVICE = "bad service";
		assert.throws(() => keychainStore({ bin }), /BOTS_KEYCHAIN_SERVICE/);
	} finally {
		delete process.env.BOTS_KEYCHAIN_SERVICE;
	}
	assert.equal(await scratch.delete("github", "secret"), true);
});

test("a runtime with no connections at startup still uses the Keychain store, not memory (so a first secret survives a restart)", async () => {
	const house = makeHouse({ ops: persona("O.") });
	// The suite's host is a Mac: the Keychain store, whichever computer the suite runs on.
	await assert.rejects(openRuntime(house, [], { connections: { config: connectionsOf({}) } }), /a test must give a stand-in for security/);
});

test("a runtime on a Linux host with no connections at startup uses the file store, not the Keychain", async () => {
	const house = makeHouse({ ops: persona("O.") });
	await assert.rejects(openRuntime(house, [], { host: { os: "linux", arch: "x64" }, connections: { config: connectionsOf({}) } }), /fileStore: a test must give a directory/);
});

test("keychain: a value over the measured line limit is refused and leaves the item as it was; the edge fits", async () => {
	const { store } = fake();
	await store.set("github", "secret", "keep");
	await assert.rejects(store.set("github", "secret", "x".repeat(2000)), (e: KeychainError) => e.kind === "too_long" && /1\.4 KB/.test(e.message));
	assert.equal(await store.get("github", "secret"), "keep");
	const edge = "y".repeat(1400);
	await store.set("github", "refresh_token", edge);
	assert.equal(await store.get("github", "refresh_token"), edge);
	await assert.rejects(store.set("github", "secret", ""), /empty/);
	await assert.rejects(store.get("Bad Name", "secret"), /bad connection or slot/);
});

test("keychain: a hanging security times out naming what to do; a locked one says so; an item Alex made is read raw", async () => {
	const { store, dir } = fake();
	fs.writeFileSync(path.join(dir, "db.json"), JSON.stringify({ "n8n/key": "plain-token", "bots-connection/github.secret": "not-an-envelope" }));
	assert.equal(await store.getRaw({ service: "n8n", account: "key" }), "plain-token");
	assert.equal(await store.getRaw({ service: "n8n", account: "other" }), undefined);
	await assert.rejects(store.get("github", "secret"), /not one this runtime wrote/);
	fs.writeFileSync(path.join(dir, "locked"), "");
	await assert.rejects(store.get("github", "secret"), (e: KeychainError) => e.kind === "locked" && /locked/.test(e.message));
	fs.rmSync(path.join(dir, "locked"));
	fs.writeFileSync(path.join(dir, "hang"), "");
	await assert.rejects(store.get("github", "secret"), (e: KeychainError) => e.kind === "timeout" && /connection set/.test(e.message) && /prompt/.test(e.message));
});

test("keychain: under a test the real security is never run without being asked for by name", () => {
	assert.throws(() => keychainStore(), /stand-in/);
	// Opt-in only: BOTS_TEST_REAL_KEYCHAIN=1 runs the real binary on an item of its own and deletes it.
	assert.ok(memoryStore());
});

test("keychain: the real security round-trips a value (opt-in: BOTS_TEST_REAL_KEYCHAIN=1)", { skip: process.env.BOTS_TEST_REAL_KEYCHAIN !== "1" || process.platform !== "darwin" }, async () => {
	const store = keychainStore({ bin: SECURITY });
	const name = `real-test-${process.pid}`;
	try {
		await store.set(name, "secret", TRICKY);
		assert.equal(await store.get(name, "secret"), TRICKY);
	} finally {
		await store.delete(name, "secret");
	}
	assert.equal(await store.get(name, "secret"), undefined);
});

test("connection CLI: list shows whether each slot is set and never a value; set and delete go through the store", async () => {
	const dir = tmp();
	const file = path.join(dir, "connections.json");
	fs.writeFileSync(file, JSON.stringify({ connections: { github, n8n, broken: { type: "api" } } }));
	const store = memoryStore();
	const out: string[] = [];
	const err: string[] = [];
	const run = (args: string[], read = async () => "s3cret-token-value") => connectionCommand(args, { file, store, out: (l) => out.push(l), err: (l) => err.push(l), read });
	assert.equal(await run(["list"]), 0);
	assert.match(out.join("\n"), /github {2}api {2}GitHub REST\n {4}secret NOT SET/);
	assert.match(out.join("\n"), /broken {2}INVALID: /);
	assert.equal(await run(["set", "github"]), 0);
	assert.equal(await store.get("github", "secret"), "s3cret-token-value");
	out.length = 0;
	assert.equal(await run(["list"]), 0);
	assert.match(out.join("\n"), /secret set/);
	assert.ok(!out.join("\n").includes("s3cret-token-value"));
	assert.equal(await run(["set", "nope"]), 1);
	assert.match(err.join("\n"), /No connection "nope"/);
	assert.equal(await run(["set", "github", "refresh_token"]), 2, "a slot the connection does not take");
	assert.equal(await run(["set"]), 2);
	assert.equal(await run(["frob", "x"]), 2);
	out.length = 0;
	assert.equal(await run(["delete", "github"]), 0);
	assert.equal(await store.has("github", "secret"), false);
	assert.match(out.join("\n"), /running bots keep using .* until the runtime restarts/);
	// A store that fails reports one line, not a stack.
	err.length = 0;
	const failing = { ...store, set: async () => Promise.reject(new KeychainError("the login Keychain is locked", "locked")) };
	assert.equal(await connectionCommand(["set", "github"], { file, store: failing, out: () => {}, err: (l) => err.push(l), read: async () => "v" }), 1);
	assert.deepEqual(err, ["Not done: the login Keychain is locked"]);
});

test("whole-house scan: finds a secret in any form in a file, a nested folder and a SQLite file; passes a clean house", () => {
	const root = tmp();
	fs.mkdirSync(path.join(root, "runs", "deep"), { recursive: true });
	fs.writeFileSync(path.join(root, "runs", "clean.json"), '{"ok":true}');
	assert.deepEqual(scanForSecrets([root], ["tok_abcdef123456"]), []);
	const db = new DatabaseSync(path.join(root, "runs", "pi-bots.sqlite"));
	db.exec("create table t (v text)");
	db.prepare("insert into t values (?)").run(`{"headers":{"authorization":"Bearer tok_abcdef123456"}}`);
	db.close();
	fs.writeFileSync(path.join(root, "runs", "deep", "b64.txt"), Buffer.from("tok_abcdef123456").toString("base64"));
	fs.writeFileSync(path.join(root, "runs", "deep", "url.txt"), "a=" + encodeURIComponent("tok abcdef+123456"));
	const hits = scanForSecrets([root], ["tok_abcdef123456", "tok abcdef+123456"]).map((p) => path.relative(root, p)).sort();
	assert.deepEqual(hits, ["runs/deep/b64.txt", "runs/deep/url.txt", "runs/pi-bots.sqlite"]);
});

// ---- the whole-house scan: after every kind of use, no file of the house or shell scratch holds a secret ----

const canSandbox = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec") && !process.env.BOTS_BUILD;

test("whole house: after a read, a card, an OAuth consent with a rotated token and a shell request through the proxy, no file holds any secret, token or the SQLite state", { skip: !canSandbox && "no sandbox-exec, or inside a build's sandbox" }, async () => {
	const S = { bearer: "ghp_WHOLEHOUSE_bearer_0123456789", shell: "shellconn_secret_0123456789", client: "oauth_client_secret_0123456789" };
	const seen: string[] = [];
	let rotations = 0;
	const srv = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			res.writeHead(200, { "content-type": "application/json" });
			if (req.url === "/token") {
				const grant = new URLSearchParams(body).get("grant_type");
				const out = { access_token: `access_whole_${++rotations}_0123456789`, expires_in: 3600, ...(grant === "authorization_code" ? { refresh_token: "refresh_whole_0_0123456789" } : {}) };
				seen.push(out.access_token);
				return res.end(JSON.stringify(out));
			}
			// An API that echoes the credential it was given, in the answer a persona will read.
			res.end(JSON.stringify({ path: req.url, got: req.headers.authorization, said: body }));
		});
	});
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
	const api = (prefix: string, auth: unknown, extra: object = {}) => ({ type: "api", base_url: `${origin}/${prefix}`, auth, operations: { get: { method: "GET", path: "/x", read: true }, post: { method: "POST", path: "/x", body: true }, me: { method: "GET", path: "/me", read: true } }, ...extra });
	const config = connectionsOf({
		github: api("api", { kind: "bearer" }),
		svc: api("svc", { kind: "oauth2_code", authorize_url: `${origin}/authorize`, token_url: `${origin}/token`, client_id: "cid", scopes: ["a"], token_auth: "basic" }),
		echo: api("echo", { kind: "bearer" }, { shell: { paths: ["/who"], methods: ["GET"] } }),
	});
	const secrets = memoryStore({ "github.secret": S.bearer, "echo.secret": S.shell, "svc.client_secret": S.client });
	const opts = { connections: { config, secrets } };
	const dev = persona("Dev.", "  session: fresh\n  tools: [shell]\n  shell: {connections: [echo]}\n  connections: {github: [get, post], svc: [me]}\n");
	const house = makeHouse({ dev, chief: persona("C.") });
	try {
		// A read and a write in a run the chief started: the read runs, the write waits on a card.
		const first = await callTools(house, "dev", [["connection_call", { connection: "github", operation: "get" }], ["connection_call", { connection: "github", operation: "post", args: { body: { n: 1 } } }]], "chief", opts);
		assert.match(first[0].text, /\[secret github\]/);
		assert.match(first[1].text, /needs Alex's approval/);
		const [card] = readPendingCards(house);
		const { rt } = await openRuntime(house, [], opts);
		assert.equal((await rt.answerApproval(card.id, { decision: "once", hash: card.hash })).status, 202);
		await until(() => readCard(house, card.id)?.done === true, 8000, "the card");
		// Consent, then a call with the first access token, then another after a refresh that rotates the token.
		const state = new URL(rt.broker.startConsent("svc", "http://127.0.0.1:1/oauth/callback")).searchParams.get("state")!;
		await rt.broker.finishConsent(state, "code");
		assert.equal(await secrets.get("svc", "refresh_token"), "refresh_whole_0_0123456789");
		await rt.close();
		const second = await callTools(house, "dev", [["connection_call", { connection: "svc", operation: "me" }]], "alex", opts);
		assert.equal(second[0].isError, false, second[0].text);
		assert.match(second[0].text, /\[secret svc\]/);
		// A shell command reaching its connection through the proxy, and printing what it was given.
		const shell = await callTools(house, "dev", [["shell", { command: 'curl -sS -K "$CONNECTIONS_CURLRC" "$CONNECTIONS_URL/echo/who"; echo; cat "$CONNECTIONS_TOKEN_FILE"; echo; echo "$CONNECTIONS_CURLRC"' }]], "alex", opts);
		const out = JSON.parse(shell[0].text) as { stdout: string; stderr: string; exit_code: number };
		assert.equal(out.exit_code, 0, out.stderr);
		assert.match(out.stdout, /\[secret echo\]/);
		assert.match(out.stdout, /\[secret connections\]/, "the capability it printed is masked");
		const all = [S.bearer, S.shell, S.client, "refresh_whole_0_0123456789", ...seen];
		assert.ok(seen.length >= 2, "the access tokens were issued");
		assert.deepEqual(scanForSecrets([house.root, ...shellScratches()], all), [], "no file of the house, its SQLite state included, and no shell scratch holds any of them");
		// The audit holds the calls and none of the values.
		const day = fs.readdirSync(path.join(house.runsDir(), "connections"));
		const audit = fs.readFileSync(path.join(house.runsDir(), "connections", day[0]), "utf8");
		assert.ok(audit.includes('"via":"shell"') && audit.includes('"via":"card"') && audit.includes('"via":"oauth"') && audit.includes('"via":"tool"'));
		assert.ok(fs.existsSync(path.join(house.runsDir(), "pi-bots.sqlite")), "the SQLite state was scanned");
	} finally {
		srv.close();
	}
});

test("connection set on a connection that names its own Keychain item says which item it reads, and writes nothing", async () => {
	const file = path.join(tmp(), "connections.json");
	fs.writeFileSync(file, JSON.stringify({ connections: { ext: { ...github, auth: { kind: "bearer", keychain: { service: "svc-x", account: "acct-y" } } } } }));
	const store = memoryStore();
	const err: string[] = [];
	const run = (args: string[]) => connectionCommand(args, { file, store, out: () => {}, err: (l) => err.push(l), read: async () => "s3cret-token-value" });
	assert.equal(await run(["set", "ext"]), 2);
	assert.match(err.join("\n"), /ext reads the Keychain item svc-x\/acct-y as it is; change that item in Keychain Access, or drop auth\.keychain from its definition/);
	assert.equal(store.items.size, 0);
});

test("an MCP app's address may carry a query (a per-user id), never a fragment; a REST base still takes neither", () => {
	const mcp = (url: string) => parseConnection("m", { type: "mcp", url, auth: { kind: "bearer" } });
	assert.equal((mcp("https://mcp.example.com/v3/mcp/abc/mcp?user_id=me") as { url: string }).url, "https://mcp.example.com/v3/mcp/abc/mcp?user_id=me");
	assert.throws(() => mcp("https://mcp.example.com/mcp#x"), /url may not hold a fragment/);
	assert.throws(() => parseConnection("a", { type: "api", base_url: "https://api.example.com/x?k=v", auth: { kind: "bearer" }, operations: { p: { method: "GET", path: "/p", read: true } } }), /query or fragment/);
});
