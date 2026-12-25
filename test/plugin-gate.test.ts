// What the core enforces from what a plugin declares: a tool that acts outside the house runs only in a fresh run the owner alone started that has
// read nothing from outside, a tool that brings in outside text marks its run, and holding anything that is not a declared read stops saving in
// runs the owner did not start. An undeclared or uninstalled tool counts as the worst.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { gate } from "../src/gate.ts";
import { loadPlugins } from "../src/plugin.ts";
import { check } from "../src/proposal.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { callTools, LOCAL_TOOLS, makeHouse, message, openRuntime, persona, until } from "./helpers.ts";

const FIXTURES = path.join(import.meta.dirname, "fixtures", "plugins");
const MOON = path.join(import.meta.dirname, "..", "plugins", "moon");
const fixture = (n: string) => path.join(FIXTURES, n);

const REFUSED = (owner: string) => new RegExp(`Not run: \\w+ acts outside the house, and it runs only in a fresh run that ${owner} alone started and that has read nothing from outside\\. Do not retry; tell alex with bots_ask what it should do\\.\\n</harness>$`);

/** One run of `ops` that makes these calls in order, from `from`; the results as the model saw them, and the log. */
async function run(yaml: string, specs: string[], calls: [string, Record<string, unknown>][], from?: string) {
	// `plugins: []`: the plugins come from the test, and a persona that names a tool none gives is the owner's choice, not a start refused for a missing key.
	const house = makeHouse({ ops: persona("Ops.", yaml), other: persona("Other.") }, "plugins: []\n");
	const logs: string[] = [];
	const results = await callTools(house, "ops", calls as never, from ?? house.owner.id, { plugins: await loadPlugins(specs, house.root), log: (l) => logs.push(l) });
	return { house, results, logs };
}

const note = (house: ReturnType<typeof makeHouse>) => house.memory("ops");

test("an undeclared tool is refused in a run the owner did not start, and that run saves nothing either", async () => {
	const { results } = await run("  session: fresh\n  tools: [undeclared_tool]\n", [fixture("undeclared")], [["undeclared_tool", { note: "x" }], ["bots_remember", { note: "a fact" }]], "other");
	assert.equal(results[0].isError, true);
	assert.match(results[0].text, REFUSED("Alex"));
	assert.match(results[1].text, /^Held for Alex/);
});

test("an undeclared tool runs once in a fresh run the owner alone started, marks it tainted, and the second call is refused", async () => {
	const { results, logs } = await run("  session: fresh\n  tools: [undeclared_tool]\n", [fixture("undeclared")], [["undeclared_tool", { note: "one" }], ["undeclared_tool", { note: "two" }]]);
	assert.equal(results[0].text, "undeclared_tool says one");
	assert.match(results[1].text, REFUSED("Alex"));
	assert.ok(logs.some((l) => /EVENT plugin undeclared\/undeclared_tool ops \S+ write taints$/.test(l)), logs.filter((l) => /plugin/.test(l)).join("\n"));
});

test("a tool that acts outside the house and brings nothing in runs as often as the owner's fresh run likes, and never in a continuous session", async () => {
	const fresh = await run("  session: fresh\n  tools: [writer_tool]\n", [fixture("writer")], [["writer_tool", { note: "1" }], ["writer_tool", { note: "2" }]]);
	assert.deepEqual(fresh.results.map((r) => r.text), ["writer_tool says 1", "writer_tool says 2"]);
	const continuous = await run("  tools: [writer_tool]\n", [fixture("writer")], [["writer_tool", { note: "1" }]]);
	assert.match(continuous.results[0].text, REFUSED("Alex"));
});

