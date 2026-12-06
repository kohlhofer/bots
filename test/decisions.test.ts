// The decision log (src/decisions.ts): one line per decision, written where it is made, with argument names and a hash, never a value; a
// failure to write never stops the action; a run's page reads its lines in plain words.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, test } from "node:test";
import type { JsonObject } from "@earendil-works/pi-durable";
import { readCard, readPendingCards } from "../src/approval.ts";
import { connectionsOf } from "../src/connections.ts";
import { argsSummary, decisionText, recordDecision, runDecisions, scanBack, type Decision } from "../src/decisions.ts";
import { setHouseLog } from "../src/house-log.ts";
import { memoryStore } from "../src/keychain.ts";
import { localDate } from "../src/records.ts";
import { callTools, makeHouse, openRuntime, persona, until } from "./helpers.ts";

const servers: http.Server[] = [];
after(() => servers.forEach((s) => s.close()));

const month = (ms: number) => localDate(ms).slice(0, 7);
const linesOf = (runsDir: string, ms = Date.now()): Decision[] => {
	try {
		return fs.readFileSync(path.join(runsDir, "decisions", `${month(ms)}.jsonl`), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
	} catch {
		return [];
	}
};

test("a line keeps the argument names and a hash, never a value; a run's lines come back from its month and the next", () => {
	const h = makeHouse({ dev: persona("Dev.") });
	const now = Date.parse("2026-11-30T23:59:00");
	recordDecision(h, { kind: "allowed", source: "gate", persona: "dev", run: "R1", op: "github/create_issue", reason: "trusted", args: { token: "ghp_SECRETvalue0123456789", repo: "r" } }, now);
	recordDecision(h, { kind: "card", source: "card", persona: "dev", run: "R2", op: "github/create_issue", reason: "x", card: "mcp_1" }, now);
	recordDecision(h, { kind: "answered", source: "card", persona: "dev", run: "R1", op: "github/create_issue", reason: "", outcome: "approved", by: "alex", card: "mcp_2" }, now + 3_600_000);
	const raw = fs.readFileSync(path.join(h.runsDir(), "decisions", "2026-11.jsonl"), "utf8");
	assert.doesNotMatch(raw, /ghp_SECRET/);
	assert.ok(fs.existsSync(path.join(h.runsDir(), "decisions", "2026-12.jsonl")), "a new month is a new file");
	const r1 = runDecisions(h, "R1", "2026-11-30");
	assert.deepEqual(r1.map((d) => d.kind), ["allowed", "answered"], "the next month's file is read too");
	assert.deepEqual(r1[0].args, { keys: ["repo", "token"], sha: argsSummary({ repo: "r", token: "ghp_SECRETvalue0123456789" })!.sha });
	assert.equal(argsSummary({ b: 1, a: [2] })!.sha, argsSummary({ a: [2], b: 1 })!.sha, "the same arguments in another order hash alike");
	assert.equal(decisionText(r1[0], (id) => id, "alex"), "github/create_issue ran without a card: you alone started this fresh run and it had read nothing from outside.");
	assert.equal(decisionText(r1[1], (id) => id, "alex"), "You approved card mcp_2 for github/create_issue.");
	assert.deepEqual(runDecisions(h, "R9", "2026-11-30"), []);
});

test("scanBack reads newest first across chunks and months, and stops at its start or when told", () => {
	const h = makeHouse({ dev: persona("Dev.") });
	const end = Date.parse("2026-12-01T00:30:00");
	// 3,000 lines a minute apart, from late November into December: more than one 64 KB chunk in each file.
	for (let i = 2999; i >= 0; i--) recordDecision(h, { kind: "allowed", source: "gate", persona: "dev", run: `R${i}`, op: "x/y", reason: "é".repeat(20) }, end - i * 60_000);
	const seen: string[] = [];
	scanBack(h, end - 2000 * 60_000, end, (d) => (seen.push(d.run), true));
	assert.equal(seen.length, 2001);
	assert.deepEqual([seen[0], seen[1], seen.at(-1)], ["R0", "R1", "R2000"], "newest first, to the start");
	const few: string[] = [];
	scanBack(h, 0, end, (d) => (few.push(d.run), few.length < 3));
	assert.deepEqual(few, ["R0", "R1", "R2"]);
});

test("a line that cannot be written is one WARN, and the caller goes on", () => {
	const h = makeHouse({ dev: persona("Dev.") });
	fs.mkdirSync(h.runsDir(), { recursive: true });
	fs.writeFileSync(path.join(h.runsDir(), "decisions"), "a file where the folder goes");
	const warned: string[] = [];
	const unset = setHouseLog(h.root, (l) => warned.push(l));
	try {
		for (let i = 0; i < 3; i++) recordDecision(h, { kind: "allowed", source: "gate", persona: "dev", run: "R", op: "x/y", reason: "read" }, Date.now());
		assert.equal(warned.length, 1, warned.join("\n"));
		assert.match(warned[0], /^WARN decision log: a line was not written \(allowed gate dev\)/);
		fs.rmSync(path.join(h.runsDir(), "decisions"));
		recordDecision(h, { kind: "allowed", source: "gate", persona: "dev", run: "R", op: "x/y", reason: "read" }, Date.now());
		fs.rmSync(path.join(h.runsDir(), "decisions"), { recursive: true });
		fs.writeFileSync(path.join(h.runsDir(), "decisions"), "");
		recordDecision(h, { kind: "allowed", source: "gate", persona: "dev", run: "R", op: "x/y", reason: "read" }, Date.now());
		assert.equal(warned.length, 2, "told again once it failed again after working");
	} finally {
		unset();
	}
});

test("two houses in one process each hear their own WARNs: the decision log's and a skipped card's", () => {
	const a = makeHouse({ dev: persona("Dev.") });
	const b = makeHouse({ dev: persona("Dev.") });
	const heard = { a: [] as string[], b: [] as string[] };
	const unsetA = setHouseLog(a.root, (l) => heard.a.push(l));
	const unsetB = setHouseLog(b.root, (l) => heard.b.push(l));
	try {
		// House a's decision log cannot be written, and house a's failing does not keep house b's from being told.
		for (const h of [a, b]) {
			fs.mkdirSync(h.runsDir(), { recursive: true });
			fs.writeFileSync(path.join(h.runsDir(), "decisions"), "a file where the folder goes");
		}
		recordDecision(a, { kind: "allowed", source: "gate", persona: "dev", run: "R", op: "x/y", reason: "read" }, Date.now());
		recordDecision(b, { kind: "allowed", source: "gate", persona: "dev", run: "R", op: "x/y", reason: "read" }, Date.now());
		assert.equal(heard.a.length, 1, heard.a.join("\n"));
		assert.equal(heard.b.length, 1, "the other house is told too, in its own log");
		// A card file in house a that is not a card is told in house a's log only, though b's runtime set its log last.
		const pending = path.join(a.runsDir(), "proposals", "mcp", "pending");
		fs.mkdirSync(pending, { recursive: true });
		fs.writeFileSync(path.join(pending, "01KCUT.json"), "{}");
		readPendingCards(a);
		assert.ok(heard.a.some((l) => l.startsWith("WARN skipped") && l.includes("01KCUT.json")), heard.a.join("\n"));
		assert.ok(!heard.b.some((l) => l.startsWith("WARN skipped")));
	} finally {
		unsetA();
		unsetB();
	}
});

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
	operations: { create_issue: { method: "POST", path: "/repos/{owner}/{repo}/issues", body: true }, get_repo: { method: "GET", path: "/repos/{owner}/{repo}", read: true } },
});
const DEV = persona("Dev.", "  session: fresh\n  connections: {github: [create_issue, get_repo]}\n");
const write = (repo: string, title: string): [string, JsonObject] => ["connection_call", { connection: "github", operation: "create_issue", args: { owner: "o", repo, body: { title } } }];

