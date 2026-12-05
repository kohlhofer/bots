// The owner's edit of a persona's memory.md from the Setup page (src/memory-edit.ts): POST .../memory over a runtime on the faux provider,
// with the hash the page loaded, the ledger line, the snapshot, the archive after it, and the refusals.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { ARCHIVE_NAME } from "../src/memory-archive.ts";
import { readMemoryChanges } from "../src/memory-log.ts";
import { sha256 } from "../src/proposal.ts";
import { listen } from "../src/web.ts";
import { makeHouse, message, openRuntime, persona, until } from "./helpers.ts";

const TOKEN = "m".repeat(64);
const freePort = () =>
	new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});

async function rig(yaml = "") {
	const house = makeHouse({ admin: persona("Admin."), ops: persona("Ops.") }, yaml);
	const prompts: string[] = [];
	const { rt } = await openRuntime(house, [
		async (ctx) => {
			prompts.push(JSON.stringify(ctx));
			return fauxAssistantMessage([fauxText("done")]);
		},
	]);
	const port = await freePort();
	const web = await listen({ ...rt.config, port }, TOKEN);
	web.attach(rt);
	rt.start();
	const call = (route: string, init: RequestInit = {}, token = TOKEN) => fetch(`http://127.0.0.1:${port}${route}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
	const post = async (id: string, body: unknown, token = TOKEN) => {
		const r = await call(`/api/personas/${id}/memory`, { method: "POST", body: JSON.stringify(body) }, token);
		return { status: r.status, ...((await r.json().catch(() => ({}))) as Record<string, unknown>) } as { status: number; [k: string]: unknown };
	};
	const setup = async (id: string) => ((await (await call(`/api/personas/${id}/setup`)).json()) as { memory_edit: { hash: string | null; text: string; max_chars: number; blocked?: string } }).memory_edit;
	const file = path.join(house.personaDir("ops"), "memory.md");
	return { house, rt, prompts, post, setup, file, close: async () => { await rt.close(); await web.close(); } };
}

test("POST memory: the whole text written with the hash the page loaded, logged as the owner's edit with a snapshot, and the next run reads it", async () => {
	const r = await rig();
	try {
		fs.writeFileSync(r.file, "- 2026-12-01T09:00:00.000Z the printer is on floor 2\n- I keep the weekly report short\n");
		const m = await r.setup("ops");
		assert.equal(m.hash, sha256(fs.readFileSync(r.file, "utf8")));
		assert.equal(m.text, fs.readFileSync(r.file, "utf8"));
		const ok = await r.post("ops", { hash: m.hash, text: "- The printer is on floor 3\r\n- I keep the weekly report short\n\n\n" });
		assert.equal(ok.status, 200, JSON.stringify(ok));
		assert.equal(fs.readFileSync(r.file, "utf8"), "- The printer is on floor 3\n- I keep the weekly report short\n", "CRLF and trailing blank lines are evened out");
		assert.equal(ok.hash, sha256(fs.readFileSync(r.file, "utf8")));
		assert.equal(ok.moved, 0);
		const [c] = readMemoryChanges(r.house).filter((x) => x.persona === "ops");
		assert.equal(c.action, "edited");
		assert.equal(c.by, r.house.owner.id);
		assert.equal(c.run, undefined);
		assert.match(c.diff, /\+- The printer is on floor 3/);
		assert.equal(fs.readFileSync(path.join(r.house.root, c.snapshot!), "utf8"), m.text, "the old file is kept under the change's id");
		assert.equal(fs.readFileSync(path.join(r.house.personaDir("ops"), "memory.prev.md"), "utf8"), m.text, "recall finds what the edit took out");
		assert.equal((await r.post("ops", { hash: ok.hash, text: "- The printer is on floor 3\n- I keep the weekly report short" })).already, true);
		// The persona's next run has it in its prompt.
		message(r.house, "ops", "hello");
		r.rt.kick();
		await until(() => r.prompts.length > 0, 10_000, "its next run");
		assert.ok(r.prompts.some((p) => p.includes("The printer is on floor 3")), "its next run sees the edit");
	} finally {
		await r.close();
	}
});

test("POST memory: a note saved meanwhile is a 409 with the text as it is now; hidden characters, size, helpers and no token are refused; Admin's is editable", async () => {
	const r = await rig();
	try {
		fs.writeFileSync(r.file, "- one\n");
		const m = await r.setup("ops");
		fs.appendFileSync(r.file, "- 2026-12-04T10:00:00.000Z a note the persona saved\n");
		const stale = await r.post("ops", { hash: m.hash, text: "- one, edited\n" });
		assert.equal(stale.status, 409);
		assert.match(String(stale.error), /saved to its memory while this page was open/);
		assert.equal(stale.text, "- one\n- 2026-12-04T10:00:00.000Z a note the persona saved\n");
		assert.equal(stale.hash, sha256(String(stale.text)));
		assert.equal(fs.readFileSync(r.file, "utf8"), stale.text, "nothing written");
		assert.equal((await r.post("ops", { hash: stale.hash, text: "- one‮\n" })).status, 400);
		assert.equal((await r.post("ops", { hash: stale.hash, text: "x".repeat(49 * 1024) })).status, 400);
		assert.equal((await r.post("ops", { hash: stale.hash, text: "x", more: 1 })).status, 400);
		assert.equal((await r.post("ops", { hash: stale.hash, text: "- ok" }, "w".repeat(64))).status, 401);
		// Admin's memory is the owner's to edit like any persona's.
		const admin = await r.setup("admin");
		assert.equal(admin.blocked, undefined);
		assert.equal((await r.post("admin", { hash: admin.hash, text: "- The owner reviews builds on Fridays" })).status, 200);
		assert.equal(fs.readFileSync(path.join(r.house.personaDir("admin"), "memory.md"), "utf8"), "- The owner reviews builds on Fridays\n");
		assert.equal((await r.post("worker", { hash: sha256(""), text: "- x" })).status, 403);
		assert.equal((await r.post("nobody", { hash: sha256(""), text: "- x" })).status, 404);
		// Empty is allowed: the owner may clear it.
		const cleared = await r.post("ops", { hash: stale.hash, text: "  \n" });
		assert.equal(cleared.status, 200);
		assert.equal(fs.readFileSync(r.file, "utf8"), "");
		assert.equal(readMemoryChanges(r.house).filter((c) => c.action === "edited").length, 2, "only the writes are logged");
	} finally {
		await r.close();
	}
});

test("POST memory: refused while the persona is running, with nothing written", async () => {
	const r = await rig();
	try {
		fs.writeFileSync(r.file, "- one\n");
		const m = await r.setup("ops");
		r.rt.queue.running.add("ops");
		const busy = await r.post("ops", { hash: m.hash, text: "- two\n" });
		assert.equal(busy.status, 409);
		assert.equal(busy.running, true);
		assert.match(String(busy.error), /is running; save when it finishes/);
		assert.equal(fs.readFileSync(r.file, "utf8"), "- one\n");
		r.rt.queue.running.delete("ops");
		assert.equal((await r.post("ops", { hash: m.hash, text: "- two\n" })).status, 200);
	} finally {
		await r.close();
	}
});

test("POST memory: over memory_chars, the oldest dated notes move to the archive at once, as after a Keep", async () => {
	const r = await rig("memory_chars: 120\n");
	try {
		const m = await r.setup("ops");
		assert.equal(m.max_chars, 120);
		const text = ["- I am pinned", "- 2026-11-01T09:00:00.000Z an old note about the first printer tray", "- 2026-11-02T09:00:00.000Z another old note about the second tray", "- 2026-12-03T09:00:00.000Z the newest note"].join("\n");
		const ok = await r.post("ops", { hash: m.hash, text });
		assert.equal(ok.status, 200, JSON.stringify(ok));
		assert.ok((ok.moved as number) >= 1);
		assert.equal(ok.over, false);
		assert.match(fs.readFileSync(path.join(r.house.personaDir("ops"), ARCHIVE_NAME), "utf8"), /first printer tray/);
		assert.doesNotMatch(fs.readFileSync(r.file, "utf8"), /first printer tray/);
		assert.deepEqual(readMemoryChanges(r.house).map((c) => c.action), ["edited", "archived"]);
	} finally {
		await r.close();
	}
});
