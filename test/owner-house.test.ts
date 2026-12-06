// A new house (owner id `owner`) behaves as a legacy one (`alex`) at every place the owner's identity is read: trust, who a
// message is from or for, inboxes, cards, tasks, recall, the browser's reading of the owner's words, and the logs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { goalReply } from "../src/goals.ts";
import { ownerWords } from "../src/browser-words.ts";
import { checkDelete, readPending } from "../src/proposal.ts";
import { sweepUploads } from "../src/attachments.ts";
import { aboutCardHash, writeAboutCard, readAbout, type AboutCard } from "../src/about.ts";
import { localIso } from "../src/records.ts";
import { ulid } from "../src/house.ts";
import { importSkill } from "../src/skill-import.ts";
import { buildPrompt } from "../src/prompt.ts";
import { Recall } from "../src/recall.ts";
import { listen } from "../src/web.ts";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { taskFrame } from "../plugins/tasks/index.ts";
import { ALEX, boardIn, callTools, delivered, makeHouse, message, NEW_OWNER, openRuntime, persona, until } from "./helpers.ts";

const NEW = (personas: Record<string, string> = { ops: persona("Ops.", "  tools: [tasks]\n"), admin: persona("Admin.") }) => makeHouse(personas, "owner:\n  name: Sam\n", { legacy: false });
const TOKEN = "t".repeat(40);

test("a run started by the owner's message is trusted in a new house; one started by a message from alex is not", async () => {
	for (const [from, want] of [["owner", true], ["alex", false]] as const) {
		const h = NEW({ ops: persona("Ops.") });
		message(h, "ops", "hello", from);
		let seen: boolean | undefined;
		const { rt } = await openRuntime(h, [async () => ((seen = rt.active.get("ops")?.run.trusted), fauxAssistantMessage([fauxText("ok")]))]);
		rt.start();
		await until(() => seen !== undefined && rt.active.size === 0, 10_000, `${from}'s run`);
		await rt.close();
		assert.equal(seen, want, `a run started by ${from}`);
	}
});

test("the admin's delete needs the owner's own request: passes for owner and refuses for alex in a new house, the other way in a legacy one", async () => {
	// The admin's delete needs the owner's own request in the run: it passes for `owner` and refuses for `alex`.
	const own = NEW({ admin: persona("Admin."), example: persona("Example.", "", "Does a thing.") });
	const [ok] = await callTools(own, "admin", [["bots_persona_delete", { persona: "example", reason: "asked" }]]);
	assert.doesNotMatch(ok.text, /^Not proposed/, ok.text);
	assert.deepEqual(readPending(own).map((p) => p.requested_by), [["owner"]]);
	const other = NEW({ admin: persona("Admin."), example: persona("Example.", "", "Does a thing.") });
	const [refused] = await callTools(other, "admin", [["bots_persona_delete", { persona: "example", reason: "asked" }]], "alex");
	assert.match(refused.text, /^Not proposed: a delete needs/);
	assert.deepEqual(readPending(other), []);
	// The legacy house is the other way round.
	const legacy = makeHouse({ admin: persona("Admin."), example: persona("Example.", "", "Does a thing.") });
	const [no] = await callTools(legacy, "admin", [["bots_persona_delete", { persona: "example", reason: "asked" }]], "owner");
	assert.match(no.text, /^Not proposed: a delete needs/);
});

