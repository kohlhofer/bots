// Second round of page-state fixes: the app form's keys, the event stream's generations, the feedback buttons, a missing file,
// stale notes and links, a transcript under another run, and the saving of an app. (The delete modal, the gate, the flash and the
// scroll sampling are in ui-main.test.ts, which runs main.js.) The real modules over a fake document and a fake fetch.
import assert from "node:assert/strict";
import { test } from "node:test";
import { eventStream, findAll, fire, mod, pageText, persona, settle, startPage } from "./ui-dom.ts";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const everything = { weeks: [], personas: [], runs: [], messages: [], approvals: [], tasks: [], sessions: [], feedback: [], skills: [], archived: [], running: [], pending: [], connections: [], invalid: {} };
const connInfo = (over: Record<string, unknown> = {}) => ({ store: "", invalid: {}, local: true, version: "v1", writable: true, file: "f", ...over });

/** A running event stream over a fake fetch: each /api/events answers with a stream the test pushes frames into. */
async function streamPage(t: Parameters<typeof startPage>[0]) {
	const started = await startPage(t);
	const { S } = await mod("state");
	const net = await mod("net");
	const events = await mod("events");
	const streams: ReturnType<typeof eventStream>[] = [];
	let next: (() => unknown) | null = null;
	started.page.on("GET", "/api/events", () => { if (next) { const n = next; next = null; return n(); } const s = eventStream(); streams.push(s); return s.response; });
	net.setToken("t");
	S.status = { model: "ok" };
	const opened = () => started.page.calls.filter((c) => c.path === "/api/events").length;
	const { connection } = await mod("state");
	return { ...started, S, connection, net, events, streams, opened, answerNext: (f: () => unknown) => { next = f; } };
}
const live = (id: string) => ({ source: "bots", type: "run.started", persona: id, run: "r-" + id });

test("4: Forget token stops the running event loop and cancels its reader; a late frame is not dispatched", async (t) => {
	const p = await streamPage(t);
	const running = p.events.stream();
	await settle(5);
	assert.equal(p.streams.length, 1);
	p.streams[0].send(live("a"));
	await settle(5);
	assert.ok(p.S.live.a, "a frame before Forget is dispatched");
	p.events.forget();
	await running;
	await settle(5);
	assert.ok(p.streams[0].closed(), "the reader is cancelled");
	try { p.streams[0].send(live("b")); } catch { /* a cancelled stream takes nothing */ }
	await settle(5);
	assert.equal(p.S.live.b, undefined, "nothing is dispatched after Forget");
	assert.equal(p.opened(), 1, "and the loop does not reconnect");
});

test("4: a new stream() makes the older loop stop after its next read", async (t) => {
	const p = await streamPage(t);
	const first = p.events.stream();
	await settle(5);
	p.net.setToken("new");
	const second = p.events.stream();
	await settle(5);
	p.streams[0].send(live("old"));
	await first;
	assert.equal(p.S.live.old, undefined, "the old loop dispatched nothing");
	p.streams[1].send(live("new"));
	await settle(5);
	assert.ok(p.S.live.new);
	p.events.forget();
	await second;
});

test("4: a 401 on the reconnect is a refused token, not an endless retry", async (t) => {
	const p = await streamPage(t);
	p.answerNext(() => ({ status: 401, json: {} }));
	await p.events.stream();
	assert.equal(p.net.token, "", "forget ran");
	assert.equal(p.opened(), 1, "no retry");
	assert.equal(p.timers.pending(), 0, "and no wait before one");
});

test("5: a dropped stream is down and keeps the last status, and reconnects (what the reconnect reads again: web/app/controller.test.tsx, \"refreshes\")", async (t) => {
	const p = await streamPage(t);
	p.page.on("GET", /^\/api\/(?!events)/, () => everything);
	p.page.on("POST", /^\/api\//, () => ({ ok: true }));
	p.answerNext(() => { throw new Error("down"); });
	const running = p.events.stream();
	await settle(5);
	assert.equal(p.connection(), "down", "the sidebar reads Reconnecting…");
	assert.deepEqual(p.S.status, { model: "ok" }, "the last status stays");
	await p.timers.run();   // the wait before the reconnect
	await settle(5);
	assert.equal(p.streams.length, 1, "it reconnected");
	assert.equal(p.connection(), "up");
	p.events.forget();
	await running;
});

test("8b: clearing the secret fields clears an app's sign-in link; a refresh that turns the app ready does too, but a reconnect on a ready app keeps its link", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const { connState, clearSecretFields } = await mod("conn");
	const { loadConnections } = await mod("data");
	connState.git = { open: true, confirm: true, msg: "m", url: "https://p/auth" };
	clearSecretFields();
	assert.equal(connState.git.url, "");
	const run = async (before: string, after: string) => {
		connState.git = { url: "https://p/auth" };
		S.connections = [{ name: "git", status: before }];
		page.on("GET", "/api/connections", () => ({ connections: [{ name: "git", status: after }], invalid: {} }));
		await loadConnections();
		return connState.git.url;
	};
	assert.equal(await run("needs_connect", "ready"), "", "became ready: link gone");
	assert.equal(await run("needs_connect", "needs_connect"), "https://p/auth", "still waiting: link stays");
	assert.equal(await run("ready", "ready"), "https://p/auth", "a reconnect of a ready app keeps its link");
});

// 8d, a notice marked done only when the server took its Dismiss: web/home/Home.test.tsx.

// 9, a transcript for a run he has left is never shown on another run's page: each run's transcript is its own query (web/runs/Runs.test.tsx).
// The Runs list and a run's page (the warn class for a run that stopped partway, the results the model stopped seeing): web/runs/Runs.test.tsx.

