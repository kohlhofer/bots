// Workers on their own conversations: spawn, the worker's run and its confinement, the report back to the parent.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { localDate, readDay } from "../src/records.ts";
import { reportBody } from "../src/worker.ts";
import { delivered, lastRole, makeHouse, message, openRuntime, persona, until } from "./helpers.ts";

const recs = (root: string) => readDay(path.join(root, "runs"), localDate(Date.now()));
const RESEARCHER = persona("Researcher.", "  tools: [oc]\n  workers: {daily: 2}\n");
const isWorker = (ctx: Parameters<FauxResponseFactory>[0]) => JSON.stringify(ctx.messages).includes("# bots worker ");
const results = (ctx: Parameters<FauxResponseFactory>[0]) =>
	ctx.messages.filter((m) => m.role === "toolResult").map((m) => (m as unknown as { content: { text?: string }[] }).content.map((c) => c.text ?? "").join(""));

test("spawn → the worker writes in its folder → its report wakes the parent", async () => {
	const house = makeHouse({ researcher: RESEARCHER, chief: persona("Chief.") });
	fs.mkdirSync(path.join(house.root, "work", "research"), { recursive: true });
	fs.writeFileSync(path.join(house.root, "work", "research", "notes.md"), "source notes\n");
	message(house, "researcher", "Summarize work/research/notes.md");
	const seen: { worker: string[]; parentSecond: string } = { worker: [], parentSecond: "" };
	let workerId = "";
	const model: FauxResponseFactory = async (ctx) => {
		if (isWorker(ctx)) {
			if (lastRole(ctx) === "user") {
				workerId = /# bots worker ([0-9A-Z]{26})/.exec(JSON.stringify(ctx.messages))![1];
				return fauxAssistantMessage(
					[
						fauxToolCall("read_file", { path: "research/notes.md" }, { id: "w1" }),
						fauxToolCall("write_file", { path: `workers/${workerId}/summary.md`, content: "the summary" }, { id: "w2" }),
						fauxToolCall("write_file", { path: "research/forged.md", content: "x" }, { id: "w3" }),
						fauxToolCall("bots_send", { to: "alex", text: "hi" }, { id: "w4" }),
						fauxToolCall("write_file", { path: `workers/${workerId}/report.md`, content: "forged report" }, { id: "w5" }),
						fauxToolCall("edit_file", { path: `workers/${workerId}/REPORT.md`, old: "a", new: "b" }, { id: "w6" }),
					],
					{ stopReason: "toolUse" },
				);
			}
			seen.worker = results(ctx);
			return fauxAssistantMessage([fauxText("Read the notes; the summary is in summary.md.")]);
		}
		// The run's own input: the parent's conversation goes on from its first run.
		const text = JSON.stringify(ctx.messages.findLast((m) => m.role === "user"));
		if (lastRole(ctx) === "user" && text.includes("Summarize work/research")) return fauxAssistantMessage([fauxToolCall("bots_spawn", { brief: "Read work/research/notes.md and write a summary." }, { id: "p1" })], { stopReason: "toolUse" });
		if (lastRole(ctx) === "user" && text.includes("worker-report")) {
			seen.parentSecond = text;
			return fauxAssistantMessage([fauxText("got the report")]);
		}
		return fauxAssistantMessage([fauxText("spawned")]);
	};
	const { rt } = await openRuntime(house, Array.from({ length: 8 }, () => model));
	rt.start();
	await until(() => recs(house.root).filter((r) => r.status === "succeeded").length === 3, 15_000, "parent, worker, parent again");
	await rt.close();
	const worker = recs(house.root).find((r) => r.worker)!;
	assert.equal(worker.id, workerId);
	assert.equal(worker.persona, `worker:${workerId}`);
	assert.deepEqual(worker.triggers, ["worker"]);
	assert.equal(worker.worker!.parent, "researcher");
	assert.equal(worker.worker!.hop, 1);
	assert.equal(seen.worker[0], "source notes\n");
	assert.match(seen.worker[1], /^Wrote work\/workers\/.*\/summary\.md/);
	assert.match(seen.worker[2], /a worker writes only its own folder/);
	assert.match(seen.worker[3], /not one of your tools|not offered|unavailable|bots_send/i);
	for (const i of [4, 5]) assert.match(seen.worker[i], /Your last message is your report; bots saves it to report\.md\./, seen.worker[i]);
	const dir = path.join(house.root, "work", "workers", workerId);
	assert.equal(fs.readFileSync(path.join(dir, "brief.md"), "utf8"), "Read work/research/notes.md and write a summary.");
	assert.equal(fs.readFileSync(path.join(dir, "report.md"), "utf8"), "Read the notes; the summary is in summary.md.\n");
	assert.ok(!fs.existsSync(path.join(house.root, "work", "research", "forged.md")));
	const report = delivered(house, "researcher").find((m) => m.meta.id === `worker-${workerId}`)!;
	assert.equal(report.meta.kind, "worker-report");
	assert.equal(report.meta.from, `worker:${workerId}`);
	assert.match(report.body, /^Worker \S+ succeeded in \d+s\.\n\nYour brief:\n\n> Read work\/research\/notes\.md/);
	assert.match(report.body, /Files it left in work\/workers\/\S+\/: `summary\.md`\./);
	assert.match(seen.parentSecond, /worker-report/);
	assert.ok(!fs.existsSync(path.join(house.runsDir(), "workers", `${workerId}.json`)), "the request is gone");
});

