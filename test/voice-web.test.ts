// The web side of voice, through the plugin seams: GET /api/plugins/voice/status and its reasons, the single-use ticket, the upgrade's checks (path, Host, Origin, subprotocol, ticket), the socket carrying the
// page to the bridge, closing every socket, and the realtime connector against a fake voice server.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { fauxAssistantMessage, fauxText, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { listen } from "../src/web.ts";
import type { UpstreamEvents } from "../plugins/voice/bridge.ts";
import { realtimeConnector } from "../plugins/voice/upstream.ts";
import { VoiceError } from "../plugins/voice/speech.ts";
import { delivered, makeHouse, openRuntime, persona, sleep, until } from "./helpers.ts";
import { speaks, speechServer, voiceLoad } from "./voice-rig.ts";
import type { VoiceOpts } from "../plugins/voice/service.ts";

const TOKEN = "t".repeat(64);
const KEY = "VOICE-KEY-0123456789-abcdef";

const freePort = (): Promise<number> =>
	new Promise((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});

const home = (key?: string) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-pluginweb-"));
	fs.mkdirSync(path.join(dir, ".config", "bots"), { recursive: true });
	if (key !== undefined) fs.writeFileSync(path.join(dir, ".config", "bots", "voice_key"), key);
	return { HOME: dir };
};

/** A voice server that lists the model, speaks and counts what it was asked. */
const fakeVoice = (models: string[] = ["voice-model"], status = 200) =>
	speechServer((req, res, body) => {
		if (req.url === "/v1/models") {
			res.writeHead(status, { "content-type": "application/json" });
			return void res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
		}
		return speaks(480)(req, res);
	});

type Rig = Awaited<ReturnType<typeof setup>>;
async function setup(opts: { block?: string; env?: NodeJS.ProcessEnv; models?: string[]; status?: number; allowed?: string[]; voice?: VoiceOpts & { ticketMs?: number; pingMs?: number }; personas?: Record<string, string> } = {}) {
	const speech = await fakeVoice(opts.models, opts.status);
	const env = opts.env ?? home(KEY);
	const block = opts.block ?? `voice:\n  id: voice-model\n  base_url: ${speech.base}\n  key_file: voice_key\n  persona: chief\n`;
	const port = await freePort();
	const house = makeHouse(opts.personas ?? { chief: persona("Chief.", ""), }, `port: ${port}\n${opts.allowed ? `allowed_hosts: ${JSON.stringify(opts.allowed)}\n` : ""}${block}`);
	const faux: FauxResponseFactory[] = Array.from({ length: 4 }, () => (async () => fauxAssistantMessage([fauxText("ok")])) as FauxResponseFactory);
	const { ticketMs, pingMs, ...voice } = opts.voice ?? {};
	const t = await openRuntime(house, faux, { plugins: [voiceLoad({ env, ...voice })] });
	const web = await listen({ ...t.rt.config, port }, TOKEN, { plugins: { ...(ticketMs ? { ticketMs } : {}), ...(pingMs ? { pingMs } : {}) } });
	web.attach(t.rt);
	const base = `http://127.0.0.1:${port}`;
	const call = (route: string, init: RequestInit & { token?: string | null } = {}) =>
		fetch(base + route, { ...init, headers: { host: `127.0.0.1:${port}`, ...(init.token === null ? {} : { authorization: `Bearer ${init.token ?? TOKEN}` }) } });
	const close = async () => {
		await web.close();
		await t.rt.close();
		await speech.close();
	};
	return { ...t, house, web, port, base, call, speech, env, close };
}
const json = async (r: Response) => (await r.json()) as Record<string, any>;

