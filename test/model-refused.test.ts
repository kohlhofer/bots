// A server that refuses the model's key (401, 402, 403) while its model list answers: runs wait with one notice that says why, and no session is restarted for it.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { refusalStatus } from "../src/failure.ts";
import { localDate } from "../src/records.ts";
import { listen } from "../src/web.ts";
import net from "node:net";
import { houseModels, modelRef, probeFor, resolveModel } from "../src/model.ts";
import { delivered, makeHouse, message, openRuntime, persona, sleep, until } from "./helpers.ts";

async function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});
}

const KEY_REFUSED = "the model's server refused the key (401): fix the key file or the account, then restart bots";

test("runs refused with 401 while /models answers 200: the model is down with the server's refusal, one notice, and two failed runs do not restart the session", async () => {
	const chats: string[] = [];
	const server = http.createServer((req, res) => {
		if (req.url === "/v1/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "m" }] }));
			return;
		}
		chats.push(req.url ?? "");
		req.resume();
		res.writeHead(401, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: "Invalid API key", code: 401 } }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	const house = makeHouse({ p: persona("P.", "  session: continuous\n") }, `model:\n  base_url: http://127.0.0.1:${port}/v1\n  id: m\n`);
	const choice = resolveModel(loadConfig(house.root, {}));
	const env = { HOME: house.root };
	const { rt, logs } = await openRuntime(house, [], { models: houseModels(choice.settings, env), model: modelRef(choice.settings), modelChoice: choice, probe: probeFor(choice, env) });
	try {
		const refusedNotices = () => delivered(house, "alex").filter((m) => /refused the key/.test(m.body));
		message(house, "p", "one");
		rt.start();
		await until(() => typeof rt.model === "string", 20_000, "the model to be marked down");
		assert.equal(rt.model, KEY_REFUSED);
		await until(() => refusedNotices().length === 1, 5_000, "the notice");
		assert.match(refusedNotices()[0].body, /^The model's server refused the key \(401\), so runs wait\. Fix the key file or the account, then restart bots\.\n$/);
		// The refused run itself sends no failure notice of its own: one notice for the outage.
		assert.equal(delivered(house, "alex").filter((m) => /failed|did not finish/i.test(m.body) && !/refused the key/.test(m.body)).length, 0);
		// The probe alone would say up (the model list is public): it does not lift the outage.
		await rt.probeNow();
		assert.equal(rt.model, KEY_REFUSED);
		assert.equal(refusedNotices().length, 1, "one notice for the outage, not one per probe");
		// A second failed run with the model "up" is what used to restart the session after two in a row.
		const before = chats.length;
		(rt as unknown as { health: { refused: unknown } }).health.refused = undefined;
		rt.model = true;
		message(house, "p", "two");
		rt.kick();
		await until(() => chats.length > before && typeof rt.model === "string", 20_000, "the second run's refusal");
		await sleep(300);
		assert.ok(!logs.some((l) => /session-restart/.test(l)), `no session restart: ${logs.filter((l) => /session/.test(l))}`);
		assert.equal(delivered(house, "alex").filter((m) => /starts a new session/.test(m.body)).length, 0);
	} finally {
		await rt.close();
		await new Promise((resolve) => server.close(resolve));
	}
});

/** A model server whose list answers and whose chat answers `chat.status`. */
async function refusing(chat: { status: number }, p = "  session: continuous\n") {
	const chats: string[] = [];
	const server = http.createServer((req, res) => {
		if (req.url === "/v1/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "m" }] }));
			return;
		}
		chats.push(req.url ?? "");
		req.resume();
		if (chat.status === 200) {
			// A real answer, as the server of test/model-auth.test.ts gives it.
			req.on("end", () => {
				res.writeHead(200, { "content-type": "text/event-stream" });
				const chunk = (delta: object, finish: string | null, usage?: object) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
				res.write(chunk({ role: "assistant", content: "hi" }, null));
				res.write(chunk({}, "stop", { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }));
				res.end("data: [DONE]\n\n");
			});
			return;
		}
		res.writeHead(chat.status, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: "no", code: chat.status } }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	const house = makeHouse({ p: persona("P.", p) }, `model:\n  base_url: http://127.0.0.1:${port}/v1\n  id: m\n`);
	const choice = resolveModel(loadConfig(house.root, {}));
	const env = { HOME: house.root };
	const { rt, logs } = await openRuntime(house, [], { models: houseModels(choice.settings, env), model: modelRef(choice.settings), modelChoice: choice, probe: probeFor(choice, env), env });
	return { rt, logs, house, chats, close: async () => { await rt.close(); await new Promise((resolve) => server.close(resolve)); } };
}

test("only a 401 and a 402 are refusals, also through a failed compaction's prefix; a 403 is not", () => {
	assert.equal(refusalStatus("401: {}"), 401);
	assert.equal(refusalStatus("402 Payment Required"), 402);
	assert.equal(refusalStatus("Compaction failed: 401 status code (no body)"), 401);
	assert.equal(refusalStatus("403 Forbidden"), undefined);
	assert.equal(refusalStatus("Compaction failed: 403 Forbidden"), undefined);
	assert.equal(refusalStatus("4010"), undefined);
});

test("two runs refused with 403 are two broken runs: the model stays up and the session starts over", async () => {
	const t = await refusing({ status: 403 });
	try {
		message(t.house, "p", "one");
		t.rt.start();
		await until(() => t.chats.length >= 1, 20_000, "the first run");
		await sleep(300);
		assert.equal(t.rt.model, true, "a 403 does not take the model down");
		message(t.house, "p", "two");
		t.rt.kick();
		await until(() => t.logs.some((l) => /session-restart/.test(l)), 20_000, "the session restart after two broken runs");
		assert.equal(t.rt.model, true);
	} finally {
		await t.close();
	}
});

test("a 402 holds the model down for 30 minutes, then the next probe lifts it; a 401 is not lifted by time", async () => {
	const t = await refusing({ status: 402 });
	try {
		message(t.house, "p", "one");
		t.rt.start();
		await until(() => typeof t.rt.model === "string", 20_000, "the model down");
		assert.equal(t.rt.model, "the model's server refused the account (402): add credit; the next run checks again in 30 minutes");
		const ref = (t.rt as unknown as { health: { refused: { until: number; code: number } } }).health.refused;
		await t.rt.probeNow();
		assert.equal(typeof t.rt.model, "string", "just after: still held");
		ref.until -= 31 * 60_000;
		await t.rt.probeNow();
		assert.equal(t.rt.model, true, "31 minutes on: the next run is the re-check");
		const again = { code: 401, key: "none", why: KEY_REFUSED };
		(t.rt as unknown as { health: { refused: unknown } }).health.refused = again;
		await t.rt.probeNow();
		assert.equal(typeof t.rt.model, "string", "a 401 is not released by time");
	} finally {
		await t.close();
	}
});

test("an outage that was a refusal says the model answers again only after a run succeeded", async () => {
	const t = await refusing({ status: 401 });
	try {
		const answers = () => delivered(t.house, "alex").filter((m) => /answers again/.test(m.body));
		message(t.house, "p", "one");
		t.rt.start();
		await until(() => typeof t.rt.model === "string", 20_000, "the model down");
		(t.rt as unknown as { health: { refused: unknown } }).health.refused = undefined;
		await t.rt.probeNow();
		assert.equal(t.rt.model, true);
		assert.equal(answers().length, 0, "the model list answering is not the key working");
		(t.rt as unknown as { health: { endRefusalOutage(): void } }).health.endRefusalOutage();
		assert.equal(answers().length, 1);
	} finally {
		await t.close();
	}
});

test("a real run that succeeds after a refusal sends exactly one \"answers again\"", async () => {
	const chat = { status: 401 };
	const t = await refusing(chat);
	try {
		const answers = () => delivered(t.house, "alex").filter((m) => /answers again/.test(m.body));
		message(t.house, "p", "one");
		t.rt.start();
		await until(() => typeof t.rt.model === "string", 20_000, "the model down");
		// The key is fixed: the refusal is lifted and the server answers runs now.
		(t.rt as unknown as { health: { refused: unknown } }).health.refused = undefined;
		chat.status = 200;
		await t.rt.probeNow();
		assert.equal(answers().length, 0, "not on the probe");
		const before = t.chats.length;
		message(t.house, "p", "two");
		t.rt.kick();
		await until(() => answers().length === 1, 20_000, "the notice after a run that succeeded");
		assert.ok(t.chats.length > before, "a real run reached the server");
		await sleep(400);
		assert.equal(answers().length, 1, "exactly one");
		assert.equal(fs.existsSync(path.join(t.house.runsDir(), "model-outage.json")), false, "the outage is closed");
	} finally {
		await t.close();
	}
});

test("a restart over an outage that was a refusal sends nothing when the probe answers", async () => {
	const t = await refusing({ status: 401 });
	let b: Awaited<ReturnType<typeof openRuntime>> | undefined;
	try {
		message(t.house, "p", "one");
		t.rt.start();
		await until(() => typeof t.rt.model === "string", 20_000, "the model down");
		const file = path.join(t.house.runsDir(), "model-outage.json");
		const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { id: string; refused?: boolean };
		assert.equal(saved.refused, true, "the refusal is saved with the outage");
		await t.rt.close();
		const before = delivered(t.house, "alex").length;
		b = await openRuntime(t.house, [], { probe: async () => undefined });
		await b.rt.probeNow();
		assert.equal(b.rt.model, true);
		assert.equal(delivered(t.house, "alex").length, before, "no notice: the probe answering is not the key working");
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), saved, "the outage stays open until a run succeeds");
	} finally {
		await b?.rt.close();
		await t.close();
	}
});

test("after a refusal is lifted by a restart, a later real outage gets its own notice and its own up notice", async () => {
	for (const firstDown of [false, true]) {
		const t = await refusing({ status: 401 });
		let b: Awaited<ReturnType<typeof openRuntime>> | undefined;
		try {
			message(t.house, "p", "one");
			t.rt.start();
			await until(() => typeof t.rt.model === "string", 20_000, "the model down");
			const first = JSON.parse(fs.readFileSync(path.join(t.house.runsDir(), "model-outage.json"), "utf8")) as { id: string };
			await t.rt.close();
			let why: string | undefined = firstDown ? "connection refused" : undefined;
			b = await openRuntime(t.house, [], { probe: async () => why });
			await b.rt.probeNow();
			if (firstDown) { why = undefined; await b.rt.probeNow(); }
			why = "connection refused";
			await b.rt.probeNow();
			const notes = () => delivered(t.house, "alex").map((m) => `${m.meta.id}: ${m.body}`);
			assert.ok(notes().some((n) => /unreachable/.test(n)), `a real outage gets its notice (firstDown ${firstDown}): ${notes()}`);
			why = undefined;
			await b.rt.probeNow();
			assert.ok(notes().some((n) => /answers again/.test(n)), `and its recovery is told (firstDown ${firstDown})`);
			assert.ok(!notes().some((n) => n.includes(`model-up-${first.id}`) && /unreachable/.test(n)));
			assert.equal(fs.existsSync(path.join(t.house.runsDir(), "model-outage.json")), false);
		} finally {
			await b?.rt.close();
			await t.close();
		}
	}
});

test("a 402 after a lifted 401 is a new outage with its own notice; the same refusal returning keeps its id and sends no second notice", async () => {
	const t = await refusing({ status: 401 });
	try {
		const down = () => delivered(t.house, "alex").filter((m) => /refused the (key|account)/.test(m.body));
		message(t.house, "p", "one");
		t.rt.start();
		await until(() => down().length === 1, 20_000, "the 401 notice");
		(t.rt as unknown as { health: { refused: unknown } }).health.refused = undefined;
		await t.rt.probeNow();
		assert.equal(t.rt.model, true);
		(t.rt as unknown as { health: { refused: unknown } }).health.refused = { code: 402, key: undefined, until: Date.now() + 30 * 60_000, why: "the model's server refused the account (402): add credit; the next run checks again in 30 minutes" };
		await t.rt.probeNow();
		assert.equal(down().length, 2, "the 402 is told");
		assert.match(down()[1].body, /refused the account \(402\)/);
		// The window ends and the same 402 returns: one outage, one notice.
		(t.rt as unknown as { health: { refused: unknown } }).health.refused = undefined;
		await t.rt.probeNow();
		(t.rt as unknown as { health: { refused: unknown } }).health.refused = { code: 402, key: undefined, until: Date.now() + 30 * 60_000, why: "the model's server refused the account (402): add credit; the next run checks again in 30 minutes" };
		await t.rt.probeNow();
		assert.equal(down().length, 2, "no second notice for the same refusal");
	} finally {
		await t.close();
	}
});

test("a 402 after a 401 fixed by a restart is told again; the same refusal after a restart is not", async () => {
	let status = 401;
	const server = http.createServer((req, res) => {
		if (req.url === "/v1/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "m" }] }));
			return;
		}
		req.resume();
		res.writeHead(status, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: "no", code: status } }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	const house = makeHouse({ p: persona("P.", "  session: continuous\n") }, `model:\n  base_url: http://127.0.0.1:${port}/v1\n  id: m\n`);
	const choice = resolveModel(loadConfig(house.root, {}));
	const env = { HOME: house.root };
	const open = () => openRuntime(house, [], { models: houseModels(choice.settings, env), model: modelRef(choice.settings), modelChoice: choice, probe: probeFor(choice, env), env });
	const down = () => delivered(house, "alex").filter((m) => /refused the (key|account)/.test(m.body));
	let a: Awaited<ReturnType<typeof open>> | undefined;
	let b: Awaited<ReturnType<typeof open>> | undefined;
	let c: Awaited<ReturnType<typeof open>> | undefined;
	try {
		a = await open();
		message(house, "p", "one");
		a.rt.start();
		await until(() => down().length === 1, 20_000, "the 401 notice");
		assert.match(down()[0].body, /\(401\)/);
		assert.equal(JSON.parse(fs.readFileSync(path.join(house.runsDir(), "model-outage.json"), "utf8")).status, 401, "the outage file names the refusal");
		await a.rt.close();
		status = 402;
		b = await open();
		message(house, "p", "two");
		b.rt.start();
		await until(() => down().length === 2, 20_000, "the 402 notice").catch((err) => {
			throw new Error(`${(err as Error).message}; log:\n${b!.logs.join("\n")}`);
		});
		assert.match(down()[1].body, /refused the account \(402\)/);
		await b.rt.close();
		// The same 402 after another restart is the same outage: no third notice.
		c = await open();
		message(house, "p", "three");
		c.rt.start();
		await until(() => typeof c!.rt.model === "string", 20_000, "the refusal");
		await sleep(500);
		assert.equal(down().length, 2, "the same refusal after a restart sends no second notice");
	} finally {
		await a?.rt.close();
		await b?.rt.close();
		await c?.rt.close();
		await new Promise((resolve) => server.close(resolve));
	}
});

test("a failed run's error never carries the model's key: the run record, the owner's notice, the log and the transcript have it cut when a proxy echoes it, also when the key was rotated during the run", async () => {
	for (const rotate of [false, true]) {
	const KEY = "sk-test-0123456789abcdef";
	const keyFile = { path: "" };
	const server = http.createServer((req, res) => {
		if (req.url === "/v1/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "m" }] }));
			return;
		}
		req.resume();
		// The owner rotates the key after a leak while the run is out.
		if (rotate) fs.writeFileSync(keyFile.path, "sk-test-fedcba9876543210\n");
		res.writeHead(400, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: `bad request from the proxy, which saw Authorization: Bearer ${KEY}` } }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	const house = makeHouse({ p: persona("P.", "  session: continuous\n") }, `model:\n  base_url: http://127.0.0.1:${port}/v1\n  id: m\n  key_file: model_key\n`);
	fs.mkdirSync(path.join(house.root, ".config", "bots"), { recursive: true });
	keyFile.path = path.join(house.root, ".config", "bots", "model_key");
	fs.writeFileSync(keyFile.path, `${KEY}\n`);
	const choice = resolveModel(loadConfig(house.root, { HOME: house.root }));
	const env = { HOME: house.root };
	const { rt, logs } = await openRuntime(house, [], { models: houseModels(choice.settings, env), model: modelRef(choice.settings), modelChoice: choice, probe: probeFor(choice, env), env });
	const port2 = await freePort();
	const web = await listen({ ...rt.config, port: port2 }, "t".repeat(64));
	web.attach(rt);
	try {
		message(house, "p", "one");
		rt.start();
		await until(() => delivered(house, "alex").some((m) => /model returned an error/.test(m.body)), 20_000, "the failure notice");
		await sleep(300);
		const records: string[] = [];
		const walk = (d: string) => {
			for (const e of fs.readdirSync(d, { withFileTypes: true })) {
				const p = path.join(d, e.name);
				if (e.isDirectory()) walk(p);
				else if (/^\d{4}-\d{2}-\d{2}$/.test(path.basename(path.dirname(p))) && p.endsWith(".json")) records.push(fs.readFileSync(p, "utf8"));
			}
		};
		walk(house.runsDir());
		assert.ok(records.length > 0, "a run record was written");
		assert.ok(records.some((r) => r.includes("[model key]")), "the echo is there, with the key cut out");
		const everything = [...records, ...delivered(house, "alex").map((m) => m.body), ...logs].join("\n");
		assert.ok(!everything.includes(KEY), "the key is in no record, notice or log line");
		// The session keeps the error as the server sent it; the Run page's transcript has it cut.
		const run = JSON.parse(records.find((r) => r.includes("[model key]"))!) as { id: string; started: string };
		const date = localDate(Date.now());
		const res = await fetch(`http://127.0.0.1:${port2}/api/runs/${run.id}/transcript?date=${date}`, { headers: { authorization: `Bearer ${"t".repeat(64)}` } });
		const body = await res.text();
		assert.equal(res.status, 200);
		assert.ok(body.includes("[error: 400") && body.includes("[model key]"), `the error is in the transcript, key cut: ${body.slice(0, 300)}`);
		assert.ok(!body.includes(KEY), "the transcript route has no key");
	} finally {
		await web.close();
		await rt.close();
		await new Promise((resolve) => server.close(resolve));
	}
}
});
