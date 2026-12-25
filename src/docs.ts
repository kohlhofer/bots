// What pi-durable's storage holds for bots: run state only. House state (messages, schedules, proposals, worker
// requests) stays in files. The index maps each persona and worker to its conversation; ConvDoc says whose a
// conversation is; RunDoc is the run a conversation is on, written in the same commit as its submission.
import { defineDoc, type CompactionResult, type ConversationId, type EntryId, type SubmissionId, type TaskId } from "@earendil-works/pi-durable";
import type { Origin } from "./gate.ts";
import type { GoalMark } from "./goals.ts";
import type { Priority } from "./queue.ts";

/** Why a persona's conversation ended: the owner started a new session, a broken one started over, the upgrade to continuous sessions, the persona was deleted, or (`age`) a fresh persona's was replaced so retention can take it. */
// "alex" in EndReason and upkeep's `why` is a state token, not the owner id (src/owner.ts): it is persisted, and old code reads it.
export type EndReason = "alex" | "recovery" | "upgrade" | "deleted" | "mode" | "browsed" | "model" | "age";
export type IndexEntry = {
	conv: ConversationId;
	archived?: boolean;
	/** Epoch ms. Absent on entries from before sessions. */
	started?: number;
	ended?: number;
	reason?: EndReason;
	/** Made by the runtime with sessions; an entry without it is archived once at startup (reason upgrade). */
	continuous?: boolean;
};
export type Index = {
	personas: Record<string, IndexEntry[]>;
	workers: Record<string, ConversationId>;
};

/**
 * Persona id to its conversations (its sessions), newest last; archived ones stay readable. A persona re-created under
 * an archived id, or one whose session ended, gets a fresh one.
 */
export const IndexDoc = defineDoc<Index>({
	kind: "bots.index",
	version: 1,
	scope: "session",
	initial: () => ({ personas: {}, workers: {} }),
	checkpointWhen: () => true,
});

/**
 * A session's pending upkeep: compact it, or end it for a new one, after a save turn (unless `save` is false). Held in
 * ConvDoc until it is done, so a double click or a crash still makes exactly one.
 */
export type Upkeep = {
	action: "compact" | "new";
	/** Past session_compact_tokens, or the owner's button. */
	why: "threshold" | "alex";
	save: boolean;
	/** Epoch ms. */
	requested: number;
	/** The newest entry when the compaction was asked for: a manual compaction placed after it is this one. */
	from?: EntryId;
	/** The compaction task, committed right after compact() returned it. */
	task?: TaskId<CompactionResult>;
};

export type ConvInfo = {
	kind?: "persona" | "worker";
	persona?: string;
	worker?: string;
	parent?: string;
	/** A persona's conversation, as its last reported run left it (session.ts Known): hashes of the memory, schedules and skills sections, and why it did not finish. */
	memoryHash?: string;
	schedulesHash?: string;
	skillsHash?: string;
	/** The about section as of the last run's input: set at dispatch, not at the end, so a line approved during a run is still a note in the next. */
	aboutHash?: string;
	unfinished?: string;
	/** The context's size after the last run or compaction. */
	tokens?: number;
	upkeep?: Upkeep;
	/** Runs in a row whose failure was the conversation's (src/failure.ts), those of an outage between them left out: at 2, with the model up, the session starts over. */
	failures?: number;
	/** Since when, epoch ms, the runs of this conversation in a row ended with an error of the server's own. */
	serverSince?: number;
	/**
	 * Whether this context has mcp_search and mcp_call in place of each MCP tool. Decided once and held to the end of the
	 * context (runtime.ts mcpMode): the tool list is part of the prompt head, and a server going down or coming back must
	 * not flip it. Absent for a persona whose exact entries cannot flip it at all.
	 */
	mcpDeferred?: boolean;
};

export const ConvDoc = defineDoc<ConvInfo>({
	kind: "bots.conv",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => true,
});

export type RunState = {
	runId: string;
	submissionId: SubmissionId;
	/** The queue key: a persona id, or worker:<id>. */
	key: string;
	triggers: string[];
	priority: Priority;
	/** The inbox messages this run handles, by id. */
	messages: string[];
	/** Who wrote them. */
	senders: string[];
	/** The highest hop among them; a reply carries one more. */
	hop: number;
	/** Per sender, the thread to answer in. */
	replyThreads: Record<string, string>;
	/** The owner alone started this run (gate.ts isTrusted). Absent on anything else, which fails closed. */
	trusted?: boolean;
	/** A connection returned data in this run: a later write through a connection needs a card even in a trusted fresh run (set by the connection tools, never cleared). */
	tainted?: boolean;
	/** The browser returned a page in this run: it may not save to memory or skills (set by the browser tool, never cleared; Continue keeps it). */
	browsed?: boolean;
	/**
	 * The persona held a gated tool when the run started (gate.ts holdsGated): an untrusted run then saves nothing, also once
	 * persona.md drops the tool mid-run. Written only when true; absent, the rule reads persona.md alone, as before it existed.
	 */
	heldGated?: boolean;
	/** Whose request this run works on: copied to a card it makes (gate.ts runOrigin). */
	origin?: Origin;
	/** Epoch ms. */
	started: number;
	deadline: number;
	/** Ms the computer slept during the run, already added to `deadline` (src/clock.ts). */
	slept?: number;
	/** The watchdog aborted it at its deadline. */
	timedOut?: boolean;
	/** The owner stopped it. */
	stopped?: boolean;
	/** The persona's bots.session when the run started: what a late Retry's card must compare against, as Continue's does. */
	session?: "continuous" | "fresh";
	/** The owner's messages delivered into this run, in the commit that admitted them; each joins `messages` once the run is over and the model saw it. */
	steers?: { message: string; submission: SubmissionId }[];
	/** The last steer the model saw, once they are folded: a run that ended in it ended as it did, also when a finalizer runs again. */
	endedBy?: SubmissionId;
	/** The final record, notices and report are written; the slot is free. */
	reported?: boolean;
	/** A continued run: the limit card it answers (limits.ts). Never trusted by isTrusted; its trust comes from the card. */
	continues?: string;
	/** A run of a goal (goals.ts): which goal and round. */
	goal?: GoalMark;
	/** A worker's run: whose it is and what it was asked. */
	worker?: { parent: string; parent_run: string; brief: string; hop: number };
};

export const RunDoc = defineDoc<{ current?: RunState }>({
	kind: "bots.run",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => true,
});
