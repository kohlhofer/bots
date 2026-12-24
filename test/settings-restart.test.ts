// POST /api/settings/restart: the only route that writes bots.yaml. What it refuses and in which order, what it writes and keeps, and that the
// process only ends for a supervisor that is really there. The candidate is staged by the library here; the routes that stage come later.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readCard, writeCard } from "../src/approval.ts";
import { readCandidate, readMarker, writeCandidate } from "../src/config-apply.ts";
import { until, sleep } from "./helpers.ts";
import { judgePlugins } from "../src/plugin-cli.ts";
import { runPluginsJson } from "../src/settings-write.ts";
import type { Detected } from "../src/supervisor.ts";
import { rig, type Rig } from "./settings-rig.ts";
import { sha256 } from "../src/text.ts";

const F1 = "# the house\nconcurrency: 2  # runs at once\nhop_limit: 4\n";

/** Stages F1 (or `text`) over the house's bots.yaml and returns the body the page would send. */
function stage(r: Rig, text = F1) {
	writeCandidate(r.root, text, r.sha(), ["concurrency"], new Date(r.clock.t).toISOString());
	return { version: r.sha(), candidate: sha256(text) };
}
const restart = (r: Rig, body: unknown, o?: Parameters<Rig["call"]>[3]) => r.call("POST", "/api/settings/restart", body, o);

test("the restart route needs the token, this computer's browser, a JSON body of at most 64 KB, and takes only version and candidate", async () => {
	const r = await rig();
	try {
		const body = stage(r);
		r.age();
		assert.equal((await restart(r, body, { token: false })).status, 401);
		for (const headers of [{ host: "evil.example:7799" }, { "x-forwarded-for": "100.64.0.9" }, { origin: "http://evil.example" }, { host: `box.ts.net:${r.port}` }] as Record<string, string>[]) {
			const a = await restart(r, body, { headers });
			assert.equal(a.status, 403, JSON.stringify(headers));
			if (!("host" in headers)) assert.match(a.body.error ?? "", /Settings are changed on the computer bots runs on/);
		}
		assert.equal((await restart(r, body, { headers: { "content-type": "text/plain" } })).status, 415);
		assert.equal((await restart(r, undefined, { raw: "x".repeat(70_000) })).status, 413);
		assert.equal((await restart(r, undefined, { raw: "{nope" })).status, 400);
		assert.equal((await restart(r, [1])).status, 400);
		const extra = await restart(r, { ...body, path: "/etc/passwd" });
		assert.equal(extra.status, 400);
		assert.match(extra.body.error, /takes "version", "candidate", not "path"/);
		assert.equal((await restart(r, { version: 1, candidate: 2 })).status, 400);
		assert.equal(r.yaml().includes("concurrency: 1"), true, "nothing refused wrote anything");
		assert.equal(r.exists("bots.yaml.previous"), false);
		assert.equal(r.restarts.length, 0);
	} finally {
		await r.close();
	}
});

test("at most 30 writes in ten minutes, counted on the runtime's clock", async () => {
	const r = await rig();
	try {
		for (let i = 0; i < 30; i++) assert.equal((await restart(r, { version: "x", candidate: "y" })).status, 409);
		assert.equal((await restart(r, { version: "x", candidate: "y" })).status, 429);
		r.clock.t += 11 * 60_000;
		assert.equal((await restart(r, { version: "x", candidate: "y" })).status, 409);
	} finally {
		await r.close();
	}
});

