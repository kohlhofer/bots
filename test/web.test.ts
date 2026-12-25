// The API over a runtime on the faux provider: guards, every route's shape, and the SSE stream.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { appendRecord } from "../src/problems.ts";
import { loadConfig } from "../src/config.ts";
import { resolveModel } from "../src/model.ts";
import type { RuntimeOptions } from "../src/runtime.ts";
import { listen, setupJson } from "../src/web.ts";
import { writeLimit } from "../src/limits.ts";
import { localDate, localIso, readDay, writeRecord, type RunRecord } from "../src/records.ts";
import { House, parse, render, ulid } from "../src/house.ts";
import { logMemoryChange } from "../src/memory-log.ts";
import { isTrusted } from "../src/gate.ts";
import { makeHouse, message, openRuntime, persona, replier, until } from "./helpers.ts";

const TOKEN = "t".repeat(64);
async function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});
}

async function setup(pre?: (house: House) => void, extra: Partial<RuntimeOptions> = {}, yaml = "") {
	const house = makeHouse({
		example: persona("Example.", '  schedule: ["0 9 * * 1"]\n').replace("---\n", "---\nname: Example Desk\n"),
		plain: persona("Plain."),
		broken: "---\nnope: 1\n---\nx\n",
	}, yaml);
	if (pre) pre(house);
	fs.writeFileSync(
		path.join(house.personaDir("example"), "schedule.json"),
		JSON.stringify({ version: 1, entries: [{ id: "weekly", kind: "cron", cron: "0 10 * * 1", note: "Look back" }] }),
	);
	const { rt } = await openRuntime(house, [replier(), replier(), replier(), replier()], extra);
	const port = await freePort();
	const config = { ...rt.config, port };
	const web = await listen(config, TOKEN);
	web.attach(rt);
	rt.start();
	const base = `http://127.0.0.1:${port}`;
	const call = (route: string, init: RequestInit & { host?: string; token?: string | null } = {}) =>
		fetch(base + route, {
			...init,
			headers: {
				host: init.host ?? `127.0.0.1:${port}`,
				...(init.token === null ? {} : { authorization: `Bearer ${init.token ?? TOKEN}` }),
				"content-type": "application/json",
			},
		});
	return { house, rt, web, call, port };
}

test("without a navigation plugin the house exposes no menu route or script", async () => {
	const { rt, web, call } = await setup();
	try {
		assert.equal((await call("/api/plugins/menu-order/order")).status, 404);
		assert.equal((await call("/ui/plugins/menu-order/menus.js")).status, 404);
		assert.equal((await call("/api/menu-order")).status, 404);
	} finally {
		await rt.close();
		await web.close();
	}
});

test("menu order is shared, authenticated and saved per list, including a reset before another device imports", async () => {
	const { house, rt, web, call } = await setup(undefined, {}, `plugins: [${JSON.stringify(path.resolve("plugins/menu-order"))}]\n`);
	const route = "/api/plugins/menu-order/order";
	const post = (body: unknown) => call(route, { method: "POST", body: JSON.stringify(body) });
	let changes = 0;
	const off = rt.bus.subscribe((ev) => { if (ev.type === "menu-order.changed") changes++; });
	try {
		assert.equal((await call(route, { token: null })).status, 401);
		assert.equal((await call(route, { method: "POST", token: null, body: "{}" })).status, 401);
		assert.deepEqual(await (await call(route)).json(), {});
		const bots = ["plain", "example", "broken"];
		const places = ["tasks/board", "bots", "home"];
		assert.deepEqual(await (await post({ menu: "bots", ids: bots, initial: true })).json(), { bots });
		assert.deepEqual(await (await post({ menu: "places", ids: places })).json(), { bots, places });
		assert.equal((await post({ menu: "bots", ids: [] })).status, 200);
		assert.deepEqual(await (await post({ menu: "bots", ids: bots, initial: true })).json(), { bots: [], places });
		assert.equal(changes, 3);
		for (const body of [{ menu: "bots", ids: ["../path"] }, { menu: "places", ids: ["home", "home"] }, { menu: "places", ids: [2] }, { menu: "other", ids: [] }]) {
			assert.equal((await post(body)).status, 400);
		}
		assert.deepEqual(await (await call(route)).json(), { bots: [], places });
		assert.deepEqual(JSON.parse(fs.readFileSync(path.join(house.runsDir(), "menu-order", "order.json"), "utf8")), { bots: [], places });
		assert.equal(changes, 3);
	} finally {
		off();
		await rt.close();
		await web.close();
	}
});

test("a rate card over the API: GET /api/approvals lists it, POST once ends the pause, /api/personas shows it", async () => {
	const { house, rt, web, call } = await setup();
	try {
		const id = "limit_01M70M2VY824T8WTRG3D9YF46N";
		writeLimit(house, { id, kind: "rate", persona: "plain", runs: 2, asked_at: localIso(Date.now()), until: localIso(Date.now() + 3_600_000) });
		await until(() => rt.pausedUntil("plain") !== null, 2000, "the sweep to see the card");
		const list = (await (await call("/api/approvals")).json()) as { approvals: { id: string; kind: string; limit: string; persona: string; runs: number; until: string }[] };
		assert.deepEqual(list.approvals.map((a) => [a.id, a.kind, a.limit, a.persona, a.runs]), [[id, "limit", "rate", "plain", 2]]);
		const shown = ((await (await call("/api/personas")).json()) as { personas: { id: string; runs_last_hour: number; paused: string | null; bots: { runs_per_hour: number; turns: number } }[] }).personas.find((p) => p.id === "plain")!;
		assert.equal(shown.paused, list.approvals[0].until);
		assert.equal(shown.runs_last_hour, 0);
		assert.equal(shown.bots.runs_per_hour, 15);
		assert.equal(shown.bots.turns, 40);
		assert.equal((await call(`/api/approvals/${id}`, { method: "POST", body: JSON.stringify({ decision: "reject" }) })).status, 400);
		assert.equal((await call(`/api/approvals/${id}`, { method: "POST", body: JSON.stringify({ decision: "once" }) })).status, 200);
		assert.equal((await call(`/api/approvals/${id}`, { method: "POST", body: JSON.stringify({ decision: "once" }) })).status, 404);
		assert.equal(rt.pausedUntil("plain"), null);
	} finally {
		await rt.close();
		await web.close();
	}
});

