// The one reading of why a run failed, shared by the runtime (does a conversation start over, are its messages tried again), the model's
// health (does the house wait), the plugins (does a task lose an attempt) and the weekly scorecard (is it the persona's own). Three classes:
// - infra: the model's server or the network: a limit (429), an error of its own (5xx), no answer, or a refused key or account (401, 402).
//   Nothing the persona or its conversation did, so neither pays for it.
// - conversation: the request itself was turned down (400, 413, a context that is too long), or the harness faulted on it: the same
//   conversation will likely meet it again.
// - persona: the run did not do its work: a timeout, its rounds or its context used up, or it said so itself.
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";

export type FailureClass = "infra" | "conversation" | "persona";
/** For a failure of the model's: `refused` the key (401) or the account (402), `limit` a rate limit, `usage` a plan's or an account's allowance, which returns after hours, `server` an error of the server's own, `network` no answer. */
export type InfraCause = "refused" | "limit" | "usage" | "server" | "network";
export type Failure = { class: FailureClass; cause?: InfraCause; status?: number; /** How long the server said to wait, ms. */ waitMs?: number };

/**
 * The HTTP status a failed run's detail begins with: pi-ai writes it first (`401: {...}`, `401 status code (no body)`) or in the provider's
 * prefix (`OpenAI API error (503): ...`), and a failed compaction's summary step writes it after "Compaction failed: ".
 */
export const httpStatus = (detail: string | undefined): number | undefined => {
	const m = /^(?:Compaction failed: )?(?:[\w .-]{0,40}API error \()?([45]\d\d)(?![0-9])/i.exec(detail?.trimStart() ?? "");
	return m ? Number(m[1]) : undefined;
};

/**
 * The status of a provider's refusal of the key (401) or of the account (402). A 403 is not one: a proxy, a firewall or a moderation filter on
 * one persona's content answers 403 too, so it stays an ordinary broken run of that conversation.
 */
export const refusalStatus = (detail: string | undefined): number | undefined => {
	const s = httpStatus(detail);
	return s === 401 || s === 402 ? s : undefined;
};

/** A plan's or an account's allowance is used up: it returns after hours, or when the owner pays. */
const USAGE = /usage.?limit|insufficient_quota|quota (?:has been )?exceeded|exceeded your current quota|out of budget|available balance|\ballowance\b|"code"\s*:\s*"?1308(?![0-9])/i;
/** Overflows pi-ai's own list does not have: llama.cpp answers a batch past its size with a 500. */
const TOO_LARGE = /too large to process/i;

/** "Try again in ~12 min", "retry after 30s", `"resets_in_seconds": 600`: ms, or undefined. At most five hours: a hint is only a hint. */
export function waitHint(detail: string): number | undefined {
	const m = /(?:try again in|retry.?after|resets?_in_seconds|resets in)["':=\s~]*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)?\b/i.exec(detail);
	if (!m) return undefined;
	const unit = (m[2] ?? "s").toLowerCase();
	const ms = Number(m[1]) * (unit.startsWith("ms") || unit.startsWith("milli") ? 1 : unit.startsWith("m") ? 60_000 : unit.startsWith("h") ? 3_600_000 : 1000);
	return Math.min(ms, 5 * 3_600_000);
}

/** What the model's error says, from its detail alone. */
function modelError(detail: string): Failure {
	const status = httpStatus(detail);
	const wait = waitHint(detail);
	const infra = (cause: InfraCause): Failure => ({ class: "infra", cause, ...(status !== undefined ? { status } : {}), ...(wait !== undefined && (cause === "limit" || cause === "usage") ? { waitMs: wait } : {}) });
	if (status === 401 || status === 402) return infra("refused");
	const said = { stopReason: "error", errorMessage: detail } as Parameters<typeof isContextOverflow>[0];
	if (status !== 429 && (TOO_LARGE.test(detail) || isContextOverflow(said))) return { class: "conversation", ...(status !== undefined ? { status } : {}) };
	if ((status === undefined || status === 429 || status === 403) && USAGE.test(detail)) return infra("usage");
	if (status === 429) return infra("limit");
	if (status !== undefined) return status >= 500 || status === 408 || status === 425 ? infra("server") : { class: "conversation", status };
	if (!isRetryableAssistantError(said)) return { class: "conversation" };
	return infra(/rate.?limit|too many requests|throttl|overloaded|at capacity|high demand/i.test(detail) ? "limit" : /server.?error|internal.?error|unavailable|api_error|(?<![a-z0-9])5\d\d(?![a-z0-9])/i.test(detail) ? "server" : "network");
}

/** Why a run that ended did not succeed; undefined for one that did, or that the owner stopped. */
export function classify(end: { status: string; outcome?: string | null; detail?: string }): Failure | undefined {
	if (end.status === "succeeded" || end.status === "stopped" || end.status === "running") return undefined;
	if (end.status === "timeout") return { class: "persona" };
	switch (end.outcome) {
		case "model_error":
			return modelError(end.detail ?? "");
		case "no_model":
			return { class: "infra" };
		case "faulted":
		case "restart_limit":
			return { class: "conversation" };
		// The process or the harness ended it, not the run.
		case "aborted":
		case "orphaned":
		case "reset":
			return { class: "infra" };
	}
	return { class: end.status === "interrupted" ? "infra" : "persona" };
}
