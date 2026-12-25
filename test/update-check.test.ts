// The weekly look for a newer release (src/update-check.ts), its key `check_updates` in bots.yaml, its place in GET /api/status, and the proof a
// program asks for before it sends the token (src/prove.ts). GitHub is a stand-in.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseConfig } from "../src/config.ts";
import { changeLabels, changeOps } from "../src/settings-fields.ts";
import { UpdateCheck, type UpdateCheckOpts } from "../src/update-check.ts";
import type { Copy, Fetch } from "../src/release.ts";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { checkListener } from "../src/prove.ts";
import { rig, TOKEN } from "./settings-rig.ts";
import { until } from "./helpers.ts";

const COPY: Copy = { kind: "installed", root: "/x/bots", tag: "v1.2.0", dir: "/x/bots/versions/v1.2.0" };
const DAY = 24 * 60 * 60_000;

function check(t: { after(f: () => void): void }, over: Partial<UpdateCheckOpts> = {}) {
	const house = fs.mkdtempSync(path.join(os.tmpdir(), "bots-weekly-"));
	fs.mkdirSync(path.join(house, "runs"));
	t.after(() => fs.rmSync(house, { recursive: true, force: true }));
	const clock = { t: Date.parse("2026-12-25T10:00:00Z") };
	const gh = { tag: "v1.3.0", up: true, asked: [] as { url: string; init: unknown }[] };
	const fetch: Fetch = async (url, init) => {
		gh.asked.push({ url, init });
		if (!gh.up) throw new TypeError("fetch failed");
		return { ok: true, status: 200, json: async () => ({ tag_name: gh.tag, html_url: "https://example.invalid/r" }), text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
	};
	const make = () => new UpdateCheck({ house, copy: COPY, on: true, fetch, now: () => clock.t, log: () => {}, repo: "someone/bots", ...over });
	return { house, clock, gh, make };
}

test("it asks once a week, with nothing of the house in the request, and a restart neither asks again nor forgets", async (t) => {
	const { clock, gh, make } = check(t);
	const a = make();
	assert.equal(a.notice(), null);
	assert.equal(await a.look(), true);
	assert.deepEqual(a.notice(), { tag: "v1.3.0", url: "https://example.invalid/r" });
	assert.equal(gh.asked[0].url, "https://api.github.com/repos/someone/bots/releases/latest");
	assert.deepEqual((gh.asked[0].init as { headers: unknown }).headers, { accept: "application/vnd.github+json", "user-agent": "bots-update" });
	clock.t += 6 * DAY;
	const b = make();
	assert.equal(await b.look(), false);
	assert.equal(b.notice()?.tag, "v1.3.0");
	clock.t += DAY;
	assert.equal(await b.look(), true);
	assert.equal(gh.asked.length, 2);
});

test("offline it tries again a day later, and the newest version says nothing", async (t) => {
	const { clock, gh, make } = check(t);
	gh.up = false;
	const a = make();
	assert.equal(await a.look(), true);
	assert.equal(a.notice(), null);
	clock.t += DAY - 1;
	assert.equal(await a.look(), false);
	gh.up = true;
	gh.tag = "v1.2.0";
	clock.t += 1;
	assert.equal(await a.look(), true);
	assert.equal(a.notice(), null, "the version that runs is no news");
	assert.equal(a.checkedAt(), new Date(clock.t).toISOString());
});

test("without the owner's yes, or in a git clone, it never asks, and what an earlier yes found is not shown", async (t) => {
	const { gh, house, make } = check(t);
	await make().look();
	for (const over of [{ on: false }, { copy: { kind: "git", dir: "/src" } as Copy }]) {
		const c = new UpdateCheck({ house, copy: COPY, on: true, now: () => Date.now() + 90 * DAY, log: () => {}, firstMs: 0, fetch: async () => assert.fail("asked"), ...over });
		c.start();
		assert.equal(await c.look(), false);
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(c.notice(), null);
		c.stop();
	}
	assert.equal(gh.asked.length, 1);
});

test("check_updates is yes or no in bots.yaml, and the page's switch sets it", () => {
	assert.equal(parseConfig("check_updates: true\n", "/h", {}).checkUpdates, true);
	assert.equal(parseConfig("", "/h", {}).checkUpdates, undefined);
	assert.throws(() => parseConfig("check_updates: weekly\n", "/h", {}), /check_updates must be true or false/);
	assert.deepEqual(changeOps({ check_updates: false }), [{ kind: "set", path: ["check_updates"], value: false }]);
	assert.match(changeOps({ check_updates: "yes" }) as string, /must be yes or no/);
	assert.deepEqual(changeLabels({}, { check_updates: true }), ["Look for updates every week"]);
});

test("GET /api/status and the Updates card carry a newer release once the look found one, and the switch is staged as any setting", async () => {
	const fetch: Fetch = async () => ({ ok: true, status: 200, json: async () => ({ tag_name: "v1.3.0", html_url: "https://example.invalid/r" }), text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) });
	const r = await rig({ hooks: { copy: COPY, fetch } });
	try {
		assert.equal((await r.call("GET", "/api/status", undefined, { token: false })).body.update, null);
		assert.deepEqual((await r.get()).body.edit.fields.check_updates, { file: null, running: null });
		assert.equal((await r.call("POST", "/api/settings/change", { set: { check_updates: true } })).status, 200);
		assert.deepEqual((await r.get()).body.edit.fields.check_updates, { file: true, running: null });
	} finally {
		await r.close();
	}
	const on = await rig({ yaml: "check_updates: true\n", hooks: { copy: COPY, fetch }, prepare: (root) => {
		fs.mkdirSync(path.join(root, "runs"), { recursive: true });
		fs.writeFileSync(path.join(root, "runs/update-check.json"), JSON.stringify({ tried_at: Date.now(), checked_at: Date.now(), latest: { tag: "v1.3.0", url: "https://example.invalid/r" } }));
		return { house: path.join(root, "plugins"), repo: root };
	} });
	try {
		await until(async () => (await on.call("GET", "/api/status", undefined, { token: false })).body.update !== null);
		assert.deepEqual((await on.call("GET", "/api/status", undefined, { token: false })).body.update, { tag: "v1.3.0", url: "https://example.invalid/r" });
		const card = (await on.get()).body.update;
		assert.deepEqual([card.available, card.latest.tag], [true, "v1.3.0"]);
	} finally {
		await on.close();
	}
});