test("one read state: a persona's messages and the notices about it are unread until its conversation is opened", async () => {
	const { house, rt, web, call } = await setup((h) => message(h, "plain", "hi", "alex"));
	try {
		await until(() => (rt.unreadAll().plain ?? 0) === 1, 10_000, "the run's reply to land");
		message(house, "alex", "a proactive note", "plain");
		rt.notice("plain set itself a schedule.", "told-plain", "plain");
		rt.notice("Deployed abc.", "deploy-abc");
		const before = (await (await call("/api/personas")).json()) as { personas: { id: string; unread: number }[] };
		assert.equal(before.personas.find((p) => p.id === "plain")!.unread, 3, "the reply, the note and the notice about plain");
		assert.equal(before.personas.find((p) => p.id === "example")!.unread, 1, "the notice about the schedule example set itself");
		const first = (await (await call("/api/personas/plain/read", { method: "POST" })).json()) as Record<string, unknown>;
		assert.deepEqual(first, { ok: true, persona: "plain", read: 3, unread: 0 });
		const after = (await (await call("/api/personas")).json()) as { personas: { id: string; unread: number }[] };
		assert.equal(after.personas.find((p) => p.id === "plain")!.unread, 0);
		// Read is done/: the files moved, and the notice about no persona is left for the home page.
		const left = house.scan("alex").messages.map((m) => m.meta.id);
		assert.ok(!left.includes("told-plain") && fs.existsSync(path.join(house.inbox("alex"), "done", "told-plain.md")));
		assert.ok(left.includes("deploy-abc"), "a notice about no persona is not read with a conversation");
		assert.equal(((await (await call("/api/personas/plain/read", { method: "POST" })).json()) as { read: number }).read, 0, "a repeat reads nothing");
		// A persona whose persona.md does not load has a page, and the notice about its error is read there.
		const broken = house.scan("alex").messages.find((m) => m.meta.about === "broken");
		assert.ok(broken, "the load error is a notice about broken");
		assert.equal(((await (await call("/api/personas/broken/read", { method: "POST" })).json()) as { read: number }).read, 1);
		assert.equal((await call("/api/personas/nobody/read", { method: "POST" })).status, 404);
		assert.equal((await call("/api/personas/alex/read", { method: "POST" })).status, 400);
		// The deploy notice is read by id, once home is left.
		assert.equal((await call("/api/messages/deploy-abc/done", { method: "POST" })).status, 200);
		assert.ok(!house.scan("alex").messages.some((m) => m.meta.id === "deploy-abc"));
	} finally {
		await rt.close();
		await web.close();
	}
});

test("guards: Host, token, open routes", async () => {
	const { rt, web, call, port } = await setup();
	try {
		// fetch drops a Host header, so this one goes through node:http.
		const evil = await new Promise<number>((resolve) =>
			http.get({ host: "127.0.0.1", port, path: "/api/status", headers: { host: "evil.example:7799" } }, (res) => {
				res.resume();
				resolve(res.statusCode!);
			}),
		);
		assert.equal(evil, 403);
		assert.equal((await call("/api/personas", { token: null })).status, 401);
		assert.equal((await call("/api/personas", { token: "x".repeat(64) })).status, 401);
		const page = await call("/", { token: null });
		assert.equal(page.status, 200);
		assert.match(await page.text(), /<title>/);
		const st = await (await call("/api/status", { token: null })).json();
		assert.equal(st.model, "ok");
		assert.deepEqual(Object.keys(st).sort(), ["approvals", "needs_you", "house", "model", "model_configured", "model_error", "pending", "running", "runtime", "sha", "version", "build", "update"].sort());
		assert.equal(st.sha, execFileSync("git", ["rev-parse", "HEAD"], { cwd: import.meta.dirname, encoding: "utf8" }).trim(), "the commit this process runs");
		assert.equal((await call("/api/nope")).status, 404);
	} finally {
		await web.close();
		await rt.close();
	}
});

test("a message a schedule's own run sent and that asks nothing is marked routine; a question, a run a message started and an unknown run are not", async () => {
	const { house, rt, web, call } = await setup();
	try {
		const rec = (id: string, triggers: string[]) => writeRecord(house.runsDir(), { id, persona: "plain", triggers, priority: "cron", session_id: null, prompt_id: null, prompt_time: null, prompt_sent: true, location: "", status: "succeeded", started: localIso(Date.now()), deadline: localIso(Date.now()), paused_since: null, approvals: {}, ended: localIso(Date.now()), duration_ms: 1, consumed: [], outcome: null, summary: null, tokens: null, error: null });
		const [cron, asked] = [ulid(), ulid()];
		rec(cron, ["cron"]);
		rec(asked, ["cron", "alex"]);
		const owner = house.owner.id;
		const ids = {
			report: message(house, owner, "All fine.", "plain", { run: cron }),
			question: message(house, owner, "All fine.\nShall I go on?", "plain", { run: cron }),
			asked: message(house, owner, "Done.", "plain", { run: asked }),
			unknown: message(house, owner, "Done.", "plain", { run: ulid() }),
			none: message(house, owner, "Done.", "plain"),
		};
		const ms = ((await (await call("/api/messages")).json()) as { messages: { id: string; routine?: boolean }[] }).messages;
		assert.deepEqual(Object.entries(ids).map(([k, id]) => [k, ms.find((m) => m.id === id)?.routine ?? false]), [["report", true], ["question", false], ["asked", false], ["unknown", false], ["none", false]]);
	} finally {
		await web.close();
		await rt.close();
	}
});

