// The routes behind `bots open` and the Updates card: a one-time sign-in code traded for the token by this computer's browser only, and
// POST /api/settings/update, which updates an installed copy and restarts as Apply and restart does. The update itself is a stand-in here
// (test/release.test.ts covers it).
import assert from "node:assert/strict";
import { test } from "node:test";
import { until } from "./helpers.ts";
import { rig, TOKEN } from "./settings-rig.ts";
import type { Copy } from "../src/release.ts";

const INSTALLED: Copy = { kind: "installed", root: "/x/bots", tag: "v1.2.0", dir: "/x/bots/versions/v1.2.0" };

test("a sign-in code is made only with the token, is traded once for the token, and only by this computer's own browser", async () => {
	const r = await rig();
	try {
		assert.equal((await r.call("POST", "/api/signin/code", {}, { token: false })).status, 401);
		const made = await r.call("POST", "/api/signin/code", {});
		assert.equal(made.status, 200);
		assert.match(made.body.code, /^[A-Za-z0-9_-]{32}$/);
		assert.equal(made.headers["cache-control"], "no-store");
		const from = (code: string, headers: Record<string, string> = {}) => r.call("POST", "/api/signin", { code }, { token: false, headers });
		const tailnet = await from(made.body.code, { "x-forwarded-for": "100.64.0.9" });
		assert.equal(tailnet.status, 403);
		assert.match(tailnet.body.error, /works only in a browser on the computer bots runs on/);
		const ok = await from(made.body.code);
		assert.deepEqual([ok.status, ok.body.token], [200, TOKEN]);
		const again = await from(made.body.code);
		assert.equal(again.status, 410);
		assert.match(again.body.error, /used already or is too old\. Run bots open again\./);
		assert.equal((await from("not-a-code-at-all-not-a-code")).status, 410);
		assert.equal((await r.call("POST", "/api/signin", undefined, { token: false, raw: "{nope" })).status, 400);
	} finally {
		await r.close();
	}
});

test("the 403 for a tailnet trade comes before the code is looked at, so a refused try does not burn the code", async () => {
	const r = await rig();
	try {
		const code = (await r.call("POST", "/api/signin/code", {})).body.code;
		assert.equal((await r.call("POST", "/api/signin", { code }, { token: false, headers: { origin: "http://evil.example" } })).status, 403);
		assert.equal((await r.call("POST", "/api/signin", { code }, { token: false })).status, 200);
	} finally {
		await r.close();
	}
});

test("GET /api/settings carries the update view; a clone is told to use git and the route refuses to update it", async () => {
	const r = await rig({ hooks: { copy: { kind: "git", dir: "/src/bots" } } });
	try {
		const got = await r.get();
		assert.equal(got.body.update.kind, "git");
		assert.match(got.body.update.why_not, /git pull, then npm ci/);
		r.age();
		const a = await r.call("POST", "/api/settings/update", { to: null });
		assert.equal(a.status, 409);
		assert.match(a.body.error, /git clone/);
		assert.equal(r.restarts.length, 0);
	} finally {
		await r.close();
	}
});

test("update: an installed copy under a supervisor updates, answers 202 and restarts once; nothing starts while it works", async () => {
	const asked: (string | undefined)[] = [];
	let held = false;
	const r = await rig({
		hooks: {
			copy: INSTALLED,
			update: async (_c, to) => {
				asked.push(to);
				held = (r.rt as unknown as { restartHold: boolean }).restartHold;
				return { from: "v1.2.0", to: "v1.3.0" };
			},
		},
	});
	try {
		r.age();
		const a = await r.call("POST", "/api/settings/update", { to: null });
		assert.equal(a.status, 202);
		assert.equal(a.body.to, "v1.3.0");
		assert.match(a.body.said, /bots v1\.3\.0 is installed and bots is restarting on it\. If it does not stay up, bots goes back to v1\.2\.0 by itself\./);
		assert.deepEqual(asked, [undefined]);
		assert.equal(held, true, "the runtime held new work while the update ran");
		await until(() => r.restarts.length === 1, 2000, "the restart");
	} finally {
		await r.close();
	}
});

