// The Apps page giving an MCP app to a persona or taking it away (src/app-grants.ts), on a house with no runtime: the rows, the
// confirmation, the write to bots.mcp and its ledger line, and the refusals that write nothing.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { grantEntries, grantRows, setGrant } from "../src/app-grants.ts";
import { connectionsOf } from "../src/connections.ts";
import { DEFAULT_LIMITS } from "../src/config.ts";
import { type House } from "../src/house.ts";
import { readToolChanges } from "../src/setup-log.ts";
import type { ToggleEnv } from "../src/tool-toggles.ts";
import { makeHouse, persona } from "./helpers.ts";

const connections = connectionsOf({ notes: { type: "mcp", url: "https://notes.example/mcp", auth: { kind: "none" }, reads: ["list"] } });
const envOf = (house: House, waiting = 0): ToggleEnv => ({
	house,
	mcpCheck: () => ({ servers: new Set(["notes", "cal"]), connections }),
	limits: DEFAULT_LIMITS,
	name: (id) => id,
	waiting: () => waiting,
	unavailable: () => undefined,
});
const extra = (logs: string[] = []) => ({ ulid: () => "01TEST", now: () => Date.parse("2026-11-24T12:00:00Z"), log: (l: string) => void logs.push(l), afterWrite: () => {} });
const fileOf = (house: House, id: string) => path.join(house.personaDir(id), "persona.md");
const isMcpApp = (n: string) => n === "notes";

test("grantEntries gives a server whole and takes every entry of it away", () => {
	assert.deepEqual(grantEntries(["cal", "notes/list"], "notes", true), ["cal", "notes"], "a partial grant becomes the whole server");
	assert.deepEqual(grantEntries(["cal", "notes", "notes/list"], "notes", false), ["cal"]);
	assert.deepEqual(grantEntries([], "notes", false), []);
});

test("giving an app: the row asks first, a confirmed change writes bots.mcp and a ledger line, and taking it away writes it back", () => {
	const house = makeHouse({ dev: persona("Dev.") });
	const env = envOf(house);
	const [row] = grantRows(env, "notes", ["admin", "dev"]);
	assert.equal(row.persona, "dev", "admin has no row");
	assert.equal(row.on, false);
	assert.equal(row.can, true);
	assert.equal(row.confirm, true);
	assert.match(row.warnings[0], /gives dev all of notes: 1 tool only reads, and every other tool asks you first/);
	assert.ok(row.hash);

	const unconfirmed = setGrant(env, "dev", { app: "notes", on: true, hash: row.hash! }, isMcpApp, extra());
	assert.equal(unconfirmed.status, 409);
	assert.match(String(unconfirmed.body.error), /needs your confirmation/);
	assert.doesNotMatch(fs.readFileSync(fileOf(house, "dev"), "utf8"), /mcp/, "nothing written before the confirmation");

	const logs: string[] = [];
	const gave = setGrant(env, "dev", { app: "notes", on: true, hash: row.hash!, confirm: true }, isMcpApp, extra(logs));
	assert.equal(gave.status, 200);
	assert.equal(gave.body.change, "tools_01TEST");
	assert.ok(logs.some((l) => /^EVENT apps dev \+notes/.test(l)));
	const after = grantRows(env, "notes", ["dev"])[0];
	assert.equal(after.on, true);
	assert.equal(after.hash, gave.body.hash);
	const [change] = readToolChanges(house);
	assert.deepEqual([change.tool, change.action, change.before, change.after, change.via], ["app:notes", "on", [], ["notes"], "apps"]);

	assert.equal(setGrant(env, "dev", { app: "notes", on: true, hash: "stale" }, isMcpApp, extra()).body.already, true, "giving what it holds is a no-op");
	const took = setGrant(env, "dev", { app: "notes", on: false, hash: after.hash! }, isMcpApp, extra());
	assert.equal(took.status, 200, "taking away needs no confirmation when nothing waits");
	assert.equal(grantRows(env, "notes", ["dev"])[0].on, false);
});

test("refusals write nothing: the admin, a bad body, a stale hash, a REST app, and cards that wait without a confirmation", () => {
	const house = makeHouse({ dev: persona("Dev.", "  mcp: [notes/list]\n") });
	const before = fs.readFileSync(fileOf(house, "dev"), "utf8");
	const env = envOf(house);
	const row = grantRows(env, "notes", ["dev"])[0];
	assert.deepEqual([row.on, row.partial], [false, true], "a single tool of it is a partial grant");
	assert.equal(setGrant(env, "admin", { app: "notes", on: true, hash: "x" }, isMcpApp, extra()).status, 403);
	assert.equal(setGrant(env, "dev", { app: "notes", on: "yes" }, isMcpApp, extra()).status, 400);
	assert.equal(setGrant(env, "dev", { app: "github", on: true, hash: row.hash! }, isMcpApp, extra()).status, 400);
	assert.equal(setGrant(env, "dev", { app: "notes", on: true, hash: "stale", confirm: true }, isMcpApp, extra()).status, 409);
	const waits = setGrant(envOf(house, 2), "dev", { app: "notes", on: false, hash: row.hash! }, isMcpApp, extra());
	assert.equal(waits.status, 409);
	assert.deepEqual(waits.body.notes, ["2 cards for dev waiting on Approvals will go stale and have to be asked for again"]);
	assert.equal(fs.readFileSync(fileOf(house, "dev"), "utf8"), before);
	assert.deepEqual(readToolChanges(house), []);
});
