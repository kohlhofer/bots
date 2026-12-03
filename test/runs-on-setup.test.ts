// The Setup page's "Where it works" row: the one-word edit of persona.md (bots.runs_on, every other byte kept), the setup JSON's row, and
// POST .../runs-on over a runtime on the faux provider: its refusals, its ledger line, and that the runtime has the change at once.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { bounds } from "../src/workspace-settings.ts";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { House } from "../src/house.ts";
import { loadPersona } from "../src/persona.ts";
import { EditRefused, planScalarSplice, withRunsOn } from "../src/persona-edit.ts";
import { sha256 } from "../src/proposal.ts";
import { askPort, newPortCardId } from "../src/port-card.ts";
import { readToolChanges } from "../src/tool-toggles.ts";
import { listen } from "../src/web.ts";
import { makeHouse, openRuntime, persona } from "./helpers.ts";

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "ro-root-"));
const load = (t: string) => loadPersona(ROOT, "ro", t);
const set = (raw: string, v: "container" | "mac") => withRunsOn(raw, v, load).text;
const refused = (raw: string, v: "container" | "mac", reason?: string) =>
	assert.throws(
		() => withRunsOn(raw, v, load),
		(e: unknown) => e instanceof EditRefused && (reason === undefined || e.reason === reason),
	);
const doc = (fm: string, body = "Body.") => `---\n${fm}---\n${body}\n`;

test("a value that is there is replaced and nothing else changes, comments and quoting included; mac and back is the original", () => {
	const raw = doc("description: 'it''s  odd'   # why\nbots:\n  # when\n  schedule:   [ '0 9 * * 1' ]\n  runs_on: mac   # kept\n  tools: [shell]\n");
	const box = set(raw, "container");
	assert.equal(box, raw.replace("runs_on: mac   # kept", "runs_on: container   # kept"));
	assert.equal(set(box, "mac"), raw);
	assert.equal(load(box).runsOn, "container");
	assert.equal(set(doc("bots:\n  runs_on: container\n  turns: 3\n"), "mac"), doc("bots:\n  runs_on: mac\n  turns: 3\n"));
});

test("a missing key goes right under bots:, never under the comment that belongs to the next key; a bare bots: and a missing bots are made", () => {
	const raw = doc("description: x\nbots:\n  # A cron expression or a list of them.\n  schedule: []\n  timeout: 15m\n");
	assert.equal(set(raw, "container"), doc("description: x\nbots:\n  runs_on: container\n  # A cron expression or a list of them.\n  schedule: []\n  timeout: 15m\n"));
	assert.equal(set(doc("description: x\nbots:\n"), "mac"), doc("description: x\nbots:\n  runs_on: mac\n"));
	assert.equal(set(doc("description: x\nbots: # none\n  \n"), "mac").includes("runs_on: mac"), true);
	assert.equal(set(doc("description: x\n"), "container"), doc("description: x\nbots:\n  runs_on: container\n"));
	assert.equal(set("---\n---\nBody.\n", "container"), "---\nbots:\n  runs_on: container\n---\nBody.\n");
	// An empty value: the word goes after the colon, past a comment.
	assert.equal(set(doc("bots:\n  runs_on:\n  turns: 3\n"), "container"), doc("bots:\n  runs_on: container\n  turns: 3\n"));
	assert.equal(set(doc("bots:\n  runs_on: # nothing yet\n  turns: 3\n"), "container"), doc("bots:\n  runs_on: container # nothing yet\n  turns: 3\n"));
	assert.equal(set(doc("bots:\n  runs_on: ~\n"), "mac"), doc("bots:\n  runs_on: mac\n"));
	assert.equal(set(doc("bots:\n  runs_on: null\n"), "mac"), doc("bots:\n  runs_on: mac\n"));
});