test("bots_send and bots_ask address the owner by id; the other id is not an address", async () => {
	const h = NEW();
	const r = await callTools(h, "ops", [
		["bots_send", { to: "owner", text: "hello" }],
		["bots_send", { to: "alex", text: "wrong house" }],
		["bots_ask", { question: "which?" }],
	]);
	assert.match(r[0].text, /^Sent \S+ to owner/);
	assert.match(r[1].text, /^Not sent: "alex" is not a persona id or "owner" \(the owner\)\./);
	assert.doesNotMatch(r[2].text, /^Not sent/);
	const got = delivered(h, "owner");
	assert.equal(got.length, 2, "the send and the question");
	assert.ok(got.every((m) => m.meta.from === "ops" && m.meta.to === "owner"));
	assert.equal(fs.existsSync(path.join(h.root, "alex")), false, "a new house never grows an alex/");
	// A legacy house takes alex and refuses owner.
	const l = makeHouse({ ops: persona("Ops.") });
	const [a, b] = await callTools(l, "ops", [["bots_send", { to: "alex", text: "hi" }], ["bots_send", { to: "owner", text: "no" }]]);
	assert.match(a.text, /^Sent/);
	assert.match(b.text, /^Not sent: "owner" is not a persona id or "alex" \(the owner\)\./);
	assert.equal(fs.existsSync(path.join(l.root, "owner")), false, "nor an owner/");
});

test("the hop limit sends a message to the owner's inbox", () => {
	const h = NEW();
	message(h, "ops", "again", "admin", { hop: 9 });
	const m = h.scan("ops").messages[0];
	const r = h.rerouteIfOver(m, 4)!;
	assert.equal(r.meta.to, "owner");
	assert.match(r.meta.note ?? "", /sent to owner instead of ops/);
	assert.equal(path.dirname(r.path), path.join(h.root, "owner", "inbox"));
	assert.equal(h.rerouteIfOver({ ...m, meta: { ...m.meta, to: "owner" } }, 4), undefined, "already the owner's");
	assert.equal(fs.existsSync(path.join(h.root, "alex")), false);
});

test("feedback and goal framing apply to the owner's messages and not to alex's in a new house", () => {
	const msg = (from: string, kind: string) => ({ meta: { id: "M", from, to: "ops", thread: "T", hop: 0, created: "x", kind }, body: "b", path: "" });
	const base = { runId: "R", persona: "ops", now: Date.now(), waiting: 0, triggers: ["alex" as const] };
	const p = (owner: typeof NEW_OWNER, from: string, kind: string) => buildPrompt({ ...base, owner, messages: [msg(from, kind)] });
	assert.match(p(NEW_OWNER, "owner", "feedback"), /says your earlier message was not right/);
	assert.doesNotMatch(p(NEW_OWNER, "alex", "feedback"), /not right/);
	assert.match(p(NEW_OWNER, "owner", "goal"), /standing goal/);
	assert.doesNotMatch(p(NEW_OWNER, "alex", "goal"), /standing goal/);
	assert.match(p(ALEX, "alex", "goal"), /standing goal/);
	assert.doesNotMatch(p(ALEX, "owner", "goal"), /standing goal/);
	// A task the owner made is named for the owner, one a persona made by its id.
	const task = (creator: string) => ({ meta: { ...msg("bots", "task").meta, plugin: "tasks", data: { id: "t1", attempt: 1, creator } }, body: "b", path: "" });
	const frame = (m: { meta: { kind?: string; data?: Record<string, unknown> } }) => taskFrame({ kind: m.meta.kind, data: m.meta.data }, NEW_OWNER);
	assert.match(buildPrompt({ ...base, owner: NEW_OWNER, messages: [task("owner")], frame }), /made by the owner\./);
	assert.match(buildPrompt({ ...base, owner: NEW_OWNER, messages: [task("chief")], frame }), /made by chief\./);
});

test("the judge reads a goal's reply sent to the owner's id", () => {
	const entry = (to: string) => [{ model: [{ role: "assistant", content: [{ type: "toolCall", name: "bots_send", arguments: { to, text: "the answer" } }] }] }] as never;
	assert.match(goalReply(entry("owner"), "owner"), /the answer/);
	assert.doesNotMatch(goalReply(entry("alex"), "owner"), /the answer/);
});

