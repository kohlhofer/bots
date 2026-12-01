// How much context a run has left, from the model's window and max tokens (the model block of bots.yaml). The model's own
// limits sit above the stop line: Pi Durable compacts in the background past window - reserve - background, and blocks
// past window - reserve. A run that reaches the stop line has no save turn left, so its tools stop first.

/** The lines of one model: what compaction keeps back and where a run stops. */
export type Budget = {
	/** Compaction's reserve: one maximal generation (max tokens). */
	reserve: number;
	/** Pi Durable compacts in the background this far below the blocking line. */
	background: number;
	/** What a compaction keeps of the newest context. */
	keepRecent: number;
	/** The window, less compaction's reserve, its background margin and one maximal generation: room to answer. */
	stop: number;
	/** Past this the runtime elides old read results from the model's context (src/clear.ts). Below the stop line by half of one maximal generation. */
	clear: number;
	/** What an elision brings the context down to: half the stop line, and at least 16,384 below the clear line. */
	clearTo: number;
	/** Past this even the tools that save are blocked: the margin for saving is used up. */
	hard: number;
};

/** The budget of a window and max tokens: at 262,144 and 32,768 it is the 131,072 and 147,456 this house has always run with. */
export function budgetFor(window: number, maxTokens: number): Budget {
	const background = Math.min(65_536, Math.floor(window / 4));
	const stop = window - 2 * maxTokens - background;
	const clear = stop - Math.floor(maxTokens / 2);
	return { reserve: maxTokens, background, keepRecent: Math.min(24_000, Math.floor(window / 10)), clear, clearTo: Math.min(Math.floor(stop / 2), clear - 16_384), stop, hard: stop + Math.min(16_384, Math.floor(maxTokens / 2)) };
}

/** Pi Durable's compaction settings for a budget: a safety net below which the runtime's own session threshold gives the persona a turn to save first. */
export const compactionFor = (b: Budget) => ({ enabled: true, reserveTokens: b.reserve, keepRecentTokens: b.keepRecent, backgroundTokens: b.background });

/** A continuous session's upkeep threshold when bots.yaml sets none: well below the stop line, and never above 100,000. */
export const sessionDefault = (b: Budget): number => Math.min(100_000, Math.floor((b.stop * 4) / 5));

/** A tool-rich persona's context right after a run, before any conversation: measured on the live house (4k to 15k tokens), rounded up. */
export const PROMPT_FLOOR = 16_000;

/**
 * The most max tokens a window allows, rounded down to 1,024: the largest M for which a continuous session's floor (a tool-rich persona's
 * prompt, a compaction's summary at its largest, 0.8 of M, and what compaction keeps) is still under the default session threshold. Above it
 * every run is followed by a save turn and a compaction. 0 when no max tokens fit.
 */
export function maxTokensCeiling(window: number): number {
	for (let m = Math.floor(Math.floor(window / 4) / 1_024) * 1_024; m >= 4_096; m -= 1_024) {
		const b = budgetFor(window, m);
		if (PROMPT_FLOOR + Math.floor(0.8 * m) + b.keepRecent < sessionDefault(b)) return m;
	}
	return 0;
}

/** The model of before the model block: a 262,144 window and 32,768 max tokens. Runs that are given no budget use it. */
export const LEGACY_BUDGET = budgetFor(262_144, 32_768);
export const RUN_STOP_TOKENS = LEGACY_BUDGET.stop;
export const RUN_HARD_TOKENS = LEGACY_BUDGET.hard;

/** The tools a run past the stop line may still call: what it needs to save its work and hand over. */
export const SAVE_TOOLS = ["bots_remember", "bots_rewrite_memory", "recall", "bots_skill_save", "bots_problem_outcome", "bots_send", "bots_ask", "write_file", "edit_file", "task_complete", "task_wait", "task_block", "task_review"];

/**
 * The core tools that only read. A run whose context filled counts as having kept work only by a call that is no read: these, and the MCP and
 * connection reads the gate lists let through (readClass in src/clear.ts, which keptWork and the elision of old results share). An unlisted MCP
 * call, a plugin, shell, browser or build call counts as work kept.
 */
export const READ_ONLY_TOOLS = ["read_file", "list_files", "recall", "bots_skill_read", "bots_persona_read", "bots_persona_options", "bots_settings_read", "task_list", "build_status", "mcp_search", "bots_docs"];

/** Marks a blocked call in the transcript, which is how the run record learns the run was stopped. */
export const STOPPED = "this run's context is full";
export const STOP_TEXT = `Not run: ${STOPPED}. Save what you have learned with bots_remember or write_file, say what is left unfinished, and end your turn.`;
export const HARD_TEXT = `Not run: ${STOPPED}, and nothing more fits. End your turn now, saying what is left unfinished.`;

/** Why a tool may not run at this size, as a block message; undefined when it may. */
export function stopFor(name: string, tokens: number, b: Budget = LEGACY_BUDGET): string | undefined {
	if (tokens >= b.hard) return HARD_TEXT;
	if (tokens >= b.stop && !SAVE_TOOLS.includes(name)) return STOP_TEXT;
	return undefined;
}

/** What is left of the budget a result may spend: up to the stop line, and past it only the margin. */
export const roomAt = (tokens: number, b: Budget = LEGACY_BUDGET): number => Math.max(0, (tokens < b.stop ? b.stop : b.hard) - tokens);
