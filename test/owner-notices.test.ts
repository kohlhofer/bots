// What bots tells a persona about cards, tasks, goals, builds, problems and sessions names the owner from the house: no
// pronoun, no Studio, no stray "Alex" in a new house, and the legacy wording kept where it named Alex.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { askedLine } from "../src/approval.ts";
import type { Origin } from "../src/gate.ts";
import { Broker } from "../src/broker.ts";
import { memoryStore } from "../src/keychain.ts";
import { agentPrompt, reportText, type Build } from "../src/build.ts";
import { castMessageText, type CastRow } from "../src/cast.ts";
import { connectionsOf } from "../src/connections.ts";
import { feedbackBody } from "../src/feedback.ts";
import { goalPrompt, type Goal } from "../src/goals.ts";
import { repeatSection } from "../src/learn.ts";
import { stoppedWhy } from "../src/limits.ts";
import { writeAlexFire } from "../src/own-schedule.ts";
import { cap, type Owner } from "../src/owner.ts";
import { backByName, evidenceByRead, foldProblems, problemsSection, type Line } from "../src/problems.ts";
import { checkScriptText } from "../src/script-card.ts";
import { sessionNotes } from "../src/session.ts";
import { skillsSection } from "../src/skills.ts";
import { STOPPED_BY_ALEX } from "../src/records.ts";
import { denialNote } from "../src/shell-box.ts";
import { lines as guardLines } from "../src/shell-guard.ts";
import { secretsInContainer } from "../src/tools/shell.ts";
import { callTools, makeHouse, persona } from "./helpers.ts";

test("a card reads You asked by the sender's id, not by the display name you", () => {
	const name = (id: string) => (id === "owner" ? "you" : id === "ops" ? "you" : id);
	const o = (from: string, senders?: string[]) => ({ via: "message", from, hop: 0, quote: "x", ...(senders ? { senders } : {}) }) as unknown as Origin;
	assert.equal(askedLine(o("owner"), name, "owner"), "You asked.");
	assert.equal(askedLine(o("ops"), name, "owner"), "you asked.", "a persona shown as you is not the owner");
	assert.equal(askedLine(o("ops", ["ops", "chief"]), name, "owner"), "you and chief asked.");
});

const ALEX: Owner = { id: "alex", name: "Alex", named: true, why: "legacy" };
const THE_OWNER: Owner = { id: "owner", name: "the owner", named: false, why: "new" };
const SAM: Owner = { id: "owner", name: "Sam", named: true, why: "new" };

const build = { id: "B1", persona: "ops", title: "T", brief: "Do it.", state: "done", created: "2026-11-01T10:00:00Z" } as unknown as Build;
const goal = { id: "G", persona: "ops", text: "Ship it.", max_rounds: 3, round: 2, phase: "run", state: "active", failures: 0, reason: "not yet", set_at: "2026-11-01T10:00:00Z" } as unknown as Goal;
const cast = { persona: "ops", name: null, flags: { idle: true }, evidence: { last_non_cron_run: null, cron_runs: 0, scheduled: false, runs: 0, bad_or_wrong: 0, prev_runs: 0, prev_bad_or_wrong: 0, overlap: [], skills: 0, compactions_28d: 0, rate_pauses_28d: 0 }, flagged: true } as CastRow;
const lineOf = (over: Record<string, unknown>) => ({ v: 1, at: "2026-11-20T10:00:00.000Z", model: "m", ...over }) as unknown as Line;
const views = foldProblems([
	lineOf({ type: "problem", id: "p1", text: "t", run: "RUN-A" }),
	lineOf({ type: "attempt", id: "p1.1", problem: "p1", change: { tool: "bots_skill_save", skill: "digest", action: "created" }, why: "w", expect: "e", run: "RUN-A" }),
]);
const wrong = { message: "R1", run: "RUN-X", reply_at: "2026-11-22T10:00:00.000Z" };
const stamp = { at: "2026-11-25T10:00:00.000Z", run: "RUN-NOW", model: "m" };