/** Opens a socket the way the page does; resolves with it open, or with what refused it. */
function socket(r: Rig, o: { ticket?: string; protocols?: string[]; origin?: string | null; host?: string; path?: string } = {}): Promise<{ ws: WebSocket; messages: any[]; binary: Uint8Array[] } | { refused: string }> {
	return new Promise((resolve) => {
		const headers: Record<string, string> = { host: o.host ?? `127.0.0.1:${r.port}` };
		if (o.origin !== null) headers.origin = o.origin ?? `http://127.0.0.1:${r.port}`;
		const ws = new WebSocket(`ws://127.0.0.1:${r.port}${o.path ?? "/api/plugins/voice/socket"}`, o.protocols ?? ["bots-plugin", `ticket.${o.ticket ?? ""}`], { headers });
		const messages: any[] = [];
		const binary: Uint8Array[] = [];
		ws.on("message", (d, isBinary) => (isBinary ? binary.push(new Uint8Array(d as Buffer)) : messages.push(JSON.parse(String(d)))));
		ws.on("open", () => resolve({ ws, messages, binary }));
		ws.on("unexpected-response", (_q, res) => resolve({ refused: `${res.statusCode}` }));
		ws.on("error", (e) => resolve({ refused: e.message }));
	});
}
const ticket = async (r: Rig) => (await json(await r.call("/api/plugins/voice/socket/ticket", { method: "POST" }))).ticket as string;

// ---- GET /api/plugins/voice/status ----

test("without a voice block the status route says voice is off and the ticket route refuses; both need the token", async () => {
	const r = await setup({ block: "" });
	try {
		assert.equal((await r.call("/api/plugins/voice/status", { token: null })).status, 401);
		const off = await json(await r.call("/api/plugins/voice/status"));
		assert.equal(off.configured, false);
		assert.equal(off.reason, "off");
		assert.match(off.said, /docs\/voice\.md/);
		assert.equal((await r.call("/api/plugins/voice/socket/ticket", { method: "POST", token: null })).status, 401);
		assert.equal((await r.call("/api/plugins/voice/socket/ticket", { method: "POST" })).status, 404, "no voice block: the plugin has no socket");
		// The upgrade goes nowhere.
		assert.ok("refused" in (await socket(r, { ticket: "x" })));
	} finally {
		await r.close();
	}
});

test("a request handed on to another persona is not an answer that waits: the check says 0 waiting with only its note, and the page is told the note", async () => {
	let events!: UpstreamEvents;
	const r = await setup({ personas: { chief: persona("Chief.", ""), ops: persona("Ops.", "") }, voice: { connect: (e) => ((events = e), { send: () => {}, close: () => {} }) } });
	try {
		const page = await socket(r, { ticket: await ticket(r) });
		assert.ok("ws" in page);
		page.ws.send(JSON.stringify({ type: "hello", client: "page-0001" }));
		await until(() => page.messages.some((m) => m.type === "session"), 3000, "the session frame");
		events.message(JSON.stringify({ type: "session.created" }));
		page.ws.send(JSON.stringify({ type: "turn.begin" }));
		for (let i = 0; i < 30; i++) page.ws.send(new Uint8Array(960).fill(0x0b), { binary: true });
		page.ws.send(JSON.stringify({ type: "turn.end" }));
		await until(() => page.messages.some((m) => m.type === "turn" && m.state === "thinking"), 3000, "thinking");
		// The model asks for the request: the desk makes it in this very turn of the loop, so what follows is seen before the run it woke starts.
		events.message(JSON.stringify({ type: "response.created", response: { id: "r1" } }));
		events.message(JSON.stringify({ type: "response.function_call_arguments.done", response_id: "r1", call_id: "c1", name: "start_task", arguments: JSON.stringify({ question: "weather in Cary" }) }));
		events.message(JSON.stringify({ type: "response.done", response: { id: "r1" } }));
		const [asked] = delivered(r.house, "chief");
		r.rt.bus.emitBots("run.started", "chief", "RX", { consumed: [asked.meta.id] });
		r.rt.bus.emitBots("message.created", "ops", null, { id: "01HANDOFF", from: "chief", to: "ops", thread: "01HANDOFF", kind: "message", run: "RX" });
		r.rt.bus.emitBots("run.finished", "chief", "RX", { status: "succeeded", tainted: false, browsed: false });
		assert.equal((await json(await r.call("/api/plugins/voice/status"))).waiting, 0);
		await until(() => page.messages.some((m) => m.type === "ask.note"), 3000, "the note");
		assert.ok(page.messages.every((m) => m.type !== "answers" || m.items.length === 0));
		page.ws.close();
	} finally {
		await r.close();
	}
});

