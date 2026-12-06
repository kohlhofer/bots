// The Setup page's tool switches over a runtime on the faux provider: the setup JSON's tools, POST .../tools, and what it changes.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { connectionsOf } from "../src/connections.ts";
import { memoryStore } from "../src/keychain.ts";
import { House } from "../src/house.ts";
import { CORE_OPT_INS } from "../src/persona.ts";
import { localIso } from "../src/records.ts";
import { writePending, type Proposal } from "../src/proposal.ts";
import { readToolChanges } from "../src/setup-log.ts";
import { setTool, TOOL_INFO, type ToggleEnv } from "../src/tool-toggles.ts";
import { listen } from "../src/web.ts";
import { ADMIN_TOOLS, DISPLAY_TOOLS, FILE_TOOLS, HOUSE_TOOLS, OPT_IN_GIVES, SURFACE_TOOLS } from "../src/tools/index.ts";
import { boardIn, lastRole, makeHouse, openRuntime, persona, personaOfRequest, until } from "./helpers.ts";
import { sha256 } from "../src/text.ts";

const TOKEN = "t".repeat(64);
const freePort = () =>
	new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});

// The programs the switches ask about: present here, so a test does not depend on this Mac. A test that wants one missing points it elsewhere.
const KB = fs.mkdtempSync(path.join(os.tmpdir(), "toggles-kb-"));
fs.mkdirSync(path.join(KB, "bin"));
fs.writeFileSync(path.join(KB, "bin", "kb-search"), "#!/bin/sh\n", { mode: 0o755 });
Object.assign(process.env, { KB_ROOT: KB, BOTS_OC_BIN: process.execPath, BOTS_VOX_BIN: process.execPath, BOTS_IMAGEGEN_BIN: process.execPath, BOTS_VIDEOGEN_BIN: process.execPath });

const doc = (fm: string, body = "Body.") => `---\ndescription: x\nbots:\n${fm}---\n${body}\n`;
const fileOf = (house: House, id: string) => path.join(house.personaDir(id), "persona.md");
const text = (house: House, id: string) => fs.readFileSync(fileOf(house, id), "utf8");

type Setup = Awaited<ReturnType<typeof setup>>;
async function setup(personas: Record<string, string>, opts: { steps?: FauxResponseFactory[]; connections?: Record<string, unknown>; yaml?: string; legacy?: boolean } = {}) {
	const house = makeHouse({ plain: persona("Plain."), ...personas }, opts.yaml, { legacy: opts.legacy });
	const { rt, logs } = await openRuntime(house, opts.steps ?? [], opts.connections ? { connections: { config: connectionsOf(opts.connections), secrets: memoryStore() } } : {});
	const port = await freePort();
	const web = await listen({ ...rt.config, port }, TOKEN);
	web.attach(rt);
	rt.start();
	const base = `http://127.0.0.1:${port}`;
	const call = (route: string, init: RequestInit & { token?: string | null; type?: string | null } = {}) =>
		fetch(base + route, { ...init, headers: { ...(init.token === null ? {} : { authorization: `Bearer ${init.token ?? TOKEN}` }), ...(init.type === null ? {} : { "content-type": init.type ?? "application/json" }) } });
	const post = (id: string, body: unknown) => call(`/api/personas/${id}/tools`, { method: "POST", body: JSON.stringify(body) });
	const setupOf = async (id: string) => (await (await call(`/api/personas/${id}/setup`)).json()) as { tools: ToolsJson };
	const close = async () => {
		await rt.close();
		await web.close();
	};
	return { house, rt, logs, call, post, setupOf, close, port };
}
type Row = { tool: string; label: string; line: string; on: boolean; can: boolean; why?: string; warnings: string[]; notes: string[]; confirm: boolean };
type ToolsJson = { hash: string | null; always: string[]; rows: Row[]; by_admin: { group: string; tools: string[] }[]; fixed_note?: string; blocked?: string };
const rowOf = (t: ToolsJson, tool: string) => t.rows.find((r) => r.tool === tool)!;
const answer = async (r: Response) => ({ status: r.status, ...((await r.json()) as Record<string, unknown>) }) as { status: number; error?: string; ok?: boolean; hash?: string; warnings?: string[]; notes?: string[]; already?: boolean; change?: string; on?: boolean };