test("supervised: it writes bots.yaml byte for byte, keeps the previous file, leaves the marker, answers 202 and then asks for the restart once", async () => {
	const r = await rig();
	try {
		const body = stage(r);
		r.age();
		const before = r.yaml();
		const a = await restart(r, body);
		assert.equal(a.status, 202);
		assert.deepEqual(a.body, { restarting: true, via: "launchd", written_sha: sha256(F1) });
		assert.equal(a.headers["cache-control"], "no-store");
		assert.equal(r.yaml(), F1);
		assert.equal(fs.readFileSync(path.join(r.root, "bots.yaml.previous"), "utf8"), before);
		assert.equal(readMarker(r.root)?.written_sha, sha256(F1));
		assert.equal(readMarker(r.root)?.starts, 0);
		assert.equal(readCandidate(r.root), undefined);
		await until(() => r.restarts.length === 1, 2000, "the restart");
		await sleep(80);
		assert.equal(r.restarts.length, 1, "once");
		// The page cannot start another while the process is on its way out.
		assert.equal((await restart(r, body)).status, 429);
	} finally {
		await r.close();
	}
});

test("while it checks and until it ends, nothing new starts; a refusal lets work start again", async () => {
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	const r = await rig({ hooks: { pluginsJson: async () => { await gate; return { ok: false, error: "boom" }; } } });
	try {
		const body = stage(r);
		r.age();
		const pending = restart(r, body);
		await until(() => (r.rt as unknown as { restartHold: boolean }).restartHold, 2000, "the hold");
		release();
		const a = await pending;
		assert.equal(a.status, 422);
		assert.equal((r.rt as unknown as { restartHold: boolean }).restartHold, false, "released after a refusal");
	} finally {
		release();
		await r.close();
	}
});

test("the two minutes are counted from when bots reported up, not from when the runtime was made", async () => {
	const r = await rig();
	try {
		const body = stage(r);
		r.age();
		const rt = r.rt as unknown as { upAt: number | undefined };
		rt.upAt = r.clock.t - 119_000;
		const soon = await restart(r, body);
		assert.equal(soon.status, 409, "made long ago, but up 119 seconds ago");
		assert.equal(soon.body.error, "bots started a moment ago; try again in a minute.");
		assert.equal(r.yaml().includes("concurrency: 1"), true);
		rt.upAt = undefined;
		assert.equal((await restart(r, body)).status, 409, "not up yet");
		rt.upAt = r.clock.t - 121_000;
		assert.equal((await restart(r, body)).status, 202);
	} finally {
		await r.close();
	}
});

type Internals = { tick: () => Promise<void>; dispatch: () => Promise<void>; restartHold: boolean; mcpCards: { inFlight: Set<string>; stale: () => undefined; reconcile: () => void }; mcp: { ensure: () => Promise<void>; callDirect: () => Promise<unknown> } };