test("a configured house says so, with the persona, and names no host, model id or key", async () => {
	const r = await setup();
	try {
		const res = await r.call("/api/plugins/voice/status");
		assert.equal(res.headers.get("cache-control"), "no-store");
		const text = await res.text();
		assert.deepEqual(JSON.parse(text), { configured: true, persona: { id: "chief", name: "chief" }, busy: false, waiting: 0 });
		for (const secret of ["voice-model", KEY, String(r.speech.port), "voice_key"]) assert.ok(!text.includes(secret), secret);
	} finally {
		await r.close();
	}
});

test("each reason voice is not on is a code and a sentence: persona, key file, plain http, an unlisted model, a server that is down, a refused key", async () => {
	const reasonOf = async (r: Rig) => (await json(await r.call("/api/plugins/voice/status?check=1")));
	const cases: [string, Parameters<typeof setup>[0], string][] = [
		["a persona the house lacks", { block: "voice:\n  id: voice-model\n  base_url: http://127.0.0.1:9/v1\n  persona: ghost\n" }, "persona"],
		["a key file that is missing", { env: home() }, "key"],
		["a key over plain http to another computer", { block: "voice:\n  id: voice-model\n  base_url: http://studio.example.net/v1\n  key_file: voice_key\n  persona: chief\n" }, "plain-http"],
		["a model the server does not list", { models: ["another-model"] }, "model"],
		["a refused key", { status: 401 }, "refused"],
	];
	for (const [what, o, reason] of cases) {
		const r = await setup(o);
		try {
			const out = await reasonOf(r);
			assert.deepEqual([out.configured, out.reason, typeof out.said], [false, reason, "string"], what);
			assert.ok(!out.said.includes("example.net") && !out.said.includes("voice-model"), "no host or id");
		} finally {
			await r.close();
		}
	}
	const down = await setup({ block: "voice:\n  id: voice-model\n  base_url: http://127.0.0.1:1/v1\n  persona: chief\n" });
	try {
		assert.equal((await reasonOf(down)).reason, "unreachable");
	} finally {
		await down.close();
	}
});

test("the status route asks the server only with check=1; /api/personas lists the Voice page only with a voice block", async () => {
	const down = await setup({ block: "voice:\n  id: voice-model\n  base_url: http://127.0.0.1:1/v1\n  persona: chief\n" });
	try {
		assert.equal((await json(await down.call("/api/plugins/voice/status"))).configured, true, "no network without check: a server that is down is not found out yet");
		assert.equal((await json(await down.call("/api/plugins/voice/status?check=1"))).reason, "unreachable");
		assert.deepEqual((await json(await down.call("/api/personas"))).pages, [{ plugin: "voice", id: "talk", label: "Voice", module: "voice.js", styles: ["voice.css"], place: "sidebar" }]);
	} finally {
		await down.close();
	}
	const off = await setup({ block: "" });
	try {
		assert.deepEqual((await json(await off.call("/api/personas"))).pages, [], "no voice block: no Voice entry");
	} finally {
		await off.close();
	}
});

