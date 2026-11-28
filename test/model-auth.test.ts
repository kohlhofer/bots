// What a run and the probe send as the model's key: a model with no key_file sends the placeholder `none`, so servers that need no key run.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { houseModels, probeFor, resolveModel } from "../src/model.ts";

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "pibots-auth-"));
const settingsFor = (baseUrl: string, extra = "") => {
	const d = dir();
	fs.writeFileSync(path.join(d, "bots.yaml"), `model:\n  base_url: ${baseUrl}\n  id: m\n${extra}`);
	return resolveModel(loadConfig(d, {})).settings!;
};

/** The error text or the stop reason of one real openai-completions stream. */
const stream = async (s: ReturnType<typeof settingsFor>, env: NodeJS.ProcessEnv) => {
	const models = houseModels(s, env);
	const st = models.stream(models.getModel(s.provider, s.id)!, { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never);
	let last = "";
	for await (const ev of st as AsyncIterable<{ type: string; error?: { errorMessage?: string }; reason?: string }>) {
		if (ev.type === "error") last = `error: ${ev.error?.errorMessage ?? ""}`;
		if (ev.type === "done") last = `done: ${ev.reason}`;
	}
	return last;
};

test("a keyless model's run is a connection error at a closed port, never `No API key`", async () => {
	const home = dir();
	const out = await stream(settingsFor("http://127.0.0.1:1/v1"), { HOME: home });
	assert.match(out, /^error: /);
	assert.doesNotMatch(out, /No API key/);
});

test("a keyless model's run and probe both send `Bearer none`; a key_file's key goes as it is; a missing key file sends nothing", async () => {
	const seen: { url?: string; authorization?: string }[] = [];
	const server = http.createServer((req, res) => {
		seen.push({ url: req.url, authorization: req.headers.authorization });
		if (req.url === "/v1/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "m" }] }));
			return;
		}
		req.resume();
		req.on("end", () => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (delta: object, finish: string | null, usage?: object) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
			res.write(chunk({ role: "assistant", content: "hi" }, null));
			res.write(chunk({}, "stop", { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }));
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
		const home = dir();
		const keyless = settingsFor(base);
		assert.equal(await probeFor({ settings: keyless }, { HOME: home })(), undefined);
		assert.equal(seen.at(-1)!.authorization, "Bearer none", "the probe sends what a run sends");
		assert.equal(await stream(keyless, { HOME: home }), "done: stop");
		assert.equal(seen.at(-1)!.url, "/v1/chat/completions");
		assert.equal(seen.at(-1)!.authorization, "Bearer none");
		// A key file: its key; the file missing: no key is invented.
		const keyed = settingsFor(base, "  key_file: k\n");
		fs.mkdirSync(path.join(home, ".config", "bots"), { recursive: true });
		fs.writeFileSync(path.join(home, ".config", "bots", "k"), "the-key\n");
		assert.equal(await stream(keyed, { HOME: home }), "done: stop");
		assert.equal(seen.at(-1)!.authorization, "Bearer the-key");
		const before = seen.length;
		assert.match(await stream(keyed, { HOME: dir() }), /^error: /);
		assert.equal(seen.length, before, "no key file, no request");
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});