async function web(house: ReturnType<typeof NEW>, steps: Parameters<typeof openRuntime>[1] = [], start = true) {
	const { rt } = await openRuntime(house, steps);
	const port = await new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});
	const w = await listen({ ...rt.config, port }, TOKEN);
	w.attach(rt);
	if (start) rt.start();
	const call = (route: string, init: RequestInit = {}) =>
		fetch(`http://127.0.0.1:${port}${route}`, { ...init, headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } });
	return { rt, w, call };
}

test("the page's API in a new house: a message is from the owner, the owner's inbox is the unread list, feedback is the owner's", async () => {
	const h = NEW();
	const { rt, w, call } = await web(h, [async () => (await import("@earendil-works/pi-ai")).fauxAssistantMessage([(await import("@earendil-works/pi-ai")).fauxText("ok")])]);
	try {
		const personas = (await (await call("/api/personas")).json()) as { owner: { id: string; name: string | null } };
		assert.deepEqual(personas.owner, { id: "owner", name: "Sam" });
		assert.equal((await call("/api/messages", { method: "POST", body: JSON.stringify({ to: "owner", text: "x" }) })).status, 400, "the owner is not a persona to write to");
		const sent = (await (await call("/api/messages", { method: "POST", body: JSON.stringify({ to: "ops", text: "hello" }) })).json()) as { id: string };
		const mine = [...delivered(h, "ops")].find((m) => String(m.meta.id) === sent.id)!;
		assert.equal(mine.meta.from, "owner");
		// What a persona sent to the owner is unread until it is read.
		const id = message(h, "owner", "a report", "ops");
		await until(() => rt.unreadAll().ops === 1, 5000, "the unread count");
		const list = (await (await call("/api/messages?persona=owner")).json()) as { messages: { id: string; to: string }[] };
		assert.ok(list.messages.some((m) => m.id === id && m.to === "owner"));
		assert.equal((await call("/api/messages?persona=alex")).status, 404, "alex is no one here");
		assert.equal((await call("/api/personas/owner/read", { method: "POST", body: "{}" })).status, 400);
		assert.equal((await call("/api/personas/ops/read", { method: "POST", body: "{}" })).status, 200);
		assert.equal(rt.unreadAll().ops ?? 0, 0);
		// Not right on the reply: the feedback message is from the owner.
		const fb = await call("/api/feedback", { method: "POST", body: JSON.stringify({ persona: "ops", message: id, verdict: "wrong", note: "no" }) });
		assert.ok(fb.ok, await fb.clone().text());
		assert.ok(delivered(h, "ops").some((m) => m.meta.kind === "feedback" && m.meta.from === "owner"));
	} finally {
		await w.close();
		await rt.close();
	}
	assert.equal(fs.existsSync(path.join(h.root, "alex")), false);
});

test("the cli's send is from the owner of the house", () => {
	const h = NEW();
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-home-"));
	const r = spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "src", "cli.ts"), "send", "ops", "hi"], { env: { ...process.env, HOME: home, BOTS_HOUSE: h.root }, encoding: "utf8" });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(delivered(h, "ops")[0].meta.from, "owner");
	const l = makeHouse({ ops: persona("Ops.") });
	assert.equal(spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "src", "cli.ts"), "send", "ops", "hi"], { env: { ...process.env, HOME: home, BOTS_HOUSE: l.root }, encoding: "utf8" }).status, 0);
	assert.equal(delivered(l, "ops")[0].meta.from, "alex");
});

test("an imported skill is logged as changed by the owner's id", async () => {
	const h = NEW();
	fs.mkdirSync(path.join(h.personaDir("ops"), "skills"), { recursive: true });
	const src = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-skill-"));
	fs.writeFileSync(path.join(src, "SKILL.md"), "---\nname: tidy-up\ndescription: Tidy the desk.\n---\nSteps.\n");
	importSkill(h, "ops", path.join(src, "SKILL.md"), {});
	const log = fs.readFileSync(path.join(h.runsDir(), "skill-changes.jsonl"), "utf8");
	assert.equal(JSON.parse(log.trim().split("\n")[0]).by, "owner");
});