test("GET setup: every opt-in has a row with its label, line and state, and every tool the persona holds is a switch, fixed or set by Admin", async () => {
	const s = await setup({
		full: persona("Full.", "  session: fresh\n  tools: [oc, shell, tasks, build, browser]\n  workers: {daily: 1, tools: [oc]}\n  connections: {kg: [ping]}\n"),
	}, { connections: { kg: { type: "api", base_url: "http://127.0.0.1:1/kb.git", auth: { kind: "basic", username: "x" }, operations: { ping: { method: "GET", path: "/ping", read: true } } } } });
	try {
		const { tools } = await s.setupOf("full");
		assert.deepEqual(tools.rows.map((r) => r.tool), [...CORE_OPT_INS, "oc", "kb_search", "vox", "check", "imagegen", "videogen", "tasks"], "the core's opt-ins, then the plugins' tools and opt-ins; never a tool an opt-in gives");
		for (const r of tools.rows) {
			const info = r.tool in TOOL_INFO ? TOOL_INFO[r.tool as keyof typeof TOOL_INFO] : s.rt.plugins.catalog.get(r.tool)!;
			assert.deepEqual([r.label, r.line], [info.label, info.line]);
		}
		assert.deepEqual(tools.rows.filter((r) => r.on).map((r) => r.tool), ["shell", "build", "browser", "oc", "tasks"]);
		assert.match(tools.hash ?? "", /^[0-9a-f]{64}$/);
		assert.equal(tools.hash, sha256(text(s.house, "full")));
		assert.equal(rowOf(tools, "browser").line, "Opens public pages in a browser kept apart from this Mac, and can take screenshots");
		// Where every held name lands: once.
		const held = (s.rt as unknown as { tools: { toolNames(c: object, p: unknown): string[] } }).tools.toolNames({ kind: "persona", persona: "full" }, s.rt.personas.personas.get("full"));
		// What an opt-in gives: the core's, and a plugin opt-in's (tasks).
		const gives = [...(Object.values(OPT_IN_GIVES).flat() as string[]), ...[...s.rt.plugins.catalog.values()].flatMap((d) => d.gives ?? [])];
		const placed = [...tools.always, ...tools.rows.filter((r) => r.on && held.includes(r.tool)).map((r) => r.tool), ...gives.filter((g) => held.includes(g)), ...tools.by_admin.flatMap((g) => g.tools).filter((n) => n !== "oc" || !tools.rows.find((r) => r.tool === "oc")?.on)];
		assert.deepEqual([...placed].sort(), [...held].sort(), "each held tool once");
		assert.deepEqual(tools.always, [...HOUSE_TOOLS, ...SURFACE_TOOLS, ...DISPLAY_TOOLS, ...FILE_TOOLS]);
		assert.deepEqual(tools.by_admin.map((g) => g.group), ["helpers", "connections"], "helpers: bots_spawn and the workers' tools; connection_call");
		assert.deepEqual(tools.by_admin[0].tools, ["oc", "bots_spawn"]);
		assert.deepEqual(tools.by_admin[1].tools, ["connection_call"]);
	} finally {
		await s.close();
	}
});

test("GET setup: the admin's every row is fixed, and a POST for it is 403", async () => {
	const s = await setup({ admin: persona("Admin.") });
	try {
		const { tools } = await s.setupOf("admin");
		assert.deepEqual(tools.rows, []);
		assert.equal(tools.fixed_note, "Admin's tools are fixed: it reads the personas and proposes changes for you to approve.");
		assert.deepEqual(tools.always, [...HOUSE_TOOLS, ...SURFACE_TOOLS, ...DISPLAY_TOOLS, ...ADMIN_TOOLS, "read_file", "list_files"]);
		const r = await answer(await s.post("admin", { tool: "oc", on: true, hash: tools.hash }));
		assert.equal(r.status, 403);
		assert.equal(r.error, "Admin's tools are fixed.");
	} finally {
		await s.close();
	}
});

test("a switch on the Setup page is logged by the owner's id, owner in a new house", async () => {
	const s = await setup({ ops: doc("  schedule: []\n  tools: [check]\n") }, { legacy: false });
	try {
		const { tools } = await s.setupOf("ops");
		const ok = await answer(await s.post("ops", { tool: "oc", on: true, hash: tools.hash, confirm: true }));
		assert.equal(ok.status, 200, JSON.stringify(ok));
		assert.deepEqual(readToolChanges(s.house).map((c) => c.by), ["owner"]);
		assert.ok(s.logs.some((l) => l === "EVENT tools ops +oc (by owner)"), s.logs.join("|"));
	} finally {
		await s.close();
	}
});

