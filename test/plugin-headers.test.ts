// A plugin's old headers (Plugin.headers, API 16): a message written before its feature was a plugin's is read as the plugin's message, on
// every read and with nothing rewritten. The tasks plugin reads the `task` header of a dispatch or review request from before it was a plugin,
// and the core reads it so while the plugin is off too: such a message counts as its authors', never as the house's.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runOrigin } from "../src/gate.ts";
import { parse, readHeaders, render, type Meta } from "../src/house.ts";
import { installPlugins, loadPlugins, pluginEnv } from "../src/plugin.ts";
import { ALEX, makeHouse, openRuntime, persona } from "./helpers.ts";

const at = "2026-11-13T10:00:00.000Z";
const old = (kind: string, task: unknown, extra: Record<string, unknown> = {}) =>
	render({ id: "task-A-1", from: "bots", to: "ops", thread: "task-A", hop: 0, created: at, kind, task, ...extra } as unknown as Meta, "Tidy\n\n  do it\n");

// First in this file: nothing has read the bundled plugins' headers in this process yet.
test("tasks off: an old dispatch and review request read as the plugin's messages, with their authors, once the house opens", async () => {
	const dispatch = old("task", { id: "A", attempt: 2, creator: "chief", assignee: "ops", commenters: [ALEX.id, "chief"] });
	const review = old("task-review", { id: "A", attempt: 1, creator: "chief", assignee: "ops", commenters: [ALEX.id] });
	assert.equal(parse(dispatch, "task-A-1", "ops").meta.plugin, undefined, "no reader before the house opens");
	const house = makeHouse({ ops: persona("Ops.") });
	const { rt } = await openRuntime(house, [], { plugins: [] });
	try {
		assert.equal(rt.plugins.active.length, 0, "the tasks plugin is off");
		const d = parse(dispatch, "task-A-1", "ops").meta;
		assert.equal(d.plugin, "tasks");
		assert.deepEqual(d.data, { id: "A", attempt: 2, creator: "chief", assignee: "ops", commenters: [ALEX.id, "chief"] });
		assert.deepEqual(d.authors, ["chief", ALEX.id], "a dispatch: the creator and the commenters, once each");
		assert.equal(d.owned, undefined);
		assert.equal((d as Record<string, unknown>).task, undefined, "the old header is not kept beside it");
		const r = parse(review, "task-A-r1", "ops").meta;
		assert.deepEqual(r.authors, ["chief", "ops"], "a review request: the creator and the assignee");
		assert.deepEqual(runOrigin([{ meta: d, body: "Tidy", path: "" }], [], ALEX).senders, ["chief", ALEX.id], "a card names the authors, not bots");
		const bare = parse(old("task", { id: "A", attempt: 1, creator: ALEX.id }), "task-A-1", "ops").meta;
		assert.deepEqual([bare.data, bare.authors], [{ id: "A", attempt: 1, creator: ALEX.id }, [ALEX.id]], "no assignee and no comments: none in its data");
		assert.equal(runOrigin([{ meta: bare, body: "Tidy", path: "" }], [], ALEX).from, ALEX.id);
	} finally {
		await rt.close();
	}
});

test("an old header reads as it is: of another kind, under a plugin header of its own, or a value that does not check", () => {
	const read = (text: string) => parse(text, "task-A-1", "ops").meta;
	assert.equal(read(old("message", { id: "A", attempt: 1, creator: "chief" })).plugin, undefined, "not one of the plugin's kinds");
	const own = read(old("task", { id: "A", attempt: 1, creator: "chief" }, { plugin: "other", data: { x: 1 } }));
	assert.deepEqual([own.plugin, own.data, own.authors], ["other", { x: 1 }, undefined], "a plugin header wins");
	for (const bad of [{ id: "A", creator: "chief" }, { id: "../A", attempt: 1, creator: "chief" }, { id: "A", attempt: 1 }, "A", null, ["A"]])
		assert.equal(read(old("task", bad)).plugin, undefined, JSON.stringify(bad));
	assert.equal(read(old("task", { id: "A", attempt: 1, creator: "not an id" })).plugin, undefined, "an author that is not an id: as it is");
});

test("a reader that throws or gives too much leaves the message as it is; one that checks gives the plugin's data", () => {
	readHeaders("probe", ["probe-job"], [
		{
			name: "probe_job",
			read: (v) => {
				if (v === "throw") throw new Error("no");
				if (v === "big") return { data: { pad: "x".repeat(5000) } };
				if (v === "nobody") return { data: { v } };
				return { data: { v }, authors: ["chief", "chief"] };
			},
		},
	]);
	const read = (v: string, kind = "probe-job") => parse(render({ id: "j", from: "bots", to: "ops", thread: "j", hop: 0, created: at, kind, probe_job: v } as unknown as Meta, "b"), "j", "ops").meta;
	assert.deepEqual([read("ok").plugin, read("ok").data, read("ok").authors], ["probe", { v: "ok" }, ["chief"]]);
	assert.equal(read("nobody").authors, undefined, "no authors: none on the message");
	assert.equal(read("throw").plugin, undefined);
	assert.equal(read("big").plugin, undefined);
	assert.equal(read("ok", "task").plugin, undefined, "another plugin's kind");
});

test("a plugin's headers are refused on a core header, without kinds, or when another plugin reads the same one", async () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-headers-"));
	const plug = (name: string, body: string) => {
		fs.mkdirSync(path.join(base, name));
		fs.writeFileSync(path.join(base, name, "index.js"), `export default { name: ${JSON.stringify(name)}, tools: () => [], ${body} };`);
		return path.join(base, name);
	};
	const house = makeHouse({});
	const loads = await loadPlugins(
		[
			plug("core", `kinds: ["c-job"], headers: [{ name: "from", read: () => undefined }]`),
			plug("kindless", `headers: [{ name: "k_old", read: () => undefined }]`),
			plug("first", `kinds: ["f-job"], headers: [{ name: "shared_old", read: () => undefined }]`),
			plug("second", `kinds: ["s-job"], headers: [{ name: "shared_old", read: () => undefined }]`),
		],
		house.root,
	);
	assert.match(loads[0].error!, /headers: from is a header the core reads/);
	assert.match(loads[1].error!, /it needs kinds/);
	const got = installPlugins(loads, pluginEnv(house, () => {}, Date.now), { names: new Set(), prefixes: [] });
	assert.equal(got.report[2].state, "loaded");
	assert.equal(got.report[3].state, "refused");
	assert.match(got.report[3].error!, /the header shared_old is read by first, listed earlier/);
});
