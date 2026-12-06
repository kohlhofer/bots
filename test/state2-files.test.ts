// Card readers skip a file that parses but is not a card; a dangling link does not stop the tick; a hop-limit reroute is idempotent across a crash.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { cardJson, cardNotice, readCard, readPendingCards, writeCard, type McpCard } from "../src/approval.ts";
import { aboutCardHash, aboutCardJson, readAboutCard, readPendingAbout, writeAboutCard, type AboutCard } from "../src/about.ts";
import { readPending, readProposal, toJson, writePending, type Proposal } from "../src/proposal.ts";
import { readPendingScriptCards, readScriptCard, scriptCardHash, scriptCardJson, writeScriptCard, type ScriptCard } from "../src/script-card.ts";
import { loadAll } from "../src/persona.ts";
import { House } from "../src/house.ts";
import { makeHouse, persona } from "./helpers.ts";
import { sha256 } from "../src/text.ts";

const origin = { from: "alex", hop: 0, quote: "hi" };
const name = (id: string) => id;

const mcp = (id: string, over: Partial<McpCard> = {}): McpCard => ({ id, persona: "a", run: "r", requested_by: ["alex"], server: "s", tool: "t", args: { x: 1 }, key: "k", hash: "h", origin, asked_at: "now", ...over });
const about = (id: string, over: Partial<AboutCard> = {}): AboutCard => {
	const c = { id, persona: "a", run: "r", line: "l", why: "w", origin, trust: "alex" as const, asked_at: "now", hash: "" , ...over };
	return { ...c, hash: aboutCardHash(c) };
};
const script = (id: string, over: Partial<ScriptCard> = {}): ScriptCard => {
	const content = "#!/bin/sh\necho hi\n";
	const c: ScriptCard = { id, persona: "a", run: "r", requested_by: ["alex"], name: "x", content, sha256: sha256(content), hash: "", why: "w", job: null, base: null, persona_md: "p", origin, untrusted: false, continuous: false, jobs_using: [], mentioned_by: [], asked_at: "now", ...over };
	return { ...c, hash: scriptCardHash(c) };
};
const proposal = (id: string, over: Partial<Proposal> = {}): Proposal => ({ id, from: "admin", run: "r", session: "fresh", requested_by: ["alex"], action: "write", target: "a", content: "c", reason: "r", base: null, hash: "h", warnings: [], asked_at: "now", ...over });

/** Writes junk files next to a good card in `dir`, one per shape the guard must refuse. */
function junk(dir: string, goodId: string): void {
	fs.mkdirSync(dir, { recursive: true });
	const bad: Record<string, string> = { null: "null", num: "42", str: '"x"', arr: "[]", empty: "{}", idOnly: '{"id":"idOnly"}', trunc: '{"id":"trunc",', other: JSON.stringify({ id: "elsewhere" }) };
	for (const [n, text] of Object.entries(bad)) fs.writeFileSync(path.join(dir, `${n}.json`), text);
	fs.writeFileSync(path.join(dir, `${goodId}.json`), fs.readFileSync(path.join(dir, `${goodId}.json`), "utf8"));
}

test("mcp cards: junk files are skipped, a real card is listed and renders", () => {
	const house = makeHouse({});
	writeCard(house, mcp("mcp_1"));
	writeCard(house, mcp("mcp_2", { details: { name: "w", nodes: ["a"], updatedAt: "u", version: "v" }, via: "connection", request: "GET /x", def_hash: "d" }));
	const dir = path.join(house.runsDir(), "proposals", "mcp", "pending");
	junk(dir, "mcp_1");
	// A card whose id is not its file name would put its id into a path.
	fs.writeFileSync(path.join(dir, "mismatch.json"), JSON.stringify(mcp("../../x")));
	const cards = readPendingCards(house);
	assert.deepEqual(cards.map((c) => c.id), ["mcp_1", "mcp_2"]);
	for (const c of cards) {
		assert.ok(cardJson(c, name, "alex"));
		assert.ok(cardNotice(c, name, "alex"));
	}
	assert.equal(readCard(house, "null"), undefined);
	assert.equal(readCard(house, "idOnly"), undefined);
	assert.equal(readCard(house, "mcp_1")?.card.id, "mcp_1");
	assert.ok(fs.existsSync(path.join(dir, "null.json")), "a skipped file is left alone");
});

test("about cards: junk files are skipped, a real card is listed and renders", () => {
	const house = makeHouse({});
	writeAboutCard(house, about("about_1"));
	const dir = path.join(house.runsDir(), "proposals", "about", "pending");
	junk(dir, "about_1");
	const cards = readPendingAbout(house);
	assert.deepEqual(cards.map((c) => c.id), ["about_1"]);
	assert.ok(aboutCardJson(cards[0], name, "alex"));
	assert.equal(readAboutCard(house, "null"), undefined);
	assert.equal(readAboutCard(house, "about_1")?.card.id, "about_1");
});