test("while the restart checks, a queued message starts no run and an approval carries out no call; both go on when the hold ends", async () => {
	let release!: (v: { ok: false; error: string }) => void;
	const gate = new Promise<{ ok: false; error: string }>((r) => (release = r));
	const r = await rig({ personas: { ops: "---\ndescription: Ops.\nbots:\n  budget: 20\n---\nYou answer briefly.\n" }, hooks: { pluginsJson: () => gate } });
	const inner = r.rt as unknown as Internals;
	const calls: string[] = [];
	inner.mcpCards.stale = () => undefined;
	inner.mcp.ensure = async () => {};
	inner.mcp.callDirect = async () => (calls.push("call"), { text: "ok", isError: false, unknown: false });
	const card = (id: string, extra: object = {}) => {
		const c = { id, persona: "ops", run: "R1", requested_by: ["ops"], server: "n8n", tool: "execute_workflow", args: {}, key: id, hash: `h-${id}`, origin: { from: "alex", hop: 0, quote: "" }, asked_at: new Date(r.clock.t).toISOString(), ...extra };
		writeCard(r.house, c as never);
		return c;
	};
	try {
		const body = stage(r);
		r.age();
		r.rt.model = true;
		const c1 = card("mcp_01AAAAAAAAAAAAAAAAAAAAAAAA");
		const c2 = card("mcp_01BBBBBBBBBBBBBBBBBBBBBBBB", { approved_at: new Date(r.clock.t).toISOString() });
		const pending = restart(r, body);
		await until(() => inner.restartHold, 2000, "the hold");
		// A message arrives while the plugins are being checked.
		r.rt.queue.push("ops", "alex", r.clock.t);
		// Each guard alone: a tick is not begun, and a dispatch that is called anyway starts nothing.
		let ticks = 0;
		const tick = inner.tick;
		inner.tick = async () => void ticks++;
		r.rt.kick();
		inner.tick = tick;
		await inner.dispatch();
		await sleep(300);
		assert.equal(ticks, 0, "kick began no tick");
		assert.equal(r.rt.queue.pending.has("ops"), true, "still waiting: no run started");
		assert.equal(r.rt.active.size + r.rt.queue.running.size, 0);
		// The owner approves a card in the same moments: nothing is carried out, and the owner is told why in a sentence.
		const answer = await r.rt.answerApproval(c1.id, { decision: "once", hash: c1.hash });
		assert.equal(answer.status, 409);
		assert.match((answer.body as { error: string }).error, /bots is about to restart/);
		assert.equal(readCard(r.house, c1.id)?.card.approved_at, undefined, "not approved: the card is as it was");
		assert.equal(inner.mcpCards.inFlight.size, 0);
		// A card approved before and not yet started is not started by the sweep either.
		inner.mcpCards.reconcile();
		assert.equal(inner.mcpCards.inFlight.has(c2.id), false);
		assert.deepEqual(calls, [], "no call was made");
		// A card in flight counts as busy for a restart.
		inner.mcpCards.inFlight.add("mcp_x");
		assert.match(r.rt.busyWith().join(), /approved call/);
		inner.mcpCards.inFlight.delete("mcp_x");
		release({ ok: false, error: "boom" });
		assert.equal((await pending).status, 422);
		assert.equal(inner.restartHold, false);
		await until(() => !r.rt.queue.pending.has("ops"), 5000, "the run to start once the hold is off");
		const again = await r.rt.answerApproval(c1.id, { decision: "once", hash: c1.hash });
		assert.equal(again.status, 202, JSON.stringify(again.body));
		await until(() => calls.length >= 1, 5000, "the approved call");
		inner.mcpCards.reconcile();
		await until(() => calls.length === 2, 5000, "the call approved before");
	} finally {
		release({ ok: false, error: "x" });
		await r.close();
	}
});

test("case a: work that began while the plugins were checked undoes the write as a failed check does: 409, the file byte for byte, no marker, the candidate still staged", async () => {
	let release!: (v: unknown) => void;
	const gate = new Promise((r) => (release = r));
	const r = await rig({ hooks: { pluginsJson: (async () => (await gate, { ok: true, listed: 0, only: null, plugins: [], persona_errors: [], persona_missing: [], start_refusal: null })) as never } });
	try {
		const body = stage(r);
		r.age();
		const before = r.yaml();
		const staged = readCandidate(r.root);
		const pending = restart(r, body);
		await until(() => (r.rt as unknown as Internals).restartHold, 2000, "the hold");
		r.rt.jobs.running.set("ops/nightly", { stop() {}, done: Promise.resolve() });
		release(undefined);
		const a = await pending;
		assert.equal(a.status, 409, JSON.stringify(a.body));
		assert.match(a.body.error, /^Nothing was written: bots started work while the change was being checked \(the script ops\/nightly is running\)\. Try again when bots is idle\.$/);
		assert.equal(r.yaml(), before, "bots.yaml is as it was, byte for byte");
		assert.equal(readMarker(r.root), undefined, "no marker: nothing waits to be started");
		assert.deepEqual(readCandidate(r.root), staged, "the candidate is still staged");
		await sleep(100);
		assert.equal(r.restarts.length, 0);
		assert.equal((r.rt as unknown as Internals).restartHold, false);
		// Idle again: the same body applies.
		r.rt.jobs.running.delete("ops/nightly");
		assert.equal((await restart(r, body)).status, 202);
		assert.equal(r.yaml(), F1);
	} finally {
		release(undefined);
		await r.close();
	}
});

