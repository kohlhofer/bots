// The Keychain write lock and the 20-in-ten-minutes limit of the secret routes: both are claimed in one step, after the body is read.
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { test } from "node:test";
import { connectionsOf } from "../src/connections.ts";
import { memoryStore, type SecretStore } from "../src/keychain.ts";
import { listen } from "../src/web.ts";
import { makeHouse, openRuntime, persona } from "./helpers.ts";

const TOKEN = "t".repeat(64);
const freePort = () =>
	new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const port = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(port));
		});
	});

/** A store whose set and delete take 100 ms, counting how many run at once. */
async function start() {
	const inner = memoryStore({ "gh.secret": "ghp_OLDsecret0123456789" });
	const m = { active: 0, max: 0, ops: 0, hasMs: 0 };
	const slow = async <T,>(f: () => Promise<T>) => {
		m.ops++;
		m.max = Math.max(m.max, ++m.active);
		await new Promise((r) => setTimeout(r, 100));
		try {
			return await f();
		} finally {
			m.active--;
		}
	};
	// A read that answers with what the Keychain held when it began, `hasMs` later.
	const has: SecretStore["has"] = async (c, sl) => {
		const v = await inner.has(c, sl);
		if (m.hasMs) await new Promise((r) => setTimeout(r, m.hasMs));
		return v;
	};
	const store: SecretStore = { ...inner, has, set: (c, s, v) => slow(() => inner.set(c, s, v)), delete: (c, s) => slow(() => inner.delete(c, s)) };
	const house = makeHouse({ dev: persona("D.") });
	const config = connectionsOf({ gh: { type: "api", base_url: "https://api.github.com", auth: { kind: "bearer" }, operations: { x: { method: "GET", path: "/x", read: true } } } });
	const { rt } = await openRuntime(house, [], { connections: { config, secrets: store } });
	const port = await freePort();
	const web = await listen({ ...rt.config, port, allowedHosts: [] }, TOKEN);
	web.attach(rt);
	/** A request whose body, when there is one, arrives `bodyAfter` ms after its headers. */
	const send = (method: string, body?: string, bodyAfter = 0) =>
		new Promise<number>((resolve, reject) => {
			const headers: Record<string, string> = { host: `127.0.0.1:${port}`, authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
			if (body) headers["content-length"] = String(Buffer.byteLength(body));
			const req = http.request({ host: "127.0.0.1", port, path: "/api/connections/gh/secrets/secret", method, headers }, (res) => {
				res.resume();
				res.on("end", () => resolve(res.statusCode!));
			});
			req.on("error", reject);
			if (body && bodyAfter) {
				req.flushHeaders();
				setTimeout(() => req.end(body), bodyAfter);
			} else req.end(body);
		});
	const list = () =>
		new Promise<{ connections: { name: string; slots: { slot: string; set: boolean }[] }[] }>((resolve, reject) => {
			http.get({ host: "127.0.0.1", port, path: "/api/connections", headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${TOKEN}` } }, (res) => {
				let text = "";
				res.on("data", (c) => (text += c));
				res.on("end", () => resolve(JSON.parse(text)));
			}).on("error", reject);
		});
	return { m, send, list, inner, close: async () => (await web.close(), await rt.close()) };
}

const NEW = JSON.stringify({ value: "ghp_NEWsecret0123456789" });

test("30 POSTs whose bodies arrive late: one Keychain write at a time, and refusals do not use up the 20", async () => {
	const s = await start();
	try {
		const statuses = await Promise.all(Array.from({ length: 30 }, () => s.send("POST", NEW, 300)));
		assert.equal(s.m.max, 1, "never two writes at once");
		assert.equal(statuses.filter((c) => c === 200).length, 1);
		assert.ok(statuses.every((c) => c === 200 || c === 429), statuses.join());
		assert.equal(s.m.ops, 1);
		// 29 refusals spent nothing: 19 more changes are still allowed.
		for (let i = 0; i < 19; i++) assert.equal(await s.send("POST", NEW), 200, `change ${i + 2}`);
		assert.equal(await s.send("POST", NEW), 429, "the 21st");
	} finally {
		await s.close();
	}
});

test("a DELETE that overlaps a set whose body is still on its way is not run beside it", async () => {
	const s = await start();
	try {
		const post = s.send("POST", NEW, 80);
		await new Promise((r) => setTimeout(r, 30));
		const del = s.send("DELETE");
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(await s.send("DELETE"), 429, "the lock is held by the first delete");
		const [p, d] = await Promise.all([post, del]);
		assert.deepEqual([p, d], [429, 200]);
		assert.equal(s.m.max, 1);
		assert.equal(await s.send("DELETE"), 200, "the lock is free again once the delete is done");
	} finally {
		await s.close();
	}
});

test("a listing that began before a change is not the answer to one asked after it", async () => {
	const s = await start();
	try {
		s.m.hasMs = 300;
		const before = s.list();
		await new Promise((r) => setTimeout(r, 30));
		s.m.hasMs = 0;
		assert.equal(await s.send("DELETE"), 200);
		const after = await s.list();
		assert.equal(after.connections[0].slots[0].set, false, "the delete is seen");
		assert.equal((await before).connections[0].slots[0].set, true, "the earlier one answered what it read");
	} finally {
		await s.close();
	}
});
