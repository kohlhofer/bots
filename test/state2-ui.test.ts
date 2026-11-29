// Second round of page-state fixes: the app form's keys, the event stream's generations, the feedback buttons, a missing file,
// stale notes and links, a transcript under another run, and the saving of an app. (The delete modal, the gate, the flash and the
// scroll sampling are in ui-main.test.ts, which runs main.js.) The real modules over a fake document and a fake fetch.
import assert from "node:assert/strict";
import { test } from "node:test";
import { eventStream, findAll, fire, mod, pageText, persona, settle, startPage } from "./ui-dom.ts";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const everything = { weeks: [], personas: [], runs: [], messages: [], approvals: [], tasks: [], sessions: [], feedback: [], skills: [], archived: [], running: [], pending: [], connections: [], invalid: {} };
const connInfo = (over: Record<string, unknown> = {}) => ({ store: "", invalid: {}, local: true, version: "v1", writable: true, file: "f", ...over });

test("1: the add-app form's own Name and its auth header name have different keys; the app: prefix stays", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const apps = await mod("apps");
	S.connInfo = connInfo();
	const f = apps.openForm();
	const keys = (auth: string) => { f.auth = auth; return findAll(apps.appFormView(), (n) => n.attrs["data-key"] != null).map((n) => n.attrs["data-key"] as string); };
	for (const auth of ["header", "query", "basic", "oauth2_code", "oauth2_client"]) {
		const k = keys(auth);
		assert.equal(new Set(k).size, k.length, auth + ": no two fields share a key: " + k.join(","));
		assert.ok(k.every((x) => x.startsWith("app:") || x.startsWith("secret:")), "caret restore still matches by the app: prefix");
	}
	assert.ok(keys("header").includes("app:name") && keys("header").includes("app:auth.name"), "the form's Name keeps app:name, the header name is its own");
});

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
	return { ...started, S, net, events, streams, opened, answerNext: (f: () => unknown) => { next = f; } };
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

