// Run limits, in files: a persona that hit its hourly rate pauses, and a run stopped at its timeout or turn cap can be
// continued; each makes one card for the owner. A pending card is runs/proposals/limit/pending/<id>.json, an answered one
// moves to done/; a rollback simply ignores the directory.
import fs from "node:fs";
import path from "node:path";
import type { Origin } from "./gate.ts";
import type { GoalMark } from "./goals.ts";
import type { House, Message } from "./house.ts";
import { readJson, readJsonDir, writeAtomic } from "./fsx.ts";
import { isUiAction } from "./surface.ts";
import { isVoice } from "./voice-ask.ts";
import { localDate, localIso, people } from "./records.ts";
import { escapeControls, truncateBytes } from "./text.ts";
import type { Owner } from "./owner.ts";
import { dropAnswered } from "./pending-cards.ts";
import type { CardKind } from "./cards.ts";
import type { Stall } from "./stall.ts";

/** A proposal's answer to the admin (runtime.ts tell). */
const PROPOSAL_ANSWER = /^(approved|rejected|stale)-prop_[0-9A-Z]{26}$/;

/** The outcome of a gated call or of a proposal, or a task the owner made: he already acted, so it runs at his priority. It is still untrusted (gate.ts): a task's body is another author's words to any run that quotes it. */
export const isApprovalResult = (m: Message): boolean =>
	m.meta.from === "bots" && (m.meta.kind === "mcp-result" || (m.meta.kind === "notice" && PROPOSAL_ANSWER.test(m.meta.id)) || (!!m.meta.plugin && m.meta.owned === true));

/** What the owner did that a persona waits on: a card's outcome, his answer on a surface (a ui-action), or a request he spoke (a voice message). It runs at his priority, outside the rate, and is untrusted all the same. */
export const ownerActed = (m: Message): boolean => isApprovalResult(m) || isUiAction(m) || isVoice(m);

/** A paused persona waits an hour, then goes on by itself; Keep going ends it sooner. */
export const PAUSE_MS = 60 * 60_000;

export type RateCard = {
	id: string;
	kind: "rate";
	persona: string;
	/** The rate it hit. */
	runs: number;
	asked_at: string;
	/** When the pause ends by itself, local ISO. */
	until: string;
	decision?: string;
	decided_at?: string;
	note?: string;
};
/** A run stopped at its timeout or turn cap, or the owner's Retry of a run that did not finish. The id is limit_<the run's id>: finalizing again finds the same card. */
export type ContinueCard = {
	id: string;
	kind: "continue";
	persona: string;
	run: string;
	run_started: string;
	stopped: "timeout" | "turn_limit" | "failed" | "interrupted" | "stopped";
	session: "continuous" | "fresh";
	conversation_id: number;
	/** The original messages (from done/) a restart quotes again, kept across continuations of continuations. */
	messages: string[];
	senders: string[];
	hop: number;
	replyThreads: Record<string, string>;
	origin?: Origin;
	trusted: boolean;
	/** The stopped run had read through a connection (RunDoc `tainted`): Continue keeps it, so a write there still asks. */
	tainted?: boolean;
	/** The stopped run had browsed (RunDoc `browsed`): Continue keeps it, so the run still cannot change its memory, skills or schedule. */
	browsed?: boolean;
	summary: string | null;
	/** 1 for the first stop, one more for each continuation that stopped. */
	attempt: number;
	asked_at: string;
	approved_at?: string;
	/** The owner pressed Retry: answered already, never on the Approvals page; the run starts over from `messages`. */
	retry?: boolean;
	/** A goal's next round: the runtime asked, not the owner, so it stays off the Approvals page and counts against the rate. */
	goal?: GoalMark;
	/** The stall guard's count over the chain of continuations this card ends (src/stall.ts). */
	stall?: Stall;
	/** Why the chain stalled, in words: the card still offers Continue, and says so. */
	stalled?: string;
	decision?: string;
	decided_at?: string;
	note?: string;
};
export type LimitCard = RateCard | ContinueCard;

/** The most continue cards a persona has waiting; past it a stopped run gets the ordinary failure notice. */
export const MAX_CONTINUE_CARDS = 5;
export const continueCardId = (runId: string) => `limit_${runId}`;

const dirs = (house: House) => ({ pending: path.join(house.runsDir(), "proposals", "limit", "pending"), done: path.join(house.runsDir(), "proposals", "limit", "done") });

/** A card that does not parse is moved aside (src/fsx.ts quarantine) and the owner told, not dropped in silence. */
const readDir = (dir: string): LimitCard[] => readJsonDir(dir, (v) => (v ? (v as LimitCard) : undefined));

/** Every rate card, pending or answered, oldest first: each is one pause. */
export function readRateCards(house: House): RateCard[] {
	const { pending, done } = dirs(house);
	const seen = new Set<string>();
	const out: RateCard[] = [];
	for (const c of [...readDir(done), ...readDir(pending)]) if (c.kind === "rate" && !seen.has(c.id)) out.push(c), seen.add(c.id);
	return out.sort((a, b) => (a.asked_at < b.asked_at ? -1 : 1));
}

/** Pending cards. done/ is authoritative: a pending file left beside its answer (a crash in finishLimit) is removed. */
export function readPendingLimits(house: House): LimitCard[] {
	const d = dirs(house);
	return dropAnswered(readDir(d.pending), d);
}