test("the gate writes why each write ran or asked (a read gets no line): the owner's fresh run, a card, the answer, the grant and its use", async () => {
	const server = await api();
	const opts = { connections: { config: connectionsOf({ github: def(server.origin) }), secrets: memoryStore({ "github.secret": "ghp_DECISIONSsecret0123456789" }) } };
	const h = makeHouse({ dev: DEV, chief: persona("C.") });
	// The owner's own fresh run: the read and the write both run, each with its reason.
	await callTools(h, "dev", [write("r", "mine")], "alex", opts);
	await callTools(h, "dev", [["connection_call", { connection: "github", operation: "get_repo", args: { owner: "o", repo: "r" } }]], "alex", opts);
	let all = linesOf(h.runsDir());
	assert.deepEqual(all.map((d) => [d.kind, d.source, d.op, d.reason]), [["allowed", "gate", "github/create_issue", "trusted"]], "the read ran and is not logged");
	const ownRun = all[0].run;
	assert.ok(ownRun, "the run is named");
	// Chief's message: the write asks on a card, and the line says why.
	await callTools(h, "dev", [write("r", "secret title")], "chief", opts);
	const [card] = readPendingCards(h);
	all = linesOf(h.runsDir());
	const asked = all.at(-1)!;
	assert.deepEqual([asked.kind, asked.card, asked.reason], ["card", card.id, "Alex did not start this run alone"]);
	assert.deepEqual(asked.args?.keys, ["body", "owner", "repo"]);
	assert.doesNotMatch(fs.readFileSync(path.join(h.runsDir(), "decisions", `${month(Date.now())}.jsonl`), "utf8"), /secret title/, "no argument value");
	// Approve with Always allow: the answer is written before the call runs, then the grant.
	const { rt } = await openRuntime(h, [], opts);
	assert.equal((await rt.answerApproval(card.id, { decision: "once", hash: card.hash, always: { keys: ["repo"] } })).status, 202);
	await until(() => readCard(h, card.id)?.done === true, 5000, "the card to finish");
	await rt.close();
	all = linesOf(h.runsDir());
	const answered = all.find((d) => d.kind === "answered")!;
	assert.deepEqual([answered.outcome, answered.by, answered.run, answered.card], ["approved", "alex", card.run, card.id]);
	const grant = all.find((d) => d.kind === "grant-added")!;
	assert.match(grant.grant ?? "", /^grant_/);
	// The next untrusted call within the grant runs, on it.
	await callTools(h, "dev", [write("r", "again")], "chief", opts);
	const [used, ran] = linesOf(h.runsDir()).slice(-2);
	assert.deepEqual([used.kind, used.source, used.grant], ["allowed", "grant", grant.grant]);
	assert.deepEqual([ran.kind, ran.use, ran.outcome], ["ran", used.use, "went"], "how the call ended, once its result is in");
	assert.equal(server.seen.filter((x) => x.startsWith("POST")).length, 3, "the trusted write, the approved card and the grant's use");
	// The run's page reads its lines in words.
	const words = runDecisions(h, card.run, localDate(Date.now())).map((d) => decisionText(d, (id) => (id === "alex" ? "you" : id), "alex"));
	assert.deepEqual(words, [`github/create_issue asked on card ${card.id}: Alex did not start this run alone.`, `You approved card ${card.id} for github/create_issue: and allowed from now on.`, `You allowed github/create_issue without asking from now on (grant ${grant.grant}): with repo pinned.`]);
	assert.equal(runDecisions(h, ownRun, localDate(Date.now())).length, 1);
});

