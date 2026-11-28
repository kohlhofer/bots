// Numbers the weekly review and the readers around it share, in one place. Plain constants (erasable TypeScript).

/** The feed reads memory rewrites back to this many records or bytes, whichever comes first. */
export const FEED_MEMORY_RECORDS = 200;
export const FEED_MEMORY_BYTES = 2 * 1024 * 1024;
/** Recall indexes the memory ledger's last this many bytes. */
export const RECALL_LEDGER_BYTES = 16 * 1024 * 1024;

/**
 * Outcomes that say the host or the model failed, not the persona: a run with one of them (or any `interrupted` run) is
 * left out of a week's numbers. A `timeout` is not infra: the persona's run did not finish, and counts as bad, even
 * though the record's outcome for a timeout is `aborted` (only a stop by the owner, status `stopped`, is excluded as aborted).
 */
export const INFRA_OUTCOMES = ["model_error", "no_model", "faulted", "restart_limit", "orphaned", "reset", "aborted"];
/** A week's numbers cover the 14 days before the review: this week and the one before it. */
export const OUTCOME_DAYS = 14;
/** A verdict needs at least this many runs in each week. */
export const VERDICT_MIN_RUNS = 5;
/** Worse (better) is a rate this many points up (down) and this many more (fewer) bad or Not right runs. */
export const WORSE_POINTS = 0.15;
export const WORSE_RUNS = 2;
/** The digest's "Since your last review" section, in bytes. */
export const MAX_SINCE_BYTES = 800;

/** A repeated failure: at least this many bad runs with one error signature, in the last REPEAT_DAYS, in at least REPEAT_WEEKS different weeks. */
export const REPEAT_RUNS = 3;
export const REPEAT_WEEKS = 2;
export const REPEAT_DAYS = 28;
/** The digest's "This keeps happening" section, in bytes. */
export const MAX_REPEAT_BYTES = 600;

/**
 * Probation (report only): a skill the persona changed itself less than PROBATION_DAYS ago is put on watch when at least
 * PROBATION_MIN_RUNS runs that read it afterwards, on at least PROBATION_MIN_DAYS local days, went wrong or were Not
 * right at PROBATION_BAD or more, while the persona's other runs (at least PROBATION_BASELINE_MIN of them) did so at
 * BASELINE_MAX or less. At most PROBATION_MAX_LINES lines reach the digest.
 */
export const PROBATION_DAYS = 28;
export const PROBATION_MIN_RUNS = 5;
export const PROBATION_MIN_DAYS = 2;
export const PROBATION_BAD = 2 / 3;
export const BASELINE_MAX = 1 / 3;
export const PROBATION_BASELINE_MIN = 5;
export const PROBATION_MAX_LINES = 3;

/**
 * The cast report (computed on each GET /api/cast, report only). Idle: no run that was not a pure schedule run in
 * CAST_IDLE_DAYS (and no schedule run either when the persona has a schedule or a job). Failing: CAST_FAIL_RATE or more of at
 * least CAST_FAIL_MIN_RUNS runs went wrong or were Not right, in this week and in the one before. Overlapping: a
 * description and instructions with a term Jaccard of CAST_OVERLAP_JACCARD or more, or at least CAST_OVERLAP_DUPS skills
 * that share a name or a summary of that similarity with one other persona. Overloaded: CAST_SKILLS skills, CAST_COMPACTIONS
 * compactions or CAST_PAUSES rate pauses in CAST_IDLE_DAYS.
 */
export const CAST_IDLE_DAYS = 28;
export const CAST_FAIL_RATE = 0.4;
export const CAST_FAIL_MIN_RUNS = 5;
export const CAST_OVERLAP_JACCARD = 0.5;
export const CAST_OVERLAP_DUPS = 3;
export const CAST_SKILLS = 30;
export const CAST_COMPACTIONS = 3;
export const CAST_PAUSES = 2;
