// The `task` header of a message written before tasks were a plugin, read as the plugin's own message (Plugin.headers, API 16): the same
// `data` a dispatch carries now, and its authors, the creator with the commenters (a dispatch) or the assignee (a review request). Nothing
// on disk is rewritten. The core reads it while the plugin is off too, so an old message never counts as the house's words.
import type { PluginHeader } from "../../src/plugin-api.ts";
import { TOKEN } from "../../src/plugin-util.ts";

export const taskHeader: PluginHeader = {
	name: "task",
	read(value, kind) {
		const t = value as Record<string, unknown> | null;
		if (!t || typeof t !== "object" || typeof t.id !== "string" || !TOKEN.test(t.id) || !Number.isInteger(t.attempt) || typeof t.creator !== "string") return undefined;
		const assignee = typeof t.assignee === "string" ? t.assignee : undefined;
		const commenters = Array.isArray(t.commenters) && t.commenters.every((c) => typeof c === "string") ? (t.commenters as string[]) : [];
		return {
			data: { id: t.id, attempt: t.attempt, creator: t.creator, ...(assignee ? { assignee } : {}), ...(commenters.length ? { commenters } : {}) },
			authors: [t.creator, ...(kind === "task-review" ? (assignee ? [assignee] : []) : commenters)],
		};
	},
};