test("GET /api/prove answers this computer with an HMAC of the nonce and the port under the token, and nobody else", async () => {
	const r = await rig();
	try {
		const nonce = "ab".repeat(32);
		const ask = (q: string, headers: Record<string, string> = {}) => r.call("GET", `/api/prove${q}`, undefined, { token: false, headers });
		const got = await ask(`?nonce=${nonce}`);
		assert.equal(got.status, 200);
		assert.deepEqual(got.body, { proof: createHmac("sha256", TOKEN).update(`bots-prove-v1:${r.port}:${nonce}`).digest("hex") });
		assert.notEqual((await ask(`?nonce=${"cd".repeat(32)}`)).body.proof, got.body.proof);
		for (const q of ["", "?nonce=", "?nonce=xyz", `?nonce=${nonce}00`, `?nonce=${nonce.toUpperCase()}`]) assert.equal((await ask(q)).status, 400, q);
		assert.equal((await ask(`?nonce=${nonce}`, { "x-forwarded-for": "100.64.0.9" })).status, 403);
		assert.equal((await ask(`?nonce=${nonce}`, { origin: "http://evil.example" })).status, 403);
	} finally {
		await r.close();
	}
});

test("the command line shows its token to bots only: a stranger on the port, or one that passes the question on, gets nothing", async (t) => {
	const r = await rig();
	const seen: http.IncomingMessage[] = [];
	const stranger = http.createServer(async (req, res) => {
		seen.push(req);
		// It asks the real bots the same question and hands the answer back.
		const real = await fetch(`http://127.0.0.1:${r.port}${req.url}`);
		res.writeHead(real.status, { "content-type": "application/json" }).end(await real.text());
	});
	await new Promise<void>((ok) => stranger.listen(0, "127.0.0.1", ok));
	t.after(() => stranger.close());
	const port = (stranger.address() as AddressInfo).port;
	try {
		await checkListener(TOKEN, r.port);
		await assert.rejects(checkListener("x".repeat(64), r.port), /could not show that it is your bots/);
		await assert.rejects(checkListener(TOKEN, port), /your token was not sent/);
		assert.equal(seen.length, 1);
		assert.equal(seen[0].headers.authorization, undefined);
		assert.ok(!JSON.stringify(seen[0].rawHeaders).includes(TOKEN) && !seen[0].url!.includes(TOKEN));
		// The command itself: with the stranger on its port, `run` stops before the request or the token leaves.
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "bots-prove-"));
		t.after(() => fs.rmSync(home, { recursive: true, force: true }));
		fs.mkdirSync(path.join(home, "Bots"));
		fs.writeFileSync(path.join(home, "Bots/bots.yaml"), "");
		const { spawn } = await import("node:child_process");
		const run = (p: number) => new Promise<{ code: number | null; err: string }>((ok) => {
			const c = spawn(process.execPath, [path.join(import.meta.dirname, "../src/cli.ts"), "run", "ops"], { env: { PATH: process.env.PATH, HOME: home, BOTS_HOUSE: path.join(home, "Bots"), BOTS_PORT: String(p) } });
			let err = "";
			c.stderr.on("data", (d) => (err += d));
			c.on("close", (code) => ok({ code, err }));
		});
		const got = await run(port);
		assert.notEqual(got.code, 0);
		assert.match(got.err, /your token was not sent/);
		assert.equal(seen.length, 2, "only the question");
	} finally {
		await r.close();
	}
});
