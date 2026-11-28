// The model probe: the request it makes and every message it gives, against a local server.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { probeFor, resolveModel } from "../src/model.ts";

let listed: string[] = ["probe-model"];
let status = 200;
let html = false;
let redirect = false;
const seen: { url?: string; authorization?: string }[] = [];
const home = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-probe-"));

// A model block's probe: the same request, a bearer always (the key, or `none`), and sentences that name no host, URL or model id (they reach GET /api/status).
test("a model block's probe", async () => {
	const open = http.createServer((req, res) => {
		seen.push({ url: req.url, authorization: req.headers.authorization });
		if (redirect) {
			res.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" });
			return void res.end();
		}
		res.writeHead(status, { "content-type": "application/json" });
		if (html) return void res.end("<html>not a model list</html>");
		res.end(JSON.stringify({ data: listed.map((id) => ({ id })) }));
	});
	await new Promise<void>((resolve) => open.listen(0, "127.0.0.1", resolve));
	const p = (open.address() as { port: number }).port;
	const cfg = (lines: string) => {
		const d = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-probe-cfg-"));
		fs.writeFileSync(path.join(d, "bots.yaml"), `model:\n  base_url: http://127.0.0.1:${p}/v1\n  id: secret-model-id\n${lines}`);
		return loadConfig(d, {});
	};
	const run = (lines: string, e: Record<string, string> = { HOME: home }) => probeFor(resolveModel(cfg(lines)), e)();
	status = 200;
	listed = ["secret-model-id"];
	seen.length = 0;
	assert.equal(await run(""), undefined);
	assert.deepEqual(seen.at(-1), { url: "/v1/models", authorization: "Bearer none" }, "no key_file: the placeholder a run sends");
	// A key file that is missing, then there.
	assert.equal(await run("  key_file: k\n"), "no model key: the model's key file is missing or empty");
	fs.mkdirSync(path.join(home, ".config", "bots"), { recursive: true });
	fs.writeFileSync(path.join(home, ".config", "bots", "k"), "the-key\n");
	assert.equal(await run("  key_file: k\n"), undefined);
	assert.deepEqual(seen.at(-1), { url: "/v1/models", authorization: "Bearer the-key" });
	listed = ["other"];
	const none = (await run(""))!;
	assert.equal(none, "the model's server does not list the configured model: check model.id in bots.yaml, then restart bots");
	status = 401;
	const refused = (await run(""))!;
	assert.equal(refused, "the model's server refused the key (401 to GET /models)");
	status = 404;
	const wrongUrl = (await run(""))!;
	assert.equal(wrongUrl, "the model's server answered 404 to GET /models: check model.base_url in bots.yaml, then restart bots");
	status = 403;
	assert.equal((await run(""))!, "the model's server refused the key (403 to GET /models)", "a key problem needs no restart: the key is read on every call");
	status = 402;
	assert.equal((await run(""))!, "the model's server answered 402 to GET /models", "a payment is not a wrong base_url");
	status = 503;
	assert.equal((await run(""))!, "the model's server answered 503 to GET /models");
	status = 200;
	html = true;
	const notList = (await run(""))!;
	assert.equal(notList, "the model's server answered 200 but not with a model list: check model.base_url, then restart bots");
	html = false;
	redirect = true;
	const redirected = (await run(""))!;
	assert.equal(redirected, "the model's server answered with a redirect, which is not followed: model.base_url must be the final URL, then restart bots");
	redirect = false;
	// A port nothing listens on (no pooled connection to it).
	const spare = http.createServer();
	await new Promise<void>((resolve) => spare.listen(0, "127.0.0.1", resolve));
	const closed = (spare.address() as { port: number }).port;
	await new Promise((resolve) => spare.close(resolve));
	const gone = cfg("");
	gone.model = { ...gone.model!, baseUrl: `http://127.0.0.1:${closed}/v1` };
	const down = (await probeFor(resolveModel(gone), { HOME: home })())!;
	await new Promise((resolve) => open.close(resolve));
	assert.equal(down, "the model's server is unreachable: ECONNREFUSED");
	for (const why of [none, refused, wrongUrl, notList, redirected, down]) assert.ok(!why.includes("127.0.0.1") && !why.includes(String(p)) && !why.includes("secret-model-id") && !why.includes("the-key") && !why.includes("key_file: k"), why);
});
