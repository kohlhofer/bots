// State fixes in the runtime's tick, sweep and approvals: a failing step of the tick does not stop the others, a persona
// whose persona.md fails to load keeps its pending entry and an approved continue, a schedule pass that fails keeps its
// window, the restart scan of script cards agrees with the live path, an approved-then-stale delete tells Alex, a second
// approve of a delete is refused, and the weekly notice's 24-hour backstop runs from the sweep.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ulid } from "../src/house.ts";
import { finishLimit, readPendingLimits, writeLimit, type ContinueCard } from "../src/limits.ts";
import { logOutcome, type Outcome } from "../src/outcome.ts";
import { utcStamp } from "../src/own-schedule.ts";
import { writePending, type Proposal } from "../src/proposal.ts";
import { localIso } from "../src/records.ts";
import { delivered, makeHouse, openRuntime, persona } from "./helpers.ts";

type Any = any; // private members of the runtime, reached directly

// 1. One failing step of the tick

test("a sweep and a reconcile that throw each log one ERROR and neither stops the finalizer retries or the dispatch", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const { rt, logs } = await openRuntime(house);
	const rtx = rt as Any;
	const calls: string[] = [];
	rtx.sweep = () => {
		calls.push("sweep");
		throw new Error("sweep broke");
	};
	rtx.life.retryFinalizers = async () => void calls.push("retryFinalizers");
	rtx.reconcile = async () => {
		calls.push("reconcile");
		throw new Error("reconcile broke");
	};
	rtx.dispatch = async () => void calls.push("dispatch");
	const paused = rtx.holds.refreshPaused.bind(rtx.holds);
	rtx.holds.refreshPaused = () => {
		calls.push("refreshPaused");
		paused();
	};
	await rt.tick();
	assert.deepEqual(calls, ["sweep", "refreshPaused", "retryFinalizers", "reconcile", "dispatch"], "in order, the pause list read again after the failed sweep");
	assert.equal(logs.filter((l) => l.includes("ERROR tick sweep ")).length, 1, logs.join("\n"));
	assert.equal(logs.filter((l) => l.includes("ERROR tick reconcile ")).length, 1);
	assert.equal(logs.filter((l) => l.startsWith("ERROR")).length, 2, "one line per failing step, no second log for the same error");
});

test("a tick whose steps all work logs no error and does not read the pause list twice", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const { rt, logs } = await openRuntime(house);
	let paused = 0;
	const rtx = rt as Any;
	const real = rtx.holds.refreshPaused.bind(rtx.holds);
	rtx.holds.refreshPaused = () => (paused++, real());
	await rt.tick();
	assert.deepEqual(logs.filter((l) => l.includes("ERROR")), []);
	assert.equal(paused, 1, "the sweep's own read only");
});

// 2. A persona.md that fails to load is not a persona that is gone

const broken = "---\ndescription: [unclosed\n---\nbody\n";

test("a persona whose persona.md fails to load keeps its pending entry, and dispatch leaves it queued until the file loads", async () => {
	const house = makeHouse({ ops: persona("Ops."), other: persona("Other.") });
	const { rt } = await openRuntime(house);
	rt.sweep();
	rt.queue.push("ops", "manual", Date.now());
	fs.writeFileSync(path.join(house.root, "personas", "ops", "persona.md"), broken);
	await rt.tick();
	assert.ok(rt.personas.errors.has("ops"), "it fails to load");
	assert.ok(rt.queue.isPending("ops"), "the entry survives the sweep and the dispatch");
	assert.ok(!rt.queue.isRunning("ops"));
	fs.writeFileSync(path.join(house.root, "personas", "ops", "persona.md"), persona("Ops."));
	rt.sweep();
	assert.ok(rt.personas.personas.has("ops"));
	assert.ok(rt.queue.isPending("ops"), "and is still there once it loads");
});

test("a persona whose directory is deleted loses its pending entry", async () => {
	const house = makeHouse({ ops: persona("Ops."), other: persona("Other.") });
	const { rt } = await openRuntime(house);
	rt.sweep();
	rt.queue.push("ops", "manual", Date.now());
	fs.rmSync(path.join(house.root, "personas", "ops"), { recursive: true });
	rt.sweep();
	assert.ok(!rt.queue.isPending("ops"));
});

test("an approved continue card waits while its persona.md fails to load, and ends as stale only when the persona is gone", async () => {
	const house = makeHouse({ slow: persona("Slow."), other: persona("Other.") });
	const { rt } = await openRuntime(house);
	rt.sweep();
	const card: ContinueCard = { id: `limit_${ulid(Date.now())}`, kind: "continue", persona: "slow", run: "r1", run_started: localIso(Date.now()), stopped: "timeout", session: "continuous", conversation_id: 1, messages: [], senders: [], hop: 0, replyThreads: {}, trusted: false, summary: null, attempt: 1, asked_at: localIso(Date.now()), approved_at: localIso(Date.now()) };
	writeLimit(house, card);
	fs.writeFileSync(path.join(house.root, "personas", "slow", "persona.md"), broken);
	rt.sweep();
	(rt as Any).reconcileLimits();
	assert.equal(readPendingLimits(house).length, 1, "a load error does not finish it as gone");
	fs.rmSync(path.join(house.root, "personas", "slow"), { recursive: true });
	rt.sweep();
	(rt as Any).reconcileLimits();
	assert.equal(readPendingLimits(house).length, 0, "a persona that is gone ends it");
	void finishLimit;
});

