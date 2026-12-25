// Devices (src/devices.ts, src/web-devices.ts): a browser let in with a token of its own from a link that works once, removed alone, and
// Sign out everywhere, which also replaces this computer's token. The file is ~/.config/bots/devices.json of a scratch home.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Devices, devicesFile, LINK_MS, linkOrigins, MAX_LINKS, nameProblem } from "../src/devices.ts";
import { ownerOnly, PluginWeb } from "../src/plugin-web.ts";
import { addSubscription, readSubscriptions } from "../src/push.ts";
import { rig, TOKEN } from "./settings-rig.ts";

const YAML = "concurrency: 1\nallowed_hosts: [bots.tail.ts.net]\n";
const TAILNET = { host: "bots.tail.ts.net", "tailscale-user-login": "sam@example.com", origin: "https://bots.tail.ts.net" };
const as = (token: string, more: Record<string, string> = {}) => ({ token: false as const, headers: { authorization: `Bearer ${token}`, ...more } });
const SUB = (n: number) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, keys: { p256dh: Buffer.alloc(65, 4).toString("base64url"), auth: Buffer.alloc(16, 1).toString("base64url") } });

test("the store: a link is traded once for a token whose hash alone is kept, a device is found by its token, and removing it shuts it out", () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-dev-"));
	const clock = { t: Date.parse("2026-12-20T10:00:00Z") };
	const d = new Devices(home, { now: () => clock.t });
	assert.match(nameProblem("")!, /Give the device a name/);
	assert.match(nameProblem("x".repeat(41))!, /one plain line/);
	assert.match(nameProblem("a\u202eb")!, /one plain line/);
	assert.deepEqual(d.link("  "), { error: "Give the device a name, such as My phone.", status: 400 });
	const made = d.link(" My phone ");
	assert.ok("code" in made);
	assert.equal(d.waiting(made.code), true);
	const got = d.trade(made.code)!;
	assert.match(got.token, /^[a-f0-9]{64}$/);
	assert.equal(got.device.name, "My phone");
	assert.equal(d.trade(made.code), undefined, "a code works once");
	const text = fs.readFileSync(devicesFile(home), "utf8");
	assert.ok(!text.includes(got.token), "the token is not kept");
	assert.equal(fs.statSync(devicesFile(home)).mode & 0o777, 0o600);
	assert.equal(d.find(got.token)?.id, got.device.id);
	assert.equal(d.find("f".repeat(64)), undefined);
	assert.equal(d.find("not a token"), undefined);
	// The day it was last used is written when the day changes, and another process's change is read.
	clock.t += 26 * 3_600_000;
	d.find(got.token);
	assert.equal(new Devices(home).list()[0].seen, "2026-12-21");
	// A link that is too old is gone, and at most MAX_LINKS wait.
	const old = d.link("Late");
	assert.ok("code" in old);
	clock.t += LINK_MS;
	assert.equal(d.trade(old.code), undefined);
	for (let i = 0; i < MAX_LINKS; i++) assert.ok("code" in d.link(`n${i}`));
	assert.equal((d.link("one more") as { status: number }).status, 429);
	assert.equal(d.revoke(got.device.id), true);
	assert.equal(d.revoke(got.device.id), false);
	assert.equal(d.find(got.token), undefined);
	assert.deepEqual(linkOrigins(["bots.tail.ts.net", "box.tail.ts.net:443", "192.168.1.4:7766", "localhost:7766"], 7766, "127.0.0.1:7766"), ["https://bots.tail.ts.net", "https://box.tail.ts.net", "http://192.168.1.4:7766", "http://127.0.0.1:7766"]);
	assert.deepEqual(linkOrigins(["bots.tail.ts.net"], 7766, "bots.tail.ts.net"), ["https://bots.tail.ts.net"]);
});

