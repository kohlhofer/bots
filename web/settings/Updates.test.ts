// The Updates and Notifications cards on Settings, System (moved from test/ui-updates.test.ts).
import assert from "node:assert/strict";
import { test } from "vitest";
import { findAll, fire, pageText } from "../test/legacy-dom.ts";
import { persona } from "../test/page.ts";
import { settingsShell } from "./test-shell.ts";

const view = (over: Record<string, unknown> = {}) => ({ kind: "installed", version: "1.2.0", tag: "v1.2.0", repo: "someone/bots", why_not: null, previous: null, latest: null, available: false, checked_at: null, error: null, ...over });
const settings = (update: unknown, check_updates?: unknown) => ({
	...(check_updates ? { edit: { local: true, writable: true, why_not: null, version: "v", candidate: null, staged: null, waiting: null, reverted: null, restart: {}, access: { port: 7801, bind: "127.0.0.1", allowed_hosts: [] }, fields: { check_updates, limits: [], plugins: [], owner: {}, model: { configured: false, providers: [] } } } } : {}),
	model: { configured: false, state: "unreachable", why: "no model" },
	plugins: { key: "absent", items: [], missing: [] },
	computer: { version: "1.2.0", sha: null, house: "~/Bots", started_at: "a", secrets: { kind: "keychain" } },
	update,
});

async function shell(_t: unknown, update: unknown, weekly?: unknown) {
	const s = await settingsShell(() => settings(update, weekly), "#/", [persona()]);
	await s.page.go("#/settings/system");
	const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); await s.draw(); };
	const button = (label: string) => findAll(s.root, (n) => n.tag === "button" && pageText(n).trim() === label)[0];
	return { ...s, text: () => pageText(s.root), button, settle };
}

test("Updates: what runs, Check asks GitHub through the server, and a newer release is offered with a confirmation before anything happens", async (t) => {
	const s = await shell(t, view());
	assert.match(s.text(), /Updates\s*Running\s*v1\.2\.0/);
	assert.match(s.text(), /bots version\s*bots 1\.2\.0/);
	s.page.on("GET", "/api/update?check=1", () => view({ latest: { tag: "v1.3.0", version: "1.3.0", url: "https://example.invalid/r", notes: "", published_at: null }, available: true, checked_at: "2026-11-27T10:00:00Z" }) as never);
	fire(s.button("Check for updates"), "click");
	await s.settle();
	assert.match(s.text(), /New version\s*v1\.3\.0\s*·\s*What changed/);
	fire(s.button("Update to v1.3.0"), "click");
	await s.settle();
	assert.match(s.text(), /Update to v1\.3\.0 now\?.*Your house, bots and settings stay as they are\. If it does not start, bots goes back to v1\.2\.0 by itself\./s);
	assert.equal(s.page.calls.filter((c) => c.method === "POST").length, 0, "nothing posted before the confirmation");
	s.page.on("POST", "/api/settings/update", () => ({ status: 202, json: { restarting: true, to: "v1.3.0", said: "bots v1.3.0 is installed and bots is restarting on it." } }));
	fire(s.button("Update and restart"), "click");
	await s.settle();
	const post = s.page.calls.find((c) => c.method === "POST");
	assert.deepEqual(post?.body, { to: "v1.3.0" });
	assert.match(s.text(), /bots v1\.3\.0 is installed and bots is restarting on it\./);
	assert.equal(s.button("Check for updates"), undefined, "no buttons while it restarts");
});

test("Updates: the newest says so, a refusal shows its sentence, a clone shows how to update with git, and the version before can be gone back to", async (t) => {
	const s = await shell(t, view({ previous: "v1.1.0" }));
	s.page.on("GET", "/api/update?check=1", () => view({ previous: "v1.1.0", latest: { tag: "v1.2.0", version: "1.2.0", url: "", notes: "", published_at: null }, available: false, checked_at: "2026-11-27T10:00:00Z" }) as never);
	fire(s.button("Check for updates"), "click");
	await s.settle();
	assert.match(s.text(), /This is the newest version, checked /);
	fire(s.button("Go back to v1.1.0"), "click");
	await s.settle();
	s.page.on("POST", "/api/settings/update", () => ({ status: 409, json: { error: "bots is not idle: ops. Restart when it finishes." } }));
	fire(s.button("Go back to v1.1.0 and restart"), "click");
	await s.settle();
	assert.deepEqual(s.page.calls.find((c) => c.method === "POST")?.body, { to: "v1.1.0" });
	assert.match(s.text(), /bots is not idle: ops\./);
	const c = await shell(t, view({ kind: "git", tag: null, why_not: "This copy of bots is a git clone. Update it with git: git pull, then npm ci, then restart bots." }));
	assert.match(c.text(), /Updates\s*This copy of bots is a git clone\./);
	assert.equal(c.button("Check for updates"), undefined);
	// A version before that cannot read the house (src/data-format.ts) is named, not offered.
	const b = await shell(t, view({ previous: "v1.1.0", previous_blocked: "bots v1.1.0 cannot read this house" }));
	assert.equal(b.button("Go back to v1.1.0"), undefined);
	assert.match(b.text(), /Going back to v1\.1\.0 is not offered: v1\.2\.0 changed how your house keeps its data, and v1\.1\.0 cannot read it\./);
});

test("Updates: the weekly look is off until the owner turns it on, says what it sends, and is staged like any setting", async (t) => {
	const s = await shell(t, view(), { file: null, running: null });
	assert.match(s.text(), /Every week\s*bots does not look by itself\s*Turn on/);
	assert.match(s.text(), /asks GitHub once a week for the newest version.*It sends nothing about you or your house\./);
	s.page.on("POST", "/api/settings/change", () => ({ status: 200, json: {} }));
	fire(s.button("Turn on"), "click");
	await s.settle();
	assert.deepEqual(s.page.calls.find((c) => c.method === "POST")?.body, { set: { check_updates: true } });
	const on = await shell(t, view(), { file: true, running: null });
	assert.match(on.text(), /bots looks for a new version by itself\s*· after restart\s*Turn off/);
	const set = await shell(t, view(), { file: true, running: true });
	assert.doesNotMatch(set.text(), /by itself\s*· after restart/);
});

test("Notifications: a browser that cannot get pushes is told why and how, and offers no button", async (t) => {
	const s = await shell(t, view());
	const st = await import("./Push.tsx");
	assert.equal(typeof st.PushSection, "function");
	await s.settle();
	await s.settle();
	assert.match(s.text(), /Notifications\s*This browser opened bots over plain http from another computer, so it cannot get notifications\./);
	assert.equal(s.button("Turn on notifications"), undefined);
});
