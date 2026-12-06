// What holds across a restart: the same form is not sent twice in one run when the run's judge is a new one (a restart, after
// which the adopted run opens a new browser), the tool gate decides "fresh" by the run's own session as well as persona.md's, and a browser
// card he allows after a restart can be pressed at once. Scratch houses, a stub in the place of the checker, a faux model.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { JsonObject } from "@earendil-works/pi-durable";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { readPendingCards } from "../src/approval.ts";
import { allowanceKey, BrowserCards, sendsHash, wakeId, type CardField } from "../src/browser-card.ts";
import type { FormEntry } from "../src/browser-page.ts";
import { appendCommit, type Outcome } from "../src/browser-commits.ts";
import { makeJudge, type JudgeEnv, type Judged, type StepMeta } from "../src/browser-judge.ts";
import { sentKey, type CheckStep } from "../src/browser-check.ts";
import { connectionsOf } from "../src/connections.ts";
import type { House } from "../src/house.ts";
import { memoryStore } from "../src/keychain.ts";
import type { Connector, McpConfig } from "../src/mcp.ts";
import { makeHouse, message, openRuntime, persona, until } from "./helpers.ts";
import { sha256 } from "../src/text.ts";

// ---- 1. the same form twice in one run, by a new judge ----

const NOW = Date.parse("2026-11-17T15:00:00Z");

function write(house: House, to: string, id: string, from: string, text: string, created: string): void {
	const meta = { id, from, to, thread: "T1", hop: 0, created, kind: "message" } as never;
	house.write(meta, `${text}\n`);
	house.moveToDone({ meta, body: "", path: path.join(house.inbox(to), `${id}.md`) } as never);
}

const STEP = (to = "https://www.tasca.pt/bookings", method = "POST"): CheckStep => ({
	action: "click",
	site: "www.tasca.pt",
	page: "https://www.tasca.pt/reservar",
	control: { role: "button", label: "Reserve", tag: "button", type: "submit" },
	effect: "form",
	form: { method, to, into: "this page", note: "unless the page's scripts handle it instead", sends: [{ field: "Party", name: "party", type: "text", value: "2", set_by: "persona" }], hidden: ["csrf"] },
	entered: [{ site: "www.tasca.pt", field: "Party", value: "2" }],
});
const ENTRIES: FormEntry[] = [
	{ name: "party", value: "2", label: "Party", type: "text", hidden: false },
	{ name: "csrf", value: "t0k3n", label: "csrf", type: "hidden", hidden: true },
];
const META: StepMeta = { bindHash: "h", fields: ENTRIES.map((e) => ({ name: e.name, sha: `s-${e.value}`, hidden: e.hidden })), form: "post", entered: true, entries: ENTRIES };
const SENT = sentKey("POST", "https://www.tasca.pt/bookings", META.fields);
const ALLOW = JSON.stringify({ terms: [{ alex: "two", step: "2", same: true }], run: true, because: "Book a table for two at Tasca", source: "m:M5001" });
const READ = JSON.stringify({ run: true, because: "read" });
const refusal = (j: Judged) => (j.run ? "allowed" : j.sentence);

/** Run r1, which Alex started with "Book a table for two at Tasca"; the checker answers from `answers` in order. `again()` is a new judge of the same run on the same house, as a restarted process makes. */
function judgeOf(answers: string[]) {
	const house = makeHouse({ ops: persona("Books things") });
	write(house, "ops", "M5001", "alex", "Book a table for two at Tasca tonight at 8, name Ana", new Date(NOW - 60_000).toISOString());
	const asked: string[] = [];
	const env: JudgeEnv = {
		house,
		persona: { id: "ops", body: "" },
		run: () => ({ runId: "r1", messages: ["M5001"], steers: [], trusted: true, origin: { from: "alex", hop: 0, quote: "Book a table" } }),
		check: async (ctx) => {
			asked.push(JSON.stringify(ctx));
			return { role: "assistant", content: [{ type: "text", text: answers.shift() ?? ALLOW }], stopReason: "stop" } as never;
		},
		modelReady: () => true,
		model: { id: "model-x", level: "medium" },
		now: () => NOW,
		log: () => {},
		notice: () => {},
		name: (id) => id.toUpperCase(),
	};
	return { house, env, asked, judge: makeJudge(env), again: () => makeJudge(env) };
}