test("a CRLF file keeps its line endings, and non-ASCII before the span is compared as bytes", () => {
	const crlf = "---\r\ndescription: x\r\nbots:\r\n  tools: [shell]\r\n---\r\nBody.\r\n";
	assert.equal(set(crlf, "container"), "---\r\ndescription: x\r\nbots:\r\n  runs_on: container\r\n  tools: [shell]\r\n---\r\nBody.\r\n");
	const wide = doc("description: 'héllo ✓ 日本'\nbots:\n  runs_on: mac\n");
	assert.equal(set(wide, "container"), wide.replace("runs_on: mac", "runs_on: container"));
});

test("shapes it will not touch are refused with a reason and nothing is written", () => {
	refused(doc("bots: {tools: [shell]}\n"), "container", "bots-form");
	refused(doc("bots:\n  runs_on: 'mac'\n"), "container", "span-grammar");
	refused(doc('bots:\n  runs_on: "mac"\n'), "container", "span-grammar");
	refused(doc("bots:\n  runs_on: [mac]\n"), "container", "scalar-form");
	refused(doc("bots:\n  runs_on: docker\n"), "container", "span-grammar");
	refused(doc("bots:\n  runs_on: mac\n  runs_on: container\n"), "container", "parse");
	refused(doc("bots:\n  runs_on: &a mac\n"), "container", "anchors");
	refused(doc("- a\n- b\n"), "container", "not-a-map");
	refused(doc("description: x\nbots:\n  tools: [shell]"), "container"); // a file that ends in the middle of the frontmatter
	refused(doc("bots:\n  turns: 0\n"), "container", "load");
	refused("no frontmatter at all", "container", "split");
	// The word itself is checked: only a plain lowercase word is ever written.
	assert.throws(() => planScalarSplice(doc("bots:\n  turns: 3\n"), "runs_on", "x: y"), (e: unknown) => e instanceof EditRefused && e.reason === "scalar-name");
	assert.throws(() => planScalarSplice(doc("bots:\n  turns: 3\n"), "Runs On", "mac"), (e: unknown) => e instanceof EditRefused && e.reason === "scalar-name");
});

const TOKEN = "t".repeat(64);
const freePort = () =>
	new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});
const fileOf = (house: House, id: string) => path.join(house.personaDir(id), "persona.md");
const text = (house: House, id: string) => fs.readFileSync(fileOf(house, id), "utf8");
const bots = (extra: string) => `  session: fresh\n${extra}`;

async function setup(personas: Record<string, string>) {
	const house = makeHouse({ admin: persona("Admin."), ...personas });
	const { rt } = await openRuntime(house, [async () => fauxAssistantMessage([fauxText("done")])]);
	const port = await freePort();
	const web = await listen({ ...rt.config, port }, TOKEN);
	web.attach(rt);
	rt.start();
	const call = (route: string, init: RequestInit & { token?: string | null; type?: string | null } = {}) =>
		fetch(`http://127.0.0.1:${port}${route}`, { ...init, headers: { ...(init.token === null ? {} : { authorization: `Bearer ${init.token ?? TOKEN}` }), ...(init.type === null ? {} : { "content-type": init.type ?? "application/json" }) } });
	const post = (id: string, body: unknown) => call(`/api/personas/${encodeURIComponent(id)}/runs-on`, { method: "POST", body: JSON.stringify(body) });
	type Row = { hash: string | null; value: string; explicit: boolean; container: { state: string; why?: string }; confirm: { container: string; workspace: string; mac: string }; offer: string[]; blocked?: string };
	const setupOf = async (id: string) => (await (await call(`/api/personas/${id}/setup`)).json()) as { runs_on?: Row };
	const answer = async (r: Response) => ({ status: r.status, ...((await r.json()) as Record<string, unknown>) }) as { status: number; error?: string; ok?: boolean; hash?: string; warnings?: string[]; already?: boolean; change?: string; value?: string };
	const close = async () => {
		await rt.close();
		await web.close();
	};
	return { house, rt, call, post, setupOf, answer, close };
}