test("a link from Settings lets another device in with its own token; it is listed, it cannot manage devices from elsewhere, and Remove shuts it out alone", async () => {
	const r = await rig({ yaml: YAML });
	try {
		const first = await r.call("GET", "/api/devices");
		assert.deepEqual([first.status, first.body.devices, first.body.current, first.body.can], [200, [], null, true]);
		assert.deepEqual(first.body.origins, ["https://bots.tail.ts.net", `http://127.0.0.1:${r.port}`]);
		assert.equal((await r.call("POST", "/api/devices/link", { name: "" })).status, 400);
		const link = await r.call("POST", "/api/devices/link", { name: "My phone" });
		assert.equal(link.status, 200);
		assert.equal(link.headers["cache-control"], "no-store");
		assert.equal(link.body.links[0].url, `https://bots.tail.ts.net/#/signin/${link.body.code}`);
		// The phone trades it on the tailnet address, with no token: the link is the secret, and it works once.
		const trade = await r.call("POST", "/api/signin", { code: link.body.code }, { token: false, headers: TAILNET });
		assert.equal(trade.status, 200);
		const phone: string = trade.body.token;
		assert.notEqual(phone, TOKEN);
		assert.equal((await r.call("POST", "/api/signin", { code: link.body.code }, { token: false, headers: TAILNET })).status, 410);
		// Its token works like the computer's, and the page's own token is still refused as a secret typed into it.
		assert.equal((await r.call("GET", "/api/approvals", undefined, as(phone, TAILNET))).status, 200);
		const list = await r.call("GET", "/api/devices", undefined, as(phone, TAILNET));
		assert.deepEqual([list.body.devices.length, list.body.devices[0].name, list.body.current, list.body.can], [1, "My phone", trade.body.device, true]);
		assert.equal("hash" in list.body.devices[0], false);
		assert.match((await r.call("POST", "/api/settings/model/key", { file: "model_key", key: phone }, as(phone, TAILNET))).body.error, /this page's own access token/);
		// From an address that is not the owner's own device (no tailnet identity), it reads and may remove itself, nothing else.
		const far = { host: "bots.tail.ts.net" };
		assert.equal((await r.call("GET", "/api/devices", undefined, as(phone, far))).body.can, false);
		assert.equal((await r.call("POST", "/api/devices/link", { name: "Another" }, as(phone, far))).status, 403);
		assert.equal((await r.call("POST", "/api/devices/signout", { confirm: true }, as(phone, far))).status, 403);
		// A second device, removed from the computer: the first keeps working, and the removed one's notifications go.
		const two = await r.call("POST", "/api/devices/link", { name: "Tablet" });
		const tablet = await r.call("POST", "/api/signin", { code: two.body.code }, { token: false, headers: TAILNET });
		addSubscription(SUB(1), "tablet", new Date(), { HOME: r.home }, tablet.body.device);
		addSubscription(SUB(2), "phone", new Date(), { HOME: r.home }, trade.body.device);
		assert.equal((await r.call("POST", `/api/devices/${tablet.body.device}/revoke`, {}, as(phone, far))).status, 403, "not another device, from elsewhere");
		assert.deepEqual((await r.call("POST", `/api/devices/${tablet.body.device}/revoke`, {})).body, { removed: true, self: false, agents: 0 });
		assert.equal((await r.call("GET", "/api/approvals", undefined, as(tablet.body.token, TAILNET))).status, 401);
		assert.equal((await r.call("GET", "/api/approvals", undefined, as(phone, TAILNET))).status, 200);
		assert.deepEqual(readSubscriptions({ HOME: r.home }).map((s) => s.label), ["phone"]);
		assert.equal((await r.call("POST", `/api/devices/${tablet.body.device}/revoke`, {})).status, 404);
		assert.deepEqual((await r.call("POST", `/api/devices/${trade.body.device}/revoke`, {}, as(phone, far))).body, { removed: true, self: true, agents: 0 });
		assert.equal((await r.call("GET", "/api/approvals", undefined, as(phone, TAILNET))).status, 401);
	} finally {
		await r.close();
	}
});

test("Sign out everywhere asks first, removes every device, replaces this computer's token in the file and at once, and hands the new one only to a browser that held the old", async () => {
	const r = await rig({ yaml: YAML });
	try {
		const link = await r.call("POST", "/api/devices/link", { name: "My phone" });
		const phone = (await r.call("POST", "/api/signin", { code: link.body.code }, { token: false, headers: TAILNET })).body;
		addSubscription(SUB(1), "this computer", new Date(), { HOME: r.home });
		const ask = await r.call("POST", "/api/devices/signout", {});
		assert.deepEqual([ask.status, ask.body.needs_confirm], [200, true]);
		assert.equal((await r.call("GET", "/api/approvals", undefined, as(phone.token, TAILNET))).status, 200, "asking changes nothing");
		// A device that signs everything out is signed out too, and is not told the computer's token.
		const link2 = await r.call("POST", "/api/devices/link", { name: "Tablet" });
		const tablet = (await r.call("POST", "/api/signin", { code: link2.body.code }, { token: false, headers: TAILNET })).body;
		const waiting = await r.call("POST", "/api/devices/link", { name: "Never used" });
		const out = await r.call("POST", "/api/devices/signout", { confirm: true }, as(tablet.token, TAILNET));
		assert.deepEqual([out.status, out.body.signed_out, out.body.devices, "token" in out.body], [200, true, 2, false]);
		const file = fs.readFileSync(path.join(r.home, ".config", "bots", "token"), "utf8");
		assert.match(file, /^[a-f0-9]{64}$/);
		assert.notEqual(file, TOKEN);
		for (const t of [TOKEN, phone.token, tablet.token]) assert.equal((await r.call("GET", "/api/approvals", undefined, as(t))).status, 401);
		assert.equal((await r.call("GET", "/api/approvals", undefined, as(file))).status, 200);
		assert.equal((await r.call("POST", "/api/signin", { code: waiting.body.code }, { token: false, headers: TAILNET })).status, 410, "a link that waited is gone");
		assert.deepEqual(readSubscriptions({ HOME: r.home }), []);
		// This computer's browser, holding the token, gets the new one back and carries on.
		const again = await r.call("POST", "/api/devices/signout", { confirm: true }, as(file));
		assert.match(again.body.token, /^[a-f0-9]{64}$/);
		assert.equal(fs.readFileSync(path.join(r.home, ".config", "bots", "token"), "utf8"), again.body.token);
		assert.equal((await r.call("GET", "/api/approvals", undefined, as(again.body.token))).status, 200);
	} finally {
		await r.close();
	}
});

test("a code of bots open still answers this computer's token to this computer alone, and shown to another device it is not spent", async () => {
	const r = await rig({ yaml: YAML });
	try {
		const code = (await r.call("POST", "/api/signin/code", {})).body.code;
		const far = await r.call("POST", "/api/signin", { code }, { token: false, headers: TAILNET });
		assert.equal(far.status, 403);
		assert.deepEqual((await r.call("POST", "/api/signin", { code }, { token: false })).body, { token: TOKEN });
		const gone = await r.call("POST", "/api/signin", { code: "not-a-code-at-all-not-a-code" }, { token: false, headers: TAILNET });
		assert.equal(gone.status, 410);
		assert.match(gone.body.error, /Add a device in Settings/);
	} finally {
		await r.close();
	}
});

const AGENTS = path.join(import.meta.dirname, "..", "plugins", "mcp-server");
const LAN = { host: "192.168.1.4:7766", origin: "http://192.168.1.4:7766" };
const LAN_YAML = "concurrency: 1\nallowed_hosts: [bots.tail.ts.net, '192.168.1.4:7766']\n";

test("a lost device: its waiting links and the agents it let in go with it, others stay, and Sign out everywhere takes every agent", async () => {
	const r = await rig({ yaml: LAN_YAML, plugins: [AGENTS] });
	const signIn = async (name: string, by?: string) => (await r.call("POST", "/api/signin", { code: (await r.call("POST", "/api/devices/link", { name }, by ? as(by, TAILNET) : {})).body.code }, { token: false, headers: TAILNET })).body as { token: string; device: string };
	const add = (name: string, opts: object = {}) => r.call("POST", "/api/plugins/mcp-server/clients", { name }, opts);
	const asks = async (token: string) => (await r.call("POST", "/plugins/mcp-server/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { token: false, headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" } })).status;
	try {
		const phone = await signIn("My phone");
		// From an address that is not the owner's own device the core refuses, however the route is spelled.
		for (const route of ["clients", "/clients", "clients/", "%63lients"]) {
			const no = await r.call("POST", `/api/plugins/mcp-server/${route}`, { name: "Sneaky" }, as(phone.token, LAN));
			assert.equal(no.status, 403, route);
			assert.match(no.body.error, /your own devices through Tailscale Serve/);
		}
		const mine = (await add("Mine")).body as { token: string; client: { id: string } };
		const its = (await add("Its", as(phone.token, TAILNET))).body as { token: string };
		assert.deepEqual([await asks(mine.token), await asks(its.token)], [200, 200]);
		const tablet = await signIn("Tablet", phone.token);
		const waiting = (await r.call("POST", "/api/devices/link", { name: "Later" }, as(phone.token, TAILNET))).body.code;
		const kept = (await r.call("POST", "/api/devices/link", { name: "Kept" })).body.code;
		const seen = (await r.call("GET", "/api/devices")).body;
		assert.deepEqual(seen.devices.map((d: { name: string; by: unknown }) => [d.name, d.by]), [["My phone", null], ["Tablet", phone.device]]);
		assert.deepEqual(seen.access.map((a: Record<string, unknown>) => [a.plugin, a.name, a.kind, a.by]), [["mcp-server", "Mine", "agent", null], ["mcp-server", "Its", "agent", phone.device]]);
		assert.ok(!JSON.stringify(seen).includes("hash"));
		assert.deepEqual((await r.call("POST", `/api/devices/${phone.device}/revoke`, {})).body, { removed: true, self: false, agents: 1 });
		assert.deepEqual([await asks(mine.token), await asks(its.token)], [200, 401]);
		assert.equal((await r.call("POST", "/api/signin", { code: waiting }, { token: false, headers: LAN })).status, 410, "its waiting link is gone");
		assert.equal((await r.call("POST", "/api/signin", { code: kept }, { token: false, headers: LAN })).status, 200, "another's is not");
		assert.equal((await r.call("GET", "/api/approvals", undefined, as(tablet.token, TAILNET))).status, 200);
		// One alone, from the owner's own device only.
		const extra = (await add("Extra")).body as { token: string; client: { id: string } };
		assert.equal((await r.call("POST", `/api/devices/access/mcp-server/${extra.client.id}/revoke`, {}, as(tablet.token, LAN))).status, 403);
		assert.equal((await r.call("POST", `/api/devices/access/mcp-server/${extra.client.id}/revoke`, {})).status, 200);
		assert.equal((await r.call("POST", `/api/devices/access/mcp-server/${extra.client.id}/revoke`, {})).status, 404);
		assert.equal(await asks(extra.token), 401);
		assert.match((await r.call("POST", "/api/devices/signout", {})).body.error, /The agent you let in is shut out too and needs a new token\./);
		assert.equal(await asks(mine.token), 200, "asking changes nothing");
		assert.equal((await r.call("POST", "/api/devices/signout", { confirm: true })).body.agents, 1);
		assert.equal(await asks(mine.token), 401);
	} finally {
		await r.close();
	}
});

