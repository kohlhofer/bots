// The routes that stage a change: POST /api/settings/change, /model and /discard. A save writes runs/settings-candidate.yaml and never bots.yaml;
// what it refuses and why; that repeated saves stack on one candidate and keep the file they were made from.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { readCandidate } from "../src/config-apply.ts";
import { parseConfig } from "../src/config.ts";
import { houseSection } from "../src/prompt.ts";
import { rig, type Rig } from "./settings-rig.ts";
import { sha256 } from "../src/text.ts";

const BASE = "# the house\nconcurrency: 1  # runs at once\nhop_limit: 4\ntimeout: 15m\n";
const change = (r: Rig, set: Record<string, unknown>, extra: Record<string, unknown> = {}, o?: Parameters<Rig["call"]>[3]) => r.call("POST", "/api/settings/change", { set, ...extra }, o);
const model = (r: Rig, block: Record<string, unknown>, extra: Record<string, unknown> = {}) => r.call("POST", "/api/settings/model", { block, ...extra });

const ROUTES: [string, unknown][] = [["/api/settings/change", { set: { concurrency: 2 } }], ["/api/settings/model", { block: { thinking: "low" } }], ["/api/settings/discard", {}]];

test("each route that stages needs the token, this computer's browser and a JSON body of at most 64 KB, and takes only its own keys", async () => {
	const r = await rig({ yaml: BASE });
	try {
		for (const [route, body] of ROUTES) {
			assert.equal((await r.call("POST", route, body, { token: false })).status, 401, route);
			for (const headers of [{ host: "evil.example:7799" }, { "x-forwarded-for": "100.64.0.9" }, { origin: "http://evil.example" }, { forwarded: "for=100.64.0.9" }, { "tailscale-user-login": "a@b.c" }] as Record<string, string>[])
				assert.equal((await r.call("POST", route, body, { headers })).status, 403, `${route} ${JSON.stringify(headers)}`);
			assert.equal((await r.call("POST", route, body, { headers: { "content-type": "text/plain" } })).status, 415, route);
			assert.equal((await r.call("POST", route, undefined, { raw: "x".repeat(70_000) })).status, 413, route);
			assert.equal((await r.call("POST", route, undefined, { raw: "{" })).status, 400, route);
			assert.equal((await r.call("POST", route, { ...(body as object), path: "/etc/passwd" })).status, 400, route);
		}
		assert.equal((await r.call("GET", "/api/settings/change")).status, 404);
		assert.equal(r.yaml(), BASE);
		assert.equal(readCandidate(r.root), undefined, "nothing refused staged anything");
	} finally {
		await r.close();
	}
});

test("through Tailscale Serve on an allowed Host, a signed-in tailnet user stages a change; without the user, from Funnel or another site's page, it is refused", async () => {
	const r = await rig({ yaml: BASE + 'allowed_hosts: ["box.tail.ts.net:443"]\n' });
	try {
		const serve = { host: "box.tail.ts.net", "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.64.0.9" };
		for (const headers of [{ ...serve, "tailscale-user-login": "" }, { ...serve, "tailscale-funnel-request": "?1" }, { ...serve, origin: "https://evil.example" }, { ...serve, host: "other.ts.net" }] as Record<string, string>[])
			assert.equal((await change(r, { concurrency: 2 }, {}, { headers })).status, 403, JSON.stringify(headers));
		const ok = await change(r, { concurrency: 2 }, {}, { headers: { ...serve, origin: "https://box.tail.ts.net" } });
		assert.equal(ok.status, 200, JSON.stringify(ok.body));
		const e = (await r.call("GET", "/api/settings", undefined, { headers: serve })).body.edit;
		assert.deepEqual([e.local, e.writable], [true, true], "the page offers its forms there");
	} finally {
		await r.close();
	}
});

