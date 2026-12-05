// Receipts (src/receipts.ts): a persona's own change to a skill or its schedule leaves one line in its chat, and the owner's Undo puts back
// exactly that one thing, once, logged in the decision log, and only while it is as the change left it.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { Decision } from "../src/decisions.ts";
import { parse } from "../src/house.ts";
import { localDate } from "../src/records.ts";
import { entryText, readReceipt, receiptState, RECEIPT_DAYS, redoSchedule, sweepReceipts, undoReceipt, type Receipt } from "../src/receipts.ts";
import { readChanges } from "../src/skills.ts";
import { callTools, makeHouse, openRuntime, persona } from "./helpers.ts";

const skillFile = (root: string, who: string, name: string) => path.join(root, "personas", who, "skills", `${name}.md`);
const archived = (root: string, who: string, name: string) => path.join(root, "personas", who, "skills", ".archive", `${name}.md`);

/** The owner's receipt notices, in his inbox and done/, oldest first. */
function receipts(house: ReturnType<typeof makeHouse>): { id: string; receipt: string; body: string; done: boolean }[] {
	const out: { id: string; receipt: string; body: string; done: boolean; created: string }[] = [];
	const inbox = house.inbox(house.owner.id);
	for (const [dir, done] of [[inbox, false], [path.join(inbox, "done"), true]] as const) {
		let names: string[] = [];
		try {
			names = fs.readdirSync(dir).filter((n) => n.endsWith(".md"));
		} catch {}
		for (const n of names) {
			const m = parse(fs.readFileSync(path.join(dir, n), "utf8"), n.slice(0, -3), house.owner.id);
			if (m.meta.receipt) out.push({ id: m.meta.id, receipt: m.meta.receipt, body: m.body.trim(), done, created: m.meta.created });
		}
	}
	return out.sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
}

