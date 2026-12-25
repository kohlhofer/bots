// Model health for a model other than the default (src/model-health.ts): a refusal of the account (402) is one outage while it keeps coming
// back at each half-hour re-check, as the default's is, and its "answers again" notice waits for a run on it that succeeded.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Failure } from "../src/failure.ts";
import { ModelHealth } from "../src/model-health.ts";
import { makeHouse, persona } from "./helpers.ts";

function rig(probe: () => string | undefined) {
	const house = makeHouse({ a: persona("A."), b: persona("B.", "  model: big\n") });
	const t = { now: Date.parse("2026-12-01T10:00:00Z") };
	const notices: string[] = [];
	const h = new ModelHealth({
		house,
		log: () => {},
		now: () => t.now,
		notice: (_text, id) => void notices.push(id.replace(/-[0-9a-z]{26}$/i, "")),
		settled: () => false,
		name: (id) => id.toUpperCase(),
		emit: () => {},
		kick: () => {},
		closing: () => false,
		probeOther: async () => probe(),
		noModel: false,
		defaultName: "small",
		names: () => ["small", "big"],
		personas: () => [{ id: "a" }, { id: "b", model: "big" }],
		modelOfKey: (k) => (k === "b" ? "big" : "small"),
		keyNow: () => "sk-same-key-1",
	});
	return { h, t, notices };
}

const REFUSED: Failure = { class: "infra", cause: "refused", status: 402 };

test("another model's long 402 is one down notice, not a pair every half hour; the up notice waits for a run that succeeded", async () => {
	const { h, t, notices } = rig(() => undefined);
	h.start();
	await h.probeNow();
	assert.equal(h.otherDown("b"), undefined);
	h.runEnded("big", "sk-same-key-1", REFUSED, false, "failed", t.now);
	assert.equal(h.otherDown("b"), "big");
	assert.deepEqual(notices, ["model-down-big"]);
	for (let i = 0; i < 3; i++) {
		// Half an hour on, the re-check lets the next run go; it is refused again.
		t.now += 31 * 60_000;
		await h.probeNow();
		assert.equal(h.otherDown("b"), undefined, "the hold lifted for the re-check");
		h.runEnded("big", "sk-same-key-1", REFUSED, false, "failed", t.now);
	}
	assert.deepEqual(notices, ["model-down-big"], "no new pair at each re-check");
	t.now += 31 * 60_000;
	await h.probeNow();
	h.runEnded("big", "sk-same-key-1", undefined, true, "succeeded", t.now);
	assert.deepEqual(notices, ["model-down-big", "model-up-big"]);
	h.stop();
});

test("after a refusal's outage was lifted by the re-check, another cause is a new outage with its own notices", async () => {
	let why: string | undefined;
	const { h, t, notices } = rig(() => why);
	h.start();
	await h.probeNow();
	h.runEnded("big", "sk-same-key-1", REFUSED, false, "failed", t.now);
	t.now += 31 * 60_000;
	await h.probeNow();
	why = "the model's server is unreachable: ECONNREFUSED";
	await h.probeNow();
	assert.equal(notices.length, 2);
	assert.deepEqual(notices, ["model-down-big", "model-down-big"]);
	why = undefined;
	await h.probeNow();
	assert.deepEqual(notices, ["model-down-big", "model-down-big", "model-up-big"], "an unreachable model's outage ends when it answers");
	h.stop();
});