test("what a plugin that was off missed is made good at the next start; an unreadable devices file concludes nothing; what stays, stays", () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-dev-"));
	const clock = { t: Date.parse("2026-12-20T10:00:00Z") };
	const d = new Devices(home, { now: () => clock.t });
	const phone = d.trade((d.link("Phone") as { code: string }).code)!.device.id;
	let rows: { id: string; name: string; kind: string; added: string; by?: string | null; stays?: boolean }[] = [];
	const web = new PluginWeb({ port: 1, hostAllowed: () => true, holdsToken: () => false, now: () => clock.t, log: () => {} });
	web.start([{ name: "x", files: new Map(), pages: [], plugin: { start: () => ({ access: { list: () => rows, revoke: (id: string) => rows.length !== (rows = rows.filter((r) => r.id !== id)).length } }) } } as never], () => ({}) as never);
	const left = () => rows.map((r) => r.id);
	const row = (id: string, by: string | null | undefined, stays = false) => ({ id, name: id, kind: "agent", added: new Date(clock.t).toISOString(), ...(by === undefined ? {} : { by }), stays });
	rows = [row("old", undefined), row("here", null), row("phone", phone), row("gone", "ffffffffffff"), row("desk", null, true)];
	web.reconcile(undefined);
	assert.equal(rows.length, 5);
	web.reconcile(d.standing());
	assert.deepEqual(left(), ["old", "here", "phone", "desk"]);
	clock.t += 60_000;
	d.revokeAll();
	clock.t += 60_000;
	rows.push(row("new", null));
	assert.equal(new Devices(home).standing()?.out, "2026-12-20T10:01:00.000Z");
	d.trade((d.link("Next") as { code: string }).code);
	web.reconcile(new Devices(home).standing());
	assert.deepEqual(left(), ["desk", "new"], "the time is kept when a device is let in after");
	fs.writeFileSync(devicesFile(home), "{", { mode: 0o600 });
	assert.equal(new Devices(home).standing(), undefined);
	web.close();
});