const undoLines = (house: ReturnType<typeof makeHouse>): Decision[] => {
	try {
		return fs.readFileSync(path.join(house.runsDir(), "decisions", `${localDate(Date.now()).slice(0, 7)}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Decision).filter((d) => d.kind === "undo");
	} catch {
		return [];
	}
};

test("a skill change leaves a receipt in the chat; Undo puts the text back once, logged, and is refused after a later change", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	await callTools(house, "ops", [["bots_skill_save", { name: "digest", summary: "The digest", content: "1. Read\n" }]]);
	await callTools(house, "ops", [["bots_skill_save", { name: "digest", summary: "The digest", content: "1. Read\n2. Send\n" }]]);
	const [made, changed] = receipts(house);
	assert.match(made.body, /^ops saved a new skill, digest\.$/);
	assert.match(changed.body, /^ops changed its skill digest\.$/);
	assert.ok(made.done && changed.done, "a skill's receipt does not wait as unread");
	const r = readReceipt(house, changed.receipt)!;
	assert.equal(r.id, readChanges(house).at(-1)!.id, "the receipt is the skill change's id");
	assert.equal(receiptState(house, r), "can");
	assert.equal(receiptState(house, readReceipt(house, made.receipt)!), "changed", "the first save was changed again since");

	const { rt } = await openRuntime(house, []);
	const refused = rt.undoReceipt(made.receipt);
	assert.equal(refused.status, 409);
	assert.match(String((refused.body as { error: string }).error), /changed its skill digest again since/);
	assert.equal(fs.readFileSync(skillFile(house.root, "ops", "digest"), "utf8"), "---\nsummary: The digest\n---\n1. Read\n2. Send\n", "nothing was undone");
	const out = rt.undoReceipt(changed.receipt);
	assert.equal(out.status, 200, JSON.stringify(out.body));
	assert.equal(fs.readFileSync(skillFile(house.root, "ops", "digest"), "utf8"), "---\nsummary: The digest\n---\n1. Read\n");
	assert.equal(rt.undoReceipt(changed.receipt).status, 409, "a second press");
	assert.equal(rt.undoReceipt("skill_nope").status, 400);
	await rt.close();
	assert.equal(readReceipt(house, changed.receipt)!.undo?.done !== undefined, true);
	const last = readChanges(house).at(-1)!;
	assert.deepEqual([last.action, last.by, last.name], ["restored", "alex", "digest"], "Activity's Skills shows the owner's Undo");
	assert.deepEqual(
		undoLines(house).map((d) => [d.receipt, d.outcome, d.by, d.op]),
		[
			[changed.receipt, "putting it back", "alex", "own skill digest"],
			[changed.receipt, "put back", "alex", "own skill digest"],
		],
	);
});

test("Undo of a new skill deletes it; of a deletion brings it back, out of the archive after a weekly review", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	await callTools(house, "ops", [["bots_skill_save", { name: "fresh", summary: "S", content: "x\n" }]]);
	await callTools(house, "ops", [["bots_skill_save", { name: "keep", summary: "K", content: "y\n" }]]);
	await callTools(house, "ops", [["bots_skill_delete", { name: "keep" }]]);
	const [fresh, , gone] = receipts(house);
	assert.match(gone.body, /^ops deleted its skill keep\.$/);
	const { rt } = await openRuntime(house, []);
	assert.equal(rt.undoReceipt(fresh.receipt).status, 200);
	assert.equal(fs.existsSync(skillFile(house.root, "ops", "fresh")), false);
	assert.equal(rt.undoReceipt(gone.receipt).status, 200);
	assert.equal(fs.readFileSync(skillFile(house.root, "ops", "keep"), "utf8"), "---\nsummary: K\n---\ny\n");
	await rt.close();
	// A review's deletion went to the archive: Undo makes it live and takes the archived copy out.
	fs.mkdirSync(path.dirname(archived(house.root, "ops", "keep")), { recursive: true });
	fs.writeFileSync(archived(house.root, "ops", "keep"), "---\nsummary: K\n---\ny\n");
	fs.rmSync(skillFile(house.root, "ops", "keep"));
	const r: Receipt = { id: "skill_01KBZZZZZZZZZZZZZZZZZZZZZZ", at: new Date().toISOString(), persona: "ops", what: "skill", name: "keep", action: "deleted", before: "---\nsummary: K\n---\ny\n", after: null, archived: true };
	fs.writeFileSync(path.join(house.runsDir(), "receipts", `${r.id}.json`), JSON.stringify(r));
	assert.equal(undoReceipt(house, r.id, Date.now(), () => {}).status, 200);
	assert.equal(fs.existsSync(skillFile(house.root, "ops", "keep")), true);
	assert.equal(fs.existsSync(archived(house.root, "ops", "keep")), false);
});

test("a schedule set, replaced and removed: each a receipt the owner is told once, and Undo puts the entry back", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const file = path.join(house.personaDir("ops"), "schedule.json");
	const entries = () => JSON.parse(fs.readFileSync(file, "utf8")).entries as { id: string; cron?: string; note: string }[];
	await callTools(house, "ops", [["bots_schedule_set", { id: "weekly", note: "Look back", when: "0 9 * * 1" }]]);
	await callTools(house, "ops", [["bots_schedule_set", { id: "weekly", note: "Look back on Fridays", when: "0 9 * * 5" }]]);
	await callTools(house, "ops", [["bots_schedule_set", { id: "daily", note: "Check", when: "0 8 * * *" }]]);
	await callTools(house, "ops", [["bots_schedule_remove", { id: "daily" }]]);
	const { rt } = await openRuntime(house, []);
	await rt.tick();
	const told = receipts(house);
	assert.deepEqual(
		told.map((t) => t.body),
		['ops set itself a schedule, weekly (recurring, cron 0 9 * * 1): "Look back".', 'ops changed its schedule weekly (recurring, cron 0 9 * * 5): "Look back on Fridays".', 'ops set itself a schedule, daily (recurring, cron 0 8 * * *): "Check".', 'ops removed its schedule daily (recurring, cron 0 8 * * *): "Check".'],
	);
	assert.ok(told.every((t) => !t.done), "a schedule's receipt waits in the inbox, as its notice always did");
	const inbox = fs.readdirSync(house.inbox(house.owner.id)).filter((n) => n.startsWith("told-"));
	assert.deepEqual(inbox, [], "the sweep does not tell the owner a second time");
	// Undo the removal: daily comes back; Undo the change: weekly is Mondays again; the first set is refused (changed since).
	assert.equal(rt.undoReceipt(told[3].receipt).status, 200);
	assert.deepEqual(entries().map((e) => e.id), ["weekly", "daily"]);
	assert.equal(rt.undoReceipt(told[1].receipt).status, 200);
	assert.deepEqual(entries().find((e) => e.id === "weekly")?.cron, "0 9 * * 1");
	// weekly is as the first set left it again, so that receipt's Undo is offered once more: it takes the entry away.
	assert.equal(rt.undoReceipt(told[0].receipt).status, 200);
	assert.deepEqual(entries().map((e) => e.id), ["daily"]);
	assert.equal(rt.undoReceipt(told[0].receipt).status, 409, "a second press");
	assert.equal(rt.undoReceipt(told[2].receipt).status, 200, "daily is as its set left it again");
	assert.deepEqual(entries(), []);
	await rt.tick();
	await rt.close();
	assert.deepEqual(fs.readdirSync(house.inbox(house.owner.id)).filter((n) => n.startsWith("told-")), [], "the owner's own Undo is not told back to him");
});

test("Undo is crash-safe: a press that put the skill back and stopped before done is finished by the next press", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	await callTools(house, "ops", [["bots_skill_save", { name: "digest", summary: "D", content: "1\n" }]]);
	await callTools(house, "ops", [["bots_skill_save", { name: "digest", summary: "D", content: "2\n" }]]);
	const id = receipts(house).at(-1)!.receipt;
	const r = readReceipt(house, id)!;
	// As a crash after the restore would leave it: pressed, the text back, no `done`.
	fs.writeFileSync(path.join(house.runsDir(), "receipts", `${id}.json`), JSON.stringify({ ...r, undo: { at: new Date().toISOString(), change: "skill_01KBYYYYYYYYYYYYYYYYYYYYYY" } }));
	fs.writeFileSync(skillFile(house.root, "ops", "digest"), r.before!);
	assert.equal(receiptState(house, readReceipt(house, id)!), "can");
	assert.equal(undoReceipt(house, id, Date.now(), () => {}).status, 200);
	assert.equal(readChanges(house).filter((c) => c.id === "skill_01KBYYYYYYYYYYYYYYYYYYYYYY").length, 1, "the owner's change is logged once");
	assert.equal(undoReceipt(house, id, Date.now(), () => {}).status, 409);
	// A decision log that cannot be written stops an Undo before anything is put back.
	await callTools(house, "ops", [["bots_skill_save", { name: "digest", summary: "D", content: "3\n" }]]);
	const next = receipts(house).at(-1)!.receipt;
	fs.rmSync(path.join(house.runsDir(), "decisions"), { recursive: true, force: true });
	fs.writeFileSync(path.join(house.runsDir(), "decisions"), "a file where the folder goes");
	assert.equal(undoReceipt(house, next, Date.now(), () => {}).status, 500);
	assert.equal(fs.readFileSync(skillFile(house.root, "ops", "digest"), "utf8"), "---\nsummary: D\n---\n3\n");
	assert.equal(readReceipt(house, next)!.undo, undefined);
});

test("the start's sweep removes receipts past their Undo window, and their notices stay", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	await callTools(house, "ops", [["bots_skill_save", { name: "digest", summary: "D", content: "1\n" }]]);
	const [t] = receipts(house);
	assert.equal(sweepReceipts(house, Date.now()), 0);
	assert.equal(sweepReceipts(house, Date.now() + (RECEIPT_DAYS + 1) * 86_400_000), 1);
	assert.equal(readReceipt(house, t.receipt), undefined);
	assert.equal(receipts(house).length, 1);
	assert.equal(undoReceipt(house, t.receipt, Date.now(), () => {}).status, 404);
});

test("a schedule change whose receipt was written before a crash is made again exactly by the rerun", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const file = path.join(house.personaDir("ops"), "schedule.json");
	const a = { id: "a", kind: "cron" as const, cron: "0 9 * * 1", note: "A" };
	const b = { id: "b", kind: "cron" as const, cron: "0 8 * * *", note: "B" };
	fs.writeFileSync(file, JSON.stringify({ version: 1, entries: [a, b] }));
	const changed = { ...a, cron: "0 9 * * 5" };
	const r: Receipt = { id: "sched_01KBZZZZZZZZZZZZZZZZZZZZZZ", at: new Date().toISOString(), persona: "ops", what: "schedule", name: "a", action: "changed", before: entryText(a), after: entryText(changed) };
	redoSchedule(house, r);
	redoSchedule(house, r);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).entries, [changed, b], "in its place, once");
	redoSchedule(house, { ...r, action: "removed", after: null });
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).entries, [b]);
});
