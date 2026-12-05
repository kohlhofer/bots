// The Setup page's own edits of a persona (src/persona-settings.ts): its schedule, limits, conversation and instructions spliced into
// persona.md with every other byte kept, POST .../settings over a runtime on the faux provider, and the tailnet rule for Settings
// (fromOwnerDevice in src/web.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import type { House } from "../src/house.ts";
import { loadPersona } from "../src/persona.ts";
import { EditRefused } from "../src/persona-edit.ts";
import { withSettings } from "../src/persona-settings.ts";
import { sha256 } from "../src/proposal.ts";
import { fromOwnerDevice, listen } from "../src/web.ts";
import { makeHouse, openRuntime, persona } from "./helpers.ts";

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "ps-root-"));
const load = (t: string) => loadPersona(ROOT, "ps", t);
const set = (raw: string, s: Record<string, unknown>) => withSettings(raw, s, load).text;
const refused = (raw: string, s: Record<string, unknown>, reason?: string) =>
	assert.throws(
		() => withSettings(raw, s, load),
		(e: unknown) => e instanceof EditRefused && (reason === undefined || e.reason === reason),
	);
const doc = (fm: string, body = "Body.") => `---\n${fm}---\n${body}\n`;

test("each key is replaced where it is and nothing else changes, comments included; a missing key goes under bots:", () => {
	const raw = doc("description: x   # why\nbots:\n  # when\n  schedule: ['0 9 * * 1']   # weekly\n  timeout: 15m\n  tools: [oc]\n");
	assert.equal(set(raw, { schedule: ["45 6 * * *", "0 18 * * 1-5"] }), raw.replace("['0 9 * * 1']", '["45 6 * * *", "0 18 * * 1-5"]'));
	assert.equal(set(raw, { timeout: "25m" }), raw.replace("timeout: 15m", "timeout: 25m"));
	assert.equal(set(raw, { turns: 60, session: "fresh" }), raw.replace("bots:\n", "bots:\n  session: fresh\n  turns: 60\n"));
	assert.equal(set(raw, { schedule: [] }), raw.replace("['0 9 * * 1']", "[]"), "an empty schedule wakes only for messages");
	assert.equal(load(set(raw, { runs_per_hour: 4 })).runsPerHour, 4);
	// A schedule written as one string becomes a list of one.
	assert.equal(set(doc("bots:\n  schedule: '0 9 * * *'\n"), { schedule: ["0 10 * * *"] }), doc('bots:\n  schedule: ["0 10 * * *"]\n'));
});

test("daily_tokens: a cap is set or changed in place; null takes it to none of its own, and adds no line where there was none", () => {
	const raw = doc("description: x\nbots:\n  turns: 3\n");
	const capped = set(raw, { daily_tokens: 2_000_000 });
	assert.equal(load(capped).dailyTokens, 2_000_000);
	assert.equal(set(capped, { daily_tokens: 500 }), capped.replace("2000000", "500"));
	assert.equal(load(set(capped, { daily_tokens: null })).dailyTokens, undefined);
	assert.match(set(capped, { daily_tokens: null }), /daily_tokens: null/);
	assert.equal(set(raw, { daily_tokens: null }), raw, "nothing to take out: the file is the same");
	refused(raw, { daily_tokens: 0 }, "value");
	refused(raw, { daily_tokens: "lots" }, "value");
});

test("instructions replace the body only: the frontmatter stays byte for byte, a CRLF file keeps its endings, a leading blank line stays", () => {
	const raw = doc("description: x\nbots:\n  turns: 3\n", "Old line.\n\nMore.");
	assert.equal(set(raw, { instructions: "New line.\n---\nStill body.\n\n\n" }), "---\ndescription: x\nbots:\n  turns: 3\n---\nNew line.\n---\nStill body.\n");
	assert.equal(set("---\r\nbots:\r\n  turns: 3\r\n---\r\nOld.\r\n", { instructions: "A\nB" }), "---\r\nbots:\r\n  turns: 3\r\n---\r\nA\r\nB\r\n");
	assert.equal(set(doc("bots:\n", "\nOld."), { instructions: "New." }), doc("bots:\n", "\nNew."));
	assert.equal(load(set(raw, { instructions: "Be brief.", turns: 9 })).body, "Be brief.");
	assert.deepEqual(withSettings(raw, { instructions: "Old line.\n\nMore.\n" }, load).changed, [], "the same text is no change");
});

test("values the page cannot write, and results the loader would not read, are refused with a reason", () => {
	const raw = doc("bots:\n  turns: 3\n");
	refused(raw, { turns: 0 }, "value");
	refused(raw, { turns: 2.5 }, "value");
	refused(raw, { timeout: "15" }, "value");
	refused(raw, { timeout: "0m" }, "value");
	refused(raw, { schedule: "0 9 * * *" }, "value");
	refused(raw, { schedule: ["0 9 * * * # x"] }, "value");
	refused(raw, { schedule: ["61 9 * * *"] }, "load");
	refused(raw, { session: "sometimes" }, "value");
	refused(raw, { instructions: "" }, "value");
	refused(raw, { instructions: "hi\u0007" }, "value");
	refused(raw, { instructions: "x".repeat(49 * 1024) }, "value");
	// The browser needs a fresh session: the loader's own rule holds.
	refused(doc("bots:\n  session: fresh\n  tools: [browser]\n"), { session: "continuous" }, "load");
	// A block value is a shape this page does not touch.
	refused(doc("bots:\n  schedule:\n    - '0 9 * * *'\n"), { schedule: ["0 10 * * *"] }, "scalar-form");
	refused(doc("bots: {turns: 3}\n"), { turns: 4 }, "bots-form");
});