test("personas, messages, feed, runs, transcript and done", async () => {
	const { house, rt, web, call } = await setup();
	try {
		const ps = await (await call("/api/personas")).json();
		const ex = ps.personas.find((p: { id: string }) => p.id === "example");
		assert.equal(ex.name, "Example Desk");
		assert.equal(ps.personas.find((p: { id: string }) => p.id === "plain").name, null, "no name is null");
		assert.deepEqual(ex.bots, { schedule: ["0 9 * * 1"], tools: [], mcp: [], skills: [], runs_per_hour: 15, turns: 40, timeout_secs: 900 });
		assert.deepEqual(
			ex.schedules.map((s: { source: string; kind: string }) => [s.source, s.kind]),
			[
				["alex", "cron"],
				["own", "cron"],
			],
		);
		assert.ok(ex.next_fire);
		assert.match(ps.errors.broken, /unknown key nope/);

		const sent = await call("/api/messages", { method: "POST", body: JSON.stringify({ to: "example", text: "hello there" }) });
		assert.equal(sent.status, 201);
		const m = await sent.json();
		assert.equal(m.from, "alex");
		assert.equal((await call("/api/messages", { method: "POST", body: JSON.stringify({ to: "nobody", text: "x" }) })).status, 404);
		assert.equal((await call("/api/messages", { method: "POST", body: JSON.stringify({ to: "example", text: " " }) })).status, 400);
		const warn = await (await call("/api/messages", { method: "POST", body: JSON.stringify({ to: "broken", text: "x" }) })).json();
		assert.match(warn.warning, /broken has an error in persona\.md/);

		await until(async () => (await (await call("/api/runs")).json()).runs.some((r: { status: string }) => r.status === "succeeded"), 10_000, "the run");
		const runs = await (await call("/api/runs")).json();
		assert.equal(runs.date, localDate(Date.now()));
		const run = runs.runs[0];
		const tx = await (await call(`/api/runs/${run.id}/transcript`)).json();
		assert.equal(tx.run.id, run.id);
		assert.equal(tx.messages[0].type, "user");
		assert.equal((await call(`/api/runs/${run.id}/transcript?date=nope`)).status, 400);

		const old = JSON.parse(fs.readFileSync(new URL("./fixtures/run_opencode.json", import.meta.url), "utf8"));
		fs.mkdirSync(path.join(house.runsDir(), "2026-11-07"), { recursive: true });
		fs.writeFileSync(path.join(house.runsDir(), "2026-11-07", `${old.id}.json`), JSON.stringify(old));
		assert.deepEqual((await (await call(`/api/runs/${old.id}/transcript?date=2026-11-07`)).json()).opencode, true);

		const feed = await (await call("/api/feed")).json();
		const handled = feed.messages.find((x: { id: string }) => x.id === m.id);
		assert.deepEqual(handled.handled_in, { run: run.id, date: runs.date });
		const reply = feed.messages.find((x: { from: string; to: string }) => x.from === "example" && x.to === "alex");
		assert.deepEqual(reply.sent_in, { run: run.id, date: runs.date });
		assert.ok(!feed.messages.some((x: { kind: string; from: string }) => x.kind === "schedule" && x.from === "bots"));

		const mine = await (await call("/api/messages?persona=alex")).json();
		assert.ok(mine.messages.every((x: { to: string }) => x.to === "alex"));
		assert.equal((await call("/api/messages?limit=x")).status, 400);
		const done = await call(`/api/messages/${reply.id}/done`, { method: "POST" });
		assert.deepEqual(await done.json(), { ok: true, id: reply.id });
		assert.ok(fs.existsSync(path.join(house.inbox("alex"), "done", `${reply.id}.md`)));
		assert.equal((await call(`/api/messages/${reply.id}/done`, { method: "POST" })).status, 404);

		assert.deepEqual(await (await call("/api/runs", { method: "POST", body: JSON.stringify({ persona: "example" }) })).json(), { queued: "example" });
		assert.equal((await call("/api/runs", { method: "POST", body: JSON.stringify({ persona: "nope" }) })).status, 404);
		assert.deepEqual(await (await call("/api/approvals")).json(), { approvals: [] });
	} finally {
		await web.close();
		await rt.close();
	}
});

test("the event stream carries message.created and run events", async () => {
	const { rt, web, call } = await setup();
	try {
		const res = await call("/api/events");
		assert.equal(res.headers.get("content-type"), "text/event-stream");
		const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
		await call("/api/messages", { method: "POST", body: JSON.stringify({ to: "example", text: "hi" }) });
		let buf = "";
		const types = new Set<string>();
		const end = Date.now() + 10_000;
		while (!types.has("run.finished") && Date.now() < end) {
			const { value } = await reader.read();
			buf += value ?? "";
			for (const frame of buf.split("\n\n")) {
				const d = frame.split("\n").find((l) => l.startsWith("data: "));
				if (d) types.add(JSON.parse(d.slice(6)).type);
			}
		}
		await reader.cancel();
		for (const t of ["message.created", "run.started", "run.finished"]) assert.ok(types.has(t), `${t} in ${[...types]}`);
	} finally {
		await web.close();
		await rt.close();
	}
});

test("Alex's message raises a queued entry to Alex's priority", async () => {
	const house = makeHouse({ example: persona("Example.") });
	const { rt } = await openRuntime(house, [], { probe: async () => "down for the test" });
	const port = await freePort();
	const web = await listen({ ...rt.config, port }, TOKEN);
	web.attach(rt);
	rt.start();
	try {
		rt.queue.push("example", "cron", Date.now());
		const res = await fetch(`http://127.0.0.1:${port}/api/messages`, {
			method: "POST",
			headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
			body: JSON.stringify({ to: "example", text: "now please" }),
		});
		assert.equal(res.status, 201);
		const p = rt.queue.pending.get("example")!;
		assert.equal(p.priority, "alex");
		assert.deepEqual(p.triggers, ["cron", "alex"]);
	} finally {
		await web.close();
		await rt.close();
	}
});

test("setup: a persona's whole setup over the API, read-only, hidden characters shown", async () => {
	const { house, rt, web, call } = await setup();
	try {
		fs.writeFileSync(path.join(house.personaDir("plain"), "memory.md"), "# Memory\n- likes \u202Etea\n");
		fs.mkdirSync(path.join(house.personaDir("plain"), "skills"), { recursive: true });
		fs.writeFileSync(path.join(house.personaDir("plain"), "skills", "brew.md"), "---\nsummary: How to brew\n---\nBoil \u200Bwater.\n");
		const got =(await (await call("/api/personas/plain/setup")).json()) as Record<string, unknown>;
		assert.equal(got.persona, "plain");
		assert.equal(got.instructions, "You answer briefly.");
		assert.equal(got.session, "continuous");
		assert.equal(got.reflect, "weekly");
		assert.equal(got.memory, "# Memory\n- likes \\u{202E}tea\n", "newlines stay, hidden characters show");
		assert.deepEqual(got.jobs, []);
		fs.mkdirSync(path.join(house.root, "scripts"), { recursive: true });
		fs.writeFileSync(path.join(house.root, "scripts", "a.sh"), "#!/bin/sh\n", { mode: 0o755 });
		const jobs = [{ id: "ok", cron: "0 3 * * *", script: "a.sh", to: "alex" as const, timeoutMs: 300_000 }, { id: "gone", cron: "0 4 * * *", script: "b.sh", to: "persona" as const, timeoutMs: 60_000 }];
		assert.deepEqual(setupJson(rt, { ...rt.personas.personas.get("plain")!, jobs }).jobs, [
			{ id: "ok", cron: "0 3 * * *", script: "a.sh", to: "alex", timeout_secs: 300, problem: null },
			{ id: "gone", cron: "0 4 * * *", script: "b.sh", to: "persona", timeout_secs: 60, problem: "it does not exist" },
		]);
		assert.deepEqual(setupJson(rt, { ...rt.personas.personas.get("plain")!, mcp: ["n8n/search_workflows", "n8n/execute_workflow", "other"] }).mcp, [
			{ entry: "n8n/search_workflows", gated: false },
			{ entry: "n8n/execute_workflow", gated: true },
			{ entry: "other", gated: true },
		]);
		const [skill] = got.skills as { name: string; summary: string; body: string }[];
		assert.equal(skill.name, "brew");
		assert.equal(skill.summary, "How to brew");
		assert.match(skill.body, /Boil \\u\{200B\}water\./);
		// The problem record, read-only: empty for a persona with none, then each problem with its attempts and outcomes, hidden characters shown.
		assert.deepEqual(got.problems, []);
		assert.equal(got.model, rt.modelId);
		const at = new Date(Date.now() - 86_400_000).toISOString();
		appendRecord(house, "plain", [
			{ v: 1, type: "problem", id: "p1", at, text: "Missed\u202e weekends", model: "m", run: "R1" },
			{ v: 1, type: "attempt", id: "p1.1", problem: "p1", at, run: "R1", model: "m", change: { tool: "bots_skill_save", skill: "brew", action: "updated", ref: "skill_1" }, why: "w", expect: "e" },
			{ v: 1, type: "outcome", id: "b1", problem: "p1", attempt: "p1.1", at, model: "m", result: "came back", by: "bots", seen: "s" },
		]);
		const withRecord = (await (await call("/api/personas/plain/setup")).json()) as { problems: { id: string; text: string; state: string; quiet: string | null; attempts: { n: number; change: unknown; outcomes: { result: string; by: string }[] }[] }[] };
		assert.deepEqual(withRecord.problems.map((x) => [x.id, x.text, x.state, x.quiet]), [["p1", "Missed\\u{202E} weekends", "came back", null]]);
		assert.deepEqual(withRecord.problems[0].attempts.map((a) => [a.n, a.change, a.outcomes.map((o) => [o.result, o.by])]), [[1, { tool: "bots_skill_save", skill: "brew", action: "updated" }, [["came back", "bots"]]]]);

		assert.equal((await call("/api/personas/nobody/setup")).status, 404);
		assert.equal((await call("/api/personas/broken/setup")).status, 404, "a persona.md that does not load has no setup to show");
		assert.equal((await call("/api/personas/plain/setup", { token: null })).status, 401);
		assert.notEqual((await call("/api/personas/plain/setup", { method: "POST", body: "{}" })).status, 200, "there is nothing to write");
	} finally {
		await web.close();
		await rt.close();
	}
});

