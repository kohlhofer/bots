// bots_ui_choice and bots_ui_form: through a run on the faux provider, and called directly with a fake durable api for what only a replay shows.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { JsonObject } from "@earendil-works/pi-durable";
import { loadConfig } from "../src/config.ts";
import { ConvDoc } from "../src/docs.ts";
import type { House } from "../src/house.ts";
import { EXPIRE_MS, listSurfaces, readSurface, surfacePath, validate, writeSurface, type SurfaceFile } from "../src/surface.ts";
import { LEGACY_OWNER } from "../src/owner.ts";
import { guide as guideOf } from "../src/prompt.ts";
import { surfaceTools } from "../src/tools/surface.ts";
import { callTools, delivered, makeHouse, persona } from "./helpers.ts";

const CHOICE: [string, JsonObject] = ["bots_ui_choice", { question: "Which day works for the dentist?", options: ["Tuesday", "Wednesday", "Friday"] }];
const FORM: [string, JsonObject] = ["bots_ui_form", { title: "Dinner on Friday", fields: [{ label: "Where", type: "choice", options: ["Le Bistro", "Chez Paul"], required: true }, { label: "Party size", type: "number" }], submit: "Book it" }];
const surfaces = (h: House, who = "chief") => listSurfaces(h, who);
const shown = (h: House) => delivered(h, h.owner.id).filter((m) => m.meta.surface !== undefined);