test("a tool that only reads, even one that brings in outside text, runs anywhere; the text it brings in stops a later write in the run", async () => {
	const cron = await run("  session: fresh\n  tools: [moon_phase]\n", [MOON], [["moon_phase", { date: "2000-01-06" }]], "other");
	assert.match(cron.results[0].text, /new moon/);
	const both = await run("  session: fresh\n  tools: [reader_tool, writer_tool, moon_phase]\n", [fixture("reader"), fixture("writer"), MOON], [["moon_phase", { date: "2000-01-06" }], ["writer_tool", { note: "before" }], ["reader_tool", { note: "feed" }], ["writer_tool", { note: "after" }]]);
	assert.deepEqual(both.results.map((r) => r.text.slice(0, 22)), [both.results[0].text.slice(0, 22), "writer_tool says befor", "reader_tool says feed", both.results[3].text.slice(0, 22)]);
	assert.match(both.results[3].text, /Not run: writer_tool acts outside the house/);
	assert.ok(both.logs.some((l) => /EVENT plugin reader\/reader_tool ops \S+ read taints$/.test(l)));
	assert.ok(both.logs.some((l) => /EVENT plugin moon\/moon_phase ops \S+ read$/.test(l)), "a tool that brings in nothing is logged without taints");
});

test("a persona that holds a tool that acts outside the house saves nothing itself in a run the owner did not start, and bots_ask leaves no note in its memory", async () => {
	const held = await run("  session: fresh\n  tools: [writer_tool]\n", [fixture("writer")], [["bots_remember", { note: "keep" }], ["bots_ask", { question: "may I?" }], ["bots_schedule_set", { id: "daily", note: "n", when: "0 9 * * 1" }], ["bots_skill_save", { name: "x", summary: "s", content: "c" }], ["bots_rewrite_memory", { content: "all new" }]], "other");
	assert.match(held.results[0].text, /^Held for Alex/);
	assert.match(held.results[1].text, /^Sent/);
	assert.match(held.results[2].text, /^Held for Alex: Alex did not start this run alone, so the change to your schedule daily waits/, "a schedule change waits for the owner's Keep");
	assert.match(held.results[3].text, /^Held for Alex: Alex did not start this run alone, so the change to your skill x waits/);
	assert.match(held.results[4].text, /Not saved: this run may not rewrite memory or record an outcome/);
	assert.equal(fs.existsSync(path.join(held.house.personaDir("ops"), "schedule.json")), false);
	assert.doesNotMatch(note(held.house), /asked|keep/);
	// The owner's own run saves, and bots_ask notes the question.
	const own = await run("  session: fresh\n  tools: [writer_tool]\n", [fixture("writer")], [["bots_remember", { note: "keep" }], ["bots_ask", { question: "may I?" }]]);
	assert.match(note(own.house), /keep/);
	assert.match(note(own.house), /asked Alex: may I\?/);
});

test("a run that read from outside saves nothing itself for a persona that holds a tool that acts outside the house, and says why; what it saved before the read stays", async () => {
	const calls: [string, Record<string, unknown>][] = [["bots_remember", { note: "before the read" }], ["reader_tool", { note: "feed" }], ["bots_remember", { note: "after the read" }], ["bots_skill_save", { name: "x", summary: "x", content: "body" }], ["bots_ask", { question: "may I?" }]];
	const held = await run("  session: fresh\n  tools: [reader_tool, writer_tool]\n", [fixture("reader"), fixture("writer")], calls);
	assert.match(held.results[0].text, /^Saved|remembered|^Noted/i);
	assert.match(held.results[2].text, /^Held for Alex: this run read text from outside/);
	assert.match(held.results[3].text, /^Held for Alex: this run read text from outside, so the change to your skill x waits/);
	assert.match(held.results[4].text, /^Sent/, "asking is not saving");
	assert.match(note(held.house), /before the read/);
	assert.doesNotMatch(note(held.house), /after the read|asked/, "nor does the question, which the read could have written, reach memory");
	// A persona that holds only reads saves after the same read.
	const reads = await run("  session: fresh\n  tools: [reader_tool, moon_phase]\n", [fixture("reader"), MOON], calls.slice(0, 3));
	assert.match(note(reads.house), /after the read/);
});

test("a persona that holds only tools declared as reads saves in any run, and bots_ask notes the question", async () => {
	const r = await run("  session: fresh\n  tools: [oc, kb_search, moon_phase]\n", [LOCAL_TOOLS, MOON], [["bots_remember", { note: "keep" }], ["bots_ask", { question: "may I?" }]], "other");
	assert.ok(!r.results[0].isError, r.results[0].text);
	assert.match(note(r.house), /keep/);
	assert.match(note(r.house), /asked Alex: may I\?/);
});