test("sessions: /api/personas shows the session; POST new is 202, compact on a fresh persona 409; the sessions list", async () => {
	const { house, rt, web, call } = await setup();
	try {
		fs.writeFileSync(path.join(house.personaDir("broken"), "persona.md"), persona("Fresh.", "  session: fresh\n"));
		await until(() => rt.personas.personas.has("broken"), 5000, "the fresh persona");
		let r = await call("/api/personas/example/session", { method: "POST", body: JSON.stringify({ action: "compact" }) });
		assert.equal(r.status, 409, "no session yet");
		message(house, "example", "hello");
		await until(async () => ((await (await call("/api/personas")).json()) as { personas: { id: string; session: { tokens: number | null } }[] }).personas.find((p) => p.id === "example")!.session.tokens! > 0, 5000, "a session with tokens");
		const ps = ((await (await call("/api/personas")).json()) as { personas: { id: string; session: Record<string, unknown> }[] }).personas;
		const s = ps.find((p) => p.id === "example")!.session;
		assert.equal(s.mode, "continuous");
		assert.equal(typeof s.conv, "number");
		assert.match(String(s.started), /^\d{4}-\d{2}-\d{2}T/);
		assert.equal(s.window, 128_000);
		assert.equal(s.compact_at, 100_000);
		assert.equal(s.compacting, false);
		assert.equal(s.upkeep, null);
		assert.equal(ps.find((p) => p.id === "broken")!.session.mode, "fresh");
		r = await call("/api/personas/broken/session", { method: "POST", body: JSON.stringify({ action: "compact" }) });
		assert.equal(r.status, 409);
		assert.equal((await call("/api/personas/example/session", { method: "POST", body: JSON.stringify({ action: "nope" }) })).status, 400);
		assert.equal((await call("/api/personas/ghost/session", { method: "POST", body: JSON.stringify({ action: "new" }) })).status, 404);
		r = await call("/api/personas/example/session", { method: "POST", body: JSON.stringify({ action: "new", save: false }) });
		assert.equal(r.status, 202);
		assert.deepEqual(((await r.json()) as { upkeep: Record<string, unknown> }).upkeep.action, "new");
		await until(async () => ((await (await call("/api/personas/example/sessions")).json()) as { sessions: unknown[] }).sessions.length === 1 && rt.active.size === 0 && !rt.queue.isRunning("example"), 5000, "the session to end");
		const list = (await (await call("/api/personas/example/sessions")).json()) as { sessions: { conv: number; current: boolean; ended: string | null; reason: string | null; compactions: unknown[] }[] };
		assert.equal(list.sessions[0].current, false);
		assert.equal(list.sessions[0].reason, "alex");
		assert.match(String(list.sessions[0].ended), /^\d{4}-/);
		assert.deepEqual(list.sessions[0].compactions, []);
		assert.equal((await call("/api/personas/ghost/sessions")).status, 404);
	} finally {
		await web.close();
		await rt.close();
	}
});

test("skills: state and use in the list, archived ones listed, and restore", async () => {
	const { house, rt, web, call } = await setup();
	try {
		const { renderSkill, logSkillUse, archiveDue, MAX_SKILLS, readChanges } = await import("../src/skills.ts");
		const dir = path.join(house.personaDir("example"), "skills");
		fs.mkdirSync(dir, { recursive: true });
		const old = new Date(Date.now() - 100 * 86_400_000);
		for (const [name, when] of [["gone", old], ["kept", new Date()]] as const) {
			fs.writeFileSync(path.join(dir, `${name}.md`), renderSkill(`about ${name}`, `Steps for ${name}.\n`));
			fs.utimesSync(path.join(dir, `${name}.md`), when, when);
		}
		logSkillUse(house, { at: new Date().toISOString(), persona: "example", name: "kept", run: "R1" });
		archiveDue(house, "example", Date.now(), "fire");
		assert.equal((await call("/api/personas/example/skills/gone/restore", { method: "POST", token: null })).status, 401);
		const list = (await (await call("/api/personas/example/skills")).json()) as { skills: Record<string, unknown>[]; archived: Record<string, unknown>[] };
		assert.deepEqual(list.skills.map((s) => [s.name, s.state, s.reads, typeof s.last_read]), [["kept", "active", 1, "string"]]);
		assert.deepEqual(list.archived.map((s) => [s.name, s.state, s.reads, s.last_read]), [["gone", "archived", 0, null]]);
		const one = (await (await call("/api/personas/example/skills/gone")).json()) as { body: string; state: string };
		assert.deepEqual([one.body, one.state], ["Steps for gone.\n", "archived"]);
		fs.writeFileSync(path.join(dir, "bidi.md"), renderSkill("a\u202Etxt\u200Bb", "Body \u202Ehere.\n"));
		fs.utimesSync(path.join(dir, "bidi.md"), old, old);
		archiveDue(house, "example", Date.now(), "fire2");
		const esc = (await (await call("/api/personas/example/skills")).json()) as { archived: { name: string; summary: string }[] };
		assert.equal(esc.archived.find((s) => s.name === "bidi")?.summary, "a\\u{202E}txt\\u{200B}b", "summaries show hidden characters spelled out");
		const escOne = (await (await call("/api/personas/example/skills/bidi")).json()) as { body: string };
		assert.equal(escOne.body, "Body \\u{202E}here.\n", "an archived skill's text is read escaped");
		assert.equal((await call("/api/personas/example/skills/nope/restore", { method: "POST" })).status, 404);
		assert.equal((await call("/api/personas/example/skills/..%2Fx/restore", { method: "POST" })).status, 400);
		for (let i = 0; i < MAX_SKILLS - 1; i++) fs.writeFileSync(path.join(dir, `s${i}.md`), renderSkill("s", "c"));
		const capped = await call("/api/personas/example/skills/gone/restore", { method: "POST" });
		assert.equal(capped.status, 409);
		for (let i = 0; i < MAX_SKILLS - 1; i++) fs.rmSync(path.join(dir, `s${i}.md`));
		const ok = await call("/api/personas/example/skills/gone/restore", { method: "POST" });
		assert.equal(ok.status, 200);
		const after = (await (await call("/api/personas/example/skills")).json()) as { skills: { name: string; state: string }[]; archived: unknown[] };
		assert.deepEqual(after.skills.map((s) => [s.name, s.state]), [["gone", "active"], ["kept", "active"]]);
		assert.deepEqual((after.archived as { name: string }[]).map((s) => s.name), ["bidi"]);
		assert.deepEqual(readChanges(house).at(-1)!.action, "restored");
	} finally {
		await web.close();
		await rt.close();
	}
});

