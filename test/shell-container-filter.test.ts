// The host list of a container command (src/shell-container.ts, the proxy filter) must fail closed: a request head that is not exactly a
// CONNECT to a listed host never reaches the egress, whatever the egress's own parser would have made of it. A local server stands in
// for the public host and counts the connections that reach it.
import assert from "node:assert/strict";
import net from "node:net";
import { test, type TestContext } from "node:test";
import { rig, script, spec } from "./shell-rig.ts";

/** Sends one request head, shaped by the case's name, and prints the first line of the answer (or "none"). */
const RAW = `
const net = require("node:net");
const [port, name, target, echo] = process.argv.slice(2);
const t = target + ":" + echo;
const heads = {
	leadingCRLF: "\\r\\nCONNECT " + t + " HTTP/1.1\\r\\nHost: " + t + "\\r\\n\\r\\n",
	leadingCRLFs: "\\r\\n\\r\\n\\r\\nCONNECT " + t + " HTTP/1.1\\r\\n\\r\\n",
	bareLF: "CONNECT " + t + " HTTP/1.1\\nHost: " + t + "\\n\\n",
	doubleSpace: "CONNECT  " + t + " HTTP/1.1\\r\\nHost: " + t + "\\r\\n\\r\\n",
	tab: "CONNECT\\t" + t + " HTTP/1.1\\r\\nHost: " + t + "\\r\\n\\r\\n",
	lowercase: "connect " + t + " HTTP/1.1\\r\\nHost: " + t + "\\r\\n\\r\\n",
	absoluteGet: "GET http://" + t + "/ HTTP/1.1\\r\\nHost: " + t + "\\r\\n\\r\\n",
	over8k: "CONNECT " + t + " HTTP/1.1\\r\\nX: " + "a".repeat(9000) + "\\r\\n\\r\\n",
	over8kOpen: "CONNECT " + t + " HTTP/1.1\\r\\nX: " + "a".repeat(9000),
	http2: "CONNECT " + t + " HTTP/2.0\\r\\n\\r\\n",
	bareCRInHead: "CONNECT " + t + " HTTP/1.1\\r\\nX: a\\rb\\r\\n\\r\\n",
	foldedHeader: "CONNECT " + t + " HTTP/1.1\\r\\nX: a\\r\\n b\\r\\n\\r\\n",
	pipelined: "CONNECT pub.test:" + echo + " HTTP/1.1\\r\\n\\r\\nCONNECT " + t + " HTTP/1.1\\r\\n\\r\\n",
	ok11: "CONNECT " + t + " HTTP/1.1\\r\\nHost: " + t + "\\r\\n\\r\\n",
	ok10: "CONNECT " + t + " HTTP/1.0\\r\\n\\r\\n",
};
const s = net.connect(Number(port), "127.0.0.1");
let all = "";
s.on("data", (d) => (all += d));
s.on("close", () => (console.log(name + " " + (all.split("\\r\\n")[0] || "none")), process.exit(0)));
s.on("error", () => {});
s.write(heads[name]);
setTimeout(() => s.end(), 1500);
`;

/** A server that counts the connections made to it, and lets them be. */
async function counting(t: TestContext) {
	let n = 0;
	const s = net.createServer((c) => (n++, c.on("error", () => {}), c.pipe(c)));
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	t.after(() => s.close());
	return { port: (s.address() as net.AddressInfo).port, count: () => n };
}

const REFUSED = ["leadingCRLF", "leadingCRLFs", "bareLF", "doubleSpace", "tab", "lowercase", "absoluteGet", "over8k", "over8kOpen", "http2", "bareCRInHead", "foldedHeader"];

test("a request head that is not exactly a CONNECT to a listed host is refused and never reaches the egress, with hosts listed and with none", async (t) => {
	const echo = await counting(t);
	const { house, dir, boxes, port } = await rig(t, { egress: { port: echo.port, allow: ["127.0.0.1"], resolve: (_h, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]) } });
	const raw = script(dir, "raw.cjs", RAW);
	// Listed: other.test is not on the list; the one case on a listed target is the head over 8 KB, which is refused for its size.
	const listed = await boxes.run(house, "kb", spec(), REFUSED.map((c) => `${raw} ${port} ${c} ${c === "over8k" || c === "over8kOpen" ? "pub.test" : "other.test"} ${echo.port}`).join("; "), 60_000, undefined, undefined, { hosts: ["pub.test"] });
	for (const c of REFUSED) {
		const line = listed.stdout.split("\n").find((l) => l.startsWith(`${c} `));
		assert.ok(line && !/ 200 /.test(line) && !/ 2\d\d/.test(line.slice(c.length)), `${c}: ${line}\n${listed.stderr}`);
	}
	assert.equal(echo.count(), 0, `a connection reached the target (hosts listed): ${listed.stdout}`);
	// None listed: the same heads, aimed at a name that would otherwise pass.
	const none = await boxes.run(house, "kb", spec(), REFUSED.map((c) => `${raw} ${port} ${c} pub.test ${echo.port}`).join("; "), 60_000, undefined, undefined, { hosts: [] });
	for (const c of REFUSED) {
		const line = none.stdout.split("\n").find((l) => l.startsWith(`${c} `));
		assert.ok(line && !/ 200 /.test(line), `${c}: ${line}`);
	}
	assert.equal(echo.count(), 0, `a connection reached the target (none listed): ${none.stdout}`);
});

test("a listed host still works, over HTTP/1.1 and HTTP/1.0; a second head pipelined behind it is refused, and reaches nowhere", async (t) => {
	const echo = await counting(t);
	const { house, dir, boxes, port } = await rig(t, { egress: { port: echo.port, allow: ["127.0.0.1"], resolve: (_h, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]) } });
	const raw = script(dir, "raw.cjs", RAW);
	const r = await boxes.run(house, "kb", spec(), ["ok11", "ok10"].map((c) => `${raw} ${port} ${c} pub.test ${echo.port}`).join("; "), 30_000, undefined, undefined, { hosts: ["pub.test"] });
	assert.deepEqual(r.stdout.split("\n"), ["ok11 HTTP/1.1 200 Connection Established", "ok10 HTTP/1.1 200 Connection Established"], r.stderr);
	assert.equal(echo.count(), 2);
	const p = await boxes.run(house, "kb", spec(), `${raw} ${port} pipelined other.test ${echo.port}`, 30_000, undefined, undefined, { hosts: ["pub.test"] });
	assert.match(p.stdout, /^pipelined HTTP\/1\.1 403/);
	assert.equal(echo.count(), 2, "no connection was made");
});