/** The first judge takes the form on his words and the press ends with `outcome` (none: a crash between the record and the press). */
async function tookOnce(t: ReturnType<typeof judgeOf>, outcome?: Outcome, sent = false): Promise<void> {
	const j = await t.judge.judge(STEP(), META, undefined);
	assert.ok(j.run, refusal(j));
	j.commit();
	if (outcome !== undefined) j.settle(outcome, sent);
}

test("a new judge of the same run does not send again a form that went on his words before it (a restart)", async () => {
	const t = judgeOf([ALLOW, ALLOW]);
	await tookOnce(t, "done", true);
	const next = await t.again().judge(STEP(), META, undefined);
	assert.match(refusal(next), /already sent in this run/);
	assert.equal(t.asked.length, 1, "no call: the record says it went in this run");
});

test("a new judge of the same run: a record that went, failed, moved, was redirected or has no outcome line blocks; one refused, stale or stopped does not, as in one process", async () => {
	for (const [outcome, sent, blocked] of [["done", true, true], ["failed", false, true], ["moved", false, true], ["redirect", true, true], [undefined, false, true], ["refused", false, false], ["stale", false, false], ["stopped", false, false]] as const) {
		const t = judgeOf([ALLOW, ALLOW]);
		await tookOnce(t, outcome as Outcome | undefined, sent);
		const next = await t.again().judge(STEP(), META, undefined);
		const what = String(outcome ?? "no outcome line");
		if (blocked) {
			assert.match(refusal(next), /already sent in this run/, what);
			assert.equal(t.asked.length, 1, `${what}: no call`);
		} else {
			assert.ok(next.run, `${what}: ${refusal(next)}`);
			assert.equal(t.asked.length, 2, `${what}: the step was put to the check again`);
		}
	}
});

test("a new judge of the same run: another form on the same site in the same run (the next step of a booking) is not blocked, nor a record of another run or persona", async () => {
	const t = judgeOf([ALLOW, ALLOW]);
	await tookOnce(t, "done", true);
	const next = await t.again().judge(STEP("https://www.tasca.pt/bookings/confirm"), META, undefined);
	assert.ok(next.run, refusal(next));
	assert.equal(t.asked.length, 2);

	const other = judgeOf([ALLOW]);
	appendCommit(other.house, { at: new Date(NOW - 60_000).toISOString(), persona: "ops", run: "r0", host: "www.tasca.pt", dest: "POST https://www.tasca.pt/bookings", basis: "words", source: "m:M0001", sent: SENT, id: "R0" });
	appendCommit(other.house, { at: new Date(NOW - 60_000).toISOString(), persona: "desk", run: "r1", host: "www.tasca.pt", dest: "POST https://www.tasca.pt/bookings", basis: "words", source: "m:M5001", sent: SENT, id: "R1" });
	const j = await other.judge.judge(STEP(), META, undefined);
	assert.ok(j.run, refusal(j));
});

test("a new judge of the same run: a card press of this run, and a record with no id, block the same form", async () => {
	for (const extra of [{ basis: "card" as const, source: "card:browser_X", id: "RC" }, { basis: "words" as const, source: "m:M5001" }]) {
		const t = judgeOf([ALLOW]);
		appendCommit(t.house, { at: new Date(NOW - 60_000).toISOString(), persona: "ops", run: "r1", host: "www.tasca.pt", dest: "POST https://www.tasca.pt/bookings", sent: SENT, ...extra });
		const j = await t.judge.judge(STEP(), META, undefined);
		assert.match(refusal(j), /already sent in this run/, extra.basis);
		assert.equal(t.asked.length, 0, extra.basis);
	}
});

test("a form step with the commit records unreadable is refused with no call, a GET form to the page's own origin too", async () => {
	const t = judgeOf([READ]);
	fs.mkdirSync(path.join(t.house.runsDir(), "browser", "commits.jsonl"), { recursive: true });
	const j = await t.judge.judge(STEP("https://www.tasca.pt/search", "GET"), { ...META, form: "get" }, undefined);
	assert.match(refusal(j), /the record of this step could not be kept/);
	assert.equal(t.asked.length, 0);
});

// ---- 2. the gate decides fresh by the run's session, and persona.md's ----

