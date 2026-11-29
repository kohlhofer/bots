// Web Push (src/push.ts): the payload decrypts as a browser would (RFC 8291), the VAPID token verifies with the house's public key (RFC
// 8292), only a known push service's endpoint is taken, a rise in the approval count pushes once, and the routes keep a subscription in
// ~/.config/bots. The push service is a stand-in; nothing reaches the network.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { addSubscription, ApprovalPush, approvalNote, checkSubscription, encrypt, pushAll, readSubscriptions, vapid, vapidAuth } from "../src/push.ts";
import { rig } from "./settings-rig.ts";

const home = (t: { after(f: () => void): void }) => {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "bots-push-"));
	t.after(() => fs.rmSync(d, { recursive: true, force: true }));
	return d;
};

/** A browser's side: its key pair and auth secret, and the decryption a push service hands it. */
function browser() {
	const ua = crypto.createECDH("prime256v1");
	ua.generateKeys();
	const auth = crypto.randomBytes(16);
	const keys = { p256dh: ua.getPublicKey().toString("base64url"), auth: auth.toString("base64url") };
	const decrypt = (body: Buffer) => {
		const salt = body.subarray(0, 16);
		assert.equal(body.readUInt32BE(16), 4096);
		const idlen = body.readUInt8(20);
		const asPublic = body.subarray(21, 21 + idlen);
		const shared = ua.computeSecret(asPublic);
		const ikm = Buffer.from(crypto.hkdfSync("sha256", shared, auth, Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPublic]), 32));
		const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
		const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
		const data = body.subarray(21 + idlen);
		const d = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
		d.setAuthTag(data.subarray(data.length - 16));
		const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
		assert.equal(plain.at(-1), 2, "the last record's delimiter");
		return plain.subarray(0, -1).toString("utf8");
	};
	return { keys, decrypt };
}

const ENDPOINT = "https://web.push.apple.com/QGx-abc123";

test("a push decrypts with the browser's keys, and the VAPID token is ES256 for the endpoint's origin, signed by the house's key", (t) => {
	const b = browser();
	assert.equal(b.decrypt(encrypt(Buffer.from('{"title":"hi"}'), b.keys)), '{"title":"hi"}');
	const env = { HOME: home(t) };
	const v = vapid(env);
	assert.equal(vapid(env).publicKey, v.publicKey, "made once");
	assert.equal(fs.statSync(path.join(env.HOME, ".config", "bots", "push-vapid.json")).mode & 0o777, 0o600);
	const header = vapidAuth(ENDPOINT, v, Date.UTC(2026, 10, 28));
	const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header)!;
	assert.equal(m[4], v.publicKey);
	const claims = JSON.parse(Buffer.from(m[2], "base64url").toString());
	assert.equal(claims.aud, "https://web.push.apple.com");
	assert.equal(claims.exp, Date.UTC(2026, 10, 28) / 1000 + 12 * 3600);
	const raw = Buffer.from(v.publicKey, "base64url");
	const pub = crypto.createPublicKey({ key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") }, format: "jwk" });
	assert.ok(crypto.verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(m[3], "base64url")));
});

test("only a known push service's https endpoint with a browser's keys is taken", () => {
	const keys = browser().keys;
	assert.equal(checkSubscription({ endpoint: ENDPOINT, keys }), undefined);
	assert.equal(checkSubscription({ endpoint: "https://fcm.googleapis.com/fcm/send/x", keys }), undefined);
	assert.match(checkSubscription({ endpoint: "https://evil.example/push", keys }) ?? "", /not a known push service/);
	assert.match(checkSubscription({ endpoint: "http://web.push.apple.com/x", keys }) ?? "", /plain https/);
	assert.match(checkSubscription({ endpoint: "https://apple.com.evil.example/x", keys }) ?? "", /not a known push service/);
	assert.match(checkSubscription({ endpoint: ENDPOINT, keys: { p256dh: "AAAA", auth: keys.auth } }) ?? "", /not a browser's/);
	assert.match(checkSubscription(null) ?? "", /endpoint, keys/);
});

test("a rise in waiting approvals pushes once with the count; the first count and a fall push nothing; a gone subscription is dropped", async (t) => {
	const sent: { title: string; body: string }[] = [];
	let n = 2;
	const w = new ApprovalPush(() => n, async (note) => sent.push(note));
	w.tick();
	assert.equal(sent.length, 0, "what waited at the start is not pushed");
	n = 3;
	w.tick();
	n = 1;
	w.tick();
	assert.deepEqual(sent, [approvalNote(1, 3)]);
	assert.equal(sent[0].title, "An approval is waiting");
	const env = { HOME: home(t) };
	const b = browser();
	addSubscription({ endpoint: ENDPOINT, keys: b.keys }, "iPhone", new Date(), env);
	addSubscription({ endpoint: "https://fcm.googleapis.com/fcm/send/old", keys: b.keys }, "Android", new Date(), env);
	const bodies: string[] = [];
	const fetcher = (async (url: string, init: { body: Uint8Array; headers: Record<string, string> }) => {
		assert.equal(init.headers["content-encoding"], "aes128gcm");
		bodies.push(b.decrypt(Buffer.from(init.body)));
		return new Response("", { status: url.includes("/old") ? 410 : 201 });
	}) as unknown as typeof fetch;
	const out = await pushAll(approvalNote(2, 2), { env, fetch: fetcher });
	assert.deepEqual(out.map((x) => x.status), [201, 410]);
	assert.deepEqual(JSON.parse(bodies[0]), { title: "2 approvals are waiting", body: "2 wait in all. Open them to see exactly what would happen.", url: "/#/approvals" });
	assert.deepEqual(readSubscriptions(env).map((x) => x.label), ["iPhone"], "the gone one is dropped");
});

test("the routes: the key, a subscription kept 0600 in ~/.config/bots and dropped, and the app files served without the token", async () => {
	const b = browser();
	const r = await rig({ hooks: {} });
	try {
		const key = await r.call("GET", "/api/push");
		assert.equal(Buffer.from(key.body.key, "base64url").length, 65);
		assert.equal((await r.call("GET", "/api/push", undefined, { token: false })).status, 401);
		assert.equal((await r.call("POST", "/api/push/subscribe", { subscription: { endpoint: "https://evil.example/x", keys: b.keys } })).status, 400);
		const on = await r.call("POST", "/api/push/subscribe", { subscription: { endpoint: ENDPOINT, keys: b.keys }, label: "iPhone" });
		assert.deepEqual(on.body, { on: true });
		const file = path.join(r.home, ".config", "bots", "push-subscriptions.json");
		assert.equal(fs.statSync(file).mode & 0o777, 0o600);
		assert.deepEqual((await r.call("GET", "/api/push")).body.devices.map((d: { label: string }) => d.label), ["iPhone"]);
		assert.deepEqual((await r.call("POST", "/api/push/unsubscribe", { endpoint: ENDPOINT })).body, { removed: true });
		for (const [route, type] of [["/sw.js", /javascript/], ["/manifest.webmanifest", /manifest\+json/], ["/icon-192.png", /image\/png/]] as const) {
			const got = await r.call("GET", route, undefined, { token: false });
			assert.equal(got.status, 200, route);
			assert.match(String(got.headers["content-type"]), type);
		}
		assert.equal((await r.call("GET", "/sw.js", undefined, { token: false })).headers["service-worker-allowed"], "/");
		const page = await r.call("GET", "/", undefined, { token: false });
		assert.match(String(page.headers["content-security-policy"]), /manifest-src 'self'; worker-src 'self'/);
	} finally {
		await r.close();
	}
});