test("the plugin's page files are served open, by exact URL, as the files in its ui folder; nothing else under /ui/plugins/ opens", async () => {
	const r = await setup();
	try {
		const ui = path.join(import.meta.dirname, "..", "plugins", "voice", "ui");
		for (const [name, type] of [["voice.js", "text/javascript; charset=utf-8"], ["tap.js", "text/javascript; charset=utf-8"], ["voice.css", "text/css; charset=utf-8"]]) {
			const res = await r.call(`/ui/plugins/voice/${name}`, { token: null });
			assert.equal(res.status, 200, name);
			assert.equal(res.headers.get("content-type"), type);
			assert.equal(res.headers.get("x-content-type-options"), "nosniff");
			assert.equal(await res.text(), fs.readFileSync(path.join(ui, name), "utf8"));
		}
		for (const miss of ["/ui/plugins/voice/nope.js", "/ui/plugins/voice/../index.ts", "/ui/plugins/other/voice.js", "/ui/plugins/voice/index.ts"]) assert.equal((await r.call(miss, { token: null })).status, 401, miss);
	} finally {
		await r.close();
	}
});

// ---- the ticket and the upgrade ----

test("a ticket works once, and not after 30 seconds; at most eight wait", async () => {
	const r = await setup({ voice: { ticketMs: 150 } });
	try {
		const t = await json(await r.call("/api/plugins/voice/socket/ticket", { method: "POST" }));
		assert.equal(typeof t.ticket, "string");
		assert.equal(t.expires_in, 0.15);
		const first = await socket(r, { ticket: t.ticket });
		assert.ok("ws" in first);
		(first as { ws: WebSocket }).ws.close();
		assert.deepEqual(await socket(r, { ticket: t.ticket }), { refused: "401" }, "spent");
		const late = await ticket(r);
		await sleep(200);
		assert.deepEqual(await socket(r, { ticket: late }), { refused: "401" }, "expired");
		const made = [];
		for (let i = 0; i < 8; i++) made.push(await r.call("/api/plugins/voice/socket/ticket", { method: "POST" }));
		assert.equal(made.at(-1)!.status, 200);
		assert.equal((await r.call("/api/plugins/voice/socket/ticket", { method: "POST" })).status, 429);
	} finally {
		await r.close();
	}
});

test("the upgrade is refused for a wrong or missing ticket, subprotocol, Origin, Host or path, and a good one echoes bots-plugin and never the ticket", async () => {
	const r = await setup({ allowed: ["box.example.ts.net:7766"] });
	try {
		// A refusal that comes before the ticket is looked at leaves it unspent, so the one ticket stands for each of those and then opens the good socket.
		const valid = await ticket(r);
		const refused = async (o: Parameters<typeof socket>[1], why: string) => {
			const out = await socket(r, { ticket: valid, ...o });
			assert.ok("refused" in out, why);
			return out.refused;
		};
		assert.equal(await refused({ ticket: "nope" }, "a ticket that was never made"), "401");
		assert.equal(await refused({ protocols: ["bots-plugin"] }, "no ticket offered"), "401");
		assert.equal(await refused({ protocols: ["ticket.x"] }, "no bots-plugin"), "401");
		assert.equal(await refused({ origin: null }, "no Origin"), "403");
		assert.equal(await refused({ origin: "http://evil.example" }, "another Origin"), "403");
		assert.equal(await refused({ origin: `https://127.0.0.1:${r.port}` }, "https on the loopback host"), "403");
		assert.equal(await refused({ host: "evil.example:7766" }, "a Host the house does not allow"), "403");
		assert.equal(await refused({ host: "box.example.ts.net:7766", origin: "http://box.example.ts.net:7766" }, "plain http at a tailnet host"), "403");
		assert.equal(await refused({ host: "box.example.ts.net:7766", origin: "https://other.example.ts.net:7766" }, "an Origin that is not the Host"), "403");
		const nowhere = await socket(r, { ticket: valid, path: "/api/other" });
		assert.ok("refused" in nowhere, "another path");
		const good = await socket(r, { ticket: valid });
		assert.ok("ws" in good);
		assert.equal((good as { ws: WebSocket }).ws.protocol, "bots-plugin");
		(good as { ws: WebSocket }).ws.close();
		const second = await ticket(r);
		const tail = await socket(r, { ticket: second, host: "box.example.ts.net:7766", origin: "https://box.example.ts.net:7766" });
		assert.ok("ws" in tail, "https at an allowed host");
		(tail as { ws: WebSocket }).ws.close();
	} finally {
		await r.close();
	}
});

