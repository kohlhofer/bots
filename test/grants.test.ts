// Standing grants ("Always allow" on a card): made only by the approve route, matched in the gate on persona, call and pinned arguments,
// capped per hour, and taken back by Revoke.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, test } from "node:test";
import type { JsonObject } from "@earendil-works/pi-durable";
import { readCard, readPendingCards, type McpCard } from "../src/approval.ts";
import { connectionsOf } from "../src/connections.ts";
import { GRANT_PER_HOUR, matchGrant, readGrants, recentUses, type Grant } from "../src/grants.ts";
import { memoryStore } from "../src/keychain.ts";
import { localDate, localIso } from "../src/records.ts";
import { callTools, makeHouse, openRuntime, persona, until } from "./helpers.ts";
import { uiFile } from "./ui-source.ts";

const servers: http.Server[] = [];
after(() => servers.forEach((s) => s.close()));

async function api(): Promise<{ origin: string; seen: string[] }> {
	const seen: string[] = [];
	const s = http.createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			seen.push(`${req.method} ${req.url}`);
			res.writeHead(200, { "content-type": "application/json" });
			res.end("{}");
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
	operations: { create_issue: { method: "POST", path: "/repos/{owner}/{repo}/issues", body: true } },
});
const DEV = persona("Dev.", "  session: fresh\n  connections: {github: [create_issue]}\n");
const write = (repo: string, title: string): [string, JsonObject] => ["connection_call", { connection: "github", operation: "create_issue", args: { owner: "o", repo, body: { title } } }];

async function setup() {
	const server = await api();
	const opts = { connections: { config: connectionsOf({ github: def(server.origin) }), secrets: memoryStore({ "github.secret": "ghp_GRANTSsecret0123456789" }) } };
	const h = makeHouse({ dev: DEV, chief: persona("C.") });
	return { server, opts, h };
}

/** Makes a card from chief's run and approves it with "Always allow", pinning `keys`. */
async function grantFrom(s: Awaited<ReturnType<typeof setup>>, keys: string[]) {
	await callTools(s.h, "dev", [write("r", "first")], "chief", s.opts);
	const [card] = readPendingCards(s.h);
	const { rt } = await openRuntime(s.h, [], s.opts);
	const out = await rt.answerApproval(card.id, { decision: "once", hash: card.hash, always: { keys } });
	assert.equal(out.status, 202, JSON.stringify(out.body));
	await until(() => readCard(s.h, card.id)?.done === true, 5000, "the card to finish");
	await rt.close();
	return { card, grant: readGrants(s.h)[0], body: out.body as { grant: string } };
}

test("matchGrant: the same persona and call with every pinned argument equal; free arguments may be anything; a changed definition matches nothing", () => {
	const g: Grant = { id: "grant_1", persona: "dev", server: "github", tool: "create_issue", via: "connection", def_hash: "d1", pinned: { repo: "r", labels: ["a", "b"] }, card: "mcp_1", created_at: "" };
	const call = { persona: "dev", server: "github", tool: "create_issue", via: "connection" as const, def_hash: "d1", args: { repo: "r", labels: ["a", "b"], body: { title: "x" } } };
	assert.equal(matchGrant([g], call), g);
	assert.equal(matchGrant([g], { ...call, args: { ...call.args, body: { title: "anything else" } } }), g, "a free argument");
	assert.equal(matchGrant([g], { ...call, args: { ...call.args, repo: "other" } }), undefined, "a pinned value changed");
	assert.equal(matchGrant([g], { ...call, args: { labels: ["a", "b"] } }), undefined, "a pinned argument left out");
	assert.equal(matchGrant([g], { ...call, args: { ...call.args, labels: ["a", "b", "TRASH"] } }), undefined, "an array is pinned whole");
	assert.equal(matchGrant([g], { ...call, persona: "scout" }), undefined);
	assert.equal(matchGrant([g], { ...call, tool: "delete_repo" }), undefined);
	assert.equal(matchGrant([g], { ...call, def_hash: "d2" }), undefined, "an edited operation");
	assert.equal(matchGrant([g], { ...call, via: undefined }), undefined, "an MCP call of the same name is another call");
	const free: Grant = { ...g, pinned: {}, deny: { labels: ["TRASH", "SPAM"], repo: ["secret"] } };
	assert.equal(matchGrant([free], { ...call, args: { labels: ["Later"], repo: "r" } }), free);
	assert.equal(matchGrant([free], { ...call, args: { labels: ["Later", "TRASH"], repo: "r" } }), undefined, "a list holding a refused value");
	assert.equal(matchGrant([free], { ...call, args: { labels: [], repo: "secret" } }), undefined, "a single value that is refused");
	assert.equal(matchGrant([free], { ...call, args: { repo: "r" } }), free, "an argument left out holds nothing refused");
});

