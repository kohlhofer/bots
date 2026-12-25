// What every bots tool shares: the house, the settings, the loaded personas, and who is calling (from the
// conversation's ConvDoc and the run's RunDoc, both committed before the run's first request).
import type { NoteCard } from "../notes.ts";
import type { SaveCard } from "../held-saves.ts";
import type { Context } from "@earendil-works/chord/context";
import type { ContextEdit, ContextView, DocumentReader, JsonObject } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { Budget } from "../budget.ts";
import type { Build } from "../build.ts";
import type { Config } from "../config.ts";
import { ConvDoc, RunDoc, type ConvInfo, type RunState } from "../docs.ts";
import type { House, Meta } from "../house.ts";
import type { Loaded } from "../persona.ts";
import type { Recall } from "../recall.ts";
import type { Broker } from "../broker.ts";
import type { Browsers } from "../browser.ts";
import type { ConnectionProxy } from "../connection-proxy.ts";
import type { ShellBoxes } from "../shell-container.ts";
import type { Workspaces } from "../workspace.ts";
import type { BackgroundJobs } from "../ws-jobs.ts";
import type { PortCard, PortCardEnv } from "../port-card.ts";
import type { Classifier } from "../gate.ts";
import type { Mcp } from "../mcp.ts";
import type { MemoryChange } from "../memory-log.ts";
import type { SkillChange } from "../skills.ts";
import type { Receipt } from "../receipts.ts";
import type { AboutCard } from "../about.ts";
import type { Installed } from "../plugin.ts";
import type { Host } from "../platform.ts";

export type ToolEnv = {
	house: House;
	recall: Recall;
	/** MCP servers; absent in tests that build tools by hand. */
	mcp?: Mcp;
	/** The connection broker; absent in tests that build tools by hand. */
	broker?: Broker;
	/** The loopback proxy shell commands reach their connections through. */
	proxy?: ConnectionProxy;
	/** The browsers of the runs that use one; absent in tests that build tools by hand. */
	browsers?: Browsers;
	/** The containers of a shell that runs in one (`bots.runs_on`); absent in tests that build tools by hand, where such a shell is not run. */
	boxes?: ShellBoxes;
	/** The workspaces of personas that keep one (`bots.runs_on: workspace`); absent in tests that build tools by hand. */
	workspaces?: Workspaces;
	/** Background commands in workspaces; absent in tests that build tools by hand. */
	bgJobs?: BackgroundJobs;
	/** Where a persona's request to share a workspace port becomes a card; absent in tests that build tools by hand. */
	portCards?: PortCardEnv & { added?(c: PortCard): void };
	/** Which computer this is; absent (tests that build tools by hand) means a Mac. */
	host?: Host;
	/** Why this computer cannot run a core tool the persona holds (shell and build off a Mac), or undefined: the call says so and does not run. */
	notHere?(tool: "shell" | "build"): string | undefined;
	/** A queued or running build that does not stand before a new one (src/build.ts, openBuild): given up on until a restart, or its persona paused. */
	buildPassedOver?(b: Build): boolean;
	/** Whether bots gave up on this run (it did not end after its abort): no tool runs in it any more. */
	isOver?(run: string): boolean;
	/** The tools the installed plugins give (src/plugin.ts); absent in tests that build tools by hand. */
	plugins?: Installed;
	/** Which calls need the owner's approval, built from the MCP read lists and the connections' definitions. */
	gate: Classifier;
	config: Config;
	personas(): Loaded;
	log(line: string): void;
	now(): number;
	/** The board: the runtime's one instance, also behind the sweep and the API. */
	/** Whether an id names open work a plugin holds (a task): a memory rewrite keeps a line that names it (src/plugin-house.ts holds). */
	openWork(id: string): boolean;
	/** The default model's id, stamped on every line of a persona's problem record when `modelIdOf` is not given. */
	model: string;
	/** The id of the model a persona runs on (its `bots.model`, else the default). Absent: `model`. */
	modelIdOf?(persona: string): string;
	/** Where a run's context stops on the default model (src/budget.ts): always the model's own, never a default. */
	budget: Budget;
	/** Where a run's context stops on the model of a persona (a worker's: its parent's). Absent: `budget`. */
	budgetOf?(persona: string | undefined): Budget;
	/** The model's context of a conversation, edits applied. */
	contextOf(id: ConversationId): Promise<ContextView>;
	/** Writes one `bots.clear` entry with context edits, placed at the round's next boundary; the same `requestId` writes it once. */
	clearContext?(id: ConversationId, requestId: string, edits: readonly ContextEdit[], data: JsonObject): Promise<void>;
	/** A line was added to a persona's problem record (the runtime emits problem.changed). */
	problemChanged?(persona: string, run: string | null, data: { problem: string | null; kinds: string[] }): void;
	/** A skill was saved or deleted (the runtime emits skill.changed). */
	skillChanged?(change: SkillChange): void;
	/** A persona's change to its own skill or schedule left a receipt (the runtime emits receipt.changed). */
	receipt?(r: Receipt): void;
	/** A memory rewrite was logged (the runtime emits memory.changed). */
	memoryChanged?(change: MemoryChange): void;
	/** A persona wrote a message to another persona with bots_send (the runtime announces it at once, stamped with the run, so a reader need not wait for the sweep). */
	sent?(meta: Meta): void;
	/** A note was held for the owner's Keep (src/notes.ts). */
	noteAdded?(c: NoteCard): void;
	/** A skill or schedule change was held for the owner's Keep (src/held-saves.ts). */
	saveAdded?(c: SaveCard): void;
	/** A persona proposed a line for About you (the runtime notifies the owner). */
	aboutAdded?(c: AboutCard): void;
};

export const text = (s: string) => ({ output: [{ type: "text" as const, text: s }] });
export const MAX_TEXT = 32 * 1024;

export type Caller = { conv: ConvInfo; run?: RunState };

/** Whose conversation this is and which run it is on. */
export async function caller(api: DocumentReader & { conversationId: ConversationId }, context: Context): Promise<Caller> {
	const conv = (await api.snapshot(ConvDoc, api.conversationId, context)) ?? {};
	const run = (await api.snapshot(RunDoc, api.conversationId, context))?.current;
	return { conv, run };
}

/** The persona id of a persona conversation, or undefined for a worker's. */
export const personaOf = (c: Caller): string | undefined => (c.conv.kind === "persona" ? c.conv.persona : undefined);
