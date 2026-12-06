import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { confine, House, parse, render, split, ulid, type Meta } from "../src/house.ts";

function house() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-"));
	for (const d of ["personas/ops/inbox", "alex/inbox", "work"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
	fs.writeFileSync(path.join(dir, "personas/ops/persona.md"), "---\nmode: primary\n---\nbody\n");
	return new House(dir);
}

test("reads the daemon's plugin fixture", () => {
	const { meta, body } = parse(fs.readFileSync(new URL("./message_plugin.md", import.meta.url), "utf8"), "ignored", "example");
	assert.equal(meta.id, "01JCDQ7Z8X4M2N5P6Q7R8S9T0V");
	assert.equal(meta.from, "chief");
	assert.equal(meta.hop, 2);
	assert.equal(meta.note, 're: "the plan" – café ✓ é');
	assert.ok(body.startsWith('Body with: colons, "quotes", a --- rule\n---\n'));
});

test("render is the plugin's format and parses back", () => {
	const meta = { id: "01ABC", from: "ops", to: "alex", thread: "01ABC", hop: 1, created: "2026-11-07T12:00:00.000Z", kind: "message" };
	const text = render(meta, "two\nlines");
	assert.equal(text, '---\nid: "01ABC"\nfrom: "ops"\nto: "alex"\nthread: "01ABC"\nhop: 1\ncreated: "2026-11-07T12:00:00.000Z"\nkind: "message"\n---\ntwo\nlines\n');
	assert.deepEqual(parse(text, "x", "alex").meta, meta);
});

test("confine allows work/ and refuses everything else", () => {
	const h = house();
	const work = fs.realpathSync(path.join(h.root, "work"));
	assert.equal(confine(h, "ops/status.md"), path.join(work, "ops/status.md"));
	assert.equal(confine(h, "work/ops/status.md"), path.join(work, "ops/status.md"));
	assert.equal(confine(h, "Work/ops/status.md"), path.join(work, "ops/status.md"));
	for (const bad of ["../personas/ops/memory.md", "work/../bots.yaml", "/etc/passwd", "", "ops/../../alex/inbox/x.md", "."]) {
		assert.throws(() => confine(h, bad), Error, bad);
	}
});

test("confine refuses a symlink anywhere on the path", () => {
	const h = house();
	fs.symlinkSync(path.join(h.root, "personas"), path.join(h.root, "work", "link"));
	fs.symlinkSync("/etc/hosts", path.join(h.root, "work", "hosts"));
	assert.throws(() => confine(h, "link/ops/memory.md"), /symlink/);
	assert.throws(() => confine(h, "hosts"), /symlink/);
});

test("a house opened through an alias still confines to its realpath", () => {
	const h = house();
	const alias = path.join(os.tmpdir(), `pibots-alias-${process.pid}`);
	fs.rmSync(alias, { force: true });
	fs.symlinkSync(h.root, alias);
	const viaAlias = new House(alias);
	assert.equal(viaAlias.root, h.root);
	assert.throws(() => confine(viaAlias, `${alias}/work/x`), /outside/);
	fs.rmSync(alias);
});

// ---- surfaces: a message names its surface, an answer carries ui, and older code keeps the fallback ----
const SID = "s_01JDZK8Q2M0000000000000000";
const UI = {
	surface: SID,
	rev: 1,
	kind: "form" as const,
	title: "Dinner on Friday",
	message: "01JDZK8Q2N0000000000000000",
	component: "submit",
	pressed: "Book it",
	fields: [
		{ id: "f1", label: "Where", type: "choice" as const, value: ["1"], options: [{ value: "1", label: "Le Bistro" }] },
		{ id: "f2", label: "Party size", type: "number" as const, value: "2" },
		{ id: "f3", label: "Notes", type: "text" as const, value: "" },
	],
	hidden: {},
	masked: [],
	tainted: true,
	by: "chief",
	a2ui: { version: "1.0", action: { name: "submit", surfaceId: SID, sourceComponentId: "submit", timestamp: "2026-11-21T18:02:11.000Z", context: { f1: "2" } } },
};

/** The `TOKEN` of the house before surfaces, as it was written. */
const OLD_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** The `parse` of the house before surfaces (origin/main's src/house.ts, copied verbatim apart from its name and the `OLD_TOKEN` it reads): it copies only the keys it lists, so a key it does not know is dropped, and it throws on what it always threw on. */
function parseBefore(text: string, stem: string, owner: string): { meta: Meta & { task?: unknown }; body: string } {
	const { yaml, body } = split(text);
	const raw = (yaml.trim() ? YAML.parse(yaml) : {}) ?? {};
	const id = String(raw.id ?? stem);
	if (!OLD_TOKEN.test(id)) throw new Error(`bad message id ${JSON.stringify(id)}`);
	if (typeof raw.from !== "string") throw new Error("message has no from");
	const meta: Meta & { task?: unknown } = {
		id,
		from: raw.from,
		to: String(raw.to ?? owner),
		thread: String(raw.thread ?? id),
		hop: Number.isInteger(raw.hop) ? raw.hop : 0,
		created: String(raw.created ?? ""),
	};
	for (const k of ["kind", "rerouted_from", "passed_on", "note", "schedule", "about"] as const) if (typeof raw[k] === "string") meta[k] = raw[k];
	if (raw.attachments !== undefined && raw.attachments !== null) {
		if (!Array.isArray(raw.attachments) || raw.attachments.some((a: unknown) => typeof a !== "string")) throw new Error("attachments must be a list of paths");
		if (raw.attachments.length) meta.attachments = raw.attachments;
	}
	const t = raw.task as Record<string, unknown> | undefined;
	if (t && typeof t === "object" && typeof t.id === "string" && OLD_TOKEN.test(t.id) && Number.isInteger(t.attempt) && typeof t.creator === "string") meta.task = { id: t.id, attempt: t.attempt as number, creator: t.creator, ...(typeof t.assignee === "string" ? { assignee: t.assignee } : {}), ...(Array.isArray(t.commenters) && t.commenters.every((c) => typeof c === "string") ? { commenters: t.commenters as string[] } : {}) };
	const o = raw.origin as Record<string, unknown> | undefined;
	if (o && typeof o === "object" && ["from", "quote", "card", "tool", "outcome"].every((k) => typeof o[k] === "string"))
		meta.origin = { from: String(o.from), ...(typeof o.thread === "string" ? { thread: o.thread } : {}), quote: String(o.quote), card: String(o.card), tool: String(o.tool), outcome: String(o.outcome) };
	return { meta, body };
}

test("a message with surface and a ui-action with ui round-trip through render and parse", () => {
	const shown = { id: "01JDZK8Q2N0000000000000000", from: "chief", to: "alex", thread: "01JDZK8Q2N0000000000000000", hop: 1, created: "2026-11-21T18:00:02.000Z", kind: "question", surface: SID };
	assert.deepEqual(parse(render(shown, "Where?\n\nAnswers: a · b"), "x", "alex").meta, shown);
	const action = { id: `ui-${SID}-1`, from: "bots", to: "chief", thread: shown.thread, hop: 0, created: "2026-11-21T18:02:11.000Z", kind: "ui-action", ui: UI };
	const back = parse(render(action, "On your form."), "x", "alex");
	assert.deepEqual(back.meta, action);
	assert.equal(back.meta.id.length, 33, "the id is a TOKEN");
});

test("older code keeps the fallback: a parse from before surfaces drops surface and ui, keeps kind and the body", () => {
	const shown = { id: "01JDZK8Q2N0000000000000000", from: "chief", to: "alex", thread: "01JDZK8Q2N0000000000000000", hop: 1, created: "2026-11-21T18:00:02.000Z", kind: "question", surface: SID };
	const action = { id: `ui-${SID}-1`, from: "bots", to: "chief", thread: shown.thread, hop: 0, created: "2026-11-21T18:02:11.000Z", kind: "ui-action", ui: UI };
	const old1 = parseBefore(render(shown, "Where?\n\nAnswers: a · b"), "x", "alex");
	assert.equal(old1.meta.surface, undefined);
	assert.equal(old1.meta.kind, "question");
	assert.equal(old1.body, "Where?\n\nAnswers: a · b\n");
	// The id the answer carries passes the old TOKEN, and the old parse does not throw on a surface message or an answer.
	assert.equal(action.id.length, 33);
	assert.ok(OLD_TOKEN.test(action.id) && OLD_TOKEN.test(shown.id));
	const old2 = parseBefore(render(action, "On your form “Dinner”, Alex pressed “Book it”."), "x", "alex");
	assert.equal(old2.meta.ui, undefined);
	assert.equal(old2.meta.kind, "ui-action");
	assert.equal(old2.meta.from, "bots");
	assert.equal(old2.body, "On your form “Dinner”, Alex pressed “Book it”.\n");
});

test("parse drops a surface id that is not one and a ui that is not the shape the runtime writes", () => {
	const base = { id: "m1", from: "chief", to: "alex", thread: "m1", hop: 0, created: "" };
	assert.equal(parse(render({ ...base, surface: "s_short" } as never, "x"), "x", "alex").meta.surface, undefined);
	assert.equal(parse(render({ ...base, surface: "../etc" } as never, "x"), "x", "alex").meta.surface, undefined);
	const bad: unknown[] = [{ ...UI, surface: "nope" }, { ...UI, kind: "table" }, { ...UI, pressed: 3 }, { ...UI, fields: [{ id: "f1", label: "x", type: "text", value: 1 }] }, { ...UI, fields: { a: "x" } }, { ...UI, fields: [{ id: "f1", label: "x", type: "table", value: "" }] }, { ...UI, message: "../x" }, { ...UI, rev: "1" }, "text", [UI]];
	for (const ui of bad) assert.equal(parse(render({ ...base, from: "bots", kind: "ui-action", ui } as never, "x"), "x", "alex").meta.ui, undefined, JSON.stringify(ui).slice(0, 60));
	// What it keeps is only the keys it knows: an extra one is dropped, a wrong-typed optional one too.
	const kept = parse(render({ ...base, from: "bots", kind: "ui-action", ui: { ...UI, extra: "x", masked: "no", by: 5 } } as never, "x"), "x", "alex").meta.ui!;
	assert.equal((kept as Record<string, unknown>).extra, undefined);
	assert.equal(kept.masked, undefined);
	assert.equal(kept.by, undefined);
});

test("a message from one persona to another carries the run that sent it through render and parse, and a parse from before it drops the key and keeps the message", () => {
	const sent = { id: "01JDZK8Q2N0000000000000001", from: "chief", to: "ops", thread: "01JDZK8Q2N0000000000000001", hop: 1, created: "2026-11-21T18:00:02.000Z", kind: "message", run: "01JDZK8Q2N0000000000000009" };
	assert.deepEqual(parse(render(sent, "Weather?"), "x", "ops").meta, sent);
	const old = parseBefore(render(sent, "Weather?"), "x", "ops");
	assert.deepEqual(old.meta, { id: sent.id, from: "chief", to: "ops", thread: sent.thread, hop: 1, created: sent.created, kind: "message" });
	assert.equal(old.body, "Weather?\n");
	assert.equal(parse(render({ ...sent, run: undefined as never }, "x"), "x", "ops").meta.run, undefined, "absent when not stamped");
});

test("ulid: ids made in one millisecond sort in the order made; another millisecond starts fresh", () => {
	const t = Date.parse("2026-12-05T12:00:00Z");
	const ids = Array.from({ length: 500 }, () => ulid(t));
	assert.deepEqual([...ids].sort(), ids, "in order");
	assert.equal(new Set(ids).size, ids.length, "all different");
	assert.ok(ids.every((id) => id.slice(0, 10) === ids[0].slice(0, 10)), "one time part");
	const earlier = ulid(t - 1);
	assert.ok(earlier < ids[0], "an earlier time sorts first, whatever came before it");
	const later = ulid(t + 1);
	assert.ok(later > ids.at(-1)!);
	assert.match(later, /^[0-9A-HJKMNP-TV-Z]{26}$/);
});

test("scan parses a message once while its file is unchanged, again once it is rewritten, and its callers get their own meta", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-scan-"));
	fs.mkdirSync(path.join(root, "personas", "ops", "inbox"), { recursive: true });
	const house = new House(root);
	const meta: Meta = { id: "01SCAN", from: "chief", to: "ops", thread: "01SCAN", hop: 0, created: "2026-12-05T10:00:00Z", kind: "message" };
	house.write(meta, "first\n");
	const reads: string[] = [];
	const real = fs.readFileSync;
	(fs as { readFileSync: unknown }).readFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
		if (String(p).endsWith(".md")) reads.push(String(p));
		return (real as (...a: unknown[]) => unknown)(p, ...rest);
	}) as typeof fs.readFileSync;
	try {
		const a = house.scan("ops").messages;
		a[0].meta.note = "changed by a caller";
		const b = house.scan("ops").messages;
		assert.equal(reads.length, 1, "read once");
		assert.equal(b[0].body, "first\n");
		assert.equal(b[0].meta.note, undefined, "a caller's change stays its own");
		house.write(meta, "second\n");
		assert.equal(house.scan("ops").messages[0].body, "second\n");
		assert.equal(reads.length, 2, "read again after the rewrite");
		fs.rmSync(path.join(house.inbox("ops"), "01SCAN.md"));
		assert.deepEqual(house.scan("ops").messages, []);
	} finally {
		(fs as { readFileSync: unknown }).readFileSync = real;
	}
});