test("5: a dropped stream shows Connecting… (status null) and the reconnect asks for the slices skipped before", async (t) => {
	const p = await streamPage(t);
	p.page.on("GET", /^\/api\/(?!events)/, () => everything);
	p.page.on("POST", /^\/api\//, () => ({ ok: true }));
	p.answerNext(() => { throw new Error("down"); });
	const running = p.events.stream();
	await settle(5);
	assert.equal(p.S.status, null, "the sidebar reads Connecting…");
	assert.ok(p.rec.renders.length >= 1);
	await p.timers.run();   // the wait before the reconnect
	await settle(5);
	assert.equal(p.streams.length, 1, "it reconnected");
	// The refresh the reconnect schedules covers the slices the page skipped while it was down.
	p.page.location.hash = "#/p/ops";
	p.page.calls.length = 0;
	await p.timers.run();
	for (const path of ["/api/personas/ops/sessions", "/api/feedback?persona=ops"]) assert.ok(p.page.calls.some((c) => c.path === path), "reconnect refreshes " + path);
	p.events.forget();
	await running;
});

test("5: the reconnect's own refresh on a Setup page asks for the persona's skills and the connections", async (t) => {
	const p = await streamPage(t);
	p.page.on("GET", /^\/api\/(?!events)/, () => everything);
	p.page.on("POST", /^\/api\//, () => ({ ok: true }));
	p.answerNext(() => { throw new Error("down"); });
	const running = p.events.stream();
	await settle(5);
	await p.timers.run();   // the wait before the reconnect
	await settle(5);
	assert.equal(p.streams.length, 1, "it reconnected");
	// Only the refresh the reconnect schedules is run from here: nothing the test calls asks for these.
	p.page.location.hash = "#/p/ops/setup";
	p.page.calls.length = 0;
	await p.timers.run();
	for (const path of ["/api/personas/ops/skills", "/api/connections"]) assert.ok(p.page.calls.some((c) => c.path === path), "reconnect refreshes " + path);
	p.events.forget();
	await running;
});

test("6: the verdict buttons wait for the persona's feedback list; a judged reply never shows them", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { personaView } = await mod("chat");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	S.messages = [{ id: "m", from: "ops", to: "alex", body: "Hi", kind: "message", created: "2026-11-13T10:00:00" }];
	const actions = () => findAll(personaView("ops"), (n) => n.attrs.class === "actions" && pageText(n).includes("Reply to this"))[0];
	const labels = () => findAll(actions(), (n) => n.tag === "button").map((b) => pageText(b).trim());
	S.feedback = {};
	assert.deepEqual(labels(), ["Reply to this"], "not loaded: nothing offered");
	S.feedback = { ops: [] };
	assert.deepEqual(labels(), ["Reply to this", "Good", "Not right…"], "loaded and not judged: Good and Not right");
	S.feedback = { ops: [{ message: "m", verdict: "good" }] };
	assert.deepEqual(labels(), ["Reply to this"]);
	assert.match(pageText(actions()), /noted/, "a judged reply says so instead");
});

test("7: a file that is gone (404) is fetched once; a network error is fetched again on the next render", async (t) => {
	const { page } = await startPage(t);
	const { filesView, media } = await mod("files");
	let status = 404;
	page.on("GET", /^\/api\/files\?/, () => ({ status, json: {} }));
	const m = { id: "m1", attachments: ["x/a.png"] };
	const fetches = () => page.calls.filter((c) => c.path.startsWith("/api/files")).length;
	filesView(m); await settle();
	filesView(m); filesView(m); await settle();
	assert.equal(fetches(), 1, "gone: later renders reuse the node");
	assert.equal(media.get("m1|x/a.png").tag, "span", "the kept node is the missing note");
	media.clear();
	page.calls.length = 0;
	status = 503;
	(await mod("net")).resetForTest();
	filesView(m); await settle();
	filesView(m); await settle();
	assert.equal(fetches(), 2, "a 5xx is retried");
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

test("8d: a notice is marked done only when the server took its Dismiss", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const home = await mod("home");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	S.messages = [{ id: "a", from: "bots", to: "alex", done: false, body: "A", created: "2026-11-13T10:00:00" }, { id: "b", from: "bots", to: "alex", done: false, body: "B", created: "2026-11-13T10:01:00" }];
	page.on("POST", /\/done$/, (c) => (c.path.includes("/a/") ? { status: 500, json: { error: "down" } } : c.path.includes("/c/") ? { status: 404, json: { error: "no unread message c" } } : {}));
	await fire(findAll(home.homeView(), (n) => n.attrs.id === "dismiss-all")[0], "click");
	assert.deepEqual(S.messages.map((m: { done: boolean }) => m.done), [false, true]);
	assert.match(pageText(home.homeView()), /Could not dismiss 1 of 2: down/);
	// A notice the server no longer has was read somewhere else: it goes too.
	S.messages = [{ id: "c", from: "bots", to: "alex", done: false, body: "C", created: "2026-11-13T10:02:00" }];
	await fire(findAll(home.homeView(), (n) => n.attrs.id === "dismiss-c")[0], "click");
	assert.equal(S.messages[0].done, true);
});

test("8c: saveApp keeps the form until its secrets are stored, and clears only a form that is still its own", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const { secretFields } = await mod("conn");
	const apps = await mod("apps");
	S.connInfo = connInfo();
	S.connections = [];
	const fill = () => Object.assign(apps.openForm(), { name: "cal", url: "https://api.example.com/v1", auth: "bearer", ops: [{ name: "get", method: "GET", path: "/x", query: "", body: false, read: true }] });
	const form = fill();
	secretFields.set("new.secret", { value: "tok" });
	let release!: () => void;
	const gate = new Promise<void>((r) => { release = r; });
	const app = { name: "cal", type: "api", auth: "bearer", status: "not_set", slots: [], host: "h", held_by: [] };
	page.on("POST", "/api/connections", () => ({ connection: app, version: "v2" }));
	page.on("POST", "/api/connections/cal/secrets/secret", async () => { await gate; return { connection: { ...app, status: "ready" } }; });
	const shown = () => findAll({ tag: "w", attrs: {}, kids: [].concat(apps.appsSection()).filter(Boolean) as Any[] }, (n) => n.attrs["aria-label"] === "Add app").length;
	const saving = apps.saveApp();
	await settle(5);
	assert.equal(shown(), 1, "the form stays while its secrets are still being stored");
	const other = fill();   // a form opened by other means meanwhile
	assert.notEqual(other, form);
	release();
	await saving;
	assert.equal(shown(), 1, "a form that is no longer the one saved is left alone");
	apps.leaveApps();
	const form2 = fill();
	secretFields.set("new.secret", { value: "tok" });
	await apps.saveApp();
	assert.equal(shown(), 0, "a form still its own is cleared once the secrets are in");
	void form2;
});

test("9: a transcript for a run he has left is discarded, and runView ignores one that is not its run", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const { loadTranscript } = await mod("data");
	const { runView } = await mod("runs");
	const run = (id: string) => ({ id, persona: "ops", status: "succeeded", started: "2026-11-20T09:00:00", triggers: ["alex"], consumed: [] });
	S.runsDate = "";
	page.on("GET", /\/transcript/, () => ({ run: run("A"), messages: [] }));
	page.location.hash = "#/runs/B";
	await loadTranscript("A");
	assert.equal(S.tx, null, "A's result is dropped on B's page");
	page.location.hash = "#/runs/A";
	await loadTranscript("A");
	assert.equal(S.tx.run.id, "A", "kept on its own page");
	S.tx = null;
	page.on("GET", /\/transcript/, () => ({ status: 500, json: { error: "x" } }));
	page.location.hash = "#/runs/B";
	await loadTranscript("A");
	assert.equal(S.tx, null, "an error for A is dropped too");
	// runView uses what it holds only for its own run.
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	S.tx = { run: run("A"), messages: [] };
	assert.match(pageText(runView("B")), /Loading…/, "another run's transcript is not shown");
	assert.doesNotMatch(pageText(runView("A")), /Loading…/);
});