test("script cards: junk files are skipped, a real card (also one without mentioned_by) is listed and renders", () => {
	const house = makeHouse({ a: persona("a") });
	writeScriptCard(house, script("script_1"));
	const old = script("script_2") as Partial<ScriptCard>;
	delete old.mentioned_by;
	writeScriptCard(house, old as ScriptCard);
	writeScriptCard(house, script("script_3", { job: { id: "j", cron: "0 9 * * *", to: "alex", timeoutMs: 1000 }, base: { sha256: "s", mode: 0o755, text: "old\n" } }));
	const dir = path.join(house.runsDir(), "proposals", "script", "pending");
	junk(dir, "script_1");
	const cards = readPendingScriptCards(house);
	assert.deepEqual(cards.map((c) => c.id), ["script_1", "script_2", "script_3"]);
	for (const c of cards) assert.ok(scriptCardJson(house, c, name, Date.now()));
	assert.equal(readScriptCard(house, "arr"), undefined);
	assert.equal(readScriptCard(house, "script_3")?.card.id, "script_3");
});

test("persona proposals: junk files are skipped, a real one is listed and renders", () => {
	const house = makeHouse({});
	writePending(house, proposal("p_1"));
	writePending(house, proposal("p_2", { action: "delete", base: "x", target: "gone" }));
	const dir = path.join(house.runsDir(), "proposals", "pending");
	junk(dir, "p_1");
	const ps = readPending(house);
	assert.deepEqual(ps.map((p) => p.id), ["p_1", "p_2"]);
	assert.ok(toJson(house, ps[0], false));
	assert.equal(readProposal(house, "empty"), undefined);
	assert.equal(readProposal(house, "p_1")?.p.id, "p_1");
});

test("a dangling persona folder is an error by its name; a plain file is skipped; the others load", () => {
	const house = makeHouse({ ok: persona("ok") });
	fs.symlinkSync(path.join(os.tmpdir(), "pibots-no-such-volume"), path.join(house.root, "personas", "ghost"));
	fs.writeFileSync(path.join(house.root, "personas", "notes.txt"), "x");
	const loaded = loadAll(house.root);
	assert.deepEqual([...loaded.personas.keys()], ["ok"]);
	assert.deepEqual([...loaded.errors.keys()], ["ghost"]);
});

test("a dangling inbox link is reported, not thrown, and the other messages are read", () => {
	const house = makeHouse({});
	const inbox = house.inbox("alex");
	house.write({ id: "M1", from: "bob", to: "alex", thread: "M1", hop: 0, created: new Date().toISOString(), kind: "message" }, "hello\n");
	fs.symlinkSync(path.join(os.tmpdir(), "pibots-no-such-file.md"), path.join(inbox, "dangling.md"));
	fs.mkdirSync(path.join(inbox, "folder.md"));
	const { messages, errors } = new House(house.root).scan("alex");
	assert.deepEqual(messages.map((m) => m.meta.id), ["M1"]);
	assert.equal(errors.length, 1);
	assert.match(errors[0], /dangling\.md/);
});

test("rerouteIfOver does not bring back a notice Alex already read", () => {
	const house = makeHouse({ a: persona("a") });
	const mk = (id: string) => ({ id, from: "b", to: "a", thread: id, hop: 9, created: new Date().toISOString(), kind: "message" as const });
	house.write(mk("M1"), "over\n");
	const m = house.scan("a").messages[0];
	// First pass: the copy lands in alex's inbox and the original goes.
	const r = house.rerouteIfOver(m, 3);
	assert.equal(r?.meta.to, "alex");
	assert.ok(!fs.existsSync(m.path));
	assert.ok(fs.existsSync(path.join(house.inbox("alex"), "M1.md")));
	// Crash before the remove, Alex reads the copy, the pass runs again.
	house.write(mk("M1"), "over\n");
	fs.mkdirSync(path.join(house.inbox("alex"), "done"), { recursive: true });
	fs.renameSync(path.join(house.inbox("alex"), "M1.md"), path.join(house.inbox("alex"), "done", "M1.md"));
	const again = house.scan("a").messages[0];
	assert.ok(house.rerouteIfOver(again, 3));
	assert.ok(!fs.existsSync(path.join(house.inbox("alex"), "M1.md")), "the read notice stays read");
	assert.ok(!fs.existsSync(again.path), "the original is still removed");
});
