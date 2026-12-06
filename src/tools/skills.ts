// The skill tools: a persona saves, reads and deletes its own playbooks (src/skills.ts). Exactly once across a crash:
// the change's id and the file as it was are memoized before the write, so a rerun writes the same text again and
// logs the change once. A run that may not save (save-rule.ts) holds the change for the owner's Keep (src/held-saves.ts).
import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { ulid } from "../house.ts";
import { ARCHIVE_DAYS, archiveDeleted, archivedText, checkSkill, listSkills, logChange, logSkillUse, MAX_SKILLS, readChanges, readSkill, removeArchived, removeSkill, renderSkill, skillDiff, skillText, SKILL_NAME, writeSkill, type SkillChange } from "../skills.ts";
import { holdSave } from "../held-saves.ts";
import { readRecord } from "../problems.ts";
import { writeReceipt, type Receipt } from "../receipts.ts";
import { caller, personaOf, text, type ToolEnv } from "./common.ts";
import { hasFields, problemParams, recordAttempt } from "./problems.ts";
import { BROWSED_REFUSAL, saveRuleOf } from "./save-rule.ts";

const pause = async (context: Context) => {
	// Test hook for the rerun test: hold after the change is written and logged, before the result is committed.
	if (!process.env.BOTS_TEST_SKILL_PAUSE) return;
	await new Promise<void>((resolve) => {
		const t = setTimeout(resolve, Number(process.env.BOTS_TEST_SKILL_PAUSE) * 1000);
		context.abortSignal?.addEventListener("abort", () => (clearTimeout(t), resolve()));
	});
};

/** The calling persona's skill names, for a refusal. */
const yours = (env: ToolEnv, me: string) => {
	const names = listSkills(env.house, me).map((s) => s.name);
	return names.length ? ` Yours: ${names.join(", ")}.` : " You have none.";
};

/** Memoizes the change (id, time, the file before) on its first attempt; a rerun gets the same. */
async function fixed(env: ToolEnv, api: ToolExecutionApi, context: Context, me: string, name: string) {
	return api.memo<{ id: string; at: string; old: string | null }>(
		"skill",
		{ id: `skill_${ulid(env.now())}`, at: new Date(env.now()).toISOString(), old: skillText(env.house, me, name) ?? null },
		context,
	);
}

function record(env: ToolEnv, change: SkillChange): void {
	if (logChange(env.house, change)) {
		env.log(`EVENT skill-${change.action} ${change.persona} ${change.name}`);
		env.skillChanged?.(change);
	}
}

/** The change's receipt, with Undo for the owner (src/receipts.ts): after the change, from the memoized text before, so a rerun writes the same one. */
function receipt(env: ToolEnv, r: Receipt): void {
	try {
		writeReceipt(env.house, r);
		env.receipt?.(r);
	} catch (err) {
		env.log(`WARN receipt: ${r.id} was not written: ${(err as Error).message}`);
	}
}