test("GET setup: the row is there for a persona that holds the shell, with the default, the readiness and the sentences from its own block; for no other", async () => {
	const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "ro-out-"));
	const s = await setup({
		kb: persona("K.", bots(`  tools: [shell]\n  shell: {write: ["${dir}"], hosts: [github.com]}\n`)),
		boxed: persona("B.", bots("  runs_on: container\n  tools: [shell]\n")),
		secret: persona("S.", bots("  tools: [shell]\n  shell: {secrets: [KB_TOKEN]}\n")),
		kept: persona("Kept.", bots("  tools: []\n  shell: {secrets: [KB_TOKEN]}\n")),
		plain: persona("Plain."),
	});
	try {
		const kb = (await s.setupOf("kb")).runs_on!;
		assert.equal(kb.value, "mac");
		assert.equal(kb.explicit, false, "the default is not in the file");
		assert.equal(kb.hash, sha256(text(s.house, "kb")));
		assert.ok(["checking", "not_ready"].includes(kb.container.state), `no container CLI in a test: ${kb.container.state}`);
		assert.equal(kb.confirm.container, `Its shell will see only work/ and ${dir}, and reach any public https site. Mac programs, Homebrew tools and other Mac folders will not be there. It can change any file in the folders listed as writable, git settings included; you get a notice if it changes one your Mac's tools obey. A run that read a web page or untrusted text reaches only the sites listed for it.`);
		assert.match(kb.confirm.mac, /^Its shell runs commands as you inside these limits: writes work\/ and .*; reaches github\.com; .* This is this Mac's own sandbox, instead of a container\.$/);
		assert.deepEqual(kb.offer, ["mac", "workspace", "container"], "its shell lists a Mac folder: the throwaway container is offered");
		const boxed = (await s.setupOf("boxed")).runs_on!;
		assert.deepEqual([boxed.value, boxed.explicit], ["container", true]);
		assert.deepEqual(boxed.offer, ["mac", "workspace", "container"], "already there");
		assert.equal(boxed.confirm.container, "Its shell will see only work/, and reach any public https site. Mac programs, Homebrew tools and other Mac folders will not be there. It can change any file in the folders listed as writable, git settings included; you get a notice if it changes one your Mac's tools obey. A run that read a web page or untrusted text reaches only the sites listed for it.");
		assert.deepEqual((await s.setupOf("secret")).runs_on!.offer, ["mac", "workspace"], "no Mac folder, not there: two places");
		assert.match((await s.setupOf("secret")).runs_on!.confirm.workspace, /Every command gets its secret KB_TOKEN, and then reaches only the sites listed for it\.$/);
		assert.equal((await s.setupOf("plain")).runs_on, undefined, "no shell, no row");
		assert.equal((await s.setupOf("kept")).runs_on, undefined, "shell off: no row (its kept block is still checked on a change)");
		assert.equal((await s.setupOf("admin")).runs_on, undefined);
	} finally {
		await s.close();
	}
});

