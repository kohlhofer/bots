// Spend caps (docs/model.md, Spend caps): the count of every model call in runs/spend.json, the meter around the house's Models, and the
// caps that hold unattended work before it starts while the owner's own work still runs.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { parseConfig } from "../src/config.ts";
import { parsePersona } from "../src/persona.ts";
import { localDate, readDay } from "../src/records.ts";
import { changeOps } from "../src/settings-fields.ts";
import { chargeTo, KEEP_DAYS, levelOf, meterModels, reachedNotice, SessionOwners, Spend, spendFile, useOf, useOfPiEvent, type Use } from "../src/spend.ts";
import { makeHouse, message, openRuntime, persona, sleep, until } from "./helpers.ts";

const answers: FauxResponseFactory = async () => fauxAssistantMessage([fauxText("Done.")]);
const many = (f: FauxResponseFactory, n = 12) => Array.from({ length: n }, () => f);
const recs = (root: string) => readDay(path.join(root, "runs"), localDate(Date.now()));
const today = () => localDate(Date.now());
const scratch = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-spend-")), "spend.json");

/** runs/spend.json as if the house had already used this much today. */
function seed(root: string, house: number, personas: Record<string, number> = {}) {
	const p = (n: number): Use => ({ tokens: n, cost: 0 });
	fs.writeFileSync(path.join(root, "runs", "spend.json"), JSON.stringify({ v: 1, days: { [today()]: { house: p(house), personas: Object.fromEntries(Object.entries(personas).map(([k, n]) => [k, p(n)])) } } }));
}

test("a call's use is its total tokens and its price; pi's log gives an assistant message's", () => {
	assert.deepEqual(useOf({ input: 10, output: 5, cacheRead: 100, cacheWrite: 3, totalTokens: 118, cost: { total: 0.002 } }), { tokens: 18, cost: 0.002 }, "cache reads left out, the price whole");
	assert.deepEqual(useOf({ input: 10, output: 5 }), { tokens: 15, cost: 0 }, "no total: the parts");
	assert.deepEqual(useOf({ totalTokens: 120, cacheRead: 100 }), { tokens: 20, cost: 0 }, "only a total: less the cache reads");
	assert.equal(useOf({ input: 0, output: 0, cacheRead: 500, totalTokens: 500 }), undefined, "a call of cache reads alone counts nothing");
	assert.equal(useOf({ totalTokens: 0, cost: { total: 0 } }), undefined, "nothing used, nothing counted");
	assert.equal(useOf(undefined), undefined);
	assert.deepEqual(useOfPiEvent({ type: "message_end", message: { role: "assistant", usage: { totalTokens: 42 } } }), { tokens: 42, cost: 0 });
	assert.equal(useOfPiEvent({ type: "message_end", message: { role: "user", usage: { totalTokens: 42 } } }), undefined);
	assert.equal(useOfPiEvent({ type: "turn_end" }), undefined);
});

test("Spend counts a day and a month for the house and each persona, keeps them across a restart, and keeps 62 days", () => {
	const file = scratch();
	let now = new Date(2026, 11, 4, 12).getTime();
	const s = new Spend(file, () => now);
	s.add("ops", { tokens: 100, cost: 0.5 });
	s.add(undefined, { tokens: 20, cost: 0 });
	assert.deepEqual(s.today(), { tokens: 120, cost: 0.5 });
	assert.deepEqual(s.personaToday("ops"), { tokens: 100, cost: 0.5 });
	now = new Date(2026, 11, 5, 9).getTime();
	s.add("ops", { tokens: 7, cost: 0 });
	assert.equal(s.today().tokens, 7, "a new day starts at zero");
	assert.equal(s.month().tokens, 127, "the month adds the days");
	const again = new Spend(file, () => now);
	assert.equal(again.month().tokens, 127, "read back after a restart");
	assert.equal(again.personaToday("ops").tokens, 7);
	for (let d = 0; d < KEEP_DAYS + 5; d++) {
		now = new Date(2027, 0, 1 + d, 12).getTime();
		again.add(undefined, { tokens: 1, cost: 0 });
	}
	assert.equal(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).days).length, KEEP_DAYS);
});

test("reached: the house's day, then its month, then the persona's own day; 80% is near", () => {
	const s = new Spend(scratch(), () => new Date(2026, 11, 4, 12).getTime());
	s.add("ops", { tokens: 90, cost: 0 });
	assert.equal(s.reached({}), undefined, "no caps, nothing reached");
	assert.deepEqual(s.reached({ daily: 90 }, "ops"), { scope: "house", period: "day", used: 90, cap: 90 });
	assert.deepEqual(s.reached({ monthly: 50 }, "ops"), { scope: "house", period: "month", used: 90, cap: 50 });
	assert.deepEqual(s.reached({ daily: 1000, persona: (id) => (id === "ops" ? 80 : undefined) }, "ops"), { scope: "persona", persona: "ops", period: "day", used: 90, cap: 80 });
	assert.equal(s.reached({ persona: () => 80 }, "chief"), undefined, "another persona's own day is its own");
	assert.equal(levelOf(79, 100), "ok");
	assert.equal(levelOf(80, 100), "near");
	assert.equal(levelOf(100, 100), "reached");
	assert.equal(levelOf(5, undefined), "ok");
	assert.match(reachedNotice({ scope: "persona", persona: "ops", period: "day", used: 1234, cap: 1000 }, () => "Ops"), /^Ops has used 1,234 tokens today, its cap of 1,000\. .*your own messages still run/);
});

