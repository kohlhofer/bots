// Admission: the one set of rules the sweep and a run's start share for a paused or muted persona (src/admission.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { admit, selectBatch } from "../src/admission.ts";
import type { Message, Meta } from "../src/house.ts";

const OWNER = "owner";
let n = 0;
const msg = (from: string, extra: Partial<Meta> = {}): Message => {
	const id = extra.id ?? `01ADM${String(++n).padStart(21, "0")}`;
	return { meta: { id, from, to: "ops", thread: id, hop: 0, created: new Date().toISOString(), ...extra }, body: "", path: `/x/${id}.md` };
};
const ownerMsg = () => msg(OWNER);
const agentMsg = () => msg("chief");
const schedule = () => msg("bots", { kind: "schedule" });
const cardResult = () => msg("bots", { kind: "mcp-result" });
const surface = () => msg("bots", { kind: "ui-action", ui: { surface: "s", title: "t" } as never });
const spoken = (agent?: string) => msg("bots", { kind: "voice", voice: { session: "v", asked: "hi", ...(agent ? { agent } : {}) } });
const ids = (ms: Message[]) => ms.map((m) => m.meta.id);
const free = { owner: OWNER, paused: false, muted: false };

test("admit: free, everything; paused, what the owner sent or acted on; muted, only his own (an agent's spoken request is not)", () => {
	const all = [agentMsg(), schedule(), ownerMsg(), cardResult(), spoken("claude"), spoken()];
	assert.deepEqual(ids(admit(all, free)), ids(all));
	assert.deepEqual(ids(admit(all, { ...free, paused: true })), ids(all.slice(2)));
	assert.deepEqual(ids(admit(all, { ...free, muted: true })), ids([all[2], all[3], all[5]]));
	assert.deepEqual(ids(admit(all, { ...free, paused: true, muted: true })), ids([all[2], all[3], all[5]]), "both: the narrower, the mute");
	assert.deepEqual(admit([agentMsg(), schedule()], { ...free, paused: true }), [], "nothing of the owner's: nothing starts");
});

test("admit: a relay of kind relay is held as one of kind voice: a paused persona takes it, a muted one does not", () => {
	const relay = msg("bots", { kind: "relay", voice: { session: "v", asked: "hi", agent: "claude" } });
	assert.deepEqual(ids(admit([relay, agentMsg()], { ...free, paused: true })), ids([relay]));
	assert.deepEqual(admit([relay], { ...free, muted: true }), [], "an agent's request, as spoken(\"claude\") is");
});

test("selectBatch: a surface's answer or a spoken request is taken alone, a goal's message alone, else the held cut at max in id order", () => {
	const a = agentMsg();
	const o = ownerMsg();
	const ui = surface();
	const both = selectBatch([a, o, ui], { ...free, max: 10 });
	assert.deepEqual(ids(both.batch), [ui.meta.id]);
	assert.equal(both.waiting, 2);
	const v = spoken();
	assert.deepEqual(ids(selectBatch([a, v, o], { ...free, max: 10 }).batch), [v.meta.id]);
	assert.deepEqual(ids(selectBatch([a, ui, o], { ...free, max: 10, goal: o }).batch), [o.meta.id], "a goal's first round goes before an answer");
	const plain = selectBatch([a, o], { ...free, max: 10 });
	assert.deepEqual(ids(plain.batch), [a.meta.id, o.meta.id], "id order");
	assert.deepEqual(ids(selectBatch([a, o], { ...free, paused: true, max: 10 }).batch), [o.meta.id]);
});

test("selectBatch: a cut at max keeps what he acted on and his own first; a mute's leftovers are not counted as waiting, a pause's are", () => {
	const early = [agentMsg(), agentMsg(), agentMsg()];
	const o = ownerMsg();
	const r = cardResult();
	const cut = selectBatch([...early, o, r], { ...free, max: 2 });
	assert.deepEqual(ids(cut.batch), [o.meta.id, r.meta.id], "raised first, then the batch in id order");
	assert.equal(cut.waiting, 3);
	const muted = selectBatch([...early, o], { ...free, muted: true, max: 10 });
	assert.deepEqual(ids(muted.batch), [o.meta.id]);
	assert.equal(muted.waiting, 0);
	const paused = selectBatch([...early, o], { ...free, paused: true, max: 10 });
	assert.deepEqual(ids(paused.batch), [o.meta.id]);
	assert.equal(paused.waiting, 3);
	const agentVoice = spoken("claude");
	assert.deepEqual(ids(selectBatch([agentVoice, o], { ...free, muted: true, max: 10 }).batch), [o.meta.id], "muted: an agent's spoken request is neither taken alone nor at all");
});
