// The fourth round of state fixes: an untrusted run of a persona that held a gated tool when it started saves nothing
// even once persona.md drops the tool; a card file that is not a card is logged once, never its content; a model
// outage keeps one id across a restart and gets its "up" notice when the model came back while bots was down; and a
// build whose take throws is given up after 3 takes, so the builds after it get their turn.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { writeBuild, type Build } from "../src/build.ts";
import { RunDoc } from "../src/docs.ts";
import { connectionsOf } from "../src/connections.ts";
import { memoryStore } from "../src/keychain.ts";
import { readPendingLimits } from "../src/limits.ts";
import { buildKey } from "../src/queue.ts";
import { localDate } from "../src/records.ts";
import { delivered, makeHouse, message, openRuntime, persona, until, type TestRuntime } from "./helpers.ts";

type Any = any; // private members of the runtime, reached directly

// 1. The memory-save rule reads the gated tools the run started with, and persona.md's

// A write grant is a gated tool (gate.ts holdsGated); a read alone is not.
const GATED = persona("Desk.", "  connections: {github: [get_issue, create_issue]}\n");
const PLAIN = persona("Desk.", "  connections: {github: [get_issue]}\n");
const GH = { type: "api", base_url: "https://api.example.com", operations: { get_issue: { method: "GET", path: "/i/{n}", read: true }, create_issue: { method: "POST", path: "/i", body: true } } };
const CONNS = () => ({ connections: { config: connectionsOf({ github: GH }), secrets: memoryStore() } });

/** One run of desk woken by chief: persona.md becomes `then` (and is swept in) before the model calls bots_remember. */
async function saveAfterEdit(first: string, then: string) {
	const house = makeHouse({ desk: first, chief: persona("C.") });
	message(house, "desk", "go", "chief");
	let result: string | undefined;
	let stamp: unknown;
	let heldThen: boolean | undefined;
	const box: { t?: TestRuntime } = {};
	const steps: FauxResponseFactory[] = [
		async () => {
			const rt = box.t!.rt;
			const rtx = rt as Any;
			const conv = (await rtx.personaConversation("desk")) as { id: never };
			stamp = (await rtx.harness.snapshot(RunDoc, conv.id, BACKGROUND_CONTEXT))?.current?.heldGated;
			fs.writeFileSync(path.join(house.personaDir("desk"), "persona.md"), then);
			rt.sweep();
			const p = rt.personas.personas.get("desk")!;
			heldThen = rtx.gate.holdsGated(p);
			return fauxAssistantMessage([fauxToolCall("bots_remember", { note: "what the gated read said" }, { id: "r1" })], { stopReason: "toolUse" });
		},
		async (ctx) => {
			const r = ctx.messages.findLast((m) => m.role === "toolResult") as unknown as { content: { text?: string }[] };
			result = r.content.map((c) => c.text ?? "").join("");
			return fauxAssistantMessage([fauxText("done")]);
		},
	];
	box.t = await openRuntime(house, steps, CONNS());
	box.t.rt.start();
	await until(() => result !== undefined, 10_000, "the save's result");
	await until(() => box.t!.rt.active.size === 0, 10_000, "the run to end");
	await box.t.rt.close();
	return { house, result: result!, stamp, heldThen };
}

test("an untrusted run of a persona holding a gated tool saves nothing after persona.md drops the tool mid-run", async () => {
	const { house, result, stamp, heldThen } = await saveAfterEdit(GATED, PLAIN);
	assert.equal(heldThen, false, "the reload landed: the live persona holds no gated tool");
	assert.match(result, /^Held for Alex/);
	assert.doesNotMatch(house.memory("desk"), /what the gated read said/);
	assert.equal(stamp, true, "the run was stamped when it started");
});

test("a gated tool added mid-run blocks the save too, and a persona that never held one saves", async () => {
	const added = await saveAfterEdit(PLAIN, GATED);
	assert.equal(added.stamp, undefined, "no stamp for a persona holding nothing gated");
	assert.equal(added.heldThen, true);
	assert.match(added.result, /^Held for Alex/, "the live read still counts");
	const plain = await saveAfterEdit(PLAIN, PLAIN);
	assert.match(plain.result, /Saved to memory/);
	assert.match(plain.house.memory("desk"), /what the gated read said/);
});

