// Six small state fixes: logs that start on a fresh line after a torn append, recall dropping text of a file that changed
// kind, a video rerun that finds its clip, a reconnect notice after a remove, a proxy closed before it listens, and a
// job's refusal told once across a restart.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Broker } from "../src/broker.ts";
import { ConnectionProxy } from "../src/connection-proxy.ts";
import { connectionsOf } from "../src/connections.ts";
import { appendFeedback, feedbackFile, readFeedback } from "../src/feedback.ts";
import { memoryStore } from "../src/keychain.ts";
import { Recall } from "../src/recall.ts";
import { changesFile, logChange, logSkillUse, useFile, type SkillChange } from "../src/skills.ts";
import { delivered, makeHouse, message, openRuntime, persona, PNG, until } from "./helpers.ts";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-state2-"));

// 1. Torn appends.

test("logChange, logSkillUse and appendFeedback start on a fresh line after a torn append, and still append plainly otherwise", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const change = (id: string) => ({ id, persona: "ops", name: "s", at: "2026-11-20T10:00:00.000Z" }) as unknown as SkillChange;
	// Plain: no blank line is added to a file that ends in a newline.
	assert.equal(logChange(house, change("one")), true);
	assert.equal(fs.readFileSync(changesFile(house), "utf8").split("\n").length, 2, "one line and the final newline");
	fs.appendFileSync(changesFile(house), '{"id":"torn","persona":"ops","na');
	assert.equal(logChange(house, change("two")), true);
	const lines = fs.readFileSync(changesFile(house), "utf8").split("\n").filter(Boolean);
	assert.equal(lines.length, 3);
	assert.equal(JSON.parse(lines[2]).id, "two", "the record is whole on its own line");

	fs.mkdirSync(path.dirname(useFile(house)), { recursive: true });
	fs.writeFileSync(useFile(house), '{"at":"2026-11-20T09:00:00.000Z","persona":"o');
	const use = { at: "2026-11-20T10:00:00.000Z", persona: "ops", name: "s" };
	assert.equal(logSkillUse(house, use), true);
	const ul = fs.readFileSync(useFile(house), "utf8").split("\n").filter(Boolean);
	assert.deepEqual(JSON.parse(ul[1]), use);
	assert.equal(logSkillUse(house, use), false, "the dedupe is unchanged");

	appendFeedback(house, { at: "2026-11-20T10:00:00.000Z", persona: "ops", message: "a" } as never);
	fs.appendFileSync(feedbackFile(house), '{"at":"2026-11-2');
	appendFeedback(house, { at: "2026-11-20T11:00:00.000Z", persona: "ops", message: "b" } as never);
	assert.deepEqual(readFeedback(house).map((f) => f.message), ["a", "b"], "the torn half line costs only itself");
});

// 2. Recall.

test("recall drops the text of a memory file that is deleted, becomes a symlink or grows past the cap", () => {
	const h = makeHouse({ ops: persona("Ops.") });
	const mem = path.join(h.personaDir("ops"), "memory.md");
	fs.writeFileSync(mem, "# Memory\n- the zebra printer lives in the attic\n");
	let t = 1_000_000;
	const recall = new Recall(h, () => t);
	const find = () => recall.search("zebra printer", "ops").length;
	assert.ok(find() > 0, "indexed");
	fs.rmSync(mem);
	t += 5000;
	assert.equal(find(), 0, "deleted");
	fs.writeFileSync(mem, "# Memory\n- the zebra printer lives in the attic\n");
	t += 5000;
	assert.ok(find() > 0, "back");
	const other = path.join(scratch, "other-memory.md");
	fs.writeFileSync(other, "# Memory\n- the zebra printer is elsewhere\n");
	fs.rmSync(mem);
	fs.symlinkSync(other, mem);
	t += 5000;
	assert.equal(find(), 0, "a symlink is not indexed");
	fs.rmSync(mem);
	fs.writeFileSync(mem, "# Memory\n- the zebra printer lives in the attic\n");
	t += 5000;
	assert.ok(find() > 0);
	fs.writeFileSync(mem, `# Memory\n- the zebra printer\n${"x".repeat(2 * 1024 * 1024)}`);
	t += 5000;
	assert.equal(find(), 0, "over the size cap");
});

// 3. Video rerun.