test("skills: list, read and delete (Alex, logged); the feed shows skill changes with their diff", async () => {
	const { house, rt, web, call } = await setup();
	try {
		const { renderSkill, readChanges, logChange } = await import("../src/skills.ts");
		fs.mkdirSync(path.join(house.personaDir("example"), "skills"), { recursive: true });
		fs.writeFileSync(path.join(house.personaDir("example"), "skills", "digest.md"), renderSkill("Build the digest", "1. Read\n2. Send\n"));
		logChange(house, { id: "skill_01A", at: new Date().toISOString(), persona: "example", name: "digest", action: "created", by: "example", diff: "@@ -0,0 +1,2 @@\n+1. Read\n+2. Send\n" });
		assert.equal((await call("/api/personas/example/skills", { token: null })).status, 401);
		assert.equal((await call("/api/personas/example/skills/digest", { token: null })).status, 401);
		assert.equal((await call("/api/personas/example/skills/digest", { method: "DELETE", token: null })).status, 401);
		const list = (await (await call("/api/personas/example/skills")).json()) as { skills: { name: string; summary: string; updated: string; size: number }[] };
		assert.deepEqual(
			list.skills.map((s) => [s.name, s.summary]),
			[["digest", "Build the digest"]],
		);
		assert.match(list.skills[0].updated, /^\d{4}-\d{2}-\d{2}T/);
		assert.ok(list.skills[0].size > 10);
		const one = (await (await call("/api/personas/example/skills/digest")).json()) as { name: string; summary: string; body: string };
		assert.deepEqual([one.name, one.summary, one.body], ["digest", "Build the digest", "1. Read\n2. Send\n"]);
		assert.equal((await call("/api/personas/example/skills/nope")).status, 404);
		assert.equal((await call("/api/personas/example/skills/..%2Fpersona")).status, 400);
		assert.equal((await call("/api/personas/ghost/skills")).status, 404);
		const events: string[] = [];
		const off = rt.bus.subscribe((e) => events.push(e.type));
		const del = await call("/api/personas/example/skills/digest", { method: "DELETE" });
		off();
		assert.equal(del.status, 200);
		assert.ok(!fs.existsSync(path.join(house.personaDir("example"), "skills", "digest.md")));
		assert.equal((await call("/api/personas/example/skills/digest", { method: "DELETE" })).status, 404);
		assert.ok(events.includes("skill.changed"));
		const changes = readChanges(house);
		assert.deepEqual(
			changes.map((c) => [c.action, c.by]),
			[
				["created", "example"],
				["deleted", "alex"],
			],
		);
		assert.match(changes[1].diff, /^-1\. Read$/m);
		const feed = (await (await call("/api/feed")).json()) as { messages: Record<string, unknown>[] };
		const items = feed.messages.filter((m) => m.kind === "skill");
		assert.deepEqual(
			items.map((m) => [m.from, m.name, m.action, m.by]),
			[
				["alex", "digest", "deleted", "alex"],
				["example", "digest", "created", "example"],
			],
		);
		assert.match(String(items[1].diff), /^\+1\. Read$/m);
		assert.equal(items[1].persona, "example");
	} finally {
		await web.close();
		await rt.close();
	}
});

test("/api/about: bearer auth, the character rules and cap, and an approved card reads back", async () => {
	const { house, web, rt, call } = await setup();
	try {
		assert.equal((await call("/api/about", { token: null })).status, 401);
		const empty = (await (await call("/api/about")).json()) as { text: string; hash: string; max: number };
		assert.deepEqual([empty.text, empty.max], ["", 4000]);
		const put = (body: object) => call("/api/about", { method: "PUT", body: JSON.stringify(body) });
		assert.equal((await put({ text: "" })).status, 400, "no hash, no save");
		assert.equal((await put({ text: "a\u200bb", hash: empty.hash })).status, 400);
		assert.equal((await put({ text: "x".repeat(4001) })).status, 400);
		const saved = (await (await put({ text: "Lives in Berlin.\n", hash: empty.hash })).json()) as { text: string; hash: string };
		assert.equal(saved.text, "Lives in Berlin.\n");
		assert.equal(fs.readFileSync(path.join(house.root, "about-alex.md"), "utf8"), "Lives in Berlin.\n");
		assert.equal((await put({ text: "over a newer file\n", hash: empty.hash })).status, 409, "a stale hash cannot overwrite");
		fs.writeFileSync(path.join(house.root, "about-alex.md"), "x\u200by\n");
		assert.equal(((await (await call("/api/about")).json()) as { text: string }).text, "x\\u{200B}y\n", "a hidden character shows escaped");
	} finally {
		await rt.close();
		await web.close();
	}
});

// A message the hop limit turned around is alex's; "pass it on" sends it where it was going, from its sender, at hop 0.
const turnedAround = (house: House, from: string, to: string, extra: Record<string, unknown> = {}) =>
	message(house, "alex", "Filed.", from, { hop: 5, rerouted_from: to, note: "hop 5 is over the limit of 4", ...extra });
const copyOf = (house: House, who: string, id: string) => {
	for (const p of [path.join(house.inbox(who), `${id}.md`), path.join(house.inbox(who), "done", `${id}.md`)])
		if (fs.existsSync(p)) return { path: p, ...parse(fs.readFileSync(p, "utf8"), id, who) };
	return undefined;
};
const pass = (call: Awaited<ReturnType<typeof setup>>["call"], id: string) => call(`/api/messages/${id}/pass`, { method: "POST" });

