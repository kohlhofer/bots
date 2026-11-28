// src/probe-model.ts, the one-request check of a house's model: run as a script against a local server, and against a house with no model.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const script = path.join(import.meta.dirname, "..", "src", "probe-model.ts");
const houseWith = (yaml: string) => {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-probe-model-"));
	fs.writeFileSync(path.join(d, "bots.yaml"), yaml);
	return d;
};
const probe = (house: string) =>
	new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
		const child = spawn(process.execPath, [script], { env: { PATH: process.env.PATH, HOME: path.dirname(house), BOTS_HOUSE: house }, stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		let err = "";
		child.stdout.on("data", (b) => (out += b));
		child.stderr.on("data", (b) => (err += b));
		child.on("close", (code) => resolve({ code, out, err }));
	});

test("a house with a model: one chat completion, and its answer printed as JSON", async () => {
	const seen: { url?: string; body: string }[] = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (b) => (body += b));
		req.on("end", () => {
			seen.push({ url: req.url, body });
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (delta: object, finish: string | null, usage?: object) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
			res.write(chunk({ role: "assistant", content: "Hello." }, null));
			res.write(chunk({}, "stop", { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }));
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const port = (server.address() as { port: number }).port;
		const r = await probe(houseWith(`model:\n  base_url: http://127.0.0.1:${port}/v1\n  id: m\n`));
		assert.equal(r.code, 0, r.err);
		const res = JSON.parse(r.out) as { stopReason: string; content: { type: string; text?: string }[]; ms: number };
		assert.equal(res.stopReason, "stop");
		assert.deepEqual(res.content.filter((c) => c.type === "text").map((c) => c.text), ["Hello."]);
		assert.equal(typeof res.ms, "number");
		assert.equal(seen.length, 1, "one request");
		assert.equal(seen[0].url, "/v1/chat/completions");
		assert.match(seen[0].body, /Answer in one short sentence/);
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});

test("a house with no model block: the reason on stderr and exit 1, no request", async () => {
	const r = await probe(houseWith(""));
	assert.equal(r.code, 1);
	assert.equal(r.out, "");
	assert.ok(r.err.trim().length > 0, "says why");
});
