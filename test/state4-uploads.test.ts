// sweepUploads: an old upload that nothing names is removed; one a message, a memory or a work file names stays.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { storeUpload, sweepUploads, UPLOAD_KEEP_MS } from "../src/attachments.ts";
import { makeHouse, message, openRuntime, PNG } from "./helpers.ts";

const png = Buffer.from(PNG, "base64");
const DAY = 24 * 3600 * 1000;

function upload(house: ReturnType<typeof makeHouse>, name: string, ageDays: number, now: number): string {
	const shown = storeUpload(house, name, png, now - ageDays * DAY);
	const abs = path.join(house.root, shown);
	const t = new Date(now - ageDays * DAY);
	fs.utimesSync(abs, t, t);
	fs.utimesSync(path.dirname(abs), t, t);
	return shown;
}

test("sweepUploads removes only old uploads that nothing names", () => {
	const house = makeHouse({ bot: "---\nname: Bot\n---\n" });
	const now = Date.now();
	const old = upload(house, "old.png", 60, now);
	const inInbox = upload(house, "inbox.png", 60, now);
	const inDone = upload(house, "done.png", 60, now);
	const inBody = upload(house, "body.png", 60, now);
	const inMemory = upload(house, "memory.png", 60, now);
	const inWork = upload(house, "work.png", 60, now);
	const fresh = upload(house, "fresh.png", 1, now);
	assert.ok(UPLOAD_KEEP_MS >= 30 * DAY);

	message(house, "bot", "look", "alex", { attachments: [inInbox] });
	const id = message(house, "bot", "seen", "alex", { attachments: [inDone] });
	const m = house.scan("bot").messages.find((x) => x.meta.id === id)!;
	house.moveToDone(m);
	message(house, "alex", `it is at ${inBody} still`, "bot");
	fs.writeFileSync(path.join(house.root, "personas", "bot", "memory.md"), `# Memory\n- the cv: ${inMemory}\n`);
	fs.mkdirSync(path.join(house.root, "work", "bot"), { recursive: true });
	fs.writeFileSync(path.join(house.root, "work", "bot", "notes.md"), `source: ${inWork}\n`);

	// A symlink and a subfolder are left alone, wherever they sit.
	const target = path.join(house.root, "outside.png");
	fs.writeFileSync(target, png);
	const linkDir = path.join(house.root, "work", "uploads", "0".repeat(26));
	fs.mkdirSync(linkDir, { recursive: true });
	fs.symlinkSync(target, path.join(linkDir, "link.png"));
	const sub = path.join(path.dirname(path.join(house.root, old)), "sub");
	fs.mkdirSync(sub);
	fs.writeFileSync(path.join(sub, "deep.png"), png);
	const subStamp = new Date(now - 60 * DAY);
	for (const p of [path.join(sub, "deep.png"), sub, path.dirname(sub), linkDir]) fs.utimesSync(p, subStamp, subStamp);

	const lines: string[] = [];
	assert.equal(sweepUploads(house, now, (l) => lines.push(l)), 1, lines.join("\n"));
	const there = (p: string) => fs.existsSync(path.join(house.root, p));
	assert.ok(!there(old));
	for (const p of [inInbox, inDone, inBody, inMemory, inWork, fresh]) assert.ok(there(p), `${p} stays`);
	assert.ok(fs.existsSync(path.join(linkDir, "link.png")) && fs.lstatSync(path.join(linkDir, "link.png")).isSymbolicLink());
	assert.ok(fs.existsSync(target));
	assert.ok(fs.existsSync(path.join(sub, "deep.png")), "a subfolder is not entered");
	assert.equal(sweepUploads(house, now), 0, "a second sweep finds nothing more");
});

test("sweepUploads removes nothing when a place that may name a file cannot be read", () => {
	const house = makeHouse({ bot: "---\nname: Bot\n---\n" });
	const now = Date.now();
	const old = upload(house, "old.png", 60, now);
	const inbox = house.inbox("bot");
	fs.mkdirSync(path.join(inbox, "done"), { recursive: true });
	fs.chmodSync(path.join(inbox, "done"), 0o000);
	try {
		const lines: string[] = [];
		assert.equal(sweepUploads(house, now, (l) => lines.push(l)), 0);
		assert.match(lines.join("\n"), /references not checked/);
		assert.ok(fs.existsSync(path.join(house.root, old)));
	} finally {
		fs.chmodSync(path.join(inbox, "done"), 0o755);
	}
});

test("sweepUploads without an uploads folder does nothing", () => {
	assert.equal(sweepUploads(makeHouse({}), Date.now()), 0);
});

test("a start sweeps the uploads once: the old unnamed one goes and is logged, a named one and a fresh one stay", async () => {
	const house = makeHouse({ bot: "---\nname: Bot\n---\n" });
	const now = Date.now();
	const old = upload(house, "old.png", 60, now);
	const named = upload(house, "named.png", 60, now);
	const fresh = upload(house, "fresh.png", 1, now);
	message(house, "bot", "look", "alex", { attachments: [named] });
	const { rt, logs } = await openRuntime(house);
	await rt.close();
	assert.equal(fs.existsSync(path.join(house.root, old)), false);
	assert.ok(fs.existsSync(path.join(house.root, named)));
	assert.ok(fs.existsSync(path.join(house.root, fresh)));
	assert.ok(logs.some((l) => l === `SWEEP upload removed: ${old}`), "each removed file is logged");
	assert.ok(logs.some((l) => /EVENT removed 1 old uploads/.test(l)));
});