test("an https host listed with :443 or without a port matches the Host a browser sends, which has no port, and its Origin", async () => {
	for (const listed of ["box.example.ts.net", "box.example.ts.net:443"]) {
		const r = await setup({ allowed: [listed] });
		try {
			const good = await socket(r, { ticket: await ticket(r), host: "box.example.ts.net", origin: "https://box.example.ts.net" });
			assert.ok("ws" in good, listed);
			(good as { ws: WebSocket }).ws.close();
			const other = await socket(r, { ticket: await ticket(r), host: "other.example.ts.net", origin: "https://other.example.ts.net" });
			assert.ok("refused" in other, `${listed}: another host`);
			const plain = await socket(r, { ticket: await ticket(r), host: "box.example.ts.net", origin: "http://box.example.ts.net" });
			assert.ok("refused" in plain, `${listed}: plain http`);
		} finally {
			await r.close();
		}
	}
});

test("a socket that says no hello is closed; a hello with a bad client id is ignored", async () => {
	const r = await setup({ voice: { helloMs: 100 } });
	try {
		const out = await socket(r, { ticket: await ticket(r) });
		assert.ok("ws" in out);
		const closed = new Promise<number>((resolve) => out.ws.on("close", resolve));
		out.ws.send(JSON.stringify({ type: "hello", client: "x" }));
		assert.equal(await closed, 1008);
	} finally {
		await r.close();
	}
});

test("the page talks to the bridge over the socket: hello, a turn, binary audio up, a second page is busy, and closing the server closes the sockets", async () => {
	const sent: Record<string, any>[] = [];
	let events!: UpstreamEvents;
	const r = await setup({ voice: { connect: (e) => ((events = e), { send: (d) => sent.push(JSON.parse(d)), close: () => {} }) } });
	try {
		const page = await socket(r, { ticket: await ticket(r) });
		assert.ok("ws" in page);
		page.ws.send(JSON.stringify({ type: "hello", client: "page-0001" }));
		await until(() => page.messages.some((m) => m.type === "session"), 3000, "the session frame");
		events.message(JSON.stringify({ type: "session.created" }));
		await until(() => sent.some((e) => e.type === "session.update"), 3000, "session.update");
		assert.equal((await json(await r.call("/api/plugins/voice/status"))).busy, true);
		page.ws.send(JSON.stringify({ type: "turn.begin" }));
		for (let i = 0; i < 30; i++) page.ws.send(new Uint8Array(960).fill(0x0b), { binary: true });
		page.ws.send(JSON.stringify({ type: "turn.end" }));
		await until(() => sent.some((e) => e.type === "response.create"), 3000, "response.create");
		assert.ok(sent.filter((e) => e.type === "input_audio_buffer.append").length >= 5);
		// Down: the model's audio arrives as binary.
		events.message(JSON.stringify({ type: "response.created", response: { id: "r1" } }));
		events.message(JSON.stringify({ type: "response.output_audio.delta", response_id: "r1", delta: Buffer.alloc(480).toString("base64") }));
		await until(() => page.binary.length === 1, 3000, "audio down");
		assert.equal(page.binary[0].length, 480);
		// A second page.
		const other = await socket(r, { ticket: await ticket(r) });
		assert.ok("ws" in other);
		other.ws.send(JSON.stringify({ type: "hello", client: "page-0002" }));
		await until(() => other.messages.some((m) => m.code === "busy"), 3000, "busy");
		// A frame over 64 KB closes the socket (ws's own limit).
		const closed = new Promise<number>((resolve) => page.ws.on("close", resolve));
		page.ws.send(new Uint8Array(70_000), { binary: true });
		assert.equal(await closed, 1009);
		// Nothing a page was sent holds the token or the key.
		for (const m of [...page.messages, ...other.messages]) assert.ok(!JSON.stringify(m).includes(KEY) && !JSON.stringify(m).includes(TOKEN));
	} finally {
		await r.close();
	}
});