export function skillTools(env: ToolEnv) {
	const save = defineTool({
		name: "bots_skill_save",
		description:
			`Save one of your skills: a short, concrete playbook in Markdown (steps, paths, ids, what ${env.house.owner.name} prefers) for a task that comes back. Save one after you work out how to do a recurring task, after ${env.house.owner.name} corrects how you did something, or when a procedure changed. The same name replaces the skill: update it rather than adding a near-duplicate. A skill is notes for you; it gives no tools or permissions. When the save fixes something ${env.house.owner.name} corrected, give problem, why and expect too: bots keeps them with the change, so you can check later whether it helped.`,
		parameters: obj({
			name: str({ description: "a-z, 0-9 and -, at most 48, e.g. weekly-digest." }),
			summary: str({ description: "One line, at most 160 characters: when to use it." }),
			content: str({ description: "The playbook, at most 8 KB." }),
			...problemParams,
		}),
		replay: "safe",
		execute: async ({ name, summary, content, problem, why, expect }, api, context) => {
			const c = await caller(api, context);
			const me = personaOf(c);
			if (!me) return text("Not saved: workers have no skills.");
			const refused = checkSkill(name, summary, content);
			if (refused) return text(`Not saved: ${refused}.`);
			const n = String(name);
			const f = await fixed(env, api, context, me, n);
			if (f.old === null && listSkills(env.house, me).filter((s) => s.name !== n).length >= MAX_SKILLS)
				return text(`Not saved: you have ${MAX_SKILLS} skills; delete or merge one first.${yours(env, me)}`);
			// Held for the owner's Keep, with the text it would write; a problem given with it is not recorded, as for a held note.
			const held = saveRuleOf(env, c.run, me);
			if (held === "browsed") return text(BROWSED_REFUSAL);
			if (held) {
				const would = renderSkill(String(summary).trim(), String(content).replace(/\r\n/g, "\n"));
				if (would === f.old) return text(`Skill ${n} is unchanged.`);
				return text(await holdSave(env, api, context, { persona: me, run: c.run, what: "skill", name: n, action: f.old === null ? "created" : "updated", before: f.old, after: would, why: held }));
			}
			const after = writeSkill(env.house, me, n, String(summary), String(content));
			removeArchived(env.house, me, n);
			const fields = { problem, why, expect };
			if (f.old === after) {
				if (!hasFields(fields)) return text(`Skill ${n} is unchanged.`);
				// The same text again with the fields: the re-send of a save that recorded nothing. It records an attempt only when this
				// run saved the skill already and recorded none for it; anything else has nothing to record.
				const sentence = await recordAttempt(
					env,
					api,
					context,
					me,
					c,
					fields,
					() => {
						const run = c.run?.runId;
						const earlier = run ? readChanges(env.house).findLast((x) => x.persona === me && x.name === n && x.run === run && (x.action === "created" || x.action === "updated")) : undefined;
						if (!earlier || readRecord(env.house, me).some((l) => l.type === "attempt" && l.run === run && l.change.tool === "bots_skill_save" && l.change.skill === n)) return "Nothing recorded: the skill did not change.";
						return { tool: "bots_skill_save", skill: n, action: "unchanged", ref: earlier.id };
					},
					false,
				);
				return text(`Skill ${n} is unchanged. ${sentence}`);
			}
			const action = f.old === null ? "created" : "updated";
			record(env, { id: f.id, at: f.at, persona: me, name: n, action, by: me, ...(c.run ? { run: c.run.runId } : {}), diff: skillDiff(f.old ?? "", after) });
			receipt(env, { id: f.id, at: f.at, persona: me, ...(c.run ? { run: c.run.runId } : {}), what: "skill", name: n, action, before: f.old, after });
			const sentence = await recordAttempt(env, api, context, me, c, fields, { tool: "bots_skill_save", skill: n, action, ref: f.id }, true);
			await pause(context);
			return text(
				`Saved skill ${n} (${action}). Your skills list in the system prompt shows it from the next summary or session; bots_skill_read reads it now.${sentence ? ` ${sentence}` : ""}`,
			);
		},
	});

	const read = defineTool({
		name: "bots_skill_read",
		description: "Read one of your skills, the whole playbook, before you do the task it covers.",
		parameters: obj({ name: str({ description: "The skill's name, from your skills list." }) }),
		replay: "safe",
		execute: async ({ name }, api, context) => {
			const c = await caller(api, context);
			const me = personaOf(c);
			if (!me) return text("Not read: workers have no skills.");
			const s = readSkill(env.house, me, String(name ?? ""));
			if (!s) {
				const asked = String(name ?? "");
				if (archivedText(env.house, me, asked) !== undefined) return text(`Skill ${asked} was archived after ${ARCHIVE_DAYS} days without use. Save it again with bots_skill_save if you still need it, or ask ${env.house.owner.name} to restore it.${yours(env, me)}`);
				return text(`No skill ${JSON.stringify(asked.slice(0, 60))}.${yours(env, me)}`);
			}
			const at = await api.memo<string>("skill-use", new Date(env.now()).toISOString(), context);
			logSkillUse(env.house, { at, persona: me, name: s.name, ...(c.run ? { run: c.run.runId } : {}), ...(c.run?.triggers.includes("reflect") ? { review: true as const } : {}) });
			await pause(context);
			return text(`Skill ${s.name}: ${s.summary}\n\n${s.body}`);
		},
	});

	const del = defineTool({
		name: "bots_skill_delete",
		description: "Delete one of your skills that is wrong, stale or merged into another.",
		parameters: obj({ name: str({ description: "The skill's name." }) }),
		replay: "safe",
		execute: async ({ name }, api, context) => {
			const c = await caller(api, context);
			const me = personaOf(c);
			if (!me) return text("Not deleted: workers have no skills.");
			const n = String(name ?? "");
			if (!SKILL_NAME.test(n)) return text(`Not deleted: no skill ${JSON.stringify(n.slice(0, 60))}.${yours(env, me)}`);
			const f = await fixed(env, api, context, me, n);
			if (f.old === null) return text(`Not deleted: no skill ${n}.${yours(env, me)}`);
			const held = saveRuleOf(env, c.run, me);
			if (held === "browsed") return text(BROWSED_REFUSAL);
			if (held) return text(await holdSave(env, api, context, { persona: me, run: c.run, what: "skill", name: n, action: "deleted", before: f.old, after: null, why: held }));
			// A weekly review's deletion is kept in the archive, where the owner can restore it.
			const review = c.run?.triggers.includes("reflect") === true;
			if (review) archiveDeleted(env.house, me, n, f.old);
			else removeSkill(env.house, me, n);
			record(env, { id: f.id, at: f.at, persona: me, name: n, action: "deleted", by: me, ...(c.run ? { run: c.run.runId } : {}), ...(review ? { review: true as const } : {}), diff: skillDiff(f.old, "") });
			receipt(env, { id: f.id, at: f.at, persona: me, ...(c.run ? { run: c.run.runId } : {}), what: "skill", name: n, action: "deleted", before: f.old, after: null, ...(review ? { archived: true as const } : {}) });
			await pause(context);
			return text(review ? `Deleted skill ${n}; it is in the archive, where ${env.house.owner.name} can restore it.` : `Deleted skill ${n}.`);
		},
	});

	return { save, read, del };
}