test("update: refused in the first two minutes and while work runs, before anything is downloaded; a failed update releases the hold", async () => {
	let calls = 0;
	const r = await rig({ hooks: { copy: INSTALLED, update: async () => { calls++; throw new Error("GitHub answered 503 when asked for the latest release of someone/bots."); } } });
	try {
		const soon = await r.call("POST", "/api/settings/update", { to: null });
		assert.equal(soon.status, 409);
		assert.equal(calls, 0);
		r.age();
		const failed = await r.call("POST", "/api/settings/update", { to: "v1.1.0" });
		assert.equal(failed.status, 409);
		assert.match(failed.body.error, /GitHub answered 503/);
		assert.equal((r.rt as unknown as { restartHold: boolean }).restartHold, false);
		assert.equal(r.restarts.length, 0);
		assert.equal((await r.call("POST", "/api/settings/update", { to: 3 })).status, 400);
		assert.equal((await r.call("POST", "/api/settings/update", { to: null }, { headers: { "x-forwarded-for": "100.64.0.9" } })).status, 403);
	} finally {
		await r.close();
	}
});

test("update: work that began while it installed stops the restart; the new version stays installed and Update again restarts once idle", async () => {
	let calls = 0;
	const r = await rig({
		hooks: {
			copy: INSTALLED,
			update: async () => {
				calls++;
				if (calls === 1) r.rt.jobs.running.set("ops/nightly", { stop() {}, done: Promise.resolve() });
				return { from: "v1.2.0", to: "v1.3.0" };
			},
		},
	});
	try {
		r.age();
		const a = await r.call("POST", "/api/settings/update", { to: null });
		assert.equal(a.status, 409, JSON.stringify(a.body));
		assert.equal(a.body.installed, "v1.3.0");
		assert.match(a.body.error, /^bots v1\.3\.0 is installed, but bots started work while it was installing \(the script ops\/nightly is running\), so it did not restart\. Press Update again when bots is idle/);
		await new Promise((res) => setTimeout(res, 100));
		assert.equal(r.restarts.length, 0);
		assert.equal((r.rt as unknown as { restartHold: boolean }).restartHold, false, "the hold is released");
		// Still busy: refused before anything is asked of the update.
		assert.equal((await r.call("POST", "/api/settings/update", { to: null })).status, 409);
		assert.equal(calls, 1);
		r.rt.jobs.running.delete("ops/nightly");
		const again = await r.call("POST", "/api/settings/update", { to: null });
		assert.equal(again.status, 202, JSON.stringify(again.body));
		await until(() => r.restarts.length === 1, 2000, "the restart");
	} finally {
		await r.close();
	}
});

test("update with nothing to restart bots: the new version is ready and the owner is told to restart by hand", async () => {
	const r = await rig({ hooks: { copy: INSTALLED, supervisor: () => ({ state: "none" }), update: async () => ({ from: "v1.2.0", to: "v1.3.0" }) } });
	try {
		r.age();
		const a = await r.call("POST", "/api/settings/update", { to: null });
		assert.equal(a.status, 200);
		assert.equal(a.body.by_hand, true);
		assert.match(a.body.said, /stop it and start it again to run v1\.3\.0/);
		assert.equal(r.restarts.length, 0);
	} finally {
		await r.close();
	}
});

test("GET /api/update asks GitHub only with ?check=1, and keeps the answer for ten minutes", async () => {
	let asked = 0;
	const r = await rig({
		hooks: {
			copy: INSTALLED,
			fetch: async () => {
				asked++;
				return { ok: true, status: 200, json: async () => ({ tag_name: "v1.3.0", html_url: "https://example.invalid/r" }), text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
			},
		},
	});
	try {
		const plain = await r.call("GET", "/api/update");
		assert.equal(plain.body.latest, null);
		assert.equal(asked, 0);
		const checked = await r.call("GET", "/api/update?check=1");
		assert.equal(checked.body.available, true);
		assert.equal(checked.body.latest.tag, "v1.3.0");
		await r.call("GET", "/api/update?check=1");
		assert.equal(asked, 1, "cached");
		assert.equal((await r.call("GET", "/api/update")).body.latest.tag, "v1.3.0", "the cached answer shows without asking");
		r.clock.t += 11 * 60_000;
		await r.call("GET", "/api/update?check=1");
		assert.equal(asked, 2);
	} finally {
		await r.close();
	}
});
