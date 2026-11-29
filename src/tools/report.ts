// bots_report_failure: a persona says its run could not do the work it was woken for. The run then ends as failed, with the reason, instead
// of succeeded: the owner gets the failure notice, a task's attempt counts as failed, and the weekly review counts it as a bad run. The
// tool itself writes nothing; the run's end reads the call from the run's own entries (reportedFailure in src/records.ts), so a crash
// between the call and the end loses nothing.
import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { caller, personaOf, text, type ToolEnv } from "./common.ts";

export const REPORT_FAILURE = "bots_report_failure";
export const MAX_REASON = 500;

export function reportTool(_env: ToolEnv) {
	return defineTool({
		name: REPORT_FAILURE,
		description: "Say this run could not do the work it was woken for, and why, in a line or two: the run ends as failed and the owner is told. Not for a run that found nothing new.",
		parameters: obj({ reason: str({ description: "Why, for the owner." }) }),
		replay: "safe",
		execute: async ({ reason }, api, context) => {
			const c = await caller(api, context);
			if (!personaOf(c)) return text("Not recorded: a worker reports in its final answer.");
			const why = String(reason ?? "").replace(/\s+/g, " ").trim();
			if (!why) return text("Not recorded: reason is empty; say why the work could not be done.");
			if (why.length > MAX_REASON) return text(`Not recorded: reason is longer than ${MAX_REASON} characters; say it in one or two lines.`);
			return text("Recorded. This run ends as failed, and the owner is told why. Finish here.");
		},
	});
}