// 3. A persona whose schedule pass fails keeps its own window; everyone else's moves on

test("a persona whose schedule pass throws costs the others nothing, and its window is kept so a later pass writes its fire", async () => {
	const house = makeHouse({ a: persona("A."), b: persona("B.") });
	const at = new Date(Date.now() - 3_600_000).toISOString();
	const { rt, logs } = await openRuntime(house);
	// After the open, so no sweep has written the fires yet.
	for (const who of ["a", "b"]) fs.writeFileSync(path.join(house.root, "personas", who, "schedule.json"), JSON.stringify({ version: 1, entries: [{ id: "once", kind: "once", at, note: "Look" }] }));
	const rtx = rt as Any;
	const window = rtx.schedules.checked;
	const rh = (rt as Any).house;
	const exists = rh.exists.bind(rh);
	rh.exists = (who: string, id: string) => {
		if (who === "a") throw new Error("disk trouble");
		return exists(who, id);
	};
	rt.sweep();
	assert.equal(house.scan("b").messages.length, 1, "b's fire is written");
	assert.equal(house.scan("a").messages.length, 0);
	assert.ok(logs.some((l) => l.includes("ERROR schedule a: disk trouble")), logs.join("\n"));
	assert.ok(rtx.schedules.checked > window, "the window moves on for the others, the jobs and the reviews");
	assert.deepEqual([...rtx.schedules.retry.keys()], ["a"], "only the persona that failed keeps the start of the window it still owes");
	assert.ok(rtx.schedules.retry.get("a") < rtx.schedules.checked, "and that start is before where the others now are");
	rh.exists = exists;
	rt.sweep();
	assert.equal(house.scan("a").messages.length, 1, "the retry writes a's fire");
	assert.equal(house.scan("b").messages.length, 1, "and b's is not written twice");
	assert.equal(rtx.schedules.retry.size, 0, "a pass that worked owes nothing");
});

// 4. The restart scan of script cards agrees with the live path

test("the restart scan counts an installed script card's job and not a partial ending's", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const done = path.join(house.runsDir(), "proposals", "script", "done");
	fs.mkdirSync(done, { recursive: true });
	const card = (id: string, job: string, outcome: string) => ({
		id, persona: "ops", run: "r", requested_by: [], name: "x.sh", content: "echo", sha256: "s", hash: "h", why: "w",
		job: { id: job, cron: "0 9 * * *", to: "alex", timeoutMs: 1000 }, base: null, persona_md: "p", origin: { from: "alex", hop: 0, quote: "q" },
		untrusted: false, continuous: false, jobs_using: [], asked_at: localIso(Date.now()), approved_at: localIso(Date.now()), decision: "approved",
		ending: { decision: "approved", outcome, message: "m" },
	});
	fs.writeFileSync(path.join(done, "script_A.json"), JSON.stringify(card("script_A", "full", "installed")));
	fs.writeFileSync(path.join(done, "script_B.json"), JSON.stringify(card("script_B", "half", "partial")));
	const { rt } = await openRuntime(house);
	const added = (rt as Any).scriptCards.jobAddedAt() as Map<string, number>;
	assert.ok(added.has("ops/full"));
	assert.ok(!added.has("ops/half"), "script installed, job not added");
});

// 5 and 6. A delete Alex approved

const proposal = (over: Partial<Proposal>): Proposal => ({ id: `prop_${ulid(Date.now())}`, from: "admin", run: "r1", session: "s", requested_by: [], action: "delete", target: "ops", content: "", reason: "tidy", base: null, hash: "h".repeat(64), warnings: [], asked_at: localIso(Date.now()), ...over });
const mdOf = (house: ReturnType<typeof makeHouse>, id: string) => path.join(house.root, "personas", id, "persona.md");
const aliceNotices = (house: ReturnType<typeof makeHouse>) => delivered(house, "alex").filter((m) => String(m.meta.id).startsWith("stale-alex-"));

