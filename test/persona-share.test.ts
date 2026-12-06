// Sharing a persona: an export leaves out what is the house's and scrubs secrets; an import from a folder, a zip or a public
// GitHub folder drops what this house lacks and becomes a card, and only the owner's approval writes persona.md and its skills.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readPending, readProposal } from "../src/proposal.ts";
import { exportPersona, unname, parseGitHub, planImport, readFolder, readGitHub, readZipBundle, scrub, writeExport, zipOf, type Bundle, type ImportContext } from "../src/persona-share.ts";
import { parsePersona } from "../src/persona.ts";
import { DEFAULT_LIMITS } from "../src/config.ts";
import { readChanges } from "../src/skills.ts";
import { makeZip, readZip } from "../src/zip.ts";
import type { House } from "../src/house.ts";
import { listen } from "../src/web.ts";
import { localCatalog, makeHouse, openRuntime, persona } from "./helpers.ts";

const TOKEN = "t".repeat(32);

const repo = path.join(import.meta.dirname, "..");
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "pibots-share-"));
const KEY = `sk-${"a1".repeat(12)}`;
const SOURCE = `---
name: Greeter
description: Greets Alex each morning.
bots:
  schedule: ["0 9 * * 1-5"]
  session: fresh
  tools: [oc, made_up_tool]
  mcp: [n8n, gone/tool_a, n8n/run_*]
  connections:
    github: [get_issue]
  jobs:
    - {id: daily, cron: "0 8 * * *", script: report.sh}
  shell:
    read: [~/Development/secret-project]
    hosts: [api.example.com]
    secrets: [OPENAI_KEY]
---
You greet Alex warmly. Alex's mornings start early; write to alex@example.com. The key is ${KEY}.
`;

function share(): { house: House; dir: string } {
	const house = makeHouse({ admin: persona("Admin."), greeter: SOURCE });
	const skills = path.join(house.personaDir("greeter"), "skills");
	fs.mkdirSync(path.join(skills, ".archive"), { recursive: true });
	fs.writeFileSync(path.join(skills, "morning.md"), "---\nsummary: How to say good morning\n---\nSay it to Alex by name.\n");
	fs.writeFileSync(path.join(skills, ".archive", "old.md"), "---\nsummary: old\n---\nx\n");
	fs.writeFileSync(path.join(house.personaDir("greeter"), "memory.md"), "Alex lives in Berlin.\n");
	return { house, dir: scratch() };
}

const ctx = async (house: House, extra: Partial<ImportContext> = {}): Promise<ImportContext> => ({
	house,
	mcpCheck: { servers: new Set(["n8n"]), catalog: await localCatalog() },
	limits: DEFAULT_LIMITS,
	hasSecret: () => false,
	scriptProblem: () => "is not in scripts/",
	shellProblem: () => "does not exist",
	...extra,
});

const bundleOf = (files: Record<string, string | null>, name = "greeter", source = "a folder"): Bundle => ({ files: new Map(Object.entries(files).map(([k, v]) => [k, v === null ? null : Buffer.from(v)])), source, name });

test("scrub: credential-shaped values and given secrets are marked and counted", () => {
	const s = scrub(`a ${KEY} b ghp_${"x".repeat(20)} c -----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY----- d hunter2hunter2`, ["hunter2hunter2"]);
	assert.equal(s.count, 4);
	assert.doesNotMatch(s.text, /sk-a1|ghp_|BEGIN|hunter2/);
	assert.match(s.text, /\[removed: a secret key \(sk-\)\]/);
	assert.deepEqual(scrub("nothing here"), { text: "nothing here", count: 0 });
});

test("unname: whole words, a capital where a sentence or line starts, possessives kept; addresses, paths and joined words left", () => {
	assert.deepEqual(unname("Alex likes tea. ALEX's car is red. Ask alex!", ["Alex"]), { text: "The owner likes tea. The owner's car is red. Ask the owner!", count: 3 });
	assert.deepEqual(unname("- Alex said hi", ["Alex"]).text, "- The owner said hi");
	const kept = "mail alex@x.com, /home/alex/, alex-bot, Alexander, x.alex.y";
	assert.deepEqual(unname(kept, ["alex"]), { text: kept, count: 0 });
	assert.equal(unname("Ask Sam Lee and Sam", ["Sam Lee"]).text, "Ask the owner and Sam");
});