test("POST runs-on: the confirmation, the one-line edit, the ledger and the feed, the runtime has it at once; back to the Mac writes the word, not nothing", async () => {
	const s = await setup({ kb: persona("K.", bots("  tools: [shell]\n")) });
	try {
		const before = text(s.house, "kb");
		const hash = (await s.setupOf("kb")).runs_on!.hash;
		const no = await s.answer(await s.post("kb", { value: "container", hash }));
		assert.equal(no.status, 409);
		assert.deepEqual(no.warnings, [(await s.setupOf("kb")).runs_on!.confirm.container], "the backstop answers with the sentence");
		assert.equal(text(s.house, "kb"), before, "nothing written without confirm");
		const ok = await s.answer(await s.post("kb", { value: "container", hash, confirm: true }));
		assert.equal(ok.status, 200, JSON.stringify(ok));
		assert.equal(text(s.house, "kb"), before.replace("bots:\n", "bots:\n  runs_on: container\n"), "one line, right under bots:");
		assert.equal(s.rt.personas.personas.get("kb")!.runsOn, "container", "the sweep ran");
		const ledger = readToolChanges(s.house);
		assert.equal(ledger.length, 1);
		assert.deepEqual({ ...ledger[0], id: "x", at: "x" }, { id: "x", at: "x", persona: "kb", by: "alex", via: "setup", tool: "runs_on", action: "on", before: ["mac"], after: ["container"], warnings: [no.warnings![0]] });
		assert.match(ledger[0].id, /^runs_on_[0-9A-Z]{26}$/);
		const feed = ((await (await s.call("/api/feed")).json()) as { messages: Record<string, unknown>[] }).messages.filter((m) => m.kind === "tools");
		assert.deepEqual([feed[0].persona, feed[0].tool, feed[0].label, feed[0].action, feed[0].after], ["kb", "runs_on", "Where it works", "on", ["container"]]);
		// A repeat, from a page that has not reloaded, is harmless.
		const again = await s.answer(await s.post("kb", { value: "container", hash, confirm: true }));
		assert.deepEqual([again.status, again.already], [200, true]);
		assert.equal(readToolChanges(s.house).length, 1);
		// Back to the Mac: the word is written, so a later change of the code's default does not move the bot.
		const back = await s.answer(await s.post("kb", { value: "mac", hash: ok.hash, confirm: true }));
		assert.equal(back.status, 200, JSON.stringify(back));
		assert.equal(text(s.house, "kb"), before.replace("bots:\n", "bots:\n  runs_on: mac\n"));
		assert.equal(s.rt.personas.personas.get("kb")!.runsOn, "mac");
		const row = (await s.setupOf("kb")).runs_on!;
		assert.deepEqual([row.value, row.explicit], ["mac", true]);
		assert.deepEqual(readToolChanges(s.house).map((c) => c.action), ["on", "off"]);
	} finally {
		await s.close();
	}
});