test("ownerDevice: true covers every POST, a list its routes; one that cannot be read keeps the service from starting", () => {
	assert.equal(ownerOnly({ ownerDevice: true }, "POST", "actions/x"), true);
	assert.equal(ownerOnly({ ownerDevice: true }, "GET", "status"), false);
	const list = { ownerDevice: ["GET poll", "POST clients/*/revoke"] };
	assert.deepEqual([ownerOnly(list, "GET", "poll"), ownerOnly(list, "POST", "poll"), ownerOnly(list, "POST", "clients/A1/revoke"), ownerOnly(list, "POST", "clients//A1/revoke"), ownerOnly(list, "POST", "clients/revoke"), ownerOnly(list, "GET", "%")], [true, false, true, true, false, true]);
	assert.equal(ownerOnly({}, "POST", "x"), false);
	const logs: string[] = [];
	const web = new PluginWeb({ port: 1, hostAllowed: () => true, holdsToken: () => false, now: Date.now, log: (l) => logs.push(l) });
	web.start([{ name: "x", files: new Map(), pages: [], plugin: { start: () => ({ route: () => ({ body: 1 }), ownerDevice: ["clients"] }) } } as never], () => ({}) as never);
	assert.match(logs.join("\n"), /start failed: ownerDevice: "clients" is not such as/);
	assert.equal(web.service("x"), undefined);
	web.close();
});