test("a run that stopped partway with its context full says so on the list and the run bar in the warn class; a failed one says context full", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { statusWord } = await mod("status");
	const { runsView, runView } = await mod("runs");
	assert.equal(statusWord("context_full"), "context full");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	S.runsDate = "";
	const run = (id: string, extra: Record<string, unknown>) => ({ id, persona: "ops", status: "succeeded", started: "2026-11-20T09:00:00", duration_ms: 1000, triggers: ["alex"], consumed: [], ...extra });
	S.runs = [run("A", { context_stopped: true }), run("B", {})];
	S.dayRuns = null;
	const list = runsView();
	const text = pageText(list);
	assert.match(text, /stopped partway \(context full\)/);
	assert.doesNotMatch(text, /finished early/);
	assert.equal(text.match(/finished/g)!.length, 1, "the other run is plain finished");
	const cls = (root: unknown, word: RegExp) => findAll(root as never, (n) => word.test(pageText(n)) && /^status-/.test(n.attrs.class ?? "")).map((n) => n.attrs.class);
	assert.deepEqual(cls(list, /partway/), ["status-partial"], "the warn class, not the green one");
	S.tx = { run: run("A", { context_stopped: true }), messages: [] };
	const page = runView("A");
	assert.deepEqual(cls((page as { bar: unknown }).bar, /partway/), ["status-partial"], "the run bar says the same");
	assert.match(pageText(page), /may not have finished/);
	// A run that failed with its context full says so once: no "may not have finished" under it.
	S.tx = { run: run("C", { status: "failed", outcome: "context_full", context_stopped: true, error: "the run's context filled before it saved or sent anything" }), messages: [] };
	const failed = pageText(runView("C"));
	assert.match(failed, /the run's context filled before it saved or sent anything/);
	assert.doesNotMatch(failed, /may not have finished/);
});

