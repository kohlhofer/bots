// The optional problem, why and expect of the skill and memory saves, and the record they write (src/problems.ts). The
// fields are never a reason to refuse a save: the caller saves first, then this records the attempt or says in one line
// why it did not. Exactly once across a crash: the plan (ids, time, the sentence) is memoized before any line is written,
// and a line is appended only when its id is not in the file yet.
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { defineTool } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { ulid } from "../house.ts";
import { appendRecord, backByName, checkFields, cleanField, foldProblems, highestAttempt, highestProblem, planAttempt, readRecord, recordSuffix, wrongOf, type AttemptChange, type Fields, type Line, type OutcomeLine } from "../problems.ts";
import { caller, personaOf, text, type Caller, type ToolEnv } from "./common.ts";

export const problemParams = {
	problem: opt(str({ description: "For a fix after something went wrong: what went wrong, in one line, or the id of a problem you already have, e.g. p3. Give why and expect with it." })),
	why: opt(str({ description: "With problem: why this change should fix it." })),
	expect: opt(str({ description: "With problem: what should go differently from now on, so you can check later whether it did." })),
};

/** Whether the call carried any of the three. */
export const hasFields = (f: Fields): boolean => !!(cleanField(f.problem) || cleanField(f.why) || cleanField(f.expect));

type Memoized = { sentence: string; lines: Line[]; problem: string | null };

/**
 * Records one attempt for a save that went through, and returns the sentence the result ends with: the record's, or the
 * one line that says why nothing was recorded; "" when the call carried no fields. `change` is what the save did;
 * `again` says whether the persona can save the same text again to record it. `plan` may veto after the checks (the
 * re-sent unchanged skill), returning the sentence to show instead.
 */
export async function recordAttempt(
	env: ToolEnv,
	api: ToolExecutionApi,
	context: Context,
	me: string,
	c: Caller,
	fields: Fields,
	change: AttemptChange | ((views: ReturnType<typeof foldProblems>) => AttemptChange | string),
	again: boolean,
): Promise<string> {
	const fixed = await api.memo<Memoized>(
		"problem",
		(() => {
			const views = foldProblems(readRecord(env.house, me));
			const checked = checkFields(views, fields, again);
			if ("none" in checked) return { sentence: "", lines: [], problem: null };
			if ("error" in checked) return { sentence: checked.error, lines: [], problem: null };
			const made = typeof change === "function" ? change(views) : change;
			if (typeof made === "string") return { sentence: made, lines: [], problem: null };
			const at = new Date(env.now()).toISOString();
			const plan = planAttempt(views, { ref: checked.ref, why: checked.why, expect: checked.expect, change: made, at, ...(c.run ? { run: c.run.runId } : {}), model: env.modelIdOf?.(me) ?? env.model, floor: highestProblem(env.house, me), attemptFloor: highestAttempt(env.house, me, "id" in checked.ref ? checked.ref.id : "") });
			// A fix that names an existing problem for a Not right in this run: the attempt the reply is later than came back.
			const view = "id" in checked.ref ? views.find((v) => v.id === (checked.ref as { id: string }).id) : undefined;
			const marks = view && c.run ? backByName(view, wrongOf(env.house, me, c.run.messages), { at, run: c.run.runId, model: env.modelIdOf?.(me) ?? env.model }, env.house.owner) : [];
			const sentence = [recordSuffix(plan), ...[...new Set(marks.map((m) => m.attempt.n))].map((n) => `Attempt ${n} is marked as came back.`)].join(" ");
			return { sentence, lines: [...plan.lines, ...marks.map((m) => m.line)], problem: plan.problem };
		})(),
		context,
	);
	// The save is on disk already: a record that cannot be written is a line in the result, never a failed call.
	try {
		const written = appendRecord(env.house, me, fixed.lines);
		if (written.length) {
			env.log(`EVENT problem-recorded ${me} ${fixed.problem}`);
			env.problemChanged?.(me, c.run?.runId ?? null, { problem: fixed.problem, kinds: written.map((l) => l.type) });
		}
		// What was written is what the sentence may claim: every line of the plan is in the file now (this run's, or an earlier replay's). A problem or attempt line is the same line when every field matches (a replay reproduces the plan from the memo); a mark by its id.
		const have = new Map(readRecord(env.house, me).map((l) => [l.id, l]));
		const same = (l: Line) => {
			const s = have.get(l.id);
			return !!s && (l.type === "outcome" || JSON.stringify(s) === JSON.stringify(l));
		};
		if (!fixed.lines.every(same)) throw new Error("a line of the plan is not in the record");
	} catch (err) {
		env.log(`EVENT problem-record-failed ${me}: ${(err as Error).message}`);
		return NOT_RECORDED;
	}
	return fixed.sentence;
}

const NOT_RECORDED = "Not recorded as a problem: the record could not be written.";

export function problemTools(env: ToolEnv) {
	const outcome = defineTool({
		name: "bots_problem_outcome",
		description: "Record what happened after your last change for one of your problems: helped or did not help, and what you saw. A record cannot be changed or removed; a later one adds to it.",
		parameters: obj({
			problem: str({ description: "The problem's id, e.g. p3." }),
			result: oneOf(["helped", "did not help"] as const, { description: 'One of "helped" or "did not help": what you saw after your last change for it.' }),
			seen: str({ description: `One or two lines: what you saw. For example: the last two digests had the weekend items and nothing came back from ${env.house.owner.name}.` }),
		}),
		replay: "safe",
		execute: async ({ problem, result, seen }, api, context) => {
			const c = await caller(api, context);
			const me = personaOf(c);
			if (!me) return text("Not recorded: workers have no problems.");
			const views = foldProblems(readRecord(env.house, me));
			if (!views.length) return text("Not recorded: you have no problems yet.");
			const id = cleanField(problem).toLowerCase();
			const view = views.find((v) => v.id === id);
			if (!view) return text(`Not recorded: you have no problem ${id.slice(0, 30)}. Yours: ${views.map((v) => v.id).join(", ")}.`);
			const saw = cleanField(seen);
			if (!saw) return text("Not recorded: seen is empty; say what you saw.");
			const last = view.attempts.at(-1)!;
			if (c.run && last.run === c.run.runId) return text("Not recorded: you made that change in this run; it is too early to tell.");
			const fixed = await api.memo<{ id: string; at: string }>("outcome", { id: `out_${ulid(env.now())}`, at: new Date(env.now()).toISOString() }, context);
			const line: OutcomeLine = { v: 1, type: "outcome", id: fixed.id, problem: view.id, attempt: last.id, at: fixed.at, ...(c.run ? { run: c.run.runId } : {}), model: env.modelIdOf?.(me) ?? env.model, result, by: me, seen: saw };
			if (appendRecord(env.house, me, [line]).length) {
				env.log(`EVENT problem-outcome ${me} ${view.id} ${result}`);
				env.problemChanged?.(me, c.run?.runId ?? null, { problem: view.id, kinds: ["outcome"] });
			}
			const done = `Recorded for ${view.id}, attempt ${last.n}: ${result}.`;
			return text(result === "did not help" ? `${done} It stays open: when you know what to change, save the fix with problem: "${view.id}".` : done);
		},
	});
	return { outcome };
}
