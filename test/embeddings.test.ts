// The embeddings plugin (plugins/embeddings): its bots.yaml block, and the embedder on a fake OpenAI-compatible server whose vectors count words.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { embeddingKey, parseEmbeddingsBlock } from "../plugins/embeddings/config.ts";
import { Embedder } from "../plugins/embeddings/index.ts";
import { bundledOn } from "../src/plugin.ts";
import { Recall } from "../src/recall.ts";
import { makeHouse, persona } from "./helpers.ts";

const MODEL = { baseUrl: "http://127.0.0.1:9000/v1", keyFile: "model_key" };
const parse = (raw: unknown) => parseEmbeddingsBlock(raw, "bots.yaml", MODEL);

test("the embeddings block: the id is enough and takes the model's server and key; a server of its own never gets the model's key", () => {
	assert.deepEqual(parse({ id: "Qwen3-Embedding-0.6B" }), { id: "Qwen3-Embedding-0.6B", baseUrl: MODEL.baseUrl, keyFile: "model_key", queryPrefix: "", batch: 32 });
	assert.deepEqual(parse({ id: "nomic-embed-text", base_url: "http://127.0.0.1:11434/v1/", query_prefix: "search_query: ", batch: 32 }), { id: "nomic-embed-text", baseUrl: "http://127.0.0.1:11434/v1", queryPrefix: "search_query: ", batch: 32 });
	assert.equal(parse({ id: "x", base_url: "https://api.example.com/v1", key_file: "emb_key" }).keyFile, "emb_key");
	for (const [raw, why] of [
		[{}, /embeddings\.id is required/],
		[{ id: "x", base_url: "ftp://a/v1" }, /must start with http/],
		[{ id: "x", base_url: "http://a/v1/embeddings" }, /server's root/],
		[{ id: "x", base_url: "http://u:p@a/v1" }, /user name or password/],
		[{ id: "x", key_file: "../token" }, /file name in ~\/\.config\/bots/],
		[{ id: "x", key_file: "token" }, /not a \.json file and not token/],
		[{ id: "x", key_file: "signin-chatgpt.json" }, /not a \.json file/],
		[{ id: "x", batch: 0 }, /batch must be a whole number/],
		[{ id: "x", colour: "red" }, /unknown field `embeddings\.colour`/],
		["x", /embeddings must be a mapping/],
	] as const)
		assert.throws(() => parse(raw), why);
	assert.throws(() => parseEmbeddingsBlock({ id: "x" }, "bots.yaml", undefined), /base_url is required when bots.yaml has no model block/);
	assert.ok(bundledOn({ extra: { embeddings: { id: "x" } } }).some((d) => d.endsWith(path.join("plugins", "embeddings"))), "an embeddings: block loads the bundled plugin");
});

const WORDS = ["disk", "storage", "backup", "lisbon", "travel", "flight", "printer"];
/** A word's vector: a one-hot of its family, so storage and disk and backup are near, and travel words near each other. */
const FAMILY: Record<string, number> = { disk: 0, storage: 0, backup: 0, lisbon: 1, travel: 1, flight: 1, printer: 2 };
function fakeServer(log: { inputs: string[][]; auth: (string | null)[] }, fail = { n: 0 }) {
	return (async (_url: string | URL | Request, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as { model: string; input: string[] };
		log.inputs.push(body.input);
		log.auth.push(new Headers(init?.headers).get("authorization"));
		if (fail.n > 0) {
			fail.n--;
			return new Response("busy", { status: 503 });
		}
		const data = body.input.map((t, index) => {
			const v = [0, 0, 0, 0.01];
			for (const w of t.toLowerCase().match(/[a-z]+/g) ?? []) if (WORDS.includes(w)) v[FAMILY[w]] += 1;
			return { index, embedding: v };
		});
		return Response.json({ data: data.reverse() });
	}) as typeof fetch;
}
const until = async (ok: () => boolean) => {
	for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
	assert.ok(ok());
};

test("the embedder embeds what it is given in batches, keeps the vectors across restarts per model, ranks by meaning within what allow lets through", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emb-"));
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "emb-home-"));
	fs.mkdirSync(path.join(home, ".config", "bots"), { recursive: true });
	fs.writeFileSync(path.join(home, ".config", "bots", "model_key"), "sk-test\n");
	const log = { inputs: [] as string[][], auth: [] as (string | null)[] };
	const s = { ...parse({ id: "m1", query_prefix: "Query: " }), batch: 2 };
	const e = new Embedder(s, dir, () => {}, { fetch: fakeServer(log), env: { HOME: home } });
	e.sync([{ key: "a", text: "the backup disk sits under the desk" }, { key: "b", text: "Lisbon flight booked" }, { key: "c", text: "printer jammed" }], []);
	await until(() => e.status().vectors === 3);
	assert.deepEqual(log.inputs.map((x) => x.length), [2, 1], "in batches of 2");
	assert.equal(log.auth[0], "Bearer sk-test", "the model's key, read from its file");
	const hits = await e.search("storage", 5, () => true);
	assert.equal(hits[0].key, "a");
	assert.deepEqual(log.inputs.at(-1), ["Query: storage"], "the query prefix goes on the query, not the texts");
	assert.deepEqual((await e.search("travel", 5, (k) => k !== "b")).map((x) => x.key).includes("b"), false, "a key allow refuses is never returned");
	e.sync([], ["c"]);
	assert.equal(e.status().vectors, 2);
	e.close();
	const again = new Embedder(s, dir, () => {}, { fetch: fakeServer(log), env: { HOME: home } });
	assert.equal(again.status().vectors, 2, "kept across a restart");
	const before = log.inputs.length;
	again.sync([{ key: "a", text: "the backup disk sits under the desk" }], []);
	assert.equal(again.status().queued, 0, "a text it has is not sent again");
	assert.equal(log.inputs.length, before);
	again.close();
	const other = new Embedder({ ...s, id: "m2" }, dir, () => {}, { fetch: fakeServer(log), env: { HOME: home } });
	assert.equal(other.status().vectors, 0, "another model's vectors are not used");
	other.close();
});