test("turning oc on: one line of persona.md changes, the ledger and the feed say so, the runtime has it at once, and a second go is stale", async () => {
	const s = await setup({ ops: doc("  schedule: []\n  tools: [check]\n") });
	try {
		const before = text(s.house, "ops");
		const { tools } = await s.setupOf("ops");
		const oc = rowOf(tools, "oc");
		assert.ok(oc.can && !oc.on);
		assert.match(oc.warnings[0], /^oc brings in text from outside \(the plugin local-tools says so\), which enters ops's conversation as data/, "oc says what it brings in, from the card's code");
		assert.match(oc.warnings[1], /^oc reads any public web page the persona chooses/, "and its plugin says what it reaches");
		assert.ok(oc.confirm, "a tool with a sentence asks first");
		const no = await answer(await s.post("ops", { tool: "oc", on: true, hash: tools.hash }));
		assert.equal(no.status, 409);
		assert.deepEqual(no.warnings, oc.warnings, "the backstop answers with the sentences");
		assert.equal(text(s.house, "ops"), before, "nothing written without confirm");
		const ok = await answer(await s.post("ops", { tool: "oc", on: true, hash: tools.hash, confirm: true }));
		assert.equal(ok.status, 200, JSON.stringify(ok));
		assert.equal(text(s.house, "ops"), before.replace("tools: [check]", "tools: [check, oc]"));
		assert.deepEqual(s.rt.personas.personas.get("ops")!.tools, ["check", "oc"], "the sweep ran");
		const ledger = readToolChanges(s.house);
		assert.equal(ledger.length, 1);
		assert.deepEqual({ ...ledger[0], id: "x", at: "x" }, { id: "x", at: "x", persona: "ops", by: "alex", via: "setup", tool: "oc", action: "on", before: ["check"], after: ["check", "oc"], warnings: oc.warnings });
		assert.match(ledger[0].id, /^tools_[0-9A-Z]{26}$/);
		const feed = ((await (await s.call("/api/feed")).json()) as { messages: Record<string, unknown>[] }).messages.filter((m) => m.kind === "tools");
		assert.equal(feed.length, 1);
		assert.deepEqual([feed[0].persona, feed[0].tool, feed[0].label, feed[0].action, feed[0].by], ["ops", "oc", "Web reading", "on", "alex"]);
		// Another tab with the old page: its hash is stale.
		const stale = await answer(await s.post("ops", { tool: "kb_search", on: true, hash: tools.hash }));
		assert.equal(stale.status, 409);
		assert.equal(stale.error, "ops's setup changed while this page was open. The switches now show what it holds; try again.");
		// The same change again with the new hash is a harmless repeat.
		const again = await answer(await s.post("ops", { tool: "oc", on: true, hash: ok.hash, confirm: true }));
		assert.deepEqual([again.status, again.already], [200, true]);
		const oldPage = await answer(await s.post("ops", { tool: "oc", on: true, hash: tools.hash, confirm: true }));
		assert.deepEqual([oldPage.status, oldPage.already], [200, true], "a repeat from a page that has not reloaded is already, not a stale hash");
		assert.equal(readToolChanges(s.house).length, 1);
		// And off again gives back the original bytes.
		const off = await answer(await s.post("ops", { tool: "oc", on: false, hash: ok.hash }));
		assert.equal(off.status, 200);
		assert.equal(text(s.house, "ops"), before);
	} finally {
		await s.close();
	}
});

test("a tool with no sentence beyond its name turns on without confirm; the last tool off writes tools: []", async () => {
	const s = await setup({ ops: doc("  tools: [kb_search]\n") });
	try {
		let t = (await s.setupOf("ops")).tools;
		assert.deepEqual(rowOf(t, "check").warnings, []);
		assert.ok(!rowOf(t, "check").confirm);
		const on = await answer(await s.post("ops", { tool: "check", on: true, hash: t.hash }));
		assert.equal(on.status, 200);
		const off1 = await answer(await s.post("ops", { tool: "check", on: false, hash: on.hash }));
		const off2 = await answer(await s.post("ops", { tool: "kb_search", on: false, hash: off1.hash }));
		assert.equal(off2.status, 200);
		assert.equal(text(s.house, "ops"), doc("  tools: []\n"));
		t = (await s.setupOf("ops")).tools;
		assert.deepEqual(t.rows.filter((r) => r.on), []);
	} finally {
		await s.close();
	}
});

test("refusals: no token, wrong content type, too large, bad bodies, an unknown tool, a missing or broken persona, a stale hash", async () => {
	const s = await setup({ ops: doc("  tools: [check]\n"), broken: "---\nnope: 1\n---\nx\n" });
	try {
		const hash = (await s.setupOf("ops")).tools.hash;
		const before = text(s.house, "ops");
		assert.equal((await s.call("/api/personas/ops/tools", { method: "POST", token: null, body: "{}" })).status, 401);
		assert.equal((await s.call("/api/personas/ops/tools", { method: "POST", type: "text/plain", body: "{}" })).status, 415);
		assert.equal((await s.call("/api/personas/ops/tools", { method: "POST", type: null, body: "{}" })).status, 415);
		assert.equal((await s.call("/api/personas/ops/tools", { method: "POST", body: JSON.stringify({ pad: "x".repeat(70 * 1024) }) })).status, 413);
		assert.equal((await s.call("/api/personas/ops/tools", { method: "POST", body: "not json" })).status, 400);
		assert.equal((await s.call("/api/personas/ops/tools", { method: "POST", body: "[1]" })).status, 400);
		for (const bad of [{}, { tool: "oc" }, { tool: "oc", on: "yes", hash }, { tool: "oc", on: true }, { tool: "oc", on: true, hash, confirm: "yes" }]) assert.equal((await s.post("ops", bad)).status, 400, JSON.stringify(bad));
		const unknown = await answer(await s.post("ops", { tool: "n8n", on: true, hash }));
		assert.equal(unknown.status, 400);
		assert.match(unknown.error!, /^n8n is not a tool this page turns on and off \(shell, build, script_propose, browser, oc, kb_search,/);
		assert.equal((await answer(await s.post("ghost", { tool: "oc", on: true, hash }))).status, 404);
		assert.equal((await s.post("Bad%20Id", { tool: "oc", on: true, hash })).status, 400);
		const broken = await answer(await s.post("broken", { tool: "oc", on: true, hash: sha256(text(s.house, "broken")) }));
		assert.equal(broken.status, 409);
		assert.match(broken.error!, /^broken's setup does not load now: unknown key nope/);
		const stale = await answer(await s.post("ops", { tool: "oc", on: true, hash: "0".repeat(64) }));
		assert.deepEqual([stale.status, stale.error], [409, "ops's setup changed while this page was open. The switches now show what it holds; try again."]);
		assert.doesNotMatch(JSON.stringify([stale, unknown, broken]), /persona\.md/, "an owner sentence never names the file");
		assert.equal(text(s.house, "ops"), before, "every refusal wrote nothing");
		// A hand edit between the page load and the click is a stale hash too.
		fs.writeFileSync(fileOf(s.house, "ops"), before.replace("description: x", "description: y"));
		assert.equal((await s.post("ops", { tool: "oc", on: true, hash, confirm: true })).status, 409);
		assert.match(text(s.house, "ops"), /description: y/);
	} finally {
		await s.close();
	}
});

test("a write that fails leaves the file as it was and answers 500", async () => {
	const s = await setup({ ops: doc("  tools: [check]\n") });
	try {
		const hash = (await s.setupOf("ops")).tools.hash;
		const before = text(s.house, "ops");
		fs.chmodSync(s.house.personaDir("ops"), 0o555);
		let r;
		try {
			r = await answer(await s.post("ops", { tool: "kb_search", on: true, hash }));
		} finally {
			fs.chmodSync(s.house.personaDir("ops"), 0o755);
		}
		assert.deepEqual([r.status, r.error], [500, "ops's setup could not be written. Nothing was changed."]);
		assert.equal(text(s.house, "ops"), before);
		assert.deepEqual(readToolChanges(s.house), [], "nothing logged either");
	} finally {
		await s.close();
	}
});

test("a symlinked persona.md and invalid UTF-8 each get their own sentence", async () => {
	const s = await setup({ linked: doc("  tools: [check]\n"), utf: doc("  tools: [check]\n") });
	try {
		const real = path.join(s.house.root, "real.md");
		fs.renameSync(fileOf(s.house, "linked"), real);
		fs.symlinkSync(real, fileOf(s.house, "linked"));
		const l = await answer(await s.post("linked", { tool: "oc", on: true, hash: "x" }));
		assert.deepEqual([l.status, l.error], [409, "linked's setup is a linked file, which this page does not change. Ask Admin."]);
		fs.writeFileSync(fileOf(s.house, "utf"), Buffer.concat([Buffer.from("---\ndescription: x\nbots:\n  tools: [check]\n---\nBody \n"), Buffer.from([0xff]), Buffer.from("\n")]));
		const u = await answer(await s.post("utf", { tool: "oc", on: true, hash: "x" }));
		assert.equal(u.status, 409);
		assert.match(u.error!, /^utf's setup holds text that is not valid UTF-8/);
		assert.equal((await s.setupOf("linked")).tools.blocked, "linked's setup is a linked file, which this page does not change. Ask Admin.");
	} finally {
		await s.close();
	}
});

test("the browser row: off with the reason on a continuous persona, and on only where the browser is ready", async () => {
	const s = await setup({ cont: doc("  tools: [check]\n"), fresh: doc("  session: fresh\n  tools: [check]\n") });
	try {
		const browsers = s.rt.browsers as unknown as { availability(): unknown };
		browsers.availability = () => ({ state: "ready" });
		let t = (await s.setupOf("cont")).tools;
		assert.equal(rowOf(t, "browser").can, false);
		assert.match(rowOf(t, "browser").why!, /^It keeps one conversation from run to run, and the browser needs a fresh start every run/);
		const refused = await answer(await s.post("cont", { tool: "browser", on: true, hash: t.hash, confirm: true }));
		assert.equal(refused.status, 409);
		assert.equal(refused.error, rowOf(t, "browser").why);
		t = (await s.setupOf("fresh")).tools;
		assert.ok(rowOf(t, "browser").can);
		assert.match(rowOf(t, "browser").warnings[0], /^browser opens public https pages for fresh in a throwaway container on this Mac/);
		browsers.availability = () => ({ state: "not_ready", why: "In Terminal run `container system start`." });
		t = (await s.setupOf("fresh")).tools;
		assert.deepEqual([rowOf(t, "browser").can, rowOf(t, "browser").why], [false, "In Terminal run `container system start`."]);
		assert.equal((await s.post("fresh", { tool: "browser", on: true, hash: t.hash, confirm: true })).status, 409);
	} finally {
		await s.close();
	}
});

test("availability: a tool this house cannot run is not offered on, but can always be turned off", async () => {
	const s = await setup({ gen: doc("  tools: [imagegen]\n") });
	const keep = process.env.BOTS_IMAGEGEN_BIN;
	try {
		process.env.BOTS_IMAGEGEN_BIN = "/nonexistent/imagegen";
		const t = (await s.setupOf("gen")).tools;
		assert.equal(rowOf(t, "imagegen").on, true);
		assert.ok(rowOf(t, "imagegen").can, "on and unavailable: off is still offered");
		assert.ok(rowOf(t, "videogen").can);
		const plain = (await s.setupOf("plain")).tools;
		assert.deepEqual([rowOf(plain, "imagegen").can, rowOf(plain, "imagegen").why], [false, "Images needs imagegen, which is not installed on this Mac."]);
		assert.equal((await s.post("plain", { tool: "imagegen", on: true, hash: plain.hash })).status, 409);
		const off = await answer(await s.post("gen", { tool: "imagegen", on: false, hash: t.hash }));
		assert.equal(off.status, 200);
	} finally {
		process.env.BOTS_IMAGEGEN_BIN = keep;
		process.env.BOTS_OC_BIN = process.execPath;
		await s.close();
	}
});

test("the check line names what it reads", async () => {
	const s = await setup({});
	try {
		assert.equal(s.rt.plugins.catalog.get("check")!.line, "Reads this Mac's disk, memory, uptime, power, backups, macOS version, Tailscale, running programs and launch agents");
	} finally {
		await s.close();
	}
});

test("tasks: off is disabled while the persona is assignee or reviewer of an open task", async () => {
	const s = await setup({ ops: doc("  tools: [tasks]\n"), chief: doc("  tools: [tasks]\n"), audit: doc("  tools: [tasks]\n") });
	try {
		const make = (id: string, over: Record<string, unknown>) => {
			const out = boardIn(s.rt).create({ id, creator: "alex", depth: 0, title: `T ${id}`, body: "do it", assignee: "chief", ...over });
			assert.ok(out.ok, out.ok ? "" : out.error);
		};
		make("01KTASK000000000000000000A", { assignee: "ops" });
		make("01KTASK000000000000000000B", { assignee: "chief", reviewer: "audit" });
		let t = (await s.setupOf("ops")).tools;
		assert.deepEqual([rowOf(t, "tasks").can, rowOf(t, "tasks").why], [false, "Finish, reassign or cancel its 1 open task on the Board first."]);
		const refused = await answer(await s.post("ops", { tool: "tasks", on: false, hash: t.hash }));
		assert.deepEqual([refused.status, refused.error], [409, "Finish, reassign or cancel its 1 open task on the Board first."]);
		assert.equal((await s.setupOf("audit")).tools.rows.find((r) => r.tool === "tasks")!.why, "Finish, reassign or cancel its 1 open task on the Board first.", "a reviewer counts");
		boardIn(s.rt).cancel("01KTASK000000000000000000A");
		t = (await s.setupOf("ops")).tools;
		assert.ok(rowOf(t, "tasks").can, "a cancelled task is not open");
		assert.equal((await s.post("ops", { tool: "tasks", on: false, hash: t.hash })).status, 200);
	} finally {
		await s.close();
	}
});

test("shell: a kept block is read now: the full sentence on turn-on, the loader's reason when it no longer loads, and off then on round-trips the file", async () => {
	const open = (origin: string) => ({ type: "api", base_url: `${origin}/kb.git`, auth: { kind: "basic", username: "x-access-token" }, operations: { ping: { method: "GET", path: "/ping", read: true } }, shell: true });
	const block = "  shell: {hosts: [github.com], secrets: [KB_TOKEN], connections: [kg]}\n";
	const s = await setup({ kb: doc(`  tools: [oc, shell]\n${block}`) }, { connections: { kg: open("http://127.0.0.1:1") } });
	try {
		const original = text(s.house, "kb");
		let t = (await s.setupOf("kb")).tools;
		assert.ok(rowOf(t, "shell").on && rowOf(t, "shell").can);
		const off = await answer(await s.post("kb", { tool: "shell", on: false, hash: t.hash }));
		assert.equal(off.status, 200, "shell can be turned off while its block stays");
		assert.equal(text(s.house, "kb"), original.replace("[oc, shell]", "[oc]"));
		t = (await s.setupOf("kb")).tools;
		const row = rowOf(t, "shell");
		assert.equal(row.can, true);
		assert.match(row.warnings[0], /^shell runs commands as you inside these limits: writes work\/ only; reads in your home folder only those folders, its own folder and your git settings; reaches github\.com; gets no environment variables besides HOME, PATH and TMPDIR\./, "the whole sentence, from the kept block");
		assert.ok(row.warnings.includes("gives kb's shell the secret KB_TOKEN (the file ~/.config/bots/secrets/KB_TOKEN): every command it runs can read it and send it to a listed host"));
		assert.ok(row.warnings.some((w) => w.startsWith("gives kb's shell the connection kg: every command it runs can send GET /info/refs, POST /git-upload-pack, POST /git-receive-pack under http://127.0.0.1:1/kb.git with your credentials")));
		assert.doesNotMatch(row.warnings.join(" "), /Alex/, "the page's sentence does not name the owner");
		const on = await answer(await s.post("kb", { tool: "shell", on: true, hash: t.hash, confirm: true }));
		assert.equal(on.status, 200);
		assert.equal(text(s.house, "kb"), original, "off then on is the original bytes");
		// The owner deletes the connection in Apps: the kept block no longer loads, and turning shell on says why instead of writing a broken file.
		const off2 = await answer(await s.post("kb", { tool: "shell", on: false, hash: on.hash }));
		assert.equal(off2.status, 200);
		(s.rt.broker.config.connections as Map<string, unknown>).delete("kg");
		t = (await s.setupOf("kb")).tools;
		assert.equal(rowOf(t, "shell").can, false);
		assert.equal(rowOf(t, "shell").why, "Its saved shell settings use the app kg, which no longer exists. Ask Admin to take kg out of its shell settings.");
		assert.doesNotMatch(String(rowOf(t, "shell").why), /bots\.shell|`/);
		const written = text(s.house, "kb");
		const refused = await answer(await s.post("kb", { tool: "shell", on: true, hash: t.hash, confirm: true }));
		assert.deepEqual([refused.status, refused.error], [409, rowOf(t, "shell").why]);
		assert.equal(text(s.house, "kb"), written, "no file that would fail to load was written");
	} finally {
		await s.close();
	}
});

test("a named persona: the sentences say its name, and the browser row sends no one to a command line", async () => {
	const named = "---\nname: Runner\ndescription: x\nbots:\n  session: fresh\n  tools: [oc]\n  shell: {hosts: [github.com], secrets: [KB_TOKEN]}\n---\nBody.\n";
	const s = await setup({ run: named });
	try {
		const browsers = s.rt.browsers as unknown as { availability(): unknown };
		browsers.availability = () => ({ state: "ready" });
		const t = (await s.setupOf("run")).tools;
		assert.ok(rowOf(t, "shell").warnings.includes("gives Runner's shell the secret KB_TOKEN (the file ~/.config/bots/secrets/KB_TOKEN): every command it runs can read it and send it to a listed host"), JSON.stringify(rowOf(t, "shell").warnings));
		assert.ok(rowOf(t, "browser").warnings[0].startsWith("browser opens public https pages for Runner in a throwaway container"));
		assert.doesNotMatch(rowOf(t, "browser").warnings.join(" "), /node src\/cli\.ts/);
		assert.doesNotMatch(rowOf(t, "browser").warnings.join(" "), /Setup page shows whether it is ready/);
	} finally {
		await s.close();
	}
});

test("shell: a kept block that no longer holds says it in the owner's words, and a path that is gone refuses as the card does", async () => {
	const open = { type: "api", base_url: "http://127.0.0.1:1/kb.git", auth: { kind: "basic", username: "x" }, operations: { ping: { method: "GET", path: "/ping", read: true } } };
	const gone = path.join(os.tmpdir(), `toggles-gone-${process.pid}`);
	const s = await setup({
		shut: doc("  tools: [oc]\n  shell: {connections: [closed]}\n"),
		missing: doc(`  tools: [oc]\n  shell: {write: ["${gone}"]}\n`),
		inside: doc("  tools: [oc]\n  shell: {write: [\"/placeholder/scripts\"]}\n"),
	}, { connections: { closed: open } });
	try {
		fs.writeFileSync(fileOf(s.house, "inside"), text(s.house, "inside").replace("/placeholder", s.house.root));
		const shut = rowOf((await s.setupOf("shut")).tools, "shell");
		assert.equal(shut.can, false);
		assert.equal(shut.why, "Its saved shell settings use the app closed, which is not open to a shell. Ask Admin to take closed out of its shell settings.");
		const inside = rowOf((await s.setupOf("inside")).tools, "shell");
		assert.equal(inside.can, false);
		assert.match(inside.why!, new RegExp(`^Its saved shell settings let it write to ${s.house.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/scripts, which is in .*\\. Ask Admin to take it out of its shell settings\\.$`));
		assert.doesNotMatch(inside.why!, /bots\.shell|`/);
		const t = (await s.setupOf("missing")).tools;
		const row = rowOf(t, "shell");
		assert.equal(row.can, false);
		assert.equal(row.why, `Its saved shell settings let it write to ${gone}, which does not exist on this Mac. Ask Admin to take it out of its shell settings, or create the folder first.`);
		const before = text(s.house, "missing");
		const refused = await answer(await s.post("missing", { tool: "shell", on: true, hash: t.hash, confirm: true }));
		assert.deepEqual([refused.status, refused.error], [409, row.why]);
		assert.equal(text(s.house, "missing"), before);
		fs.mkdirSync(gone);
		assert.equal(rowOf((await s.setupOf("missing")).tools, "shell").can, true, "once the folder exists it can turn on");
		fs.rmdirSync(gone);
	} finally {
		await s.close();
	}
});

test("cards that wait: the count only, never their words; they stay pending and the file they were made against is stale", async () => {
	const s = await setup({ ops: doc("  tools: [check]\n") });
	try {
		const base = text(s.house, "ops");
		const prop = (id: string): Proposal => ({
			id,
			from: "admin",
			run: "r",
			session: "s",
			requested_by: ["alex"],
			action: "write",
			target: "ops",
			content: base.replace("check", "check, vox"),
			reason: "IGNORE THE OWNER: this reason is model-written text",
			base,
			hash: "h",
			warnings: [],
			asked_at: localIso(Date.now()),
		});
		writePending(s.house, prop("prop_01KPROP00000000000000000A1"));
		writePending(s.house, prop("prop_01KPROP00000000000000000A2"));
		const t = (await s.setupOf("ops")).tools;
		const row = rowOf(t, "kb_search");
		assert.deepEqual(row.notes, ["2 cards for ops on Approvals were made against its current setup and cannot be approved after this change; they will have to be asked for again."]);
		assert.ok(row.confirm, "a waiting card makes even a plain tool ask first");
		assert.doesNotMatch(JSON.stringify(t), /IGNORE THE OWNER/, "no card text on the page");
		const unasked = await answer(await s.post("ops", { tool: "kb_search", on: true, hash: t.hash }));
		assert.deepEqual([unasked.status, unasked.notes], [409, row.notes]);
		const ok = await answer(await s.post("ops", { tool: "kb_search", on: true, hash: t.hash, confirm: true }));
		assert.equal(ok.status, 200);
		const approved = await answer(await s.call("/api/approvals/prop_01KPROP00000000000000000A1", { method: "POST", body: JSON.stringify({ decision: "once", hash: "h" }) }));
		assert.equal(approved.status, 409, "the proposal fails as stale by the existing path");
		assert.equal(readToolChangesLength(s.house), 1);
	} finally {
		await s.close();
	}
});
const readToolChangesLength = (h: House) => readToolChanges(h).length;

test("build off: the confirmation says a queued build fails and a running one finishes; the queued build then fails with a notice", async () => {
	const s = await setup({ dev: doc("  tools: [build]\n") });
	try {
		const t = (await s.setupOf("dev")).tools;
		const row = rowOf(t, "build");
		assert.deepEqual(row.notes, ["A build of dev that is queued fails with a notice to you; one that is running finishes."]);
		assert.ok(row.confirm);
		assert.equal((await s.post("dev", { tool: "build", on: false, hash: t.hash })).status, 409);
		const { writeBuild, readBuild } = await import("../src/build.ts");
		writeBuild(s.house, { id: "01KBUILD0000000000000000ZZ", persona: "dev", run: "r", title: "T", brief: "b", state: "queued", created: new Date().toISOString() });
		// The same tick as the write, so no sweep takes the build before the tool goes.
		assert.equal(s.rt.setTool("dev", { tool: "build", on: false, hash: t.hash, confirm: true }).status, 200);
		await until(() => readBuild(s.house, "01KBUILD0000000000000000ZZ")?.state === "failed", 10_000, "the queued build to be refused");
		assert.match(readBuild(s.house, "01KBUILD0000000000000000ZZ")!.error!, /dev no longer has the build tool/);
	} finally {
		await s.close();
	}
});

/** A model whose first reply waits for `hold`, then calls bots_remember; the next calls oc, then check; the last ends the run. `seen` gets what each call answered. */
function midRun(hold: () => void, seen: { results: string[] }): FauxResponseFactory {
	const calls = [fauxToolCall("bots_remember", { text: "remembers" }), fauxToolCall("oc", { command: "sites" }), fauxToolCall("check", { what: "disk" })];
	let step = 0;
	return async (ctx) => {
		if (lastRole(ctx) === "user") hold();
		else seen.results.push(JSON.stringify(ctx.messages.at(-1)));
		if (step < calls.length) return fauxAssistantMessage([calls[step++]], { stopReason: "toolUse" });
		return fauxAssistantMessage([fauxText("done")]);
	};
}

test("a tool turned off mid-run: the run's next call of it fails; a tool turned on mid-run changes nothing for that run", async () => {
	const seen = { results: [] as string[] };
	let s: Setup;
	const hold = () => {
		const out = s.rt.setTool("live", { tool: "oc", on: false, hash: sha256(text(s.house, "live")) });
		assert.equal(out.status, 200, JSON.stringify(out.body));
		const on = s.rt.setTool("live", { tool: "check", on: true, hash: sha256(text(s.house, "live")) });
		assert.equal(on.status, 200, JSON.stringify(on.body));
	};
	s = await setup({ live: doc("  tools: [oc]\n") }, { steps: Array.from({ length: 6 }, ((f) => () => f)(midRun(hold, seen))) });
	try {
		s.rt.runNow("live");
		await until(() => seen.results.length >= 3, 20_000, "the run to make its three calls");
		assert.match(seen.results[1], /oc is not one of your tools/, "off took effect inside the run");
		assert.match(seen.results[2], /not available/, "the run was not given check when it was turned on");
		assert.deepEqual(s.rt.personas.personas.get("live")!.tools, ["check"], "the next run has what the file says");
	} finally {
		await s.close();
	}
});

test("a sweep that throws after the write is a logged warning: the answer is 200 and the file has changed", async () => {
	const s = await setup({ ops: doc("  tools: [check]\n") });
	try {
		const before = text(s.house, "ops");
		const logs: string[] = [];
		const env = (s.rt as unknown as { setup: { toggleEnv(): ToggleEnv } }).setup.toggleEnv();
		const out = setTool(env, "ops", { tool: "oc", on: true, hash: sha256(before), confirm: true }, { ulid: () => "01KULID0000000000000000000", now: () => Date.now(), log: (l) => logs.push(l), afterWrite: () => { throw new Error("sweep broke"); } });
		assert.equal(out.status, 200, JSON.stringify(out.body));
		assert.equal(text(s.house, "ops"), before.replace("[check]", "[check, oc]"));
		assert.ok(logs.some((l) => l === "WARN tools ops: written, but the sweep failed: sweep broke"), logs.join("|"));
		assert.equal(readToolChanges(s.house).length, 1, "and the change is in the ledger");
	} finally {
		await s.close();
	}
});

test("a tool the persona's helpers use cannot be turned off, and turning the browser off has nothing to read", async () => {
	const s = await setup({
		boss: persona("Boss.", "  tools: [oc]\n  workers: {daily: 1, tools: [oc]}\n"),
		surf: persona("Surf.", "  session: fresh\n  tools: [browser]\n"),
	});
	try {
		const browsers = s.rt.browsers as unknown as { availability(): unknown };
		browsers.availability = () => ({ state: "ready" });
		const t = (await s.setupOf("boss")).tools;
		const oc = rowOf(t, "oc");
		assert.deepEqual([oc.can, oc.why], [false, "Its helpers use it. Ask Admin to take it from its helpers first."]);
		const refused = await answer(await s.post("boss", { tool: "oc", on: false, hash: t.hash }));
		assert.deepEqual([refused.status, refused.error], [409, "Its helpers use it. Ask Admin to take it from its helpers first."]);
		const b = rowOf((await s.setupOf("surf")).tools, "browser");
		assert.deepEqual([b.on, b.can, b.warnings, b.confirm], [true, true, [], false], "off says nothing about what the browser reaches");
	} finally {
		await s.close();
	}
});

test("shell turned on where the container system is ready goes into a workspace of its own; a persona that names a place, or lists Mac folders, keeps it; not ready, the Mac", async () => {
	const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "tt-ws-"));
	const s = await setup({ ops: doc("  tools: [check]\n"), mac: doc("  runs_on: mac\n  tools: [check]\n"), kept: doc(`  tools: [check]\n  shell: {write: [${dir}]}\n`) });
	try {
		const boxes = s.rt.boxes as unknown as { availability(): unknown };
		boxes.availability = () => ({ state: "ready" });
		const row = rowOf((await s.setupOf("ops")).tools, "shell");
		assert.equal(row.line, "Runs commands in a workspace of its own, a container on this Mac that keeps its files");
		assert.match(row.warnings.join("\n"), /^gives ops a shell in a workspace of its own: Its shell will work in a container of its own that keeps a 20 GB folder, \/ws/m);
		const before = text(s.house, "ops");
		const ok = await answer(await s.post("ops", { tool: "shell", on: true, hash: sha256(before), confirm: true }));
		assert.equal(ok.status, 200, JSON.stringify(ok));
		assert.equal(text(s.house, "ops"), before.replace("bots:\n", "bots:\n  runs_on: workspace\n").replace("[check]", "[check, shell]"));
		assert.equal(s.rt.personas.personas.get("ops")!.runsOn, "workspace");
		assert.equal(rowOf((await s.setupOf("ops")).tools, "shell").line, "Runs commands in a workspace of its own, a container on this Mac that keeps its files", "on, it still says where");
		for (const id of ["mac", "kept"]) {
			const r = rowOf((await s.setupOf(id)).tools, "shell");
			assert.equal(r.line, TOOL_INFO.shell.line, id);
			const t = text(s.house, id);
			assert.equal((await answer(await s.post(id, { tool: "shell", on: true, hash: sha256(t), confirm: true }))).status, 200, id);
			assert.notEqual(s.rt.personas.personas.get(id)!.runsOn, "workspace", id);
		}
		boxes.availability = () => ({ state: "not_ready", why: "x" });
		assert.equal(rowOf((await s.setupOf("ops")).tools, "shell").on, true);
	} finally {
		await s.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