test("what only the owner's words authorize: the browser reads the owner's id, not alex", () => {
	const h = NEW();
	message(h, "ops", "Book a court at 19:00.", "alex");
	const id = message(h, "ops", "Book a court at 18:00.", "owner");
	const w = ownerWords(h, { id: "ops", body: "" }, { messages: h.scan("ops").messages.map((m) => m.meta.id) }, Date.now());
	assert.equal(w.alex.length, 1, "only the owner's message counts");
	assert.match(w.alex[0].text, /18:00/);
	assert.equal(w.alex[0].id, `m:${id}`);
	const none = NEW();
	message(none, "ops", "Book a court.", "alex");
	assert.equal(ownerWords(none, { id: "ops", body: "" }, { messages: none.scan("ops").messages.map((m) => m.meta.id) }, Date.now()).any, false, "a planted alex message authorizes nothing");
	const legacy = makeHouse({ ops: persona("Ops.") });
	message(legacy, "ops", "Book a court.", "owner");
	assert.equal(ownerWords(legacy, { id: "ops", body: "" }, { messages: legacy.scan("ops").messages.map((m) => m.meta.id) }, Date.now()).any, false, "nor does owner in a legacy house");
});

test("delete asks and recall's seeing everything follow the owner id", () => {
	const h = NEW({ admin: persona("Admin."), ops: persona("Ops.") });
	assert.deepEqual(checkDelete(h, "ops", "r", ["owner"]), []);
	assert.throws(() => checkDelete(h, "ops", "r", ["alex"]), /needs/);
	fs.writeFileSync(path.join(h.personaDir("admin"), "memory.md"), "# Memory\n- the lighthouse key is under the mat\n");
	const r = new Recall(h);
	assert.ok(r.search("lighthouse", "owner").length > 0, "the owner sees a persona's private memory");
	assert.equal(r.search("lighthouse", "alex").length, 0, "alex is no one in a new house");
	assert.equal(r.search("lighthouse", "ops").length, 0, "another persona does not");
	const legacy = makeHouse({ admin: persona("Admin.") });
	fs.writeFileSync(path.join(legacy.personaDir("admin"), "memory.md"), "# Memory\n- the lighthouse key is under the mat\n");
	assert.ok(new Recall(legacy).search("lighthouse", "alex").length > 0);
	assert.equal(new Recall(legacy).search("lighthouse", "owner").length, 0);
});

test("the upload sweep keeps what a message in the owner's done/ names", () => {
	for (const legacy of [true, false]) {
		const h = makeHouse({ ops: persona("Ops.") }, "", { legacy });
		const dir = path.join("work", "uploads", "0".repeat(26));
		fs.mkdirSync(path.join(h.root, dir), { recursive: true });
		const file = path.join(dir, "kept.png");
		fs.writeFileSync(path.join(h.root, file), "x");
		const old = new Date(Date.now() - 90 * 86_400_000);
		for (const p of [path.join(h.root, file), path.join(h.root, dir)]) fs.utimesSync(p, old, old);
		const id = message(h, h.owner.id, "a picture", "ops", { attachments: [file] });
		h.moveToDone(h.scan(h.owner.id).messages.find((m) => m.meta.id === id)!);
		assert.equal(sweepUploads(h), 0, `${h.owner.id}: named by a done message`);
		assert.ok(fs.existsSync(path.join(h.root, file)));
	}
});

test("/api/personas tells the page who the owner is: no name when the house has none, Alex in a legacy house", async () => {
	for (const [h, expected] of [
		[makeHouse({ ops: persona("Ops.") }, "", { legacy: false }), { id: "owner", name: null }],
		[makeHouse({ ops: persona("Ops.") }), { id: "alex", name: "Alex" }],
	] as const) {
		const { rt, w, call } = await web(h);
		try {
			assert.deepEqual(((await (await call("/api/personas")).json()) as { owner: unknown }).owner, expected);
		} finally {
			await w.close();
			await rt.close();
		}
	}
});