test("Always allow on a card: the grant pins what the owner kept, and a later untrusted call within it runs with no card; outside it, a card", async () => {
	const s = await setup();
	const { card, grant, body } = await grantFrom(s, ["owner", "repo"]);
	assert.equal(body.grant, grant.id);
	assert.deepEqual([grant.persona, grant.server, grant.tool, grant.via, grant.def_hash, grant.card], ["dev", "github", "create_issue", "connection", card.def_hash, card.id]);
	assert.deepEqual(grant.pinned, { owner: "o", repo: "r" });
	assert.equal(s.server.seen.length, 1, "the approved call ran once");
	// A run chief started, so untrusted: within the grant it runs.
	const free = await callTools(s.h, "dev", [write("r", "second")], "chief", s.opts);
	assert.equal(free[0].isError, false, free[0].text);
	assert.equal(s.server.seen.length, 2);
	assert.equal(readPendingCards(s.h).length, 0);
	assert.equal(fs.existsSync(path.join(s.h.runsDir(), "grants", `${localDate(Date.now())}.jsonl`)), false, "the older use file is not written");
	const uses = recentUses(s.h, Date.now());
	assert.deepEqual(uses.map((u) => [u.grant, u.persona, u.server, u.tool]), [[grant.id, "dev", "github", "create_issue"]], "Activity reads the decision log");
	assert.match(uses[0].id ?? "", /^use_[0-9A-Z]{26}$/);
	assert.deepEqual(uses[0].keys, ["body", "owner", "repo"], "the use keeps the argument names, never a value");
	assert.equal(uses[0].args, undefined);
	// Another repo is outside it.
	const asked = await callTools(s.h, "dev", [write("other", "x")], "chief", s.opts);
	assert.match(asked[0].text, /needs Alex's approval/);
	assert.equal(s.server.seen.length, 2);
	assert.equal(readPendingCards(s.h).length, 1);
});

test("a grant past its hourly cap asks on a card and says why; Revoke takes it back", async () => {
	const s = await setup();
	const { grant } = await grantFrom(s, ["repo"]);
	const dir = path.join(s.h.runsDir(), "grants");
	fs.mkdirSync(dir, { recursive: true });
	const now = Date.now();
	const line = JSON.stringify({ at: localIso(now - 60_000), grant: grant.id, persona: "dev", run: "r", server: "github", tool: "create_issue" });
	fs.appendFileSync(path.join(dir, `${localDate(now)}.jsonl`), Array(GRANT_PER_HOUR).fill(line).join("\n") + "\n");
	const capped = await callTools(s.h, "dev", [write("r", "y")], "chief", s.opts);
	assert.match(capped[0].text, new RegExp(`needs Alex's approval.*has run ${GRANT_PER_HOUR} times in the last hour`, "s"));
	fs.rmSync(dir, { recursive: true });
	const { rt } = await openRuntime(s.h, [], s.opts);
	assert.equal(rt.revokeGrant("grant_nope").status, 400);
	assert.equal(rt.revokeGrant(grant.id).status, 200);
	assert.equal(rt.revokeGrant(grant.id).status, 404);
	await rt.close();
	assert.deepEqual(readGrants(s.h), []);
	const seen = s.server.seen.length;
	await callTools(s.h, "dev", [write("r", "z")], "chief", s.opts);
	assert.equal(s.server.seen.length, seen, "revoked: nothing ran");
});

test("a bad Always allow approves nothing: an argument the call does not have, or keys that are not a list", async () => {
	const s = await setup();
	await callTools(s.h, "dev", [write("r", "first")], "chief", s.opts);
	const [card] = readPendingCards(s.h) as McpCard[];
	const { rt } = await openRuntime(s.h, [], s.opts);
	const bad = await rt.answerApproval(card.id, { decision: "once", hash: card.hash, always: { keys: ["nope"] } });
	assert.equal(bad.status, 400);
	assert.match(JSON.stringify(bad.body), /no argument nope/);
	assert.equal((await rt.answerApproval(card.id, { decision: "once", hash: card.hash, always: { keys: "repo" } })).status, 400);
	assert.equal((await rt.answerApproval(card.id, { decision: "once", hash: card.hash, always: true })).status, 400);
	assert.match(JSON.stringify((await rt.answerApproval(card.id, { decision: "once", hash: card.hash, always: { keys: ["repo"], deny: { repo: ["x"] } } })).body), /repo is pinned/);
	assert.equal((await rt.answerApproval(card.id, { decision: "once", hash: card.hash, always: { keys: [], deny: { body: [] } } })).status, 400, "an empty list");
	assert.equal((await rt.answerApproval(card.id, { decision: "once", hash: card.hash, always: { keys: [], deny: { nope: ["x"] } } })).status, 400);
	await rt.close();
	assert.equal(readCard(s.h, card.id)?.done, false);
	assert.equal(s.server.seen.length, 0);
	assert.deepEqual(readGrants(s.h), []);
});

test("the card's sentence names the same hourly cap as the gate", () => {
	assert.ok(fs.readFileSync(new URL("../web/approvals/Approvals.tsx", import.meta.url), "utf8").includes(`const GRANT_HOUR = ${GRANT_PER_HOUR};`));
});