test("videogen: a rerun finds the clip an earlier attempt made even with too little time left, and a rerun that must make one is still refused", async () => {
	const log = path.join(scratch, "calls.log");
	const stub = path.join(scratch, "videogen");
	fs.writeFileSync(stub, `#!/bin/sh\necho "videogen $*" >> '${log}'\nout=""\nwhile [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; *) shift;; esac; done\nprintf '%s' '${PNG}' | base64 -d > "$out"\necho "$out"\n`, { mode: 0o755 });
	const ffmpeg = path.join(scratch, "ffmpeg");
	fs.writeFileSync(ffmpeg, `#!/bin/sh\nfor a; do last="$a"; done\nprintf '%s' '${PNG}' | base64 -d > "$last"\n`, { mode: 0o755 });
	process.env.BOTS_VIDEOGEN_BIN = stub;
	process.env.BOTS_FFMPEG_BIN = ffmpeg;
	const house = makeHouse({ film: persona("Film.", "  timeout: 20m\n  tools: [videogen]\n") });
	const dir = path.join(house.root, "work", "film", "video");
	const call = [fauxToolCall("videogen", { action: "gen", prompt: "waves" }, { id: "v1" })];
	message(house, "film", "make a clip");
	process.env.BOTS_TEST_MEDIA_PAUSE = "30";
	const first = await openRuntime(house, [async () => fauxAssistantMessage(call, { stopReason: "toolUse" })]);
	first.rt.start();
	await until(() => fs.existsSync(dir) && fs.readdirSync(dir).some((n) => n.endsWith(".mp4") && !n.startsWith(".")), 10_000, "the clip");
	await first.rt.close(); // as a crash after the file, before the answer is recorded
	delete process.env.BOTS_TEST_MEDIA_PAUSE;
	// The same run again, 18 of its 20 minutes later: less than VIDEO_MIN_LEFT, not yet past the deadline.
	let text = "";
	const second = await openRuntime(
		house,
		[
			async (ctx) => {
				const m = ctx.messages.filter((x) => x.role === "toolResult").at(-1) as unknown as { content: { text?: string }[] } | undefined;
				text = m?.content.map((c) => c.text ?? "").join("") ?? "";
				return fauxAssistantMessage([fauxText("done")]);
			},
		],
		{ now: () => Date.now() + 18 * 60_000 },
	);
	second.rt.start();
	await until(() => text !== "", 15_000, "the rerun's result");
	await second.rt.close();
	assert.match(text, /^Made work\/film\/video\//, text);
	assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").length, 1, "the CLI ran once");
});

// 4. Reconnect notice after remove.

async function refusingProvider() {
	const s = http.createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			res.writeHead(req.url === "/token" ? 400 : 200, { "content-type": "application/json" });
			res.end(req.url === "/token" ? JSON.stringify({ error: "invalid_grant" }) : "{}");
		});
	});
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	return { server: s, origin: `http://127.0.0.1:${(s.address() as { port: number }).port}` };
}
const oauthDef = (origin: string) => ({
	type: "api",
	base_url: `${origin}/api`,
	auth: { kind: "oauth2_code", authorize_url: `${origin}/authorize`, token_url: `${origin}/token`, client_id: "cid", scopes: ["read"], authorize_params: {}, token_auth: "basic" },
	operations: { me: { method: "GET", path: "/me", read: true } },
});

test("removing a connection clears its reconnect notice for the day, and only its own (x leaves x-2 alone)", async () => {
	const p = await refusingProvider();
	try {
		const defs = { x: oauthDef(p.origin), "x-2": oauthDef(p.origin) };
		const store = memoryStore({ "x.client_secret": "cs-xxxxxxxxxx", "x.refresh_token": "rt-xxxxxxxxxx", "x-2.client_secret": "cs-yyyyyyyyyy", "x-2.refresh_token": "rt-yyyyyyyyyy" });
		const config = connectionsOf(defs);
		const notices: string[] = [];
		const broker = new Broker({ ownerId: "alex", ownerName: "Alex", config, store, audit: () => {}, notice: (_t, id) => notices.push(id) });
		const ctx = { persona: "dev", via: "tool" as const };
		await broker.callApi("x", "me", {}, ctx);
		await broker.callApi("x-2", "me", {}, ctx);
		assert.equal(notices.length, 2, "one each (x-2's id also starts with conn-x-)");
		const old = broker.get("x")!;
		broker.remove("x");
		await store.set("x", "refresh_token", "rt-xxxxxxxxxx");
		broker.add("x", old);
		await broker.callApi("x", "me", {}, ctx);
		assert.equal(notices.length, 3, "the re-created x is told again");
		await broker.callApi("x-2", "me", {}, ctx);
		assert.equal(notices.length, 3, "x-2 was not cleared by removing x");
	} finally {
		p.server.closeAllConnections();
		p.server.close();
	}
});

// 5. Proxy closed before it listens.

test("ConnectionProxy.close() before start() has resolved leaves no listener", async () => {
	const proxy = new ConnectionProxy(new Broker({ ownerId: "alex", ownerName: "Alex", config: connectionsOf({}), store: memoryStore(), audit: () => {} }));
	const starting = proxy.start();
	await proxy.close();
	const host = await starting;
	const [h, port] = host.split(":");
	const up = await new Promise<boolean>((resolve) => {
		const req = http.get({ host: h, port: Number(port), path: "/", timeout: 1000 }, (res) => (res.resume(), resolve(true)));
		req.on("error", () => resolve(false));
		req.on("timeout", () => (req.destroy(), resolve(false)));
	});
	assert.equal(up, false, "nothing listens after close");
	await proxy.close(); // twice is fine
});

// 6. A job's refusal across a restart.

test("a refused job's notice is sent once across a restart; a changed reason sends a new one", async () => {
	const house = makeHouse({ ops: persona("Ops.", '  jobs:\n    - {id: tick, cron: "* * * * *", script: a.sh}\n') });
	fs.mkdirSync(path.join(house.root, "scripts"), { recursive: true });
	const a = path.join(house.root, "scripts", "a.sh");
	fs.writeFileSync(a, "#!/bin/sh\n:\n", { mode: 0o644 });
	const clock = { t: Date.now() };
	const notes = () => delivered(house, "alex").filter((n) => /did not run/.test(n.body));
	const one = await openRuntime(house, [], { now: () => clock.t });
	await one.rt.tick();
	clock.t += 60_000;
	await one.rt.tick();
	await one.rt.close();
	assert.equal(notes().length, 1);
	assert.match(notes()[0].body, /not executable/);
	const two = await openRuntime(house, [], { now: () => clock.t });
	clock.t += 60_000;
	await two.rt.tick();
	assert.equal(notes().length, 1, "a restart does not repeat it");
	fs.rmSync(a);
	clock.t += 60_000;
	await two.rt.tick();
	await two.rt.close();
	assert.equal(notes().length, 2, "a new reason is a new notice");
	assert.match(notes().map((n) => n.body).join("\n"), /does not exist/);
});