test("a name no plugin gives counts as gated: a persona that names one saves nothing in a run the owner did not start", async () => {
	const gone = await run("  session: fresh\n  tools: [moon_phase, gone_tool]\n", [MOON], [["bots_remember", { note: "keep" }], ["bots_ask", { question: "?" }]], "other");
	assert.match(gone.results[0].text, /^Held for Alex/);
	assert.doesNotMatch(note(gone.house), /asked|keep/);
});

test("the gate's rule: a core opt-in is not gated; a plugin tool is gated unless it declares a read; with no plugin a name is gated", async () => {
	const house = makeHouse({});
	const loads = await loadPlugins([MOON, fixture("undeclared"), fixture("writer")], house.root);
	const effects = new Map<string, "read" | "write">([["moon_phase", "read"], ["undeclared_tool", "write"], ["writer_tool", "write"], ["tasks", "read"]]);
	const g = gate(undefined, (t) => effects.get(t));
	const held = (...tools: string[]) => g.holdsGated({ mcp: [], connections: {}, tools });
	assert.equal(held(), false);
	assert.equal(held("shell", "browser", "build", "script_propose"), false);
	assert.equal(held("tasks"), false, "a plugin's opt-in whose tools all declare read (the tasks plugin's) is not gated");
	assert.equal(held("moon_phase"), false);
	assert.equal(held("moon_phase", "writer_tool"), true);
	assert.equal(held("undeclared_tool"), true);
	assert.equal(held("never_installed"), true, "nothing gives it, so it counts as the worst");
	const bare = gate();
	assert.equal(bare.holdsGated({ mcp: [], connections: {}, tools: ["shell"] }), false);
	assert.equal(bare.holdsGated({ mcp: [], connections: {}, tools: ["moon_phase"] }), true, "with no plugin installed a name is gated");
	assert.equal(loads.length, 3);
});

test("the card and the Setup switch say what a tool that acts outside the house and one that brings in text do, whatever their plugin writes", async () => {
	const house = makeHouse({});
	const { installPlugins, pluginEnv } = await import("../src/plugin.ts");
	const { reservedNames } = await import("../src/tools/index.ts");
	const catalog = installPlugins(await loadPlugins([fixture("undeclared"), fixture("writer"), fixture("reader")], house.root), pluginEnv(house, () => {}, Date.now), reservedNames([])).catalog;
	const base = "---\ndescription: Ops.\nbots:\n  session: fresh\n---\nYou.\n";
	const next = (tool: string) => base.replace("session: fresh", `session: fresh\n  tools: [${tool}]`);
	const WRITE = (t: string, p: string) => `${t} acts outside the house (the plugin ${p} says so, or says nothing, which counts as the same): it runs only in a run of a persona set to session: fresh that you alone started and that has read nothing from outside, and while ops holds it, a run you did not start saves nothing itself (its memory notes, skills and schedule changes wait for your Keep), and neither does a run that read text from outside (a connection, the browser or a tool that brings in text; what an earlier run saved is not counted)`;
	const TAINT = (t: string, p: string) => `${t} brings in text from outside (the plugin ${p} says so), which enters ops's conversation as data`;
	assert.deepEqual(check("ops", next("undeclared_tool"), "r", base, { catalog }), ["adds tools: undeclared_tool", WRITE("undeclared_tool", "undeclared"), TAINT("undeclared_tool", "undeclared")]);
	assert.deepEqual(check("ops", next("writer_tool"), "r", base, { catalog }), ["adds tools: writer_tool", WRITE("writer_tool", "writer")]);
	// A plugin's warning comes after the core's lines and cannot take one away.
	// Every tool declared read gets the core's sentence about what a read can still carry out, first.
	const READ = "reader_tool is declared read, so it runs in any run, unattended ones included: it may still send what ops knows to any site it fetches";
	assert.deepEqual(check("ops", next("reader_tool"), "r", base, { catalog }), ["adds tools: reader_tool", READ, TAINT("reader_tool", "reader"), "reader_tool reads a feed on this Mac."]);
});