test("the meter counts each call once, whichever form, and charges it to the persona chargeTo names or the session it was made in", async () => {
	const faux = fauxProvider();
	const base = createModels();
	base.setProvider(faux.provider);
	faux.setResponses(many(answers, 4));
	const seen: { tokens: number; persona?: string; session?: string }[] = [];
	const models = meterModels(base, (use, who) => seen.push({ tokens: use.tokens, ...who }));
	const model = faux.getModel();
	const ctx = { messages: [{ role: "user" as const, content: "hello there", timestamp: Date.now() }] };
	await models.complete(model, ctx);
	await chargeTo("ops", () => models.completeSimple(model, ctx));
	const s = models.streamSimple(model, ctx, { sessionId: "sess-1" });
	for await (const _ of s);
	await sleep(10);
	assert.equal(seen.length, 3, JSON.stringify(seen));
	assert.ok(seen.every((x) => x.tokens > 0));
	assert.equal(seen[0].persona, undefined);
	assert.equal(seen[1].persona, "ops");
	assert.equal(seen[2].session, "sess-1");
	assert.equal(models.getModel(model.provider, model.id)?.id, model.id, "everything else is the models' own");
});

test("daily_tokens and monthly_tokens are bots.yaml keys, bots.daily_tokens a persona.md one, each at least 1; the page's empty field takes a cap out", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-spend-"));
	const c = parseConfig("daily_tokens: 5000000\nmonthly_tokens: 90000000\n", dir, {});
	assert.equal(c.dailyTokens, 5_000_000);
	assert.equal(c.monthlyTokens, 90_000_000);
	assert.equal(parseConfig("", dir, {}).dailyTokens, undefined);
	assert.throws(() => parseConfig("daily_tokens: 0\n", dir, {}), /daily_tokens must be at least 1/);
	assert.equal(parsePersona("ops", persona("Ops.", "  daily_tokens: 2000\n")).dailyTokens, 2000);
	assert.equal(parsePersona("ops", persona("Ops.", "  daily_tokens: null\n")).dailyTokens, undefined);
	assert.throws(() => parsePersona("ops", persona("Ops.", "  daily_tokens: -3\n")), /bots.daily_tokens/);
	assert.deepEqual(changeOps({ daily_tokens: null, monthly_tokens: 1000 }), [
		{ kind: "remove", path: ["daily_tokens"] },
		{ kind: "set", path: ["monthly_tokens"], value: 1000 },
	]);
	assert.match(String(changeOps({ daily_tokens: 0 })), /Tokens a day must be a whole number, at least 1/);
});

test("a run's model calls are counted for the house and its persona in runs/spend.json", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	message(house, "ops", "go");
	const { rt } = await openRuntime(house, many(answers));
	rt.start();
	await until(() => recs(house.root).some((r) => r.status === "succeeded"), 10_000, "the run");
	await until(() => rt.spend.personaToday("ops").tokens > 0, 5000, "the count");
	await rt.close();
	const file = JSON.parse(fs.readFileSync(spendFile(house), "utf8"));
	assert.ok(file.days[today()].house.tokens >= file.days[today()].personas.ops.tokens);
	assert.ok(file.days[today()].personas.ops.tokens > 0);
});

