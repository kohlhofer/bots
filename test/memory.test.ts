// The ledger of memory rewrites: one logged, snapshotted change per rewrite (once across a crash), the history's
// pruning, the dropped-line detector and its guards, and recall of what a rewrite dropped.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { capDropped, droppedAll, KEEP_DAYS, KEEP_SNAPSHOTS, logMemoryChange, memoryChangesFile, readMemoryChanges, snapshotFile, TAIL_BYTES, writeSnapshot } from "../src/memory-log.ts";
import { Recall } from "../src/recall.ts";
import { callTools, makeHouse, message, openRuntime, persona, sleep, until } from "./helpers.ts";

const DAY = 86_400_000;
const memFile = (root: string, who = "ops") => path.join(root, "personas", who, "memory.md");
const history = (root: string, who = "ops") => {
	try {
		return fs.readdirSync(path.join(root, "personas", who, "memory.history")).sort();
	} catch {
		return [];
	}
};
const never = () => false;

test("a rewrite is logged once with its snapshot and diff; the result and memory.prev.md are as before", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	fs.writeFileSync(memFile(house.root), "# Memory\n- Alex likes short answers\n- The printer is on tray 2\n");
	const r = await callTools(house, "ops", [["bots_rewrite_memory", { content: "# Memory\n- Alex likes short answers" }]]);
	assert.match(r[0].text, /^Memory replaced \(/);
	const [c] = readMemoryChanges(house);
	assert.equal(c.persona, "ops");
	assert.equal(c.action, "rewritten");
	assert.equal(c.review, undefined);
	assert.deepEqual(c.dropped.map((d) => d.text), ["- The printer is on tray 2"]);
	assert.equal(fs.readFileSync(path.join(house.root, c.snapshot!), "utf8"), "# Memory\n- Alex likes short answers\n- The printer is on tray 2\n");
	assert.match(c.diff, /^-- The printer is on tray 2$/m);
	assert.equal(fs.readFileSync(path.join(house.root, "personas", "ops", "memory.prev.md"), "utf8"), "# Memory\n- Alex likes short answers\n- The printer is on tray 2\n");
	assert.equal(c.shrink, undefined);
});

test("a rewrite that changes nothing writes and logs nothing; one under 40% is flagged shrink", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	fs.writeFileSync(memFile(house.root), "same\n");
	await callTools(house, "ops", [["bots_rewrite_memory", { content: "same" }]]);
	assert.deepEqual(readMemoryChanges(house), []);
	assert.deepEqual(history(house.root), []);
	fs.writeFileSync(memFile(house.root), `${"- a long note about the printer and trays\n".repeat(10)}`);
	await callTools(house, "ops", [["bots_rewrite_memory", { content: "- tiny" }]]);
	assert.equal(readMemoryChanges(house)[0].shrink, true);
});

test("a rerun after a crash logs the rewrite once and keeps one snapshot", async () => {
	process.env.BOTS_TEST_MEMORY_PAUSE = "30";
	const house = makeHouse({ ops: persona("Ops.") });
	fs.writeFileSync(memFile(house.root), "- one\n- two\n");
	message(house, "ops", "tidy");
	const { rt } = await openRuntime(house, [async () => fauxAssistantMessage([fauxToolCall("bots_rewrite_memory", { content: "- one" })], { stopReason: "toolUse" })]);
	rt.start();
	await until(() => readMemoryChanges(house).length === 1, 10_000, "the logged change");
	await sleep(50);
	await rt.close();
	delete process.env.BOTS_TEST_MEMORY_PAUSE;
	let result: string | undefined;
	const { rt: rt2 } = await openRuntime(house, [
		async (ctx) => {
			const m = ctx.messages.filter((x) => x.role === "toolResult").at(-1) as unknown as { content: { text?: string }[] };
			result = m.content.map((c) => c.text ?? "").join("");
			return fauxAssistantMessage([fauxText("done")]);
		},
	]);
	rt2.start();
	await until(() => result !== undefined, 10_000, "the rerun's result");
	await until(() => rt2.active.size === 0, 10_000, "the run to end");
	await rt2.close();
	assert.match(result!, /^Memory replaced \(/);
	assert.equal(readMemoryChanges(house).length, 1);
	assert.equal(history(house.root).length, 1);
});

test("the history keeps the newest 8 and anything under 14 days old, and prunes only older ones beyond 8", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const now = Date.now();
	const dir = path.join(house.personaDir("ops"), "memory.history");
	fs.mkdirSync(dir, { recursive: true });
	const make = (n: number, ageDays: number) => {
		const f = path.join(dir, `mem_${String(n).padStart(3, "0")}.md`);
		fs.writeFileSync(f, "x");
		fs.utimesSync(f, new Date(now - ageDays * DAY), new Date(now - ageDays * DAY));
	};
	for (let i = 1; i <= 6; i++) make(i, 30); // old
	for (let i = 7; i <= 10; i++) make(i, 20); // old
	make(11, 2); // young
	writeSnapshot(house, "ops", "mem_100", "text", now);
	// 12 files: only the oldest four fall outside the newest 8, and they are all over 14 days old.
	assert.deepEqual(history(house.root), ["mem_005.md", "mem_006.md", "mem_007.md", "mem_008.md", "mem_009.md", "mem_010.md", "mem_011.md", "mem_100.md"]);
	// Young snapshots beyond 8 all stay; old ones outside the newest 8 go.
	for (let i = 200; i < 215; i++) make(i, KEEP_DAYS - 1);
	writeSnapshot(house, "ops", "mem_300", "text", now);
	const left = history(house.root);
	assert.equal(left.filter((n) => n.startsWith("mem_2")).length, 15, "every young one stays");
	assert.ok(left.includes("mem_011.md") && left.includes("mem_100.md") && left.includes("mem_300.md"));
	assert.ok(!left.includes("mem_010.md"), "an old one outside the newest 8 goes");
	assert.ok(fs.existsSync(snapshotFile(house, "ops", "mem_300")));
});