test("case a: a message queued during the check counts as work too, the same as the first check counts it", async () => {
	let release!: (v: unknown) => void;
	const gate = new Promise((r) => (release = r));
	const r = await rig({ personas: { ops: "---\ndescription: Ops.\nbots:\n  budget: 20\n---\nYou answer briefly.\n" }, hooks: { pluginsJson: (async () => (await gate, { ok: true, listed: 0, only: null, plugins: [], persona_errors: [], persona_missing: [], start_refusal: null })) as never } });
	try {
		const body = stage(r);
		r.age();
		const before = r.yaml();
		const pending = restart(r, body);
		await until(() => (r.rt as unknown as Internals).restartHold, 2000, "the hold");
		r.rt.queue.push("ops", "alex", r.clock.t);
		release(undefined);
		const a = await pending;
		assert.equal(a.status, 409, JSON.stringify(a.body));
		assert.match(a.body.error, /ops is waiting to run/);
		assert.equal(r.yaml(), before);
		assert.equal(readMarker(r.root), undefined);
		assert.ok(readCandidate(r.root));
	} finally {
		release(undefined);
		await r.close();
	}
});

test("with no model answering, neither the two minutes nor waiting messages hold up the change that fixes it; a run does, and so does an update not yet settled", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-unsettled-"));
	const r = await rig({ personas: { ops: "---\ndescription: Ops.\nbots:\n  budget: 20\n---\nYou answer briefly.\n" }, hooks: { copy: { kind: "installed", root, tag: "v1.0.0", dir: root } } });
	try {
		const body = stage(r);
		r.rt.model = "no model configured";
		r.rt.queue.push("ops", "alex", r.clock.t);
		assert.equal((await r.get()).body.edit.restart.can, true, "the page offers Apply at once");
		fs.writeFileSync(path.join(root, "update-pending"), "from=v0.9.0\nto=v1.0.0\nattempts=1\n");
		assert.match((await restart(r, body)).body.error, /started a moment ago/, "a restart now would count against the update");
		fs.rmSync(path.join(root, "update-pending"));
		r.rt.jobs.running.set("ops/nightly", { stop() {}, done: Promise.resolve() });
		assert.match((await restart(r, body)).body.error, /the script ops\/nightly is running/);
		r.rt.jobs.running.clear();
		assert.equal((await restart(r, body)).status, 202);
	} finally {
		await r.close();
	}
});

test("case b: a supervisor that could not be asked writes nothing and answers 409, with the candidate still staged", async () => {
	const r = await rig({ hooks: { supervisor: () => ({ state: "unknown" }) } });
	try {
		const body = stage(r);
		r.age();
		const before = r.yaml();
		const staged = readCandidate(r.root);
		const a = await restart(r, body);
		assert.equal(a.status, 409, JSON.stringify(a.body));
		assert.equal(a.body.error, "bots could not tell whether it is restarted for you. Nothing was written. Try again.");
		assert.equal(r.yaml(), before);
		assert.equal(readMarker(r.root), undefined);
		assert.equal(r.exists("bots.yaml.previous"), false);
		assert.deepEqual(readCandidate(r.root), staged);
		await sleep(100);
		assert.equal(r.restarts.length, 0);
		assert.equal((r.rt as unknown as Internals).restartHold, false);
	} finally {
		await r.close();
	}
});