test("closing the server closes upgraded sockets, which closeAllConnections does not reach", async () => {
	const r = await setup();
	const page = await socket(r, { ticket: await ticket(r) });
	assert.ok("ws" in page);
	const closed = new Promise<void>((resolve) => page.ws.on("close", () => resolve()));
	await r.close();
	await closed;
});

// ---- the connector ----

test("the realtime connector opens <base>/realtime?model= with the key as a subprotocol, passes events and the close code on, and refuses a key it must not send", async () => {
	const seen: { url?: string; protocols?: string } = {};
	const server = http.createServer();
	const wss = new WebSocketServer({ server, handleProtocols: (set) => (set.has("realtime") ? "realtime" : false) });
	wss.on("connection", (ws, req) => {
		seen.url = req.url;
		seen.protocols = String(req.headers["sec-websocket-protocol"]);
		ws.send(JSON.stringify({ type: "session.created" }));
		ws.on("message", (d) => ws.send(String(d)));
		setTimeout(() => ws.close(1013, "session_limit"), 100);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/v1`;
	try {
		const got: string[] = [];
		const closes: [number, string][] = [];
		const up = realtimeConnector({ id: "voice-model", baseUrl: base, keyFile: "voice_key" }, home(KEY))({ open: () => got.push("open"), message: (d) => got.push(d), close: (c, r) => closes.push([c, r]) });
		await until(() => got.includes('{"type":"session.created"}'), 3000, "an event");
		up.send('{"type":"ping"}');
		await until(() => got.includes('{"type":"ping"}'), 3000, "the echo");
		await until(() => closes.length === 1, 3000, "the close");
		assert.deepEqual(closes[0], [1013, "session_limit"]);
		assert.equal(seen.url, "/v1/realtime?model=voice-model");
		assert.equal(seen.protocols, `realtime, openai-insecure-api-key.${KEY}`);
		assert.deepEqual(got[0], "open");
		// No key_file: only the realtime subprotocol, and no key anywhere.
		const plain: string[] = [];
		realtimeConnector({ id: "voice-model", baseUrl: base }, home())({ open: () => {}, message: () => {}, close: () => {} });
		await until(() => seen.protocols === "realtime", 3000, "no key sent");
		void plain;
		// The key's file is missing, or its use would go over plain http to another computer: no connection at all.
		assert.throws(() => realtimeConnector({ id: "m", baseUrl: base, keyFile: "voice_key" }, home())({ open: () => {}, message: () => {}, close: () => {} }), (e: VoiceError) => e.code === "no-key");
		assert.throws(() => realtimeConnector({ id: "m", baseUrl: "http://studio.example.net/v1", keyFile: "voice_key" }, home(KEY))({ open: () => {}, message: () => {}, close: () => {} }), (e: VoiceError) => e.code === "plain-http");
	} finally {
		for (const c of wss.clients) c.terminate();
		await new Promise((resolve) => server.close(resolve));
	}
});

test("an allowed_hosts entry `name:443` matches the Host `name` on the ordinary routes too, one rule for both", async () => {
	const r = await setup({ allowed: ["box.example.ts.net:443"] });
	try {
		// fetch would put the URL's own host in the header: the Host is sent as written.
		const via = (host: string) =>
			new Promise<number>((resolve, reject) => {
				const q = http.request({ host: "127.0.0.1", port: r.port, path: "/api/plugins/voice/status", headers: { host, authorization: `Bearer ${TOKEN}` } }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
				q.on("error", reject);
				q.end();
			});
		assert.equal(await via("box.example.ts.net"), 200);
		assert.equal(await via("other.example.ts.net"), 403);
	} finally {
		await r.close();
	}
});
