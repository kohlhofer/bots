// The Review tab of Settings: the cast with its Ask Admin buttons and a week's rows (moved from test/ui-review.test.ts; its stylesheet
// checks stay there).
import assert from "node:assert/strict";
import { test } from "vitest";
import { findAll, fire, pageText } from "../test/legacy-dom.ts";
import { persona, settle } from "../test/page.ts";
import { settingsShell } from "./test-shell.ts";

const castRow = (over: Record<string, unknown> = {}) => ({ persona: "ops", flagged: true, asked: false, flags: { idle: true }, evidence: { cron_runs: 0, runs: 0, bad_or_wrong: 0, prev_runs: 0, prev_bad_or_wrong: 0, overlap: [] }, ...over });

/** The Review tab, with the cast and the scorecards the test sets (the page's own loads answer empty). */
async function review(personas = [persona()]) {
	const s = await settingsShell(() => ({}), "#/", personas);
	s.on("GET", "/api/cast", () => ({ personas: [] }));
	s.on("GET", /^\/api\/outcomes/, () => ({ weeks: [] }));
	await s.go("#/settings/review");
	const view = () => s.root.querySelector("main.set-page")!;
	return { ...s, view };
}

test("the Review page: a route and a view over /api/outcomes", async () => {
	const s = await review();
	const { route } = await s.mod("router");
	assert.deepEqual(route(), { view: "review" }, "the route: a tab of Settings");
	assert.ok(s.calls.some((c) => c.path === "/api/outcomes?weeks=8"), "the page loads the scorecards");
	assert.deepEqual(s.S.review, []);
	assert.match(pageText(s.view()), /Nothing yet: a line is written for each persona/);
});

test("the cast: one Ask Admin button per flagged persona that posts to /api/cast/ask, and repeats and probation under a week's row", async () => {
	const s = await review([persona(), persona({ id: "dev", name: "Dev" }), persona({ id: "quiet", name: "Quiet" })]);
	s.S.cast = [castRow(), castRow({ persona: "dev", asked: true }), castRow({ persona: "quiet", flagged: false })];
	s.S.review = [{ id: "w1", at: "2026-11-09T09:00:00", lines: [{
		id: "l1", persona: "ops", verdict: "same", held: true, runs: 5, bad: 1, wrong: 0, good: 2, changes: [], skills: [],
		repeats: [{ count: 3, weeks: 2, signature: "timeout" }],
		probation: [{ name: "digest", watch: true, updated: "2026-11-02T09:00:00", bad_or_wrong: 2, n: 4, other_bad_or_wrong: 0, other_n: 8 }],
	}] }];
	await s.draw();
	const text = pageText(s.view());
	const buttons = findAll(s.view(), (n) => n.tag === "button" && /Ask Admin|Admin asked/.test(pageText(n)));
	assert.deepEqual(buttons.map((b) => pageText(b).trim()), ["Ask Admin to look", "Admin asked this week"], "only flagged personas get a row, with the button");
	assert.deepEqual(buttons.map((b) => !!b.attrs.disabled), [false, true], "disabled once asked this week");
	s.on("POST", "/api/cast/ask", () => ({ ok: true }));
	await fire(buttons[0], "click");
	const ask = s.calls.find((c) => c.path === "/api/cast/ask")!;
	assert.deepEqual(ask.body, { persona: "ops" }, "it posts the persona id");
	assert.match(text, /Keeps happening: 3 runs over 2 weeks ended with/, "a repeat shows under its row");
	assert.match(text, /On watch: digest/, "so does a skill on watch");
	assert.match(text, /it is not proof/);
});

test("the button is disabled while its request is in flight", async () => {
	const s = await review();
	s.S.cast = [castRow()];
	await s.draw();
	let release!: () => void;
	const gate = new Promise<void>((r) => { release = r; });
	s.on("POST", "/api/cast/ask", async () => { await gate; return { ok: true }; });
	s.on("GET", "/api/cast", () => ({ personas: [castRow({ asked: true })] }));
	const find = () => findAll(s.view(), (n) => n.tag === "button" && /Ask Admin|Admin asked/.test(pageText(n)))[0];
	const done = fire(find(), "click");
	await settle();
	assert.equal(!!find().attrs.disabled, true, "while the request is in flight");
	release();
	await done;
	await settle();
	assert.equal(!!find().attrs.disabled, true, "and, the cast reloaded, because it was asked this week");
});

test("a failed Ask Admin shows its error after the cast reloads, and an error never shows as Loading", async () => {
	const s = await review();
	const button = () => findAll(s.view(), (n) => n.tag === "button" && /Ask Admin|Admin asked/.test(pageText(n)))[0];
	for (const msg of ["nothing is flagged", "no admin persona", "not in the cast report"]) {
		s.S.cast = [castRow()];
		s.S.castError = "";
		await s.draw();
		s.on("POST", "/api/cast/ask", () => ({ status: 409, json: { error: msg } }));
		s.on("GET", "/api/cast", () => ({ personas: [] }));
		await fire(button(), "click");
		await settle();
		assert.equal(s.S.castError, msg, "the 409 message is kept once the reload has finished");
		assert.match(pageText(s.view()), new RegExp(msg), "and on screen");
	}
	s.S.cast = [castRow()];
	s.S.castError = "stale";
	await s.draw();
	s.on("POST", "/api/cast/ask", () => ({ ok: true }));
	s.on("GET", "/api/cast", () => ({ personas: [castRow()] }));
	await fire(button(), "click");
	await settle();
	assert.equal(s.S.castError, "", "a successful ask clears the line");
});

test("an error never shows as Loading; no error and nothing loaded yet does", async () => {
	// Reads that fail: each part says why, and neither says Loading.
	const failed = await settingsShell(() => ({}), "#/", [persona()]);
	failed.on("GET", "/api/cast", () => ({ status: 500, json: { error: "cast failed" } }));
	failed.on("GET", /^\/api\/outcomes/, () => ({ status: 500, json: { error: "review failed" } }));
	await failed.go("#/settings/review");
	const text = pageText(failed.root.querySelector("main.set-page")!);
	assert.match(text, /cast failed/);
	assert.match(text, /review failed/);
	assert.doesNotMatch(text, /Loading\./);
	// Reads that have not answered yet: each part says Loading.
	const waiting = await settingsShell(() => ({}), "#/", [persona()]);
	waiting.on("GET", "/api/cast", () => new Promise(() => {}));
	waiting.on("GET", /^\/api\/outcomes/, () => new Promise(() => {}));
	await waiting.go("#/settings/review");
	assert.equal((pageText(waiting.root.querySelector("main.set-page")!).match(/Loading\./g) ?? []).length, 2, "the cast and the scorecards, each");
});