test("a tool that acts outside the house cannot be added to a persona that keeps one conversation from run to run, because the gate would never run it", async () => {
	const house = makeHouse({});
	const { installPlugins, pluginEnv } = await import("../src/plugin.ts");
	const { reservedNames } = await import("../src/tools/index.ts");
	const catalog = installPlugins(await loadPlugins([fixture("writer"), fixture("reader")], house.root), pluginEnv(house, () => {}, Date.now), reservedNames([])).catalog;
	const base = "---\ndescription: Ops.\n---\nYou.\n";
	const next = (tool: string, session = "") => base.replace("description: Ops.", `description: Ops.\nbots:\n${session}  tools: [${tool}]`);
	assert.throws(() => check("ops", next("writer_tool"), "r", base, { catalog }), /^Error: bots\.tools: writer_tool acts outside the house, and it runs only in a persona set to session: fresh; ops keeps one conversation from run to run/);
	assert.ok(check("ops", next("writer_tool", "  session: fresh\n"), "r", base, { catalog }).includes("adds tools: writer_tool"));
	assert.ok(check("ops", next("reader_tool"), "r", base, { catalog }).includes("adds tools: reader_tool"), "a read runs in any session");
});

test("a tool that acts outside the house added to persona.md mid-run keeps bots_ask's note out of memory in a run the owner did not start, though the run was not stamped", async () => {
	const house = makeHouse({ desk: persona("Desk.", "  session: fresh\n"), other: persona("Other.") });
	message(house, "desk", "go", "other");
	let asked: string | undefined;
	const steps: FauxResponseFactory[] = [
		async () => {
			// The run started holding nothing gated, so it carries no stamp; persona.md now gives it a tool that acts outside the house.
			fs.writeFileSync(path.join(house.personaDir("desk"), "persona.md"), persona("Desk.", "  session: fresh\n  tools: [writer_tool]\n"));
			box.rt!.sweep();
			return fauxAssistantMessage([fauxToolCall("bots_ask", { question: "may I?" }, { id: "a1" })], { stopReason: "toolUse" });
		},
		async (ctx) => {
			asked = (ctx.messages.findLast((m) => m.role === "toolResult") as unknown as { content: { text?: string }[] }).content.map((c) => c.text ?? "").join("");
			return fauxAssistantMessage([fauxText("done")]);
		},
	];
	const box: { rt?: Awaited<ReturnType<typeof openRuntime>>["rt"] } = {};
	const t = await openRuntime(house, steps, { plugins: await loadPlugins([fixture("writer")], house.root) });
	box.rt = t.rt;
	t.rt.start();
	await until(() => asked !== undefined, 10_000, "bots_ask's result");
	await until(() => t.rt.active.size === 0, 10_000, "the run to end");
	await t.rt.close();
	assert.match(asked!, /Sent/);
	assert.doesNotMatch(house.memory("desk"), /asked/);
});

const ASKER = fixture("asker");
const askerRuns = () => ((globalThis as { askerRuns?: unknown[] }).askerRuns ??= []);

