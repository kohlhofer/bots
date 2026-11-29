// The Updates card on Settings, System, and the sign-in link of `bots open`: the real modules over a fake document and a fake fetch.
import assert from "node:assert/strict";
import { test } from "node:test";
import { findAll, fire, loadMain, mod, pageText, persona, startPage } from "./ui-dom.ts";

const view = (over: Record<string, unknown> = {}) => ({ kind: "installed", version: "1.2.0", tag: "v1.2.0", repo: "someone/bots", why_not: null, previous: null, latest: null, available: false, checked_at: null, error: null, ...over });
const settings = (update: unknown) => ({
	model: { configured: false, state: "unreachable", why: "no model" },
	plugins: { key: "absent", items: [], missing: [] },
	computer: { version: "1.2.0", sha: null, house: "~/Bots", started_at: "a", secrets: { kind: "keychain" } },
	update,
});

async function shell(t: Parameters<typeof startPage>[0], update: unknown) {
	const started = await startPage(t);
	const root = started.page.mountRoot();
	await loadMain();
	const net = await mod("net");
	const { S } = await mod("state");
	const st = await mod("settings");
	st.resetUpdatesForTest();
	net.setToken("t");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	S.status = { running: [], pending: [], model: "ok" };
	started.page.on("GET", "/api/settings", () => settings(update) as never);
	await started.page.go("#/settings/system");
	const late = await mod("late");
	const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); late.rerender(); };
	const button = (label: string) => findAll(root, (n) => n.tag === "button" && pageText(n).trim() === label)[0];
	return { ...started, root, text: () => pageText(root), button, settle };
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
	assert.match(s.text(), /Update to v1\.3\.0 now\?.*Your house, personas and settings stay as they are\. If it does not start, bots goes back to v1\.2\.0 by itself\./s);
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

test("the sign-in link trades its code for the token, takes the code out of the address first, and says why when it fails", async (t) => {
	const { page } = await startPage(t);
	const net = await mod("net");
	net.resetForTest();
	const replaced: string[] = [];
	page.on("POST", "/api/signin", () => ({ json: { token: "tok-123" } }));
	assert.equal(await net.signInFromLink("#/home", (h: string) => replaced.push(h)), null, "not a sign-in link");
	const ok = await net.signInFromLink("#/signin/" + "a".repeat(32), (h: string) => replaced.push(h));
	assert.deepEqual(ok, { token: "tok-123" });
	assert.equal(net.token, "tok-123");
	assert.deepEqual(replaced, ["#/"]);
	assert.deepEqual(page.calls.at(-1)?.body, { code: "a".repeat(32) });
	page.on("POST", "/api/signin", () => ({ status: 410, json: { error: "This sign-in link was used already or is too old. Run bots open again." } }));
	const used = await net.signInFromLink("#/signin/" + "b".repeat(32), () => {});
	assert.match(used.error, /used already/);
});

test("Notifications: a browser that cannot get pushes is told why and how, and offers no button", async (t) => {
	const s = await shell(t, view());
	(await mod("settings")).resetPushForTest();
	const st = await mod("settings");
	assert.equal(typeof st.pushSection, "function");
	await s.settle();
	await s.settle();
	assert.match(s.text(), /Notifications\s*This browser opened bots over plain http from another computer, so it cannot get notifications\./);
	assert.equal(s.button("Turn on notifications"), undefined);
});
