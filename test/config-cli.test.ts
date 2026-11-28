// `config check`: the resolved model without its key, a probe of the server, and an exit code by cause: 1 for the file (or its key file), 2 for the server, 64 for usage.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { configCommand } from "../src/config-cli.ts";

const house = (yaml: string) => {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-cfgcli-"));
	fs.writeFileSync(path.join(d, "bots.yaml"), yaml);
	return d;
};
const run = async (d: string, args: string[], env: NodeJS.ProcessEnv) => {
	const out: string[] = [];
	const err: string[] = [];
	const code = await configCommand(d, args, env, (l) => out.push(l), (l) => err.push(l));
	return { code, out: out.join("\n"), err: err.join("\n") };
};
const homeWith = (files: Record<string, string> = {}) => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-cfgcli-home-"));
	fs.mkdirSync(path.join(home, ".config", "bots"), { recursive: true });
	for (const [n, t] of Object.entries(files)) fs.writeFileSync(path.join(home, ".config", "bots", n), t);
	return home;
};

/** A server of GET /v1/models: what it lists, what it answers, and every request it saw. */
const serve = async (handler: (req: http.IncomingMessage, res: http.ServerResponse) => void) => {
	const seen: { url?: string; authorization?: string }[] = [];
	const server = http.createServer((req, res) => {
		seen.push({ url: req.url, authorization: req.headers.authorization });
		handler(req, res);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	return { seen, port, base: `http://127.0.0.1:${port}/v1`, close: () => new Promise((resolve) => server.close(resolve)) };
};
const lists = (ids: string[], status = 200) => (_: http.IncomingMessage, res: http.ServerResponse) => {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify({ data: ids.map((id) => ({ id })) }));
};

test("config check prints a verdict and the model of the block, whether its key file is found, and never the key", async () => {
	const home = homeWith();
	const d = house("model:\n  provider: omlx\n  base_url: https://h.example:8443/v1\n  id: m\n  key_file: omlx_key\n  thinking: xhigh\n  context_window: 262144\n  max_tokens: 32768\n  images: true\n");
	let r = await run(d, ["check", "--no-probe"], { HOME: home });
	assert.equal(r.code, 1, "a key file that is not there is an error");
	assert.match(r.err, /~\/\.config\/bots\/omlx_key is missing or empty/);
	assert.equal(r.out, "");
	fs.writeFileSync(path.join(home, ".config", "bots", "omlx_key"), "very-secret-key\n");
	r = await run(d, ["check", "--no-probe"], { HOME: home });
	assert.equal(r.code, 0);
	assert.equal(r.out.split("\n")[0], "bots.yaml OK: m at https://h.example:8443/v1, key found; restart bots to use it");
	assert.equal(r.out.split("\n")[1], "Not checked: that the model calls tools, and the server's context length (at least 98304). Set both by hand; see docs/model.md.");
	const out = JSON.parse(r.out.slice(r.out.indexOf("{")));
	assert.equal(out.model.id, "m");
	assert.equal(out.model.key, "found");
	assert.equal(out.run_stops_at_tokens, 131_072);
	assert.equal(out.session_compact_tokens, 100_000);
	assert.ok(!r.out.includes("very-secret-key") && !r.err.includes("very-secret-key"));
	const keyless = await run(house("model:\n  base_url: http://h.example/v1\n  id: m\n"), ["check", "--no-probe"], { HOME: home });
	assert.match(keyless.out.split("\n")[0], /^bots\.yaml OK: m at http:\/\/h\.example\/v1, key none; restart bots to use it$/);
});

test("config check asks the server with the key the runtime sends, prints the URL and the status, and exits 0", async () => {
	const s = await serve(lists(["m"]));
	try {
		const home = homeWith({ k: "the-key\n" });
		const r = await run(house(`model:\n  base_url: ${s.base}\n  id: m\n  key_file: k\n`), ["check"], { HOME: home });
		assert.equal(r.code, 0, r.err);
		assert.match(r.out, new RegExp(`GET ${s.base}/models answered 200 and lists m`));
		assert.deepEqual(s.seen, [{ url: "/v1/models", authorization: "Bearer the-key" }]);
		assert.ok(!r.out.includes("the-key") && !r.err.includes("the-key"));
		const none = await run(house(`model:\n  base_url: ${s.base}\n  id: m\n`), ["check"], { HOME: home });
		assert.equal(none.code, 0);
		assert.equal(s.seen.at(-1)!.authorization, "Bearer none", "a model with no key file sends what a run sends");
	} finally {
		await s.close();
	}
});

test("config check exits 2 when the server does not list the id, answers an error, redirects or is down, and says the file is valid", async () => {
	const many = Array.from({ length: 25 }, (_, i) => `model-${String(i).padStart(2, "0")}`);
	const s = await serve(lists(many));
	const home = homeWith();
	try {
		const unlisted = await run(house(`model:\n  base_url: ${s.base}\n  id: qwen3\n`), ["check"], { HOME: home });
		assert.equal(unlisted.code, 2);
		assert.match(unlisted.err, /does not list qwen3/);
		assert.match(unlisted.err, /bots\.yaml itself is valid/);
		assert.ok(unlisted.err.includes("model-19") && !unlisted.err.includes("model-20"), "up to 20 of the ids it lists");
		assert.match(unlisted.err, /20 of 25/);
		assert.ok(!unlisted.out.includes("restart bots"), "no verdict to restart on a server that is not ready");
	} finally {
		await s.close();
	}
	const refused = await serve(lists([], 404));
	try {
		const r = await run(house(`model:\n  base_url: ${refused.base}\n  id: m\n`), ["check"], { HOME: home });
		assert.equal(r.code, 2);
		assert.match(r.err, /answered 404/);
		assert.match(r.err, /bots\.yaml itself is valid/);
	} finally {
		await refused.close();
	}
	const redirecting = await serve((_, res) => {
		res.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" });
		res.end();
	});
	try {
		const r = await run(house(`model:\n  base_url: ${redirecting.base}\n  id: m\n  key_file: k\n`), ["check"], { HOME: homeWith({ k: "kk-secret\n" }) });
		assert.equal(r.code, 2);
		assert.match(r.err, /answered with a redirect, which is not followed: base_url must be the final URL/);
		assert.ok(!/no answer/.test(r.err), "a redirect is not 'no answer'");
		assert.equal(redirecting.seen.length, 1, "a redirect is not followed with the key");
	} finally {
		await redirecting.close();
	}
	const keyRefused = await serve(lists([], 401));
	try {
		const r = await run(house(`model:\n  base_url: ${keyRefused.base}\n  id: m\n  key_file: k\n`), ["check"], { HOME: homeWith({ k: "kk-secret\n" }) });
		assert.equal(r.code, 2);
		assert.match(r.err, /the server refused the key in ~\/\.config\/bots\/k/);
		assert.ok(!r.err.includes("kk-secret"));
	} finally {
		await keyRefused.close();
	}
	const gone = await serve(lists([]));
	await gone.close();
	const down = await run(house(`model:\n  base_url: ${gone.base}\n  id: m\n`), ["check"], { HOME: home });
	assert.equal(down.code, 2);
	assert.match(down.err, /ECONNREFUSED/);
	assert.match(down.err, /bots\.yaml itself is valid/);
	// With --no-probe nothing is asked.
	assert.equal((await run(house(`model:\n  base_url: ${gone.base}\n  id: m\n`), ["check", "--no-probe"], { HOME: home })).code, 0);
});

test("config check exits 1 with the error of a bad block, 1 with no block or no house, and 64 with another argument", async () => {
	const r = await run(house("model:\n  base_url: http://h/v1\n  id: m\n  thinking: huge\n"), ["check"], {});
	assert.equal(r.code, 1);
	assert.match(r.err, /model\.thinking must be one of/);
	assert.equal(r.out, "");
	assert.equal((await run(house(""), [], {})).code, 64);
	assert.equal((await run(house(""), ["check", "x"], {})).code, 64);
	const missing = path.join(os.tmpdir(), "pibots-cfgcli-no-such-house");
	const none = await run(missing, ["check"], {});
	assert.equal(none.code, 1);
	assert.match(none.err, new RegExp(`house ${missing} not found.*node src/cli.ts init ${missing}`));
	const noBlock = await run(house(""), ["check"], {});
	assert.equal(noBlock.code, 1);
	assert.match(noBlock.err, /^no model configured: choose one in Settings, Model \(or add a model block to bots\.yaml\)/);
	assert.equal(noBlock.out, "");
});

test("config check with a block and a warning prints the warning to stderr", async () => {
	const small = await run(house("model:\n  base_url: http://127.0.0.1:1/v1\n  id: m\n  context_window: 98304\n"), ["check", "--no-probe"], {});
	assert.equal(small.code, 0);
	assert.match(small.err, /^WARN model\.context_window is below 131072/);
});