test("at the house's daily cap a message from another persona waits, with one notice; the owner's message still runs", async () => {
	const house = makeHouse({ ops: persona("Ops."), chief: persona("Chief.") }, "daily_tokens: 100\n");
	seed(house.root, 150);
	message(house, "ops", "from chief", "chief");
	const { rt, logs } = await openRuntime(house, many(answers));
	rt.start();
	await until(() => logs.some((l) => l.includes("EVENT spend-held ops")), 5000, "the hold");
	await sleep(400);
	assert.equal(recs(house.root).length, 0, "nothing started");
	const notice = `spend-house-day-${today()}`;
	assert.ok(house.exists(house.owner.id, notice), "one notice");
	assert.match(fs.readFileSync(path.join(house.inbox(house.owner.id), `${notice}.md`), "utf8"), /The house has used 150 tokens today, the house's cap of 100/);
	assert.equal(fs.readdirSync(house.inbox(house.owner.id)).filter((n) => n.startsWith("spend-")).length, 1);
	message(house, "ops", "do it anyway");
	await until(() => recs(house.root).some((r) => r.status === "succeeded" && r.persona === "ops"), 10_000, "the owner's run");
	await rt.close();
});

test("a persona's own cap holds only its work; a request an agent passed on over MCP is held too", async () => {
	const house = makeHouse({ ops: persona("Ops.", "  daily_tokens: 50\n"), chief: persona("Chief.") });
	seed(house.root, 60, { ops: 60 });
	message(house, "ops", "from chief", "chief");
	message(house, "ops", "Claude Code passed this on", "bots", { kind: "voice", voice: { session: "s1", asked: "look", agent: "Claude Code" } });
	message(house, "chief", "from ops", "ops");
	const { rt, logs } = await openRuntime(house, many(answers));
	rt.start();
	await until(() => recs(house.root).some((r) => r.persona === "chief" && r.status === "succeeded"), 10_000, "chief's run");
	await until(() => logs.some((l) => l.includes("EVENT spend-held ops")), 5000, "the hold");
	assert.ok(!recs(house.root).some((r) => r.persona === "ops"), "ops waits");
	assert.ok(house.exists(house.owner.id, `spend-ops-day-${today()}`));
	await rt.close();
});

test("a count that does not parse is moved aside, and its day's and month's caps count as reached until they turn, across a restart", () => {
	const file = scratch();
	fs.writeFileSync(file, '{"v":1,"days":{"2026-12-0');
	let now = new Date(2026, 11, 4, 12).getTime();
	const s = new Spend(file, () => now);
	assert.ok(s.quarantined && fs.existsSync(s.quarantined), "the bad file is kept beside");
	assert.match(path.basename(s.quarantined!), /^spend\.json\.corrupt-/);
	assert.equal(s.reached({}), undefined, "no caps, nothing held");
	assert.deepEqual(s.reached({ daily: 1000 }), { scope: "house", period: "day", used: 0, cap: 1000, unknown: true });
	assert.equal(s.view({ daily: 1000 }, []).today.level, "reached");
	assert.match(reachedNotice(s.reached({ daily: 1000 })!, () => ""), /did not parse/);
	s.add("ops", { tokens: 5, cost: 0 });
	const again = new Spend(file, () => now);
	assert.equal(again.quarantined, undefined, "read back whole");
	assert.equal(again.reached({ persona: () => 1000 }, "ops")?.unknown, true, "still held after a restart");
	now = new Date(2026, 11, 5, 9).getTime();
	assert.equal(again.reached({ daily: 1000 }), undefined, "the next day is counted from its start");
	assert.equal(again.reached({ monthly: 1000 })?.period, "month", "the month is still unknown");
	now = new Date(2027, 0, 1, 9).getTime();
	assert.equal(again.reached({ daily: 1000, monthly: 1000 }), undefined, "a new month is whole");
});

test("a spend.json that does not parse holds unattended work at a cap, with one notice; the owner's message still runs", async () => {
	const house = makeHouse({ ops: persona("Ops."), chief: persona("Chief.") }, "monthly_tokens: 100000\n");
	fs.writeFileSync(path.join(house.root, "runs", "spend.json"), "{");
	message(house, "ops", "from chief", "chief");
	const { rt, logs } = await openRuntime(house, many(answers));
	rt.start();
	await until(() => logs.some((l) => l.includes("EVENT spend-held ops")), 5000, "the hold");
	const notices = fs.readdirSync(house.inbox(house.owner.id)).filter((n) => n.startsWith("corrupt-"));
	assert.equal(notices.length, 1, "one notice");
	assert.match(fs.readFileSync(path.join(house.inbox(house.owner.id), notices[0]), "utf8"), /did not parse.*counts as reached/s);
	assert.equal(recs(house.root).length, 0, "nothing started");
	message(house, "ops", "do it anyway");
	await until(() => recs(house.root).some((r) => r.status === "succeeded" && r.persona === "ops"), 10_000, "the owner's run");
	await rt.close();
});

test("SessionOwners: a session is learned from the live conversations once, and forgotten when its conversation leaves the index", async () => {
	const owners = new SessionOwners();
	const sessions: Record<string, { session?: string; persona?: string }> = { c1: { session: "s1", persona: "ops" }, c2: { session: "s2", persona: "chief" }, c3: {} };
	let live = ["c1", "c2", "c3"];
	const reads: string[] = [];
	const ask = (sid: string) => owners.ownerOf(sid, async () => live, async (c) => (reads.push(c), sessions[c]));
	assert.equal(await ask("s1"), "ops");
	assert.equal(await ask("s2"), "chief");
	assert.deepEqual(reads, ["c1", "c2", "c3"], "each conversation is read once");
	assert.deepEqual(owners.size, { sessions: 2, conversations: 3 });
	// c1 ends and c4 starts: the next unknown session drops c1's and learns c4's.
	live = ["c2", "c3", "c4"];
	sessions.c4 = { session: "s4", persona: "ops" };
	assert.equal(await ask("s4"), "ops");
	assert.deepEqual(owners.size, { sessions: 2, conversations: 3 });
	assert.equal(await ask("s1"), undefined, "a session whose conversation is gone has no owner");
	assert.deepEqual(reads, ["c1", "c2", "c3", "c4"]);
});
