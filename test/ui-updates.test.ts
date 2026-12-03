// The Updates card on Settings, System, and the sign-in link of `bots open`: the real modules over a fake document and a fake fetch.
import assert from "node:assert/strict";
import { test } from "node:test";
import { findAll, fire, mod, pageText, persona, startPage } from "./ui-dom.ts";

const view = (over: Record<string, unknown> = {}) => ({ kind: "installed", version: "1.2.0", tag: "v1.2.0", repo: "someone/bots", why_not: null, previous: null, latest: null, available: false, checked_at: null, error: null, ...over });
const settings = (update: unknown) => ({
	model: { configured: false, state: "unreachable", why: "no model" },
	plugins: { key: "absent", items: [], missing: [] },
	computer: { version: "1.2.0", sha: null, house: "~/Bots", started_at: "a", secrets: { kind: "keychain" } },
	update,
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

