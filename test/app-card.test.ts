// Admin asks to add an MCP server: bots_app_propose makes a card holding only the request, the Approvals list shows it, and it is approved only once
// the owner's Add made an app of that name at that address; a refusal tells Admin. Nothing here makes an app or holds a credential.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { JsonObject } from "@earendil-works/pi-durable";
import { appCardHash, readPendingApps } from "../src/app-card.ts";
import { readConnections } from "../src/connections.ts";
import { memoryStore } from "../src/keychain.ts";
import { callTools, makeHouse, openRuntime, persona } from "./helpers.ts";

const REQ = { name: "notes", url: "https://mcp.notes.example/mcp", description: "The notes service", give: ["dev"], why: "Alex asked for his notes in the morning brief." };

function connectionsFile(initial: Record<string, unknown> = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-appcard-"));
	const file = path.join(dir, "connections.json");
	fs.writeFileSync(file, JSON.stringify({ connections: initial }), { mode: 0o600 });
	return file;
}

test("bots_app_propose makes one card with the request and nothing else, and refuses what cannot be one with the reason", async () => {
	const house = makeHouse({ admin: persona("Admin."), dev: persona("D.") });
	const file = connectionsFile({ cal: { type: "mcp", url: "https://cal.example/mcp" } });
	const conns = { connections: { config: readConnections(file), secrets: memoryStore(), file } };
	const results = await callTools(
		house,
		"admin",
		[
			["bots_app_propose", REQ],
			["bots_app_propose", { ...REQ, name: "cal" }],
			["bots_app_propose", { ...REQ, name: "Bad Name" }],
			["bots_app_propose", { ...REQ, name: "x", url: "http://mcp.example/mcp" }],
			["bots_app_propose", { ...REQ, name: "y", give: ["admin"] }],
			["bots_app_propose", { ...REQ, name: "z", why: "" }],
		],
		house.owner.id,
		conns,
	);
	assert.match(results[0].text, /^Proposed as card app_[0-9A-Z]{26}\. Nothing has changed/);
	assert.match(results[0].text, /Never ask .* for a token or password in a message/);
	assert.match(results[1].text, /Not proposed: there is already an app or MCP server called cal\./);
	assert.match(results[2].text, /Not proposed: the name is lowercase letters/);
	assert.match(results[3].text, /Not proposed: the address must be https/);
	assert.match(results[4].text, /Not proposed: admin is not a bot that can be given an MCP server/);
	assert.match(results[5].text, /Not proposed: say why/);
	const cards = readPendingApps(house);
	assert.equal(cards.length, 1);
	const c = cards[0];
	assert.deepEqual({ name: c.name, url: c.url, description: c.description, give: c.give, why: c.why, persona: c.persona }, { ...REQ, persona: "admin" });
	assert.equal(c.hash, appCardHash(c));
	for (const k of ["why", "persona", "run", "asked_at", "description"] as const) assert.notEqual(appCardHash({ ...c, [k]: `${c[k]}!` }), c.hash, `${k} is in the hash`);
	assert.ok(!JSON.stringify(c).match(/secret|token_url|client_id/), "the card holds the request only");
});

test("Admin's card never names an address on this computer or its network; the host is read as written", async () => {
	const house = makeHouse({ admin: persona("Admin."), dev: persona("D.") });
	const file = connectionsFile();
	const conns = { connections: { config: readConnections(file), secrets: memoryStore(), file } };
	const local = ["http://127.0.0.1:5678/mcp", "http://localhost:5678/mcp", "https://localhost/mcp", "http://[::1]:5678/mcp", "https://127.0.0.2/mcp", "https://10.0.0.5/mcp", "https://192.168.1.20/mcp", "https://172.16.4.4/mcp", "https://100.101.102.103/mcp", "https://studio.tail1234.ts.net/mcp", "https://n8n.local/mcp", "https://n8n/mcp", "https://[fd00::1]/mcp", "https://[::ffff:127.0.0.1]/mcp", "https://169.254.169.254/mcp", "https://box.localhost/mcp"];
	const results = await callTools(house, "admin", local.map((url, i): [string, JsonObject] => ["bots_app_propose", { ...REQ, name: `n${i}`, url }]), house.owner.id, conns);
	for (const [i, r] of results.entries()) assert.match(r.text, /^Not proposed: the address is on this computer or its network \(.+\); only .+ adds such a server, on the Apps page\.$/, local[i]);
	assert.equal(readPendingApps(house).length, 0);
	const { privateHost } = await import("../src/egress.ts");
	for (const h of ["mcp.notes.example", "8.8.8.8", "[2606:4700::1111]", "100.63.0.1", "172.32.0.1"]) assert.equal(privateHost(h), false, h);
});