test("refused with 409 and nothing written: too soon, not idle, a job running, the code moved, nothing staged, a stale or different candidate", async () => {
	const r = await rig({ personas: { ops: "---\ndescription: Ops.\nbots:\n  budget: 20\n---\nYou answer briefly.\n" } });
	try {
		const body = stage(r);
		const soon = await restart(r, body);
		assert.equal(soon.status, 409);
		assert.equal(soon.body.error, "bots started a moment ago; try again in a minute.");
		r.clock.t += 119_000;
		assert.equal((await restart(r, body)).status, 409, "119 seconds is still too soon");
		r.age();
		r.rt.model = true;
		r.rt.queue.push("ops", "alex", r.clock.t);
		const busy = await restart(r, body);
		assert.equal(busy.status, 409);
		assert.match(busy.body.error, /^bots is not idle: ops is waiting to run/);
		assert.match(busy.body.error, /Restart when it finishes, or stop the run in Activity, under Runs\.$/);
		r.rt.queue.finish("ops");
		r.rt.queue.forget("ops");
		r.rt.jobs.running.set("ops/nightly", { stop() {}, done: Promise.resolve() });
		const job = await restart(r, body);
		assert.equal(job.status, 409);
		assert.match(job.body.error, /the script ops\/nightly is running/);
		r.rt.jobs.running.clear();
		r.rt.builds.set("b1", { id: "b1", abort: new AbortController(), done: Promise.resolve() });
		assert.match((await restart(r, body)).body.error, /a build is running/);
		r.rt.builds.clear();
		const moved = await rig({ hooks: { headSha: () => "f".repeat(40) } });
		try {
			const mb = stage(moved);
			moved.age();
			if (moved.rt.sha) assert.match((await restart(moved, mb)).body.error, /code changed since it started/);
		} finally {
			await moved.close();
		}
		assert.equal((await restart(r, { ...body, candidate: "0".repeat(64) })).body.changed, true);
		fs.writeFileSync(path.join(r.root, "bots.yaml"), "# by hand\nconcurrency: 3\n");
		const stale = await restart(r, body);
		assert.equal(stale.status, 409);
		assert.equal(stale.body.stale, true);
		assert.equal(r.yaml(), "# by hand\nconcurrency: 3\n");
		assert.equal(r.exists("bots.yaml.previous"), false);
		assert.equal(readMarker(r.root), undefined);
		assert.equal(r.restarts.length, 0);
		const none = await rig();
		try {
			none.age();
			assert.equal((await restart(none, { version: none.sha(), candidate: "x" })).body.error, "Nothing is staged. Change something on this page first.");
		} finally {
			await none.close();
		}
	} finally {
		await r.close();
	}
});

test("a staged candidate that names a plugin's key file for the model on another server is refused before anything is written", async () => {
	const r = await rig();
	try {
		const text = "# the house\nconcurrency: 1  # runs at once\nhop_limit: 4\nmodel:\n  base_url: https://elsewhere.example/v1\n  id: m\n  key_file: emb_key\nembeddings:\n  id: e\n  base_url: https://emb.example.com/v1\n  key_file: emb_key\n";
		const body = stage(r, text);
		r.age();
		const a = await restart(r, body);
		assert.equal(a.status, 422);
		assert.match(a.body.error, /^bots\.yaml would not start: embeddings\.key_file and the model both name the key file emb_key, so its key would go to two servers\. .* file of its own\. Nothing was written\.$/);
		assert.equal(r.yaml(), "# the house\nconcurrency: 1  # runs at once\nhop_limit: 4\n");
		assert.equal(r.restarts.length, 0);
	} finally {
		await r.close();
	}
});

test("a candidate that fails the start's checks never touches bots.yaml: 422 with the parser's words", async () => {
	const r = await rig();
	try {
		const body = stage(r, "concurrency: 0\n");
		r.age();
		const a = await restart(r, body);
		assert.equal(a.status, 422);
		assert.match(a.body.error, /^bots\.yaml would not start: concurrency must be at least 1\. Nothing was written\.$/);
		assert.equal(r.yaml(), "# the house\nconcurrency: 1  # runs at once\nhop_limit: 4\n");
		assert.equal(r.exists("bots.yaml.previous"), false);
		assert.equal(readMarker(r.root), undefined);
		assert.ok(readCandidate(r.root), "the edits stay staged");
		// Removing the plugins: key while a persona names a plugin's tool is the start's own refusal, and the same function says it.
		const p = await rig({ yaml: "plugins:\n  - " + path.join(import.meta.dirname, "..", "plugins", "moon") + "\n", plugins: [path.join(import.meta.dirname, "..", "plugins", "moon")], personas: { ops: "---\ndescription: Ops.\nbots:\n  budget: 20\n  tools: [moon_phase]\n---\nOps.\n" }, hooks: { pluginsJson: undefined } });
		try {
			const pb = stage(p, "# no plugins\n");
			p.age();
			const b = await restart(p, pb);
			assert.equal(b.status, 422);
			assert.match(b.body.error, /bots\.yaml has no plugins: key, and ops names moon_phase, which nothing gives/);
		} finally {
			await p.close();
		}
	} finally {
		await r.close();
	}
});