const config: McpConfig = { file: "(test)", servers: new Map([["n8n", { url: "https://x", headers: {} }]]), skipped: [] };
function server(calls: string[]): Connector {
	return async () => {
		const s = new Server({ name: "fake", version: "1" }, { capabilities: { tools: {} } });
		s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ["search_workflows", "update_workflow"].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {}, additionalProperties: true } })) }));
		s.setRequestHandler(CallToolRequestSchema, async (req) => {
			calls.push(req.params.name);
			return { content: [{ type: "text", text: `ran ${req.params.name}` }] };
		});
		const [a, b] = InMemoryTransport.createLinkedPair();
		await s.connect(a);
		const client = new Client({ name: "bots", version: "1" });
		await client.connect(b);
		return client;
	};
}

const servers: http.Server[] = [];
after(() => servers.forEach((s) => s.close()));
async function api(): Promise<{ origin: string; seen: string[] }> {
	const seen: string[] = [];
	const s = http.createServer((req, res) => {
		seen.push(`${req.method} ${req.url}`);
		req.resume();
		req.on("end", () => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
		});
	});
	servers.push(s);
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	return { origin: `http://127.0.0.1:${(s.address() as { port: number }).port}`, seen };
}
const githubDef = (origin: string) => ({ type: "api", description: "GitHub REST", base_url: `${origin}/api`, auth: { kind: "bearer" }, operations: { create_issue: { method: "POST", path: "/repos/{owner}/{repo}/issues", body: true } } });

/** One run Alex started of a persona whose persona.md is `before`; persona.md becomes `during` and the sweep reloads it, then the run makes `call`. */
async function switchedMidRun(before: string, during: string, call: [string, JsonObject], extra: object): Promise<{ house: House; text: string }> {
	const house = makeHouse({ desk: before });
	message(house, "desk", "update the digest", "alex");
	let text: string | undefined;
	const box: { rt?: { sweep(): void } } = {};
	const { rt } = await openRuntime(
		house,
		[
			async () => {
				fs.writeFileSync(path.join(house.personaDir("desk"), "persona.md"), during);
				box.rt!.sweep();
				return fauxAssistantMessage([fauxToolCall(call[0], call[1], { id: "c1" })], { stopReason: "toolUse" });
			},
			async (ctx) => {
				const r = ctx.messages.findLast((m) => m.role === "toolResult") as unknown as { content: { text?: string }[] };
				text = r.content.map((c) => c.text ?? "").join("");
				return fauxAssistantMessage([fauxText("done")]);
			},
		],
		extra,
	);
	box.rt = rt;
	rt.start();
	await until(() => text !== undefined, 10_000, "the tool result");
	await until(() => rt.active.size === 0, 10_000, "the run to end");
	await rt.close();
	return { house, text: text! };
}