test("pass it on: delivered from the sender at hop 0 from a whitelist, untrusted, at message priority; alex's copy marked and read", async () => {
	const { house, rt, web, call } = await setup();
	try {
		const id = turnedAround(house, "plain", "example", {
			origin: { from: "alex", quote: "q", card: "c", tool: "t", outcome: "o" },
			task: { id: "t1", attempt: 1, creator: "alex" },
			about: "plain",
			schedule: "0 9 * * 1",
			attachments: ["a.txt"],
		});
		const res = await pass(call, id);
		assert.equal(res.status, 200);
		assert.deepEqual(await res.json(), { ok: true, id, to: "example" });
		const got = copyOf(house, "example", id)!;
		assert.deepEqual(got.meta, { id, from: "plain", to: "example", thread: id, hop: 0, created: got.meta.created, kind: "message", attachments: ["a.txt"] });
		assert.equal(isTrusted([{ meta: got.meta, body: got.body, path: got.path }], ["message"], "alex"), false);
		const mine = copyOf(house, "alex", id)!;
		assert.ok(mine.path.includes(`${path.sep}done${path.sep}`), "passing it on reads it");
		assert.ok(mine.meta.passed_on && Date.parse(mine.meta.passed_on));
		assert.equal(mine.meta.rerouted_from, "example", "alex's copy keeps its reroute");
		await until(() => readDay(path.join(house.root, "runs"), localDate(Date.now())).some((r) => r.persona === "example"), 5000, "example to run");
		const rec = readDay(path.join(house.root, "runs"), localDate(Date.now())).find((r) => r.persona === "example")!;
		assert.equal(rec.priority, "message");
	} finally {
		await rt.close();
		await web.close();
	}
});

test("pass it on twice: the second press is already, and the recipient has one copy", async () => {
	const { house, rt, web, call } = await setup();
	try {
		const id = turnedAround(house, "plain", "example");
		assert.equal((await pass(call, id)).status, 200);
		const again = await pass(call, id);
		assert.equal(again.status, 200);
		assert.deepEqual(await again.json(), { ok: true, id, to: "example", already: true });
		const count = [house.inbox("example"), path.join(house.inbox("example"), "done")].flatMap((d) => (fs.existsSync(d) ? fs.readdirSync(d) : [])).filter((n) => n === `${id}.md`).length;
		assert.equal(count, 1);
	} finally {
		await rt.close();
		await web.close();
	}
});

test("pass it on: a crash after delivery is finished by a repeat press", async () => {
	const { house, rt, web, call } = await setup();
	try {
		const id = turnedAround(house, "plain", "broken");
		fs.mkdirSync(house.inbox("broken"), { recursive: true });
		house.write({ id, from: "plain", to: "broken", thread: id, hop: 0, created: "x" }, "Filed.\n");
		const res = await pass(call, id);
		assert.deepEqual(await res.json(), { ok: true, id, to: "broken", already: true });
		assert.ok(copyOf(house, "alex", id)!.meta.passed_on);
		assert.ok(fs.existsSync(path.join(house.inbox("alex"), "done", `${id}.md`)));
	} finally {
		await rt.close();
		await web.close();
	}
});

test("pass it on: a stored kind outside the allowlist is delivered as a message", async () => {
	const { house, rt, web, call } = await setup();
	try {
		const id = turnedAround(house, "plain", "example", { kind: "schedule" });
		assert.equal((await pass(call, id)).status, 200);
		assert.equal(copyOf(house, "example", id)!.meta.kind, "message");
	} finally {
		await rt.close();
		await web.close();
	}
});

test("pass it on: a repeat press finishes even when the recipient was removed since", async () => {
	const { house, rt, web, call } = await setup();
	try {
		const first = turnedAround(house, "plain", "example");
		assert.equal((await pass(call, first)).status, 200);
		// a crash after the mark was written, before the move
		const crashed = turnedAround(house, "plain", "example");
		const mine = copyOf(house, "alex", crashed)!;
		fs.writeFileSync(mine.path, render({ ...mine.meta, passed_on: new Date().toISOString() }, mine.body));
		fs.rmSync(house.personaDir("example"), { recursive: true });
		for (const id of [first, crashed]) {
			const res = await pass(call, id);
			assert.equal(res.status, 200);
			assert.deepEqual(await res.json(), { ok: true, id, to: "example", already: true });
			assert.ok(fs.existsSync(path.join(house.inbox("alex"), "done", `${id}.md`)));
			assert.ok(copyOf(house, "alex", id)!.meta.passed_on);
		}
	} finally {
		await rt.close();
		await web.close();
	}
});

test("pass it on: refused for what was not turned around, what is gone and what was not a persona", async () => {
	const { house, rt, web, call } = await setup();
	try {
		const plain = message(house, "alex", "hi", "plain");
		assert.equal((await pass(call, plain)).status, 409);
		assert.equal((await pass(call, "nope")).status, 404);
		assert.equal((await call("/api/messages/bad%20id/pass", { method: "POST" })).status, 400);
		assert.equal((await pass(call, turnedAround(house, "plain", "ghost"))).status, 409);
		assert.equal((await pass(call, turnedAround(house, "bots", "example"))).status, 409);
		assert.equal((await pass(call, turnedAround(house, "worker:x", "example"))).status, 409);
		const gone = turnedAround(house, "plain", "example");
		fs.rmSync(house.personaDir("plain"), { recursive: true });
		assert.equal((await pass(call, gone)).status, 409);
		assert.equal(fs.readdirSync(house.inbox("example")).filter((n) => n.endsWith(".md")).length, 0, "nothing was delivered");
	} finally {
		await rt.close();
		await web.close();
	}
});

test("pass it on to a persona whose persona.md fails to load: delivered, with a warning", async () => {
	const { house, rt, web, call } = await setup();
	try {
		const id = turnedAround(house, "plain", "broken");
		const res = await pass(call, id);
		assert.equal(res.status, 200);
		assert.match(String(((await res.json()) as { warning?: string }).warning), /^broken has an error in persona\.md/);
		assert.ok(copyOf(house, "broken", id));
	} finally {
		await rt.close();
		await web.close();
	}
});

test("/api/messages: what still waits in alex/inbox comes along past the limit, so the page never loses an unread", async () => {
	const { house, rt, web, call } = await setup((h) => {
		h.write({ id: "old-notice", from: "bots", to: "alex", thread: "old-notice", hop: 0, created: "2020-01-01T00:00:00.000Z", kind: "notice" }, "Deployed abc.\n");
		fs.mkdirSync(path.join(h.inbox("alex"), "done"), { recursive: true });
		for (const id of ["read-1", "read-2"])
			fs.writeFileSync(path.join(h.inbox("alex"), "done", `${id}.md`), render({ id, from: "plain", to: "alex", thread: id, hop: 0, created: new Date().toISOString(), kind: "message" }, "seen\n"));
	});
	try {
		const { messages } = (await (await call("/api/messages?limit=1")).json()) as { messages: { id: string; done: boolean }[] };
		assert.equal(messages[0].id === "old-notice", false, "the newest message fills the page");
		assert.ok(messages.some((m) => m.id === "old-notice" && !m.done), "the old unread notice comes along");
		assert.ok(!messages.some((m) => m.id === "read-1" && messages[0].id !== "read-1"), "read mail past the limit stays out");
		const one = (await (await call("/api/messages?persona=plain&limit=1")).json()) as { messages: { id: string }[] };
		assert.ok(!one.messages.some((m) => m.id === "old-notice"), "a persona's own list does not take alex's unread");
		assert.ok(house.scan("alex").messages.some((m) => m.meta.id === "old-notice"));
	} finally {
		await rt.close();
		await web.close();
	}
});

