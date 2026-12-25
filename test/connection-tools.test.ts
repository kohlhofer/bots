// connection_call through the gate: reads run, writes ask on a card, an approved card runs once through the broker,
// an edited operation makes it stale, a trusted fresh run writes freely until something came back through a connection.
import assert from "node:assert/strict";
import { LEGACY_OWNER } from "../src/owner.ts";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, test } from "node:test";
import type { JsonObject } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { readCard, readPendingCards } from "../src/approval.ts";
import { connectionsOf } from "../src/connections.ts";
import { memoryStore } from "../src/keychain.ts";
import { connectionLines, unwrap } from "../src/tools/connections.ts";
import { gate } from "../src/gate.ts";
import { readPendingLimits } from "../src/limits.ts";
import { message } from "./helpers.ts";
import type { House } from "../src/house.ts";
import { localDate } from "../src/records.ts";
import { callTools, makeHouse, openRuntime, persona, until } from "./helpers.ts";
import { scanForSecrets, shellScratches } from "./helpers.ts";

const SECRET = "ghp_TOOLSsecret0123456789";
// Inside a build's own sandbox (BOTS_BUILD is set there) the shell's nested srt is refused, as the shell sandbox tests skip.
const canShell = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec") && !process.env.BOTS_BUILD;
const skipShell = !canShell && "no sandbox-exec, or inside a build's sandbox";
const servers: http.Server[] = [];
after(() => servers.forEach((s) => s.close()));

type Seen = { method: string; url: string; auth?: string; body: string };
async function api(): Promise<{ origin: string; seen: Seen[] }> {
	const seen: Seen[] = [];
	const s = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
			res.writeHead(200, { "content-type": "application/json" });
			// Echoes the credential, as a careless API might.
			res.end(JSON.stringify({ ok: true, echoed: req.headers.authorization }));
		});
	});
	servers.push(s);
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	return { origin: `http://127.0.0.1:${(s.address() as { port: number }).port}`, seen };
}

const def = (origin: string) => ({
	type: "api",
	description: "GitHub REST",
	base_url: `${origin}/api`,
	auth: { kind: "bearer" },
	operations: {
		get_issue: { method: "GET", path: "/repos/{owner}/{repo}/issues/{number}", query: ["state"], read: true },
		create_issue: { method: "POST", path: "/repos/{owner}/{repo}/issues", body: true },
		other: { method: "GET", path: "/other", read: true },
	},
});

const FRESH = persona("Fresh.", "  session: fresh\n  connections: {github: [get_issue, create_issue]}\n");
const CONTINUOUS = persona("Continuous.", "  connections: {github: [get_issue, create_issue]}\n");
const READ: [string, JsonObject] = ["connection_call", { connection: "github", operation: "get_issue", args: { owner: "o", repo: "r", number: 7, query: { state: "open" } } }];
const WRITE: [string, JsonObject] = ["connection_call", { connection: "github", operation: "create_issue", args: { owner: "o", repo: "r", body: { title: "bug" } } }];

async function setup() {
	const server = await api();
	const secrets = memoryStore({ "github.secret": SECRET });
	const opts = { connections: { config: connectionsOf({ github: def(server.origin) }), secrets } };
	return { server, secrets, opts };
}

const auditLines = (h: House) => {
	const f = path.join(h.runsDir(), "connections", `${localDate(Date.now())}.jsonl`);
	return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
};

test("a read runs in a chief-started run: coerced, sent with the credential, redacted and audited", async () => {
	const { server, opts } = await setup();
	const h = makeHouse({ dev: FRESH, chief: persona("C.") });
	const r = await callTools(h, "dev", [READ], "chief", opts);
	assert.equal(r[0].isError, false, r[0].text);
	assert.equal(server.seen.length, 1);
	assert.equal(server.seen[0].url, "/api/repos/o/r/issues/7?state=open", "the number is coerced to a path segment");
	assert.equal(server.seen[0].auth, `Bearer ${SECRET}`);
	assert.match(r[0].text, /^HTTP 200 \(application\/json\)/);
	assert.ok(!r[0].text.includes(SECRET));
	assert.match(r[0].text, /\[secret github\]/);
	assert.equal(readPendingCards(h).length, 0);
	const [line] = auditLines(h);
	assert.deepEqual([line.connection, line.operation, line.via, line.write, line.status, line.persona], ["github", "get_issue", "tool", false, 200, "dev"]);
	assert.ok(line.run);
	assert.deepEqual(scanForSecrets([h.root, ...shellScratches()], [SECRET]), [], "no file of the house holds the secret");
});

