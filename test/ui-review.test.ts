// The Review page, its cast section and the weekly-review line in a chat, and what the page fetches when events arrive:
// the real modules over a fake document and a fake fetch.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uiCss } from "./ui-source.ts";
import { findAll, fire, mod, pageText, persona, settle, startPage } from "./ui-dom.ts";

test("the Review page: a route, a view over /api/outcomes, and a weekly-review line that reads its verdict from the scorecard", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const { route } = await mod("router");
	const { loadReview } = await mod("data");
	const { reviewSection } = await mod("review");
	const { h } = await mod("dom");
	const reviewView = () => h("div", {}, reviewSection());
	const { personaView } = await mod("chat");
	page.location.hash = "#/settings/review";
	assert.deepEqual(route(), { view: "review" }, "the route: a tab of Settings");
	page.on("GET", "/api/outcomes?weeks=8", () => ({ weeks: [] }));
	await loadReview();
	assert.deepEqual(S.review, [], "the page loads the scorecards");
	assert.match(pageText(reviewView()), /Nothing yet: a line is written for each persona/);
	// The weekly-review line looks its scorecard up by the fire's id and links the review run when today's records no longer hold it.
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	S.feedback.ops = [];
	S.messages = [{ id: "m9", from: "bots", to: "ops", kind: "reflect", created: "2026-11-09T09:00:00" }];
	S.outcomes.ops = [{ id: "outcome_m9", verdict: "worse", review: { run: "R9", date: "2026-11-09", status: "succeeded", reflect: { skills_saved: 1 } } }];
	const view = personaView("ops");
	const link = findAll(view, (n) => n.tag === "a" && n.attrs.href === "#/runs/R9/2026-11-09")[0];
	assert.ok(link, "it links the review run from the scorecard");
	assert.equal(pageText(link), "Weekly review: updated 1 skill");
	assert.match(pageText(view), /the week went worse/, "the verdict comes from the scorecard line of that fire");
});

const castRow = (over: Record<string, unknown> = {}) => ({ persona: "ops", flagged: true, asked: false, flags: { idle: true }, evidence: { cron_runs: 0, runs: 0, bad_or_wrong: 0, prev_runs: 0, prev_bad_or_wrong: 0, overlap: [] }, ...over });

test("the Review page's cast: a section over /api/cast, one Ask Admin button per flagged persona that posts to /api/cast/ask, and repeats and probation under a week's row", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const { loadCast } = await mod("data");
	const { reviewSection } = await mod("review");
	const { h } = await mod("dom");
	const reviewView = () => h("div", {}, reviewSection());
	S.personas = [persona(), persona({ id: "dev", name: "Dev" }), persona({ id: "quiet", name: "Quiet" })];
	page.on("GET", "/api/cast", () => ({ personas: [castRow(), castRow({ persona: "dev", asked: true }), castRow({ persona: "quiet", flagged: false })] }));
	await loadCast();
	S.review = [{ id: "w1", at: "2026-11-09T09:00:00", lines: [{
		id: "l1", persona: "ops", verdict: "same", held: true, runs: 5, bad: 1, wrong: 0, good: 2, changes: [], skills: [],
		repeats: [{ count: 3, weeks: 2, signature: "timeout" }],
		probation: [{ name: "digest", watch: true, updated: "2026-11-02T09:00:00", bad_or_wrong: 2, n: 4, other_bad_or_wrong: 0, other_n: 8 }],
	}] }];
	const view = reviewView();
	const text = pageText(view);
	const buttons = findAll(view, (n) => n.tag === "button" && /Ask Admin|Admin asked/.test(pageText(n)));
	assert.deepEqual(buttons.map((b) => pageText(b).trim()), ["Ask Admin to look", "Admin asked this week"], "only flagged personas get a row, with the button");
	assert.deepEqual(buttons.map((b) => b.disabled), [false, true], "disabled once asked this week");
	page.on("POST", "/api/cast/ask", () => ({ ok: true }));
	await fire(buttons[0], "click");
	const ask = page.calls.find((c) => c.path === "/api/cast/ask")!;
	assert.deepEqual(ask.body, { persona: "ops" }, "it posts the persona id");
	assert.match(text, /Keeps happening: 3 runs over 2 weeks ended with/, "a repeat shows under its row");
	assert.match(text, /On watch: digest/, "so does a skill on watch");
	assert.match(text, /it is not proof/);
	assert.match(uiCss(), /\.cast td \.ask \{/, "styled with the table's own rules, no cards");
});

test("the button is disabled while its request is in flight", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const { reviewSection } = await mod("review");
	const { h } = await mod("dom");
	const reviewView = () => h("div", {}, reviewSection());
	S.personas = [persona()];
	S.cast = [castRow()];
	let release!: () => void;
	const gate = new Promise<void>((r) => { release = r; });
	page.on("POST", "/api/cast/ask", async () => { await gate; return { ok: true }; });
	page.on("GET", "/api/cast", () => ({ personas: [castRow({ asked: true })] }));
	const find = () => findAll(reviewView(), (n) => n.tag === "button" && /Ask Admin|Admin asked/.test(pageText(n)))[0];
	const done = fire(find(), "click");
	await settle();
	assert.equal(find().disabled, true, "while the request is in flight");
	release();
	await done;
	assert.equal(find().disabled, true, "and, the cast reloaded, because it was asked this week");
});