test("pass it on: the feed shows the delivery once, saying Alex passed it on", async () => {
	const { house, rt, web, call } = await setup();
	try {
		const id = turnedAround(house, "plain", "example");
		const before = (await (await call("/api/feed")).json()) as { messages: { id: string; to: string; rerouted_from?: string }[] };
		assert.equal(before.messages.find((m) => m.id === id)?.rerouted_from, "example", "turned around, the feed has alex's copy");
		assert.equal((await pass(call, id)).status, 200);
		const after = (await (await call("/api/feed")).json()) as { messages: { id: string; to: string; passed_on?: string }[] };
		const items = after.messages.filter((m) => m.id === id);
		assert.equal(items.length, 1);
		assert.equal(items[0].to, "example");
		assert.ok(items[0].passed_on, "the delivery carries that Alex passed it on");
	} finally {
		await rt.close();
		await web.close();
	}
});

test("DELETE /api/personas/<id>: needs the token and the id as confirm; archives the folder; refuses admin and unknown ids", async () => {
	const { house, rt, web, call } = await setup((h) => {
		fs.mkdirSync(h.personaDir("admin"), { recursive: true });
		fs.writeFileSync(path.join(h.personaDir("admin"), "persona.md"), persona("Admin."));
	});
	try {
		const del = (id: string, body: unknown, token?: string | null) => call(`/api/personas/${id}`, { method: "DELETE", body: JSON.stringify(body), token });
		fs.writeFileSync(path.join(house.personaDir("plain"), "memory.md"), "one\ntwo\n");
		// The setup page learns what goes, and that admin offers no delete.
		const setupOf = async (id: string) => (await (await call(`/api/personas/${id}/setup`)).json()) as { delete: { allowed: boolean; why?: string; loses?: { memory_lines: number } } };
		assert.equal((await setupOf("plain")).delete.allowed, true);
		assert.equal((await setupOf("plain")).delete.loses?.memory_lines, 2);
		const admin = (await setupOf("admin")).delete;
		assert.equal(admin.allowed, false);
		assert.match(admin.why ?? "", /admin cannot be deleted/);

		assert.equal((await del("plain", { confirm: "plain" }, null)).status, 401);
		assert.equal((await del("plain", {})).status, 400, "no confirm");
		assert.equal((await del("plain", { confirm: "example" })).status, 400, "the wrong confirm");
		assert.ok(fs.existsSync(house.personaDir("plain")), "a refused delete keeps the folder");
		assert.equal((await del("admin", { confirm: "admin" })).status, 403);
		assert.ok(fs.existsSync(house.personaDir("admin")));
		assert.equal((await del("ghost", { confirm: "ghost" })).status, 404);
		assert.equal((await del("Bad%20id", { confirm: "Bad id" })).status, 400);

		const ok = await del("plain", { confirm: "plain" });
		assert.equal(ok.status, 200);
		const out = (await ok.json()) as { ok: boolean; archived_to: string };
		assert.match(out.archived_to, /^archive\/personas\/plain-\d{8}-\d{6}/);
		assert.ok(!fs.existsSync(house.personaDir("plain")), "the persona folder is gone");
		assert.equal(fs.readFileSync(path.join(house.root, out.archived_to, "memory.md"), "utf8"), "one\ntwo\n", "its files are in the archive");
		const list = (await (await call("/api/personas")).json()) as { personas: { id: string }[] };
		assert.ok(!list.personas.some((p) => p.id === "plain"), "the list no longer has it");
		assert.equal((await del("plain", { confirm: "plain" })).status, 404, "a second delete finds nothing");
	} finally {
		await rt.close();
		await web.close();
	}
});

test("the feed carries memory rewrites as kind memory items", async () => {
	const { house, rt, web, call } = await setup();
	try {
		logMemoryChange(house, { id: "mem_01A", at: new Date().toISOString(), persona: "example", action: "rewritten", by: "example", before_chars: 100, after_chars: 20, dropped: [{ text: "- old line" }], dropped_total: 5, shrink: true, diff: "@@ -1,1 +1,1 @@\n-old line\n+new\n" });
		const feed = (await (await call("/api/feed")).json()) as { messages: Record<string, unknown>[] };
		const item = feed.messages.find((m) => m.kind === "memory")!;
		assert.deepEqual([item.persona, item.before_chars, item.after_chars, item.dropped, item.shrink, item.dropped_total], ["example", 100, 20, 1, true, 5]);
		assert.match(String(item.diff), /^-old line$/m);
	} finally {
		await web.close();
		await rt.close();
	}
});

test("the feed survives a ledger line with malformed dropped entries, and shows 30 records of about 20 KB", async () => {
	const { house, rt, web, call } = await setup();
	try {
		const file = path.join(house.runsDir(), "memory-changes.jsonl");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const base = { at: new Date().toISOString(), persona: "example", action: "rewritten", by: "example", before_chars: 10, after_chars: 5, diff: "" };
		fs.writeFileSync(file, `${JSON.stringify({ ...base, id: "mem_bad", dropped: [null, 3, { text: "kept" }] })}\n`);
		for (let i = 0; i < 30; i++)
			logMemoryChange(house, { ...base, id: `mem_big${String(i).padStart(2, "0")}`, at: new Date(Date.now() + i).toISOString(), action: "rewritten", dropped: [], diff: "d".repeat(20 * 1024) });
		const res = await call("/api/feed?limit=1000");
		assert.equal(res.status, 200);
		const feed = (await res.json()) as { messages: Record<string, unknown>[] };
		const ids = feed.messages.filter((m) => m.kind === "memory").map((m) => m.id);
		assert.equal(ids.length, 31);
		assert.equal(feed.messages.find((m) => m.id === "mem_bad")?.dropped, 1);
	} finally {
		await web.close();
		await rt.close();
	}
});