test("one worker at a time, a daily cap, and none for a persona without workers or for the admin", async () => {
	const house = makeHouse({ researcher: RESEARCHER, example: persona("Example."), admin: persona("Admin.", "  workers: {}\n") });
	fs.writeFileSync(path.join(house.personaDir("admin"), "persona.md"), persona("Admin."));
	const replies: string[][] = [];
	const ask = (calls: [string, Record<string, string>][]): FauxResponseFactory => async (ctx) => {
		if (lastRole(ctx) === "user") return fauxAssistantMessage(calls.map(([n, a], i) => fauxToolCall(n, a, { id: `c${i}` })), { stopReason: "toolUse" });
		replies.push(results(ctx));
		return fauxAssistantMessage([fauxText("ok")]);
	};
	message(house, "researcher", "spawn twice");
	const spawns = ask([
		["bots_spawn", { brief: "task one" }],
		["bots_spawn", { brief: "task two" }],
		["bots_spawn", { brief: " " }],
	]);
	const { rt } = await openRuntime(house, [spawns, spawns, spawns, spawns]);
	rt.start();
	await until(() => replies.length >= 1, 10_000, "the spawns");
	await rt.close();
	assert.match(replies[0][0], /^Requested worker /);
	assert.match(replies[0][1], /still queued or running; its report comes back as a message\. One worker at a time/);
	assert.match(replies[0][2], /brief is empty/);

	const h2 = makeHouse({ researcher: persona("R.", "  workers: {daily: 1}\n"), example: persona("Example.") });
	fs.mkdirSync(path.join(h2.runsDir(), localDate(Date.now())), { recursive: true });
	fs.writeFileSync(
		path.join(h2.runsDir(), localDate(Date.now()), "01OLDWORKER.json"),
		JSON.stringify({ id: "01OLDWORKER", persona: "worker:01OLDWORKER", triggers: ["worker"], priority: "message", started: new Date().toISOString(), status: "succeeded", consumed: [], worker: { parent: "researcher", parent_run: "x", brief: "b", hop: 1 } }),
	);
	message(h2, "researcher", "spawn");
	message(h2, "example", "spawn");
	const r2: string[][] = [];
	const ask2: FauxResponseFactory = async (ctx) => {
		if (lastRole(ctx) === "user") return fauxAssistantMessage([fauxToolCall("bots_spawn", { brief: "x" }, { id: "s" })], { stopReason: "toolUse" });
		r2.push(results(ctx));
		return fauxAssistantMessage([fauxText("ok")]);
	};
	const { rt: rt2 } = await openRuntime(h2, Array.from({ length: 8 }, () => ask2));
	rt2.start();
	await until(() => r2.length >= 2, 10_000, "both");
	await rt2.close();
	const flat = r2.flat().join("\n");
	assert.match(flat, /you used all 1 of today's workers/);
	assert.match(flat, /not one of your tools|unavailable|not offered|bots_spawn/i);
});

test("the report body: failed worker, cut report, no files", () => {
	const rec = { id: "01W", status: "timeout", duration_ms: 125_000, error: "timed out after 120s; aborted the run", worker: { parent: "r", parent_run: "x", brief: "b".repeat(5000), hop: 1 } } as never;
	const body = reportBody(rec, "r".repeat(17_000), ["brief.md", "report.md"]);
	assert.match(body, /^Worker 01W timed out after 2m 5s: timed out after 120s; aborted the run\./);
	assert.match(body, /Your brief \(its first 4 KB\):/);
	assert.match(body, /It left no files in work\/workers\/01W\//);
	assert.match(body, /\[The report is cut at 16 KB here; all of it is in work\/workers\/01W\/report\.md\.\]/);
	assert.match(body, /Workers take no replies\.\n$/);
});