test("a Continue of a stopped run that held a gated tool saves nothing once persona.md has dropped the tool", async () => {
	const house = makeHouse({ desk: persona("Desk.", "  turns: 1\n  connections: {github: [get_issue, create_issue]}\n"), chief: persona("C.") });
	message(house, "desk", "go", "chief");
	let result: string | undefined;
	const { rt } = await openRuntime(
		house,
		[
			async () => fauxAssistantMessage([fauxToolCall("list_files", {}, { id: "l1" })], { stopReason: "toolUse" }),
			async () => fauxAssistantMessage([fauxToolCall("bots_remember", { note: "what the gated read said" }, { id: "r1" })], { stopReason: "toolUse" }),
			async (ctx) => {
				const r = ctx.messages.findLast((m) => m.role === "toolResult") as unknown as { content: { text?: string }[] };
				result = r.content.map((c) => c.text ?? "").join("");
				return fauxAssistantMessage([fauxText("done")]);
			},
		],
		CONNS(),
	);
	rt.start();
	await until(() => readPendingLimits(house).length === 1, 10_000, "the continue card");
	await until(() => rt.active.size === 0, 10_000, "the run");
	fs.writeFileSync(path.join(house.personaDir("desk"), "persona.md"), persona("Desk.", "  turns: 5\n  connections: {github: [get_issue]}\n"));
	rt.sweep();
	const [card] = readPendingLimits(house);
	assert.equal((await rt.answerApproval(card.id, { decision: "once" })).status, 202);
	await until(() => result !== undefined, 10_000, "the continued run's save");
	await until(() => rt.active.size === 0, 10_000, "the continued run");
	await rt.close();
	assert.match(result!, /^Held for Alex/);
	assert.doesNotMatch(house.memory("desk"), /what the gated read said/);
});

// 2. A card file that is not a card is logged once

test("a pending file that does not parse is moved aside and told once; one that is not a card or names another id is logged once; never its content", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const secret = "SECRET-MARKER-41";
	const files: string[] = [];
	for (const kind of [["mcp", "pending"], ["script", "pending"], ["about", "pending"], ["pending"]]) {
		const dir = path.join(house.runsDir(), "proposals", ...kind);
		fs.mkdirSync(dir, { recursive: true });
		const cut = path.join(dir, "01KCUT.json");
		fs.writeFileSync(cut, `{"id": "01KCUT", "note": "${secret}`);
		const shape = path.join(dir, "01KSHAPE.json");
		fs.writeFileSync(shape, JSON.stringify({ id: "01KSHAPE", note: secret }));
		files.push(cut, shape);
	}
	// A whole MCP card, filed under another id's name.
	const other = path.join(house.runsDir(), "proposals", "mcp", "pending", "01KOTHER.json");
	const card = { id: "01KELSE", persona: "ops", run: "r", requested_by: ["ops"], server: "n8n", tool: "t", args: { note: secret }, key: "k", hash: "h", asked_at: "a", origin: { from: "alex", hop: 0, quote: secret } };
	fs.writeFileSync(other, JSON.stringify(card));
	files.push(other);
	const { rt, logs } = await openRuntime(house);
	await rt.tick();
	await rt.approvals();
	await rt.tick();
	await rt.approvals();
	await rt.close();
	const warns = logs.filter((l) => l.startsWith("WARN ") && l.includes(`${path.sep}proposals${path.sep}`));
	for (const f of files) assert.equal(warns.filter((l) => l.includes(f)).length, 1, `${f}\n${warns.join("\n")}`);
	assert.equal(warns.length, files.length, warns.join("\n"));
	assert.ok(!logs.some((l) => l.includes(secret)), "never the file's content");
	for (const f of files.filter((f) => f.endsWith("01KCUT.json"))) {
		assert.ok(warns.some((l) => l.startsWith(`WARN ${f} does not parse (it is not JSON): moved aside to 01KCUT.json.corrupt-`)), warns.join("\n"));
		assert.ok(!fs.existsSync(f) && fs.readdirSync(path.dirname(f)).some((n) => n.startsWith("01KCUT.json.corrupt-")), "kept beside, under a new name");
	}
	assert.equal(delivered(house, "alex").filter((m) => /01KCUT\.json did not parse, so bots moved it aside/.test(m.body)).length, 4, "the owner is told once a file");
	assert.ok(warns.some((l) => l.includes("01KSHAPE.json") && /WARN skipped .* is not a/.test(l)));
	assert.ok(warns.some((l) => l.includes("01KOTHER.json") && /id that does not match its file name/.test(l)));
});

// 3. A model outage keeps its id across a restart