test("recall finds a line dropped two rewrites ago, and returns one hit for a line that never changed", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	fs.writeFileSync(memFile(house.root), "# Memory\n- Stable: the zebra printer lives on tray 2\n- Alex's cat is called Mortimer\n");
	await callTools(house, "ops", [["bots_rewrite_memory", { content: "# Memory\n- Stable: the zebra printer lives on tray 2\n- Alex has a dog" }]]);
	await callTools(house, "ops", [["bots_rewrite_memory", { content: "# Memory\n- Stable: the zebra printer lives on tray 2\n- Alex has a dog\n- Backups run nightly" }]]);
	await callTools(house, "ops", [["bots_rewrite_memory", { content: "# Memory\n- Stable: the zebra printer lives on tray 2\n- Backups run nightly" }]]);
	const recall = new Recall(house, () => Date.now() + 5000);
	const hits = recall.search("Mortimer", "ops", { source: "memory" });
	assert.equal(hits.length, 1);
	assert.match(hits[0].label, /^ops's memory line dropped on \d{4}-\d{2}-\d{2}$/);
	assert.equal(recall.search("Mortimer", "other").length, 0, "another persona does not see it");
	const stable = recall.search("zebra", "ops", { source: "memory" });
	assert.equal(stable.length, 2, "memory.md and memory.prev.md, not one per snapshot or rewrite");
});

test("dropped lines: rephrased lines match by best line; recent, work and task lines are annotated; lost tokens flag a line", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	fs.mkdirSync(path.join(house.root, "work", "ops"), { recursive: true });
	fs.writeFileSync(path.join(house.root, "work", "ops", "plan.md"), "plan");
	const now = Date.parse("2026-11-13T12:00:00Z");
	const T = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
	const open = (id: string) => id === T;
	const old = [
		"# Heading",
		"",
		"- Alex prefers tea in the morning",
		"- 2026-11-10T09:00:00.000Z Meeting moved to Thursday",
		"- 2026-12-25 Remember the party venue booking",
		"- 2026-01-02T09:00:00.000Z Old printer quirk on tray three",
		"- the in on of",
		`- Follow up on ${T} with the vendor about invoices`,
		"- Plan lives in work/ops/plan.md for the quarter",
		"- Mentions work/../secret.md in passing",
	].join("\n");
	const next = ["# Heading", "- Alex likes morning tea", "- Follow up on the vendor about invoices"].join("\n");
	const d = capDropped(droppedAll(house, old, next, now, open));
	const by = (needle: string) => d.find((x) => x.text.includes(needle));
	assert.equal(by("tea in the morning"), undefined, "a rephrase is found by its best line");
	assert.equal(by("the in on of"), undefined, "a line with no terms is skipped");
	assert.equal(by("Heading"), undefined);
	assert.equal(by("Meeting moved")?.keep, "recent");
	assert.equal(by("party venue")?.keep, undefined, "a future stamp is not recent");
	assert.equal(by("Old printer")?.keep, undefined);
	assert.equal(by("invoices")?.keep, "task", "a line whose ulid is lost is flagged although its words match");
	assert.equal(by("Plan lives")?.keep, "work");
	assert.equal(by("secret.md")?.keep, undefined, "a path with .. is no work file");
	// The same line with the task kept in the new text is not flagged.
	assert.equal(capDropped(droppedAll(house, old, `${next}\n- Follow up on ${T} with the vendor about invoices`, now, open)).some((x) => x.keep === "task"), false);
});

test("dropped is capped at about 12 KB of lines, each at most 300 bytes", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const old = Array.from({ length: 60 }, (_, i) => `- unique${i}word ${"long ".repeat(100)}`).join("\n");
	const all = droppedAll(house, old, "- nothing", Date.now(), never);
	assert.equal(all.length, 60, "every line is found before the cap");
	const d = capDropped(all);
	const sizes = d.map((x) => Buffer.byteLength(x.text));
	assert.ok(sizes.every((n) => n <= 300));
	assert.ok(sizes.reduce((a, n) => a + n, 0) <= 12 * 1024 + 300, "the total is at most the cap plus one line");
	assert.ok(d.length < all.length, "the cap cut some of them");
});