test("held notes and the browser checker write their lines, without the note's text or the checker's sentence", async () => {
	const DESK = persona("Desk.", "  session: fresh\n  connections: {github: [create_issue]}\n");
	const opts = { connections: { config: connectionsOf({ github: { ...def("http://127.0.0.1:1"), operations: { create_issue: { method: "POST", path: "/repos/{owner}/{repo}/issues", body: true } } } }), secrets: memoryStore({}) } };
	const h = makeHouse({ desk: DESK, chief: persona("C.") });
	await callTools(h, "desk", [["bots_remember", { note: "the door code is 4411" }], ["bots_remember", { note: "a second fact" }]], "chief", opts);
	const notes = linesOf(h.runsDir());
	assert.deepEqual(notes.map((d) => [d.kind, d.outcome, d.reason]), [
		["note", "held for you", "Alex did not start the run alone"],
		["note", "held for you", "Alex did not start the run alone"],
	]);
	const { rt } = await openRuntime(h, [], opts);
	const { readPendingNotes } = await import("../src/notes.ts");
	const [a, b] = readPendingNotes(h);
	assert.equal((await rt.answerApproval(a.id, { decision: "once", hash: a.hash })).status, 200);
	assert.equal((await rt.answerApproval(b.id, { decision: "reject" })).status, 200);
	await rt.close();
	const all = linesOf(h.runsDir());
	assert.deepEqual(all.slice(2).map((d) => [d.kind, d.outcome, d.by, d.card]), [
		["note", "kept", "alex", a.id],
		["note", "discarded", "alex", b.id],
	]);
	assert.equal(all.filter((d) => d.kind === "answered").length, 0, "a note's answer is its own line, not a second one");
	const { logDecision } = await import("../src/browser-commits.ts");
	logDecision(h, { verdict: "no", why: "typed 4411 into the field", ms: 1, at: new Date().toISOString(), persona: "desk", run: "R", trusted: false, started_by: "x", action: "press", site: "example.com", page: "https://example.com/", control: { role: "button", label: "Go" }, effect: "form", bind: "b", model: "m", level: "l", checks: 1, outcome: "refused" });
	const checked = linesOf(h.runsDir()).at(-1)!;
	assert.deepEqual([checked.kind, checked.source, checked.op, checked.outcome, checked.reason], ["checked", "checker", "browser press on example.com", "no", "the step ended refused"]);
	assert.doesNotMatch(fs.readFileSync(path.join(h.runsDir(), "decisions", `${month(Date.now())}.jsonl`), "utf8"), /4411/, "neither the note nor the checker's sentence");
});
