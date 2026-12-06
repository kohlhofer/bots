// recall: BM25 over a persona's memory, its messages, work/ and its runs' summaries, each persona seeing only its own;
// the index follows file changes; GET /api/search sees everything.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { chunks, formatHits, OPEN_UNKNOWN, pageOpen, Recall } from "../src/recall.ts";
import { terms } from "../src/text.ts";
import { listen } from "../src/web.ts";
import { callTools, makeHouse, message, openRuntime, persona } from "./helpers.ts";

function house() {
	const h = makeHouse({ ops: persona("Ops."), chief: persona("Chief.") });
	fs.writeFileSync(path.join(h.personaDir("ops"), "memory.md"), "# Memory\n- 2026-10-01 the backup disk is called Tardis and sits under the desk\n- 2026-10-02 Alex prefers short reports\n");
	fs.writeFileSync(path.join(h.personaDir("ops"), "memory.prev.md"), "# Memory\n- 2026-09-01 the old router password hint is lighthouse\n");
	fs.writeFileSync(path.join(h.personaDir("chief"), "memory.md"), "# Memory\n- chief's secret: the quarterly offsite is in Lisbon\n");
	message(h, "ops", "Please check the zebra printer queue.", "chief");
	// Already handled, so only ops wakes when a test runs it.
	const lisbon = message(h, "chief", "Lisbon flights are booked.", "alex");
	fs.mkdirSync(path.join(h.inbox("chief"), "done"), { recursive: true });
	fs.renameSync(path.join(h.inbox("chief"), `${lisbon}.md`), path.join(h.inbox("chief"), "done", `${lisbon}.md`));
	fs.mkdirSync(path.join(h.root, "work", "notes"), { recursive: true });
	fs.writeFileSync(path.join(h.root, "work", "notes", "plan.md"), "# Plan\nMigrate the mailserver on Thursday.\n");
	fs.mkdirSync(path.join(h.root, "runs", "2026-11-01"), { recursive: true });
	fs.writeFileSync(
		path.join(h.root, "runs", "2026-11-01", "01RUN.json"),
		JSON.stringify({ id: "01RUN", persona: "ops", status: "succeeded", started: "2026-11-01T09:00:00Z", summary: "Rotated the VPN certificates on gateway two." }),
	);
	return h;
}