test("GET /api/outcomes groups the scorecards by week, newest first, joins a held line to its review run, and filters by persona", async () => {
	const { house, rt, web, call } = await setup();
	try {
		const line = (persona: string, week: string, at: string, extra: object = {}) => ({
			id: `outcome_reflect-${persona}-${week}`, at, persona, week, held: true, from: "", to: "", runs: 12, bad: 3, wrong: 1, good: 2, infra: 0, bad_or_wrong: 4, tokens: null, changes: [], reverted: [],
			prev: { runs: 10, bad_or_wrong: 1 }, rate: 0.33, prev_rate: 0.1, verdict: "worse", skills: [{ name: "deploy-check", runs: 3, bad_or_wrong: 2 }], ...extra,
		});
		const at1 = new Date(Date.now() - 7 * 86_400_000).toISOString();
		const at2 = new Date(Date.now() - 60_000).toISOString();
		const file = path.join(house.runsDir(), "outcomes.jsonl");
		fs.writeFileSync(file, [line("example", "202611011900", at1), line("example", "202611081900", at2, { review_run: "GONE" }), line("plain", "202611081900", at2, { held: false, verdict: "too few runs to say", prev: null })].map((l) => `${JSON.stringify(l)}\n`).join(""));
		const started = Date.now() - 50_000;
		writeRecordFor(house, { id: "01REVIEWRUN", persona: "example", triggers: ["reflect"], status: "succeeded", started: localIso(started), consumed: ["reflect-example-202611081900"], reflect: { skills_saved: 1, skills_deleted: 0, memory_rewritten: false, notes: 0 } });
		const got = (await (await call("/api/outcomes")).json()) as { weeks: { week: string; at: string; lines: { persona: string; verdict: string; review: { run: string; date: string; status: string; reflect: unknown } | null; skills: unknown[] }[] }[] };
		assert.deepEqual(got.weeks.map((w) => w.week), ["202611081900", "202611011900"]);
		assert.equal(got.weeks[0].at, "2026-11-08T19:00:00.000Z");
		assert.deepEqual(got.weeks[0].lines.map((l) => [l.persona, l.verdict]), [["example", "worse"], ["plain", "too few runs to say"]]);
		assert.deepEqual(got.weeks[0].lines[0].review, { run: "01REVIEWRUN", date: localDate(started), status: "succeeded", reflect: { skills_saved: 1, skills_deleted: 0, memory_rewritten: false, notes: 0 } }, "found through the fire it consumed");
		assert.equal(got.weeks[0].lines[1].review, null, "a quiet week has no review run");
		assert.equal(got.weeks[1].lines[0].review, null, "no record");
		assert.deepEqual(got.weeks[0].lines[0].skills, [{ name: "deploy-check", runs: 3, bad_or_wrong: 2 }]);
		const one = (await (await call("/api/outcomes?weeks=1&persona=plain")).json()) as { weeks: { lines: { persona: string }[] }[] };
		assert.equal(one.weeks.length, 1);
		assert.deepEqual(one.weeks[0].lines.map((l) => l.persona), ["plain"]);
		assert.equal((await call("/api/outcomes?weeks=x")).status, 400);
		assert.equal((await call("/api/outcomes?persona=BAD%20ID")).status, 400);
		assert.equal((await call("/api/outcomes", { token: null })).status, 401);
	} finally {
		await web.close();
		await rt.close();
	}
});

test("GET /api/outcomes skips a malformed line among good ones and answers 200; a line's review run is read straight from its record", async () => {
	const { house, rt, web, call } = await setup();
	try {
		const line = (week: string, extra: object = {}) => ({
			id: `outcome_reflect-example-${week}`, at: new Date(Date.now() - 60_000).toISOString(), persona: "example", week, held: true, from: "", to: "", runs: 1, bad: 0, wrong: 0, good: 0, infra: 0, bad_or_wrong: 0, tokens: null, changes: [], reverted: [],
			prev: null, rate: 0, prev_rate: null, verdict: "same", skills: [], ...extra,
		});
		const file = path.join(house.runsDir(), "outcomes.jsonl");
		fs.writeFileSync(file, [
			line("202611011900"),
			line("999999999999999"),
			line("20261108190", {}),
			line("202611151900", { changes: "oops" }),
			line("202611221900", { skills: null }),
			"{not json",
			line("202611081900", { review_run: "01DIRECT" }),
		].map((l) => (typeof l === "string" ? l : JSON.stringify(l)) + "\n").join(""));
		writeRecordFor(house, { id: "01DIRECT", persona: "example", triggers: ["reflect"], status: "succeeded", started: localIso(Date.now() - 50_000), consumed: [] });
		const res = await call("/api/outcomes");
		assert.equal(res.status, 200);
		const got = (await res.json()) as { weeks: { week: string; lines: { review: { run: string } | null }[] }[] };
		assert.deepEqual(got.weeks.map((w) => w.week), ["202611081900", "202611011900"], "only the good lines");
		assert.equal(got.weeks[0].lines[0].review?.run, "01DIRECT", "found by the id the line names");
	} finally {
		await web.close();
		await rt.close();
	}
});

function writeRecordFor(house: House, o: Record<string, unknown>) {
	writeRecord(house.runsDir(), { priority: "cron", session_id: null, prompt_id: null, prompt_time: null, prompt_sent: true, location: "", deadline: "", paused_since: null, approvals: {}, ended: null, duration_ms: 1, outcome: "succeeded", summary: null, tokens: null, error: null, ...o } as unknown as RunRecord);
}

test("the status route, which needs no token, says whether a model is configured and nothing of it; GET /api/model needs the token and has no key", async () => {
	const yaml = "model:\n  provider: omlx\n  base_url: https://models.secret-host.example:8443/v1/\n  id: secret-model-id\n  key_file: secret_key\n  thinking: medium\n  max_tokens: 16384\n";
	const config = loadConfig(makeHouse({}, yaml).root, {});
	const { rt, web, call } = await setup(undefined, { modelChoice: resolveModel(config), probe: async () => "the model's server is unreachable: ECONNREFUSED" }, yaml);
	try {
		await until(() => typeof rt.model === "string", 10_000, "the probe");
		const open = await (await call("/api/status", { token: null })).text();
		const st = JSON.parse(open);
		assert.equal(st.model, "unreachable");
		assert.equal(st.model_error, "the model's server is unreachable: ECONNREFUSED");
		assert.equal(st.model_configured, true);
		for (const secret of ["secret-host", "secret-model-id", "secret_key", "8443"]) assert.ok(!open.includes(secret), `the open status route does not say ${secret}`);
		assert.equal((await call("/api/model", { token: null })).status, 401);
		const gated = await (await call("/api/model")).json();
		assert.deepEqual(gated, { configured: true, api: "openai-completions", provider: "omlx", id: "secret-model-id", base_url: "https://models.secret-host.example:8443/v1", thinking: "medium", context_window: 131_072 });
		assert.ok(!JSON.stringify(gated).match(/key/i), "no key field and no key file name");
	} finally {
		await web.close();
		await rt.close();
	}
});

test("a route that throws answers 500 with a fixed sentence; the detail, which may name a path, goes to the log", async () => {
	const logs: string[] = [];
	const { rt, web, call } = await setup(undefined, { log: (l) => logs.push(l) });
	try {
		Object.defineProperty(rt, "modelView", { get: () => { throw new Error("ENOENT: no such file, open '/Users/someone/secret/place'"); } });
		const r = await call("/api/model");
		assert.equal(r.status, 500);
		const text = await r.text();
		assert.ok(!text.includes("/Users/someone"), text);
		assert.match(text, /the log says what/);
		assert.ok(logs.some((l) => l.includes("/api/model failed") && l.includes("/Users/someone/secret/place")));
	} finally {
		await web.close();
		await rt.close();
	}
});
