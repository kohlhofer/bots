// bots_report_failure: a persona that could not do the work says so, and its run ends as failed with the reason and a notice, however it
// answered after the call. A run that found nothing new and did not call it succeeds, and a refused call (no reason) changes nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { failureNotice, localDate, readDay, REPORTED } from "../src/records.ts";
import { HOUSE_TOOLS } from "../src/tools/index.ts";
import { delivered, makeHouse, message, openRuntime, persona, until } from "./helpers.ts";

async function runWith(args: Record<string, unknown> | undefined) {
	const house = makeHouse({ watch: persona("Watches a page.") });
	message(house, "watch", "Check the status page and tell me if anything changed");
	let result = "";
	const steps = [
		...(args ? [async () => fauxAssistantMessage([fauxToolCall("bots_report_failure", args as never, { id: "r" })], { stopReason: "toolUse" })] : []),
		async (ctx: { messages: { role: string; content: { text?: string }[] }[] }) => {
			result = ctx.messages.filter((m) => m.role === "toolResult").map((m) => m.content.map((c) => c.text ?? "").join("")).join("|");
			return fauxAssistantMessage([fauxText("All good!")]);
		},
	];
	const { rt } = await openRuntime(house, steps as never);
	rt.start();
	await until(() => readDay(house.runsDir(), localDate(Date.now())).some((r) => r.status !== "running"), 10_000, "the run to end");
	await until(() => rt.active.size === 0, 10_000, "the slot");
	await rt.close();
	return { house, result, rec: readDay(house.runsDir(), localDate(Date.now()))[0] };
}

test("a reported failure ends the run failed with its reason, and the owner is told in plain words", async () => {
	const { house, result, rec } = await runWith({ reason: "The status page timed out three times." });
	assert.match(result, /^Recorded\. This run ends as failed/);
	assert.deepEqual([rec.status, rec.outcome], ["failed", REPORTED]);
	assert.match(rec.error ?? "", /could not do the work: The status page timed out three times\./);
	const notice = delivered(house, house.owner.id).find((m) => m.meta.from === "bots" && m.meta.about === "watch");
	assert.ok(notice, "a failure notice");
	assert.match(notice!.body, /watch could not do the work: The status page timed out three times\./);
});

test("a run that found nothing new and did not report succeeds; an empty reason is refused and changes nothing", async () => {
	assert.equal((await runWith(undefined)).rec.status, "succeeded");
	const empty = await runWith({ reason: "   " });
	assert.match(empty.result, /Not recorded: reason is empty/);
	assert.equal(empty.rec.status, "succeeded");
});

test("every persona holds the tool, and the notice words are the persona's reason", () => {
	assert.ok((HOUSE_TOOLS as readonly string[]).includes("bots_report_failure"));
	assert.match(failureNotice("watch", "r1", { status: "failed", error: "x", outcome: REPORTED, detail: "the feed was empty" }, 60_000, []), /^watch could not do the work: the feed was empty\./);
});