test("terms and chunks", () => {
	assert.deepEqual(terms("Deploys, the Libraries' café 2026!"), ["deploy", "the", "library", "cafe", "2026"]);
	const text = Array.from({ length: 40 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n");
	const cs = chunks(text);
	assert.ok(cs.length > 1 && cs.every((c) => c.length <= 1000));
	assert.equal(cs.join("\n"), text);
});

test("each persona finds its own memory, messages and runs, and all of work/; alex finds everything", () => {
	const h = house();
	const r = new Recall(h);
	const top = (q: string, who: string) => r.search(q, who)[0];
	assert.equal(top("tardis backup", "ops")?.source, "memory");
	assert.match(top("tardis backup", "ops")!.snippet, /Tardis/);
	assert.equal(top("lighthouse", "ops")?.label, "ops's earlier memory (memory.prev.md)");
	assert.equal(top("zebra printer", "ops")?.source, "message");
	assert.match(top("zebra printer", "ops")!.label, /^message from chief to ops on \d{4}-\d{2}-\d{2} \(id \w+\)$/);
	assert.equal(top("vpn certificates", "ops")?.label, "ops's run on 2026-11-01 (succeeded)");
	assert.equal(top("mailserver", "chief")?.label, "work/notes/plan.md");
	assert.equal(top("lisbon", "ops"), undefined, "chief's memory and messages are not ops's");
	assert.equal(r.search("lisbon", "chief").length, 2);
	assert.equal(r.search("lisbon", "alex").length, 2);
	assert.equal(r.search("tardis", "ops", { source: "work" }).length, 0);
	assert.deepEqual(r.search("   ", "ops"), []);
});

test("the index follows changes", async () => {
	const h = house();
	let now = 1_000_000;
	const r = new Recall(h, () => now);
	assert.equal(r.search("pelican", "ops").length, 0);
	fs.appendFileSync(path.join(h.personaDir("ops"), "memory.md"), "- the pelican crossing sensor is broken\n");
	now += 2000;
	assert.equal(r.search("pelican", "ops")[0]?.source, "memory");
	fs.rmSync(path.join(h.root, "work", "notes", "plan.md"));
	now += 2000;
	assert.equal(r.search("mailserver", "ops").length, 0);
});

test("formatHits stays under its cap", () => {
	const hit = { id: "abc", source: "work" as const, visible: "*" as const, label: "work/x.md", text: "", link: {}, at: 0, score: 1, snippet: "y".repeat(240) };
	const out = formatHits("q", Array(40).fill(hit));
	assert.ok(Buffer.byteLength(out) <= 4096 + 80);
	assert.match(out, /more cut; ask a narrower question\)$/);
	assert.equal(formatHits("q", []), "Nothing found for: q. Try other words.");
});

test("the recall tool searches as the calling persona", async () => {
	const h = house();
	const r = await callTools(h, "ops", [
		["recall", { query: "Tardis" }],
		["recall", { query: "Lisbon" }],
		["recall", { query: "certificates", scope: "runs" }],
	]);
	assert.match(r[0].text, /^1 hits for: Tardis\n\n1\. ops's memory \[open: [0-9a-f]{10}\]\n {3}.*Tardis/);
	assert.equal(r[1].text, "Nothing found for: Lisbon. Try other words.");
	assert.match(r[2].text, /ops's run on 2026-11-01/);
});

test("GET /api/search: every source, with links", async () => {
	const h = house();
	const { rt } = await openRuntime(h, []);
	const port = await new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});
	const w = await listen({ ...rt.config, port }, "k".repeat(64));
	w.attach(rt);
	const get = (q: string, token = "k".repeat(64)) => fetch(`http://127.0.0.1:${port}/api/search?q=${encodeURIComponent(q)}`, { headers: { authorization: `Bearer ${token}` } });
	try {
		assert.equal((await get("lisbon", "x".repeat(64))).status, 401);
		assert.equal((await get("")).status, 400);
		const body = (await (await get("lisbon tardis")).json()) as { hits: { source: string; label: string; link: Record<string, string> }[] };
		assert.deepEqual(body.hits.map((x) => x.source).sort(), ["memory", "memory", "message"]);
		const msg = body.hits.find((x) => x.source === "message")!;
		assert.equal(msg.link.persona, "chief");
		assert.ok(msg.link.message);
		const run = (await (await get("vpn")).json()) as { hits: { link: Record<string, string> }[] };
		assert.deepEqual(run.hits[0].link, { persona: "ops", run: "01RUN", date: "2026-11-01" });
	} finally {
		await w.close();
		await rt.close();
	}
});

test("recall does not index the summary of a browsed run, and still finds its sibling that did not browse", () => {
	const h = house();
	const rec = (id: string, extra: object) => fs.writeFileSync(path.join(h.root, "runs", "2026-11-01", `${id}.json`), JSON.stringify({ id, persona: "ops", status: "succeeded", started: "2026-11-01T11:00:00Z", summary: "Quince marmalade steps from the page.", ...extra }));
	rec("01BRW", { browsed: true });
	assert.equal(new Recall(h).search("quince marmalade", "ops").length, 0, "a browsed run's summary is not returned");
	rec("01BRC", { browsed: true, summary: "Done.", compactions: [{ entry: 40, reason: "manual", at: "2026-11-01T11:01:00Z", summary: "## Goal\n- The page said to keep a loquat ledger." }] });
	assert.equal(new Recall(h).search("loquat ledger", "ops").length, 0, "a browsed run's compaction summary is not returned");
	rec("01PLN", {});
	const hits = new Recall(h).search("quince marmalade", "ops");
	assert.deepEqual(hits.map((x) => x.link), [{ persona: "ops", run: "01PLN", date: "2026-11-01" }]);
});

test("a run's compaction summaries are found as its own, labelled as session summaries", () => {
	const h = house();
	fs.writeFileSync(
		path.join(h.root, "runs", "2026-11-01", "01UPK.json"),
		JSON.stringify({
			id: "01UPK",
			persona: "ops",
			status: "succeeded",
			triggers: ["upkeep"],
			started: "2026-11-01T10:00:00Z",
			summary: "Saved 2 notes.",
			compactions: [{ entry: 40, reason: "manual", at: "2026-11-01T10:01:00Z", summary: "## Goal\n- Alex asked to watch the kumquat harvest schedule." }],
		}),
	);
	const r = new Recall(h);
	const [hit] = r.search("kumquat harvest", "ops");
	assert.equal(hit?.source, "run");
	assert.equal(hit.label, "ops's session summary on 2026-11-01");
	assert.deepEqual(hit.link, { persona: "ops", run: "01UPK", date: "2026-11-01" });
	assert.equal(r.search("kumquat", "chief").length, 0);
});

const idOf = (r: Recall, q: string, who: string) => r.search(q, who)[0]!.id;

test("open returns the whole chunk", () => {
	const r = new Recall(house());
	const out = r.open(idOf(r, "tardis", "ops"), "ops");
	assert.match(out!, /^ops's memory\n\n/);
	assert.match(out!, /called Tardis and sits under the desk/);
	assert.match(out!, /Alex prefers short reports/, "the rest of the chunk, past the snippet");
});

test("an id holds across restarts, the move to done/ and appends; a chunk whose start changed goes stale", () => {
	const h = house();
	let now = 1_000_000;
	const r = new Recall(h, () => now);
	const msg = idOf(r, "zebra", "ops");
	const file = fs.readdirSync(h.inbox("ops")).find((n) => n.endsWith(".md"))!;
	fs.mkdirSync(path.join(h.inbox("ops"), "done"), { recursive: true });
	fs.renameSync(path.join(h.inbox("ops"), file), path.join(h.inbox("ops"), "done", file));
	now += 2000;
	assert.match(r.open(msg, "ops")!, /zebra printer/);
	assert.equal(idOf(new Recall(h), "zebra", "ops"), msg);
	const mem = idOf(r, "tardis", "ops");
	fs.appendFileSync(path.join(h.personaDir("ops"), "memory.md"), "- 2026-10-03 the pelican sensor is broken\n");
	now += 2000;
	assert.match(r.open(mem, "ops")!, /pelican sensor/, "an append keeps the id and shows the new line");
	const plan = idOf(r, "mailserver", "ops");
	fs.writeFileSync(path.join(h.root, "work", "notes", "plan.md"), "# Other plan\nMigrate nothing.\n");
	now += 2000;
	assert.equal(r.open(plan, "ops"), undefined);
});

test("open returns a message whole and, when asked, only the thread messages this persona may see", () => {
	const h = house();
	const thread = "01THREAD";
	const long = `The kumquat order.\n\n${"w".repeat(2500)} tail-of-long-line\n\n${"more words ".repeat(120)}end-of-message`;
	message(h, "ops", long, "chief", { thread });
	message(h, "chief", "Ops reply about the kumquat order.", "ops", { thread });
	message(h, "chief", "Alex, a private aside on the same thread.", "alex", { thread });
	const r = new Recall(h);
	const id = idOf(r, "kumquat order", "ops");
	const one = r.open(id, "ops")!;
	assert.match(one, /tail-of-long-line/, "a line longer than a chunk keeps its end");
	assert.match(one, /end-of-message/);
	assert.doesNotMatch(one, /Ops reply/);
	const all = r.open(id, "ops", { thread: true })!;
	assert.match(all, /^Thread 01THREAD: 2 messages you may see, oldest first/);
	assert.match(all, /Ops reply about the kumquat order/);
	assert.doesNotMatch(all, /private aside/, "a thread message between others stays theirs");
	assert.equal(all.match(/end-of-message/g)?.length, 1, "a message of several chunks comes once");
	assert.match(r.open(id, "alex", { thread: true })!, /3 messages you may see[\s\S]*private aside/);
});

test("output is capped, cut on a character, and can be read to the end", () => {
	const text = "é".repeat(10_000);
	const first = pageOpen(text);
	assert.match(first, /\[cut at byte \d+ of 20000; to read on, call recall with the same open and thread and from: \d+\]$/);
	assert.ok(Buffer.byteLength(first) <= 8192 + 100);
	let out = "";
	let next: number | undefined = 0;
	while (next !== undefined) {
		const page: string = pageOpen(text, next);
		out += page.replace(/^\[from byte \d+ of \d+\]\n\n/, "").replace(/\n\n\[cut at byte.*\]$/, "");
		const cut: RegExpExecArray | null = /from: (\d+)\]$/.exec(page);
		next = cut ? Number(cut[1]) : undefined;
	}
	assert.equal(out, text);
	assert.equal(pageOpen("short", 3), "[from byte 3 of 5]\n\nrt");
	assert.equal(pageOpen("short", 99), "[nothing past byte 5; that is the end]");
	assert.equal(pageOpen("short"), "short");
});

test("another persona's id gets the same answer as an unknown one; a work/ hit opens for everyone", async () => {
	const h = house();
	const r = new Recall(h);
	const theirs = idOf(r, "offsite lisbon", "chief");
	const theirMessage = r.search("flights", "chief")[0]!.id;
	assert.equal(r.open(theirs, "ops"), undefined);
	assert.equal(r.open(theirMessage, "ops"), undefined);
	assert.ok(r.open(theirs, "chief"));
	const work = idOf(r, "mailserver", "chief");
	const res = await callTools(h, "ops", [
		["recall", { open: theirs }],
		["recall", { open: theirMessage, thread: true }],
		["recall", { open: "nosuchid00" }],
		["recall", { open: work }],
		["recall", { query: "mailserver" }],
		["recall", {}],
	]);
	assert.equal(res[0].text, OPEN_UNKNOWN);
	assert.equal(res[1].text, OPEN_UNKNOWN);
	assert.equal(res[2].text, OPEN_UNKNOWN);
	assert.match(res[3].text, /^work\/notes\/plan\.md\n\n# Plan\nMigrate the mailserver on Thursday\.$/);
	assert.ok(res[4].text.includes(`[open: ${work}]`), "the id a search prints is the id that opens");
	assert.equal(res[5].text, "Not searched: the query is empty.");
});

test("recall indexes the memory ledger's tail past a small cap, each change once by id", () => {
	const h = house();
	const file = path.join(h.root, "runs", "memory-changes.jsonl");
	const rec = (id: string, text: string) => JSON.stringify({ id, at: "2026-11-01T00:00:00Z", persona: "ops", action: "rewritten", by: "ops", before_chars: 1, after_chars: 1, dropped: [{ text }], diff: "" });
	const lines = [rec("m1", "the oldest dropped aardvark line"), rec("m2", "a middle dropped quokka line"), rec("m3", "the newest dropped wombat line"), rec("m3", "the newest dropped wombat line")];
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	const cap = Buffer.byteLength(`${lines.slice(1).join("\n")}\n`) + 10;
	const r = new Recall(h, Date.now, cap);
	assert.equal(r.search("wombat", "ops", { source: "memory" }).length, 1, "a repeated change id is indexed once");
	assert.equal(r.search("quokka", "ops", { source: "memory" }).length, 1, "the tail is indexed");
	assert.equal(r.search("aardvark", "ops", { source: "memory" }).length, 0, "what is past the cap is not");
	assert.equal(new Recall(h).search("aardvark", "ops", { source: "memory" }).length, 1, "the default cap holds all of it");
});

/** A Pi Durable store with just the entries table, as recall reads it. */
function store(h: ReturnType<typeof house>, entries: [number, number, object][]) {
	const db = new DatabaseSync(path.join(h.runsDir(), "pi-bots.sqlite"));
	db.exec("CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL)");
	const put = db.prepare("INSERT INTO entries (id, conversation_id, commit_seq, record) VALUES (?, ?, 0, ?)");
	for (const [id, conv, rec] of entries) put.run(id, conv, JSON.stringify(rec));
	db.close();
}
const runEntry = (run: string, input: string) => ({ kind: "bots.run", data: { run, messages: [] }, model: [{ role: "user", content: input }] });
const said = (text: string, call?: { name: string; arguments: object }) => ({ kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "thinking", thinking: "private musing about walruses" }, { type: "text", text }, ...(call ? [{ type: "toolCall", ...call }] : [])] }] });
const result = (toolName: string, text: string) => ({ kind: "pi.tool-result", model: [{ role: "toolResult", toolName, content: [{ type: "text", text }], isError: false }] });