function texts(owner: Owner): Record<string, string> {
	const now = { memoryHash: "m", memory: "", schedulesHash: "s", schedules: "", aboutHash: "a2", about: "x" };
	const out: Record<string, string> = {
		skills: skillsSection(owner, []),
		stopped: sessionNotes(owner, { memoryHash: "m", schedulesHash: "s", unfinished: STOPPED_BY_ALEX }, now).join("\n"),
		aboutChanged: sessionNotes(owner, { memoryHash: "m", schedulesHash: "s", aboutHash: "a1" }, now).join("\n"),
		goal: goalPrompt({ runId: "R", owner, persona: "ops", now: 0, goal }),
		goalFailed: goalPrompt({ runId: "R", owner, persona: "ops", now: 0, goal: { ...goal, failure: "it failed" } }),
		cast: castMessageText(cast, 0, owner),
		feedbackNone: feedbackBody({ id: "M", created: "2026-11-01T10:00:00Z", body: "hi" }, undefined, owner),
		repeat: repeatSection([{ key: "err:1", count: 3, weeks: 2, signature: "boom", runs: [{ id: "R1", at: "2026-11-01T10:00:00Z" }] }], owner),
		problems: problemsSection(views, [], Date.parse("2026-11-29T12:00:00.000Z"), owner),
		evidence: JSON.stringify(evidenceByRead(views, [wrong], [{ run: "RUN-X", name: "digest", at: Date.parse("2026-11-22T09:00:00.000Z") }], stamp, owner).map((m) => m.line)),
		back: JSON.stringify(backByName(views[0], [wrong], stamp, owner).map((m) => m.line)),
		report: reportText(build, false, owner),
		agent: agentPrompt(build, "branch", owner),
		why: Object.values({ stopped: stoppedWhy("stopped", owner), timeout: stoppedWhy("timeout", owner) }).map((w) => `It stopped because ${w}`).join(". "),
		guard: guardLines([{ dir: "/x", names: ["a"] }], owner).join("\n"),
		denial: denialNote("could not read Username for 'https://x'", { policy: { allowedDomains: [] }, writable: [], readable: [] } as never, owner) ?? "",
		secrets: secretsInContainer(owner),
	};
	try {
		checkScriptText("a.sh", `#!/bin/sh\n${"x\n".repeat(2000)}`, owner);
	} catch (err) {
		out.scriptLong = (err as Error).message;
	}
	return out;
}

for (const owner of [ALEX, THE_OWNER, SAM]) {
	test(`the notices a persona reads have no pronoun and no Studio, and name ${owner.name}`, () => {
		const t = texts(owner);
		assert.ok(t.scriptLong, "the script check refused");
		for (const [k, v] of Object.entries(t)) {
			assert.doesNotMatch(v, /\b(he|him|his|himself)\b/i, `${k}: ${v.slice(0, 300)}`);
			assert.doesNotMatch(v, /Studio/, k);
			assert.doesNotMatch(v, /\$\{/, k);
			assert.doesNotMatch(v, /([a-z][ \t]+|\()The owner/, `${k}: ${v.slice(0, 300)}`);
			assert.doesNotMatch(v, /^(true|false|undefined|\[object)/, k);
			assert.doesNotMatch(v, /(^|[.!?:]\s+)the owner/, `${k}: ${v.slice(0, 300)}`);
			if (owner.why === "new") assert.doesNotMatch(v, /\bAlex\b/, `${k}: ${v.slice(0, 300)}`);
		}
		assert.match(t.stopped, new RegExp(`Do not pick up what it was doing unless ${owner.name} asks\\.$`));
		assert.match(t.goal, new RegExp(`Tell ${owner.name} the result with bots_send${owner.id === "alex" ? "" : " \\(to: owner\\)"} when`));
		assert.match(t.skills, new RegExp(`or ${owner.name} corrects you`));
		assert.match(t.stopped, new RegExp(`^${cap(owner.name)} stopped your last run\\.`));
		assert.match(t.goal, new RegExp(`standing goal from ${owner.name} is not done yet`));
		assert.match(t.feedbackNone, new RegExp(`${cap(owner.name)} gave no note\\.`));
		assert.match(t.scriptLong, new RegExp(`${owner.name} has to read it`));
		assert.match(t.denial, new RegExp(`Tell ${owner.id} \\(bots_ask\\)`));
	});
}

test("a legacy house's wording is kept where it named Alex", () => {
	const t = texts(ALEX);
	assert.equal(t.feedbackNone.split("\n").at(-2), "Alex gave no note.");
	assert.match(t.agent, /the runtime of Alex's bots house/);
	assert.match(t.report, /not live until Alex reviews and merges it/);
	assert.match(t.problems, /What you recorded after Alex's corrections/);
});

test("a fire, a refusal and a broker failure name the house's owner", async () => {
	const house = makeHouse({ ops: persona("Ops.") }, "owner:\n  name: Sam\n", { legacy: false });
	const meta = writeAlexFire(house, "ops", "0 9 * * *", Date.now(), Date.now());
	const body = fs.readFileSync(path.join(house.personaDir("ops"), "inbox", `${meta.id}.md`), "utf8");
	assert.match(body, /\nSam's schedule fired/);
	assert.match(body, /It is Sam's standing order/);
	assert.doesNotMatch(body, /\bAlex\b/);
	const def = { type: "api", base_url: "https://api.example.com", auth: { kind: "bearer" }, operations: { get: { method: "GET", path: "/x", read: true } } };
	const broker = new Broker({ ownerId: "owner", ownerName: "Sam", config: connectionsOf({ svc: def }), store: memoryStore({}), audit: () => {} });
	const r = await broker.callApi("svc", "get", {}, { persona: "ops", run: "r1", via: "tool" });
	assert.match(r.text, /svc has no secret: Sam must run/);
	assert.doesNotMatch(r.text, /\bAlex\b/);
	const [refused] = await callTools(house, "ops", [["bots_script_propose", { name: "a.sh", content: "x" }]]);
	assert.doesNotMatch(refused.text, /\bAlex\b/);
});