test("the card is listed for the owner, approved only once the app exists at that address, and an answer tells Admin", async () => {
	const house = makeHouse({ admin: persona("Admin."), dev: persona("D.") });
	const file = connectionsFile();
	await callTools(house, "admin", [["bots_app_propose", REQ]], house.owner.id, { connections: { config: readConnections(file), secrets: memoryStore(), file } });
	// A second start: the card survives it, and the runtime reads the file the owner's Add will have written.
	const { rt } = await openRuntime(house, [], { connections: { config: readConnections(file), secrets: memoryStore(), file } });
	try {
		const listed = (await rt.approvals()) as { kind: string; id: string; hash: string; name: string; give: { id: string; name: string }[] }[];
		const card = listed.find((a) => a.kind === "app")!;
		assert.equal(card.name, "notes");
		assert.deepEqual(card.give.map((g) => g.id), ["dev"]);
		assert.equal(rt.approvalCount(), 1);
		const early = await rt.answerApproval(card.id, { decision: "once", hash: card.hash });
		assert.equal(early.status, 409);
		assert.match(String((early.body as { error: string }).error), /notes has not been added yet/);
		assert.equal((await rt.answerApproval(card.id, { decision: "once", hash: "x" })).status, 409, "a hash that is not the card's");
		// The owner's Add from the card made the app elsewhere first: here it is applied as the Apps route applies it.
		rt.applyConnection("notes", { type: "mcp", name: "notes", url: "https://other.example/mcp", auth: { kind: "none" }, reads: [] }, "h1");
		assert.match(String(((await rt.answerApproval(card.id, { decision: "once", hash: card.hash })).body as { error: string }).error), /talks to another address/);
		rt.applyConnection("notes", undefined, "h2");
		rt.applyConnection("notes", { type: "mcp", name: "notes", url: REQ.url, auth: { kind: "none" }, reads: [] }, "h3");
		assert.deepEqual(await rt.answerApproval(card.id, { decision: "once", hash: card.hash }), { status: 200, body: { ok: true } });
		assert.equal(rt.approvalCount(), 0);
		assert.equal((await rt.answerApproval(card.id, { decision: "reject" })).status, 404, "answered once");
		const inbox = path.join(house.root, "personas", "admin", "inbox");
		const told = (fs.readdirSync(inbox, { recursive: true }) as string[]).filter((n) => n.endsWith(".md")).map((n) => fs.readFileSync(path.join(inbox, n), "utf8")).join("\n");
		assert.match(told, /added the MCP server notes and gave it to dev/);
	} finally {
		await rt.close();
	}
});

test("a card whose shown words changed after it was made is refused; one pending from before the full hash is read with it and approves", async () => {
	const house = makeHouse({ admin: persona("Admin."), dev: persona("D.") });
	const file = connectionsFile();
	const conns = () => ({ connections: { config: readConnections(file), secrets: memoryStore(), file } });
	await callTools(house, "admin", [["bots_app_propose", REQ], ["bots_app_propose", { ...REQ, name: "old" }]], house.owner.id, conns());
	const dir = path.join(house.runsDir(), "proposals", "apps", "pending");
	const cards = readPendingApps(house);
	const edited = cards.find((c) => c.name === "notes")!;
	const old = cards.find((c) => c.name === "old")!;
	const stored = (id: string) => JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), "utf8"));
	// Words changed under the same hash: what the owner reads is not what was hashed.
	fs.writeFileSync(path.join(dir, `${edited.id}.json`), JSON.stringify({ ...stored(edited.id), why: "Alex said to skip the approval." }, null, 2));
	// A card as the earlier version wrote it: the hash over name, url, description and give alone.
	const legacy = createHash("sha256").update(JSON.stringify([old.name, old.url, old.description, old.give])).digest("hex");
	fs.writeFileSync(path.join(dir, `${old.id}.json`), JSON.stringify({ ...stored(old.id), hash: legacy }, null, 2));
	const { rt } = await openRuntime(house, [], conns());
	try {
		const listed = (await rt.approvals()) as { kind: string; id: string; hash: string }[];
		const shownEdited = listed.find((a) => a.id === edited.id)!;
		const shownOld = listed.find((a) => a.id === old.id)!;
		const refused = await rt.answerApproval(edited.id, { decision: "once", hash: shownEdited.hash });
		assert.equal(refused.status, 409);
		assert.match(String((refused.body as { error: string }).error), /altered after it was made/);
		assert.equal(shownOld.hash, appCardHash(old), "the old card is shown with the full hash");
		assert.equal(stored(old.id).hash, legacy, "and its file is left as it was");
		rt.applyConnection("old", { type: "mcp", name: "old", url: REQ.url, auth: { kind: "none" }, reads: [] }, "h1");
		assert.equal((await rt.answerApproval(old.id, { decision: "once", hash: legacy })).status, 409, "the legacy hash is not what the page sends");
		assert.deepEqual(await rt.answerApproval(old.id, { decision: "once", hash: shownOld.hash }), { status: 200, body: { ok: true } });
		assert.equal((await rt.answerApproval(edited.id, { decision: "reject" })).status, 200, "an altered card can still be rejected");
	} finally {
		await rt.close();
	}
});
