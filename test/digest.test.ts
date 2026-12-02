// The house digest (plugins/digest): its config, its text, and the runtime sending it once its cron has fired, from HouseEnv.runs (API 8).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DEFAULT_AT, digestText, parseDigest } from "../plugins/digest/index.ts";
import type { PluginPersona, PluginRunRecord } from "../src/plugin-api.ts";
import { loadPlugins } from "../src/plugin.ts";
import { pluginRuns } from "../src/records.ts";
import { callTools, delivered, makeHouse, openRuntime, persona, until } from "./helpers.ts";

const NOW = Date.parse("2026-12-06T18:00:00Z");
const p = (id: string, name = id, schedules: string[] = []): PluginPersona => ({ id, name, tools: [], broken: false, admin: false, schedules });
const r = (persona: string, daysAgo: number, o: Partial<PluginRunRecord> = {}): PluginRunRecord => ({ id: `R${persona}${daysAgo}${o.status ?? ""}`, persona, worker: false, triggers: ["message"], status: "succeeded", started: new Date(NOW - daysAgo * 86_400_000).toISOString(), outcome: null, compactions: 0, contextStopped: false, ...o });

test("digest: block turns it on with defaults; a bad field is refused by name", () => {
	assert.deepEqual(parseDigest({}, { file: "b.yaml" }), { at: DEFAULT_AT, staleDays: 7 });
	assert.deepEqual(parseDigest({ at: "0 9 * * 1", stale_days: 3 }, { file: "b.yaml" }), { at: "0 9 * * 1", staleDays: 3 });
	assert.throws(() => parseDigest({ when: "x" }, { file: "b.yaml" }), /digest\.when is not a field/);
	assert.throws(() => parseDigest({ at: "every sunday" }, { file: "b.yaml" }), /digest\.at is not a cron expression/);
	assert.throws(() => parseDigest({ stale_days: 0 }, { file: "b.yaml" }), /digest\.stale_days must be a whole number from 1 to 60/);
	assert.throws(() => parseDigest(null, { file: "b.yaml" }), /digest must be a block/);
});

test("the text: each persona's week, quiet ones on one line, and schedules that stopped firing", () => {
	const text = digestText(
		[p("web", "Webmaster", ["0 7 * * *"]), p("ops", "Ops", ["0 6 * * *"]), p("idle")],
		[
			r("web", 1),
			r("web", 2, { status: "failed" }),
			r("web", 3, { status: "stopped", contextStopped: true }),
			r("web", 3, { triggers: ["upkeep"], compactions: 1 }),
			r("web", 4, { worker: true }),
			r("web", 9, { triggers: ["cron"] }),
			r("ops", 2, { triggers: ["cron"] }),
			r("web", 8),
		],
		NOW,
		7,
	);
	assert.equal(
		text,
		[
			"The week in the house, Nov 29 to Dec 6.",
			"",
			"- Ops (ops): 1 run: 1 ok.",
			"- Webmaster (web): 3 runs: 1 ok, 1 failed, 1 stopped; 1 worker; summarized 1 time; context full in 1 run.",
			"- No runs: idle.",
			"",
			"Schedules that have not fired in 7 days:",
			"- Webmaster (web): 0 7 * * *",
		].join("\n"),
	);
});

test("HouseEnv.runs reads the records of runs started from a time on", async () => {
	const house = makeHouse({ web: persona("Web.") });
	const before = Date.now() - 1000;
	await callTools(house, "web", [["list_files", {}]]);
	const runs = pluginRuns(house.runsDir(), before, Date.now());
	assert.equal(runs.length, 1);
	assert.deepEqual({ ...runs[0], id: "", started: "" }, { id: "", persona: "web", worker: false, triggers: ["alex"], status: "succeeded", started: "", outcome: "succeeded", compactions: 0, contextStopped: false });
	assert.deepEqual(pluginRuns(house.runsDir(), Date.now() + 1000, Date.now()), [], "none from a later time");
});

test("the runtime sends the digest to the owner once its cron has fired since the last one, and notes the time on a first start", async () => {
	const house = makeHouse({ web: persona("Web.", "  schedule: [\"0 7 * * *\"]\n") }, "digest: {at: \"* * * * *\"}\n");
	const dir = path.join(house.runsDir(), "digest");
	const start = async () => {
		const { rt } = await openRuntime(house, [], { plugins: await loadPlugins([path.join(import.meta.dirname, "..", "plugins", "digest")], house.root) });
		rt.start();
		return rt;
	};
	let rt = await start();
	await until(() => fs.existsSync(path.join(dir, "state.json")), 10_000, "the first sweep");
	await rt.close();
	assert.equal(delivered(house, house.owner.id).filter((m) => String(m.meta.id).startsWith("digest-")).length, 0, "a first start sends nothing");
	fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ last: Date.now() - 10 * 60_000 }));
	rt = await start();
	await until(() => delivered(house, house.owner.id).some((m) => String(m.meta.id).startsWith("digest-")), 10_000, "the digest");
	await rt.close();
	const sent = delivered(house, house.owner.id).filter((m) => String(m.meta.id).startsWith("digest-"));
	assert.equal(sent.length, 1);
	assert.equal(sent[0].meta.kind, "notice");
	assert.match(sent[0].body, /^The week in the house, /);
	assert.match(sent[0].body, /Schedules that have not fired in 7 days:\n- web: 0 7 \* \* \*/);
});