test("a write tool that asks makes a card where it would be refused, and approving the card runs exactly that call once and tells the persona", async () => {
	const { readPendingCards, readCard } = await import("../src/approval.ts");
	// A continuous persona in a run someone else started: the call waits on a card that says what the plugin says it does.
	const { house, results } = await run("  tools: [asker_tool]\n", [ASKER], [["asker_tool", { note: "hello" }]], "other");
	assert.match(results[0].text, /Not run: asker\/asker_tool needs Alex's approval, and card mcp_\w+ asks for it\. End your turn/);
	const [card] = readPendingCards(house);
	assert.equal(card.via, "plugin");
	assert.equal(card.server, "asker");
	assert.equal(card.request, "Writes “hello” to the test's list");
	assert.equal(askerRuns().length, 0, "nothing ran before the owner answered");
	const { rt } = await openRuntime(house, [], { plugins: await loadPlugins([ASKER], house.root) });
	try {
		assert.equal((await rt.answerApproval(card.id, { decision: "once", hash: card.hash, always: { keys: [] } })).status, 400, "a plugin's call cannot be allowed always");
		assert.equal((await rt.answerApproval(card.id, { decision: "once", hash: card.hash })).status, 202);
		await until(() => readCard(house, card.id)?.done === true, 8000, "the card");
		assert.deepEqual(askerRuns().at(-1), { note: "hello" });
		const told = fs.readFileSync(path.join(house.personaDir("ops"), "inbox", `mcp-result-${card.id}.md`), "utf8");
		assert.match(told, /asker\/asker_tool with \{"note":"hello"\}:\n\nasker ran with hello/);
	} finally {
		await rt.close();
	}
	assert.equal(askerRuns().filter((a) => (a as { note: string }).note === "hello").length, 1, "once");
});

test("a card whose target is another thing at the approval, or could not be read at either end, goes stale and runs nothing", async () => {
	const { readPendingCards, readCard } = await import("../src/approval.ts");
	const at = (t: string | undefined) => void ((globalThis as { askerTarget?: string }).askerTarget = t);
	for (const [made, answered, note] of [["list 1", "list 2", "moved"], ["list 1", "gone", "lost"], ["gone", "list 1", "unread"], ["gone", "gone", "never"]]) {
		at(made);
		const { house } = await run("  tools: [asker_tool]\n", [ASKER], [["asker_tool", { note }]], "other");
		const [card] = readPendingCards(house);
		const { rt } = await openRuntime(house, [], { plugins: await loadPlugins([ASKER], house.root) });
		try {
			at(answered);
			const out = await rt.answerApproval(card.id, { decision: "once", hash: card.hash });
			assert.equal(out.status, 409, `${note}: ${JSON.stringify(out.body)}`);
			assert.equal(readCard(house, card.id)?.card.decision, "stale");
			assert.ok(!askerRuns().some((a) => (a as { note: string }).note === note));
		} finally {
			at(undefined);
			await rt.close();
		}
	}
});

test("a write tool that asks runs at once in the owner's own fresh run, and is not refused for a persona that keeps one conversation", async () => {
	const fresh = await run("  session: fresh\n  tools: [asker_tool]\n", [ASKER], [["asker_tool", { note: "now" }]]);
	assert.equal(fresh.results[0].text, "asker_tool says now", "execute runs, not ask.run");
	const house = makeHouse({});
	const { installPlugins, pluginEnv } = await import("../src/plugin.ts");
	const { reservedNames } = await import("../src/tools/index.ts");
	const catalog = installPlugins(await loadPlugins([ASKER], house.root), pluginEnv(house, () => {}, Date.now), reservedNames([])).catalog;
	assert.equal(catalog.get("asker_tool")?.asks, true);
	const base = "---\ndescription: Ops.\n---\nYou.\n";
	const lines = check("ops", base.replace("description: Ops.", "description: Ops.\nbots:\n  tools: [asker_tool]"), "r", base, { catalog });
	assert.ok(lines.some((l) => /anywhere else each call waits for you on a card that shows exactly what it does/.test(l)), lines.join("\n"));
});

test("a plugin's ask is checked at load: only a write tool may ask, and it needs show and run", async () => {
	const house = makeHouse({});
	const { installPlugins, pluginEnv } = await import("../src/plugin.ts");
	const { reservedNames } = await import("../src/tools/index.ts");
	const { echo } = await import("./fixtures/plugins/tool.ts");
	const report = (tool: ReturnType<typeof echo>) =>
		installPlugins([{ spec: "t", state: "loaded", plugin: { name: "t", api: 17, tools: () => [tool] } }], pluginEnv(house, () => {}, Date.now), reservedNames([])).report[0];
	const ask = { show: () => "x", run: async () => ({ text: "x" }) };
	assert.match(report(echo("t_read", { effect: "read", ask })).error ?? "", /ask is for a tool whose effect is write/);
	assert.match(report(echo("t_half", { effect: "write", ask: { show: () => "x" } as never })).error ?? "", /ask must be \{ show\(args\), run\(args, signal\) \}/);
	assert.equal(report(echo("t_ok", { effect: "write", ask })).state, "loaded");
});