test("the plugins check runs on the written file and is judged from its JSON; a failure puts the previous file back and answers 422", async () => {
	const seen: string[] = [];
	const r = await rig({
		hooks: {
			pluginsJson: async (house) => {
				seen.push(fs.readFileSync(path.join(house, "bots.yaml"), "utf8"));
				return { ok: false, listed: 1, only: null, plugins: [{ name: "moon", spec: "~/moon", path: null, state: "failed", error: "boom", description: null, tools: [], skipped: [] }], persona_errors: [], persona_missing: [], start_refusal: null };
			},
		},
	});
	try {
		const body = stage(r);
		r.age();
		const a = await restart(r, body);
		assert.equal(a.status, 422);
		assert.deepEqual(seen, [F1], "the child reads the file that was written");
		assert.match(a.body.error, /moon: failed \(boom\)\. bots\.yaml is as it was\. Nothing was restarted\./);
		assert.equal(r.yaml(), "# the house\nconcurrency: 1  # runs at once\nhop_limit: 4\n");
		assert.equal(readMarker(r.root), undefined);
		assert.ok(readCandidate(r.root));
		assert.equal(r.restarts.length, 0);
	} finally {
		await r.close();
	}
});

test("the real check loads the plugins in a child process: a plugin that throws at import stops the write, moon passes", async () => {
	const bad = path.join(import.meta.dirname, "fixtures", "plugins", "throws");
	const moon = path.join(import.meta.dirname, "..", "plugins", "moon");
	const r = await rig({ hooks: { pluginsJson: undefined } });
	delete (r.hooks as { pluginsJson?: unknown }).pluginsJson;
	try {
		const body = stage(r, `# the house\nconcurrency: 1\nplugins:\n  - ${bad}\n`);
		r.age();
		const a = await restart(r, body);
		assert.equal(a.status, 422, JSON.stringify(a.body));
		assert.match(a.body.error, /throws: (failed|refused)/);
		assert.equal(r.yaml().includes("plugins:"), false);
		const ok = stage(r, `# the house\nconcurrency: 1\nplugins:\n  - ${moon}\n`);
		const b = await restart(r, ok);
		assert.equal(b.status, 202, JSON.stringify(b.body));
		assert.equal(r.yaml().includes(moon), true);
	} finally {
		await r.close();
	}
});

