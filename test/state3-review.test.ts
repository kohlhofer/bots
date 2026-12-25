// What the second review found: one kind of card that keeps failing must not starve the kinds reconciled after it, a
// schedule pass that throws must not stop the sweep, and a persona folder that is a link to a volume away for now is
// still the house's (its goal and its approved Continue wait; they do not end as "gone").
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { House } from "../src/house.ts";
import { makeHouse, openRuntime, persona } from "./helpers.ts";

type Any = any; // private members of the runtime, reached directly

test("a kind of card whose reconcile throws logs one ERROR and the kinds after it are still reconciled", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const { rt, logs } = await openRuntime(house);
	const rtx = rt as Any;
	const calls: string[] = [];
	rtx.mcpCards.reconcile = () => {
		calls.push("cards");
		throw new Error("cards broke");
	};
	rtx.scriptCards.reconcile = () => void calls.push("script");
	rtx.reconcileLimits = () => void calls.push("limits");
	const before = logs.length;
	await rtx.reconcile();
	assert.deepEqual(calls, ["cards", "script", "limits"]);
	assert.equal(logs.slice(before).filter((l) => l.includes("ERROR reconcile cards") && l.includes("cards broke")).length, 1, logs.join("\n"));
	await rt.close();
});

test("a schedule pass that throws does not stop the sweep from reading the inboxes", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const { rt, logs } = await openRuntime(house);
	const rtx = rt as Any;
	rtx.schedules.pass = () => {
		throw new Error("schedule broke");
	};
	let board = 0;
	const sweep = rtx.houses.sweep.bind(rtx.houses);
	rtx.houses.sweep = (f: unknown) => (board++, sweep(f));
	rtx.sweep();
	assert.equal(board, 1, "the sweep went on past the schedule pass");
	assert.ok(logs.some((l) => l.includes("ERROR schedule pass") && l.includes("schedule broke")), logs.join("\n"));
	await rt.close();
});

test("a persona folder that is a link to somewhere away for now is still there; a folder that is gone is not", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const h = new House(house.root);
	assert.equal(h.isThere("ops"), true);
	fs.symlinkSync(path.join(house.root, "not-mounted"), path.join(house.root, "personas", "away"));
	assert.equal(h.isPersona("away"), false, "persona.md cannot be read through the link");
	assert.equal(h.isThere("away"), true, "but the folder is the house's and comes back with the volume");
	assert.equal(h.isThere("never"), false);
	fs.rmSync(path.join(house.root, "personas", "ops"), { recursive: true });
	assert.equal(h.isThere("ops"), false);
});

test("a proposal record from before deletes existed (no action) is read as a write, never as a delete", async () => {
	const { readProposal } = await import("../src/proposal.ts");
	const house = makeHouse({ ops: persona("Ops.") });
	const dir = path.join(house.root, "runs", "proposals", "done");
	fs.mkdirSync(dir, { recursive: true });
	const old = { id: "prop_OLD", from: "admin", run: "r1", session: "s", requested_by: [], target: "ops", content: "x", reason: "why", base: null, hash: "h", warnings: [], asked_at: "2026-01-01T00:00:00+00:00", decision: "approved" };
	fs.writeFileSync(path.join(dir, "prop_OLD.json"), JSON.stringify(old));
	const found = readProposal(new House(house.root), "prop_OLD") as Any;
	assert.equal(found?.p?.action, "write", JSON.stringify(found));
});