test("the ledger tail starts at a line start, also when the window begins exactly on one", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const line = (i: number) => {
		const base = { id: `m${String(i).padStart(4, "0")}`, at: "2026-11-01T00:00:00Z", persona: "ops", action: "rewritten", by: "ops", before_chars: 1, after_chars: 1, dropped: [], diff: "" };
		const room = 1024 - 1 - Buffer.byteLength(JSON.stringify(base));
		return JSON.stringify({ ...base, diff: "x".repeat(room) });
	};
	const total = 300;
	fs.mkdirSync(path.dirname(memoryChangesFile(house)), { recursive: true });
	fs.writeFileSync(memoryChangesFile(house), `${Array.from({ length: total }, (_, i) => line(i)).join("\n")}\n`);
	assert.equal(fs.statSync(memoryChangesFile(house)).size - TAIL_BYTES, 44 * 1024, "the window begins on a record start");
	const got = readMemoryChanges(house);
	assert.equal(got.length, 256);
	assert.equal(got[0].id, "m0044");
});

test("a malformed dropped entry is removed, and the line still reads", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const base = { id: "bad", at: new Date().toISOString(), persona: "ops", action: "rewritten", by: "ops", before_chars: 5, after_chars: 4, diff: "" };
	fs.mkdirSync(path.dirname(memoryChangesFile(house)), { recursive: true });
	fs.writeFileSync(memoryChangesFile(house), `${JSON.stringify({ ...base, dropped: [null, 3, { text: 4 }, { text: "ok", keep: "recent" }, { text: "odd", keep: "bogus" }] })}\n`);
	const [c] = readMemoryChanges(house);
	assert.deepEqual(c.dropped, [{ text: "ok", keep: "recent" }, { text: "odd" }]);
});

test("a rewrite that drops many lines keeps the annotated ones past the cap and counts them all", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const plain = Array.from({ length: 50 }, (_, i) => `- plain${i}word ${"filler ".repeat(38)}`);
	const old = ["# Memory", ...plain, `- ${new Date().toISOString()} stampedtoday fact`].join("\n");
	fs.writeFileSync(memFile(house.root), `${old}\n`);
	const r = await callTools(house, "ops", [["bots_rewrite_memory", { content: "# Memory\n- unrelated zebra" }]]);
	assert.match(r[0].text, /^Memory replaced \(/);
	const [c] = readMemoryChanges(house);
	assert.equal(c.dropped_total, 51);
	assert.ok(c.dropped.some((d) => d.keep === "recent" && d.text.includes("stampedtoday")), "the line stamped today survives the cap");
	assert.ok(c.dropped.length < 51);
});

test("capDropped puts an open-task line past the 40th first", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const T = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
	const old = [...Array.from({ length: 60 }, (_, i) => `- plain${i}word ${"filler ".repeat(40)}`), `- Follow up on ${T} soon`].join("\n");
	const d = capDropped(droppedAll(house, old, "- unrelated zebra", Date.now(), (id) => id === T));
	assert.equal(d[0].keep, "task");
	assert.ok(d.length < 61);
});

test("the ledger survives a torn append: the next record starts a new line, and a repeated id is not logged twice", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const rec = (id: string) => ({ id, at: new Date().toISOString(), persona: "ops", action: "rewritten" as const, by: "ops", before_chars: 5, after_chars: 4, dropped: [], diff: "" });
	assert.equal(logMemoryChange(house, rec("m1")), true);
	fs.appendFileSync(memoryChangesFile(house), '{"id":"torn","pers');
	assert.equal(logMemoryChange(house, rec("m2")), true);
	assert.equal(logMemoryChange(house, rec("m2")), false);
	assert.deepEqual(readMemoryChanges(house).map((c) => c.id), ["m1", "m2"]);
});

test("readMemoryChanges reads back to the record count, or to the byte budget, newest kept", () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const rec = (i: number) => ({ id: `m${String(i).padStart(3, "0")}`, at: "2026-11-01T00:00:00Z", persona: "ops", action: "rewritten" as const, by: "ops", before_chars: 1, after_chars: 1, dropped: [], diff: "x".repeat(2000) });
	for (let i = 0; i < 300; i++) logMemoryChange(house, rec(i));
	const last = readMemoryChanges(house, { records: 200, bytes: 2 * 1024 * 1024 });
	assert.equal(last.length, 200);
	assert.equal(last[0].id, "m100");
	assert.equal(last.at(-1)!.id, "m299");
	const capped = readMemoryChanges(house, { records: 200, bytes: 2 * 1024 * 1024, cap: 20_000 });
	assert.ok(capped.length >= 1 && capped.length <= 10, "the serialized cap stops it");
	assert.equal(capped.at(-1)!.id, "m299");
});
