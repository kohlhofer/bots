// State the browser manager (src/browser.ts) keeps: the active tab after the last tab goes, a dialog whose answer failed,
// and the socket folders a killed process leaves. Against the fake container tool and guest (test/browser-fake.ts).
import assert from "node:assert/strict";
import { LEGACY_OWNER } from "../src/owner.ts";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Browsers, Refused, type BrowsersOptions } from "../src/browser.ts";
import { fakeContainer } from "./browser-fake.ts";
import { makeHouse, until } from "./helpers.ts";

const dirs: string[] = [];
const all: Browsers[] = [];
after(async () => {
	for (const b of all) await b.closeAll().catch(() => {});
	for (const d of dirs) {
		await new Promise((res) => execFile(path.join(d, "container"), ["ls"], res));
		fs.rmSync(d, { recursive: true, force: true });
	}
});

const URL1 = "https://example.com/";
const RUN = "run-1";
const PAGE = { title: "Tasca", url: URL1, text: "", links: [], ax: [] };

function rig(spec: object = { pages: { [URL1]: PAGE } }, extra: Partial<BrowsersOptions> = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-state-"));
	const tmp = fs.mkdtempSync("/tmp/bbt-");
	dirs.push(dir, tmp);
	fs.writeFileSync(path.join(dir, "spec.json"), JSON.stringify(spec));
	const b = new Browsers({ owner: LEGACY_OWNER, log: () => {}, root: makeHouse({}).root, cli: [fakeContainer(dir)], platform: "darwin-arm64", tmp, stepMs: 400, startMs: 8000, ...extra });
	all.push(b);
	return { b, dir, tmp };
}

type Tab = { id: string; targetId: string; stopped?: boolean; dialog?: unknown };
type Inner = {
	live: Map<string, { active?: Tab; targetId?: string; sessionId?: string; tabs: Tab[]; misses: number; cdp: { send(m: string, p: object): Promise<unknown> } }>;
	create(l: unknown): Promise<string>;
	tabFor(l: unknown, id: string): Promise<Tab>;
};
const inner = (b: Browsers) => b as unknown as Inner;
const closeTab = async (b: Browsers, t: Tab) => {
	const l = inner(b).live.get(RUN)!;
	await l.cdp.send("Target.closeTarget", { targetId: t.targetId });
	await until(() => !l.tabs.includes(t), 3000, "the tab is gone");
};

test("when the last tab goes the active tab is cleared: a step says there is no tab, and open makes a fresh one without a miss", async () => {
	const { b } = rig();
	await b.open(RUN, "ops", URL1);
	const l = inner(b).live.get(RUN)!;
	const first = l.active!;
	await closeTab(b, first);
	assert.equal(l.active, undefined);
	assert.equal(l.targetId, undefined);
	assert.equal(l.sessionId, undefined);
	await assert.rejects(b.act(RUN, { action: "click", ref: "e1" } as never), (e: Error) => e instanceof Refused && e.message === "Not done: no tab is open in this browser. Use open to load a page.");
	const r = await b.open(RUN, "ops", URL1);
	assert.equal(r.ok, true);
	assert.notEqual(l.active, undefined);
	assert.notEqual(l.active, first);
	assert.equal(l.tabs.length, 1);
	assert.equal(l.misses, 0, "the dead session was not navigated");
});

test("a tab being closed is not the fallback: with another usable tab it is active, with none the active tab is cleared; tab_list and tab_switch skip it", async () => {
	const { b } = rig();
	await b.open(RUN, "ops", URL1);
	const l = inner(b).live.get(RUN)!;
	const first = l.active!;
	const second = await inner(b).tabFor(l, await inner(b).create(l));
	assert.equal(l.tabs.length, 2);
	second.stopped = true;
	const listed = (await b.act(RUN, { action: "tab_list" } as never)).text;
	assert.ok(listed.includes(first.id) && !listed.includes(second.id), listed);
	await assert.rejects(b.act(RUN, { action: "tab_switch", tab: second.id } as never), (e: Error) => e instanceof Refused);
	await closeTab(b, first);
	assert.equal(l.active, undefined, "the stopped tab did not become active");
	second.stopped = false;
	await b.open(RUN, "ops", URL1);
	const fresh = l.active!;
	assert.ok(fresh && fresh !== first && fresh !== second, "open made a fresh tab");
	const third = await inner(b).tabFor(l, await inner(b).create(l));
	await closeTab(b, fresh);
	assert.equal(l.active, second, "the first usable tab takes the place of the one that went");
	assert.equal(l.sessionId, (second as unknown as { sessionId: string }).sessionId);
	assert.ok(l.tabs.includes(third));
});