test("POST runs-on refusals: no token, content type, size, bad bodies, Admin and workers, a missing or broken persona, a stale hash, a held secret; nothing is written", async () => {
	const s = await setup({ kb: persona("K.", bots("  tools: [shell]\n")), secret: persona("S.", bots("  tools: [shell]\n  shell: {secrets: [KB_TOKEN]}\n")), kept: persona("Kept.", bots("  tools: []\n  shell: {secrets: [KB_TOKEN]}\n")), broken: "---\nnope: 1\n---\nx\n" });
	try {
		const hash = (await s.setupOf("kb")).runs_on!.hash;
		const before = text(s.house, "kb");
		const path = "/api/personas/kb/runs-on";
		assert.equal((await s.call(path, { method: "POST", token: null, body: "{}" })).status, 401);
		assert.equal((await s.call(path, { method: "POST", type: "text/plain", body: "{}" })).status, 415);
		assert.equal((await s.call(path, { method: "POST", type: null, body: "{}" })).status, 415);
		assert.equal((await s.call(path, { method: "POST", body: JSON.stringify({ pad: "x".repeat(70 * 1024) }) })).status, 413);
		assert.equal((await s.call(path, { method: "POST", body: "not json" })).status, 400);
		assert.equal((await s.call(path, { method: "POST", body: "[1]" })).status, 400);
		for (const bad of [{}, { value: "container" }, { value: "docker", hash }, { value: "container", hash: 5 }, { value: "container", hash, confirm: "yes" }]) assert.equal((await s.post("kb", bad)).status, 400, JSON.stringify(bad));
		const admin = await s.answer(await s.post("admin", { value: "container", hash }));
		assert.deepEqual([admin.status, admin.error], [403, "Admin runs no commands, so there is nothing to move."]);
		for (const worker of ["worker:01ABC", "worker"]) assert.equal((await s.answer(await s.post(worker, { value: "container", hash }))).status, 403, worker);
		assert.equal((await s.answer(await s.post("ghost", { value: "container", hash }))).status, 404);
		assert.equal((await s.post("Bad%20Id", { value: "container", hash })).status, 400);
		const broken = await s.answer(await s.post("broken", { value: "container", hash: sha256(text(s.house, "broken")) }));
		assert.deepEqual([broken.status, /^broken's setup does not load now: unknown key nope/.test(broken.error!)], [409, true]);
		const stale = await s.answer(await s.post("kb", { value: "container", hash: "0".repeat(64), confirm: true }));
		assert.deepEqual([stale.status, stale.error], [409, "kb's setup changed while this page was open. The row now shows what it holds; try again."]);
		assert.doesNotMatch(JSON.stringify([stale, broken, admin]), /persona\.md/, "an owner sentence never names the file");
		assert.equal(text(s.house, "kb"), before, "every refusal wrote nothing");
		assert.equal(readToolChanges(s.house).length, 0);
		// A hand edit between the page load and the click is a stale hash too.
		fs.writeFileSync(fileOf(s.house, "kb"), before.replace("description: K.", "description: Kb."));
		assert.equal((await s.post("kb", { value: "container", hash, confirm: true })).status, 409);
		assert.match(text(s.house, "kb"), /description: Kb\./);
		// A form this page does not change: refused in the owner's words, nothing written.
		fs.writeFileSync(fileOf(s.house, "kb"), before.replace("bots:\n", "bots:\n  runs_on: 'mac'\n"));
		const form = await s.answer(await s.post("kb", { value: "container", hash: sha256(text(s.house, "kb")), confirm: true }));
		assert.deepEqual([form.status, form.error], [409, "Its setup is written in a way this page cannot change without touching other lines. Ask Admin to make the change."]);
	} finally {
		await s.close();
	}
});

test("a shell that holds a secret that is already in a container can be moved back to the Mac", async () => {
	const s = await setup({ both: persona("B.", bots("  runs_on: container\n  tools: [shell]\n  shell: {secrets: [KB_TOKEN]}\n")) });
	try {
		const hash = (await s.setupOf("both")).runs_on!.hash;
		const r = await s.answer(await s.post("both", { value: "mac", hash, confirm: true }));
		assert.equal(r.status, 200, JSON.stringify(r));
		assert.equal(s.rt.personas.personas.get("both")!.runsOn, "mac");
	} finally {
		await s.close();
	}
});

test("POST runs-on: a workspace is offered like a container, with its own sentence, and a shell that holds a secret moves too", async () => {
	const s = await setup({ kb: persona("K.", bots("  tools: [shell]\n")), secret: persona("S.", bots("  tools: [shell]\n  shell: {secrets: [KB_TOKEN]}\n")) });
	try {
		const row = (await s.setupOf("kb")).runs_on!;
		assert.match(row.confirm.workspace, /^Its shell will work in a container of its own that keeps a 20 GB folder, \/ws, between commands and runs: .* none of the folders listed for it, .* stops after 4 hours with nothing running; you change that on its Workspace card\./);
		const no = await s.answer(await s.post("kb", { value: "workspace", hash: row.hash }));
		assert.deepEqual([no.status, no.warnings], [409, [row.confirm.workspace]]);
		const ok = await s.answer(await s.post("kb", { value: "workspace", hash: row.hash, confirm: true }));
		assert.equal(ok.status, 200, JSON.stringify(ok));
		assert.equal(s.rt.personas.personas.get("kb")!.runsOn, "workspace");
		assert.deepEqual(readToolChanges(s.house).map((c) => [c.action, c.after]), [["on", ["workspace"]]]);
		const r = await s.answer(await s.post("secret", { value: "workspace", hash: sha256(text(s.house, "secret")), confirm: true }));
		assert.equal(r.status, 200, JSON.stringify(r));
	} finally {
		await s.close();
	}
});

test("the Workspace card: in the setup JSON of a workspace persona only, its settings saved through the route, refusals; a port card is on Approvals", async () => {
	const s = await setup({ ws: persona("W.", bots("  runs_on: workspace\n  tools: [shell]\n")), kb: persona("K.", bots("  tools: [shell]\n")) });
	try {
		const card = ((await (await s.call("/api/personas/ws/setup")).json()) as { workspace?: { settings: Record<string, unknown>; running: boolean; volume: { exists: boolean }; jobs: unknown[]; ports: unknown[] } }).workspace!;
		assert.deepEqual([card.settings, card.running, card.volume.exists, card.jobs, card.ports], [{ cpus: Math.min(4, bounds().cpus[1]), memory_gb: Math.min(8, bounds().memory_gb[1]), disk_gb: 20, idle_hours: 4, registries: true, web: true }, false, false, [], []]);
		assert.equal(((await (await s.call("/api/personas/kb/setup")).json()) as { workspace?: unknown }).workspace, undefined, "not for a Mac persona with no files in one");
		const post = (id: string, body: unknown) => s.call(`/api/personas/${id}/workspace`, { method: "POST", body: JSON.stringify(body) });
		const want = { cpus: 2, memory_gb: 2, disk_gb: 10, idle_hours: 1, registries: false, web: false };
		const ok = await s.answer(await post("ws", { action: "settings", settings: want }));
		assert.equal(ok.status, 200, JSON.stringify(ok));
		assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.house.runsDir(), "workspaces", "ws.json"), "utf8")), want);
		assert.equal((await post("ws", { action: "settings", settings: { ...want, cpus: 0 } })).status, 400);
		assert.equal((await post("admin", { action: "stop" })).status, 403);
		assert.equal((await post("ghost", { action: "stop" })).status, 404);
		assert.equal((await post("Bad%20Id", { action: "stop" })).status, 400);
		assert.equal((await s.call("/api/personas/ws/workspace", { method: "POST", body: "{}", token: null })).status, 401);
		// A port card the persona asked for is on the Approvals list, in the page's shape.
		askPort({ house: s.house, now: Date.now, log: () => {} }, newPortCardId(Date.now()), "ws", "r1", 3000, "the app's preview");
		const list = ((await (await s.call("/api/approvals")).json()) as { approvals: Record<string, unknown>[] }).approvals.filter((a) => a.kind === "port");
		assert.deepEqual(list.map((a) => [a.from, a.port, a.why]), [["ws", 3000, "the app's preview"]]);
	} finally {
		await s.close();
	}
});