test("an approved delete whose persona.md changed meanwhile is stale and tells Alex once; an unchanged one is carried out", async () => {
	const house = makeHouse({ admin: persona("Admin."), ops: persona("Ops."), keep: persona("Keep.") });
	const { rt } = await openRuntime(house);
	rt.sweep();
	const stale = proposal({ target: "ops", base: fs.readFileSync(mdOf(house, "ops"), "utf8"), approved_at: localIso(Date.now()) });
	writePending(house, stale);
	fs.writeFileSync(mdOf(house, "ops"), persona("Ops, edited."));
	await (rt as Any).reconcile();
	await (rt as Any).reconcile();
	const told = aliceNotices(house);
	assert.equal(told.length, 1, "one notice, fixed id");
	assert.equal(told[0].meta.id, `stale-alex-${stale.id}`);
	assert.match(told[0].body, /deletion of ops you approved .* was not applied: personas\/ops\/persona.md changed since this was approved/);
	assert.ok(fs.existsSync(mdOf(house, "ops")), "nothing was deleted");

	const fine = proposal({ target: "keep", base: fs.readFileSync(mdOf(house, "keep"), "utf8"), approved_at: localIso(Date.now()) });
	writePending(house, fine);
	await (rt as Any).reconcile();
	assert.ok(!fs.existsSync(path.join(house.root, "personas", "keep")), "an unchanged one is deleted");
	assert.equal(aliceNotices(house).length, 1, "and says nothing stale");
});

test("a second approve of a delete that is already approved is refused with 409 and does not mark it stale", async () => {
	const house = makeHouse({ admin: persona("Admin."), ops: persona("Ops."), keep: persona("Keep.") });
	const { rt } = await openRuntime(house);
	rt.sweep();
	const p = proposal({ target: "ops", base: fs.readFileSync(mdOf(house, "ops"), "utf8"), approved_at: localIso(Date.now()) });
	writePending(house, p);
	const fs2 = fs.readdirSync(house.inbox("admin"));
	const out = await rt.answerApproval(p.id, { decision: "once", hash: p.hash });
	assert.equal(out.status, 409);
	assert.deepEqual(fs.readdirSync(house.inbox("admin")), fs2, "the proposer is told nothing");
	assert.ok(fs.existsSync(mdOf(house, "ops")));
	assert.ok(fs.existsSync(path.join(house.runsDir(), "proposals", "pending", `${p.id}.json`)), "the card is still pending");

	const fresh = proposal({ target: "keep", base: fs.readFileSync(mdOf(house, "keep"), "utf8") });
	writePending(house, fresh);
	assert.equal((await rt.answerApproval(fresh.id, { decision: "once", hash: fresh.hash })).status, 200, "a first approve works");
});

// 7. The weekly notice's backstop from the sweep

const lineOf = (who: string, at: number, verdict: Outcome["verdict"]): Outcome =>
	({ id: `outcome_reflect-${who}-${utcStamp(at)}`, at: new Date(at).toISOString(), persona: who, week: utcStamp(at), held: true, from: "", to: "", runs: 10, bad: 4, wrong: 0, good: 0, infra: 0, bad_or_wrong: 4, tokens: null, changes: [], reverted: [], prev: { runs: 10, bad_or_wrong: 1 }, rate: 0.4, prev_rate: 0.1, verdict, skills: [] }) as unknown as Outcome;
const reviewNotices = (house: ReturnType<typeof makeHouse>) => delivered(house, "alex").filter((m) => /^review-\d{12}$/.test(String(m.meta.id)));

async function backstopHouse(ago: number) {
	const base = Math.floor((Date.now() - ago) / 60_000) * 60_000;
	const bd = new Date(base);
	const house = makeHouse({ a: persona("A."), b: persona("B."), c: persona("C.") }, `reflect_at: "${bd.getMinutes()} ${bd.getHours()} * * ${bd.getDay()}"\n`);
	// a and b have this week's line (worse twice); c never gets a fire, so only the backstop can send the notice.
	for (const who of ["a", "b"]) {
		logOutcome(house, lineOf(who, base, "worse"));
		logOutcome(house, lineOf(who, base - 7 * 86_400_000, "worse"));
	}
	const { rt } = await openRuntime(house);
	return { house, rt, base };
}

test("the sweep sends the week's notice once the base stamp is a day old although the last persona never reviewed", async () => {
	const { house, rt, base } = await backstopHouse(25 * 3_600_000);
	rt.sweep();
	const sent = reviewNotices(house);
	assert.equal(sent.length, 1, "sent by the sweep");
	assert.equal(sent[0].meta.id, `review-${utcStamp(base)}`);
	assert.match(sent[0].body, /a \(.*\); b \(/);
	(rt as Any).reviews.checked = 0;
	rt.sweep();
	assert.equal(reviewNotices(house).length, 1, "once per week");
});

test("the sweep sends nothing before the day is up, and reads the ledger at most every ten minutes", async () => {
	const { house, rt } = await backstopHouse(30 * 60_000);
	rt.sweep();
	assert.deepEqual(reviewNotices(house), [], "a base stamp half an hour old is not a backstop");
	let reads = 0;
	const reviews = (rt as Any).reviews;
	const send = reviews.sendNotice.bind(reviews);
	reviews.sendNotice = (...a: unknown[]) => (reads++, send(...a));
	rt.sweep();
	rt.sweep();
	assert.equal(reads, 0, "bounded by the cadence and the day check");
});