const DLG = { dialogOnLoad: { on: "dlg", type: "alert", message: "Hello" }, pages: { "https://example.com/dlg": PAGE } };

test("an answer to a dialog that failed leaves the dialog on the tab, so it can be answered again", async () => {
	const { b } = rig({ ...DLG, failOn: { sid: "S1", method: "Page.handleJavaScriptDialog" } });
	await b.open(RUN, "ops", "https://example.com/dlg");
	const l = inner(b).live.get(RUN)!;
	assert.ok(l.active!.dialog);
	await assert.rejects(b.act(RUN, { action: "dismiss_dialog" }));
	assert.ok(l.active!.dialog, "the page still holds it");
	await assert.rejects(b.act(RUN, { action: "click", ref: "e1" } as never), (e: Error) => e instanceof Refused && /dialog/.test(e.message), "later commands are told of the dialog, not left to time out");
	// The answer is attempted again, not refused as having no dialog to answer.
	await assert.rejects(b.act(RUN, { action: "dismiss_dialog" }), (e: Error) => /dialog/.test(e.message) && !/no dialog/i.test(e.message));
	assert.ok(l.active!.dialog);
});

test("an answer to a dialog that went through clears it", async () => {
	const { b } = rig(DLG);
	await b.open(RUN, "ops", "https://example.com/dlg");
	const r = await b.act(RUN, { action: "accept_dialog" });
	assert.equal(r.text.split("\n")[0], "[browser] Accepted the alert dialog.");
	assert.equal(inner(b).live.get(RUN)!.active!.dialog, undefined);
});

test("startup removes socket folders a killed process left, and only those: young ones, other names and live ones stay", async () => {
	const { b, tmp } = rig();
	await b.open(RUN, "ops", URL1);
	const live = inner(b).live.get(RUN) as unknown as { dir: string };
	assert.equal(path.dirname(live.dir), tmp);
	const old = new Date(Date.now() - 48 * 3600_000);
	const mk = (name: string, aged: boolean) => {
		const d = path.join(tmp, name);
		fs.mkdirSync(d);
		fs.writeFileSync(path.join(d, "s.sock"), "");
		if (aged) fs.utimesSync(d, old, old);
		return d;
	};
	const stale = mk("bb-stale1", true);
	const young = mk("bb-young1", false);
	const other = mk("xx-stale1", true);
	fs.utimesSync(live.dir, old, old);
	await b.reap();
	assert.equal(fs.existsSync(stale), false);
	assert.equal(fs.existsSync(young), true);
	assert.equal(fs.existsSync(other), true);
	assert.equal(fs.existsSync(live.dir), true, "this process's own folder is kept whatever its age");
});

test("with no tab left, read, snapshot and screenshot say so instead of counting a miss; a read of the last page from a cut still answers", async () => {
	const { b } = rig();
	await b.open(RUN, "ops", URL1);
	await b.read(RUN);
	const l = inner(b).live.get(RUN)!;
	await closeTab(b, l.active!);
	const none = (e: Error) => e instanceof Refused && e.message === "Not done: no tab is open in this browser. Use open to load a page.";
	await assert.rejects(b.read(RUN), none);
	await assert.rejects(b.snapshot(RUN), none);
	await assert.rejects(b.screenshot(RUN), none);
	assert.equal(l.misses, 0, "no page command went to a session that is gone");
	assert.equal((await b.read(RUN, 0)).ok, true);
});