const TOKEN = "t".repeat(64);
const freePort = () =>
	new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});
const fileOf = (house: House, id: string) => path.join(house.personaDir(id), "persona.md");
const text = (house: House, id: string) => fs.readFileSync(fileOf(house, id), "utf8");

test("POST settings: one write, the runtime has it at once, the setup JSON shows the file's values; stale hashes, Admin and bad bodies are refused", async () => {
	const house = makeHouse({ admin: persona("Admin."), ops: persona("Ops.", "  schedule: ['0 9 * * *']\n  turns: 7\n", "You are Ops.") });
	const { rt } = await openRuntime(house, [async () => fauxAssistantMessage([fauxText("done")])]);
	const port = await freePort();
	const web = await listen({ ...rt.config, port }, TOKEN);
	web.attach(rt);
	rt.start();
	const call = (route: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${route}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } });
	const post = async (id: string, body: unknown) => {
		const r = await call(`/api/personas/${id}/settings`, { method: "POST", body: JSON.stringify(body) });
		return { status: r.status, ...((await r.json()) as Record<string, unknown>) } as { status: number; [k: string]: unknown };
	};
	try {
		const setup = (await (await call("/api/personas/ops/setup")).json()) as { edit: Record<string, unknown> };
		assert.equal(setup.edit.hash, sha256(text(house, "ops")));
		assert.deepEqual([setup.edit.schedule, setup.edit.turns, setup.edit.runs_per_hour, setup.edit.instructions], [["0 9 * * *"], 7, null, "You are Ops.\n"]);
		const before = text(house, "ops");
		const ok = await post("ops", { hash: setup.edit.hash, set: { turns: 12, schedule: ["30 7 * * 1-5"], instructions: "You are Ops. Be brief." } });
		assert.equal(ok.status, 200, JSON.stringify(ok));
		assert.deepEqual(ok.changed, ["schedule", "turns", "instructions"]);
		assert.equal(text(house, "ops"), before.replace("['0 9 * * *']", '["30 7 * * 1-5"]').replace("turns: 7", "turns: 12").replace("You are Ops.\n", "You are Ops. Be brief.\n"));
		const p = rt.personas.personas.get("ops")!;
		assert.deepEqual([p.turns, p.schedule, p.body], [12, ["30 7 * * 1-5"], "You are Ops. Be brief."], "the runtime has it at once");
		assert.equal((await post("ops", { hash: setup.edit.hash, set: { turns: 13 } })).status, 409, "a stale hash");
		assert.equal((await post("ops", { hash: ok.hash, set: { turns: 0 } })).status, 400);
		assert.equal((await post("ops", { hash: ok.hash, set: { tools: ["shell"] } })).status, 400, "only the page's keys");
		assert.equal((await post("ops", { hash: ok.hash, set: { turns: 12 } })).already, true);
		const admin = (await (await call("/api/personas/admin/setup")).json()) as { edit: { blocked?: string } };
		assert.match(admin.edit.blocked ?? "", /Admin's setup is changed by hand/);
		assert.equal((await post("admin", { hash: sha256(text(house, "admin")), set: { turns: 3 } })).status, 403);
		assert.equal((await post("nobody", { hash: "x", set: { turns: 3 } })).status, 404);
	} finally {
		await rt.close();
		await web.close();
	}
});

test("fromOwnerDevice: this Mac, or a signed-in tailnet user through Tailscale Serve on an allowed Host; never Funnel, another Host or a foreign Origin", () => {
	const cfg = { port: 7766, allowedHosts: ["box.tail1234.ts.net:7766", "plain.ts.net:443"] } as unknown as Parameters<typeof fromOwnerDevice>[0];
	const req = (host: string, headers: Record<string, string> = {}, peer = "127.0.0.1") => ({ headers: { host, ...headers }, socket: { remoteAddress: peer } }) as unknown as Parameters<typeof fromOwnerDevice>[1];
	const serve = { "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.64.0.9" };
	assert.equal(fromOwnerDevice(cfg, req("127.0.0.1:7766")), true, "this Mac");
	assert.equal(fromOwnerDevice(cfg, req("box.tail1234.ts.net:7766", serve)), true);
	assert.equal(fromOwnerDevice(cfg, req("box.tail1234.ts.net:7766", { ...serve, origin: "https://box.tail1234.ts.net:7766" })), true);
	assert.equal(fromOwnerDevice(cfg, req("plain.ts.net", { ...serve, origin: "https://plain.ts.net" })), true, "an entry with :443 matches the Host a browser sends");
	assert.equal(fromOwnerDevice(cfg, req("box.tail1234.ts.net:7766", { "x-forwarded-for": "100.64.0.9" })), false, "no tailnet user");
	assert.equal(fromOwnerDevice(cfg, req("box.tail1234.ts.net:7766", { ...serve, "tailscale-funnel-request": "?1" })), false, "Funnel");
	assert.equal(fromOwnerDevice(cfg, req("other.ts.net:7766", serve)), false, "a Host not allowed");
	assert.equal(fromOwnerDevice(cfg, req("box.tail1234.ts.net:7766", { ...serve, origin: "https://evil.example" })), false, "another site's page");
	assert.equal(fromOwnerDevice(cfg, req("box.tail1234.ts.net:7766", { ...serve, origin: "http://box.tail1234.ts.net:7766" })), false, "plain http");
	assert.equal(fromOwnerDevice(cfg, req("box.tail1234.ts.net:7766", serve, "100.64.0.9")), false, "straight from the tailnet, not through Serve");
	assert.equal(fromOwnerDevice(cfg, req("127.0.0.1:7766", serve)), false, "the loopback Host with a proxy's headers is neither");
});