test("the page: a native select, a confirmation with the server's sentence, a POST that carries the hash, and a feed line for the move (driven: web/setup/Setup.test.tsx)", () => {
	const tools = fs.readFileSync(new URL("../web/setup/Tools.tsx", import.meta.url), "utf8");
	const approvals = fs.readFileSync(new URL("../web/approvals/Approvals.tsx", import.meta.url), "utf8");
	const feed = fs.readFileSync(new URL("../web/feed/Feed.tsx", import.meta.url), "utf8");
	assert.match(tools, /const RUNS_ON_WORDS: Record<string, string> = \{ mac: "Directly on this Mac, in a sandbox", container: "In a throwaway container with its listed folders", workspace: "In its own workspace, which keeps its files" \}/);
	assert.match(tools, /\(r\.offer \|\| \["mac", "workspace", "container"\]\)\.map/, "the select offers what the server says");
	assert.match(tools, /c\.runs_on \? <RunsOnRow id=\{id\} r=\{c\.runs_on\} \/> : null/, "the row only for a persona that has one");
	assert.match(tools, /c && c\.workspace \? <WorkspaceCard id=\{id\} w=\{c\.workspace\} \/> : null/, "the Workspace card only when the server sends one");
	assert.match(approvals, /case "port": return <PortCard a=\{a\} \/>/, "a port card has its row");
	assert.match(tools, /<select className="app-in" id="runs-on-sel"/, "a native select");
	assert.match(tools, /<Sub>Container: <ProbeWord p=\{cs\} \/>/, "a readiness line");
	assert.match(tools, /r\.confirm\[pick!\]/, "the confirmation says the server's sentence");
	assert.match(tools, /\/runs-on", \{ method: "POST", body: JSON\.stringify\(\{ value, hash: r\.hash, confirm: true \}\)/);
	assert.match(feed, /tool === "runs_on"\s*\?\s*<>You moved /, "the feed says where it moved");
	// A choice never moves the select by itself: only the button sends.
	assert.doesNotMatch(tools.slice(tools.indexOf("onChange={(e) => { setMsg(\"\"); setErr(\"\");"), tools.indexOf("{(r.offer")), /send\(/);
});
