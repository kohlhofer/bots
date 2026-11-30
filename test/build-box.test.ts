// The model proxy of a build in a container (src/build-box.ts): CONNECT to the model's host and port and nothing else; for a model
// over plain http, requests to its origin and nothing else. Loopback servers only.
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { test } from "node:test";
import { modelEnv, sh, startModelProxy } from "../src/build-box.ts";

const listen = (s: net.Server) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as net.AddressInfo).port)));

function connect(proxy: string, target: string): Promise<string> {
	const [h, p] = proxy.split(":");
	return new Promise((resolve) => {
		const c = net.connect(Number(p), h, () => c.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
		let got = "";
		c.on("data", (d) => {
			got += d;
			if (got.includes("\r\n\r\n") && got.startsWith("HTTP/1.1 200")) c.write("ping");
			if (got.endsWith("pong") || !got.startsWith("HTTP/1.1 200")) (c.end(), resolve(got));
		});
		c.on("error", () => resolve(got));
	});
}

test("CONNECT reaches the model's host and port, resolved by the proxy; any other target is refused and listed", async (t) => {
	const echo = net.createServer((s) => s.on("data", () => s.write("pong")));
	const port = await listen(echo);
	t.after(() => echo.close());
	const proxy = await startModelProxy(`https://model.test:${port}/v1`, async (h) => (h === "model.test" ? ["127.0.0.1"] : []));
	t.after(() => proxy.close());
	assert.match(await connect(proxy.address, `model.test:${port}`), /^HTTP\/1\.1 200 Connection Established\r\n\r\npong$/);
	assert.match(await connect(proxy.address, `127.0.0.1:${port}`), /^HTTP\/1\.1 403/, "the address itself is not the model's name");
	assert.match(await connect(proxy.address, "example.com:443"), /^HTTP\/1\.1 403/);
	assert.deepEqual(proxy.refused(), [`CONNECT 127.0.0.1:${port}`, "CONNECT example.com:443"]);
});

test("a model over plain http: requests to its origin are forwarded with its Host; others and https models' plain requests are refused", async (t) => {
	const seen: string[] = [];
	const model = http.createServer((q, r) => (seen.push(`${q.method} ${q.url} ${q.headers.host}`), r.end("ok")));
	const port = await listen(model);
	t.after(() => model.close());
	const proxy = await startModelProxy(`http://127.0.0.1:${port}/v1`);
	t.after(() => proxy.close());
	const via = (url: string) =>
		new Promise<{ status: number; body: string }>((resolve) => {
			const [h, p] = proxy.address.split(":");
			http.get({ host: h, port: Number(p), path: url }, (r) => {
				let body = "";
				r.on("data", (d) => (body += d));
				r.on("end", () => resolve({ status: r.statusCode ?? 0, body }));
			});
		});
	assert.deepEqual(await via(`http://127.0.0.1:${port}/v1/models`), { status: 200, body: "ok" });
	assert.deepEqual(seen, [`GET /v1/models 127.0.0.1:${port}`]);
	assert.equal((await via("http://example.com/x")).status, 403);
	const tls = await startModelProxy("https://model.test/v1", async () => ["127.0.0.1"]);
	t.after(() => tls.close());
	const [h, p] = tls.address.split(":");
	const status = await new Promise<number>((resolve) => http.get({ host: h, port: Number(p), path: "http://model.test/v1" }, (r) => (r.resume(), resolve(r.statusCode ?? 0))));
	assert.equal(status, 403, "an https model is reached only by CONNECT");
});

test("every proxy variable points at the guest's connection leg, and a word for sh keeps its quotes", () => {
	const env = modelEnv();
	for (const k of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY"]) assert.equal(env[k], "http://127.0.0.1:3129", k);
	assert.equal(env.NODE_USE_ENV_PROXY, "1");
	assert.equal(sh("it's"), `'it'\\''s'`);
});