test("a server that fails is tried again after a wait, said once in the log, and the status names the error until it answers", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emb-"));
	const lines: string[] = [];
	const fail = { n: 2 };
	const e = new Embedder({ ...parse({ id: "m1", base_url: "http://127.0.0.1:9001/v1" }) }, dir, (l) => lines.push(l), { fetch: fakeServer({ inputs: [], auth: [] }, fail), backoff: [10, 10] });
	e.sync([{ key: "a", text: "backup disk" }], []);
	await until(() => e.status().error !== null);
	assert.match(e.status().error!, /HTTP 503 from 127\.0\.0\.1:9001/);
	await until(() => e.status().vectors === 1);
	assert.equal(e.status().error, null);
	assert.equal(lines.filter((l) => l.startsWith("WARN")).length, 1, "a failure streak is said once");
	assert.ok(lines.some((l) => /answers again/.test(l)));
	e.close();
});

test("recall with the embedder: a search by meaning finds the backup disk for storage, which words alone miss", async () => {
	const h = makeHouse({ ops: persona("Ops.") });
	fs.writeFileSync(path.join(h.personaDir("ops"), "memory.md"), "# Memory\n- the backup disk is called Tardis\n");
	const e = new Embedder(parse({ id: "m1", base_url: "http://127.0.0.1:9002/v1" }), fs.mkdtempSync(path.join(os.tmpdir(), "emb-")), () => {}, { fetch: fakeServer({ inputs: [], auth: [] }) });
	const r = new Recall(h);
	r.setRanker({ sync: (a, d) => e.sync(a, d), search: (q, n, allow) => e.search(q, n, allow) });
	assert.equal((await r.find("storage", "ops")).length, 0, "nothing embedded before the first refresh");
	await until(() => e.status().queued === 0 && e.status().vectors > 0);
	assert.deepEqual((await r.find("storage", "ops")).map((x) => x.label), ["ops's memory"]);
	e.close();
	r.close();
});

test("embeddingKey reads the key file through the owner's checks: a link is not followed", () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-embkey-"));
	fs.mkdirSync(path.join(home, ".config", "bots"), { recursive: true });
	fs.writeFileSync(path.join(home, ".config", "bots", "k"), " sk-1\n", { mode: 0o600 });
	assert.equal(embeddingKey({ keyFile: "k" }, { HOME: home }), "sk-1");
	fs.symlinkSync(path.join(home, ".config", "bots", "k"), path.join(home, ".config", "bots", "linked"));
	assert.equal(embeddingKey({ keyFile: "linked" }, { HOME: home }), undefined);
	assert.equal(embeddingKey({ keyFile: "missing" }, { HOME: home }), undefined);
});
