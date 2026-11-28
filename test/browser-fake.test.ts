// The fake guest of test/browser-fake.ts behaves as Chromium was measured to when pages are attached waiting and their document
// requests paused. The tests of the runtime (browser-page.test.ts, browser-veto.test.ts) stand on this, so it is pinned here
// with raw DevTools commands on the runtime's own connection and no runtime logic.
import assert from "node:assert/strict";
import { LEGACY_OWNER } from "../src/owner.ts";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Browsers } from "../src/browser.ts";
import { assertEveryPauseAnsweredOnce, fakeContainer } from "./browser-fake.ts";
import { makeHouse, until } from "./helpers.ts";

type Cdp = { send(m: string, p?: object, sid?: string, ms?: number): Promise<unknown>; on(fn: (e: { method: string; params: any; sessionId?: string }) => void): () => void };
type Ev = { method: string; params: any; sessionId?: string };

const rigs: { b: Browsers }[] = [];
const dirs: string[] = [];
after(async () => {
	for (const r of rigs) await r.b.closeAll().catch(() => {});
	for (const d of dirs) {
		await new Promise((res) => execFile(path.join(d, "container"), ["ls"], res));
		fs.rmSync(d, { recursive: true, force: true });
	}
});

const URL1 = "https://example.com/";
const RUN = "fake-1";
const POST = { method: "POST", url: "https://example.com/book" };

/** A browser on the fake guest with `spec`, its first tab open (armed by the runtime, as it always is), and the runtime's DevTools connection for raw commands. Once it is open the runtime's own handling of attached pages and of pauses is off, so a test answers them itself: these tests are about the fake. */
async function guest(spec: object) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-fake-"));
	const tmp = fs.mkdtempSync("/tmp/bbt-");
	dirs.push(dir, tmp);
	const bin = fakeContainer(dir);
	fs.writeFileSync(path.join(dir, "spec.json"), JSON.stringify({ pages: { [URL1]: { title: "A", url: URL1, text: "", links: [] } }, ...spec }));
	const b = new Browsers({ owner: LEGACY_OWNER, log: () => {}, root: makeHouse({}).root, cli: [bin], platform: "darwin-arm64", tmp, stepMs: 400, startMs: 8000 });
	rigs.push({ b });
	await b.open(RUN, "ops", URL1);
	Object.assign(b, { attached: () => {}, paused: () => {} });
	const live = (b as unknown as { live: Map<string, { cdp: Cdp; sessionId: string }> }).live.get(RUN)!;
	const events: Ev[] = [];
	live.cdp.on((e) => events.push(e));
	const log = (f: string) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), "utf8").split("\n").filter(Boolean) : []);
	const timedOut = (p: Promise<unknown>, ms = 150) => Promise.race([p.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), ms))]);
	// The first open went through the runtime's own arming: what a test looks at is what comes after it.
	const sent = () => log("sent.log").slice(1);
	return { dir, sent, cdp: live.cdp, sid: live.sessionId, events, log, timedOut, of: (method: string, sid?: string) => events.filter((e) => e.method === method && (sid === undefined || e.sessionId === sid)) };
}

const NODE = { 5: { box: [10, 10, 100, 20], inspect: { tag: "button" } } };
const release = (g: Awaited<ReturnType<typeof guest>>) => g.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 20, y: 20, button: "left" }, g.sid);

test("after a browser-level Target.setAutoAttach a created target arrives waiting for the debugger", async () => {
	const g = await guest({});
	assert.equal(g.of("Target.attachedToTarget").length, 0, "nothing attached by itself");
	await g.cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "page" }] });
	assert.match(g.log("autoattach.log").at(-1)!, /"waitForDebuggerOnStart":true/);
	const made = (await g.cdp.send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
	await until(() => g.of("Target.attachedToTarget").length === 1, 3000, "the target attached");
	const att = g.of("Target.attachedToTarget")[0].params;
	assert.equal(att.waitingForDebugger, true);
	assert.equal(att.targetInfo.targetId, made.targetId);
	assert.equal(typeof att.sessionId, "string");
});

test("a popup's Page, Network and Emulation commands are held until it runs, its first request is paused, not sent, and a failed request ends in frameStoppedLoading with no load", async () => {
	const g = await guest({ nodes: NODE, submitOn: { 5: { ...POST, popup: true } } });
	await release(g);
	await until(() => g.of("Target.attachedToTarget").length === 1, 3000, "the popup attached");
	const sid = g.of("Target.attachedToTarget")[0].params.sessionId as string;
	await g.cdp.send("Fetch.enable", { patterns: [{ resourceType: "Document" }] }, sid);
	const enable = g.cdp.send("Page.enable", {}, sid);
	const bypass = g.cdp.send("Network.setBypassServiceWorker", { bypass: true }, sid);
	assert.equal(await g.timedOut(Promise.all([enable, bypass])), true, "held while the page waits");
	assert.deepEqual(g.log("paused.log").slice(1), [], "nothing runs before the resume");
	await g.cdp.send("Runtime.runIfWaitingForDebugger", {}, sid);
	await Promise.all([enable, bypass]);
	await until(() => g.of("Fetch.requestPaused", sid).length === 1, 3000, "the first request paused");
	const paused = g.of("Fetch.requestPaused", sid)[0].params;
	assert.equal(paused.request.method, "POST");
	assert.equal(paused.resourceType, "Document");
	assert.deepEqual(g.of("Page.frameRequestedNavigation", sid), [], "a popup's first request has no reason (measured)");
	assert.deepEqual(g.sent(), [], "a paused request is not sent");
	await g.cdp.send("Fetch.failRequest", { requestId: paused.requestId, errorReason: "Aborted" }, sid);
	await until(() => g.of("Page.frameStoppedLoading", sid).length === 1, 3000, "the navigation ended");
	assert.deepEqual(g.of("Page.loadEventFired", sid), []);
	assert.deepEqual(g.sent(), []);
	assertEveryPauseAnsweredOnce(g.dir);
});