test("a name and a limit are staged together: bots.yaml is untouched, the candidate keeps every comment, and the page gets the diff", async () => {
	const r = await rig({ yaml: BASE });
	try {
		const a = await change(r, { "owner.name": "Sam Rivera", concurrency: 2, timeout: "20m" });
		assert.equal(a.status, 200, JSON.stringify(a.body));
		assert.equal(a.headers["cache-control"], "no-store");
		assert.equal(a.body.staged, true);
		assert.deepEqual(a.body.changes, ["Your name", "Runs at once", "Longest run"]);
		assert.equal(r.yaml(), BASE, "bots.yaml is not touched");
		assert.equal(r.exists("bots.yaml.previous"), false);
		const cand = readCandidate(r.root)!;
		assert.equal(cand.base_sha, sha256(BASE));
		assert.equal(cand.text, '# the house\nconcurrency: 2  # runs at once\nhop_limit: 4\ntimeout: "20m"\nowner:\n  name: "Sam Rivera"\n');
		assert.equal(a.body.candidate, sha256(cand.text));
		const e = (await r.get()).body.edit;
		assert.equal(e.staged.stale, false);
		assert.match(e.staged.diff.text, /-concurrency: 1  # runs at once\n\+concurrency: 2  # runs at once/);
		assert.equal(e.fields.owner.explicit, "Sam Rivera");
		assert.deepEqual(e.fields.limits.find((l: any) => l.key === "concurrency"), { key: "concurrency", label: "Runs at once", help: e.fields.limits[0].help, kind: "int", min: 1, running: 1, file: 2 });
		assert.equal(e.fields.limits.find((l: any) => l.key === "timeout").file, "20m");
		assert.deepEqual(e.staged.changes, a.body.changes);
	} finally {
		await r.close();
	}
});

test("a second save stacks on the staged text and keeps the file the edits were made from; saving the file's own values drops the staging", async () => {
	const r = await rig({ yaml: BASE });
	try {
		await change(r, { concurrency: 2 });
		const first = readCandidate(r.root)!;
		const b = await change(r, { hop_limit: 6 });
		assert.equal(b.status, 200);
		const second = readCandidate(r.root)!;
		assert.equal(second.base_sha, first.base_sha, "still made from the file on disk");
		assert.match(second.text, /concurrency: 2/);
		assert.match(second.text, /hop_limit: 6/);
		assert.deepEqual(b.body.changes, ["Runs at once", "Hops before a message comes to you"]);
		const same = await change(r, { hop_limit: 6 });
		assert.equal(same.body.already, true);
		// Putting both back to what the file says leaves nothing staged.
		await change(r, { concurrency: 1 });
		const back = await change(r, { hop_limit: 4 });
		assert.equal(back.body.staged, false);
		assert.equal(readCandidate(r.root), undefined);
		assert.equal(r.yaml(), BASE);
	} finally {
		await r.close();
	}
});

test("a bots.yaml edited by hand after staging refuses a save, says so, and Discard clears the staging without touching the file", async () => {
	const r = await rig({ yaml: BASE });
	try {
		await change(r, { concurrency: 2 });
		fs.writeFileSync(path.join(r.root, "bots.yaml"), BASE + "tasks_daily: 5\n");
		const a = await change(r, { hop_limit: 6 });
		assert.equal(a.status, 409);
		assert.equal(a.body.stale, true);
		assert.match(a.body.error, /changed by hand/);
		const e = (await r.get()).body.edit;
		assert.equal(e.staged.stale, true);
		assert.equal(e.restart.can, false);
		const d = await r.call("POST", "/api/settings/discard", {});
		assert.equal(d.status, 200);
		assert.equal(readCandidate(r.root), undefined);
		assert.equal(r.yaml(), BASE + "tasks_daily: 5\n");
		assert.equal((await change(r, { hop_limit: 6 })).status, 200, "a fresh save is made from the file as it is now");
		assert.match(readCandidate(r.root)!.text, /tasks_daily: 5/);
	} finally {
		await r.close();
	}
});

test("a value the parser refuses is never staged and the answer is the parser's sentence", async () => {
	const r = await rig({ yaml: BASE });
	try {
		for (const [set, say] of [[{ concurrency: 0 }, /Runs at once must be a whole number, at least 1/], [{ concurrency: 1.5 }, /whole number/], [{ concurrency: "2" }, /whole number/], [{ timeout: "0m" }, /length of time/], [{ timeout: 20 }, /length of time/], [{ "owner.name": 5 }, /must be text/], [{ "owner.name": "Sam<script>" }, /1 to 40 letters/], [{ "owner.name": "x".repeat(41) }, /1 to 40 letters/], [{ "owner.name": "  " }, /1 to 40 letters/]] as [Record<string, unknown>, RegExp][]) {
			const a = await change(r, set);
			assert.equal(a.status, 400, JSON.stringify(set));
			assert.match(a.body.error, say);
		}
		assert.equal(r.yaml(), BASE);
		assert.equal(readCandidate(r.root), undefined);
	} finally {
		await r.close();
	}
});

test("bind, port and allowed_hosts are not written, and neither is anything else this page does not change", async () => {
	const r = await rig({ yaml: BASE });
	try {
		for (const key of ["bind", "port", "allowed_hosts"]) {
			const a = await change(r, { [key]: key === "port" ? 7777 : "x" });
			assert.equal(a.status, 400);
			assert.match(a.body.error, new RegExp(`^${key} is changed in bots.yaml by hand, because it decides who can open this page and a wrong value would lock you out\\.$`));
		}
		for (const key of ["mcp_config", "build_repo", "reflect_at", "session_compact_tokens", "agents", "__proto__", "plugins"]) assert.equal((await change(r, { [key]: "x" })).status, 400, key);
		assert.equal((await model(r, { provider: "x" })).status, 400);
		assert.equal((await model(r, { compat: {} })).status, 400);
		assert.equal((await model(r, { api: "x" })).status, 400);
		assert.equal(r.yaml(), BASE);
		assert.equal(readCandidate(r.root), undefined);
		assert.equal((await change(r, {})).status, 400);
		assert.equal((await r.get()).body.edit.access.port, r.port);
	} finally {
		await r.close();
	}
});

test("removing a line that carries a comment asks first, with the comment, and removes it once confirmed", async () => {
	const r = await rig({ yaml: BASE });
	try {
		const a = await change(r, { concurrency: null });
		assert.equal(a.status, 409);
		assert.equal(a.body.needs_confirm, true);
		assert.deepEqual(a.body.comments_lost, ["# runs at once"]);
		assert.equal(readCandidate(r.root), undefined);
		const b = await change(r, { concurrency: null }, { confirm: true });
		assert.equal(b.status, 200);
		assert.equal(readCandidate(r.root)!.text, "# the house\nhop_limit: 4\ntimeout: 15m\n");
		assert.equal((await change(r, { hop_limit: null })).status, 200, "a line with no comment goes without asking");
	} finally {
		await r.close();
	}
});

test("a shape that cannot be spliced is refused with the by-hand sentence and nothing is staged", async () => {
	const r = await rig({ yaml: "base: &x 1\nconcurrency: 1\n".replace("base: &x 1\n", "# anchors\nowner: {name: Al}\n") });
	try {
		const a = await change(r, { "owner.name": "Sam" });
		assert.equal(a.status, 409);
		assert.equal(a.body.by_hand, true);
		assert.match(a.body.error, /^bots\.yaml writes owner\.name in a way this page cannot change without touching other lines.*Change it by hand\.$/);
		assert.equal(readCandidate(r.root), undefined);
	} finally {
		await r.close();
	}
});

test("a file that does not read as it is leaves the forms off and says why", async () => {
	const r = await rig({ yaml: BASE });
	try {
		fs.writeFileSync(path.join(r.root, "bots.yaml"), "concurrency: 0\n");
		const e = (await r.get()).body.edit;
		assert.equal(e.writable, false);
		assert.match(e.why_not, /bots\.yaml does not read as it is: concurrency must be at least 1/);
		assert.equal(e.fields, null);
	} finally {
		await r.close();
	}
});

test("with a models: list the page changes the default entry in place, from its provider's fields, and leaves the other entries and the list alone", async () => {
	const LIST = `${BASE}models:\n  - name: local  # the Studio\n    base_url: http://127.0.0.1:8000/v1\n    id: qwen3\n  - name: big\n    base_url: https://openrouter.ai/api/v1\n    id: x\n    key_file: openrouter_key\ndefault_model: big\n`;
	const r = await rig({ yaml: LIST });
	try {
		const f = (await r.get()).body.edit.fields.model;
		assert.equal(f.name, "big");
		assert.equal(f.where, "models.1");
		assert.equal(f.models, 2);
		assert.equal(f.provider.kind, "openai");
		assert.deepEqual(f.provider.fields.map((x: { key: string }) => x.key), ["base_url", "key_file"]);
		assert.deepEqual(f.values, { base_url: "https://openrouter.ai/api/v1", key_file: "openrouter_key" });
		const a = await model(r, { id: "y", thinking: "low", key_file: null });
		assert.equal(a.status, 200, JSON.stringify(a.body));
		const text = readCandidate(r.root)!.text;
		assert.match(text, /- name: local {2}# the Studio\n {4}base_url: http:\/\/127\.0\.0\.1:8000\/v1\n {4}id: qwen3\n/, "the other entry is untouched");
		const parsed = YAML.parse(text);
		assert.deepEqual(parsed.models[1], { name: "big", base_url: "https://openrouter.ai/api/v1", id: "y", thinking: "low" });
		assert.equal(parsed.default_model, "big");
		assert.deepEqual(a.body.changes, ["Model id", "Model key_file", "Model thinking"]);
		assert.equal(parseConfig(text, r.root).model?.id, "y");
		// A required field of the provider cannot be left out, and a key no provider field or core key names is not the page's.
		await r.call("POST", "/api/settings/discard", {});
		assert.equal((await model(r, { base_url: null })).status, 400);
		assert.equal((await model(r, { name: "other" })).status, 400);
		// kind is the page's now (a move to another provider); naming the one it has changes nothing.
		assert.equal((await model(r, { kind: "nope" })).status, 400);
		assert.equal(readCandidate(r.root), undefined);
	} finally {
		await r.close();
	}
});

test("the model block is added whole when there is none, and changed key by key, with comments and other keys kept", async () => {
	const r = await rig({ yaml: BASE });
	try {
		assert.equal((await r.get()).body.edit.fields.model.configured, false);
		const a = await model(r, { base_url: "http://127.0.0.1:11434/v1", id: "qwen3", thinking: "high", context_window: 131072, max_tokens: 20000, images: false });
		assert.equal(a.status, 200, JSON.stringify(a.body));
		const text = readCandidate(r.root)!.text;
		assert.ok(text.startsWith(BASE));
		assert.deepEqual(YAML.parse(text).model, { base_url: "http://127.0.0.1:11434/v1", id: "qwen3", thinking: "high", context_window: 131072, max_tokens: 20000, images: false });
		assert.equal(r.yaml(), BASE);
		// Written to the file for real, then changed again: only the changed value moves.
		fs.writeFileSync(path.join(r.root, "bots.yaml"), text.replace('thinking: "high"', 'thinking: "high"  # slow but careful'));
		await r.call("POST", "/api/settings/discard", {});
		const b = await model(r, { thinking: "low", id: "qwen3", base_url: "http://127.0.0.1:11434/v1", max_tokens: null });
		assert.equal(b.status, 200, JSON.stringify(b.body));
		const next = readCandidate(r.root)!.text;
		assert.match(next, /thinking: "low"  # slow but careful/);
		assert.ok(!/max_tokens/.test(next), "null takes a key out");
		assert.deepEqual(b.body.changes, ["Model thinking", "Model max_tokens"]);
		// Values the file already reads as, for keys it does not write, add no line.
		await r.call("POST", "/api/settings/discard", {});
		const c = await model(r, { images: false, context_window: 131072 });
		assert.equal(c.body.already, true);
		const f = (await r.get()).body.edit.fields.model;
		assert.equal(f.configured, true);
		assert.equal(f.thinking, "high");
	} finally {
		await r.close();
	}
});

test("a model block the parser refuses, a window too small, a key left out that is needed and a key over plain http to another host are not staged", async () => {
	const r = await rig({ yaml: BASE });
	try {
		const a = await model(r, { base_url: "http://127.0.0.1:1/v1", id: "q", context_window: 4096 });
		assert.equal(a.status, 400);
		assert.match(a.body.error, /model\.context_window must be at least 98304/);
		assert.equal((await model(r, { id: "q" })).status, 400, "no base_url");
		assert.match((await model(r, { base_url: "ftp://x", id: "q" })).body.error, /must start with http/);
		assert.match((await model(r, { base_url: "http://127.0.0.1:1/v1", id: null })).body.error, /model\.id cannot be left out/);
		assert.match((await model(r, { base_url: "http://127.0.0.1:1/v1", id: "q", thinking: 3 })).body.error, /must be text/);
		const http = await model(r, { base_url: "http://models.example/v1", id: "q", key_file: "model_key" });
		assert.equal(http.status, 400);
		assert.match(http.body.error, /the model's key is sent over plain http to a host that is not this computer/);
		assert.equal((await model(r, { base_url: "https://models.example/v1", id: "q", key_file: "model_key" })).status, 200, "https is fine");
		assert.equal((await model(r, { base_url: "http://127.0.0.1:1/v1", id: "q", key_file: "../token" })).status, 400);
		assert.equal((await model(r, { base_url: "http://127.0.0.1:1/v1", id: "q", key_file: "token" })).status, 400, "never the page's own token file");
		assert.equal(r.yaml(), BASE);
	} finally {
		await r.close();
	}
});

test("the owner's name: Use no name gives the house's own default, which in a legacy house is Alex; the legacy id and what a prompt says do not move", async () => {
	const r = await rig({ yaml: BASE });
	try {
		const f0 = (await r.get()).body.edit.fields.owner;
		assert.deepEqual([f0.explicit, f0.file, f0.fallback, f0.legacy], [null, "Alex", "Alex", true]);
		await change(r, { "owner.name": "Sam" });
		const cand = readCandidate(r.root)!.text;
		const parsed = parseConfig(cand, r.rt.config.house, {});
		assert.deepEqual([parsed.owner.id, parsed.owner.name, parsed.owner.why], ["alex", "Sam", "legacy"], "the id is inside hashed and durable data: it never changes");
		const prompt = (o: typeof parsed.owner) => houseSection(o, ["shell"], 16000, undefined, "fresh");
		assert.equal(prompt(parsed.owner).replaceAll("Sam", "Alex"), prompt(r.rt.config.owner), "only the name moves; the state tokens stay");
		const f1 = (await r.get()).body.edit.fields.owner;
		assert.deepEqual([f1.explicit, f1.file, f1.running], ["Sam", "Sam", "Alex"]);
		await change(r, { "owner.name": null });
		assert.equal(readCandidate(r.root), undefined, "no name again is the file as it was");
	} finally {
		await r.close();
	}
});

test("in a new house, no name reads as the owner", async () => {
	const r = await rig({ yaml: BASE });
	try {
		fs.rmSync(path.join(r.root, "alex"), { recursive: true });
		fs.mkdirSync(path.join(r.root, "owner", "inbox"), { recursive: true });
		const f = (await r.get()).body.edit.fields.owner;
		assert.deepEqual([f.fallback, f.legacy, f.file], ["the owner", false, "the owner"]);
	} finally {
		await r.close();
	}
});

test("the edit block and the staging routes never carry a path from or to the client, or the token", async () => {
	const r = await rig({ yaml: BASE });
	try {
		await change(r, { concurrency: 2 });
		const text = JSON.stringify((await r.get()).body) + JSON.stringify((await change(r, { hop_limit: 5 })).body);
		assert.equal(text.includes("t".repeat(64)), false);
		assert.equal(text.includes(r.home), false);
		assert.equal(text.includes("settings-candidate"), false);
	} finally {
		await r.close();
	}
});

test("staged text that was broken after it was staged turns the forms off with its own sentence, and Discard brings them back", async () => {
	const r = await rig({ yaml: BASE });
	try {
		await change(r, { concurrency: 2 });
		const file = path.join(r.root, "runs", "settings-candidate.yaml");
		const broken = fs.readFileSync(file, "utf8").replace("concurrency: 2", "concurrency: 0");
		fs.writeFileSync(file, broken);
		const metaFile = path.join(r.root, "runs", "settings-candidate.json");
		const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
		fs.writeFileSync(metaFile, JSON.stringify({ ...meta, candidate_sha: sha256(broken) }));
		const e = (await r.get()).body.edit;
		assert.equal(e.writable, false);
		assert.match(e.why_not, /^The staged changes would not start: concurrency must be at least 1\. Discard them to go on\.$/);
		assert.ok(e.staged, "the staging is still shown, so it can be discarded");
		await r.call("POST", "/api/settings/discard", {});
		assert.equal((await r.get()).body.edit.writable, true);
	} finally {
		await r.close();
	}
});

test("the words for a change are read from the two files: the page's keys in the page's order, plugins by what was added or removed, anything else under its own key", async () => {
	const { changeLabels, changedKeys } = await import("../src/settings-fields.ts");
	const was = { concurrency: 1, owner: { name: "A", id: "alex" }, model: { id: "m", base_url: "http://127.0.0.1:1/v1" }, plugins: ["/a"] };
	const now = { concurrency: 2, owner: { name: "B", id: "alex" }, model: { id: "n", base_url: "http://127.0.0.1:1/v1", thinking: "high" }, plugins: ["/b"], bind: "0.0.0.0" };
	assert.deepEqual(changedKeys(was, now).sort(), ["bind", "concurrency", "model.id", "model.thinking", "owner.name", "plugins"]);
	assert.deepEqual(changeLabels(was, now), ["Your name", "Runs at once", "Model id", "Model thinking", "bind", "Plugin added", "Plugin removed"]);
	assert.deepEqual(changeLabels(was, was), []);
	assert.deepEqual(changedKeys({ model: { id: "m" } }, { model: "x" }), ["model"], "a block that stopped being a mapping is not a page edit");
	assert.deepEqual(changedKeys({}, { owner: null, model: {} }), [], "an empty block is the same as none");
});

test("a thinking-only change to a block-style model with unquoted values changes that key's line and no other byte: base_url and id are not re-quoted", async () => {
	const file = "# the house\nconcurrency: 1\nmodel:\n  base_url: http://127.0.0.1:8000/v1\n  id: qwen3-30b\n  thinking: low  # short\nhop_limit: 4\n";
	const r = await rig({ yaml: file });
	try {
		// The page sends the whole block, with the values it shows.
		const a = await model(r, { base_url: "http://127.0.0.1:8000/v1", id: "qwen3-30b", thinking: "high" });
		assert.equal(a.status, 200, JSON.stringify(a.body));
		const staged = readCandidate(r.root)!.text.split("\n");
		const was = file.split("\n");
		assert.equal(staged.length, was.length);
		const differing = staged.flatMap((l, i) => (l === was[i] ? [] : [i]));
		assert.deepEqual(differing, [5], "only the thinking line differs");
		assert.equal(staged[3], "  base_url: http://127.0.0.1:8000/v1");
		assert.equal(staged[4], "  id: qwen3-30b");
		assert.match(staged[5], /^  thinking: "?high"?  # short$/);
		assert.equal(r.yaml(), file, "bots.yaml is untouched");
		assert.deepEqual(a.body.changes, ["Model thinking"]);
	} finally {
		await r.close();
	}
});