test("export: persona.md and live skills; schedule and jobs as comments; memory, folders and secrets left out; owner named", () => {
	const { house, dir } = share();
	const ex = exportPersona(house, "greeter", ["hunter2hunter2"]);
	assert.deepEqual(ex.files.map((f) => f.path), ["persona.md", "skills/morning.md", "README.md"]);
	const md = ex.files[0].text;
	assert.doesNotMatch(md, /^\s+schedule:/m, "the schedule is no key");
	assert.match(md, /^# {3}0 9 \* \* 1-5$/m, "it stays as a comment");
	assert.match(md, /^# {3}job daily ran script report.sh on 0 8 \* \* \*$/m);
	assert.doesNotMatch(md, /secret-project|OPENAI_KEY|sk-a1/);
	assert.match(md, /hosts:\n\s+- api.example.com/);
	assert.equal(ex.scrubbed, 1);
	// What it writes still loads with today's parser.
	assert.equal(parsePersona("greeter", md).schedule.length, 0);
	// The owner's name becomes "the owner", a possessive and a sentence start included; an address is left as written and named.
	assert.match(md, /^description: Greets the owner each morning\.$/m);
	assert.match(md, /You greet the owner warmly\. The owner's mornings start early; write to alex@example\.com\./);
	assert.match(ex.files[1].text, /Say it to the owner by name\./);
	assert.ok(ex.warnings.includes('4 mentions of you replaced with "the owner"'), ex.warnings.join("\n"));
	assert.ok(ex.warnings.some((w) => /persona.md still names you once where it could not be replaced safely \(Alex\)/.test(w)), ex.warnings.join("\n"));
	assert.ok(!ex.warnings.some((w) => /skills\/morning.md still names you/.test(w)));
	assert.ok(ex.leftOut.includes('your name: 4 mentions replaced with "the owner"'));
	assert.match(ex.files.at(-1)!.text, /- your name: 4 mentions replaced with "the owner"/);
	assert.ok(ex.leftOut.some((l) => /memory/.test(l)));
	assert.match(ex.files[2].text, /## Left out\n\n- its memory/);
	assert.ok(!ex.files.some((f) => /Berlin/.test(f.text)), "memory never goes");
	// A folder, then a zip; neither overwrites.
	const out = writeExport(path.join(dir, "greeter"), ex);
	assert.equal(fs.readFileSync(path.join(out, "skills", "morning.md"), "utf8"), ex.files[1].text);
	assert.throws(() => writeExport(out, ex), /not empty/);
	const zip = writeExport(path.join(dir, "greeter.zip"), ex);
	assert.deepEqual(readZip(fs.readFileSync(zip), { files: 10, bytes: 1e6 }).map((e) => e.path), ["greeter/persona.md", "greeter/skills/morning.md", "greeter/README.md"]);
	assert.throws(() => writeExport(zip, ex), /already exists/);
	assert.throws(() => exportPersona(house, "admin"), /not shared/);
	assert.throws(() => exportPersona(house, "nobody"), /no persona nobody/);
});

test("zip: the reader refuses names that leave the folder and bounds what it unpacks", () => {
	const ok = makeZip([{ path: "a/b.md", data: Buffer.from("hi") }]);
	assert.deepEqual(readZip(ok, { files: 5, bytes: 100 }).map((e) => e.data.toString()), ["hi"]);
	assert.throws(() => readZip(makeZip([{ path: "../evil", data: Buffer.from("x") }]), { files: 5, bytes: 100 }), /outside/);
	assert.throws(() => readZip(makeZip([{ path: "big", data: Buffer.alloc(1000) }]), { files: 5, bytes: 100 }), /more than/);
	assert.throws(() => readZip(Buffer.from("not a zip"), { files: 5, bytes: 100 }), /not a zip/);
});

test("import plan: schedule off, what the house lacks dropped with a note, scripts and bundled skills left out", async () => {
	const { house } = share();
	const ex = exportPersona(house, "greeter");
	const b = readZipBundle(zipOf(ex), "greeter.zip");
	// The schedule is on again in the bundle, as a hand-written share would have it.
	b.files.set("persona.md", Buffer.from(SOURCE));
	b.files.set("scripts/report.sh", null);
	b.files.set("skills/pdf/SKILL.md", Buffer.from("---\nname: pdf\ndescription: PDFs\n---\nUse it.\n"));
	b.files.set("skills/pdf/scripts/run.py", null);
	b.files.set("skills/notes/SKILL.md", Buffer.from("---\nname: notes\ndescription: Notes\n---\nTake notes.\n"));
	const plan = planImport(b, await ctx(house));
	assert.equal(plan.target, "greeter-2", "greeter is taken");
	const p = parsePersona(plan.target, plan.content);
	assert.deepEqual(p.schedule, []);
	assert.match(plan.content, /^# {3}0 9 \* \* 1-5$/m);
	assert.deepEqual(p.tools, ["oc"]);
	assert.deepEqual(p.mcp, [], "every MCP grant is dropped, even n8n, which this house has");
	assert.deepEqual(p.connections, {});
	assert.deepEqual(p.jobs, []);
	assert.equal(p.shell, undefined, "shell is not on, and its kept block has only the host");
	assert.deepEqual(plan.skills.map((s) => s.name), ["morning", "notes"]);
	const notes = plan.notes.join("\n");
	for (const re of [/schedule arrives off/, /tool made_up_tool left out: no plugin here gives it/, /MCP grants left out \(n8n, gone\/tool_a, n8n\/run_\*\): ask Admin/, /connection grant left out \(github: get_issue\): ask Admin/, /job left out \(daily: report.sh\)/, /shell folder ~\/Development\/secret-project left out/, /shell secret OPENAI_KEY left out/, /scripts\/ left out/, /skill pdf left out: it bundles scripts/, /named greeter-2: greeter is taken/])
		assert.match(notes, re);
	assert.ok(plan.warnings.includes("creates a new persona, greeter-2"));
	assert.ok(plan.warnings.includes("adds tools: oc"));
});

test("import plan: refusals are whole and clear", async () => {
	const { house } = share();
	const c = await ctx(house);
	assert.throws(() => planImport(bundleOf({ "README.md": "x" }), c), /no persona.md/);
	assert.throws(() => planImport(bundleOf({ "persona.md": "---\nmodel: gpt-9\n---\nx\n" }), c), /would not load here: unknown key model/);
	assert.throws(() => planImport(bundleOf({ "persona.md": "---\nbots:\n  wings: 2\n---\nx\n" }), c), /would not load here: bots: unknown field `wings`/);
	assert.throws(() => planImport(bundleOf({ "persona.md": "no frontmatter" }), c), /must start with a ---/);
	assert.throws(() => planImport(bundleOf({ "persona.md": "---\ndescription: &a x\n---\nx\n" }), c), /anchor/);
	assert.throws(() => planImport(bundleOf({ "persona.md": "---\ndescription: x\n---\nhi\n" }), c, "greeter"), /already a persona greeter/);
	assert.throws(() => planImport(bundleOf({ "persona.md": "---\ndescription: x\n---\nhi\n" }), c, "Bad Id"), /not a persona id/);
	assert.equal(planImport(bundleOf({ "persona.md": "---\ndescription: x\n---\nhi\n" }, "admin"), c).target, "admin-2", "a reserved name gets a suffix");
});

test("readFolder: a folder on disk, reading only what can come in", () => {
	const dir = path.join(scratch(), "Daily Helper");
	fs.mkdirSync(path.join(dir, "skills"), { recursive: true });
	fs.mkdirSync(path.join(dir, "scripts"));
	fs.writeFileSync(path.join(dir, "persona.md"), "---\ndescription: x\n---\nhi\n");
	fs.writeFileSync(path.join(dir, "skills", "a.md"), "---\nsummary: a\n---\nA.\n");
	fs.writeFileSync(path.join(dir, "scripts", "x.sh"), "#!/bin/sh\n");
	const b = readFolder(dir);
	assert.equal(b.name, "Daily Helper");
	assert.equal(b.files.get("scripts/x.sh"), null);
	assert.equal(b.files.get("skills/a.md")?.toString(), "---\nsummary: a\n---\nA.\n");
});

test("GitHub: https and public only; the contents API and raw files, no other host", async () => {
	assert.deepEqual(parseGitHub("https://github.com/o/r"), { owner: "o", repo: "r", dir: "" });
	assert.deepEqual(parseGitHub("https://github.com/o/r/tree/main/personas/greeter"), { owner: "o", repo: "r", ref: "main", dir: "personas/greeter" });
	assert.deepEqual(parseGitHub("https://raw.githubusercontent.com/o/r/main/greeter/persona.md"), { owner: "o", repo: "r", ref: "main", dir: "greeter" });
	assert.throws(() => parseGitHub("http://github.com/o/r"), /only an https address/);
	assert.throws(() => parseGitHub("https://gitlab.com/o/r"), /only a public GitHub address/);
	assert.throws(() => parseGitHub("https://github.com/o/r/blob/main/x/notes.txt"), /must point at a persona.md/);
	assert.throws(() => parseGitHub("https://user:pw@github.com/o/r"), /name, password or port/);
	const asked: string[] = [];
	const raw = (p: string) => `https://raw.githubusercontent.com/o/r/main/${p}`;
	const fake = (async (url: string) => {
		asked.push(url);
		const u = String(url);
		if (u.includes("/repos/o/private/")) return new Response("{}", { status: 404 });
		if (u === "https://api.github.com/repos/o/r/contents/g?ref=main")
			return Response.json([
				{ type: "file", name: "persona.md", path: "g/persona.md", download_url: raw("g/persona.md"), size: 10 },
				{ type: "dir", name: "skills", path: "g/skills", download_url: null, size: 0 },
				{ type: "dir", name: "scripts", path: "g/scripts", download_url: null, size: 0 },
			]);
		if (u === "https://api.github.com/repos/o/r/contents/g/skills?ref=main") return Response.json([{ type: "file", name: "a.md", path: "g/skills/a.md", download_url: raw("g/skills/a.md"), size: 5 }]);
		if (u === raw("g/persona.md")) return new Response("---\ndescription: x\n---\nhi\n");
		if (u === raw("g/skills/a.md")) return new Response("---\nsummary: a\n---\nA.\n");
		return new Response("no", { status: 500 });
	}) as typeof fetch;
	const b = await readGitHub("https://github.com/o/r/tree/main/g", fake);
	assert.equal(b.name, "g");
	assert.deepEqual([...b.files.keys()].sort(), ["persona.md", "scripts/", "skills/a.md"]);
	assert.ok(asked.every((u) => /^https:\/\/(api\.github\.com|raw\.githubusercontent\.com)\//.test(u)));
	await assert.rejects(readGitHub("https://github.com/o/private", fake), /private, or the address is wrong/);
});

test("the runtime: an import is a card; approving writes persona.md and its skills, logged as the owner's", async () => {
	const { house } = share();
	const { rt } = await openRuntime(house, []);
	try {
		const b = readZipBundle(zipOf(exportPersona(house, "greeter")), "greeter.zip");
		const out = rt.importPersona(b, "welcomer");
		assert.equal(out.status, 200, JSON.stringify(out.body));
		assert.equal(fs.existsSync(house.personaDir("welcomer")), false, "nothing is written before the owner answers");
		const cards = (await rt.approvals()) as { id: string; hash: string; import?: boolean; skills: { name: string }[]; notes: string[]; new: boolean }[];
		assert.equal(cards.length, 1);
		assert.equal(cards[0].import, true);
		assert.equal(cards[0].new, true);
		assert.deepEqual(cards[0].skills.map((s) => s.name), ["morning"]);
		assert.equal(readPending(house)[0].from, "bots");
		assert.equal(rt.importPersona(b, "welcomer").status, 400, "a card already waits for that id");
		assert.equal((await rt.answerApproval(cards[0].id, { decision: "once", hash: "0".repeat(64) })).status, 409);
		assert.deepEqual(await rt.answerApproval(cards[0].id, { decision: "once", hash: cards[0].hash }), { status: 200, body: { ok: true } });
		const written = fs.readFileSync(path.join(house.personaDir("welcomer"), "persona.md"), "utf8");
		assert.match(written, /^description: Greets the owner each morning\./m);
		assert.match(written, /^# {3}0 9 \* \* 1-5$/m, "the export's schedule comment comes along, still off");
		assert.deepEqual(parsePersona("welcomer", written).schedule, []);
		assert.match(fs.readFileSync(path.join(house.personaDir("welcomer"), "skills", "morning.md"), "utf8"), /^summary: How to say good morning$/m);
		assert.ok(readChanges(house).some((c) => c.persona === "welcomer" && c.name === "morning" && c.by === "alex" && c.action === "created"));
		assert.equal(readProposal(house, cards[0].id)?.p.decision, "approved");
		assert.equal(rt.importPersona(bundleOf({ "persona.md": "---\nmodel: x\n---\n" }), undefined).status, 400);
	} finally {
		await rt.close();
	}
});

test("the CLI: persona export writes a folder without a running bots; import without one says so", () => {
	const { house, dir } = share();
	const run = (...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", "persona", ...args], { cwd: repo, env: { ...process.env, BOTS_HOUSE: house.root, BOTS_PORT: "1" }, encoding: "utf8" });
	const ex = run("export", "greeter", path.join(dir, "out"));
	assert.equal(ex.status, 0, ex.stderr);
	assert.match(ex.stdout, /Exported greeter to .*out: persona.md, 1 skill and README.md\./);
	assert.match(ex.stdout, /Left out: its memory/);
	assert.ok(fs.existsSync(path.join(dir, "out", "persona.md")));
	assert.equal(run("export").status, 2);
	assert.equal(run("export", "admin", path.join(dir, "a")).status, 1);
	const im = run("import", path.join(dir, "missing"));
	assert.equal(im.status, 1);
	assert.match(im.stderr, /is not a folder, a .zip or an https address/);
});

test("the routes: export as a zip with what was left out; import from a zip or a public GitHub address, behind the token", async () => {
	const { house } = share();
	const { rt } = await openRuntime(house, []);
	const port = await new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});
	const fake = (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch;
	const w = await listen({ ...rt.config, port }, TOKEN, { share: { fetch: fake } });
	w.attach(rt);
	const call = (route: string, init: RequestInit = {}, token: string | null = TOKEN) =>
		fetch(`http://127.0.0.1:${port}${route}`, { ...init, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) } });
	try {
		assert.equal((await call("/api/personas/greeter/export", {}, null)).status, 401);
		assert.equal((await call("/api/personas/admin/export")).status, 403);
		assert.equal((await call("/api/personas/nobody/export")).status, 404);
		const ex = (await (await call("/api/personas/greeter/export")).json()) as { file: string; zip: string; files: string[]; left_out: string[]; scrubbed: number };
		assert.equal(ex.file, "greeter.zip");
		assert.deepEqual(ex.files, ["persona.md", "skills/morning.md", "README.md"]);
		assert.equal(ex.scrubbed, 1);
		const post = (body: unknown, token: string | null = TOKEN) => call("/api/personas/import", { method: "POST", body: JSON.stringify(body) }, token);
		assert.equal((await post({ zip: ex.zip, name: "greeter.zip" }, null)).status, 401);
		const ok = await post({ zip: ex.zip, name: "greeter.zip" });
		const made = (await ok.json()) as { id: string; target: string; skills: string[] };
		assert.equal(ok.status, 200);
		assert.equal(made.target, "greeter-2");
		assert.deepEqual(made.skills, ["morning"]);
		const priv = await post({ url: "https://github.com/someone/private-repo" });
		assert.equal(priv.status, 400);
		assert.match(((await priv.json()) as { error: string }).error, /private, or the address is wrong/);
		assert.match(((await (await post({ url: "http://github.com/o/r" })).json()) as { error: string }).error, /only an https address/);
		assert.equal((await post({})).status, 400);
		// Only JSON, so a cross-site form cannot post it, and at most 4 MB.
		const text = await fetch(`http://127.0.0.1:${port}/api/personas/import`, { method: "POST", headers: { "content-type": "text/plain", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ zip: ex.zip }) });
		assert.equal(text.status, 415);
		const big = await post({ zip: "A".repeat(4 * 1024 * 1024) });
		assert.equal(big.status, 413);
		assert.equal(((await big.json()) as { error: string }).error, "The request is too large.");
		assert.equal((await call("/api/personas/import", { method: "POST", body: "{" })).status, 400);
	} finally {
		await w.close();
		await rt.close();
	}
});