export function readLimit(house: House, id: string): { card: LimitCard; done: boolean } | undefined {
	for (const [dir, done] of [
		[dirs(house).done, true],
		[dirs(house).pending, false],
	] as const) {
		const card = readJson(path.join(dir, `${id}.json`)) as LimitCard | undefined;
		if (card) return { card, done };
	}
	return undefined;
}

export const writeLimit = (house: House, c: LimitCard) => writeAtomic(path.join(dirs(house).pending, `${c.id}.json`), JSON.stringify(c, null, 2), { fsync: true });

export function finishLimit(house: House, c: LimitCard, decision: string, note: string | undefined, now: number): void {
	c.decision = decision;
	c.decided_at = localIso(now);
	if (note !== undefined) c.note = note;
	writeAtomic(path.join(dirs(house).done, `${c.id}.json`), JSON.stringify(c, null, 2), { fsync: true });
	fs.rmSync(path.join(dirs(house).pending, `${c.id}.json`), { force: true });
}

/** HH:MM of a local ISO time. */
const clock = (iso: string) => iso.slice(11, 16);

/** The notice id of a rate pause: one a day per persona. */
export const rateNoticeId = (c: RateCard) => `limit-${c.persona}-${localDate(Date.parse(c.asked_at))}`;

/** The owner's notice about a pause. */
export const rateNotice = (c: RateCard, name: (id: string) => string): string =>
	`${name(c.persona)} started ${c.runs} runs in the last hour and is paused until ${clock(c.until)}; it resumes by itself. Its messages wait in its inbox, and yours still start runs. Keep going on the Approvals page ends the pause now.`;

/** Why a run stopped, in words. */
export const stoppedWhy = (stopped: ContinueCard["stopped"], owner: Owner) => ({ timeout: "it ran out of time", turn_limit: "it used all its tool rounds", failed: "it failed", interrupted: "it was interrupted", stopped: `${owner.name} stopped it` })[stopped];

/** Bytes of a message's first line the origin line quotes. */
const ORIGIN_QUOTE = 120;

/**
 * Whose run stopped, in one line for the card and its notice: the same words either place, nothing without an origin
 * that says. A chained request has no first line of its own to quote: its quote may be `runOrigin`'s fixed text.
 */
export function originLine(o: Origin | undefined, name: (id: string) => string, ownerId: string): string | undefined {
	if (!o || o.via === "none") return undefined;
	if (o.via === "schedule") return "On its schedule";
	if (o.via === "hand") return "From Run now";
	if (o.via === "voice") return o.agent ? escapeControls(`For a request ${o.agent} passed on over MCP`) : "For your spoken request";
	if (o.via === "surface") return `For your answer on its question or form${o.by ? `, made while working on ${o.by === "bots" ? "a bots notice" : `${name(o.by)}'s message`}` : ""}`;
	const poss = o.from === ownerId ? "your" : `${name(o.from)}'s`;
	if (o.senders) return escapeControls(`For messages from ${people(o.senders.map(name))}`);
	if (o.inherited) return o.from === "bots" ? undefined : escapeControls(`For ${poss} earlier request`);
	const first = o.quote.split("\n", 1)[0].trim();
	const cut = truncateBytes(first, ORIGIN_QUOTE);
	const shown = cut === first ? first : `${cut}…`;
	return escapeControls(`${o.from === "bots" ? "From a bots notice" : `For ${poss} message`}${shown ? `: ${shown}` : ""}`);
}

/**
 * The approvals list entry. `picksUp`: the stopped run is still the conversation's latest, so Continue carries on in it;
 * otherwise Continue starts over from the original messages.
 */
export function limitJson(c: LimitCard, name: (id: string) => string, ownerId: string, continued?: { picksUp: boolean; toolCalls: number; asksForGated: boolean }) {
	if (c.kind === "rate") return { kind: "limit", limit: "rate", id: c.id, persona: c.persona, runs: c.runs, asked_at: c.asked_at, until: c.until };
	return { kind: "limit", limit: "continue", id: c.id, persona: c.persona, run: c.run, run_started: c.run_started, stopped: c.stopped, origin_line: originLine(c.origin, name, ownerId), summary: c.summary, attempt: c.attempt, asked_at: c.asked_at, approved: !!c.approved_at, stalled: c.stalled ?? null, picks_up: continued?.picksUp ?? false, tool_calls: continued?.toolCalls ?? 0, asks_for_gated: continued?.asksForGated ?? false };
}

/**
 * The limit card as one kind of card (src/cards.ts): only the ones the owner can still answer, since a retry is answered already and
 * only waits for its slot. The runtime adds them and answers them, as only it knows the run.
 */
export const limitKind = (env: { house: House; name(id: string): string; view(c: LimitCard): Promise<unknown>; answer(id: string, decision: "once" | "reject"): { status: number; body: unknown } }): CardKind<LimitCard> => ({
	kind: "limit",
	id: /^limit_[0-9A-Z]{26}$/,
	pending: () => readPendingLimits(env.house).filter((c) => !(c.kind === "continue" && (c.retry || c.goal))),
	json: (c) => limitJson(c, env.name, env.house.owner.id),
	view: env.view,
	who: (c) => ({ persona: c.persona, run: c.kind === "continue" ? c.run : "" }),
	answer: (id, decision) => env.answer(id, decision),
});