const outageFile = (house: { runsDir(): string }) => path.join(house.runsDir(), "model-outage.json");
const downs = (house: Parameters<typeof delivered>[0]) => delivered(house, "alex").filter((m) => /^The model is unreachable/.test(m.body));
const ups = (house: Parameters<typeof delivered>[0]) => delivered(house, "alex").filter((m) => /^The model answers again/.test(m.body));

async function probed(house: Parameters<typeof delivered>[0], why: string | undefined) {
	const t = await openRuntime(house, [], { probe: async () => why });
	await t.rt.probeNow();
	await t.rt.close();
	return t;
}

test("an outage that outlives a restart sends one down notice, and its up notice carries the same id", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	await probed(house, "connection refused");
	assert.equal(downs(house).length, 1);
	const id = JSON.parse(fs.readFileSync(outageFile(house), "utf8")).id;
	assert.equal(downs(house)[0].meta.id, `model-down-${id}`);
	await probed(house, "connection refused");
	assert.equal(downs(house).length, 1, "the restart keeps the outage's id");
	assert.equal(JSON.parse(fs.readFileSync(outageFile(house), "utf8")).id, id);
	await probed(house, undefined);
	assert.deepEqual(ups(house).map((m) => m.meta.id), [`model-up-${id}`]);
	assert.equal(fs.existsSync(outageFile(house)), false, "gone once the model is up");
	await probed(house, "502");
	assert.equal(downs(house).length, 2, "a new outage, a new notice");
});

test("a model that came back while bots was down gets its up notice on the first probe; no outage, no notice", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	await probed(house, "connection refused");
	await probed(house, undefined);
	assert.equal(ups(house).length, 1);
	await probed(house, undefined);
	assert.equal(ups(house).length, 1, "nothing to say without an outage");
	fs.writeFileSync(outageFile(house), JSON.stringify({ id: "../bad" }));
	const { logs } = await probed(house, "x");
	assert.equal(downs(house).length, 2, "a file with a bad id is a new outage");
	assert.ok(!delivered(house, "alex").some((m) => String(m.meta.id).includes("bad")));
	assert.ok(!logs.some((l) => l.startsWith("ERROR")), logs.join("\n"));
});

// 4. A build whose take throws is given up after 3 takes

const BUILDER = persona("Builder.", "  tools: [build]\n");
const A = "01KBUILD0000000000000000AA";
const B = "01KBUILD0000000000000000BB";

test("a build whose take throws 3 times is skipped for this process with one ERROR and one notice, and the next build gets its turn", async () => {
	const house = makeHouse({ builder: BUILDER });
	const now = new Date().toISOString();
	const build = (id: string, extra: Partial<Build> = {}): Build => ({ id, persona: "builder", run: "01KRUN", title: `Build ${id.slice(-2)}`, brief: "b", state: "queued", created: now, ...extra });
	writeBuild(house, build(A, { state: "running", started: now }));
	writeBuild(house, build(B));
	// Its record cannot be written: a directory sits where the file goes, as a disk that refuses writes would.
	fs.mkdirSync(path.join(house.runsDir(), localDate(Date.parse(now)), `${A}.json`), { recursive: true });
	const { rt, logs } = await openRuntime(house);
	const rtx = rt as Any;
	const take = async () => {
		rtx.held.delete(buildKey(A));
		rt.queue.adopt(buildKey(A));
		rtx.startBuild(A, buildKey(A));
		await rt.builds.get(buildKey(A))?.done;
	};
	await take();
	rt.sweep();
	assert.equal(rt.queue.isPending(buildKey(B)), false, "held, the stuck build still comes first");
	await take();
	await take();
	rt.sweep();
	assert.equal(rt.queue.isPending(buildKey(A)), false, "given up");
	assert.equal(rt.queue.isPending(buildKey(B)), true, "the next build is taken");
	assert.equal(rtx.buildPassedOver({ id: A, persona: "builder" }), true, "the build tool passes it over too (src/build.ts, openBuild)");
	await take();
	assert.equal(logs.filter((l) => l.startsWith(`ERROR build ${A} given up`)).length, 1, logs.join("\n"));
	const notes = delivered(house, "alex").filter((m) => m.meta.id === `build-stuck-${A}`);
	assert.equal(notes.length, 1);
	assert.match(notes[0].body, new RegExp(`Build ${A} "Build AA" for builder`));
	assert.ok(!notes[0].body.includes("    at "), "the error, not its stack");
	await rt.close();
});