test("a failed Ask Admin shows its error after the cast reloads, and an error never shows as Loading", async (t) => {
	const { page, rec } = await startPage(t);
	const { S } = await mod("state");
	const { reviewSection } = await mod("review");
	const { h } = await mod("dom");
	const reviewView = () => h("div", {}, reviewSection());
	S.personas = [persona()];
	const button = () => findAll(reviewView(), (n) => n.tag === "button" && /Ask Admin|Admin asked/.test(pageText(n)))[0];
	for (const msg of ["nothing is flagged", "no admin persona", "not in the cast report"]) {
		S.cast = [castRow()];
		S.castError = "";
		rec.renders.length = 0;
		page.on("POST", "/api/cast/ask", () => ({ status: 409, json: { error: msg } }));
		page.on("GET", "/api/cast", () => ({ personas: [] }));
		await fire(button(), "click");
		assert.equal(S.castError, msg, "the 409 message is on screen once the reload has finished");
		assert.ok(rec.renders.length >= 2);
	}
	S.cast = [castRow()];
	S.castError = "stale";
	page.on("POST", "/api/cast/ask", () => ({ ok: true }));
	await fire(button(), "click");
	assert.equal(S.castError, "", "a successful ask clears the line");
	// An error never shows as Loading; no error and nothing loaded yet does.
	S.cast = null; S.review = null; S.castError = "cast failed"; S.reviewError = "review failed";
	assert.doesNotMatch(pageText(reviewView()), /Loading\./);
	S.castError = ""; S.reviewError = "";
	assert.equal((pageText(reviewView()).match(/Loading\./g) ?? []).length, 2, "the cast and the scorecards, each");
	assert.match(uiCss(), /\.rev-note code \{[^}]*unicode-bidi: isolate/);
});

// Live steps arrive many times a second: the scorecard and the cast must not be refetched for them.
const everything = { weeks: [], personas: [], runs: [], messages: [], approvals: [], tasks: [], sessions: [], feedback: [], skills: [], archived: [], running: [], pending: [], connections: [], invalid: {} };

test("run.live schedules no /api/outcomes or /api/cast; run.finished schedules the scorecard, and the cast loads only on opening", async (t) => {
	const { page, timers } = await startPage(t);
	const { load } = await mod("data");
	const { onEvent } = await mod("events");
	page.on("GET", /^\/api\//, () => everything);
	page.on("POST", /^\/api\//, () => ({ ok: true }));
	const scored = () => page.calls.filter((c) => c.path.startsWith("/api/outcomes") || c.path.startsWith("/api/cast")).map((c) => c.path);
	const fetched = async (hash: string, what?: string[]) => {
		page.calls.length = 0;
		page.location.hash = hash;
		await load(what ? new Set(what) : undefined);
		return scored();
	};
	const live = ["status", "personas", "runs", "tx", "approvals"];
	assert.deepEqual(await fetched("#/settings/review", live), [], "a live step on the Review page");
	assert.deepEqual(await fetched("#/p/ops", live), [], "a live step in a chat");
	assert.deepEqual(await fetched("#/p/ops", ["outcomes"]), ["/api/outcomes?weeks=8&persona=ops"]);
	assert.deepEqual(await fetched("#/settings/review", ["outcomes"]), ["/api/outcomes?weeks=8"], "the outcomes signal reloads the scorecards, not the cast");
	assert.deepEqual(await fetched("#/settings/review"), ["/api/outcomes?weeks=8", "/api/cast"], "opening the page loads both");

	// The events themselves, on the Review page: which of them make the page ask for the scorecard.
	const afterEvent = async (ev: object) => {
		page.calls.length = 0;
		page.location.hash = "#/settings/review";
		onEvent(ev);
		await timers.run();
		return scored();
	};
	assert.deepEqual(await afterEvent({ source: "bots", type: "run.live", persona: "ops", data: {} }), []);
	assert.deepEqual(await afterEvent({ source: "bots", type: "run.finished", persona: "ops" }), ["/api/outcomes?weeks=8"]);
	assert.deepEqual(await afterEvent({ source: "bots", type: "run.started", persona: "ops" }), ["/api/outcomes?weeks=8"]);
	assert.deepEqual(await afterEvent({ source: "bots", type: "reflect.skipped", persona: "ops" }), ["/api/outcomes?weeks=8"]);
});

test("Apps: the connections listing is fetched on a full load, on opening apps or setup and on connection.changed, never on every persona refresh", async (t) => {
	const { page, timers } = await startPage(t);
	const { load, loadSetup } = await mod("data");
	const { onEvent } = await mod("events");
	page.on("GET", /^\/api\//, () => everything);
	page.on("POST", /^\/api\//, () => ({ ok: true }));
	const listed = () => page.calls.filter((c) => c.path === "/api/connections").length;
	const after = async (hash: string, ev: object) => {
		page.calls.length = 0;
		page.location.hash = hash;
		onEvent(ev);
		await timers.run();
		return listed();
	};
	assert.equal(await after("#/settings/apps", { source: "bots", type: "connection.changed", persona: null, data: {} }), 1, "a connection changed while Apps is open");
	assert.equal(await after("#/p/ops/setup", { source: "bots", type: "connection.changed", persona: null, data: {} }), 1, "and while a Setup page is");
	assert.equal(await after("#/", { source: "bots", type: "connection.changed", persona: null, data: {} }), 0, "a page that does not show apps does not ask");
	assert.equal(await after("#/settings/apps", { source: "bots", type: "personas.changed", persona: null }), 0, "never on a persona refresh");
	assert.equal(await after("#/p/ops/setup", { source: "bots", type: "run.finished", persona: "ops" }), 0, "nor on a run");
	page.location.hash = "#/settings/apps";
	page.calls.length = 0;
	await load();
	assert.equal(listed(), 1, "a full load asks once");
	page.calls.length = 0;
	await loadSetup("ops");
	assert.deepEqual(page.calls.map((c) => c.path), ["/api/personas/ops/setup"], "loadSetup no longer asks for connections on every persona refresh");
});