test("a persona's call shows a question: the result, one stored surface, and one message to the owner that carries it with its fallback", async () => {
	const house = makeHouse({ chief: persona("Chief.") });
	const [r] = await callTools(house, "chief", [CHOICE]);
	assert.equal(r.isError, false);
	const [f] = surfaces(house);
	assert.ok(f, "a surface was stored");
	assert.match(r.text, new RegExp(`^Shown ${f.id} to alex as a question with buttons \\(message ${f.message}, thread ${f.thread}\\)\\. The answer comes back as a ui-action message in a later run\\. End your turn unless you have more to do\\.$`));
	assert.deepEqual([f.v, f.rev, f.state, f.kind, f.persona], [1, 1, "open", "choice", "chief"]);
	assert.equal(f.origin.trusted, true, "the owner started the run");
	assert.deepEqual([f.origin.tainted, f.origin.browsed, f.origin.by], [false, false, undefined]);
	assert.ok(typeof f.run === "string" && f.run.length > 10);
	assert.equal(Date.parse(f.expires) - Date.parse(f.created), EXPIRE_MS);
	assert.equal(f.title, "Which day works for the dentist?");
	assert.deepEqual(validate(f.a2ui), []);
	const [m] = shown(house);
	assert.equal(m.meta.id, f.message);
	assert.deepEqual([m.meta.from, m.meta.to, m.meta.kind, m.meta.surface, m.meta.thread], ["chief", "alex", "question", f.id, f.thread]);
	assert.equal(m.body, f.fallback + "\n");
	assert.match(m.body, /^Which day works for the dentist\?\n\nAnswers: Tuesday · Wednesday · Friday\n\n\(A question with buttons in chief's chat on the bots page\./);
	assert.equal(fs.existsSync(surfacePath(house, "chief", f.id)), true);
});

test("a persona's call shows a form, and the owner's name is the house's, never a literal", async () => {
	for (const legacy of [true, false]) {
		const house = makeHouse({ chief: persona("Chief.") }, legacy ? "" : "owner:\n  name: Sam\n", { legacy });
		const [r] = await callTools(house, "chief", [FORM]);
		assert.match(r.text, new RegExp(`^Shown s_[0-9A-Z]{26} to ${house.owner.id} as a form \\(message `), r.text);
		const [f] = surfaces(house);
		assert.equal(f.kind, "form");
		assert.equal(f.title, "Dinner on Friday");
		assert.match(f.fallback, /^\*\*Dinner on Friday\*\*\n\n- Where \(choice: Le Bistro \/ Chez Paul, required\)\n- Party size \(number\)\n\n\(A form in chief's chat/);
		assert.equal(shown(house)[0].meta.to, house.owner.id);
	}
});

test("the admin can show a question too, and the surface is the admin's own", async () => {
	const house = makeHouse({ admin: persona("Admin."), chief: persona("Chief.") });
	const [r] = await callTools(house, "admin", [CHOICE]);
	assert.equal(r.isError, false, r.text);
	assert.match(r.text, /^Shown s_/);
	assert.equal(surfaces(house, "admin").length, 1);
	assert.equal(surfaces(house, "chief").length, 0);
	assert.equal(shown(house)[0].meta.from, "admin");
});

test("a refusal says where and why in the validator's words, and writes nothing", async () => {
	const house = makeHouse({ chief: persona("Chief.") });
	const call = async (name: string, args: JsonObject) => (await callTools(house, "chief", [[name, args]]))[0];
	const cases: [string, JsonObject, RegExp][] = [
		["bots_ui_choice", { question: "q", options: ["only"] }, /^Not shown: VALIDATION_FAILED at \/options: a question's options needs 2 to 8 entries\. Fix it and call again\.$/],
		["bots_ui_choice", { question: "q", options: ["a", "b", "a"] }, /at \/options\/2: .*repeat/],
		["bots_ui_choice", { question: "see https://example.com", options: ["a", "b"] }, /at \/question: .*web address/],
		["bots_ui_choice", { question: "Your bank password?", options: ["a", "b"] }, /at \/question: "password" reads as a request for a secret, and bots never asks Alex for a password, key, code or card number.*Reword the question without that word\. Fix it and call again\./],
		["bots_ui_choice", { question: "q", options: ["Yes", "Approve"] }, /at \/options\/1: "Approve" is a word on bots's own approval cards/],
		["bots_ui_form", { title: "t", fields: [{ label: "Your PIN", type: "text" }], submit: "Go" }, /at \/fields\/0\/label: "pin" reads as a request for a secret/],
		["bots_ui_form", { title: "t", fields: [{ label: "A", type: "text" }], submit: "Allow once" }, /at \/submit: "Allow once" is a word on bots's own approval cards/],
		["bots_ui_form", { title: "t", fields: [{ label: "A", type: "choice", options: ["x"] }], submit: "Go" }, /at \/fields\/0\/options: .*2 to 8/],
		["bots_ui_form", { title: "t", fields: [], submit: "Go" }, /at \/fields: a form needs 1 to 12 fields/],
	];
	for (const [name, args, re] of cases) assert.match((await call(name, args)).text, re, JSON.stringify(args));
	assert.equal(surfaces(house).length, 0);
	assert.equal(shown(house).length, 0);
	// An argument the closed schema does not have, or a type outside the four, fails before the tool runs, as the model is told.
	const extra = await call("bots_ui_form", { title: "t", fields: [{ label: "A", type: "text", value: "prefilled" }], submit: "Go" });
	assert.equal(extra.isError, true);
	assert.equal((await call("bots_ui_form", { title: "t", fields: [{ label: "A", type: "longtext" }], submit: "Go" })).isError, true);
	assert.equal(surfaces(house).length, 0);
});

test("one surface for each run: the second call in a round is refused, and says to wait", async () => {
	const house = makeHouse({ chief: persona("Chief.") });
	const [a, b] = await callTools(house, "chief", [CHOICE, FORM]);
	assert.match(a.text, /^Shown /);
	assert.equal(b.text, "Not shown: one question or form for each run, and you showed one in this run. Wait for Alex's answer, which comes in a later run.");
	assert.equal(surfaces(house).length, 1);
	assert.equal(shown(house).length, 1);
});

// ---- direct: what only a replay shows ----

function direct(house: House, over: { who?: string; kind?: string; run?: Record<string, unknown> } = {}) {
	const who = over.who ?? "chief";
	const config = loadConfig(house.root, {});
	const personas = () => ({ personas: new Map([["chief", { name: "Chief" }]]) as never, errors: new Map() });
	const tools = surfaceTools({ house, config, personas, log: () => {}, now: Date.now } as never);
	const store = new Map<string, unknown>();
	const run = { runId: "RUN1", hop: 0, trusted: true, replyThreads: {}, ...(over.run ?? {}) };
	const api = {
		conversationId: 1,
		snapshot: async (doc: unknown) => (doc === ConvDoc ? (over.kind === "worker" ? { kind: "worker", worker: "w1", parent: who } : { kind: "persona", persona: who }) : { current: run }),
		memo: async (name: string, ...rest: unknown[]) => {
			if (rest.length === 2 && !store.has(name)) store.set(name, rest[0]);
			return store.get(name);
		},
	};
	const call = async (name: "choice" | "form", args: Record<string, unknown>, fresh = true) => {
		if (fresh) store.clear();
		return (await (tools[name].execute as (a: unknown, b: unknown, c: unknown) => Promise<{ output: { text: string }[] }>)(args, api, {})).output[0].text;
	};
	return { call, store };
}
const choiceArgs = CHOICE[1] as Record<string, unknown>;
const formArgs = FORM[1] as Record<string, unknown>;

test("a worker is refused, whatever it passes", async () => {
	const house = makeHouse({ chief: persona("Chief.") });
	assert.equal(await direct(house, { kind: "worker" }).call("choice", choiceArgs), "Not shown: workers cannot ask anyone; write your report instead.");
	assert.equal(surfaces(house).length, 0);
});

test("a rerun with the memo kept writes one surface and one message, and answers the same", async () => {
	const house = makeHouse({ chief: persona("Chief.") });
	const { call } = direct(house);
	const first = await call("choice", choiceArgs);
	assert.equal(await call("choice", choiceArgs, false), first);
	assert.equal(surfaces(house).length, 1);
	assert.equal(shown(house).length, 1);
});

test("a crash between the two writes: the replay finds the surface and writes only the message, under the same id; a crash before both writes both once", async () => {
	const house = makeHouse({ chief: persona("Chief.") });
	const { call } = direct(house);
	const first = await call("choice", choiceArgs);
	const [f] = surfaces(house);
	// The message is gone (the crash came after the surface and before the message).
	fs.rmSync(path.join(house.inbox("alex"), `${f.message}.md`));
	assert.equal(shown(house).length, 0);
	assert.equal(await call("choice", choiceArgs, false), first);
	assert.equal(surfaces(house).length, 1, "no second surface");
	assert.equal(shown(house).length, 1);
	assert.equal(shown(house)[0].meta.id, f.message, "the same message id");
	assert.equal(readSurface(house, "chief", f.id)!.message, f.message);
	// Both gone, the memo kept: the replay writes both again, once, under the same ids.
	fs.rmSync(path.join(house.inbox("alex"), `${f.message}.md`));
	fs.rmSync(surfacePath(house, "chief", f.id));
	assert.equal(await call("choice", choiceArgs, false), first);
	assert.equal(surfaces(house).length, 1);
	assert.equal(shown(house).length, 1);
	assert.equal(surfaces(house)[0].id, f.id);
});

const SEEDED = Date.now();
function seedOpen(house: House, n: number, run = "OTHER") {
	const base = surfaces(house)[0] ?? undefined;
	void base;
	for (let i = 0; i < n; i++) {
		const sid = `s_01JDZK8Q2M00000000000000${String(i + 1).padStart(2, "0")}`;
		const message = `01JDZK8Q2N00000000000000${String(i + 1).padStart(2, "0")}`;
		// One instant for all of them: a newer surface closes an older one, so only ties are open together (the cap is a backstop for that).
		const created = new Date(SEEDED).toISOString();
		const f: SurfaceFile = { v: 1, id: sid, persona: "chief", kind: "choice", run: `${run}${i}`, created, updated: created, rev: 1, title: "t", message, thread: message, origin: { trusted: true, tainted: false, browsed: false }, state: "open", expires: new Date(Date.now() + EXPIRE_MS).toISOString(), a2ui: undefined as never, fallback: "x", actions: [] };
		f.a2ui = JSON.parse(JSON.stringify(readyMessage(sid)));
		writeSurface(house, f);
		house.write({ id: message, from: "chief", to: "alex", thread: message, hop: 1, created, kind: "question", surface: sid }, "x");
	}
}
const readyMessage = (sid: string) => ({ version: "1.0", createSurface: { surfaceId: sid, catalogId: "bots:house@1", components: [{ id: "root", component: "Column", children: ["q", "o"] }, { id: "q", component: "Text", text: "q" }, { id: "o", component: "Row", children: ["b1"] }, { id: "b1", component: "Button", variant: "default", child: "b1_t", action: { event: { name: "choose" } } }, { id: "b1_t", component: "Text", text: "yes" }], dataModel: {} } });

test("three open surfaces are the most: the fourth is refused and says to wait, an answered one makes room, and the verdict is memoized across a replay", async () => {
	const house = makeHouse({ chief: persona("Chief.") });
	seedOpen(house, 3);
	const { call } = direct(house);
	const refusal = "Not shown: 3 of your questions and forms wait for Alex's answer. Wait for those, or write with bots_send.";
	assert.equal(await call("choice", choiceArgs), refusal);
	assert.equal(surfaces(house).length, 3);
	// The verdict was committed: one that makes room afterwards does not change what a replay of this call answers.
	const first = surfaces(house)[0];
	writeSurface(house, { ...first, state: "answered", rev: 2, actions: [{ at: first.created, component: "b1", pressed: "yes", values: {}, message: "ui-x" }] });
	assert.equal(await call("choice", choiceArgs, false), refusal, "memoized");
	// A fresh call now has room, and a replay of it is not refused by its own file.
	const ok = await call("choice", choiceArgs);
	assert.match(ok, /^Shown s_/);
	assert.equal(await call("choice", choiceArgs, false), ok);
	assert.equal(surfaces(house).length, 4);
	// And an expired or closed one does not count: the three seeded are open, then the owner writes in one's thread.
	const h2 = makeHouse({ chief: persona("Chief.") });
	seedOpen(h2, 3);
	const closed = surfaces(h2)[0];
	h2.write({ id: "01JDZK8Q2Z0000000000000099", from: "alex", to: "chief", thread: "a-thread-of-its-own", hop: 0, created: new Date().toISOString(), kind: "message" }, "never mind");
	assert.match(await direct(h2).call("form", formArgs), /^Shown s_/, "closed by his reply in another thread, so room for one more");
});

test("the run's marks are stamped on the surface once, from the run as it was: browsed, tainted, and who started it when it was not the owner alone", async () => {
	const stamp = async (run: Record<string, unknown>) => {
		const house = makeHouse({ chief: persona("Chief.") });
		await direct(house, { run }).call("choice", choiceArgs);
		return surfaces(house)[0].origin;
	};
	assert.deepEqual(await stamp({ trusted: true }), { trusted: true, tainted: false, browsed: false });
	assert.deepEqual(await stamp({ trusted: false, browsed: true, tainted: true, origin: { from: "ops", hop: 1, quote: "x" } }), { trusted: false, tainted: true, browsed: true, by: "ops" });
	assert.deepEqual(await stamp({ trusted: false, tainted: true, origin: { from: "ops", hop: 1, quote: "x" } }), { trusted: false, tainted: true, browsed: false, by: "ops" });
	assert.deepEqual(await stamp({ trusted: false, origin: { from: "bots", hop: 0, quote: "x", via: "schedule" } }), { trusted: false, tainted: false, browsed: false }, "a schedule is not someone's message");
	assert.deepEqual(await stamp({ trusted: false, origin: { from: "alex", hop: 0, quote: "x", via: "hand" } }), { trusted: false, tainted: false, browsed: false }, "nor is Run now");
	assert.deepEqual(await stamp({ trusted: false, origin: { from: "bots", hop: 0, quote: "x", via: "none" } }), { trusted: false, tainted: false, browsed: false });
	assert.deepEqual(await stamp({ trusted: false, origin: { from: "bots", hop: 0, quote: "x", via: "surface" } }), { trusted: false, tainted: false, browsed: false }, "a run an answer woke carries on the answer's own marks, not bots as a sender");
	assert.deepEqual(await stamp({ trusted: false, browsed: true, tainted: true, origin: { from: "bots", hop: 0, quote: "x", via: "surface", by: "scout", browsed: true, tainted: true } }), { trusted: false, tainted: true, browsed: true, by: "scout" }, "a second surface from that run keeps whose message the first was made on");
	assert.deepEqual(await stamp({ trusted: false, origin: { from: "chief", thread: "T", hop: 1, quote: "x", senders: ["chief", "ops"] } }), { trusted: false, tainted: false, browsed: false, by: "chief" });
	// The owner is never the one it was made for: a task he made on the Board (from him, no via, untrusted because the task message is from bots), a batch whose newest message is his, and one of his messages alone.
	assert.deepEqual(await stamp({ trusted: false, origin: { from: "alex", thread: "T", hop: 0, quote: "x" } }), { trusted: false, tainted: false, browsed: false }, "a task the owner made");
	assert.deepEqual(await stamp({ trusted: false, origin: { from: "alex", thread: "T", hop: 0, quote: "x", senders: ["alex", "ops"] } }), { trusted: false, tainted: false, browsed: false, by: "ops" }, "a mixed batch names the other sender");
	assert.deepEqual(await stamp({ trusted: false, origin: { from: "alex", thread: "T", hop: 0, quote: "x", senders: ["ops", "alex"] } }), { trusted: false, tainted: false, browsed: false, by: "ops" });
	assert.deepEqual(await stamp({ trusted: false, origin: { from: "alex", thread: "T", hop: 0, quote: "x", senders: ["alex"] } }), { trusted: false, tainted: false, browsed: false });
});

test("what a call stores validates as the owner's page will read it, at the longest the checks allow", async () => {
	const house = makeHouse({ chief: persona("Chief.") });
	const long = { question: "q".repeat(1000), options: Array.from({ length: 8 }, (_, i) => `${i}`.repeat(80)) };
	assert.match(await direct(house).call("choice", long), /^Shown /);
	const fields = Array.from({ length: 12 }, (_, i) => ({ label: `L${i}`, type: (["text", "number", "date", "choice"] as const)[i % 4], options: i % 4 === 3 ? ["a", "b"] : undefined, required: i % 2 === 0 }));
	assert.match(await direct(house, { run: { runId: "RUN2" } }).call("form", { title: "t".repeat(120), fields, submit: "s".repeat(40) }), /^Shown /);
	for (const f of surfaces(house)) assert.deepEqual(validate(f.a2ui), []);
	assert.equal(surfaces(house).length, 2);
});

test("what the model is told about the two tools says the limits and what they are not for, in a few words", () => {
	const { choice, form } = surfaceTools({ house: { owner: LEGACY_OWNER } } as never);
	const guide = guideOf(16000, LEGACY_OWNER);
	for (const d of [choice.description, form.description]) assert.match(d, /Not for permission: a gated action asks on a card/);
	assert.match(choice.description, /one of 2 to 8 short buttons \(at most 80 characters each\)/);
	assert.match(form.description, /A pick among fixed answers, even with one field, is bots_ui_choice,/);
	assert.match(guide.bots_ui_choice, /Ask once: not again while it waits, and do not ask the same thing again after the answer\./);
	// Short: both registrations and both guide lines were 543 tokens; the eval (test/ui-eval.ts) needed about 135 more for the judgment rules.
	const chars = JSON.stringify([choice, form].map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))).length + guide.bots_ui_choice.length + guide.bots_ui_form.length;
	assert.ok(chars / 4 < 700, `${Math.round(chars / 4)} tokens`);
});