test("a write in an untrusted run makes one card with the validated arguments; nothing reaches the server; a second attempt finds it", async () => {
	const { server, opts } = await setup();
	const h = makeHouse({ dev: FRESH, chief: persona("C.") });
	const first = await callTools(h, "dev", [WRITE], "chief", opts);
	assert.match(first[0].text, /Not run: github\/create_issue needs Alex's approval, and card mcp_\w+ asks for it/);
	assert.equal(server.seen.length, 0);
	const [card] = readPendingCards(h);
	assert.equal(card.via, "connection");
	assert.equal(card.server, "github");
	assert.equal(card.tool, "create_issue");
	assert.deepEqual(card.args, { owner: "o", repo: "r", body: { title: "bug" } });
	assert.equal(card.request, `POST ${server.origin}/api/repos/{owner}/{repo}/issues`);
	assert.match(card.def_hash ?? "", /^[0-9a-f]{64}$/);
	await callTools(h, "dev", [WRITE], "chief", opts);
	assert.equal(readPendingCards(h).length, 1, "the same call finds its card");
	// A bad argument is refused before any card: path parameter missing.
	const bad = await callTools(h, "dev", [["connection_call", { connection: "github", operation: "create_issue", args: { owner: "o" } }]], "chief", opts);
	assert.ok(bad[0].isError);
	assert.match(bad[0].text, /repo/);
	assert.equal(readPendingCards(h).length, 1);
});

test("an ungranted connection, an ungranted operation and a missing one are refused with the same words", async () => {
	const { server, opts } = await setup();
	const h = makeHouse({ dev: persona("D.", "  session: fresh\n  connections: {github: [get_issue]}\n"), chief: persona("C.") });
	const r = await callTools(
		h,
		"dev",
		[
			["connection_call", { connection: "github", operation: "create_issue", args: {} }],
			["connection_call", { connection: "github", operation: "no_such", args: {} }],
			["connection_call", { connection: "gitlab", operation: "get_issue", args: {} }],
			["connection_call", { connection: "github", operation: "other" }],
		],
		"chief",
		opts,
	);
	const blocked = (what: string) => `<harness>\n[error] Tool call blocked: ${what} is not one of your connection operations.\n</harness>`;
	assert.deepEqual(r.map((x) => x.text), [blocked("github/create_issue"), blocked("github/no_such"), blocked("gitlab/get_issue"), blocked("github/other")]);
	assert.ok(r.every((x) => x.isError));
	assert.equal(server.seen.length, 0);
	assert.equal(readPendingCards(h).length, 0);
});

test("approve: the right hash runs the exact call once through the broker with via card; the result reaches the persona", async () => {
	const { server, opts } = await setup();
	const h = makeHouse({ dev: FRESH, chief: persona("C.") });
	await callTools(h, "dev", [WRITE], "chief", opts);
	const [card] = readPendingCards(h);
	const { rt } = await openRuntime(h, [], opts);
	assert.equal((await rt.answerApproval(card.id, { decision: "once", hash: "0".repeat(64) })).status, 409);
	assert.equal(server.seen.length, 0);
	assert.equal((await rt.answerApproval(card.id, { decision: "once", hash: card.hash })).status, 202);
	await until(() => readCard(h, card.id)?.done === true, 5000, "the card to finish");
	assert.equal(server.seen.length, 1, "once");
	assert.deepEqual([server.seen[0].method, server.seen[0].url, server.seen[0].body, server.seen[0].auth], ["POST", "/api/repos/o/r/issues", '{"title":"bug"}', `Bearer ${SECRET}`]);
	assert.equal(readCard(h, card.id)?.card.decision, "approved");
	const line = auditLines(h).at(-1);
	assert.deepEqual([line.via, line.card, line.operation, line.write], ["card", card.id, "create_issue", true]);
	const msg = fs.readdirSync(path.join(h.personaDir("dev"), "inbox")).concat(fs.readdirSync(path.join(h.personaDir("dev"), "inbox", "done"))).find((n) => n.includes("mcp-result"));
	assert.ok(msg, "an mcp-result message");
	assert.deepEqual(scanForSecrets([h.root, ...shellScratches()], [SECRET]), []);
	await rt.close();
});

test("an operation edited since the card was made makes it stale on approval; nothing runs", async () => {
	const { server, opts } = await setup();
	const h = makeHouse({ dev: FRESH, chief: persona("C.") });
	await callTools(h, "dev", [WRITE], "chief", opts);
	const [card] = readPendingCards(h);
	const { rt } = await openRuntime(h, [], opts);
	const g = rt.broker.config.connections.get("github");
	assert.ok(g?.type === "api");
	g.operations.create_issue.path = "/repos/{owner}/{repo}/pulls";
	const r = await rt.answerApproval(card.id, { decision: "once", hash: card.hash });
	assert.equal(r.status, 409);
	assert.match(JSON.stringify(r.body), /definition of github\/create_issue changed/);
	assert.equal(server.seen.length, 0);
	assert.equal(readCard(h, card.id)?.card.decision, "stale");
	await rt.close();
});

test("a trusted run of a fresh persona writes freely; a read first taints the run, so the write then needs a card; a continuous persona always asks", async () => {
	const { server, opts } = await setup();
	const h = makeHouse({ dev: FRESH, chief: persona("C.") });
	const free = await callTools(h, "dev", [WRITE], "alex", opts);
	assert.equal(free[0].isError, false, free[0].text);
	assert.equal(server.seen.length, 1);
	assert.equal(readPendingCards(h).length, 0);
	const before = server.seen.length;
	const tainted = await callTools(h, "dev", [READ, WRITE], "alex", opts);
	assert.equal(tainted[0].isError, false, tainted[0].text);
	assert.match(tainted[1].text, /needs Alex's approval/);
	assert.equal(server.seen.length, before + 1, "only the read reached the server");
	assert.equal(readPendingCards(h).length, 1);
	// A new run is a new start: the flag belongs to the run, not the persona.
	const again = await callTools(h, "dev", [WRITE], "alex", opts);
	assert.equal(again[0].isError, false, "a later trusted run is clean: " + again[0].text);
	const h2 = makeHouse({ dev: CONTINUOUS });
	const cont = await callTools(h2, "dev", [WRITE], "alex", opts);
	assert.match(cont[0].text, /needs Alex's approval/);
	assert.equal(readPendingCards(h2).length, 1);
});

test("a run that read through a connection stays tainted after Alex's Continue: its write still asks", async () => {
	const { server, opts } = await setup();
	const h = makeHouse({ dev: persona("Fresh.", "  session: fresh\n  turns: 2\n  connections: {github: [get_issue, create_issue]}\n") });
	message(h, "dev", "test", "alex");
	let write: string | undefined;
	const call = ([name, args]: [string, JsonObject]) => async () => fauxAssistantMessage([fauxToolCall(name, args, { id: `c-${Math.random()}` })], { stopReason: "toolUse" });
	const { rt } = await openRuntime(
		h,
		[
			call(READ),
			call(READ),
			call(WRITE),
			async (ctx) => {
				write = JSON.stringify(ctx.messages.findLast((m) => m.role === "toolResult"));
				return fauxAssistantMessage([fauxText("done")]);
			},
		],
		opts,
	);
	rt.start();
	await until(() => readPendingLimits(h).length === 1, 10_000, "the continue card");
	await until(() => rt.active.size === 0, 10_000, "the slot");
	const [card] = readPendingLimits(h);
	assert.equal((await rt.answerApproval(card.id, { decision: "once" })).status, 202);
	await until(() => write !== undefined, 10_000, "the continued run's write");
	await until(() => rt.active.size === 0, 10_000, "the continued run to end");
	await rt.close();
	assert.match(write!, /needs Alex's approval/);
	assert.equal(server.seen.filter((x) => x.method === "POST").length, 0, "the write did not reach the server");
	assert.equal(readPendingCards(h).length, 1);
});

test("a shell command that read through the connection proxy taints the run: a later write asks, while a command that did not touch it leaves the run clean", { skip: skipShell }, async () => {
	const server = await api();
	const secrets = memoryStore({ "github.secret": SECRET });
	const shellDef = { ...def(server.origin), shell: { paths: ["/repos/{owner}/{repo}/issues/{number}"], methods: ["GET"] } };
	const opts = { connections: { config: connectionsOf({ github: shellDef }), secrets } };
	const h = makeHouse({ dev: persona("Fresh.", "  session: fresh\n  tools: [shell]\n  shell: {connections: [github]}\n  connections: {github: [get_issue, create_issue]}\n") });
	const SHELL = (command: string): [string, JsonObject] => ["shell", { command }];
	const clean = await callTools(h, "dev", [SHELL("true"), WRITE], "alex", opts);
	assert.equal(clean[1].isError, false, clean[1].text);
	assert.equal(server.seen.filter((x) => x.method === "POST").length, 1, "a trusted fresh run writes freely when the shell read nothing");
	const before = server.seen.length;
	const read = await callTools(h, "dev", [SHELL(`curl -sS -K "$CONNECTIONS_CURLRC" "$CONNECTIONS_URL/github/repos/o/r/issues/7"`), WRITE], "alex", opts);
	assert.match(read[0].text, /"exit_code":0/);
	assert.match(read[1].text, /needs Alex's approval/);
	assert.equal(server.seen.length, before + 1, "only the shell's read reached the server");
	assert.equal(readPendingCards(h).length, 1);
});

test("the admin and a persona without grants have no connection_call", async () => {
	const { server, opts } = await setup();
	const h = makeHouse({ admin: persona("A."), plain: persona("P."), chief: persona("C.") });
	for (const who of ["admin", "plain"]) {
		const r = await callTools(h, who, [READ], "chief", opts);
		assert.match(r[0].text, /Tool connection_call is not available/);
		assert.ok(r[0].isError);
	}
	assert.equal(server.seen.length, 0);
});

test("the house guide line is built from persona.md and the definitions alone; unwrap checks arguments against the operation's schema", () => {
	const config = connectionsOf({ github: def("http://127.0.0.1:1"), broken: { type: "api" } });
	const g = gate(() => config);
	const lines = connectionLines({ github: ["get_issue", "create_issue"], broken: ["x"], gone: ["y"] }, config, g.isWrite, LEGACY_OWNER);
	assert.equal(
		lines[0],
		"Connection github (GitHub REST), with connection_call: get_issue(owner, repo, number, query: state) reads; create_issue(owner, repo, body) asks Alex first. Credentials stay with the house; you never see one.",
	);
	assert.match(lines[1], /^Connection broken is not usable \(.*\)/);
	assert.equal(lines[2], "Connection gone is not usable (not defined); its calls fail. Say so if a task needs it.");
	const grants = { github: ["get_issue"] };
	const ok = unwrap(config, grants, g.isWrite, { connection: "github", operation: "get_issue", args: { owner: "o", repo: "r", number: 3 } }, LEGACY_OWNER);
	assert.ok(!("refused" in ok));
	if (!("refused" in ok)) assert.deepEqual(ok.args, { owner: "o", repo: "r", number: "3" });
	for (const args of [{ owner: "o", repo: "r" }, { owner: "o", repo: "r", number: 1, extra: 1 }, { owner: "", repo: "r", number: 1 }, "x"])
		assert.ok("refused" in unwrap(config, grants, g.isWrite, { connection: "github", operation: "get_issue", args }, LEGACY_OWNER), JSON.stringify(args));
});

test("the Setup page JSON lists each granted operation as a read or a write, never a credential", async () => {
	const { opts } = await setup();
	const h = makeHouse({ dev: FRESH });
	const { rt } = await openRuntime(h, [], opts);
	const { setupJson } = await import("../src/web.ts");
	const j = setupJson(rt, rt.personas.personas.get("dev")!);
	assert.deepEqual(j.connections, [
		{ connection: "github", operation: "get_issue", write: false, usable: true },
		{ connection: "github", operation: "create_issue", write: true, usable: true },
	]);
	assert.ok(!JSON.stringify(j).includes(SECRET));
	await rt.close();
});

test("a run Alex started that read through a connection saves nothing itself when its persona holds a gated tool, and saves as before when it holds none", async () => {
	const { opts } = await setup();
	const h = makeHouse({ dev: FRESH, reader: persona("Reads.", "  session: fresh\n  connections: {github: [get_issue]}\n") });
	const saves: [string, JsonObject][] = [["bots_remember", { note: "from the issue" }], ["bots_skill_save", { name: "digest", summary: "s", content: "1. step" }], ["bots_schedule_set", { id: "daily", note: "round", when: "0 9 * * *" }], ["bots_rewrite_memory", { content: "all new" }]];
	const before = await callTools(h, "dev", [saves[0]], "alex", opts);
	assert.match(before[0].text, /^Saved to memory/, "nothing read yet");
	const r = await callTools(h, "dev", [READ, ...saves], "alex", opts);
	for (const i of [1, 2, 3]) assert.match(r[i].text, /^Held for Alex: this run read text from outside/);
	assert.match(r[4].text, /Not saved: this run read text from outside/);
	assert.doesNotMatch(h.memory("dev"), /all new/);
	const free = await callTools(h, "reader", [READ, ...saves], "alex", opts);
	assert.match(free[1].text, /^Saved to memory/);
	assert.doesNotMatch(free[2].text, /Held/);
});