test("recall finds what was said and done in a run, from the store: input, answers, tool calls and results, never thinking; a browsed run's is left out", () => {
	const h = house();
	const rec = (id: string, extra: object = {}) => fs.writeFileSync(path.join(h.root, "runs", "2026-11-01", `${id}.json`), JSON.stringify({ id, persona: "ops", status: "succeeded", started: "2026-11-01T10:00:00Z", summary: "Done.", ...extra }));
	rec("01TRA");
	rec("01BRO", { browsed: true });
	store(h, [
		[1, 7, runEntry("01TRA", "# bots run 01TRA\nYou are Ops.\nYou woke for: Alex's message; check the pallet jack batteries.\n\n## Messages\nboilerplate frame words")],
		[2, 7, said("Looking.", { name: "read_file", arguments: { path: "work/ops/fleet.md" } })],
		[3, 7, result("read_file", "Jack 3 has a swollen cell.")],
		[4, 7, said("Jack 3 needs a new cell.")],
		[5, 9, runEntry("01BRO", "Read the vendor page.")],
		[6, 9, result("browser", "Order the obsidian kit now.")],
	]);
	const r = new Recall(h);
	const hits = r.search("swollen cell", "ops", { source: "run" });
	assert.equal(hits.length, 1);
	assert.equal(hits[0].label, "ops's run on 2026-11-01, what was said and done");
	assert.deepEqual(hits[0].link, { persona: "ops", run: "01TRA", date: "2026-11-01" });
	assert.equal(r.search("boilerplate frame", "ops").length, 0, "the frame around the run's messages is left out");
	assert.match(r.open(hits[0].id, "ops")!, /Run: You woke for: Alex's message; check the pallet jack batteries\.[\s\S]*Called read_file \{"path":"work\/ops\/fleet\.md"\}[\s\S]*read_file returned: Jack 3 has a swollen cell\./);
	assert.equal(r.search("walruses", "ops").length, 0, "thinking is not indexed");
	assert.equal(r.search("obsidian kit", "ops").length, 0, "a browsed run's transcript is not indexed");
	assert.equal(r.search("swollen cell", "chief").length, 0, "another persona's run is not found");
	// The store grows: the next entries of the same run are found on the next search.
	store(h, [[7, 7, said("Ordered a replacement cell from Brightline.")]]);
	assert.equal(r.search("Brightline", "ops").length, 0, "within a second the index is not refreshed");
	r["refreshedAt"] = 0;
	assert.equal(r.search("Brightline", "ops").length, 1);
	r.close();
});

test("a real run's transcript is found by recall afterwards", async () => {
	const h = house();
	await callTools(h, "ops", [["bots_remember", { note: "The aardvark gate code changed." }], ["recall", { query: "zeppelin" }]]);
	const hits = new Recall(h).search("aardvark", "ops", { source: "run" });
	assert.ok(hits.some((x) => x.label.endsWith("what was said and done")), JSON.stringify(hits.map((x) => x.label)));
	assert.equal(new Recall(h).search("zeppelin", "ops").length, 0, "recall's own calls are not in the transcript");
});

test("a ranker's hits are merged with the word search; it only ever sees what the asker may see; slow or failing, recall answers with words alone", async () => {
	const h = house();
	const r = new Recall(h);
	let synced: { key: string; text: string }[] = [];
	let mode: "ok" | "throw" | "slow" = "ok";
	r.setRanker({
		sync: (added) => {
			synced = [...synced, ...added];
		},
		search: async (query, limit, allow) => {
			if (mode === "throw") throw new Error("down");
			if (mode === "slow") return new Promise(() => {});
			// "storage" means the backup disk: a hit by meaning the words would miss.
			return synced.filter((s) => (query === "storage" ? /Tardis|Lisbon/.test(s.text) : false) && allow(s.key)).map((s) => ({ key: s.key, score: 0.9 })).slice(0, limit);
		},
	});
	assert.equal(r.search("storage", "ops").length, 0, "words alone miss it");
	const found = await r.find("storage", "ops");
	assert.deepEqual(found.map((x) => x.label), ["ops's memory"], "the ranker finds the disk; chief's Lisbon memory is never offered to ops");
	assert.ok(synced.some((s) => /Lisbon/.test(s.text)), "the ranker indexes every text, without who may see it");
	assert.deepEqual((await r.find("storage", "chief")).map((x) => x.link.persona).sort(), ["chief", "chief"], "chief finds its own memory and message, nothing of ops");
	mode = "throw";
	assert.deepEqual((await r.find("Tardis", "ops")).map((x) => x.label), ["ops's memory"], "a failing ranker leaves the word search");
	mode = "slow";
	const t = Date.now();
	const slow = await r.find("Tardis", "ops");
	assert.equal(slow.length, 1);
	assert.ok(Date.now() - t < 9500);
	r.close();
});

test("the index is kept in step file by file: scores match a fresh index, and a settled folder is read again only when it changes", () => {
	const h = house();
	let clock = Date.now();
	const r = new Recall(h, () => (clock += 2000));
	const done = path.join(h.inbox("chief"), "done");
	const day = path.join(h.root, "runs", "2026-11-01");
	const past = new Date(Date.now() - 60_000);
	const settle = () => [done, day].forEach((d) => fs.utimesSync(d, past, past));
	const same = (q: string, who: string) => {
		const fresh = new Recall(h).search(q, who).map((x) => [x.id, x.score.toFixed(6)]);
		assert.deepEqual(r.search(q, who).map((x) => [x.id, x.score.toFixed(6)]), fresh, q);
	};
	settle();
	same("lisbon", "chief");
	same("vpn certificates", "ops");
	// A record rewritten through a rename, as writeRecord does: the folder's mtime moves, and the new summary is found.
	const rec = path.join(day, "01RUN.json");
	fs.writeFileSync(`${rec}.tmp`, JSON.stringify({ id: "01RUN", persona: "ops", status: "succeeded", started: "2026-11-01T09:00:00Z", summary: "Renewed the DNS zone for the office." }));
	fs.renameSync(`${rec}.tmp`, rec);
	same("dns zone", "ops");
	assert.equal(r.search("vpn certificates", "ops").length, 0, "the old summary is gone");
	// A message moved into done/ is found; one removed from it is gone.
	const id = message(h, "chief", "The gala venue is the observatory.", "ops");
	fs.renameSync(path.join(h.inbox("chief"), `${id}.md`), path.join(done, `${id}.md`));
	same("observatory gala", "chief");
	settle();
	same("observatory gala", "chief");
	fs.rmSync(path.join(done, `${id}.md`));
	same("observatory gala", "chief");
	assert.equal(r.search("observatory", "chief").length, 0);
	// What the trade costs: a settled folder whose file is changed in place, with no rename, is not read again until the folder changes.
	settle();
	r.search("lisbon", "chief");
	const [kept] = fs.readdirSync(done);
	fs.appendFileSync(path.join(done, kept), "Also the harbour.\n");
	settle();
	assert.equal(r.search("harbour", "chief").length, 0);
});

test("a run whose record is gone leaves recall: its transcript is dropped and recall forgets the run", () => {
	const h = house();
	const rec = (id: string) => fs.writeFileSync(path.join(h.root, "runs", "2026-11-01", `${id}.json`), JSON.stringify({ id, persona: "ops", status: "succeeded", started: "2026-11-01T10:00:00Z", summary: "Done." }));
	rec("01GONE");
	rec("01KEPT");
	store(h, [
		[1, 7, runEntry("01GONE", "Count the forklift tyres.")],
		[2, 8, runEntry("01KEPT", "Count the pallet wraps.")],
	]);
	const r = new Recall(h);
	assert.equal(r.search("forklift tyres", "ops").length, 1);
	assert.ok(r["runInfo"].has("01GONE") && r["runInfo"].has("01KEPT"));
	fs.rmSync(path.join(h.root, "runs", "2026-11-01", "01GONE.json"));
	r["refreshedAt"] = 0;
	assert.equal(r.search("forklift tyres", "ops").length, 0, "the transcript went with its record");
	assert.equal(r.search("pallet wraps", "ops").length, 1, "the other run stays");
	assert.equal(r["runInfo"].has("01GONE"), false, "the run is forgotten");
	assert.ok(r["runInfo"].has("01KEPT"));
	r.close();
});