test("a continuous persona's run whose persona.md turns fresh mid-run still gets a card for a gated MCP call; one that turns continuous does too", async () => {
	for (const [before, during] of [
		["  mcp: [n8n/update_workflow, n8n/search_workflows]\n", "  session: fresh\n  mcp: [n8n/update_workflow, n8n/search_workflows]\n"],
		["  session: fresh\n  mcp: [n8n/update_workflow, n8n/search_workflows]\n", "  mcp: [n8n/update_workflow, n8n/search_workflows]\n"],
	]) {
		const calls: string[] = [];
		const { house, text } = await switchedMidRun(persona("Desk.", before), persona("Desk.", during), ["n8n_update_workflow", { workflowId: "w1" }], { mcp: { config, connector: server(calls) } });
		assert.match(text, /needs Alex's approval/, before);
		assert.deepEqual(calls, [], `${before}: nothing reached the server`);
		assert.equal(readPendingCards(house).length, 1);
	}
});

test("a continuous persona's run whose persona.md turns fresh mid-run still gets a card for a write through a connection", async () => {
	const srv = await api();
	const opts = { connections: { config: connectionsOf({ github: githubDef(srv.origin) }), secrets: memoryStore({ "github.secret": "ghp_STATE2secret0123456789" }) } };
	const { house, text } = await switchedMidRun(persona("Dev.", "  connections: {github: [create_issue]}\n"), persona("Dev.", "  session: fresh\n  connections: {github: [create_issue]}\n"), ["connection_call", { connection: "github", operation: "create_issue", args: { owner: "o", repo: "r", body: { title: "bug" } } }], opts);
	assert.match(text, /needs Alex's approval/);
	assert.deepEqual(srv.seen, [], "nothing reached the API");
	assert.equal(readPendingCards(house).length, 1);
});

test("a fresh persona's run Alex started that stays fresh still calls gated tools freely (the run's session and persona.md agree)", async () => {
	const calls: string[] = [];
	const fresh = persona("Desk.", "  session: fresh\n  mcp: [n8n/update_workflow, n8n/search_workflows]\n");
	const { text } = await switchedMidRun(fresh, fresh, ["n8n_update_workflow", { workflowId: "w1" }], { mcp: { config, connector: server(calls) } });
	assert.equal(text, "ran update_workflow");
	assert.deepEqual(calls, ["update_workflow"]);
});

// ---- 3. a later card he allows after a restart is this process's ----

const FIELDS: CardField[] = [{ label: "Name", name: "name", type: "text", value: "Ana", hidden: false, by: "persona" }];
const KEY = { persona: "ops", site: "tasca.pt", control: { role: "button", label: "Reserve" }, method: "POST", to: "https://www.tasca.pt/r", fields: FIELDS.map((f) => ({ name: f.name, sha: sha256(f.value), hidden: f.hidden })) };
function cardsOf() {
	const house = makeHouse({ ops: persona("Ops.", "  session: fresh\n  tools: [browser]\n") });
	const t = { now: Date.parse("2026-11-19T14:00:00") };
	const notices: string[] = [];
	const at = (boot: string) => new BrowserCards({ house, boot, now: () => t.now, notice: (text) => notices.push(text), emit: () => {}, kick: () => {}, name: (id) => id, log: () => {} });
	const file = (cards: BrowserCards, run = "run-1") => {
		const r = cards.file({ persona: "ops", run, host: "www.tasca.pt", page: "https://www.tasca.pt/", control: { role: "button", label: "Reserve" }, method: "POST", to: "https://www.tasca.pt/r", fields: FIELDS, reason: "words", origin: { from: "alex", hop: 0, quote: "q" }, key: allowanceKey(KEY) });
		assert.ok("card" in r);
		return r.card;
	};
	return { house, at, file, notices };
}

test("a later card of the last process that he allows is pressed at once by the run his Allow wakes, with no sweep between", () => {
	const s = cardsOf();
	const id = s.file(s.at("boot-A")).id;
	const b = s.at("boot-B");
	b.reconcile(() => undefined, () => undefined);
	const c = b.read(id)!.card;
	assert.equal(c.state, "later");
	assert.equal(b.answer(id, "once", { hash: c.hash, sends: sendsHash(c) }).status, 200);
	const after = b.read(id)!.card;
	assert.deepEqual([after.state, after.boot], ["allowed", "boot-B"]);
	assert.equal(b.press(id, { runId: "run-2", messages: [wakeId(id)] }, true), true);
	// Before any sweep of the new process too.
	const s2 = cardsOf();
	const id2 = s2.file(s2.at("boot-A"), "run-3").id;
	const fresh = s2.at("boot-C");
	const c2 = fresh.read(id2)!.card;
	assert.equal(fresh.answer(id2, "once", { hash: c2.hash, sends: sendsHash(c2) }).status, 200);
	assert.equal(fresh.press(id2, { runId: "run-4", messages: [wakeId(id2)] }, true), true);
});

test("a live or pressing card of the last process still ends interrupted, and his Allow on it is refused", () => {
	for (const state of ["live", "pressing"] as const) {
		const s = cardsOf();
		const a = s.at("boot-A");
		const card = s.file(a);
		// As the last process left it.
		const file = path.join(s.house.runsDir(), "proposals", "browser", "pending", `${card.id}.json`);
		const was = JSON.parse(fs.readFileSync(file, "utf8"));
		fs.writeFileSync(file, JSON.stringify({ ...was, state, allowed_ms: Date.parse("2026-11-19T14:00:00") }));
		const b = s.at("boot-B");
		const c = b.read(card.id)!.card;
		assert.equal(c.state, state);
		assert.equal(b.answer(card.id, "once", { hash: c.hash, sends: sendsHash(c) }).status, 409, state);
		assert.equal(b.press(card.id, { runId: card.run, messages: [] }, true), false, state);
		b.reconcile(() => undefined, () => undefined);
		const found = b.read(card.id)!;
		assert.equal(found.done, true, state);
		assert.equal(found.card.decision, "interrupted", state);
	}
});