test("a navigation on a Fetch-enabled session is paused, replies and commits only after the continue, and a redirect pauses its next hop", async () => {
	const g = await guest({ redirect: { "https://example.com/go": "https://example.com/there" } });
	await g.cdp.send("Fetch.enable", { patterns: [{ resourceType: "Document" }] }, g.sid);
	const nav = g.cdp.send("Page.navigate", { url: "https://example.com/go" }, g.sid) as Promise<{ loaderId: string }>;
	await until(() => g.of("Fetch.requestPaused", g.sid).length === 1, 3000, "paused");
	assert.equal(await g.timedOut(nav), true, "no reply before the continue");
	assert.deepEqual(g.of("Page.frameNavigated", g.sid), []);
	const first = g.of("Fetch.requestPaused", g.sid)[0].params;
	await g.cdp.send("Fetch.continueRequest", { requestId: first.requestId }, g.sid);
	await until(() => g.of("Fetch.requestPaused", g.sid).length === 2, 3000, "the hop paused");
	const hop = g.of("Fetch.requestPaused", g.sid)[1].params;
	assert.equal(hop.redirectedRequestId, first.requestId);
	assert.equal(hop.request.url, "https://example.com/there");
	await g.cdp.send("Fetch.continueRequest", { requestId: hop.requestId }, g.sid);
	const done = await nav;
	await until(() => g.of("Page.frameNavigated", g.sid).length === 1, 3000, "committed");
	assert.equal(g.of("Page.frameNavigated", g.sid)[0].params.frame.loaderId, done.loaderId, "the commit carries the loaderId the reply gave");
	assert.deepEqual(g.sent(), ["GET https://example.com/go", "GET https://example.com/there"]);
	assertEveryPauseAnsweredOnce(g.dir);
});

test("a form the page sends after a key or on load is paused with the reason before it; with no Fetch on the session it is sent at once; a second answer is an error", async () => {
	const g = await guest({
		nodes: NODE,
		submitOn: { 5: { ...POST, reason: "formSubmissionPost", key: "Enter" } },
		submitOnLoad: { "https://example.com/auto": { method: "POST", url: "https://example.com/book", reason: "formSubmissionPost" } },
	});
	// With no Fetch on the session the form is sent.
	await g.cdp.send("Fetch.disable", {}, g.sid);
	await g.cdp.send("DOM.focus", { backendNodeId: 5 }, g.sid);
	await g.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", code: "Enter" }, g.sid);
	await until(() => g.sent().length === 1, 3000, "sent unpaused");
	assert.equal(g.sent()[0], "POST https://example.com/book");
	await g.cdp.send("Fetch.enable", { patterns: [{ resourceType: "Document" }] }, g.sid);
	await g.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", code: "Enter" }, g.sid);
	await until(() => g.of("Fetch.requestPaused", g.sid).length === 1, 3000, "paused after the key");
	const k = g.events.findIndex((e) => e.method === "Page.frameRequestedNavigation");
	assert.equal(g.events[k].params.reason, "formSubmissionPost");
	assert.ok(k < g.events.findIndex((e) => e.method === "Fetch.requestPaused"), "the reason comes first");
	const id = g.of("Fetch.requestPaused", g.sid)[0].params.requestId;
	await g.cdp.send("Fetch.failRequest", { requestId: id, errorReason: "Aborted" }, g.sid);
	await assert.rejects(g.cdp.send("Fetch.continueRequest", { requestId: id }, g.sid), /Invalid InterceptionId/);
	assert.equal(g.sent().length, 1, "the aborted form was not sent");
	// An autopost on load: the navigation is paused, then the form it sends.
	const nav = g.cdp.send("Page.navigate", { url: "https://example.com/auto" }, g.sid);
	await until(() => g.of("Fetch.requestPaused", g.sid).length === 2, 3000, "the page's navigation paused");
	await g.cdp.send("Fetch.continueRequest", { requestId: g.of("Fetch.requestPaused", g.sid)[1].params.requestId }, g.sid);
	await nav;
	await until(() => g.of("Fetch.requestPaused", g.sid).length === 3, 3000, "the form the page sent as it loaded paused");
	await g.cdp.send("Fetch.failRequest", { requestId: g.of("Fetch.requestPaused", g.sid)[2].params.requestId, errorReason: "Aborted" }, g.sid);
	await until(() => g.log("fetch.log").length === 5, 3000, "answered");
	// The one dup is the answer to a request that was answered already, which the helper reports.
	assert.throws(() => assertEveryPauseAnsweredOnce(g.dir), /not paused or was answered already/);
});

test("assertEveryPauseAnsweredOnce: a pause with no answer fails", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-fake-"));
	dirs.push(dir);
	fs.writeFileSync(path.join(dir, "paused.log"), "R1 S1 GET https://example.com/\nR2 S1 GET https://example.com/b\n");
	fs.writeFileSync(path.join(dir, "fetch.log"), "R1 S1 continue\n");
	assert.throws(() => assertEveryPauseAnsweredOnce(dir), /pause R2 was answered 0 times/);
	fs.appendFileSync(path.join(dir, "fetch.log"), "R2 S1 fail Aborted\n");
	assertEveryPauseAnsweredOnce(dir);
});