test("the owner's profile is about-<owner id>.md: quoted in the prompt, out of reach of file tools, and appended to by an approved card", async () => {
	for (const legacy of [false, true]) {
		const h = makeHouse({ ops: persona("Ops.") }, "", { legacy });
		const file = path.join(h.root, `about-${h.owner.id}.md`);
		// The other id's file only in a legacy house: an about-alex.md in a new house would make it a legacy one.
		const other = path.join(h.root, "about-owner.md");
		fs.writeFileSync(file, "Prefers tea.\n");
		if (legacy) fs.writeFileSync(other, "A planted line.\n");
		assert.equal(readAbout(h), "Prefers tea.\n", "the profile is the file of this house's owner id");
		// The prompt quotes it, and not the other file.
		let system = "";
		message(h, "ops", "hello");
		const { rt } = await openRuntime(h, [async (ctx) => ((system = JSON.stringify(ctx.messages.filter((m) => (m.role as string) === "system"))), fauxAssistantMessage([fauxText("ok")]))]);
		rt.start();
		await until(() => system !== "", 10_000, "the run");
		await until(() => rt.active.size === 0, 10_000, "the run to end");
		assert.match(system, /> Prefers tea\./);
		assert.doesNotMatch(system, /planted line/);
		// An approved card appends to it.
		const c: AboutCard = { id: `about_${ulid()}`, persona: "ops", run: "r1", line: "Likes walks.", why: "Said so.", hash: "", origin: { from: h.owner.id, hop: 0, quote: "walks" }, trust: "alex", asked_at: localIso(Date.now()) } as AboutCard;
		c.hash = aboutCardHash(c);
		writeAboutCard(h, c);
		assert.equal((await rt.answerApproval(c.id, { decision: "once", hash: c.hash })).status, 200);
		assert.equal(fs.readFileSync(file, "utf8"), "Prefers tea.\nLikes walks.\n");
		if (legacy) assert.equal(fs.readFileSync(other, "utf8"), "A planted line.\n", "the other id's file is untouched");
		await rt.close();
		// File tools cannot write it.
		const [refused] = await callTools(h, "ops", [["write_file", { path: `../about-${h.owner.id}.md`, content: "injected" }]]);
		assert.ok(refused.isError || /outside work/.test(refused.text), refused.text);
		assert.equal(fs.readFileSync(file, "utf8"), "Prefers tea.\nLikes walks.\n");
	}
});

test("tasks in a new house: one made on the page is the owner's, and the owner reviews it", async () => {
	const h = NEW();
	const { rt, w, call } = await web(h, [], false);
	try {
		const t = await call("/api/plugins/tasks/tasks", { method: "POST", body: JSON.stringify({ title: "r", body: "b", assignee: "ops", reviewer: "owner" }) });
		assert.equal(t.status, 201, await t.clone().text());
		const made = (await t.json()) as { id: string; creator: string };
		assert.equal(made.creator, "owner");
		boardIn(rt).pass();
		assert.ok(boardIn(rt).complete(made.id, "ops", "result", "o", [boardIn(rt).read(made.id)!.message!]).ok);
		assert.equal(boardIn(rt).read(made.id)!.state, "review");
		assert.equal(boardIn(rt).review(made.id, "alex", "approve", "").ok, false, "alex is no reviewer in a new house");
		const done = await call(`/api/plugins/tasks/tasks/${made.id}/review`, { method: "POST", body: JSON.stringify({ verdict: "approve" }) });
		assert.equal(done.status, 200, await done.clone().text());
		assert.equal(boardIn(rt).read(made.id)!.state, "done");
	} finally {
		await w.close();
		await rt.close();
	}
});
