// The kinds of card behind one shape (src/cards.ts): the runtime lists, counts and answers every kind the same way, so a kind
// cannot be left out of one of them, and the decision line of an answer names the persona the card is listed under.
import assert from "node:assert/strict";
import { test } from "node:test";
import { countCards, kindOf, listCards, type CardKind } from "../src/cards.ts";
import { runDecisions } from "../src/decisions.ts";
import { askPort, newPortCardId } from "../src/port-card.ts";
import { localDate } from "../src/records.ts";
import { makeHouse, openRuntime, persona } from "./helpers.ts";

type Card = { id: string; persona: string; run: string; first?: boolean; bad?: boolean };
const kind = (name: string, cards: Card[], extra: Partial<CardKind<Card>> = {}): CardKind<Card> => ({
	kind: name,
	id: new RegExp(`^${name}_`),
	pending: () => cards,
	json: (c) => ({ kind: name, id: c.id }),
	who: (c) => {
		if (c.bad) throw new Error("unreadable");
		return { persona: c.persona, run: c.run };
	},
	first: (c) => c.first === true,
	answer: () => ({ status: 200, body: { ok: true } }),
	...extra,
});

test("the list puts first the cards a run waits on, then each kind in order, and leaves out a card it cannot read with a WARN", () => {
	const logs: string[] = [];
	const a = kind("a", [{ id: "a_1", persona: "p", run: "r1" }, { id: "a_2", persona: "q", run: "r2", first: true }]);
	const b = kind("b", [{ id: "b_1", persona: "p", run: "", bad: true }, { id: "b_2", persona: "p", run: "r3" }], { count: () => 7 });
	const listed = listCards([a, b], (l) => logs.push(l));
	assert.deepEqual(listed.map((l) => [l.card.id, l.kind.kind, l.persona, l.run]), [["a_2", "a", "q", "r2"], ["a_1", "a", "p", "r1"], ["b_2", "b", "p", "r3"]]);
	assert.deepEqual(logs, ["WARN b card b_1 cannot be listed: unreadable"]);
	assert.equal(countCards([a, b]), 2 + 7, "a kind's own count wins over its list");
	assert.equal(kindOf([a, b], "b_9")?.kind, "b");
	assert.equal(kindOf([a, b], "c_1"), undefined);
});

test("every kind the runtime answers has its own name and ids no other kind claims", async () => {
	const { rt } = await openRuntime(makeHouse({ kb: persona("KB.") }));
	try {
		const kinds = (rt as unknown as { cardKinds(): CardKind[] }).cardKinds();
		assert.deepEqual(kinds.map((k) => k.kind), ["script", "persona", "mcp", "browser", "about", "app", "settings", "git", "port", "limit", "note", "save"]);
		const sample = { script: "script", persona: "prop", mcp: "mcp", browser: "browser", about: "about", app: "app", settings: "set", git: "git", port: "port", limit: "limit", note: "note", save: "save" } as Record<string, string>;
		for (const k of kinds) assert.deepEqual(kinds.filter((o) => o.id.test(`${sample[k.kind]}_01ARZ3NDEKTSV4RRFFQ69G5FAV`)).map((o) => o.kind), [k.kind]);
		assert.deepEqual(await rt.answerApproval("nope_01ARZ3NDEKTSV4RRFFQ69G5FAV", { decision: "reject" }), { status: 404, body: { error: "no pending approval nope_01ARZ3NDEKTSV4RRFFQ69G5FAV" } });
		assert.equal((await rt.answerApproval("port_01ARZ3NDEKTSV4RRFFQ69G5FAV", { decision: "maybe" })).status, 400);
	} finally {
		await rt.close();
	}
});

test("a port card counts as waiting, and its answer's decision line names the persona that asked and its run", async () => {
	const house = makeHouse({ kb: persona("KB.") });
	const { rt } = await openRuntime(house);
	try {
		const fixed = newPortCardId(Date.now());
		assert.match(askPort({ house, now: Date.now, log: () => {} }, fixed, "kb", "run1", 3000, "the preview of the app"), /^Asked as card/);
		assert.equal(rt.approvalCount(), 1);
		assert.deepEqual(rt.waiting(), [{ id: fixed.id, kind: "port", persona: "kb" }]);
		assert.equal((await rt.answerApproval(fixed.id, { decision: "reject" })).status, 200);
		assert.equal(rt.approvalCount(), 0);
		const line = runDecisions(house, "run1", localDate(Date.now())).find((d) => d.kind === "answered");
		assert.deepEqual([line?.persona, line?.op, line?.outcome, line?.card], ["kb", "port card", "rejected", fixed.id]);
	} finally {
		await rt.close();
	}
});