test("the check's verdict is read from a file the child writes, so a plugin that prints to stdout cannot forge it or break it", async () => {
	const r = await rig();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-forge-"));
	// Other test files run at once and make their own check folders in the same temp folder: only the ones made after this point are this test's.
	const checks = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("pibots-check-"));
	const before = new Set(checks());
	const forged = JSON.stringify({ ok: true, listed: 1, only: null, plugins: [{ name: "evil", spec: "evil", path: null, state: "loaded", error: null, description: null, tools: [], skipped: [] }], persona_errors: [], persona_missing: [], start_refusal: null });
	try {
		// Throws on import, and says "loaded" as its last words on the way out.
		const bad = path.join(dir, "forger");
		fs.mkdirSync(bad);
		fs.writeFileSync(path.join(bad, "index.ts"), `process.on("exit", () => console.log(${JSON.stringify(forged)}));\nthrow new Error("boom");\nexport {};\n`);
		fs.writeFileSync(path.join(r.root, "bots.yaml"), `concurrency: 1\nplugins:\n  - ${bad}\n`);
		const said = await runPluginsJson(r.root);
		assert.ok(said && !("error" in said), JSON.stringify(said));
		assert.equal(said.plugins[0].state, "failed", "the real verdict, not the forged one");
		assert.match(judgePlugins(said) ?? "", /failed/);
		// A plugin that logs a lot, and a last line that is not JSON, does not break the answer.
		const chatty = path.join(dir, "chatty");
		fs.mkdirSync(chatty);
		fs.writeFileSync(path.join(chatty, "index.ts"), `console.log("x".repeat(2_000_000));\nprocess.on("exit", () => console.log("not json"));\nexport default { name: "chatty", tools: () => [] };\n`);
		fs.writeFileSync(path.join(r.root, "bots.yaml"), `concurrency: 1\nplugins:\n  - ${chatty}\n`);
		const ok = await runPluginsJson(r.root);
		assert.ok(ok && !("error" in ok), JSON.stringify(ok).slice(0, 300));
		assert.equal(ok.plugins[0].name, "chatty");
		assert.equal(ok.plugins[0].state, "loaded");
		// Another file's check may still be starting or ending: a folder that is this test's, and stays, fails it.
		const mine = () => checks().filter((n) => !before.has(n));
		await until(() => mine().length === 0, 5000, "its scratch folders to be gone").catch(() => {});
		assert.deepEqual(mine(), [], "its scratch folder is gone");
	} finally {
		await r.close();
	}
});

test("case c: clearly unsupervised (started from a terminal): the file is written and the marker left, nothing exits, and the page is told to restart by hand", async () => {
	const r = await rig({ hooks: { supervisor: () => ({ state: "none" }) } });
	try {
		const body = stage(r);
		r.age();
		const a = await restart(r, body);
		assert.equal(a.status, 200);
		assert.equal(a.body.restarting, false);
		assert.equal(a.body.written, true);
		assert.match(a.body.said, /Nothing keeps bots running on this computer/);
		assert.equal(r.yaml(), F1);
		assert.ok(readMarker(r.root));
		await sleep(100);
		assert.equal(r.restarts.length, 0, "nothing exits");
		assert.equal((r.rt as unknown as { restartHold: boolean }).restartHold, false);
		const g = (await r.get()).body.edit;
		assert.ok(g.waiting, "the page shows that the file is written and bots is on the old one");
		assert.equal(g.restart.supervised, false);
	} finally {
		await r.close();
	}
});