test("the chat's Retry line for a run that filled its context says so", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { personaView } = await mod("chat");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	S.messages = [];
	const run = { id: "A", persona: "ops", status: "failed", started: "2026-11-20T09:00:00", triggers: ["alex"], consumed: [] };
	S.runs = [{ ...run, outcome: "context_full" }];
	const full = pageText(personaView("ops"));
	assert.match(full, /Last run filled its context\s+·\s+Retry/);
	S.runs = [{ ...run, outcome: "model_error" }];
	assert.match(pageText(personaView("ops")), /Last run failed\s+·\s+Retry/);
});

test("the run page says how many tool results the model stopped seeing, and the transcript marks where", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { runView } = await mod("runs");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	const run = { id: "A", persona: "ops", status: "succeeded", started: "2026-11-20T09:00:00", triggers: ["alex"], consumed: [], cleared: { results: 12, bytes: 150_000 } };
	S.tx = { run, messages: [{ type: "marker", kind: "clear", results: 12, bytes: 150_000 }] };
	const text = pageText(runView("A"));
	assert.match(text, /To make room, .* stopped seeing 12 older tool results \(146 KB\); the transcript below still has them\./);
	assert.match(text, /12 older tool results \(146 KB\) left the model’s context/);
	S.tx = { run: { ...run, cleared: undefined }, messages: [] };
	assert.doesNotMatch(pageText(runView("A")), /To make room/);
});

test("a run that stopped partway reads so on Setup's last run and in the transcript's end line, not finished", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { runView } = await mod("runs");
	const { setupView } = await mod("setup");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	S.setup = { ops: { session: "fresh", connections: [], mcp: [], skills: [], instructions: "", memory: "", jobs: [], reflect: "off", delete: null } };
	S.connInfo = { local: true, invalid: {} };
	const run = (extra: Record<string, unknown>) => ({ id: "A", persona: "ops", status: "succeeded", started: "2026-11-20T09:00:00", duration_ms: 1000, triggers: ["alex"], consumed: [], ...extra });
	S.runs = [run({ context_stopped: true })];
	assert.match(pageText(setupView("ops")), /Last run\s*stopped partway \(context full\)/);
	S.runs = [run({})];
	assert.match(pageText(setupView("ops")), /Last run\s*finished/);
	S.tx = { run: run({ context_stopped: true }), messages: [{ type: "idle", outcome: "succeeded" }] };
	assert.match(pageText(runView("A")), /Ended: stopped partway \(context full\)/);
	S.tx = { run: run({}), messages: [{ type: "idle", outcome: "succeeded" }] };
	assert.match(pageText(runView("A")), /Ended: finished/);
});

test("the chat's line for a task's run that filled its context links the Board and offers no Retry; another run keeps it", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { personaView } = await mod("chat");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	S.pages = [{ plugin: "tasks", id: "board", label: "Board", module: "board.js", styles: [], place: "sidebar", alias: "board" }];
	S.messages = [{ id: "m1", from: "bots", to: "ops", kind: "task", plugin: "tasks", data: { id: "T1", title: "Tidy", what: "task", verb: "working on" }, body: "work", created: "2026-11-20T09:00:00" }];
	const run = { id: "A", persona: "ops", status: "failed", outcome: "context_full", started: "2026-11-20T09:00:00", triggers: ["message"], consumed: ["m1"] };
	S.runs = [run];
	const page = personaView("ops");
	const text = pageText(page);
	assert.match(text, /Last run filled its context\s+·\s+See the task “Tidy” on the Board/);
	assert.doesNotMatch(text, /Retry/);
	assert.ok(findAll(page, (n) => n.attrs.href === "#/board/T1").length >= 1);
	S.runs = [{ ...run, consumed: [], triggers: ["alex"] }];
	assert.match(pageText(personaView("ops")), /Last run filled its context\s+·\s+Retry/);
});