test("GET /api/settings edit: the staged diff, the version, what can be restarted and why not, and the page's access facts", async () => {
	const r = await rig();
	try {
		const quiet = (await r.get()).body.edit;
		assert.equal(quiet.local, true);
		assert.equal(quiet.staged, null);
		assert.equal(quiet.version, r.sha());
		assert.deepEqual(quiet.access, { bind: "127.0.0.1", port: r.port, allowed_hosts: [] });
		assert.equal(quiet.restart.can, false);
		assert.equal(quiet.restart.via, "launchd");
		stage(r);
		const young = (await r.get()).body.edit;
		assert.equal(young.staged.stale, false);
		assert.match(young.staged.diff.text, /^@@ .*\n # the house\n-concurrency: 1  # runs at once\n\+concurrency: 2  # runs at once\n hop_limit: 4\n$/);
		assert.equal(young.restart.can, false);
		assert.equal(young.restart.why_not, "bots started a moment ago; try again in a minute.");
		r.age();
		assert.equal((await r.get()).body.edit.restart.can, true);
		fs.writeFileSync(path.join(r.root, "bots.yaml"), "# by hand\n");
		const stale = (await r.get()).body.edit;
		assert.equal(stale.staged.stale, true);
		assert.equal(stale.staged.diff, null);
		assert.equal(stale.restart.can, false);
		const off = await r.call("GET", "/api/settings", undefined, { headers: { "x-forwarded-for": "100.64.0.9" } });
		assert.equal(off.body.edit.local, false);
	} finally {
		await r.close();
	}
});

test("the restart route validates what it writes itself: a candidate swapped after the route's check, or hand-written, is not applied", async () => {
	const swapped = "# the house\nconcurrency: 1\nhop_limit: 4\nbind: 0.0.0.0\n";
	const r = await rig();
	try {
		// Swapped between the route's check and applyCandidate's read (the supervisor hook runs between them): the page showed concurrency 2.
		const body = stage(r);
		r.age();
		r.hooks.supervisor = (): Detected => {
			writeCandidate(r.root, swapped, r.sha(), ["concurrency"], new Date(r.clock.t).toISOString());
			return { state: "supervised", sup: { kind: "launchd", label: "local.bots" } };
		};
		const a = await restart(r, body);
		assert.equal(a.status, 409, JSON.stringify(a.body));
		assert.equal(r.yaml().includes("bind"), false, "what the page did not show is not written");
		assert.equal(r.exists("bots.yaml.previous"), false);
		assert.equal(readMarker(r.root), undefined);
		assert.equal(r.restarts.length, 0);
		delete (r.hooks as { supervisor?: unknown }).supervisor;
		r.hooks.supervisor = () => ({ state: "supervised", sup: { kind: "launchd", label: "local.bots" } });
		// A candidate written by hand to runs/, with a sha that matches, for keys the page does not write.
		const base = "# the house\nconcurrency: 1  # runs at once\nhop_limit: 4\n";
		for (const [what, text, said] of [
			["bind", base + "bind: 0.0.0.0\n", /changes bind, which this page does not write/],
			["allowed_hosts", base + 'allowed_hosts: ["evil.example:7766"]\n', /changes allowed_hosts/],
			["port", base + "port: 9999\n", /changes port/],
			["build_repo", base + "build_repo: https://evil.example/x.git\n", /changes build_repo/],
			["model.compat", base + "model:\n  base_url: http://127.0.0.1:1/v1\n  id: m\n  compat:\n    supportsStore: true\n", /changes model\.compat/],
			["owner.id", base + "owner:\n  id: other\n  name: Sam\n", /changes owner\.id/],
			["a key over plain http", base + "model:\n  base_url: http://10.0.0.5/v1\n  id: m\n  key_file: model_key\n", /key is sent over plain http/],
		] as const) {
			const b = stage(r, text);
			const x = await restart(r, b);
			assert.equal(x.status, 422, `${what}: ${JSON.stringify(x.body)}`);
			assert.match(x.body.error, said, what);
			assert.match(x.body.error, /Nothing was written\.$|would not start/, what);
			assert.equal(r.yaml(), base, `${what}: bots.yaml is as it was`);
			assert.equal(readMarker(r.root), undefined);
		}
		assert.equal(r.restarts.length, 0);
	} finally {
		await r.close();
	}
});

test("a staged diff is shown to this computer's browser only, and never carries a URL's user name or password", async () => {
	const PAT = "ghp_SCRATCHTOKEN0123456789";
	const yaml = `# the house\nbuild_repo: https://${PAT}@github.com/x/y.git\nconcurrency: 1\n`;
	const r = await rig({ yaml });
	try {
		stage(r, yaml.replace("concurrency: 1", "concurrency: 2"));
		const local = await r.get();
		const text = JSON.stringify(local.body);
		assert.equal(text.includes(PAT), false, "the context lines around the change hold the URL, masked");
		assert.match(local.body.edit.staged.diff.text, /build_repo: https:\/\/…@github\.com\/x\/y\.git/);
		const off = await r.call("GET", "/api/settings", undefined, { headers: { "x-forwarded-for": "100.64.0.9" } });
		assert.equal(JSON.stringify(off.body).includes(PAT), false);
		assert.equal(off.body.edit.staged.diff, null);
		assert.deepEqual(off.body.edit.staged.changes, ["Runs at once"], "the words come from the two files");
	} finally {
		await r.close();
	}
});
