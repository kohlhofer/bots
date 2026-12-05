// The runtime: one Harness, one SQLite storage, every persona. Each persona has its own conversation, its session, that
// goes on from run to run (bots.session: fresh resets it before each run); each run is one durable input. The queue (in memory, rebuilt from the house's files by every sweep) is the only gate:
// a run is submitted only when a slot is free, so pi-durable never runs more than `concurrency` at once.
//
// A run's life: the dispatch commit holds the submission and RunDoc.current together; then the record is written and
// the messages move to done/. The finalizer waits for the submission to settle, writes the final record and notices,
// then commits `reported` (which frees the slot). A crash anywhere in between is picked up at startup from RunDoc.
import { answerApp, appCardJson, appCardNotice, readPendingApps, type AppCardEnv } from "./app-card.ts";
import { answerSettings, readPendingSettings, settingsCardJson, settingsCardNotice, type SettingsCardEnv } from "./settings-card.ts";
import { bundledOffers, offered as offeredNow, settingFields } from "./settings-offers.ts";
import { answerGit, GIT_CARD_ID, gitCardJson, gitCardNotice, readPendingGit, type GitCardEnv } from "./git-card.ts";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	ConversationBusy,
	ConversationIdle,
	createRegistry,
	Harness,
	LiveDoc,
	type AgentChange,
	type Conversation,
	type ConversationId,
	type EntryId,
	type EntryRecord,
	type HarnessSettings,
	type Registry,
	type ModelRef,
	type SettledSubmissionRecord,
	type SubmissionId,
	type Tx,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ProviderDoc } from "@earendil-works/pi-durable";
import { meterModels, reachedNotice, reachedNoticeId, Spend, spendFile, type Caps, type Reached, type Use } from "./spend.ts";
import { ConfigError, sessionCompactFor, type Config } from "./config.ts";
import { providerFor } from "./providers.ts";
import { ConvDoc, IndexDoc, RunDoc, type ConvInfo, type EndReason, type IndexEntry, type RunState, type Upkeep } from "./docs.ts";
import { Bus } from "./events.ts";
import { hashText } from "./persona.ts";
import { readPersonaForEdit } from "./persona-edit.ts";
import { AGENT_NAME, House, parse, PERSONA, render, TOKEN, ulid, writeAtomic, writeConfined, type Message, type Meta, type UiMeta, type VoiceMeta } from "./house.ts";
import { escapeControls, truncateBytes } from "./text.ts";
import { REPORT } from "./tools/files.ts";
import { castMessageId, castMessageText, castReport } from "./cast.ts";
import { ADMIN, CORE_OPT_INS, effectiveRunsOn, loadAll, parsePersona, type Loaded, type LoadCache, type McpCheck, type Persona } from "./persona.ts";
import { cleanAgentAsked, cleanAsked, isVoice, voiceBody } from "./voice-ask.ts";
import { actionBody, actionId, actionRecord, answered, checkValues, findMessage, isUiAction, openSurfaces, openTitles, pruneSurfaces, readSurface, shownBy, surfaceView, unfinishedAnswers, valuesFromUi, writeSurface, SURFACE_ID, type SurfaceFile, type Values } from "./surface.ts";
import { buildPrompt, continuePrompt, isFeedback, isJobOutput, restartNote, compactFocus, memorySection, schedulesSection, steerPrompt, upkeepPrompt } from "./prompt.ts";
import { contextTokens, savedNotes, sessionNotes } from "./session.ts";
import { planPrune, pruneStore, SESSION_KEEP_DAYS, type PruneTarget } from "./session-prune.ts";
import { keptTranscript } from "./transcripts.ts";
import { archiveMemory, hasArchive, memoryView } from "./memory-archive.ts";
import { memoryEditView, setMemory as setMemoryText } from "./memory-edit.ts";
import type { MemoryChange } from "./memory-log.ts";
import { goalMark, goalPrompt, goalReply, Goals, isCurrent, isOpen, readGoal } from "./goals.ts";
import { isBad, isInfra, computeOutcome, fireDueOf, logOutcome, readOutcomes, reviewNoticeDue, reviewNoticeText, sinceSection, stampTime, worseTwice, type Outcome } from "./outcome.ts";
import { repeatSection } from "./learn.ts";
import { foldProblems, markEvidence, problemsBrief, problemsSection, readRecord } from "./problems.ts";
import { baseFireTime, firedRecently, isReflectFire, reflectDigest, reflectNeeded, reflectDue, reflectFireId, reflectOutcome, reflectPrompt, writeReflectFire } from "./reflect.ts";
import { archiveDue, archivedText, listSkills, logChange, MAX_SKILLS, removeSkill, skillDiff, skillsSection, skillText, unarchive, writeSkill, type SkillChange } from "./skills.ts";
import { importProposal, planImport, type Bundle } from "./persona-share.ts";
import { Recall } from "./recall.ts";
import { agentOf, markPersonaRead, unreadCounts } from "./unread.ts";
import { boxedCommand, jobPlace, Jobs, scriptProblem } from "./jobs.ts";
import { auditTo, Broker, mcpConnector } from "./broker.ts";
import { caller, personaOf } from "./tools/common.ts";
import { taint } from "./tools/connections.ts";
import { ConnectionProxy } from "./connection-proxy.ts";
import { ABSENT, applyEffective, CONNECTIONS_FILE, readConnections, readConnectionsFile, type Connection, type ConnectionsConfig } from "./connections.ts";
import { type SecretStore } from "./keychain.ts";
import { secretStore } from "./secret-file.ts";
import { host as thisHost, hostUnavailable, ownerUnavailable, type Host } from "./platform.ts";
import { entriesBound, entriesGive, httpConnector, Mcp, readMcpConfig, serverNames, serversOf, toolName, type Connector, type McpConfig } from "./mcp.ts";
import type { ImageContent } from "@earendil-works/pi-ai";
import { describeAttachment, MAX_INPUT_IMAGES, sweepUploads, VIEWABLE, workFile } from "./attachments.ts";
import { workImage } from "./images.ts";
import { alexDue, alexFireId, CATCH_UP_MS, due, fireId, forgetNoticed, loadOwn, noticeNewSchedules, utcStamp, writeAlexFire, writeFire, type Own } from "./own-schedule.ts";
import { defHash } from "./tools/connections.ts";
import { cardJson, cardNotice, finishCard, isObj, readCard, readDetails, readPendingCards, setCardLog, writeCard, type McpCard } from "./approval.ts";
import { answerNote, noteJson, readPendingNotes } from "./notes.ts";
import { addGrant, grantJson, grantProblem, readGrants, readUses, recentUses, revokeGrant, type Grant } from "./grants.ts";
import { inverseOf, readUndone, UNDO_FAILED, UNDO_STARTED, UNDO_WENT } from "./undo.ts";
import { recordDecision, setDecisionLog, writeDecision } from "./decisions.ts";
import { noticeId, RECEIPT_DAYS, sweepReceipts, undoReceipt } from "./receipts.ts";
import { aboutCardJson, aboutNote, aboutNotice, aboutSection, answerAbout, readAbout, readPendingAbout, reconcileAbout, type AboutEnv } from "./about.ts";
import { gate, isTrusted, runOrigin, viaOutcome, type Classifier } from "./gate.ts";
import { applyScriptCard, finishScriptCard, personaAfter, readDoneScriptCards, readPendingScriptCards, readScriptCard, scriptCardJson, scriptCardNotice, staleReason, writeScriptCard, type Ending, type ScriptCard } from "./script-card.ts";
import { continueCardId, finishLimit, limitJson, MAX_CONTINUE_CARDS, originLine, ownerActed, PAUSE_MS, rateNotice, rateNoticeId, readLimit, readPendingLimits, stoppedWhy, writeLimit, type ContinueCard, type LimitCard, type RateCard } from "./limits.ts";
import { archiveDest, checkDelete, file as proposalFile, finish as finishProposal, naming, readPending, readProposal, toJson, writePending, type Proposal } from "./proposal.ts";
import { buildId, buildKey, Queue, workerId, workerKey, type Pending } from "./queue.ts";
import { buildRecord, buildTranscript, places, readBuild, readBuilds, realDeps, redact, reportText, runBuild, writeBuild, type Build, type BuildCache, type BuildDeps } from "./build.ts";
import { type Budget, budgetFor, compactionFor, LEGACY_BUDGET } from "./budget.ts";
import { buildModel, modelApiKey, modelRef, notReady, modelKey, modelView, probeModel, THINKING_LEVEL, type ModelChoice, type ModelSettings, type ProbeResult } from "./model.ts";
import { checkView, pluginsKey, settingsView } from "./settings.ts";
import { CHECK_THINKING } from "./browser-trust.ts";
import { grantRows as appGrantRows, setGrant as changeGrant, type GrantRow } from "./app-grants.ts";
import { setTool as changeTool, TOOL_INFO, toolsView as viewTools, type ToggleEnv } from "./tool-toggles.ts";
import { CONNECTION_CALL } from "./tools/connections.ts";
import { reapStale, realRunner } from "./sandbox.ts";
import { secretsDir, shellSettingsDir, sweepScratch } from "./tools/shell.ts";
import { Browsers, type Availability, type BrowsersOptions } from "./browser.ts";
import { ShellBoxes, type ShellBoxesOptions } from "./shell-container.ts";
import { Workspaces, type WorkspaceOptions } from "./workspace.ts";
import { BackgroundJobs } from "./ws-jobs.ts";
import { toolsFetcher } from "./ws-tools.ts";
import type { BuildBox } from "./build-box.ts";
import { readSettings, REGISTRY_HOSTS, workspaceAction, workspaceView, type WorkspaceEnv } from "./workspace-settings.ts";
import { answerPort, PORT_CARD_ID, portCardJson, portCardNotice, readPendingPorts, type PortCardEnv } from "./port-card.ts";
import { personaSettingsView, setPersonaSettings as changePersonaSettings } from "./persona-settings.ts";
import { RUNS_ON_LABEL, runsOnView, setRunsOn as changeRunsOn, type RunsOnEnv } from "./runs-on.ts";
import { BrowserCards, browserCardJson, CARD_ID } from "./browser-card.ts";
import { findRecord, folder as workerFolder, folderFiles, readRequest, readRequests, removeRequest, REPORT_BYTES, reportBody, workerPrompt } from "./worker.ts";
import { processLog } from "./log.ts";
import { CONTEXT_FULL, CONTEXT_PARTIAL, REPORTED, pluginRuns, reportedFailure, clearedIn, contextStopped, cutResults, days, failureNotice, interruptOrphansOnce, keptWork, lastText, patchRecord, recordPath, senderTail, localDate, localIso, readDay, runEntries, runningRecord, settle, summarize, toolCalls, writeRecord, type RunRecord } from "./records.ts";
import { compactionMarker, toTranscript, type TxMessage } from "./transcript.ts";
import { botsExtension, reservedNames } from "./tools/index.ts";
import { bundledOn, claimable, claimRefusal, installPlugins, loadPlugins, pluginEnv, pluginMessage, pluginSpecs, startRefusal, unloadedRefusal, type Installed, type PluginLoad } from "./plugin.ts";
import type { PluginPersonaState, PluginWaiting, ServiceEnv } from "./plugin-api.ts";
import { clearPluginPaths, realOr, setPluginPaths, shellPathProblem, within } from "./shell-box.ts";
import { Houses } from "./plugin-house.ts";
import { keptOn } from "./tasks-plugin.ts";
import { cap } from "./owner.ts";
import { checkPersonaEdits, editNotice, markPersonaWrite } from "./persona-edits.ts";
import { forgetMuted, muteNotice, muteNoticeId, noteFailure, readMute, unmute, writeMute, type MuteState } from "./failure-mute.ts";
import { roundProgress, stalledWhy, stepStall, type RoundProgress } from "./stall.ts";
import { ALL, readPause, resumedAt, pausedSince, writePause, type OwnerPause } from "./owner-pause.ts";

const context = BACKGROUND_CONTEXT;
/** Tool rounds for runs that are no persona's own turn: workers, upkeep and the weekly review. */
export const MAX_TURNS = 40;
/** What the owner is told when an approval comes while a restart from the Settings page is being checked: a call started now would be cut off by it. */
export const RESTART_HOLD_SAID = "bots is about to restart for a change you made in Settings, so it is not carrying out calls for a moment. Answer this card again in a minute: it is still waiting.";

/**
 * The harness's own compaction: a safety net. Background compaction starts at window - reserve - background (163k of
 * 262k), blocking at window - reserve, and a context overflow compacts and retries once. The runtime's own threshold
 * (session_compact_tokens) sits well below and gives the persona a turn to save first.
 */
export const COMPACTION = compactionFor(LEGACY_BUDGET);

export type RuntimeOptions = {
	config: Config;
	models: Models;
	model: ModelRef;
	log?: (line: string) => void;
	now?: () => number;
	/** How often the sweep runs, ms. Default 2000. */
	sweepMs?: number;
	settings?: Partial<HarnessSettings>;
	/** Whether the model answers: undefined when it does, else why not. Absent: always up (tests). */
	probe?: () => Promise<string | undefined>;
	/** The model's settings (src/model.ts). Absent: the faux model of a test, run at the legacy budget and thinking level. */
	modelChoice?: ModelChoice;
	/** Whether a model entry other than the default answers (by its name in bots.yaml): undefined when it does, else why not. Absent: they always do. */
	probeOther?: (name: string) => Promise<string | undefined>;
	/** Watchdog tick, ms. Default 1000. */
	watchdogMs?: number;
	/** How long a browser step waits for the owner on a card (a test sets it short, 0 for no wait). Default: 3 minutes, the run's own time permitting. */
	cardWaitMs?: number;
	/** Finalizer attempts before a run is given up, and the first retry's delay (doubling). Defaults 5 and 2000. */
	finalizeTries?: number;
	finalizeBackoffMs?: number;
	/** How long an aborted run (past its deadline, or stopped) may take to end before bots gives up on it and frees its slot. Default 2 minutes. */
	abortGraceMs?: number;
	/** How long Stop waits for the abort to return before it answers that the run is stopping. Default 5000. */
	stopWaitMs?: number;
	/** The plugins to install, already imported (src/plugin.ts loadPlugins). Absent: loaded from bots.yaml's `plugins:`. A test gives its own. */
	plugins?: PluginLoad[];
	/** MCP: the servers (default: read from config.mcpConfig) and how to connect to them (tests stub it). */
	mcp?: { config?: McpConfig; connector?: Connector };
	/** Connections: the definitions (default: ~/.config/bots/connections.json) and the secret store (default: the login Keychain on a Mac, encrypted files on Linux). */
	connections?: { config?: ConnectionsConfig; secrets?: SecretStore; file?: string };
	/** What builds run with (tests give fakes); the rest is the real thing. */
	build?: Partial<BuildDeps>;
	/** The browser's container CLI and limits (tests give a fake CLI, or none); the rest is the real thing. */
	browser?: Partial<Omit<BrowsersOptions, "root" | "owner">>;
	/** The container CLI and limits of the shell of a persona that works in a container (tests give a fake CLI, or none); the rest is the real thing. */
	container?: Partial<Omit<ShellBoxesOptions, "root">>;
	workspace?: WorkspaceOptions;
	/** The commit this process runs, for GET /api/status. Default: this checkout's HEAD, read once. */
	sha?: string | null;
	/** Which computer this is (src/platform.ts). Default: the real one. A test gives another to see what a Linux house says; it never changes process.platform. */
	host?: Host;
	/** The environment the model's key is read through (HOME names the key folder). Default: the process's. */
	env?: NodeJS.ProcessEnv;
	/** Test faults: throw where the hook sits. */
	faults?: { beforeCommit?(key: string): void; afterCommit?(key: string): void; effect?(name: string): void; finalize?(key: string): void; afterCompact?(key: string): void };
};

/** A persona whose start threw before its commit waits this long before it is tried again, doubling with each failure in a row up to START_HOLD_MAX_MS. */
const START_HOLD_MS = 60_000;
const START_HOLD_MAX_MS = 30 * 60_000;
/** Starts of one key that threw in a row before the owner is told, once for that streak. */
const START_FAILS_NOTICE = 3;
/** An aborted run that has not ended this long after its abort (a tool that ignores its AbortSignal) is given up on: its slot is freed. */
const ABORT_GRACE_MS = 2 * 60_000;
/** A second Stop on a run aborted at least this long ago gives up on it at once; sooner, it is still being stopped. */
const STOP_AGAIN_MS = 10_000;
/** Takes of one build that threw before it is given up for this process. */
const BUILD_TAKES = 3;
/** How often the schedule pass looks at the weekly notice's 24-hour backstop. */
const REVIEW_BACKSTOP_EVERY_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

/** Outcomes that may mean the session itself is broken (a context the model chokes on); two in a row start it over. */
const BROKEN = ["model_error", "faulted", "restart_limit"];
const BROKEN_RUNS = 2;

/**
 * The HTTP status of a provider's refusal of the key (401) or of the account (402) in a failed run's detail: pi-ai writes it first
 * (`401: {...}`, `401 status code (no body)`), and a failed compaction's summary step writes it after "Compaction failed: ". A 403 is not
 * one: a proxy, a firewall or a moderation filter on one persona's content answers 403 too, so it stays an ordinary broken run of that conversation.
 */
export const refusalStatus = (detail: string | undefined): number | undefined => {
	const m = /^(?:Compaction failed: )?(401|402)(?![0-9])/.exec(detail?.trimStart() ?? "");
	return m ? Number(m[1]) : undefined;
};
/** A 402 is held this long, then the next run is the re-check: the owner may have added credit, and nothing else would tell bots. */
const PAYMENT_HOLD_MS = 30 * 60_000;
/** What the health line, the log and /api/status say; it names the way out (the key is read when a run starts, so only a changed key or a restart lifts a 401). */
const refusedWhy = (status: number) =>
	status === 402
		? "the model's server refused the account (402): add credit; the next run checks again in 30 minutes"
		: `the model's server refused the key (${status}): fix the key file or the account, then restart bots`;

/** Probe pace: every 30 s while the model is down, every 5 min while it is up. */
const PROBE_DOWN_MS = 30_000;
const PROBE_UP_MS = 5 * 60_000;

/** `settled`: the submission settled; the deadline no longer applies (an upkeep's compaction may outlast it). `abortedAt`/`abortWhy`: when and why its abort went through. */
/** One model a run can use: what Pi Durable keeps in its conversation, the thinking level asked for, and where its context stops and compacts. */
type RunModel = { name: string; ref: ModelRef; thinking: ModelThinkingLevel; budget: Budget; compactAt: number; settings?: ModelSettings };
/** A model other than the default that some persona runs on: whether it answers (undefined: not probed yet), its open outage's id, and a refusal a run met. */
type OtherModel = { state: true | string | undefined; outage?: string; refused?: { status: number; key: string | undefined; at: number } };

type Active = { conv: Conversation; run: RunState; timeoutMs: number; key?: string; /** The name of the model it runs on. */ model?: string; tries?: number; watchFails?: number; retryAt?: number; finalizing?: boolean; settled?: boolean; abortedAt?: number; abortWhy?: "timedOut" | "stopped" };

/** A compaction as a run record lists it. */
type CompactionNote = { entry: number; reason: string; at: string | null; summary: string };
const compactionNote = (e: EntryRecord): CompactionNote => {
	const m = compactionMarker(e);
	return { entry: e.id, reason: m.reason ?? "", at: m.at ? localIso(m.at) : null, summary: m.summary ?? "" };
};

/** How the lock looks at another process: whether a pid is alive (EPERM counts), and when it started (`ps -o lstart=`; undefined when it cannot be read). A test gives its own. */
export type LockHost = { alive(pid: number): boolean; startOf(pid: number): string | undefined };
export const lockHost: LockHost = {
	alive(pid) {
		try {
			process.kill(pid, 0);
			return true;
		} catch (e) {
			return (e as NodeJS.ErrnoException).code === "EPERM";
		}
	},
	startOf(pid) {
		try {
			return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim() || undefined;
		} catch {
			return undefined;
		}
	},
};

/**
 * runs/pi-bots.lock: O_EXCL with our pid; a lock whose pid is dead is stale and taken over. Beside it, pi-bots.lock.start
 * says when that process started (and its argv, for the error): after a reboot the pid may be alive again as another
 * program, and a start time that differs makes the lock stale too. The lock itself stays a bare pid, which older code reads.
 */
export function acquireLock(runsDir: string, host: LockHost = lockHost, self = process.pid): () => void {
	fs.mkdirSync(runsDir, { recursive: true });
	const file = path.join(runsDir, "pi-bots.lock");
	const startFile = `${file}.start`;
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const fd = fs.openSync(file, "wx", 0o644);
			fs.writeSync(fd, String(self));
			fs.closeSync(fd);
			const started = host.startOf(self);
			try {
				if (started) writeAtomic(startFile, JSON.stringify({ pid: self, started, argv: process.argv.slice(1).join(" ") }));
				else fs.rmSync(startFile, { force: true });
			} catch {}
			return () => {
				try {
					if (fs.readFileSync(file, "utf8").trim() === String(self)) {
						fs.rmSync(startFile, { force: true });
						fs.rmSync(file);
					}
				} catch {}
			};
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			const pid = Number(fs.readFileSync(file, "utf8").trim());
			let alive = pid > 0 && host.alive(pid);
			let held: { pid?: unknown; started?: unknown; argv?: unknown } = {};
			try {
				held = JSON.parse(fs.readFileSync(startFile, "utf8"));
			} catch {}
			// The pid is alive, but not as the process that took the lock: it started at another time (a reboot reused it).
			if (alive && held.pid === pid && typeof held.started === "string") {
				const now = host.startOf(pid);
				if (now !== undefined && now !== held.started) alive = false;
			}
			if (alive && pid !== self) throw new Error(`another bots runtime (pid ${pid}${typeof held.argv === "string" ? `, ${held.argv}` : ""}) holds ${file}`);
			fs.rmSync(startFile, { force: true });
			fs.rmSync(file, { force: true });
		}
	}
	throw new Error(`could not take ${file}`);
}

/** HEAD of a repo, or null when it cannot be read. */
export function headSha(root: string): string | null {
	try {
		return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
	} catch {
		return null;
	}
}

export class Runtime {
	readonly house: House;
	readonly config: Config;
	readonly bus = new Bus();
	readonly queue: Queue;
	/** What recall and GET /api/search search. */
	readonly recall: Recall;
	/** Scheduled scripts: they run outside the queue, with no slot and no model. */
	readonly jobs: Jobs;
	/** Standing goals (goals.ts): the state machine; the runtime only calls into it at a run's start and end. */
	readonly goals: Goals;
	/** MCP servers and their tools. */
	readonly mcp: Mcp;
	/** The connections: definitions, the Keychain behind them and the calls made with them. */
	readonly broker: Broker;
	/** The loopback proxy a shell command reaches its connections through. */
	readonly proxy: ConnectionProxy;
	/** The browsers of the runs that use one: a container each, closed when the run ends. */
	readonly browsers: Browsers;
	/** The containers of the shell commands of the personas that work in one: a container each, removed when the command ends. */
	readonly boxes: ShellBoxes;
	readonly workspaces: Workspaces;
	readonly bgJobs: BackgroundJobs;
	/** The cards a form the owner's words do not cover is put on (src/browser-card.ts). */
	readonly browserCards: BrowserCards;
	/** The model and thinking level that check a browser step (the house's model, the checker's own level: every persona uses it), for the Setup page. */
	get checker(): { model: string; level: string } {
		return { model: this.opts.model.modelId, level: CHECK_THINKING };
	}
	/** The connections file the Apps page writes (undefined for a runtime given its definitions), and the hash of it as the runtime holds it. */
	readonly connectionsFile?: string;
	connectionsHash = ABSENT;
	/** The names of the servers of mcp.json: a connection cannot be made or deleted on the Apps page under one of them. */
	readonly reserved: ReadonlySet<string>;
	/** The tools the installed plugins give, with what each declares. Read once at start: plugins change only with a restart. */
	readonly plugins: Installed;
	/** Which calls ask the owner first: the MCP read lists and the connections' definitions. */
	readonly gate: Classifier;
	/** The plugins' place in the house's loop: their sweeps, message checks, run ends, retries, frames, badges (src/plugin-house.ts). */
	readonly houses: Houses;
	private registry?: Registry;
	harness!: Harness;
	personas: Loaded = { personas: new Map(), errors: new Map() };
	readonly active = new Map<string, Active>();
	/** The build that holds a slot, by queue key: stopped through `abort` when the runtime closes. */
	readonly builds = new Map<string, { id: string; abort: AbortController; done: Promise<void> }>();
	/**
	 * Takes of a build that threw (its save or record failed: a full or unwritable disk), by build id. Kept here because the
	 * build file is what cannot be written. At BUILD_TAKES the build is given up for this process; a restart tries it again.
	 */
	private buildThrows = new Map<string, number>();
	private buildsGivenUp = new Set<string>();
	private buildDeps: BuildDeps;
	/** The default model as runs use it: a persona with no `bots.model` runs on it, and so do the checkers, the goal judge and builds. */
	private readonly defaultModel: RunModel;
	/** Every model a persona can run on, by its name in bots.yaml, the default among them. */
	private readonly runModels: Map<string, RunModel>;
	/** The models other than the default that some persona runs on: whether each answers, and its outage (src/model.ts probeModel). */
	private others = new Map<string, OtherModel>();
	readonly startedAt: number;
	/** When this runtime reported "up", the moment a deploy watcher's stable window starts from; undefined until init has finished. */
	upAt: number | undefined;
	/** Whether a model is configured. A runtime given no choice (a test, with its faux model) has one. */
	get modelConfigured(): boolean {
		return !this.noModel;
	}
	/** bots.yaml has no model block: runs wait, with their own notice. */
	private get noModel(): boolean {
		return this.opts.modelChoice !== undefined && this.opts.modelChoice.settings === undefined;
	}
	/** The configured model for the token-gated GET /api/model, without its key; null for a runtime given no settings. */
	get modelView(): ReturnType<typeof modelView> | null {
		const s = this.opts.modelChoice?.settings;
		return s ? modelView(s) : null;
	}
	/** The default model's id. */
	get modelId(): string {
		return this.opts.model.modelId;
	}
	/** The model id a persona runs on: what its problem record stamps and its Setup page compares with. */
	modelIdOf(persona: string): string {
		return this.modelOf(persona).ref.modelId;
	}
	/**
	 * The model a persona's runs, workers, upkeep and weekly review use: its `bots.model` entry, else the default. A name the house lacks never
	 * loads (src/persona.ts), so the fallback is only a runtime given no model settings (a test's faux model).
	 */
	private modelOf(persona: string | undefined): RunModel {
		const name = persona === undefined ? undefined : this.personas.personas.get(persona)?.model;
		return (name !== undefined && this.runModels.get(name)) || this.defaultModel;
	}
	/** The persona a queue key runs for: its own id, a worker's parent (from its request), or none for a build. */
	private personaOfKey(key: string): string | undefined {
		const wid = workerId(key);
		if (wid !== undefined) return readRequest(this.house, wid)?.from;
		return buildId(key) !== undefined ? undefined : key;
	}
	/** The git commit this process runs, or null when it cannot be read. */
	readonly sha: string | null;
	private opts: RuntimeOptions;
	/** The house's models, metered: every call they make is counted in `spend` (src/spend.ts). */
	private models: Models;
	/** What the house's model calls used, today and this month, for the spend caps. */
	readonly spend: Spend;
	/** Provider session id → the persona whose conversation it is: a Harness call is charged by the session it names. */
	private sessionOwners = new Map<string, string>();
	/** Conversations whose session id is already in sessionOwners (or has none to learn). */
	private sessionsLearned = new Set<ConversationId>();
	/** Which computer this runtime is on: the wording, and the earlier and friendlier refusals. Only a test gives one (the process never does), so in production it is the real host; what cannot be trusted to a value (the sandbox runner) reads the real host itself. */
	private host: Host;
	private pluginDirs: string[] = [];
	private tools: ReturnType<typeof botsExtension>;
	private timer?: NodeJS.Timeout;
	private watchdog?: NodeJS.Timeout;
	private probeTimer?: NodeJS.Timeout;
	/** The probe in flight, and the one asked for while it runs: never two at once, and one timer. */
	private probing?: Promise<void>;
	private probeAgain?: Promise<void>;
	/** Runs the watchdog is aborting, so a slow abort does not stall the next tick. */
	private aborting = new Set<string>();
	/** Runs the watchdog already aborted: never aborted twice, never the next run by mistake. */
	private aborted = new Set<string>();
	/** Keys whose start threw before its commit, and until when they wait. */
	private held = new Map<string, number>();
	/** Keys whose start threw, in a row: how many times, the errors whose stack was logged, and the streak's notice id. Cleared when a start commits. */
	private startFails = new Map<string, { n: number; logged: Set<string>; id: string }>();
	/** Keys whose conversation was busy at their last start, logged once until a start commits. */
	private busy = new Set<string>();
	/** Keys whose model (one other than the default) does not answer, logged once until one starts. */
	private modelHeld = new Set<string>();
	/** Keys a reached spend cap holds back now, logged once until one starts. */
	private spendHeld = new Set<string>();
	/** Personas with a pending rate card, derived on each sweep: they start no run of their own until it ends. */
	private paused = new Map<string, RateCard>();
	/** The owner's pause, of personas or the whole house (src/owner-pause.ts): kept in runs/owner-pause.json, changed only by pause and resume. */
	private ownerPause: OwnerPause;
	/** The failure mute (src/failure-mute.ts): kept in runs/failure-mute.json, changed only by a failed run's finalizer and the owner's unmute. */
	private mute: MuteState;
	/** The model answers (true), does not (a reason), or is not probed yet (undefined): runs start only on true. */
	model: true | string | undefined;
	/** The current model outage, named by a ULID so its notices are written once; kept in runs/model-outage.json until the model is up, so a restart keeps it. */
	private outage?: string;
	/** The open outage began as a refusal of the key or the account: its "answers again" notice waits for a run that succeeded, since the model list answering proves nothing about the key. Kept in the outage file. */
	private outageRefusal = false;
	/** The status of the refusal the open outage began with; kept in the outage file (a file from an older build does not say). */
	private outageStatus: number | undefined;
	/** A run ended with the server refusing the key (401) or the account (402) while its model list may still answer: the model stays down, with that reason, until the key file's key changes or bots restarts (401), or for 30 minutes (402). `key` is the key the refused run started with. */
	private refused?: { status: number; key: string | undefined; at: number };
	/** Every key a run has started with in this process: a key rotated after a leak is still cut from what a failed run echoed. */
	private keysSeen = new Set<string>();
	private watchers: fs.FSWatcher[] = [];
	private ticking?: Promise<void>;
	/** Approved cards being checked or run. An approved call has no other guard against a second run in this process. */
	/** Undo presses being carried out: a second press waits for nothing and is refused. */
	private undoing = new Set<string>();
	private cardsInFlight = new Set<string>();
	/** Cards whose call has run in this process but whose answer is not filed and told yet (settleCard): the true outcome, until it is. */
	private cardOutcomes = new Map<string, { card: McpCard; outcome: "done" | "failed" | "interrupted"; text: string; filed: boolean; told: boolean }>();
	private cardRuns = new Set<Promise<void>>();
	private cardAbort = new AbortController();
	/** The first reconcile after start is done: from then on a card with started_at is one this process is running. */
	private reconciled = false;
	/** A kick came while a tick ran: kick runs one more. */
	private again = false;
	private closing = false;
	/** A restart from the Settings page is under way: nothing new starts (kick does nothing, dispatch returns). */
	private restartHold = false;
	private closed = false;
	private noticedErrors = new Map<string, string>();
	/** Each persona's load warnings as last logged, so a file that loads the same logs them once. */
	private loggedWarnings = new Map<string, string>();
	/** Each persona's schedule.json as the last pass read it. */
	own = new Map<string, Own>();
	private scheduleChecked: number;
	/** Personas whose last schedule pass failed, with the start of the window they still owe. */
	private scheduleRetry = new Map<string, number>();
	private reviewChecked = 0;
	private reviewBackstopWeek = "";
	private seen = new Set<string>();
	/** The sweep's persona.md cache (loadPersonas), with what it is valid for. */
	private loadCache?: { refs: unknown[]; names: string; cache: LoadCache };
	/** Finished builds the sweep has read, not read again while their files are unchanged. */
	private buildCache: BuildCache = new Map();
	readonly log: (line: string) => void;
	readonly now: () => number;

	private constructor(opts: RuntimeOptions) {
		this.opts = opts;
		this.host = opts.host ?? thisHost();
		const settings = opts.modelChoice?.settings;
		this.defaultModel = { name: settings?.name ?? "default", ref: opts.model, thinking: settings?.thinking ?? THINKING_LEVEL, budget: settings ? budgetFor(settings.contextWindow, settings.maxTokens) : LEGACY_BUDGET, compactAt: opts.config.sessionCompactTokens, ...(settings ? { settings } : {}) };
		this.runModels = new Map([[this.defaultModel.name, this.defaultModel]]);
		// The other entries run only beside a real default: a test's faux model has no settings, and its personas all run on it.
		if (settings)
			for (const m of opts.config.models)
				if (m.name !== settings.name) this.runModels.set(m.name, { name: m.name, ref: modelRef(m), thinking: m.thinking, budget: budgetFor(m.contextWindow, m.maxTokens), compactAt: sessionCompactFor(opts.config, m), settings: m });
		this.config = opts.config;
		this.house = new House(opts.config.house, opts.config.owner);
		this.queue = new Queue(opts.config.concurrency);
		this.log = opts.log ?? processLog();
		// Set before the first read of a card (recovery reads them before start): a card file that is not one is logged, not passed over in silence.
		setCardLog(this.log);
		setDecisionLog(this.log);
		// Every other kind of card the decision log hears of where it is added: an MCP card, a held note and a browser card say so themselves, with more.
		this.bus.subscribe((e) => {
			const d = e.data as { id?: unknown; kind?: unknown };
			if (e.type !== "approval.added" || typeof d?.id !== "string" || typeof d.kind !== "string" || ["mcp", "note", "browser"].includes(d.kind)) return;
			recordDecision(this.house, { kind: "card", source: "card", persona: e.persona ?? "", run: e.run ?? "", op: `${d.kind} card`, reason: "", card: d.id }, this.now());
		});
		// An outage a restart cut across: the first probe goes on with it (the model still down) or ends it (up again).
		if (opts.probe) this.outage = this.readOutage();
		const held = readPause(this.house);
		if (held.bad) this.log(`WARN ${path.join(this.house.runsDir(), "owner-pause.json")} does not parse (${held.bad}); nothing is paused`);
		this.ownerPause = held.pause;
		const muted = readMute(this.house);
		if (muted.bad) this.log(`WARN ${path.join(this.house.runsDir(), "failure-mute.json")} does not parse (${muted.bad}); nothing is muted`);
		this.mute = muted.state;
		this.now = opts.now ?? Date.now;
		this.startedAt = this.now();
		this.spend = new Spend(spendFile(this.house), this.now, this.log);
		this.models = meterModels(opts.models, (use, who) => this.charge(use, who));
		this.sha = opts.sha !== undefined ? opts.sha : headSha(path.resolve(import.meta.dirname, ".."));
		this.scheduleChecked = this.startedAt - CATCH_UP_MS;
		this.recall = new Recall(this.house, this.now);
		// A job of a persona whose shell works in a container runs there (src/jobs.ts): with its shell's limits and secrets, never its connections.
		this.jobs = new Jobs(this.house, this.log, this.now, (text, id, about) => this.notice(text, id, about), (persona, job) => this.jobAddedAt().get(`${persona}/${job}`), (p, script, ms, signal) => {
			const spec = p.shell ? { ...p.shell, connections: [] } : undefined;
			const cmd = boxedCommand(script);
			return jobPlace(p) === "workspace" ? this.workspaces.run(this.house, p.id, spec, cmd, ms, signal) : this.boxes.run(this.house, p.id, spec, cmd, ms, signal);
		});
		this.goals = new Goals({
			house: this.house,
			log: this.log,
			now: this.now,
			name: this.displayName,
			notice: (text, id, about) => this.notice(text, id, about),
			changed: () => this.bus.emitBots("personas.changed", null, null, {}),
			kick: () => this.kick(),
			wrote: (m) => {
				this.markSeen(m.id);
				this.bus.emitBots("message.created", m.to, null, { id: m.id, from: m.from, to: m.to, thread: m.thread, kind: m.kind ?? null });
			},
			start: (key) => this.queue.push(key, "alex", this.now()),
			paused: (key) => this.paused.has(key),
			held: (key) => this.ownerHeld(key),
			modelReady: () => this.model === true && !this.closing,
			// The judge holds a slot like any run: the queue is the only gate on the shared model, and an unqueued call would race the next dispatch.
			takeSlot: (key) => {
				if (this.queue.running.size >= this.queue.concurrency) return false;
				this.queue.adopt(key);
				return true;
			},
			freeSlot: (key) => this.queue.finish(key),
			complete: (ctx, options) => {
				const model = this.models.getModel(this.opts.model.provider, this.opts.model.modelId);
				if (!model) throw new Error(`no model ${this.opts.model.modelId}`);
				return this.models.complete(model, ctx, { ...options, maxTokens: Math.min(options.maxTokens, model.maxTokens) });
			},
			stop: async (key, goal) => {
				const running = [...this.active.values()].find((a) => a.run.key === key && a.run.goal?.id === goal);
				if (running) await this.stopRun(running.run.runId);
			},
		});
		// A build's coding agent and checks run in a throwaway container when the container system is ready (src/build-box.ts).
		const box: BuildBox = {
			ready: () => this.boxes.availability().state === "ready",
			step: (st) => this.boxes.run(this.house, "build", undefined, st.command, st.ms, st.signal, undefined, { hosts: st.hosts, box: { mounts: st.mounts, cwd: st.cwd, env: st.env, ...(st.upstream ? { upstream: st.upstream } : {}) } }),
		};
		this.buildDeps = { ...realDeps(realRunner(places(this.house, "").settings), () => (settings ? modelKey(settings) : undefined), buildModel(settings)), box, ...opts.build };
		const read = opts.mcp?.config ?? readMcpConfig(opts.config.mcpConfig);
		// The servers that are connections join the others, a connection shadowing an mcp.json server of its name.
		const mcpConfig: McpConfig = { ...read, servers: new Map(read.servers), skipped: read.skipped };
		if (mcpConfig.skipped.length) this.log(`WARN mcp: skipped ${mcpConfig.skipped.join(", ")} in ${mcpConfig.file} (only HTTP servers with a url)`);
		this.reserved = new Set(read.servers.keys());
		// The file the Apps page writes: the one given, else connections.json when the runtime reads it itself.
		this.connectionsFile = opts.connections?.file ?? (opts.connections?.config ? undefined : CONNECTIONS_FILE);
		if (this.connectionsFile) this.connectionsHash = readConnectionsFile(this.connectionsFile).hash;
		const conns = opts.connections?.config ?? readConnections(this.connectionsFile);
		if (conns.error) this.log(`WARN connections: ${conns.error}`);
		applyEffective(conns, mcpConfig.servers, this.log);
		for (const [name, s] of mcpConfig.servers) if (s.refused) this.log(`WARN mcp ${name} in ${mcpConfig.file} is refused: ${s.refused}`);
		for (const [name, why] of conns.invalid) this.log(`WARN connection ${name} is invalid: ${why}`);
		this.broker = new Broker({ ownerId: this.house.owner.id, ownerName: this.house.owner.name, config: conns, store: opts.connections?.secrets ?? secretStore(this.host), audit: auditTo(this.house.runsDir(), this.log), log: this.log, now: this.now, notice: (text, id) => this.notice(text, id) });
		// A plugin that did not load, or was refused, stops the start: the deploy then rolls back, instead of personas losing a tool in silence.
		const yaml = claimable(this.config);
		this.plugins = installPlugins(opts.plugins ?? [], pluginEnv(this.house, this.log, this.now, this.host), reservedNames([...mcpConfig.servers.keys(), ...[...conns.connections].filter(([, c]) => c.type === "mcp").map(([n]) => n)]), yaml);
		const unloaded = unloadedRefusal(this.plugins.report) ?? claimRefusal(yaml, this.plugins);
		if (unloaded) throw new ConfigError(unloaded);
		// The folder, and the folder a linked index file leads to: both are code that runs as the owner at the next start.
		this.pluginDirs = this.plugins.report.flatMap((r) => (r.path ? [r.path, ...(r.entry && !within(r.entry, r.path) ? [path.dirname(r.entry)] : [])] : []));
		setPluginPaths(this.pluginDirs);
		this.gate = gate(() => conns, (t) => this.plugins.catalog.get(t)?.effect);
		this.proxy = new ConnectionProxy(this.broker, this.log, (d) => recordDecision(this.house, d, this.now()));
		this.browsers = new Browsers({ root: this.house.root, owner: this.house.owner, log: this.log, ...opts.browser });
		this.boxes = new ShellBoxes({ root: this.house.root, log: this.log, notice: (text, id, about) => this.notice(text, id, about), name: (id) => this.displayName(id), ...opts.container });
		this.workspaces = new Workspaces(this.boxes, { settings: (p) => readSettings(this.house, p), registryHosts: REGISTRY_HOSTS, ...(opts.container?.cli ? {} : { tools: toolsFetcher({ log: (l) => this.log(l) }) }), ...opts.workspace });
		this.bgJobs = new BackgroundJobs({
			house: this.house,
			workspaces: this.workspaces,
			log: this.log,
			now: this.now,
			// The end of a background job, from bots: kind workspace-job, which only bots writes (prompt.ts frames it as data).
			tell: (who, text, nid) => {
				if (!fs.existsSync(this.house.personaDir(who)) || this.house.exists(who, nid)) return;
				this.house.write({ id: nid, from: "bots", to: who, thread: nid, hop: 0, created: new Date(this.now()).toISOString(), kind: "workspace-job" }, text);
				this.bus.emitBots("message.created", who, null, { id: nid, from: "bots", to: who, kind: "workspace-job" });
			},
		});
		this.browserCards = new BrowserCards({ house: this.house, boot: this.browsers.boot, now: this.now, notice: (text, id, about) => this.notice(text, id, about), emit: (type, persona, run, data) => this.bus.emitBots(type, persona, run, data), kick: () => this.kick(), name: (id) => this.displayName(id), log: this.log, canSend: (id) => this.personas.personas.get(id)?.tools.includes("browser") === true });
		// Results of a connection's server are redacted at the source; each call is audited, and marks its run tainted.
		this.mcp = new Mcp(mcpConfig, this.log, () => this.registry?.install(this.mcp.extension()), mcpConnector(this.broker, opts.mcp?.connector ?? httpConnector), {
			redact: (server, text) => this.broker.redact(server, text),
			ownerId: this.house.owner.id,
			after: async (info, api, context) => {
				if (!this.gate.isConnection(info.server)) return;
				let persona = info.ctx?.persona ?? "-";
				let run = info.ctx?.run;
				if (api && context) {
					const c = await caller(api as Parameters<typeof caller>[0], context as Parameters<typeof caller>[1]);
					persona = personaOf(c) ?? c.conv.worker ?? "-";
					run = c.run?.runId;
					if (c.run) await taint(api as never, context as never);
				}
				this.broker.auditMcp({ persona, ...(run ? { run } : {}), connection: info.server, operation: info.tool, via: info.ctx?.via ?? "mcp", write: this.gate.isGated(info.server, info.tool), ok: info.ok, ms: info.ms, ...(info.ctx?.card ? { card: info.ctx.card } : {}), ...(info.error ? { error: info.error } : {}) });
			},
		});
		const toolsEnv = pluginEnv(this.house, this.log, this.now, this.host);
		this.houses = new Houses(this.plugins.active, () => toolsEnv, {
			house: this.house,
			hopLimit: this.config.hopLimit,
			now: this.now,
			log: this.log,
			personas: () => [
				...[...this.personas.personas.values()].map((p) => ({ id: p.id, name: this.displayName(p.id), tools: [...p.tools], broken: false, admin: p.id === ADMIN, schedules: this.schedulesOf(p.id, p.schedule), paused: this.ownerHeld(p.id), capped: !!this.spend.reached(this.spendCaps(), p.id), muted: this.isMuted(p.id) })),
				...[...this.personas.errors.keys()].map((id) => ({ id, name: id, tools: [], broken: true, admin: id === ADMIN, schedules: [], paused: this.ownerHeld(id) })),
			],
			runs: (since) => pluginRuns(this.house.runsDir(), since, this.now()),
			waiting: () => this.waiting(),
			emit: (type, data) => this.bus.emitBots(type, null, null, data),
			written: (m) => this.bus.emitBots("message.created", m.to, null, { id: m.id, from: m.from, to: m.to, thread: m.thread, kind: m.kind ?? null }),
		});
		// A plugin's ranking by meaning, if one gives it (HouseHooks.recall): recall merges it with its word search.
		this.recall.setRanker(this.houses.ranker());
		this.tools = botsExtension({
			house: this.house,
			openWork: (id: string) => this.houses.holds(id),
			recall: this.recall,
			mcp: this.mcp,
			broker: this.broker,
			proxy: this.proxy,
			browsers: this.browsers,
			boxes: this.boxes,
			workspaces: this.workspaces,
			bgJobs: this.bgJobs,
			browserCards: this.browserCards,
			host: this.host,
			notHere: (tool) => this.notHere(tool),
			...(opts.cardWaitMs !== undefined ? { cardWaitMs: opts.cardWaitMs } : {}),
			gate: this.gate,
			plugins: this.plugins,
			config: this.config,
			personas: () => this.personas,
			log: this.log,
			now: this.now,
			notice: (text, id, about) => this.notice(text, id, about),
			// The browser's check asks the house's model, in the run's own slot (the judge of goals takes one of its own).
			check: (ctx, options) => {
				const model = this.models.getModel(this.opts.model.provider, this.opts.model.modelId);
				if (!model) throw new Error(`no model ${this.opts.model.modelId}`);
				return this.models.completeSimple(model, ctx, { ...options, maxTokens: Math.min(options.maxTokens, model.maxTokens) } as never);
			},
			modelReady: () => this.model === true && !this.closing,
			checkModel: { id: this.opts.model.modelId, level: CHECK_THINKING },
			proposed: (p) => this.bus.emitBots("approval.added", ADMIN, p.run, { id: p.id, kind: "persona" }),
			portCards: {
				house: this.house,
				now: this.now,
				log: this.log,
				added: (c) => {
					this.notice(portCardNotice(c, this.displayName), `port-card-${c.id}`, c.persona);
					this.bus.emitBots("approval.added", c.persona, c.run, { id: c.id, kind: "port" });
				},
			},
			appCards: {
				...this.appCardEnv(),
				added: (c) => {
					this.notice(appCardNotice(c, this.displayName), `app-card-${c.id}`, c.persona);
					this.bus.emitBots("approval.added", c.persona, c.run, { id: c.id, kind: "app" });
				},
			},
			gitCards: {
				...this.gitCardEnv(),
				added: (c) => {
					this.notice(gitCardNotice(c, this.displayName), `git-card-${c.id}`, c.persona);
					this.bus.emitBots("approval.added", c.persona, c.run, { id: c.id, kind: "git" });
				},
			},
			settingsCards: {
				...this.settingsCardEnv(),
				added: (c) => {
					this.notice(settingsCardNotice(c, this.displayName), `settings-card-${c.id}`, c.persona);
					this.bus.emitBots("approval.added", c.persona, c.run, { id: c.id, kind: "settings" });
				},
			},
			model: this.opts.model.modelId,
			budget: this.defaultModel.budget,
			modelIdOf: (persona) => this.modelOf(persona).ref.modelId,
			budgetOf: (persona) => this.modelOf(persona).budget,
			contextOf: async (id) => (await this.convOf(id)).context(context),
			clearContext: async (id, requestId, edits, data) => {
				await (await this.convOf(id)).submit({ type: "write", requestId, entry: { kind: "bots.clear", data, edits } }, context);
			},
			problemChanged: (persona, run, data) => this.bus.emitBots("problem.changed", persona, run, data),
			sent: (m) => {
				// Written by a run for another persona: announced now, with the run that wrote it. The sweep would announce it too, after the run may have ended.
				this.markSeen(m.id);
				this.bus.emitBots("message.created", m.to, null, { id: m.id, from: m.from, to: m.to, thread: m.thread, kind: m.kind ?? null, ...(m.run ? { run: m.run } : {}) });
			},
			skillChanged: (c) => this.skillChanged(c),
			receipt: (r) => {
				this.markSeen(noticeId(r.id));
				this.bus.emitBots("message.created", r.persona, r.run ?? null, { id: noticeId(r.id), from: "bots", to: this.house.owner.id, kind: "notice", receipt: r.id });
			},
			memoryChanged: (c) => this.bus.emitBots("memory.changed", c.persona, c.run ?? null, { id: c.id, review: c.review === true, shrink: c.shrink === true, ...(c.action === "archived" ? { archived: true } : {}) }),
			cardAdded: (c) => {
				this.notice(cardNotice(c, this.displayName, this.house.owner.id), `card-${c.id}`, c.persona);
				this.bus.emitBots("approval.added", c.persona, c.run, { id: c.id, kind: "mcp" });
			},
			noteAdded: (c) => this.bus.emitBots("approval.added", c.persona, c.run || null, { id: c.id, kind: "note" }),
			aboutAdded: (c) => {
				this.notice(aboutNotice(c, this.displayName, this.house.owner.id), `about-card-${c.id}`, c.persona);
				this.bus.emitBots("approval.added", c.persona, c.run, { id: c.id, kind: "about" });
			},
			scriptCardAdded: (c) => {
				this.notice(scriptCardNotice(c, this.displayName, this.house.owner.id), `script-card-${c.id}`, c.persona);
				this.bus.emitBots("approval.added", c.persona, c.run, { id: c.id, kind: "script" });
			},
		});
	}

	/** A conversation of the harness that is known to exist: the one a running tool is in. */
	private async convOf(id: ConversationId): Promise<Conversation> {
		const conv = await this.harness.conversation(id, context);
		if (!conv) throw new Error(`no conversation ${id}`);
		return conv;
	}

	/** Opens the storage and picks up whatever the last process left. Does not start the loops: call start(). */
	static async open(opts: RuntimeOptions): Promise<Runtime> {
		const plugins = opts.plugins ?? (await loadPlugins(pluginSpecs(opts.config), opts.config.house));
		const rt = new Runtime({ ...opts, plugins });
		await rt.init();
		return rt;
	}

	private async init(): Promise<void> {
		const runs = this.house.runsDir();
		fs.mkdirSync(runs, { recursive: true });
		// A new house gets its owner/ folder at the first start, so the checks for alex/ with owner/, and for run state with no folder, are armed from then on.
		fs.mkdirSync(path.join(this.house.root, this.house.owner.id, "inbox"), { recursive: true });
		this.personas = loadAll(this.house.root, this.mcpCheck(), this.config);
		this.refuseMissingPlugins();
		const registry = createRegistry();
		registry.install(this.tools.extension);
		registry.install(this.mcp.extension());
		this.registry = registry;
		// Sessions past the retention window go before the store is opened for the runs: no Harness may hold it while rows are deleted.
		await this.pruneSessions(path.join(runs, "pi-bots.sqlite"));
		this.harness = await Harness.open(
			await openNodeSqliteStorage(path.join(runs, "pi-bots.sqlite")),
			{
				models: this.models,
				registry,
				identity: { attribution: null },
				settings: {
					stream: { timeoutMs: 300_000 },
					retry: { maxRetries: 3 },
					// Each model's own lines: a conversation compacts at its model's window (Pi Durable's modelOverrides, keyed provider/id).
					compaction: { ...compactionFor(this.defaultModel.budget), modelOverrides: Object.fromEntries([...this.runModels.values()].filter((m) => m !== this.defaultModel).map((m) => [`${m.ref.provider}/${m.ref.modelId}`, compactionFor(m.budget)])) },
					toolExecution: "sequential",
					...this.opts.settings,
				},
				onReport: (r) => this.log(`REPORT ${r.kind} ${"reason" in r ? r.reason : ""} ${String((r as { error?: unknown }).error ?? "")}`),
			},
			context,
		);
		for (const dir of [places(this.house, "").settings, shellSettingsDir(this.house)])
			for (const pgid of reapStale(dir)) this.log(`EVENT reaped sandboxed process group ${pgid} left by the last process`);
		const swept = sweepScratch();
		if (swept) this.log(`EVENT removed ${swept} shell scratch folders left by the last process`);
		// Once per start: uploads over 30 days old that nothing names. It removes nothing when it cannot check, and never stops a start.
		try {
			const gone = sweepUploads(this.house, this.now(), (line) => this.log(line));
			if (gone) this.log(`EVENT removed ${gone} old uploads that nothing names`);
		} catch (err) {
			this.log(`WARN uploads not swept: ${(err as Error).message}`);
		}
		// The receipts of personas' own changes past their Undo window; their lines in the chats stay.
		try {
			const gone = sweepReceipts(this.house, this.now());
			if (gone) this.log(`EVENT removed ${gone} receipts older than ${RECEIPT_DAYS} days`);
		} catch (err) {
			this.log(`WARN receipts not swept: ${(err as Error).message}`);
		}
		// And the surfaces answered or expired more than 90 days ago, each logged.
		try {
			const gone = pruneSurfaces(this.house, this.now(), (line) => this.log(line));
			if (gone) this.log(`EVENT removed ${gone} old surfaces`);
		} catch (err) {
			this.log(`WARN surfaces not pruned: ${(err as Error).message}`);
		}
		// An answer written to the persona before a crash left its surface open: finish the file from the message, so the page and the cap agree with the persona.
		try {
			for (const { file, ui, at } of unfinishedAnswers(this.house)) {
				this.finishAnswer(file, ui, valuesFromUi(file, ui), at);
				this.log(`SWEEP surface finished from its answer ${file.persona}/${file.id}`);
			}
		} catch (err) {
			this.log(`WARN surfaces not repaired: ${(err as Error).message}`);
		}
		const n = interruptOrphansOnce(runs, this.now());
		if (n) this.log(`EVENT interrupted ${n} opencode-era running records`);
		this.applyPersonas();
		this.noticePlugins();
		await this.dropPruned();
		await this.migrate();
		this.jobs.recover();
		this.refreshPaused();
		// A crash after a card was written and before the owner was told: the notice id makes it once.
		for (const c of this.paused.values()) this.notice(rateNotice(c, this.displayName), rateNoticeId(c), c.persona);
		for (const [id, m] of Object.entries(this.mute.muted)) this.notice(muteNotice(id, this.displayName), muteNoticeId(id, m), id);
		await this.recover();
		// A deadline that passed while the runtime was down, or a Stop cut off between its mark and its abort: abort the
		// run before it can take another turn.
		for (const [key, a] of this.active) {
			if (a.run.stopped) await this.abortRun(key, a, "stopped");
			else if (a.run.deadline <= this.now()) await this.abortRun(key, a, "timedOut");
		}
		// After a reboot the container system may be stopped: started here when a persona needs it, before the reaps list containers.
		if (this.needsContainers()) await this.startContainers();
		// Containers a killed process left, before any run can start a new one.
		await this.browsers.reap();
		// Side by side: each lists the containers once, and a start waits for the slower only.
		await Promise.all([this.boxes.reap(), this.workspaces.reap()]);
		this.bgJobs.sweep();
		void this.browsers.probe();
		void this.boxes.probe();
		this.harness.resume();
		this.upAt = this.now();
		this.log(`EVENT up house=${this.house.root} personas=${[...this.personas.personas.keys()].join(",")} concurrency=${this.config.concurrency}`);
	}

	/** Whether any persona works in a container or a workspace, or holds the browser. */
	private needsContainers(): boolean {
		return [...this.personas.personas.values()].some((p) => (p.tools.includes("shell") && effectiveRunsOn(p) !== "mac") || p.tools.includes("browser"));
	}

	/** Starts the container system if it is only stopped (`ShellBoxes.startSystem`), and probes the browser's view of it again. The Setup page's Start button too. */
	async startContainers(): Promise<Availability> {
		const a = await this.boxes.startSystem();
		await this.browsers.probe(true);
		return a;
	}

	/**
	 * A bots.yaml with no `plugins:` key loads no plugin, so a persona that names a tool no plugin gives would lose it with only a notice, and the deploy
	 * would go green. That start is refused, naming the personas and tools, so the watcher rolls back. `plugins: []` is the owner's choice and starts.
	 */
	private refuseMissingPlugins(): void {
		const why = startRefusal(this.config, this.personas.personas, this.plugins.catalog, CORE_OPT_INS);
		if (why) throw new ConfigError(why);
	}

	/**
	 * Retention (src/session-prune.ts): the sessions that ended more than SESSION_KEEP_DAYS ago are found through a read-only Harness, which
	 * is closed again, then deleted with SQL, each after its runs' transcripts are kept in runs/transcripts/. Never stops a start.
	 */
	private async pruneSessions(file: string): Promise<void> {
		if (!fs.existsSync(file)) return;
		try {
			const ro = await Harness.open(await openNodeSqliteStorage(file), { models: this.models, registry: createRegistry(), readOnly: true }, context);
			let targets: PruneTarget[];
			try {
				targets = await planPrune(ro, this.house, this.now());
			} finally {
				await ro.close(context);
			}
			if (!targets.length) return;
			const r = await pruneStore(file, this.house.runsDir(), targets, this.now(), (line) => this.log(line));
			const mb = (n: number) => (n / 1048576).toFixed(1);
			if (r.sessions || r.skipped)
				this.log(
					`EVENT pruned ${r.sessions} sessions older than ${SESSION_KEEP_DAYS} days: ${r.conversations} conversations, ${r.entries} entries, ${r.tasks} tasks, ${r.submissions} submissions, ${r.documents} documents; ${r.transcripts} run transcripts kept; store ${mb(r.before)} MB to ${mb(r.after)} MB${r.skipped ? `; ${r.skipped} skipped` : ""}${r.left ? `; ${r.left} left for the next start` : ""}`,
				);
		} catch (err) {
			this.log(`WARN sessions not pruned: ${(err as Error).message}`);
		}
	}

	/** The index entries of pruned sessions (archived ones and workers whose conversation is gone) leave the index: also those of a prune cut off before this commit. */
	private async dropPruned(): Promise<void> {
		const idx = await this.harness.snapshot(IndexDoc, context);
		if (!idx) return;
		const gone = new Set<ConversationId>();
		for (const list of Object.values(idx.personas)) for (const e of list) if (e.archived && !(await this.harness.conversation(e.conv, context))) gone.add(e.conv);
		for (const conv of Object.values(idx.workers)) if (!(await this.harness.conversation(conv, context))) gone.add(conv);
		if (!gone.size) return;
		await this.harness.commit(async (tx) => {
			const ix = await tx.doc(IndexDoc);
			for (const [p, list] of Object.entries(ix.personas)) if (list.some((e) => e.archived && gone.has(e.conv))) ix.personas[p] = list.filter((e) => !(e.archived && gone.has(e.conv))).map((e) => ({ ...e }));
			for (const [w, conv] of Object.entries(ix.workers)) if (gone.has(conv)) delete ix.workers[w];
		}, context);
		this.log(`EVENT dropped ${gone.size} pruned sessions from the index`);
	}

	/**
	 * Sessions came with an upgrade: a persona's conversation from before them (no `continuous` mark) is archived once,
	 * reason upgrade, and stays readable; the next run starts a new session.
	 */
	private async migrate(): Promise<void> {
		const now = this.now();
		const n = await this.harness.commit(async (tx) => {
			const ix = await tx.doc(IndexDoc);
			let n = 0;
			for (const list of Object.values(ix.personas)) {
				const last = list.at(-1);
				if (!last || last.archived || last.continuous) continue;
				Object.assign(last, { archived: true, ended: now, reason: "upgrade" });
				n++;
			}
			return n;
		}, context);
		if (n) this.log(`EVENT archived ${n} conversations from before sessions`);
	}

	/** The record on disk when it is the failed one giveUp writes (outcome faulted): the run is over and not to be adopted. */
	private givenUp(run: RunState, conv: ConversationId): RunRecord | undefined {
		try {
			const rec = JSON.parse(fs.readFileSync(recordPath(this.house.runsDir(), runningRecord(run, this.house.root, conv)), "utf8")) as RunRecord;
			return rec.status === "failed" && rec.outcome === "faulted" ? rec : undefined;
		} catch {
			return undefined;
		}
	}

	/** Runs whose RunDoc is not reported: they hold a slot again, their records and inbox moves are redone. */
	private async recover(): Promise<void> {
		const idx = await this.harness.snapshot(IndexDoc, context);
		const convs: [string, ConversationId][] = [];
		for (const [p, list] of Object.entries(idx?.personas ?? {})) for (const e of list) convs.push([p, e.conv]);
		for (const [w, c] of Object.entries(idx?.workers ?? {})) convs.push([`worker:${w}`, c]);
		for (const [, id] of convs) {
			const conv = await this.harness.conversation(id, context);
			if (!conv) continue;
			const run = (await this.harness.snapshot(RunDoc, conv.id, context))?.current;
			if (!run || run.reported) continue;
			// giveUp wrote this run's failed record but its `reported` commit did not land: the record is final, so the run
			// is not adopted (writeRecord below would put "running" over it). giveUp writes the record before its other steps,
			// so a kill between them left those undone: each is safe to repeat and is done again here, then the mark.
			const gone = this.givenUp(run, conv.id);
			if (gone) {
				const step = (what: string, fn: () => void) => this.step(run.runId, what, fn);
				step("moving the handled messages", () => this.moveHandled(run));
				if (gone.worker) step("delivering the report", () => this.deliverReport(gone, undefined));
				if (run.goal) step("ending the goal's round", () => this.goals.runOver(run, "failed", "", conv.id));
				step("the plugins", () => this.houses.runEnded(run.key, run.messages, run.stopped ? "stopped" : "failed"));
				try {
					await conv.commit(async (tx) => {
						const doc = await tx.doc(RunDoc, conv.id);
						if (doc.current?.runId === run.runId) doc.current.reported = true;
					}, context);
					this.log(`EVENT recovered ${run.runId} ${run.key} (given up before; marked reported)`);
				} catch (e) {
					this.log(`ERROR marking ${run.runId} reported: ${(e as Error).message}`);
				}
				continue;
			}
			const persona = this.personas.personas.get(run.worker?.parent ?? run.key);
			this.queue.adopt(run.key);
			const timeoutMs = run.deadline - run.started;
			const model = this.modelOf(persona?.id).name;
			this.active.set(run.key, { conv, run, timeoutMs, model, key: this.modelKeyNow(model) });
			writeRecord(this.house.runsDir(), runningRecord(run, this.house.root, conv.id));
			this.moveHandled(run);
			if (run.continues) this.finishContinued(run.continues);
			this.log(`EVENT recovered ${run.runId} ${run.key}${persona ? "" : " (persona gone)"}`);
			void this.watch(run.key);
		}
		// A session upkeep asked for and not done yet runs (again): it is held in ConvDoc until it is.
		for (const [p, list] of Object.entries(idx?.personas ?? {})) {
			const last = list.at(-1);
			if (!last || last.archived) continue;
			if ((await this.harness.snapshot(ConvDoc, last.conv, context))?.upkeep) this.queue.push(p, "upkeep", this.now());
		}
	}

	start(): void {
		// Unref'd: the web server keeps the process alive, and a test that fails before close() still exits.
		this.timer = setInterval(() => this.kick(), this.opts.sweepMs ?? 2000).unref();
		this.watchdog = setInterval(() => this.watch1(), this.opts.watchdogMs ?? 1000).unref();
		// The MCP servers the personas use, connected in the background; a dispatch waits for its own persona's.
		void this.mcp.ensure(serversOf([...this.personas.personas.values()].flatMap((p) => p.mcp)));
		// The search index, built once now; each search brings it up to date with what changed since.
		setImmediate(() => {
			if (this.closing) return;
			try {
				this.recall.refresh();
			} catch (err) {
				this.log(`WARN recall index: ${(err as Error).message}`);
			}
		}).unref();
		if (!this.opts.probe) this.model = true;
		if (this.opts.probe || this.opts.probeOther) void this.probeNow();
		try {
			this.watchers.push(fs.watch(path.join(this.house.root, "personas"), { recursive: true }, () => this.kick()));
		} catch {}
		this.kick();
	}

	/** Runs a tick now, or once more after the running one. */
	kick(): void {
		if (this.closing || this.restartHold) return;
		if (this.ticking) {
			this.again = true;
			return;
		}
		this.ticking = (async () => {
			do {
				this.again = false;
				try {
					await this.tick();
				} catch (err) {
					this.log(`ERROR tick ${(err as Error).stack ?? err}`);
				}
			} while (this.again && !this.closing);
			this.ticking = undefined;
		})();
	}

	/**
	 * The personas that hold a connection through `bots.connections`, `bots.mcp` or `bots.shell.connections`, and those a pending
	 * admin proposal would give it to: while any does, deleting it would make a persona.md fail to load.
	 */
	connectionHolders(name: string): string[] {
		const out = new Set<string>();
		const holds = (p: { connections: Record<string, string[]>; mcp: string[]; shell?: { connections: string[] } }) =>
			Object.hasOwn(p.connections, name) || p.mcp.some((e) => e.split("/")[0] === name) || (p.shell?.connections ?? []).includes(name);
		for (const p of this.personas.personas.values()) if (holds(p)) out.add(p.id);
		for (const prop of readPending(this.house)) {
			if (prop.action !== "write") continue;
			try {
				if (holds(parsePersona(prop.target, prop.content, {}, this.config))) out.add(prop.target);
			} catch {}
		}
		return [...out].sort();
	}

	/**
	 * Before a delete the owner confirmed: `name` is taken from each loaded persona that holds it only through `bots.mcp`, by the Apps
	 * page's own switch (the write, the ledger, the sweep). A hold of another kind (`bots.connections`, a shell grant, a pending proposal)
	 * is Admin's and stays; `refused` says why a persona could not be changed. Synchronous, so it runs inside the caller's lock.
	 */
	releaseConnection(name: string): { released: string[]; refused: string[] } {
		const released: string[] = [];
		const refused: string[] = [];
		for (const id of this.connectionHolders(name)) {
			const p = this.personas.personas.get(id);
			if (!p || Object.hasOwn(p.connections, name) || (p.shell?.connections ?? []).includes(name) || !p.mcp.some((e) => e.split("/")[0] === name)) continue;
			const read = readPersonaForEdit(this.house, id);
			const out = this.setGrant(id, { app: name, on: false, hash: read.kind === "ok" ? read.sha : "", confirm: true });
			if (out.status === 200) released.push(id);
			else refused.push(String(out.body.error ?? `${id} could not be changed`));
		}
		return { released, refused };
	}

	/**
	 * The swap after the Apps page wrote the file, synchronous so no call sees half of it: the broker and the MCP client list
	 * change, shell capabilities that name a removed connection are revoked, and the next sweep loads persona.md against the new
	 * set. `def` undefined removes `name`.
	 */
	applyConnection(name: string, def: Connection | undefined, hash: string): void {
		if (def) {
			this.broker.add(name, def);
			if (def.type === "mcp") this.mcp.add(name, { url: def.url, headers: {}, ...(def.description ? { description: def.description } : {}) });
		} else {
			const was = this.broker.get(name);
			this.broker.remove(name);
			if (was?.type === "mcp") this.mcp.remove(name);
			this.proxy.revokeFor([name]);
		}
		this.connectionsHash = hash;
		this.kick();
	}

	/** Waits for the current tick (tests). */
	async settled(): Promise<void> {
		while (this.ticking) await this.ticking;
	}

	/** One step of a run's wind-down: a failure is logged against the run, and the steps after it still go. */
	private step(runId: string, what: string, fn: () => void): void {
		try {
			fn();
		} catch (e) {
			this.log(`ERROR ${what} for ${runId}: ${(e as Error).message}`);
		}
	}

	/** One step of a pass, caught and logged as `ERROR <label> <stack>`: whether it went through. */
	private async attempt(label: string, f: () => unknown): Promise<boolean> {
		try {
			await f();
			return true;
		} catch (err) {
			this.log(`ERROR ${label} ${(err as Error).stack ?? err}`);
			return false;
		}
	}

	/**
	 * One pass: sweep, finalizer retries, reconcile, dispatch. Each step is caught and logged on its own (one ERROR line per
	 * failing step), so a bad file in one cannot stop the others and freeze every persona.
	 */
	async tick(): Promise<void> {
		const step = (name: string, f: () => unknown) => this.attempt(`tick ${name}`, f);
		// A sweep cut short may not have reached the pause read; dispatch must not run on a pause list older than the files.
		if (!(await step("sweep", () => this.sweep()))) await step("sweep-paused", () => this.refreshPaused());
		await step("retryFinalizers", () => this.retryFinalizers());
		await step("reconcile", () => this.reconcile());
		await this.dispatch();
	}

	private applyPersonas(): void {
		for (const [id, p] of this.personas.personas) {
			this.queue.setRate(id, p.runsPerHour);
			this.house.ensurePersona(id);
			const warned = p.warnings.join("\n");
			if (this.loggedWarnings.get(id) === warned) continue;
			this.loggedWarnings.set(id, warned);
			for (const w of p.warnings) this.log(`WARN persona ${id}: ${w}`);
		}
		for (const [id, error] of this.personas.errors) {
			if (this.noticedErrors.get(id) === error) continue;
			this.noticedErrors.set(id, error);
			this.log(`WARN persona ${id}: ${error}`);
			this.notice(`${id} has an error in persona.md: ${error}. It does not run until the file loads; its messages wait.`, `load-${id}-${hashText(error)}`, id);
		}
		this.noticeMissingTools();
	}

	/** A notice for each persona that names a tool nothing gives (it loads, and the tool is not offered), at the start and at every reload. Once per text. */
	private noticeMissingTools(): void {
		const known = new Set<string>([...CORE_OPT_INS, ...this.plugins.catalog.keys()]);
		for (const [id, p] of this.personas.personas) {
			const missing = p.tools.filter((t) => !known.has(t));
			if (!missing.length) continue;
			const one = missing.length === 1;
			this.notice(`${this.displayName(id)} names ${missing.join(", ")} in its tools. There is no tool of that name, so ${one ? "it is" : "they are"} not offered: check the spelling, or add its plugin to bots.yaml, or turn ${one ? "it" : "them"} off on its Setup page.`, `tool-missing-${id}-${hashText(missing.join(","))}`, id);
		}
	}

	/**
	 * Once per start: what the plugins give, and each tool a plugin could not install (its name is a core tool's, an MCP server's or an earlier
	 * plugin's). Notices are once per text.
	 */
	private noticePlugins(): void {
		this.log(`EVENT plugins ${this.plugins.report.map((r) => `${r.name}(${r.tools.length} tools)`).join(" ") || "none"}`);
		for (const r of this.plugins.report)
			for (const s of r.skipped) {
				this.log(`WARN plugin ${r.name}: its tool ${s.name} is not installed: ${s.why}`);
				this.notice(`The plugin ${r.name} gives a tool called ${s.name}, which is not installed: ${s.why}. Its other tools work.`, `plugin-skip-${hashText(`${r.name} ${s.name} ${s.why}`)}`);
			}
	}

	/** What the Activity feed calls a tool a change of the Setup page names: the page's own label, a plugin's, or the bare name. */
	toolLabel(tool: string): string {
		if (tool === "runs_on") return RUNS_ON_LABEL;
		if (tool.startsWith("app:")) return `App ${tool.slice(4)}`;
		return (TOOL_INFO as Record<string, { label: string } | undefined>)[tool]?.label ?? this.plugins.catalog.get(tool)?.label ?? tool;
	}

	/** The loaded plugin that adds apps (`apps: true`) and keeps this name for them: its own name, or one that starts with it and a -. */
	appPluginOf(name: string): string | undefined {
		return this.plugins.active.find((a) => a.plugin.apps === true && (name === a.name || name.startsWith(`${a.name}-`)))?.name;
	}

	/** The name of an installed plugin's tool that starts with `<server>_`, or undefined: such a server would take the tool's name. */
	pluginToolOf(server: string): string | undefined {
		return [...this.plugins.catalog.keys()].find((n) => n.startsWith(`${server}_`) || n.startsWith(toolName(server, "")));
	}

	/** How persona.md's bots.mcp names are checked: against the MCP config read at startup. */
	private mcpCheck(): McpCheck {
		const c = this.mcp.config;
		return { ...(c.error ? { unreadable: c.error } : { servers: serverNames(c) }), connections: this.broker.config, catalog: this.plugins.catalog, core: this.plugins.core, notHere: (tool) => hostUnavailable(tool, this.host), ...(this.config.models.length ? { models: new Set(this.config.models.map((m) => m.name)) } : {}) };
	}

	/**
	 * loadAll with a cache by persona.md's stat, so a sweep every 2 s does not parse every file again. The cache is kept only
	 * while what the check reads is the same: the MCP config, the connections, the plugins' catalog and the config, by object
	 * and by the names in them.
	 */
	private loadPersonas(): Loaded {
		const c = this.mcp.config;
		const b = this.broker.config;
		const refs = [c, b, this.plugins.catalog, this.plugins.core, this.config];
		const names = JSON.stringify([c.error ?? null, c.error ? [] : [...(serverNames(c) ?? [])], b.error ?? null, [...b.connections].map(([n, d]) => [n, d.type, d.type === "api" ? Object.keys(d.operations) : null]), [...b.invalid], [...this.plugins.catalog.keys()]]);
		if (!this.loadCache || this.loadCache.names !== names || this.loadCache.refs.some((r, i) => r !== refs[i])) this.loadCache = { refs, names, cache: new Map() };
		return loadAll(this.house.root, this.mcpCheck(), this.config, this.loadCache.cache);
	}

	/** The cron expressions a persona runs on, for the plugins (PluginPersona.schedules): persona.md's, then its own repeating entries. */
	private schedulesOf(id: string, fromFile: readonly string[]): string[] {
		let own: string[] = [];
		try {
			own = loadOwn(this.house.personaDir(id), this.now()).entries.flatMap((e) => (e.kind === "cron" ? [e.cron] : []));
		} catch {}
		return [...fromFile, ...own];
	}

	/** Reloads personas and turns inboxes into queue triggers, as the retired Rust daemon's sweep did. */
	sweep(): void {
		const loaded = this.loadPersonas();
		const gone = [...this.personas.personas.keys()].filter((id) => !loaded.personas.has(id));
		const vanished = [...this.personas.personas.keys(), ...this.personas.errors.keys()].filter((id) => !loaded.personas.has(id) && !loaded.errors.has(id));
		const changed =
			gone.length > 0 ||
			vanished.length > 0 ||
			[...loaded.personas].some(([id, p]) => this.personas.personas.get(id)?.hash !== p.hash) ||
			JSON.stringify([...loaded.errors]) !== JSON.stringify([...this.personas.errors]);
		this.personas = loaded;
		if (changed) {
			// Only a persona whose directory went loses its pending entry, rate and run window; one that fails to load keeps them.
			for (const id of vanished) this.queue.forget(id);
			// A persona that only fails to load is still there; forget what the owner was told only when its directory went.
			for (const id of vanished) forgetNoticed(this.house.runsDir(), id);
			// Nor does a held start, its failure streak or its busy mark outlive the persona.
			for (const id of vanished) {
				this.held.delete(id);
				this.startFails.delete(id);
				this.busy.delete(id);
			}
			for (const id of [...this.noticedErrors.keys()]) if (!loaded.errors.has(id)) this.noticedErrors.delete(id);
			this.applyPersonas();
			this.bus.emitBots("personas.changed", null, null, {});
		}
		// Admin hears of a persona.md changed outside bots (src/persona-edits.ts); a failure here must not stop the sweep.
		try {
			for (const e of checkPersonaEdits(this.house.root, this.now())) {
				const at = this.house.personaDir(ADMIN);
				this.tell(ADMIN, editNotice(e.id, e.kind), `edited-${e.id}-${ulid(this.now())}`);
				this.log(`EVENT persona-edited ${e.id} ${e.kind}${fs.existsSync(at) ? "" : " (no admin to tell)"}`);
			}
		} catch (err) {
			this.log(`ERROR persona edit check: ${(err as Error).message}`);
		}
		// A schedule pass that fails (a job, a fire that cannot be written) must not stop the inboxes, workers and builds from being read.
		try {
			this.schedulePass(this.now());
		} catch (err) {
			this.log(`ERROR schedule pass: ${(err as Error).stack ?? err}`);
		}
		// Before the inboxes are read, so a task dispatched now is seen in this sweep. A bad task file must not stop the sweep.
		try {
			// Off (the tasks plugin not loaded), nothing is dispatched; the task files stay as they are.
			this.houses.sweep((p) => this.queue.isRunning(p));
		} catch (err) {
			this.log(`ERROR task board: ${(err as Error).message}`);
		}
		this.refreshPaused();
		// A paused persona that is gone loses its pause, so one made again under its id does not start out paused.
		this.forgetPause(Object.keys(this.ownerPause.personas).filter((id) => !this.house.isPersona(id)));
		this.forgetMute();
		// A hold that has run out says nothing more (isHeld drops it when it looks; a worker's key may never be looked at again).
		for (const [k, until] of this.held) if (until <= this.now()) this.held.delete(k);
		const inboxes = new Set<string>();
		for (const who of [...loaded.personas.keys(), this.house.owner.id]) {
			const { messages } = this.house.scan(who);
			for (const m of messages) {
				inboxes.add(m.meta.id);
				if (this.seen.has(m.meta.id)) continue;
				this.seen.add(m.meta.id);
				this.bus.emitBots("message.created", who, null, { id: m.meta.id, from: m.meta.from, to: m.meta.to, thread: m.meta.thread, kind: m.meta.kind ?? null, ...(m.meta.run ? { run: m.meta.run } : {}) });
			}
			if (who === this.house.owner.id || !messages.length) continue;
			// Paused by the owner: every message waits in the inbox, his own too, and runs when he resumes.
			if (this.isHeld(who) || this.queue.isRunning(who) || this.ownerHeld(who)) continue;
			// An entry already waiting keeps its place; an approval result that came in behind it still raises it.
			if (this.queue.isPending(who)) {
				// The owner's own message raises it too: an entry a spend cap holds stays queued, and must not hold the owner's message with it.
				if (messages.some((m) => m.meta.from === this.house.owner.id)) this.queue.push(who, "alex", this.now());
				else if (messages.some((m) => ownerActed(m, this.house.owner.id) && this.houses.current(m))) this.queue.push(who, "message", this.now(), "alex");
				continue;
			}
			// A weekly review's fire is a run of its own (outside the rate), never part of a message batch.
			if (messages.some(isReflectFire)) this.queue.push(who, "reflect", this.now());
			// A task's message the board has moved past raises nothing and goes to done/ (start1 checks again at its scan).
			const stale = messages.filter((m) => !this.houses.current(m));
			for (const m of stale) {
				this.log(`EVENT task-stale ${m.meta.id} to done`);
				this.house.moveToDone(m);
			}
			const rest = messages.filter((m) => !isReflectFire(m) && !stale.includes(m));
			if (!rest.length) continue;
			const fromAlex = rest.some((m) => m.meta.from === this.house.owner.id);
			const onlySchedule = rest.every((m) => m.meta.kind === "schedule" || isJobOutput(m));
			// Paused: what the owner sent or already answered still starts a run; the rest stays in the inbox.
			if (this.paused.has(who) && !fromAlex && !rest.some((m) => ownerActed(m, this.house.owner.id))) continue;
			// Muted after its failures: only what is the owner's own starts a run; the rest stays in the inbox.
			if (this.isMuted(who) && !rest.some((m) => this.ownersMessage(m))) continue;
			this.queue.push(who, fromAlex ? "alex" : onlySchedule ? "cron" : "message", this.now(), !fromAlex && rest.some((m) => ownerActed(m, this.house.owner.id)) ? "alex" : undefined);
		}
		// What left the inboxes is not seen again (a file in done/ is never scanned as new), so the set holds only what is still in one.
		for (const id of this.seen) if (!inboxes.has(id)) this.seen.delete(id);
		// Worker requests without a record are queued (or running); files are the truth.
		for (const r of readRequests(this.house)) {
			const key = workerKey(r.id);
			if (this.isHeld(key) || this.queue.isPending(key) || this.queue.isRunning(key)) continue;
			// A paused persona's worker waits with it, its request on file.
			if (this.ownerPause.house || Object.hasOwn(this.ownerPause.personas, r.from)) continue;
			if (findRecord(this.house, r.id, r.created)) {
				removeRequest(this.house, r.id);
				continue;
			}
			this.queue.push(key, "worker", Date.parse(r.created) || this.now(), r.priority ?? "message");
		}
		// Builds, one at a time house-wide: the oldest queued one, or one a restart cut off (it resumes or fails).
		const waiting = [...this.queue.running, ...this.queue.pending.keys()].some((k) => buildId(k) !== undefined);
		if (!waiting) {
			// One given up after its takes threw is passed over, so it does not stand before every build after it.
			const next = readBuilds(this.house, this.buildCache)
				// A paused persona's build waits with it and does not stand before the others'.
				.filter((b) => (b.state === "queued" || b.state === "running") && !this.buildsGivenUp.has(b.id) && !(this.ownerPause.house || Object.hasOwn(this.ownerPause.personas, b.persona)))
				.sort((a, b) => (a.id < b.id ? -1 : 1))[0];
			// One whose persona has lost the tool since it asked fails here, and the next is looked at on the following pass.
			if (next && next.state === "queued" && this.refuseBuild(next)) {
				this.kick();
			} else if (next && !this.isHeld(buildKey(next.id))) this.queue.push(buildKey(next.id), "build", Date.parse(next.created) || this.now(), next.priority ?? "message");
		}
	}

	/**
	 * Writes the schedule fires due since the last pass into the inboxes: each persona's own (schedule.json) and the owner's
	 * (persona.md). A fire whose id is in the inbox or done/ is not written again, and a recurring schedule with an
	 * unhandled fire waits for it to be handled. At startup the window reaches CATCH_UP_MS back.
	 */
	private schedulePass(now: number): void {
		// The window moves on for everyone but a persona whose own pass failed: that one keeps its start (its fires are
		// de-duplicated by id, so a retry is safe), never further back than a startup reaches. The others, the jobs and the
		// reviews must not see a slot twice: a slot they skipped on purpose left no record to stop a second look.
		const base = Math.max(this.scheduleChecked, now - CATCH_UP_MS);
		for (const id of this.scheduleRetry.keys()) if (!this.personas.personas.has(id)) this.scheduleRetry.delete(id);
		const all = new Map<string, Own>();
		for (const [id, p] of this.personas.personas) {
			// Never back past the end of an owner's pause: what fell inside it was skipped, and a restart must not write it now.
			const since = Math.max(this.scheduleRetry.get(id) ?? base, now - CATCH_UP_MS, resumedAt(this.ownerPause, id) ?? -Infinity);
			const held = pausedSince(this.ownerPause, id) !== undefined || this.isMuted(id);
			const heldWhy = this.isMuted(id) && pausedSince(this.ownerPause, id) === undefined ? "muted" : "paused";
			// One persona's failure must not drop the others' fires.
			try {
				const own = loadOwn(this.house.personaDir(id), now);
				const fires = due(own, since, now);
				const alex = alexDue(p.schedule, since, now);
				const waiting = new Set<string>();
				let alexWaiting = false;
				if (alex.length || fires.some((f) => !f.once))
					for (const m of this.house.scan(id).messages) {
						if (m.meta.schedule) waiting.add(m.meta.schedule);
						if (m.meta.id.startsWith(`cron-${id}-`)) alexWaiting = true;
					}
				for (const f of fires) {
					if (this.house.exists(id, fireId(f)) || (!f.once && waiting.has(f.id))) continue;
					// Paused by the owner: the fire is skipped, not saved up for the resume.
					if (held) {
						this.log(`EVENT schedule-skip ${id} ${fireId(f)}: ${heldWhy}`);
						continue;
					}
					const m = writeFire(this.house, id, f);
					this.log(`EVENT schedule-fire ${id} ${m.id}`);
				}
				if (!alexWaiting)
					for (const a of alex) {
						if (this.house.exists(id, alexFireId(id, a.due))) continue;
						if (held) {
							this.log(`EVENT schedule-skip ${id} ${alexFireId(id, a.due)}: ${heldWhy}`);
							continue;
						}
						const m = writeAlexFire(this.house, id, a.expr, a.due, now);
						this.log(`EVENT cron-fire ${id} ${m.id}`);
					}
				all.set(id, own);
				this.scheduleRetry.delete(id);
			} catch (err) {
				this.scheduleRetry.set(id, since);
				// Its schedule as last read stays, so the page does not see it vanish and come back.
				const old = this.own.get(id);
				if (old) all.set(id, old);
				this.log(`ERROR schedule ${id}: ${(err as Error).message}`);
			}
		}
		const since = base;
		// Before the jobs and the reviews: if one of them throws, its slot is lost, not looked at again (a slot skipped on purpose left no record to stop a second look).
		this.scheduleChecked = now;
		// A paused persona's jobs are skipped like its schedule fires (docs/runs.md, Pause).
		this.jobs.pass(this.personas.personas.values(), since, now, { held: (id) => pausedSince(this.ownerPause, id) !== undefined || this.isMuted(id), resumed: (id) => resumedAt(this.ownerPause, id) });
		// The weekly reviews: reflect_at, then each persona 10 minutes after the one before (id order). Outside the rate.
		const weekly = [...this.personas.personas.values()].filter((p) => p.reflect === "weekly").map((p) => p.id);
		for (const r of reflectDue(this.config.reflectAt, weekly, since, now)) {
			if (this.house.exists(r.persona, reflectFireId(r.persona, r.due)) || firedRecently(this.house, r.persona, now)) continue;
			if (pausedSince(this.ownerPause, r.persona) !== undefined || this.isMuted(r.persona) || (resumedAt(this.ownerPause, r.persona) ?? -Infinity) >= r.due) {
				this.log(`EVENT schedule-skip ${r.persona} ${reflectFireId(r.persona, r.due)}: ${this.isMuted(r.persona) ? "muted" : "paused"}`);
				continue;
			}
			const m = writeReflectFire(this.house, r.persona, r.due, now);
			this.log(`EVENT reflect-fire ${r.persona} ${m.id}`);
		}
		noticeNewSchedules(this.house.runsDir(), all, (text, nid, about) => this.notice(text, nid, about));
		for (const [id, own] of all) {
			const old = this.own.get(id);
			if (!old || old.raw !== own.raw || old.errors.join("\n") !== own.errors.join("\n")) this.bus.emitBots("schedule.changed", id, null, {});
		}
		this.own = all;
		this.reviewBackstop(now);
	}

	/** Whether a model answers right now, the default or the named one (no probe: it does). */
	private async modelUp(name?: string): Promise<boolean> {
		const other = name !== undefined && name !== this.defaultModel.name;
		const probe = other ? this.opts.probeOther && (() => this.opts.probeOther!(name)) : this.opts.probe;
		if (!probe) return true;
		try {
			return (await probe()) === undefined;
		} catch {
			return false;
		}
	}

	/** The names of the models other than the default that a loaded persona runs on. */
	private otherModelsInUse(): Set<string> {
		const out = new Set<string>();
		for (const p of this.personas.personas.values()) if (p.model !== undefined && this.runModels.has(p.model) && p.model !== this.defaultModel.name) out.add(p.model);
		return out;
	}

	/**
	 * Why the model a queue key would run on does not answer, or undefined when it does (or is the default, which dispatch checks first). A model
	 * not probed yet is down until its first probe, which this asks for.
	 */
	private otherModelDown(key: string): string | undefined {
		if (!this.opts.probeOther || buildId(key) !== undefined) return undefined;
		const m = this.modelOf(this.personaOfKey(key));
		if (m === this.defaultModel) return undefined;
		let o = this.others.get(m.name);
		if (!o) {
			this.others.set(m.name, (o = { state: undefined }));
			void this.probeNow();
		}
		return o.state === true ? undefined : m.name;
	}

	/** Probes each model other than the default that a persona runs on, one after another. A model no persona runs on any more is forgotten. */
	private async probeOthers(): Promise<void> {
		const used = this.otherModelsInUse();
		for (const name of [...this.others.keys()]) if (!used.has(name)) this.others.delete(name);
		if (!this.opts.probeOther) return;
		for (const name of used) {
			const o = this.others.get(name) ?? { state: undefined };
			this.others.set(name, o);
			let why: string | undefined;
			try {
				why = await this.opts.probeOther(name);
			} catch (err) {
				why = (err as Error).message;
			}
			// As for the default: a public model list answers while runs are refused, so a refusal holds (401 until the key changes, 402 for half an hour).
			if (why === undefined && o.refused) {
				if (o.refused.status === 401 && this.modelKeyNow(name) === o.refused.key) why = refusedWhy(401);
				else if (o.refused.status === 402 && this.now() - o.refused.at < PAYMENT_HOLD_MS) why = refusedWhy(402);
				else o.refused = undefined;
			}
			this.setOther(name, o, why);
		}
	}

	/** A model other than the default answers (why undefined) or not: one notice when it goes down and one when it is back, a log line, and a kick. */
	private setOther(name: string, o: OtherModel, why: string | undefined): void {
		const was = o.state;
		o.state = why === undefined ? true : why;
		if (was === o.state) return;
		const who = [...this.personas.personas.values()].filter((p) => p.model === name).map((p) => this.displayName(p.id));
		const them = who.length ? who.join(", ") : "Its bots";
		const wait = who.length === 1 ? "waits" : "wait";
		if (typeof o.state === "string" && typeof was !== "string") {
			o.outage = ulid(this.now());
			this.notice(`The model ${name} ${notReady(o.state) ? "is not ready" : "is unreachable"}: ${escapeControls(o.state)}. ${them} ${wait} until it answers; the other bots run.`, `model-down-${name}-${o.outage}`);
		} else if (o.state === true && o.outage) {
			this.notice(`The model ${name} answers again; ${them} ${who.length === 1 ? "runs" : "run"} again.`, `model-up-${name}-${o.outage}`);
			o.outage = undefined;
		}
		this.log(o.state === true ? `EVENT model ${name} ok` : `WARN model ${name} ${notReady(o.state) ? "not ready" : "unreachable"}: ${why}; its personas wait`);
		this.bus.emitBots("model.changed", null, null, { ok: o.state === true, error: why ?? null, model: name });
		this.kick();
	}

	/**
	 * Probes the model now and schedules the next probe; a change kicks the dispatcher. One probe runs at a time: a call while
	 * one is in flight gets one more right after it (what changed meanwhile is seen), shared by every caller that asked.
	 */
	probeNow(): Promise<void> {
		if (!(this.opts.probe || this.opts.probeOther) || this.closing) return Promise.resolve();
		if (this.probing) {
			this.probeAgain ??= this.probing.then(
				() => this.probeAgainNow(),
				() => this.probeAgainNow(),
			);
			return this.probeAgain;
		}
		clearTimeout(this.probeTimer);
		this.probing = this.probe1().finally(() => (this.probing = undefined));
		return this.probing;
	}

	private probeAgainNow(): Promise<void> {
		this.probeAgain = undefined;
		return this.probeNow();
	}

	private async probe1(): Promise<void> {
		// The other models first: the default's state below decides the cadence, and theirs joins it.
		await this.probeOthers();
		if (!this.opts.probe) {
			clearTimeout(this.probeTimer);
			if (!this.closing) this.probeTimer = setTimeout(() => void this.probeNow().catch((err) => this.log(`ERROR model probe: ${(err as Error).stack ?? err}`)), this.othersDown() ? PROBE_DOWN_MS : PROBE_UP_MS).unref();
			return;
		}
		let why: string | undefined;
		try {
			why = await this.opts.probe!();
		} catch (err) {
			why = (err as Error).message;
		}
		// A public model list answers while every run is refused: a 401 holds until the key changes, a 402 for half an hour.
		if (why === undefined && this.refused) {
			if (this.refused.status === 401 && this.modelKeyNow() === this.refused.key) why = refusedWhy(401);
			else if (this.refused.status === 402 && this.now() - this.refused.at < PAYMENT_HOLD_MS) why = refusedWhy(402);
			else this.refused = undefined;
		}
		const was = this.model;
		this.model = why === undefined ? true : why;
		const refusing = this.refused !== undefined && this.model === refusedWhy(this.refused.status);
		if (typeof this.model === "string" && typeof was !== "string") {
			// An outage a refusal opened stays open until a run succeeds. A different cause that begins after the refusal was lifted (the server
			// unreachable, or a 402 after a 401) is a new outage with its own id, or its notice would be dropped as the old one's.
			if (this.outageRefusal && !(refusing && (this.outageStatus === undefined || this.outageStatus === this.refused!.status))) {
				this.outage = undefined;
				this.outageRefusal = false;
				this.outageStatus = undefined;
			}
		}
		if (refusing) {
			this.outageRefusal = true;
			this.outageStatus ??= this.refused!.status;
		}
		if (typeof this.model === "string" && typeof was !== "string") {
			// One notice per outage, as the daemon sent for opencode; the id is the outage's. An outage a restart left in its file
			// keeps its id, so its notice is not sent twice; the file is written first, so a crash before the notice sends it next start.
			this.outage ??= ulid(this.now());
			this.saveOutage(this.outage);
			if (this.noModel) this.notice("No model is configured yet, so runs wait and nothing is lost. Choose one in Settings, Model, then Apply and restart.", `model-none-${this.outage}`);
			else if (this.refused && this.model === refusedWhy(this.refused.status)) this.notice(this.refused.status === 402 ? "The model's server refused the account (402), so runs wait. Add credit; the next run checks again in 30 minutes." : "The model's server refused the key (401), so runs wait. Fix the key file or the account, then restart bots.", `model-down-${this.outage}`);
			else if (notReady(this.model)) this.notice(`The model is not ready: ${escapeControls(this.model)}. Runs wait until it is.`, `model-down-${this.outage}`);
			else this.notice(`The model is unreachable: ${escapeControls(this.model)}. Runs wait until it answers again.`, `model-down-${this.outage}`);
		} else if (this.model === true && was !== true && this.outage && !this.outageRefusal) {
			// Also on the first probe after a start: the model came back while bots was down, and that outage's notice still waits for this one.
			this.notice("The model answers again; runs start again.", `model-up-${this.outage}`);
			this.outage = undefined;
			this.saveOutage(undefined);
		}
		if (was !== this.model) {
			this.log(this.model === true ? "EVENT model ok" : this.noModel ? `WARN ${why}; runs wait` : typeof this.model === "string" && notReady(this.model) ? `WARN model not ready: ${why}; runs wait` : `WARN model unreachable: ${why}; runs wait`);
			this.bus.emitBots("model.changed", null, null, { ok: this.model === true, error: why ?? null });
			this.kick();
		}
		clearTimeout(this.probeTimer);
		if (!this.closing) this.probeTimer = setTimeout(() => void this.probeNow().catch((err) => this.log(`ERROR model probe: ${(err as Error).stack ?? err}`)), this.model === true && !this.othersDown() ? PROBE_UP_MS : PROBE_DOWN_MS).unref();
	}

	/** Some model other than the default that a persona runs on does not answer now. */
	private othersDown(): boolean {
		return [...this.others.values()].some((o) => o.state !== true);
	}

	/** A run succeeded after an outage that was a refusal: now the owner hears the model answers. */
	private endRefusalOutage(): void {
		if (this.outage) this.notice("The model answers again; runs start again.", `model-up-${this.outage}`);
		this.outage = undefined;
		this.outageRefusal = false;
		this.outageStatus = undefined;
		this.saveOutage(undefined);
	}

	/** Cuts the models' keys (each one now, and any a run here started with) from a text that is saved, told or shown. */
	private scrubKeys(text: string, ...also: (string | undefined)[]): string {
		for (const k of [this.modelKeyNow(), ...[...this.runModels.keys()].map((n) => this.modelKeyNow(n)), ...also, ...this.keysSeen]) text = redact(text, k);
		return text;
	}

	/** The key a run of the default model (or the named one) would send now, read through the runtime's own env. */
	private modelKeyNow(name?: string): string | undefined {
		const s = name === undefined ? this.opts.modelChoice?.settings : this.runModels.get(name)?.settings;
		return s ? modelApiKey(s, this.opts.env) : undefined;
	}

	private outageFile(): string {
		return path.join(this.house.runsDir(), "model-outage.json");
	}

	/** The outage a restart left open: its id, or undefined (no file, or one this code did not write). */
	private readOutage(): string | undefined {
		try {
			const f = JSON.parse(fs.readFileSync(this.outageFile(), "utf8")) as { id?: unknown; refused?: unknown; status?: unknown };
			const id = f.id;
			if (typeof id === "string" && TOKEN.test(id)) {
				this.outageRefusal = f.refused === true;
				this.outageStatus = this.outageRefusal && typeof f.status === "number" ? f.status : undefined;
				return id;
			}
			this.log(`WARN ${this.outageFile()} holds no outage id; ignored`);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.log(`WARN reading ${this.outageFile()}: ${(err as Error).name}; ignored`);
		}
		return undefined;
	}

	/** Keeps the open outage's id (or removes it, once the model is up). A failure only logs: the notices then work as before, from memory. */
	private saveOutage(id: string | undefined): void {
		try {
			if (id) writeAtomic(this.outageFile(), JSON.stringify(this.outageRefusal ? { id, refused: true, ...(this.outageStatus !== undefined ? { status: this.outageStatus } : {}) } : { id }));
			else fs.rmSync(this.outageFile(), { force: true });
		} catch (err) {
			this.log(`WARN ${id ? "writing" : "removing"} ${this.outageFile()}: ${(err as Error).message}`);
		}
	}

	/** Aborts runs past their deadline: marks the RunDoc timedOut first, then aborts without waiting for it. A run still going a grace period after that is given up on. */
	private watch1(): void {
		const now = this.now();
		for (const [key, a] of [...this.active]) {
			if (!a.settled && !a.finalizing && !this.closing && now >= (a.abortedAt ?? a.run.deadline) + (this.opts.abortGraceMs ?? ABORT_GRACE_MS)) {
				this.abandon(key, a, a.abortWhy ?? "timedOut");
				continue;
			}
			if (now < a.run.deadline || a.settled || this.aborting.has(key) || this.aborted.has(a.run.runId) || this.closing) continue;
			this.aborting.add(key);
			void this.abortRun(key, a, "timedOut").finally(() => this.aborting.delete(key));
		}
	}

	/** Marks the run, then aborts it; the finalizer turns the mark into status timeout or stopped. "ended": it was already over. */
	private async abortRun(key: string, a: Active, why: "timedOut" | "stopped"): Promise<"aborted" | "ended" | "failed"> {
		if (this.active.get(key) !== a || this.aborted.has(a.run.runId)) return "ended";
		try {
			// A run that already settled is being finalized: an abort now would cut off an upkeep's compaction.
			if (await this.isOver(a)) {
				a.settled = true;
				return "ended";
			}
			await a.conv.commit(async (tx) => {
				const doc = await tx.doc(RunDoc, a.conv.id);
				if (doc.current?.runId !== a.run.runId) return;
				// One mark at a time, the latest attempt's: a Stop whose abort threw must not turn a later timeout into a stop.
				delete doc.current[why === "stopped" ? "timedOut" : "stopped"];
				doc.current[why] = true;
			}, context);
			this.log(why === "timedOut" ? `EVENT timeout ${a.run.runId} ${key} after ${Math.round(a.timeoutMs / 1000)}s` : `EVENT stop ${a.run.runId} ${key}`);
			// Test hook: die like kill -9 between Stop's mark and its abort; recovery must finish the stop.
			if (why === "stopped" && process.env.BOTS_TEST_EXIT_AFTER_STOP) process.kill(process.pid, "SIGKILL");
			// The run may have ended while the commit ran; a later run on this conversation must not be aborted.
			if (this.active.get(key) !== a || a.settled) return "ended";
			const doc = await this.harness.snapshot(RunDoc, a.conv.id, context);
			if (doc?.current?.runId !== a.run.runId || doc.current.reported) return "ended";
			// From here the grace runs: an abort that never returns (a tool deaf to its signal) is given up on by the watchdog.
			a.abortedAt ??= this.now();
			a.abortWhy = why;
			await a.conv.abort(context);
			// Only an abort that went through counts; one that threw is tried again on the next tick. A run given up on meanwhile is not kept.
			if (this.active.get(key) === a) this.aborted.add(a.run.runId);
			return "aborted";
		} catch (err) {
			if (!this.closing) this.log(`ERROR aborting ${a.run.runId}: ${(err as Error).message}`);
			return "failed";
		}
	}

	/**
	 * Whether the run has ended. The run's submission settling is not enough when the owner steered into it: a steer still
	 * queued at the final answer starts a harness run of its own behind it.
	 */
	private async isOver(a: Active): Promise<boolean> {
		const s = await (await this.harness.submission(a.run.submissionId, context))?.status(context);
		if (s?.status !== "done" && s?.status !== "unanswered") return false;
		if (!(await this.harness.snapshot(RunDoc, a.conv.id, context))?.current?.steers?.length) return true;
		return (await this.harness.snapshot(LiveDoc, a.conv.id, context))?.run === undefined;
	}

	/**
	 * The harness has settled the run's submission; if steers joined it, whatever they started behind it must end too
	 * before this run counts as over, so the deadline and Stop still reach it.
	 */
	private async drainSteers(a: Active): Promise<void> {
		if ((await this.harness.snapshot(RunDoc, a.conv.id, context))?.current?.steers?.length) await a.conv.waitForIdle(context);
	}

	/**
	 * The owner's message to a persona with a run going, delivered into that run. Called right after the message is written,
	 * and the run is looked up before anything is awaited, so it can only be a run that started before this message was
	 * on disk and cannot have it in its batch. The submission and the ledger land in one commit, and the inbox file stays
	 * put until the run is over (foldSteers), so a crash anywhere leaves the message either steered or in the inbox, never
	 * both. A run that ended or changed meanwhile refuses it (false) and it goes to the queue like any other. Upkeep and
	 * reflect are refused: their turn is not his conversation. `trusted` is left alone; a steer never raises a run's trust.
	 */
	async steer(m: Message): Promise<boolean> {
		const a = this.active.get(m.meta.to);
		if (!a || a.settled || this.closing || a.run.triggers.includes("upkeep") || a.run.triggers.includes("reflect")) return false;
		// A run woken by his answer on a surface is untrusted, and a message of his that joined it would be read by an untrusted run: it waits for a run of its own.
		// The same for a run a spoken request woke: its message is a voice model's transcript, and his own text must not join that run.
		if (a.run.origin?.via === "surface" || a.run.origin?.via === "voice") return false;
		const { images, attachments } = await this.attachments([m]);
		const prompt = steerPrompt(this.house.owner, m, attachments.get(m.meta.id) ?? []);
		try {
			const steered = await a.conv.commit(async (tx) => {
				const doc = await tx.doc(RunDoc, a.conv.id);
				if (doc.current?.runId !== a.run.runId || doc.current.reported) return false;
				let submission: SubmissionId;
				try {
					submission = await a.conv.admit(tx, { type: "input", requestId: `steer-${m.meta.id}`, content: images.length ? [{ type: "text", text: prompt }, ...images] : prompt, whenBusy: "steer", whenIdle: "reject", entry: { kind: "bots.steer", data: { run: a.run.runId, message: m.meta.id } } });
				} catch (err) {
					// The run just ended: nothing was written, and the message goes to the queue.
					if (err instanceof ConversationIdle) return false;
					throw err;
				}
				doc.current.steers = [...(doc.current.steers ?? []), { message: m.meta.id, submission }];
				// His newest message is what a reply answers.
				doc.current.replyThreads = { ...doc.current.replyThreads, [m.meta.from]: m.meta.thread };
				return true;
			}, context);
			if (steered) {
				this.log(`EVENT steered ${m.meta.id} into ${a.run.runId}`);
				// A step of this run waiting for his answer on a card stops waiting: the persona reads his message.
				this.browserCards.steered(a.run.runId);
				this.bus.emitBots("run.steered", m.meta.to, a.run.runId, { message: m.meta.id });
			}
			return steered;
		} catch (err) {
			this.log(`ERROR steering ${m.meta.id}: ${(err as Error).message}`);
			return false;
		}
	}

	/** One surface of a persona as the page gets it, or why not. The path is built from the persona id and the surface id, both checked first. */
	surfaceGet(persona: unknown, id: string): { status: number; body: Record<string, unknown> } {
		const bad = this.surfaceArgs(persona, id);
		if (bad) return bad;
		const file = this.surfaceFile(persona as string, id);
		return file ? { status: 200, body: { ...surfaceView(this.house, file, this.now()) } } : { status: 404, body: { error: `no surface ${id}` } };
	}

	/** Every surface still waiting for the owner, newest first: the home page's list, read from the files. */
	surfacesOpen(): Record<string, unknown>[] {
		return openSurfaces(this.house, this.personas.personas.keys(), this.now()).map((v) => ({ id: v.id, persona: v.persona, kind: v.kind, title: v.title, created: v.created, expires: v.expires, message: readSurface(this.house, v.persona, v.id)?.message, origin: v.origin }));
	}

	private surfaceArgs(persona: unknown, id: string): { status: number; body: Record<string, unknown> } | undefined {
		if (!SURFACE_ID.test(id)) return { status: 400, body: { error: "bad surface id" } };
		if (typeof persona !== "string" || !PERSONA.test(persona)) return { status: 400, body: { error: "bad persona id" } };
		return undefined;
	}

	/** The surface file of a persona, only when the message that shows it is the one the file names: nothing else is a surface of the owner's. */
	private surfaceFile(persona: string, id: string): SurfaceFile | undefined {
		const file = readSurface(this.house, persona, id);
		return file && shownBy(this.house, file) ? file : undefined;
	}

	/**
	 * The owner pressed or submitted a surface: one answer, once. Synchronous from the read to the second write, so two presses are told apart
	 * by the file and not by luck. The answer is a message from bots to the persona, kind ui-action; it is not his words and grants nothing,
	 * and the sweep wakes the persona at his priority (limits.ts ownerActed). `body` is {persona, rev, component, values}; nothing else is read.
	 */
	answerSurface(id: string, body: Record<string, unknown>): { status: number; body: Record<string, unknown> } {
		const bad = this.surfaceArgs(body.persona, id);
		if (bad) return bad;
		const persona = body.persona as string;
		const file = this.surfaceFile(persona, id);
		if (!file) return { status: 404, body: { error: `no surface ${id}` } };
		const now = this.now();
		const view = () => ({ ...surfaceView(this.house, file, now) });
		const mid = actionId(id);
		// A crash between the message and the file update: the message is there and the file still open. Finish the file from the message, never from this request.
		const earlier = findMessage(this.house, persona, mid);
		if (file.state === "open" && earlier && isUiAction(earlier)) {
			this.finishAnswer(file, earlier.meta.ui!, valuesFromUi(file, earlier.meta.ui!), earlier.meta.created);
			return { status: 409, body: { error: "answered", surface: { ...surfaceView(this.house, readSurface(this.house, persona, id)!, now) } } };
		}
		const state = surfaceView(this.house, file, now).state;
		if (state === "answered") return { status: 409, body: { error: "answered", surface: view() } };
		if (state === "gone") return { status: 410, body: { error: "gone", surface: view() } };
		if (state === "expired") return { status: 410, body: { error: "expired", surface: view() } };
		if (state === "closed") return { status: 409, body: { error: "closed", surface: view() } };
		if (body.rev !== file.rev) return { status: 409, body: { error: "stale", surface: view() } };
		const checked = checkValues(file, body.component, body.values);
		if ("error" in checked) return { status: 400, body: checked };
		// A saved secret in a typed value is replaced before anything is written, and the label says so.
		const masked: string[] = [];
		const merged: Values = { ...checked.merged };
		for (const [key, v] of Object.entries(merged)) {
			if (typeof v !== "string" || !v) continue;
			let s = v;
			for (const name of this.broker.config.connections.keys()) s = this.broker.redact(name, s);
			if (s !== v) {
				merged[key] = s;
				masked.push(key);
			}
		}
		const at = new Date(now).toISOString();
		const ui = actionRecord(file, checked.component, merged, masked, at);
		const meta = { id: mid, from: "bots", to: persona, thread: file.thread, hop: 0, created: at, kind: "ui-action", ui };
		this.house.write(meta, `${actionBody(ui, this.house.owner)}\n`);
		this.finishAnswer(file, ui, merged, at);
		this.bus.emitBots("message.created", persona, null, { id: mid, from: "bots", to: persona, thread: file.thread, kind: "ui-action" });
		this.markSeen(mid);
		this.log(`EVENT surface-answered ${persona} ${id}`);
		this.kick();
		return { status: 200, body: { ok: true, message: mid, surface: { ...surfaceView(this.house, readSurface(this.house, persona, id)!, now) } } };
	}

	/**
	 * A request the owner spoke, passed on by the voice model: one message from bots to the persona, kind voice (src/voice-ask.ts). Like an answer on a surface it is
	 * never his words and grants nothing, and the sweep wakes the persona at his priority. `thread` continues an earlier request's thread; none starts a new one.
	 * `session` names the voice session, and `tainted` and `browsed` say that a reply the session spoke earlier came from a run that read outside text or browsed.
	 * A saved secret in the request is replaced before anything is written.
	 */
	voiceAsk(persona: string, asked: string, opts: { session: string; thread?: string; tainted?: boolean; browsed?: boolean; agent?: string }): { ok: true; id: string; thread: string } | { ok: false; error: string } {
		if (this.closing) return { ok: false, error: "bots is shutting down" };
		if (!this.house.isPersona(persona)) return { ok: false, error: `${persona} is not a persona of this house` };
		const loadError = this.personas.errors.get(persona);
		if (loadError !== undefined) return { ok: false, error: `${persona} has an error in persona.md: ${loadError}` };
		if (!TOKEN.test(opts.session) || (opts.thread !== undefined && !TOKEN.test(opts.thread))) return { ok: false, error: "bad session or thread id" };
		if (opts.agent !== undefined && !AGENT_NAME.test(opts.agent)) return { ok: false, error: "bad agent name" };
		let text = opts.agent ? cleanAgentAsked(asked) : cleanAsked(asked);
		for (const name of this.broker.config.connections.keys()) text = this.broker.redact(name, text);
		if (!text) return { ok: false, error: "the request is empty" };
		const id = ulid(this.now());
		const at = new Date(this.now()).toISOString();
		const voice: VoiceMeta = { session: opts.session, asked: text, ...(opts.tainted || opts.browsed ? { tainted: true as const } : {}), ...(opts.browsed ? { browsed: true as const } : {}), ...(opts.agent ? { agent: opts.agent } : {}) };
		const thread = opts.thread ?? id;
		this.house.write({ id, from: "bots", to: persona, thread, hop: 0, created: at, kind: "voice", voice }, voiceBody(text, this.house.owner, opts.agent));
		this.bus.emitBots("message.created", persona, null, { id, from: "bots", to: persona, thread, kind: "voice" });
		this.markSeen(id);
		this.log(opts.agent ? `EVENT agent-asked ${persona} ${id} by ${opts.agent}` : `EVENT voice-asked ${persona} ${id}`);
		this.kick();
		return { ok: true, id, thread };
	}

	/** Every persona with its face as the page draws it (faceOf in web/lib/status.ts): a broken persona.md, a card waiting on the owner, a run, unread news, a pause, else idle. */
	async personaFaces(): Promise<PluginPersonaState[]> {
		const unread = this.unreadAll();
		const cards = (await this.approvals()) as { persona?: unknown; kind?: unknown; state?: unknown }[];
		// A browser card already sent waits for a persona, not the owner (needsApproval in web/lib/status.ts).
		const waits = new Set(cards.filter((a) => !(a.kind === "browser" && a.state !== "waiting" && a.state !== "later")).map((a) => a.persona));
		const out: PluginPersonaState[] = [];
		for (const p of this.personas.personas.values()) {
			const face = this.personas.errors.has(p.id) ? "failed" : waits.has(p.id) ? "waiting" : this.queue.isRunning(p.id) ? "working" : (unread[p.id] ?? 0) > 0 ? "unread" : this.pausedUntil(p.id) ? "asleep" : "idle";
			out.push({ id: p.id, name: this.displayName(p.id), face });
		}
		for (const id of this.personas.errors.keys()) if (!out.some((p) => p.id === id)) out.push({ id, name: this.displayName(id), face: "failed" });
		return out;
	}

	/** What a plugin's service gets of the house (src/plugin-api.ts ServiceEnv): its tools' env, its parsed config, events, reads and the one write, a relayed request. */
	serviceEnv(config: unknown): Omit<ServiceEnv, "holdsToken"> {
		return {
			...pluginEnv(this.house, this.log, this.now, this.host),
			config,
			port: this.config.port,
			subscribe: (fn: Parameters<ServiceEnv["subscribe"]>[0]) => this.bus.subscribe((e) => fn({ type: e.type, persona: e.persona, run: e.run, data: e.data })),
			message: (box: string, id: string) => {
				if (box !== this.house.owner.id && !this.house.isPersona(box)) return undefined;
				const m = findMessage(this.house, box, id);
				return m ? pluginMessage(m) : undefined;
			},
			messages: (box: string) => (box === this.house.owner.id || this.house.isPersona(box) ? this.house.scan(box).messages.map(pluginMessage) : []),
			name: (id: string) => this.displayName(id),
			personaProblem: (id: string) => (!this.house.isPersona(id) ? ("missing" as const) : this.personas.errors.has(id) ? ("broken" as const) : undefined),
			personas: () => this.personaFaces(),
			relay: (persona: string, request: string, o: Parameters<ServiceEnv["relay"]>[2]) => this.voiceAsk(persona, request, o),
		};
	}

	/** Writes the surface as answered and tells the pages. */
	private finishAnswer(file: SurfaceFile, ui: UiMeta, values: Values, at: string): void {
		const done = answered(file, ui, values, at);
		writeSurface(this.house, done);
		this.bus.emitBots("surface.changed", file.persona, null, { id: file.id, rev: done.rev, state: "answered" });
	}

	/** The title of the surface a run was woken by his answer on, or undefined: the failure notice names it (the message is in done/ by then). */
	private answeredTitle(key: string, run: { origin?: { via?: string }; messages: string[] }): string | { spoken: string; agent?: string } | undefined {
		if (run.origin?.via === "voice") {
			const v = this.house.readDone(key, run.messages).find(isVoice)?.meta.voice;
			return v === undefined ? undefined : { spoken: v.asked, ...(v.agent ? { agent: v.agent } : {}) };
		}
		if (run.origin?.via !== "surface") return undefined;
		return this.house.readDone(key, run.messages).find(isUiAction)?.meta.ui?.title;
	}

	/** The owner stops a persona's run or a worker. Builds run outside `active` and cannot be stopped this way. */
	async stopRun(runId: string): Promise<{ status: number; body: unknown }> {
		const found = [...this.active].find(([, x]) => x.run.runId === runId);
		if (!found || found[1].settled || found[1].finalizing || this.closing) return { status: 409, body: { error: "there is nothing to stop" } };
		const [key, a] = found;
		// Aborted, and still going: a tool in it ignores the abort. A Stop a little later gives up on it, so its slot is free.
		if (a.abortedAt !== undefined) {
			if (this.now() - a.abortedAt < STOP_AGAIN_MS) return { status: 409, body: { error: "this run is already being stopped" } };
			this.abandon(key, a, "stopped");
			return { status: 202, body: { ok: true, stopping: false, abandoned: true } };
		}
		if (this.aborting.has(key)) return { status: 409, body: { error: "this run is already being stopped" } };
		this.aborting.add(key);
		const abort = this.abortRun(key, a, "stopped").finally(() => this.aborting.delete(key));
		// The abort returns once the run is idle; a tool slow to answer it must not hold the request open. The mark is down by then.
		let wait: NodeJS.Timeout | undefined;
		const slow = new Promise<"slow">((r) => (wait = setTimeout(() => r("slow"), this.opts.stopWaitMs ?? 5000)));
		try {
			const first = await Promise.race([abort, slow]);
			if (first === "slow" && a.abortedAt !== undefined) return { status: 202, body: { ok: true, stopping: true } };
			const out = first === "slow" ? await abort : first;
			if (out === "aborted") return { status: 202, body: { ok: true, stopping: true } };
			return out === "failed" ? { status: 500, body: { error: "the run could not be stopped; try again" } } : { status: 409, body: { error: "there is nothing to stop" } };
		} finally {
			clearTimeout(wait);
		}
	}

	/** Which personas are paused, from the pending rate cards: the files are the truth. */
	private refreshPaused(): void {
		this.paused = new Map(readPendingLimits(this.house).filter((c): c is RateCard => c.kind === "rate").map((c) => [c.persona, c]));
	}

	/**
	 * Whether the owner's pause holds a queue key: anything while the whole house is paused, else a persona he paused, its
	 * workers and its builds. A held key starts nothing; what woke it stays in its files (inbox, requests, builds, cards).
	 */
	ownerHeld(key: string): boolean {
		if (this.ownerPause.house) return true;
		const held = this.ownerPause.personas;
		if (!Object.keys(held).length) return false;
		if (workerId(key) !== undefined) {
			const parent = this.workerInfo(key)?.worker.parent;
			return parent !== undefined && Object.hasOwn(held, parent);
		}
		if (buildId(key) !== undefined) {
			const persona = this.buildInfo(key)?.build.persona;
			return persona !== undefined && Object.hasOwn(held, persona);
		}
		return Object.hasOwn(held, key);
	}

	/** The owner's own pause of a persona, as a time, or null; the house's is `housePaused`. */
	ownerPausedSince(id: string): string | null {
		return Object.hasOwn(this.ownerPause.personas, id) ? this.ownerPause.personas[id] : null;
	}
	housePaused(): string | null {
		return this.ownerPause.house ?? null;
	}

	// ---- the failure mute (src/failure-mute.ts) ----

	isMuted(id: string): boolean {
		return Object.hasOwn(this.mute.muted, id);
	}
	/** A persona's mute as the page shows it, or null. */
	mutedView(id: string): { at: string; runs: string[] } | null {
		return Object.hasOwn(this.mute.muted, id) ? this.mute.muted[id] : null;
	}
	/** What a muted persona still takes: the owner's own message, or what he did (a card's outcome, his answer on a surface, his spoken request), never an agent's request. */
	private ownersMessage(m: Message): boolean {
		return m.meta.from === this.house.owner.id || (ownerActed(m, this.house.owner.id) && !m.meta.voice?.agent);
	}

	/** A persona's own run failed: counted, and at MUTE_FAILURES in an hour the persona is muted, the file first, then one notice. */
	private noteFailed(key: string, run: string, now: number): void {
		try {
			const out = noteFailure(this.mute, key, run, now);
			if (out.state === this.mute) return;
			writeMute(this.house, out.state);
			this.mute = out.state;
			if (!out.muted) return;
			const m = this.mute.muted[key];
			this.log(`EVENT muted ${key}: ${m.runs.length} failed runs in an hour (${m.runs.join(", ")})`);
			this.notice(muteNotice(key, this.displayName), muteNoticeId(key, m), key);
			this.bus.emitBots("personas.changed", null, null, {});
		} catch (err) {
			this.log(`ERROR counting the failure of ${run} toward ${key}'s mute: ${(err as Error).message}`);
		}
	}

	/** The owner unmutes a persona: what waited in its inbox starts from the next sweep. Owner routes only. */
	unmutePersona(id: string): { status: number; body: unknown } {
		if (!this.isMuted(id)) return { status: 200, body: { ok: true, unmuted: id, was_muted: false } };
		const next = unmute(this.mute, id);
		writeMute(this.house, next);
		this.mute = next;
		this.log(`EVENT unmuted ${id}`);
		this.bus.emitBots("personas.changed", null, null, {});
		this.kick();
		return { status: 200, body: { ok: true, unmuted: id, was_muted: true } };
	}

	private forgetMute(): void {
		const next = forgetMuted(this.mute, (id) => this.house.isPersona(id));
		if (!next) return;
		try {
			writeMute(this.house, next);
			this.mute = next;
		} catch (err) {
			this.log(`WARN forgetting a mute: ${(err as Error).message}`);
		}
	}

	/**
	 * The owner pauses one persona, or the whole house (`persona` undefined): written first, so a crash leaves it paused, then
	 * each run it holds is stopped by Stop's path. Builds cannot be stopped and finish; nothing new starts. Owner routes only.
	 */
	async pause(persona?: string): Promise<{ status: number; body: unknown }> {
		if (persona !== undefined && !this.house.isPersona(persona)) return { status: 404, body: { error: `no persona ${persona}` } };
		const now = this.now();
		const at = localIso(now);
		const p = this.ownerPause;
		const already = persona === undefined ? !!p.house : Object.hasOwn(p.personas, persona);
		if (!already) {
			const next: OwnerPause = persona === undefined ? { ...p, house: at } : { ...p, personas: { ...p.personas, [persona]: at } };
			writePause(this.house, next, now);
			this.ownerPause = next;
			this.log(`EVENT owner-pause ${persona ?? "all"}`);
			this.bus.emitBots("personas.changed", null, null, {});
		}
		// Each run going that the pause now holds is stopped, as the owner's Stop would; a pause pressed again stops what still runs.
		const stopped: string[] = [];
		for (const [key, a] of [...this.active]) {
			if (!this.ownerHeld(key) || a.settled || a.finalizing) continue;
			const out = await this.stopRun(a.run.runId);
			if (out.status === 202) stopped.push(a.run.runId);
		}
		return { status: 200, body: { ok: true, paused: persona ?? "all", since: persona === undefined ? this.ownerPause.house : this.ownerPause.personas[persona], stopped } };
	}

	/** The owner resumes a persona, or the whole house: what waited in the files starts as usual from the next sweep. */
	resume(persona?: string): { status: number; body: unknown } {
		const p = this.ownerPause;
		const was = persona === undefined ? p.house : Object.hasOwn(p.personas, persona) ? p.personas[persona] : undefined;
		if (was === undefined) return { status: 200, body: { ok: true, resumed: persona ?? "all", was_paused: false } };
		const now = this.now();
		const personas = { ...p.personas };
		if (persona !== undefined) delete personas[persona];
		const next: OwnerPause = { personas, resumed: { ...p.resumed, [persona ?? ALL]: localIso(now) }, ...(persona !== undefined && p.house ? { house: p.house } : {}) };
		writePause(this.house, next, now);
		this.ownerPause = next;
		this.log(`EVENT owner-resume ${persona ?? "all"}`);
		this.bus.emitBots("personas.changed", null, null, {});
		this.kick();
		return { status: 200, body: { ok: true, resumed: persona ?? "all", was_paused: true } };
	}

	/** A persona that is gone loses its pause, so one made again under the same id is not born paused. */
	private forgetPause(ids: string[]): void {
		const p = this.ownerPause;
		const gone = ids.filter((id) => Object.hasOwn(p.personas, id));
		if (!gone.length) return;
		const personas = Object.fromEntries(Object.entries(p.personas).filter(([id]) => !gone.includes(id)));
		const next = { ...p, personas };
		try {
			writePause(this.house, next, this.now());
			this.ownerPause = next;
		} catch (err) {
			this.log(`WARN forgetting the pause of ${gone.join(", ")}: ${(err as Error).message}`);
		}
	}

	/** When a persona's pause ends, or null when it is not paused. */
	pausedUntil(key: string): string | null {
		return this.paused.get(key)?.until ?? null;
	}

	/** Persona → its messages and notices alex has not seen: what is still in alex/inbox. */
	unreadAll(): Record<string, number> {
		return unreadCounts(this.house, this.personas.personas.keys());
	}

	/** The owner opened the conversation: its messages and notices move to done/, and other open pages hear of it. */
	markRead(id: string): number {
		const n = markPersonaRead(this.house, id);
		if (n) this.bus.emitBots("messages.read", id, null, { count: n });
		return n;
	}

	// ---- spend caps (src/spend.ts) ----

	/** The caps as they stand: bots.yaml's for the house, persona.md's for each persona. */
	spendCaps(): Caps {
		return { daily: this.config.dailyTokens, monthly: this.config.monthlyTokens, persona: (id) => this.personas.personas.get(id)?.dailyTokens };
	}

	/** One model call's use: charged to its persona (named by chargeTo, or found by the session the Harness named), then a reached cap is told. */
	private charge(use: Use, who: { persona?: string; session?: string }): void {
		const add = (persona: string | undefined) => {
			this.spend.add(persona, use);
			const r = this.spend.reached(this.spendCaps(), persona);
			if (r) this.tellReached(r);
			// A reached house cap can hide a persona's own: both are told.
			if (r?.scope === "house" && persona) {
				const own = this.spend.reached({ persona: this.spendCaps().persona }, persona);
				if (own) this.tellReached(own);
			}
		};
		if (who.persona !== undefined || who.session === undefined) return add(who.persona);
		this.ownerOfSession(who.session).then(add, (err) => {
			this.log(`WARN spend: the session of a model call could not be read: ${(err as Error).message}`);
			add(undefined);
		});
	}

	/** The one notice of a reached cap (its id is the day's, or the month's). */
	private tellReached(r: Reached): void {
		const id = reachedNoticeId(r, this.now());
		if (this.house.exists(this.house.owner.id, id)) return;
		this.log(`EVENT spend cap reached: ${r.scope === "persona" ? r.persona : "house"} ${r.period} ${r.used}/${r.cap} tokens`);
		this.notice(reachedNotice(r, this.displayName), id, r.persona);
		this.bus.emitBots("personas.changed", null, null, {});
	}

	/** The persona a provider session belongs to: a persona's conversation, or a worker's (charged to the persona that spawned it). */
	private async ownerOfSession(session: string): Promise<string | undefined> {
		const known = this.sessionOwners.get(session);
		if (known !== undefined || !this.harness) return known;
		const idx = await this.harness.snapshot(IndexDoc, context);
		const learn = async (conv: ConversationId, persona: () => Promise<string | undefined>) => {
			if (this.sessionsLearned.has(conv)) return;
			const sid = (await this.harness.snapshot(ProviderDoc, conv, context))?.sessionId;
			const who = await persona();
			if (sid && who) this.sessionOwners.set(sid, who);
			this.sessionsLearned.add(conv);
		};
		for (const [p, entries] of Object.entries(idx?.personas ?? {})) for (const e of entries) await learn(e.conv, async () => p);
		for (const conv of Object.values(idx?.workers ?? {})) await learn(conv, async () => (await this.harness.snapshot(ConvDoc, conv, context))?.parent);
		return this.sessionOwners.get(session);
	}

	/** The persona whose caps a queue key's work counts against: the persona, a worker's parent, a build's asker. */
	private spendPersona(key: string): string | undefined {
		const w = workerId(key);
		if (w !== undefined) return readRequest(this.house, w)?.from;
		const b = buildId(key);
		if (b !== undefined) return readBuild(this.house, b)?.persona;
		return key;
	}

	/**
	 * Whether the entry is the owner's own work, which a reached cap never holds: a message the owner sent, Run now, a feedback, a goal set,
	 * an upkeep's save turn, a Continue the owner pressed, a worker or build an owner's run asked for, or a message batch with an answer of
	 * the owner's in it (a card's outcome, a surface, a spoken request). A request an agent passed on over MCP is not the owner's.
	 */
	private ownersOwn(key: string, entry: Pending): boolean {
		const t = entry.triggers;
		if (t.includes("alex") || t.includes("manual") || t.includes("upkeep")) return true;
		if (workerId(key) !== undefined || buildId(key) !== undefined) return entry.priority === "alex";
		if (t.includes("continue") && entry.priority === "alex") {
			const card = readPendingLimits(this.house).find((c): c is ContinueCard => c.kind === "continue" && c.persona === key && !!c.approved_at);
			if (!card?.goal) return true;
		}
		if (entry.priority !== "alex") return false;
		return this.house.scan(key).messages.some((m) => m.meta.from === this.house.owner.id || (ownerActed(m, this.house.owner.id) && !m.meta.voice?.agent));
	}

	/** The cap that holds this entry back, when one is reached and the work is not the owner's own. */
	private spendHold(key: string, entry: Pending): Reached | undefined {
		const r = this.spend.reached(this.spendCaps(), this.spendPersona(key));
		if (!r || this.ownersOwn(key, entry)) return undefined;
		return r;
	}

	/** A persona hit its rate: one card, one log line and at most one notice a day. Its messages stay in the inbox. */
	private pauseForRate(key: string): void {
		if (this.paused.has(key)) return;
		const now = this.now();
		const card: RateCard = { id: `limit_${ulid(now)}`, kind: "rate", persona: key, runs: this.queue.rate(key), asked_at: localIso(now), until: localIso(now + PAUSE_MS) };
		writeLimit(this.house, card);
		this.paused.set(key, card);
		this.log(`EVENT paused ${key} until ${card.until}, ${card.runs} runs in the last hour`);
		this.notice(rateNotice(card, this.displayName), rateNoticeId(card), key);
		this.bus.emitBots("approval.added", key, null, { id: card.id, kind: "limit" });
		this.bus.emitBots("personas.changed", null, null, {});
	}

	/** A rate card whose hour is over, or whose persona is gone, ends by itself; an approved continue card left unstarted runs. */
	private reconcileLimits(): void {
		for (const c of readPendingLimits(this.house)) {
			if (c.kind === "continue") {
				// Approved and not started (a crash before the commit): start it. Its persona gone: the card goes.
				if (!c.approved_at) continue;
				// A round or continue waits while persona.md does not load: only a persona that is gone ends it (goals.ts reconcile).
				if (!this.personas.personas.has(c.persona) && this.house.isThere(c.persona)) continue;
				if (!this.personas.personas.has(c.persona)) {
					finishLimit(this.house, c, "stale", `${c.persona} is gone`, this.now());
					this.bus.emitBots("approval.removed", c.persona, c.run, { id: c.id });
				} else if (this.ownerHeld(c.persona) || (c.goal && (this.paused.has(c.persona) || this.isHeld(c.persona) || this.isMuted(c.persona)))) {
					// A goal's round waits out the pause, and anything waits out the owner's; this tick does nothing for it.
				} else if (!this.queue.isRunning(c.persona) && !this.queue.pending.get(c.persona)?.triggers.includes("continue")) {
					// A goal's round goes in at message priority so the rate can stop it; a plain Continue is the owner's own.
					this.queue.push(c.persona, "continue", this.now(), c.goal ? "message" : undefined);
				}
				continue;
			}
			if (Date.parse(c.until) > this.now() && this.personas.personas.has(c.persona)) continue;
			finishLimit(this.house, c, "expired", undefined, this.now());
			this.paused.delete(c.persona);
			this.log(`EVENT pause-ended ${c.persona}`);
			this.bus.emitBots("approval.removed", c.persona, null, { id: c.id });
			this.bus.emitBots("personas.changed", null, null, {});
			this.kick();
		}
	}

	/** The owner's answer to a limit card. A rate card has one: Keep going ends the pause with a full new allowance. A continue card: Continue or Dismiss. */
	private answerLimit(id: string, decision: string): { status: number; body: unknown } {
		const found = readLimit(this.house, id);
		if (!found || found.done) return { status: 404, body: { error: `no pending approval ${id}` } };
		const c = found.card;
		if (c.kind === "continue") return this.answerContinue(c, decision);
		if (decision === "reject") return { status: 400, body: { error: "a pause has one answer, keep going; it also ends by itself" } };
		finishLimit(this.house, c, "approved", undefined, this.now());
		this.paused.delete(c.persona);
		this.queue.resetWindow(c.persona);
		this.log(`EVENT resumed ${c.persona}`);
		this.bus.emitBots("approval.removed", c.persona, null, { id });
		this.bus.emitBots("personas.changed", null, null, {});
		this.kick();
		return { status: 200, body: { ok: true } };
	}

	/** Continue: answered and queued, and startContinue finishes the card once the run is committed. Dismiss: ends here, no run. */
	private answerContinue(c: ContinueCard, decision: string): { status: number; body: unknown } {
		if (c.approved_at) return { status: 409, body: { error: "this run is already being continued" } };
		if (decision === "reject") {
			finishLimit(this.house, c, "dismissed", undefined, this.now());
			patchRecord(this.house.runsDir(), c.run, c.run_started, { limit: { card: c.id, stopped: c.stopped, decision: "dismissed" } });
			this.log(`EVENT continue-dismissed ${c.persona} ${c.run}`);
			this.bus.emitBots("approval.removed", c.persona, c.run, { id: c.id });
			return { status: 200, body: { ok: true } };
		}
		if (!this.personas.personas.has(c.persona)) {
			finishLimit(this.house, c, "stale", `${c.persona} is gone`, this.now());
			this.bus.emitBots("approval.removed", c.persona, c.run, { id: c.id });
			return { status: 409, body: { error: `${c.persona} is gone` } };
		}
		c.approved_at = localIso(this.now());
		writeLimit(this.house, c);
		this.queue.push(c.persona, "continue", this.now());
		this.bus.emitBots("approval.changed", c.persona, c.run, { id: c.id });
		this.kick();
		return { status: 202, body: { ok: true, running: true } };
	}

	private isHeld(key: string): boolean {
		const until = this.held.get(key);
		if (until === undefined) return false;
		if (this.now() < until) return true;
		this.held.delete(key);
		return false;
	}

	/**
	 * After the dispatch commit the run belongs to the finalizer: the slot is held, the watch starts at once, and every
	 * file effect that follows only logs when it fails (recovery and the finalizer redo them).
	 */
	private committed(key: string, a: Active, effects: [string, () => void][]): void {
		this.busy.delete(key);
		this.startFails.delete(key);
		a.model = this.modelOf(a.run.worker?.parent ?? (buildId(key) !== undefined ? undefined : key)).name;
		a.key = this.modelKeyNow(a.model);
		if (a.key && a.key.length >= 8) this.keysSeen.add(a.key);
		this.active.set(key, a);
		void this.watch(key);
		try {
			this.opts.faults?.afterCommit?.(key);
		} catch (err) {
			this.log(`ERROR after the commit of ${a.run.runId} ${key}: ${(err as Error).message}`);
		}
		// Each on its own: a record that cannot be written must not keep the messages in the inbox, nor the reverse.
		for (const [name, fn] of effects)
			try {
				this.opts.faults?.effect?.(name);
				fn();
			} catch (err) {
				this.log(`ERROR after the commit of ${a.run.runId} ${key}, ${name}: ${(err as Error).message}`);
			}
	}

	/**
	 * Starts runs while slots are free. A held key (a start or an upkeep that failed, or a persona.md that does not load) waits: its entry is taken
	 * off the queue so the loop can look at the next one, and put back in its place when the loop ends.
	 */
	private async dispatch(): Promise<void> {
		if (this.model !== true || this.restartHold) return;
		const later: { key: string; pending: Pending }[] = [];
		try {
			for (;;) {
				const next = this.queue.next(this.now(), new Set(this.paused.keys()));
				if (!next) return;
				// Paused by the owner: nothing starts. What the files bring back (messages, worker requests, builds, cards) is let go
				// and found again after the resume; a Run now or an upkeep is kept in its place.
				if (this.ownerHeld(next.key)) {
					this.queue.finish(next.key);
					if (next.pending.triggers.some((t) => t === "manual" || t === "upkeep")) later.push({ key: next.key, pending: next.pending });
					continue;
				}
				// A persona whose persona.md does not load keeps its entry (an upkeep, a Run now) until the file loads again.
				if (this.isHeld(next.key) || this.personas.errors.has(next.key)) {
					this.queue.finish(next.key);
					later.push({ key: next.key, pending: next.pending });
					continue;
				}
				// Its model (one other than the default) does not answer: it waits in its place, and the keys behind it start.
				const down = this.otherModelDown(next.key);
				if (down) {
					this.queue.finish(next.key);
					later.push({ key: next.key, pending: next.pending });
					if (!this.modelHeld.has(next.key)) this.log(`EVENT model-held ${next.key}: model ${down} does not answer`);
					this.modelHeld.add(next.key);
					continue;
				}
				this.modelHeld.delete(next.key);
				if (next.kind === "limited") {
					this.pauseForRate(next.key);
					continue;
				}
				// A spend cap reached: unattended work keeps its entry and its messages, and starts after the day (or month) turns.
				const capped = this.spendHold(next.key, next.pending);
				if (capped) {
					this.queue.finish(next.key);
					later.push({ key: next.key, pending: next.pending });
					if (!this.spendHeld.has(next.key)) this.log(`EVENT spend-held ${next.key}: ${capped.scope === "persona" ? capped.persona : "house"} ${capped.period} cap of ${capped.cap} tokens`);
					this.spendHeld.add(next.key);
					this.tellReached(capped);
					continue;
				}
				this.spendHeld.delete(next.key);
				try {
					await this.start1(next.key, next.pending);
				} catch (err) {
					// Once its commit returned the run is the finalizer's (start1 never throws after it); before, nothing was written.
					if (this.active.has(next.key)) continue;
					this.queue.finish(next.key);
					if (err instanceof ConversationBusy) {
						// Thrown before any write: the conversation is still settling (or holds a run given up on); try again on the
						// next tick, and let the keys behind it start meanwhile.
						later.push({ key: next.key, pending: next.pending });
						if (!this.busy.has(next.key)) this.log(`EVENT busy ${next.key}; retrying`);
						this.busy.add(next.key);
						continue;
					}
					// Kept, held with a backoff: a Run now, an upkeep or a message batch is not lost to a start that threw.
					later.push({ key: next.key, pending: next.pending });
					this.startFailed(next.key, err);
				}
			}
		} finally {
			for (const { key, pending } of later) this.queue.putBack(key, pending);
		}
	}

	/**
	 * A start that threw before its commit: the key is held, 60 s doubling to 30 min per failure in a row; the stack is logged
	 * once per distinct error in the streak, and the owner hears once when it reaches START_FAILS_NOTICE.
	 */
	private startFailed(key: string, err: unknown): void {
		const f = this.startFails.get(key) ?? { n: 0, logged: new Set<string>(), id: ulid(this.now()) };
		this.startFails.set(key, f);
		f.n++;
		const hold = Math.min(START_HOLD_MAX_MS, START_HOLD_MS * 2 ** Math.min(f.n - 1, 10));
		this.held.set(key, this.now() + hold);
		const msg = (err as Error).message ?? String(err);
		const first = !f.logged.has(msg);
		f.logged.add(msg);
		this.log(`ERROR dispatch ${key} (${f.n} in a row): ${first ? ((err as Error).stack ?? err) : msg}; holding it ${hold / 1000} s`);
		if (f.n === START_FAILS_NOTICE) {
			const who = workerId(key) !== undefined ? `Worker ${workerId(key)}` : key;
			this.notice(`${who} could not start ${f.n} times in a row: ${escapeControls(this.scrubKeys(msg))}. Its messages stay in its inbox, and bots tries again less often (now every ${Math.round(hold / 60_000)} min).`, `start-failed-${key.replace(/[^a-z0-9_-]/gi, "-")}-${f.id}`, workerId(key) !== undefined ? undefined : key);
		}
	}

	/** The persona's conversation, created with its index entry and ConvDoc in one commit when it has none. */
	async personaConversation(persona: string): Promise<Conversation> {
		const idx = await this.harness.snapshot(IndexDoc, context);
		const last = idx?.personas[persona]?.at(-1);
		if (last && !last.archived) {
			const conv = await this.harness.conversation(last.conv, context);
			if (conv) return conv;
		}
		const conv = await this.harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				init: async (tx, id) => {
					const c = await tx.doc(ConvDoc, id);
					c.kind = "persona";
					c.persona = persona;
					const ix = await tx.doc(IndexDoc);
					ix.personas[persona] = [...(ix.personas[persona] ?? []).map((e) => ({ ...e })), { conv: id, started: this.now(), continuous: true }];
				},
			},
			context,
		);
		this.log(`EVENT conversation ${persona} ${conv.id}`);
		return conv;
	}

	/**
	 * This context's MCP mode, held in ConvDoc so a server going down or coming back, or a restart, cannot flip the offered
	 * tool list mid-session. Decided once a context needs one and kept to its end, so a persona.md edit does not change a mode
	 * already held: the new entries reach mcp_search and mcp_call at once. Exact entries cannot flip, so nothing is held for them.
	 */
	private async mcpMode(conv: Conversation, info: ConvInfo, persona: Persona | undefined, newContext: boolean): Promise<ConvInfo> {
		if (info.kind !== "persona" || !persona?.mcp.length || persona.id === ADMIN) return info;
		const held = (await this.harness.snapshot(ConvDoc, conv.id, context))?.mcpDeferred;
		if (!newContext && held !== undefined) return { ...info, mcpDeferred: held };
		const open = entriesBound(persona.mcp) === undefined;
		if (open) await this.mcp.ensure(serversOf(persona.mcp), this.now());
		const deferred = this.mcp.deferred(persona.mcp);
		const mcpDeferred = open || deferred ? deferred : undefined;
		if (held !== mcpDeferred)
			await conv.commit(async (tx) => {
				const doc = await tx.doc(ConvDoc, conv.id);
				if (mcpDeferred === undefined) delete doc.mcpDeferred;
				else doc.mcpDeferred = mcpDeferred;
			}, context);
		return { ...info, mcpDeferred };
	}

	/** Configures the conversation only when its model, thinking level, tools, instructions or turn limit differ. `newContext`: the caller resets it right after. */
	private async configure(conv: Conversation, info: ConvInfo, persona: Persona | undefined, instructions: string, maxTurns = info.kind === "worker" ? MAX_TURNS : (persona?.turns ?? MAX_TURNS), newContext = false): Promise<void> {
		const tools = this.tools.toolsFor(await this.mcpMode(conv, info, persona, newContext), persona);
		const agent = await conv.agent(context);
		const m = this.modelOf(persona?.id);
		const same =
			agent.model?.provider === m.ref.provider &&
			agent.model?.modelId === m.ref.modelId &&
			agent.thinkingLevel === m.thinking &&
			agent.instructions === instructions &&
			agent.maxTurns === maxTurns &&
			agent.tools.map((t) => t.name).join(",") === tools.map((t) => t.name).join(",");
		if (same) return;
		const change: AgentChange = { model: m.ref, thinkingLevel: m.thinking, tools, instructions, maxTurns };
		await conv.configure(change, context);
	}

	/**
	 * The batch's attachments as the prompt lists them, and its images (up to MAX_INPUT_IMAGES, scaled) as image
	 * content for the run's input. A path that is not an existing file in work/ is listed as not found.
	 */
	private async attachments(batch: Message[]): Promise<{ images: ImageContent[]; attachments: Map<string, string[]> }> {
		const images: ImageContent[] = [];
		const attachments = new Map<string, string[]>();
		for (const m of batch) {
			const lines: string[] = [];
			for (const given of m.meta.attachments ?? []) {
				let file: { shown: string; abs: string };
				try {
					file = workFile(this.house, given);
				} catch (err) {
					lines.push(`${given} (not available: ${(err as Error).message})`);
					continue;
				}
				let image: ImageContent | undefined;
				if (images.length < MAX_INPUT_IMAGES && VIEWABLE.includes(path.extname(file.abs).toLowerCase()))
					image = await workImage(this.house, file.shown).catch(() => undefined);
				if (image) images.push(image);
				lines.push(describeAttachment(file.shown, image ? images.length : undefined));
			}
			if (lines.length) attachments.set(m.meta.id, lines);
		}
		return { images, attachments };
	}

	/** Takes a batch from the persona's inbox and submits its run. */
	private async start1(key: string, pending: Pending): Promise<void> {
		const wid = workerId(key);
		if (wid) return this.startWorker(wid, key, pending);
		const bid = buildId(key);
		if (bid) return this.startBuild(bid, key);
		const persona = this.personas.personas.get(key);
		if (!persona) {
			this.queue.finish(key);
			this.log(`EVENT skip ${key}: persona is gone`);
			return;
		}
		let conv = await this.personaConversation(key);
		// A run given up on with steers still undecided: decide them first, or a queued one is placed with this run's input and its message batched too.
		const left = (await this.harness.snapshot(RunDoc, conv.id, context))?.current;
		if (left?.reported && left.steers?.length) {
			await this.foldSteers(conv, left.runId, undefined);
			// The branches below may replace the RunDoc before the handled check further down sees what was folded.
			const folded = (await this.harness.snapshot(RunDoc, conv.id, context))?.current;
			if (folded) this.moveHandled(folded);
		}
		// A persona that was fresh and is continuous now, or whose last run browsed: its conversation holds that run (a browsed page among it), which a continuous session must not carry on. A new session, as the owner's "New session" starts one.
		const last = (await this.harness.snapshot(RunDoc, conv.id, context))?.current;
		if (persona.session === "continuous" && (last?.session === "fresh" || last?.browsed)) {
			const fresh = last?.session === "fresh";
			await conv.commit((tx) => this.archiveSession(tx, key, conv.id, fresh ? "mode" : "browsed"), context);
			this.log(`EVENT session-new ${key}: continuous now, ${fresh ? "its last run was fresh" : "its last run used the browser"}`);
			this.bus.emitBots("session.changed", key, null, { action: "new", reason: fresh ? "mode" : "browsed" });
			conv = await this.personaConversation(key);
		}
		// A session that moves to another model goes on there (pi-ai carries a transcript across providers) when it fits under that model's
		// threshold. One that does not (a model with a smaller window) starts over, as a mode change does: compacting it would ask the new model to
		// summarize more than it holds.
		const m = this.modelOf(key);
		const was = (await conv.agent(context)).model;
		if (persona.session === "continuous" && was && (was.provider !== m.ref.provider || was.modelId !== m.ref.modelId)) {
			const tokens = (await this.harness.snapshot(ConvDoc, conv.id, context))?.tokens ?? 0;
			if (tokens >= m.compactAt) {
				await conv.commit((tx) => this.archiveSession(tx, key, conv.id, "model"), context);
				this.log(`EVENT session-new ${key}: its session of ${tokens} tokens does not fit model ${m.name}, which compacts at ${m.compactAt}`);
				this.bus.emitBots("session.changed", key, null, { action: "new", reason: "model" });
				conv = await this.personaConversation(key);
			}
		}
		if (pending.triggers.includes("upkeep")) {
			// The upkeep runs on its own; what else woke the persona waits for the next run.
			for (const t of pending.triggers) if (t !== "upkeep") this.queue.push(key, t, pending.since);
			return this.startUpkeep(key, persona, conv);
		}
		if (pending.triggers.includes("continue")) {
			// Runs on its own; what else woke the persona waits for the next run.
			for (const t of pending.triggers) if (t !== "continue") this.queue.push(key, t, pending.since);
			return this.startContinue(key, persona, conv);
		}
		if (pending.triggers.includes("reflect")) {
			// The weekly review runs on its own, after what else woke the persona. Limited, only the review runs; the sweep
			// brings the others back from the inbox.
			const others = pending.triggers.filter((t) => t !== "reflect");
			const limited = pending.priority !== "alex" && (this.paused.has(key) || this.queue.runsInWindow(key, this.now()) >= this.queue.rate(key));
			if (!others.length || limited) return this.startReflect(key, persona, conv);
			this.queue.push(key, "reflect", pending.since);
			pending = { ...pending, triggers: others };
		}
		const prev = (await this.harness.snapshot(RunDoc, conv.id, context))?.current;
		const handled = new Set(prev?.messages ?? []);
		const kept: Message[] = [];
		const { messages, errors } = this.house.scan(key);
		for (const e of errors) this.log(`WARN unreadable message ${e}`);
		for (const m of messages) {
			if (handled.has(m.meta.id)) {
				this.house.moveToDone(m);
				continue;
			}
			if (isReflectFire(m)) continue;
			// A task's message the board has moved past (cancelled, reassigned, answered) never starts a run.
			if (!this.houses.current(m)) {
				this.log(`EVENT task-stale ${m.meta.id} to done`);
				this.house.moveToDone(m);
				continue;
			}
			const r = this.house.rerouteIfOver(m, this.config.hopLimit);
			if (r) this.bus.emitBots("message.created", key, null, { id: r.meta.id, from: r.meta.from, to: this.house.owner.id, rerouted_from: key });
			else kept.push(m);
		}
		// What raised the entry's priority, then the owner's, then a task's message make the cut first: a task id sorts after every
		// ulid, and a batch cut at max_messages_per_run must not leave out what the run was raised for. The batch itself stays in id order.
		const rank = (m: Message) => (ownerActed(m, this.house.owner.id) ? 0 : m.meta.from === this.house.owner.id ? 1 : m.meta.from === "bots" && m.meta.plugin ? 2 : 3);
		kept.sort((a, b) => rank(a) - rank(b));
		// Muted after its failures: only the owner's own messages go in (Run now takes the normal batch); the rest stays in the inbox.
		if (this.isMuted(key) && !pending.triggers.includes("manual")) for (const m of [...kept]) if (!this.ownersMessage(m)) kept.splice(kept.indexOf(m), 1);
		const goalStart = this.goals.start(key, kept);
		// Paused, only what the owner sent or already answered goes in, except that Run now takes the normal batch.
		// A goal's first round is that message alone: the owner's own run, and the reply the judge reads is about the goal.
		// An answer on a surface is taken alone, and first (rank): the run is untrusted, so an owner message typed right after pressing must not join it and lose its trust.
		// A spoken request is taken alone for the same reason: it is a voice model's transcript, and his typed messages are trusted words.
		const answer = kept.find(isUiAction) ?? kept.find(isVoice);
		const batch = goalStart ? [goalStart.message] : answer ? [answer] : (this.paused.has(key) && !pending.triggers.includes("manual") ? kept.filter((m) => m.meta.from === this.house.owner.id || ownerActed(m, this.house.owner.id)) : kept).slice(0, this.config.maxMessagesPerRun).sort((a, b) => (a.meta.id < b.meta.id ? -1 : 1));
		const waiting = kept.length - batch.length;
		// Muted with nothing of the owner's left: a schedule's entry starts no empty run either.
		if ((pending.triggers.every((t) => t === "message" || t === "alex") || (this.isMuted(key) && !pending.triggers.includes("manual"))) && !batch.length) {
			this.queue.finish(key);
			return;
		}
		const now = this.now();
		const runId = ulid(now);
		const replyThreads: Record<string, string> = {};
		for (const m of batch) {
			replyThreads[m.meta.from] ??= m.meta.thread;
			// A card's outcome is answered to whoever asked for the call: bots takes no messages.
			const o = m.meta.kind === "mcp-result" && m.meta.from === "bots" ? m.meta.origin : undefined;
			if (o?.thread && o.from !== "bots") replyThreads[o.from] ??= o.thread;
			// The outcome of a call a spoken request led to: the owner still waits in the request's thread.
			if (o?.thread && o.via === "voice") replyThreads[this.house.owner.id] ??= o.thread;
			// His answer on a surface is answered to him, in the thread the surface was shown in.
			if (isUiAction(m) || isVoice(m)) replyThreads[this.house.owner.id] ??= m.meta.thread;
			// Another persona's answer in the thread of an agent's request (a hand-off, src/tools/house.ts): the owner's answer goes in it too.
			if (m.meta.from !== "bots" && m.meta.from !== this.house.owner.id && agentOf(this.house, key, m.meta.thread)) replyThreads[this.house.owner.id] ??= m.meta.thread;
		}
		const ui = batch.find(isUiAction)?.meta.ui;
		const voice = batch.find(isVoice)?.meta.voice;
		const { images, attachments } = await this.attachments(batch);
		const continuous = persona.session === "continuous";
		const info = continuous ? ((await this.harness.snapshot(ConvDoc, conv.id, context)) ?? {}) : {};
		const known = continuous ? this.known(persona, now) : undefined;
		// Read once: what the prompt says about saving and what the run is stamped with (the SAVED rule in tools/index.ts) agree.
		const heldGated = this.gate.holdsGated(persona);
		const prompt = buildPrompt({
			runId,
			owner: this.house.owner,
			persona: key,
			name: persona.name,
			attachments,
			now,
			triggers: pending.triggers,
			messages: batch,
			frame: (m: Message) => this.houses.frame(m),
			waiting,
			session: persona.session,
			notes: known ? sessionNotes(this.house.owner, info, known) : [],
			noSave: heldGated,
			problems: this.problemsBrief(key, runId, now, batch),
			openQuestions: openTitles(this.house, key, now),
		});
		if (persona.mcp.length) await this.mcp.ensure(serversOf(persona.mcp), this.now());
		await this.configure(conv, { kind: "persona", persona: key }, persona, persona.body, undefined, !continuous);
		this.opts.faults?.beforeCommit?.(key);
		// A fresh persona sees only this prompt and its memory, as an opencode session per run; a continuous one goes on.
		if (!continuous) await conv.reset(undefined, context);
		const run = await conv.commit(async (tx) => {
			const submissionId = await conv.admit(tx, {
				type: "input",
				requestId: runId,
				content: images.length ? [{ type: "text", text: prompt }, ...images] : prompt,
				whenBusy: "reject",
				entry: { kind: "bots.run", data: { run: runId, messages: batch.map((m) => m.meta.id) } },
			});
			const state: RunState = {
				runId,
				submissionId,
				key,
				triggers: pending.triggers,
				priority: pending.priority,
				messages: batch.map((m) => m.meta.id),
				senders: [...new Set(batch.map((m) => m.meta.from))],
				hop: batch.length ? Math.max(...batch.map((m) => m.meta.hop)) : 0,
				replyThreads,
				trusted: isTrusted(batch, pending.triggers, this.house.owner.id),
				// A run woken by his Allow on a browser card starts as one that browsed: the message names what the persona typed.
				...(batch.some((m) => m.meta.kind === "mcp-result" && m.meta.from === "bots" && m.meta.origin?.tool === "browser") || ui?.browsed || voice?.browsed ? { browsed: true } : {}),
				// A surface made in a run that read outside text carries that on to the run its answer wakes (src/surface.ts actionRecord).
				...(ui?.tainted || ui?.browsed || voice?.tainted || voice?.browsed ? { tainted: true } : {}),
				origin: runOrigin(batch, pending.triggers, this.house.owner),
				...(heldGated ? { heldGated: true } : {}),
				session: persona.session,
				started: now,
				deadline: now + persona.timeoutMs,
				...(goalStart ? { goal: goalMark(goalStart.goal) } : {}),
			};
			(await tx.doc(RunDoc, conv.id)).current = state;
			if (known) (await tx.doc(ConvDoc, conv.id)).aboutHash = known.aboutHash;
			return state;
		}, context);
		if (pending.priority !== "alex") this.queue.noteRun(key, now);
		this.log(`EVENT submitted ${runId} ${key} messages=${batch.length}`);
		this.committed(key, { conv, run, timeoutMs: persona.timeoutMs }, [
			["record", () => writeRecord(this.house.runsDir(), runningRecord(run, this.house.root, conv.id))],
			[
				"messages",
				() => {
					// Test hook: die like kill -9 between the committed submission and the move to done/.
					if (process.env.BOTS_TEST_EXIT_AFTER_SUBMIT) process.kill(process.pid, "SIGKILL");
					for (const m of batch)
						try {
							this.house.moveToDone(m);
						} catch (err) {
							this.log(`ERROR moving ${m.meta.id} to done: ${(err as Error).message}`);
						}
				},
			],
			["events", () => this.bus.emitBots("run.started", key, runId, { triggers: run.triggers, consumed: run.messages })],
		]);
		this.goalEndedMeanwhile(key, run);
	}

	/**
	 * Takes up a run the owner said Continue on. Still the latest in its conversation: carry on there, no reset. Otherwise quote
	 * the original messages again with the stopped run's last text; only a fresh persona resets for that, and it runs
	 * untrusted because the first attempt may already have made those calls. Trust never goes through isTrusted.
	 */
	private async startContinue(key: string, persona: Persona, conv: Conversation): Promise<void> {
		const approved = readPendingLimits(this.house).filter((c): c is ContinueCard => c.kind === "continue" && c.persona === key && !!c.approved_at);
		// The owner's own Continue first: a goal's round may be held by the rate below.
		const card = approved.find((c) => !c.goal) ?? approved[0];
		if (!card) return this.queue.finish(key);
		const prev = (await this.harness.snapshot(RunDoc, conv.id, context))?.current;
		if (prev?.continues === card.id) {
			// The commit landed and the card did not finish (a failure in the effects); it ran, so finish the card.
			this.finishContinued(card.id);
			return this.queue.finish(key);
		}
		const goal = card.goal ? readGoal(this.house, key) : undefined;
		if (card.goal) {
			if (!isCurrent(goal, card.goal)) {
				finishLimit(this.house, card, "stale", "the goal moved on", this.now());
				return this.queue.finish(key);
			}
			// The authoritative check: an the owner message pushed on the same queue entry raises it to his priority and past
			// the queue's own rate gate, and a goal's rounds must not ride along.
			if (this.paused.has(key) || this.queue.runsInWindow(key, this.now()) >= this.queue.rate(key)) {
				this.pauseForRate(key);
				return this.queue.finish(key);
			}
			// Muted: a goal's round is unattended work; it waits for the unmute (reconcileLimits queues it again then).
			if (this.isMuted(key)) return this.queue.finish(key);
		}
		const carryOn = !card.retry && conv.id === card.conversation_id && prev?.runId === card.run;
		const now = this.now();
		const runId = ulid(now);
		const continuous = persona.session === "continuous";
		const info = continuous ? ((await this.harness.snapshot(ConvDoc, conv.id, context)) ?? {}) : {};
		const known = continuous ? this.known(persona, now) : undefined;
		const notes = known ? sessionNotes(this.house.owner, { ...info, unfinished: undefined }, known) : [];
		const why = stoppedWhy(card.stopped, this.house.owner);
		// A goal's round carries the goal in its prompt, whatever happened in the conversation since.
		const originals = carryOn || card.goal ? [] : this.house.readDone(key, card.messages);
		const { images, attachments } = await this.attachments(originals);
		// Held now, or by the stopped run when it is still this conversation's (its text is in the context, or quoted in the restart note).
		const heldGated = this.gate.holdsGated(persona) || (prev?.runId === card.run && prev.heldGated === true);
		const prompt = card.goal
			? goalPrompt({ runId, owner: this.house.owner, persona: key, name: persona.name, now, goal: goal!, notes })
			: carryOn
				? continuePrompt({ runId, owner: this.house.owner, persona: key, name: persona.name, now, why, notes })
				: buildPrompt({ runId, owner: this.house.owner, persona: key, name: persona.name, attachments, now, triggers: ["continue"], messages: originals, frame: (m: Message) => this.houses.frame(m), waiting: 0, session: persona.session, notes: [restartNote(why, card.summary, card.browsed === true), ...notes], noSave: heldGated });
		if (persona.mcp.length) await this.mcp.ensure(serversOf(persona.mcp), this.now());
		await this.configure(conv, { kind: "persona", persona: key }, persona, persona.body, undefined, !carryOn && persona.session === "fresh");
		this.opts.faults?.beforeCommit?.(key);
		if (!carryOn && persona.session === "fresh") await conv.reset(undefined, context);
		const run = await conv.commit(async (tx) => {
			const submissionId = await conv.admit(tx, { type: "input", requestId: card.id, content: images.length ? [{ type: "text", text: prompt }, ...images] : prompt, whenBusy: "reject", entry: { kind: "bots.run", data: { run: runId, messages: [], continues: card.id } } });
			const state: RunState = {
				runId,
				submissionId,
				key,
				triggers: ["continue"],
				priority: card.goal ? "message" : "alex",
				messages: [],
				senders: card.senders,
				hop: card.hop,
				replyThreads: card.replyThreads,
				trusted: !(!carryOn && persona.session === "fresh") && card.trusted === true && persona.session === card.session,
				origin: card.origin,
				// What the stopped run had read stays read, whether this carries on or starts over.
				...(card.tainted === true || (carryOn && prev?.tainted === true) ? { tainted: true } : {}),
				...(card.browsed === true || (carryOn && prev?.browsed === true) ? { browsed: true } : {}),
				...(heldGated ? { heldGated: true } : {}),
				session: persona.session,
				started: now,
				deadline: now + persona.timeoutMs,
				continues: card.id,
				...(card.goal ? { goal: card.goal } : {}),
			};
			(await tx.doc(RunDoc, conv.id)).current = state;
			if (known) (await tx.doc(ConvDoc, conv.id)).aboutHash = known.aboutHash;
			return state;
		}, context);
		this.log(`EVENT submitted ${runId} ${key} continues ${card.run}`);
		this.committed(key, { conv, run, timeoutMs: persona.timeoutMs }, [
			["record", () => writeRecord(this.house.runsDir(), runningRecord(run, this.house.root, conv.id))],
			["card", () => this.finishContinued(card.id)],
			["events", () => this.bus.emitBots("run.started", key, runId, { triggers: run.triggers, consumed: [] })],
		]);
		if (run.goal) {
			this.queue.noteRun(key, now);
			this.goalEndedMeanwhile(key, run);
		}
	}

	/** The owner ended the goal while this run's commit was on its way: the run stops, unjudged. */
	private goalEndedMeanwhile(key: string, run: RunState): void {
		if (run.goal && !isCurrent(readGoal(this.house, key), run.goal)) void this.stopRun(run.runId);
	}

	/** A continue card's run is committed: the card is finished and the stopped run's record says so. Safe to repeat. */
	private finishContinued(id: string): void {
		const found = readLimit(this.house, id);
		if (!found || found.done || found.card.kind !== "continue") return;
		const c = found.card;
		finishLimit(this.house, c, "continued", undefined, this.now());
		// A goal's card is no answer to a stopped run: that run's record stays as it ended.
		if (!c.goal) patchRecord(this.house.runsDir(), c.run, c.run_started, { limit: { card: c.id, stopped: c.stopped, decision: "continued" } });
		this.bus.emitBots("approval.removed", c.persona, c.run, { id: c.id });
	}

	/**
	 * Asks for a session upkeep: held in ConvDoc (one at a time: a second request while one waits changes nothing, except
	 * that a new session replaces a compaction not yet started), then queued ahead of the persona's messages. Returns the
	 * upkeep that is now pending.
	 */
	async requestUpkeep(key: string, want: Omit<Upkeep, "requested">): Promise<Upkeep> {
		const conv = await this.personaConversation(key);
		const up = await conv.commit(async (tx) => {
			const info = await tx.doc(ConvDoc, conv.id);
			const cur = info.upkeep;
			if (cur && !(cur.action === "compact" && want.action === "new" && cur.task === undefined && cur.from === undefined)) return { ...cur };
			info.upkeep = { ...want, requested: this.now() };
			return { ...info.upkeep };
		}, context);
		this.queue.push(key, "upkeep", this.now());
		this.log(`EVENT upkeep ${key} ${up.action} (${up.why}${up.save ? ", save first" : ""})`);
		this.bus.emitBots("session.changed", key, null, { upkeep: up });
		this.kick();
		return up;
	}

	/** The persona's current session: the newest index entry, unless it ended. */
	async currentSession(key: string): Promise<IndexEntry | undefined> {
		const last = (await this.harness.snapshot(IndexDoc, context))?.personas[key]?.at(-1);
		return last && !last.archived ? last : undefined;
	}

	/** Whether this persona finds its MCP tools with mcp_search: what its session holds, else what it would get now. */
	async mcpDeferred(p: Persona): Promise<boolean> {
		if (!p.mcp.length || p.id === ADMIN) return false;
		const cur = await this.currentSession(p.id);
		const held = cur ? (await this.harness.snapshot(ConvDoc, cur.conv, context))?.mcpDeferred : undefined;
		if (held !== undefined) return held;
		// With no session yet and a server down, open entries have no decision to show: an outage is not one.
		return (entriesBound(p.mcp) !== undefined || serversOf(p.mcp).every((s) => this.mcp.toolsOf(s))) && this.mcp.deferred(p.mcp);
	}

	/** The session as /api/personas shows it: its size against the window and the threshold, a compaction or upkeep under way. */
	async sessionView(p: Persona) {
		const m = this.modelOf(p.id);
		const window = this.models.getModel(m.ref.provider, m.ref.modelId)?.contextWindow ?? null;
		const cur = await this.currentSession(p.id);
		const info = cur ? await this.harness.snapshot(ConvDoc, cur.conv, context) : undefined;
		const live = cur ? await this.harness.snapshot(LiveDoc, cur.conv, context) : undefined;
		return {
			mode: p.session,
			conv: cur?.conv ?? null,
			started: cur?.started ? localIso(cur.started) : null,
			tokens: info?.tokens ?? null,
			window,
			compact_at: p.session === "continuous" ? m.compactAt : null,
			compacting: (live?.compactions?.length ?? 0) > 0,
			upkeep: info?.upkeep ? { action: info.upkeep.action, why: info.upkeep.why, save: info.upkeep.save, requested: localIso(info.upkeep.requested) } : null,
		};
	}

	/** Every session of the persona, oldest first: when it started and ended and why, and its compactions with their summaries. */
	async sessionsOf(key: string) {
		const list = (await this.harness.snapshot(IndexDoc, context))?.personas[key] ?? [];
		const out = [];
		for (const [i, e] of list.entries()) {
			const conv = await this.harness.conversation(e.conv, context);
			const compactions: CompactionNote[] = [];
			let cursor: Parameters<Conversation["entries"]>[2];
			if (conv)
				do {
					const page = await conv.entries({ order: "ascending" }, 500, cursor, context);
					for (const x of page.items) if (x.kind === "pi.compaction") compactions.push(compactionNote(x));
					cursor = page.next;
				} while (cursor);
			out.push({
				conv: e.conv,
				current: i === list.length - 1 && !e.archived,
				started: e.started ? localIso(e.started) : null,
				ended: e.ended ? localIso(e.ended) : null,
				reason: e.reason ?? null,
				compactions,
			});
		}
		return out;
	}

	/** Starts the pending upkeep: a save turn (a run with only the memory tools), or without one the upkeep itself. */
	private async startUpkeep(key: string, persona: Persona, conv: Conversation): Promise<void> {
		const up = (await this.harness.snapshot(ConvDoc, conv.id, context))?.upkeep;
		if (!up) return this.queue.finish(key);
		if (persona.session === "fresh") {
			// A fresh persona starts over every run: nothing to compact or end.
			await conv.commit(async (tx) => void delete (await tx.doc(ConvDoc, conv.id)).upkeep, context);
			return this.queue.finish(key);
		}
		if (!up.save) {
			// No run: the slot is held while the compaction runs, in the background, so the dispatcher goes on. It has no
			// run to time out, so the persona's run timeout bounds it: past that the task fails through the catch below (a
			// hold, then upkeep again, which finds the compaction by its task) and a late finish of this one does nothing.
			let abandoned = false;
			let timer: NodeJS.Timeout | undefined;
			const limit = new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					abandoned = true;
					reject(new Error(`the upkeep took longer than ${Math.round(persona.timeoutMs / 1000)} s`));
				}, persona.timeoutMs);
				timer.unref();
			});
			const work = (async () => {
				const done = up.action === "compact" ? await this.compactSession(key, conv, () => abandoned) : undefined;
				if (abandoned) return;
				const tokens = up.action === "compact" ? contextTokens(await conv.context(context)) : undefined;
				if (abandoned) return;
				await conv.commit((tx) => this.endUpkeep(tx, key, conv.id, up, tokens), context);
				this.upkeepEnded(key, up, done);
			})();
			work.catch(() => {});
			void Promise.race([work, limit])
				.catch((err) => {
					if (this.closing) return;
					this.log(`ERROR upkeep ${key}: ${(err as Error).message}; trying again in ${START_HOLD_MS / 1000} s`);
					this.held.set(key, this.now() + START_HOLD_MS);
					this.queue.push(key, "upkeep", this.now());
				})
				.finally(() => {
					clearTimeout(timer);
					this.queue.finish(key);
					this.kick();
				});
			return;
		}
		const now = this.now();
		const runId = ulid(now);
		const tokens = (await this.harness.snapshot(ConvDoc, conv.id, context))?.tokens;
		const prompt = upkeepPrompt({ runId, owner: this.house.owner, persona: key, name: persona.name, now, action: up.action, why: up.why, tokens });
		await this.configure(conv, { kind: "persona", persona: key }, persona, persona.body, MAX_TURNS);
		this.opts.faults?.beforeCommit?.(key);
		const run = await conv.commit(async (tx) => {
			const submissionId = await conv.admit(tx, { type: "input", requestId: runId, content: prompt, whenBusy: "reject", entry: { kind: "bots.run", data: { run: runId, upkeep: up.action } } });
			const state: RunState = { runId, submissionId, key, triggers: ["upkeep"], priority: "alex", messages: [], senders: [], hop: 0, replyThreads: {}, started: now, deadline: now + persona.timeoutMs };
			(await tx.doc(RunDoc, conv.id)).current = state;
			return state;
		}, context);
		this.log(`EVENT submitted ${runId} ${key} upkeep ${up.action}`);
		this.committed(key, { conv, run, timeoutMs: persona.timeoutMs }, [
			["record", () => writeRecord(this.house.runsDir(), runningRecord(run, this.house.root, conv.id))],
			["events", () => this.bus.emitBots("run.started", key, runId, { triggers: run.triggers, consumed: [] })],
		]);
	}

	/**
	 * Starts the weekly review: its own prompt (the week digested), the persona's conversation (a fresh persona starts
	 * over as for any run), the fire messages consumed by the commit, so a crash before it runs it again and one after
	 * it does not. Not counted against the rate.
	 */
	private async startReflect(key: string, persona: Persona, conv: Conversation): Promise<void> {
		const fires = this.house.scan(key).messages.filter(isReflectFire);
		if (!fires.length) return this.queue.finish(key);
		const now = this.now();
		const runId = ulid(now);
		const { archived, needed, since, repeat, problems } = this.prepareReview(key, persona, now, fires[0].meta.id, runId);
		if (!needed) {
			// A quiet week: the fire is done with a note and nothing else changes, so no session or prompt head moves.
			const ids = fires.map((m) => m.meta.id);
			for (const m of fires) {
				// The note first, then the move: a crash between them reruns this and re-checks reflectNeeded.
				writeAtomic(m.path, render({ ...m.meta, note: "skipped: a quiet week" }, m.body));
				this.house.moveToDone(m);
			}
			this.log(`EVENT reflect-skipped ${key} ${ids.join(" ")}`);
			this.bus.emitBots("reflect.skipped", key, null, { messages: ids });
			this.reviewNotice(ids[0], key);
			return this.queue.finish(key);
		}
		const prompt = reflectPrompt({ runId, owner: this.house.owner, persona: key, name: persona.name, now, digest: reflectDigest(this.house, key, now, this.config.memoryChars, archived, since, repeat, problems) });
		await this.configure(conv, { kind: "persona", persona: key }, persona, persona.body, MAX_TURNS, persona.session !== "continuous");
		this.opts.faults?.beforeCommit?.(key);
		if (persona.session !== "continuous") await conv.reset(undefined, context);
		const ids = fires.map((m) => m.meta.id);
		const run = await conv.commit(async (tx) => {
			const submissionId = await conv.admit(tx, { type: "input", requestId: runId, content: prompt, whenBusy: "reject", entry: { kind: "bots.run", data: { run: runId, messages: ids, reflect: true } } });
			const state: RunState = { runId, submissionId, key, triggers: ["reflect"], priority: "cron", messages: ids, senders: ["bots"], hop: 0, replyThreads: {}, started: now, deadline: now + persona.timeoutMs };
			(await tx.doc(RunDoc, conv.id)).current = state;
			return state;
		}, context);
		this.log(`EVENT submitted ${runId} ${key} reflect`);
		this.committed(key, { conv, run, timeoutMs: persona.timeoutMs }, [
			["record", () => writeRecord(this.house.runsDir(), runningRecord(run, this.house.root, conv.id))],
			["messages", () => this.moveHandled(run)],
			["events", () => this.bus.emitBots("run.started", key, runId, { triggers: run.triggers, consumed: run.messages })],
		]);
	}

	/**
	 * Compacts the session with the persona's focus, once across crashes: the newest entry is committed before compact()
	 * and the task right after it, so a retry finds a summary placed since, or the compaction still running, before it
	 * asks for another. The summary entry, `{error}` when it failed, or undefined when there was nothing to compact.
	 */
	private async compactSession(key: string, conv: Conversation, given?: () => boolean): Promise<{ entry: EntryRecord } | { error: string } | undefined> {
		const up = (await this.harness.snapshot(ConvDoc, conv.id, context))?.upkeep;
		let task = up?.task;
		if (task === undefined) {
			if (up?.from !== undefined) {
				const page = await conv.entries({ minEntryId: (up.from + 1) as EntryId, order: "descending" }, 50, undefined, context);
				const placed = page.items.find((e) => e.kind === "pi.compaction" && (e.data as { reason?: string } | undefined)?.reason === "manual");
				if (placed) return { entry: placed };
			}
			task = (await this.harness.snapshot(LiveDoc, conv.id, context))?.compactions?.find((c) => c.trigger === "manual")?.taskId;
			if (task === undefined) {
				const newest = (await conv.entries({ order: "descending" }, 1, undefined, context)).items[0]?.id;
				await conv.commit(async (tx) => {
					const info = await tx.doc(ConvDoc, conv.id);
					if (info.upkeep && newest !== undefined) info.upkeep.from = newest;
				}, context);
				// An attempt given up on (its deadline passed) asks for nothing: the next one owns the compaction.
				if (given?.()) return undefined;
				task = await conv.compact(compactFocus(this.house.owner), context);
				this.log(`EVENT compacting ${key} task=${task}`);
				this.opts.faults?.afterCompact?.(key);
			}
			const t = task;
			await conv.commit(async (tx) => {
				const info = await tx.doc(ConvDoc, conv.id);
				// The task of an attempt given up on is still written when none is: the next attempt waits for it instead of asking again.
				if (info.upkeep && !(given?.() && info.upkeep.task !== undefined)) info.upkeep.task = t;
			}, context);
		}
		const settled = await this.harness.waitForTask(task, context);
		const outcome = settled.state.outcome;
		if (outcome.status !== "completed") return { error: outcome.status === "failed" ? outcome.error.message : `the compaction ended ${outcome.status}` };
		const subId = outcome.result.submissionId;
		if (subId === undefined) return undefined;
		const sub = await (await this.harness.submission(subId, context))?.wait(context);
		if (sub?.status !== "done" || sub.entry === undefined) return { error: `its summary was not placed (${sub?.status === "unanswered" ? sub.reason : "missing"})` };
		const entry = (await conv.entries({ minEntryId: sub.entry, maxEntryId: sub.entry }, 1, undefined, context)).items[0];
		return entry ? { entry } : undefined;
	}

	/** In the commit that ends an upkeep: it is cleared, and a new session archives this one. */
	private async endUpkeep(tx: Tx, key: string, conv: ConversationId, up: Upkeep, tokens: number | undefined): Promise<void> {
		const info = await tx.doc(ConvDoc, conv);
		delete info.upkeep;
		// The next context renders memory and schedules afresh: nothing to compare against, and the notes would repeat it.
		delete info.memoryHash;
		delete info.schedulesHash;
		delete info.skillsHash;
		delete info.aboutHash;
		delete info.unfinished;
		if (tokens !== undefined) info.tokens = tokens;
		if (up.action === "new") await this.archiveSession(tx, key, conv, up.why === "alex" ? "alex" : "recovery");
	}

	/** Marks the persona's current session (if it is `conv`) ended; the next run starts a new conversation. */
	private async archiveSession(tx: Tx, key: string, conv: ConversationId, reason: EndReason): Promise<void> {
		const last = (await tx.doc(IndexDoc)).personas[key]?.at(-1);
		if (last && last.conv === conv && !last.archived) Object.assign(last, { archived: true, ended: this.now(), reason });
	}

	/**
	 * Moves what must go from a persona's memory.md to memory.archive.md: its oldest dated notes when it is over memory_chars,
	 * and lines past their until date (src/memory-archive.ts). Never throws: a failure is logged and memory stays as it was.
	 */
	archiveMemory(persona: string, why: string): MemoryChange | undefined {
		try {
			const change = archiveMemory(this.house, persona, this.config.memoryChars, this.now());
			if (!change) return undefined;
			this.log(`EVENT memory-archived ${persona} ${change.before_chars} ${change.after_chars} moved=${change.moved?.length ?? 0} (${why})`);
			this.bus.emitBots("memory.changed", persona, null, { id: change.id, review: false, shrink: false, archived: true });
			return change;
		} catch (err) {
			this.log(`EVENT memory-archive-failed ${persona} (${why}): ${(err as Error).message}`);
			return undefined;
		}
	}

	/** After an upkeep's commit: the log, the event, and a notice when a compaction the owner asked for failed. */
	private upkeepEnded(key: string, up: Upkeep, done: { entry: EntryRecord } | { error: string } | undefined, runId: string | null = null): void {
		// The next context renders memory afresh: move what is due first.
		this.archiveMemory(key, "upkeep");
		const what = up.action === "new" ? "new session" : done && "entry" in done ? `compacted entry=${done.entry.id}` : done ? `compaction failed: ${done.error}` : "nothing to compact";
		this.log(`EVENT upkeep-done ${key} ${what}`);
		if (done && "error" in done) this.notice(`${key}'s conversation could not be compacted: ${escapeControls(done.error)}. It goes on as it was.`, `compact-failed-${key}-${up.requested}`, key);
		this.bus.emitBots("session.changed", key, runId, { action: up.action });
	}

	/** The memory, schedules and skills sections as they would render now, with their hashes. */
	private known(persona: Persona, now: number) {
		const full = this.house.memory(persona.id);
		const memory = memoryView(full, this.config.memoryChars, now).text;
		const schedules = schedulesSection(this.house.owner, persona.schedule, loadOwn(this.house.personaDir(persona.id), now));
		const skills = skillsSection(this.house.owner, listSkills(this.house, persona.id));
		const aboutText = readAbout(this.house);
		return {
			memory,
			memoryHash: hashText(memorySection(full, this.config.memoryChars, { now, archive: hasArchive(this.house, persona.id) })),
			schedules,
			schedulesHash: hashText(schedules),
			skills,
			skillsHash: hashText(skills),
			about: aboutNote(aboutText),
			aboutHash: hashText(aboutSection(this.house.owner, aboutText)),
		};
	}

	/** Messages a committed run lists are moved to done/, never batched again. */
	private moveHandled(run: RunState): void {
		const ids = new Set(run.messages);
		for (const m of this.house.scan(run.key).messages) if (ids.has(m.meta.id)) this.house.moveToDone(m);
	}

	/** Waits for a run's submission to settle, then finalizes it. */
	private async watch(key: string): Promise<void> {
		const a = this.active.get(key);
		if (!a) return;
		let live: { stop(): Promise<unknown> } | undefined;
		try {
			live = await this.watchLive(key, a.conv);
		} catch (err) {
			// Progress lines and live text only; the run goes on without them.
			this.log(`WARN no live view of ${a.run.runId} ${key}: ${(err as Error).message}`);
		}
		let sub: SettledSubmissionRecord;
		try {
			const s = await this.harness.submission(a.run.submissionId, context);
			if (!s) throw new Error(`submission ${a.run.submissionId} is missing`);
			sub = await s.wait(context);
			await this.drainSteers(a);
			a.settled = true;
		} catch (err) {
			await live?.stop().catch(() => {});
			return this.watchFailed(key, a, err);
		}
		await live?.stop().catch(() => {});
		await this.finalizeOnce(key, a, sub);
	}

	/**
	 * Watching failed before the run was known to have settled. It is never given up: the run keeps its slot and its
	 * deadline, and the tick watches it again, backing off to 30 s.
	 */
	private watchFailed(key: string, a: Active, err: unknown): void {
		if (this.closing || this.active.get(key) !== a) return;
		a.watchFails = (a.watchFails ?? 0) + 1;
		this.log(`ERROR watching ${a.run.runId} ${key} (${a.watchFails}): ${(err as Error).message ?? err}; watching again`);
		a.retryAt = this.now() + Math.min(30_000, (this.opts.finalizeBackoffMs ?? 2000) * 2 ** Math.min(a.watchFails - 1, 10));
	}

	/** One finalizer attempt on a settled submission; a failure is retried from the tick. */
	private async finalizeOnce(key: string, a: Active, sub: SettledSubmissionRecord): Promise<void> {
		if (this.active.get(key) !== a || a.finalizing) return;
		a.finalizing = true;
		try {
			this.opts.faults?.finalize?.(key);
			await this.finalize(key, sub);
		} catch (err) {
			a.finalizing = false;
			return this.finalizeFailed(key, a, err, sub);
		}
		a.finalizing = false;
	}

	/** Counts a failed finalizer attempt (the run has settled): retried with backoff, given up after the last try. */
	private finalizeFailed(key: string, a: Active, err: unknown, sub: SettledSubmissionRecord): void {
		if (this.closing || this.active.get(key) !== a) return;
		a.tries = (a.tries ?? 0) + 1;
		this.log(`ERROR finalizing ${a.run.runId} ${key} (try ${a.tries}): ${(err as Error).message ?? err}`);
		if (a.tries >= (this.opts.finalizeTries ?? 5)) {
			void this.giveUp(key, a, err, sub);
			return;
		}
		a.retryAt = this.now() + (this.opts.finalizeBackoffMs ?? 2000) * 2 ** (a.tries - 1);
	}

	/** Finalizes or watches again the runs whose retry time came. */
	private async retryFinalizers(): Promise<void> {
		for (const [key, a] of [...this.active]) {
			if (a.retryAt === undefined || this.now() < a.retryAt) continue;
			a.retryAt = undefined;
			let rec;
			let over = false;
			try {
				const s = await this.harness.submission(a.run.submissionId, context);
				if (!s) throw new Error(`submission ${a.run.submissionId} is missing`);
				rec = await s.status(context);
				over = await this.isOver(a);
			} catch (err) {
				this.watchFailed(key, a, err);
				continue;
			}
			if (over) {
				a.settled = true;
				await this.finalizeOnce(key, a, rec as SettledSubmissionRecord);
			}
			// Not over, or a steer's run still going behind it: the tick must not wait on that, so a watch does.
			else void this.watch(key);
		}
	}

	/**
	 * An aborted run that did not end: a tool in it ignores its AbortSignal, so the submission never settles. It is given up on
	 * like a run giveUp ends (a failed record with outcome faulted, so recovery does not adopt it; a worker's report, the goal's
	 * round, the board, one notice, `reported`), and its slot is freed so the house goes on. Its conversation stays busy until
	 * the tool returns or bots restarts; whatever the run does after this is not finalized.
	 */
	private abandon(key: string, a: Active, why: "timedOut" | "stopped"): void {
		if (this.active.get(key) !== a || a.settled || a.finalizing) return;
		this.active.delete(key);
		this.aborted.delete(a.run.runId);
		void this.browsers.close(a.run.runId);
		this.boxes.endRun(a.run.runId);
		const now = this.now();
		const after = Math.round((now - (a.abortedAt ?? a.run.deadline)) / 1000);
		const was = why === "stopped" ? "it was stopped" : `it timed out after ${Math.round(a.timeoutMs / 1000)} s`;
		const error = `${was} and did not end ${after} s after that (a tool in it does not answer its abort); bots gave up on it`;
		const rec = runningRecord(a.run, this.house.root, a.conv.id);
		Object.assign(rec, { status: "failed", error, outcome: "faulted", ended: localIso(now), duration_ms: now - a.run.started });
		const step = (what: string, fn: () => void) => this.step(a.run.runId, what, fn);
		step("writing the record", () => {
			let onDisk: RunRecord | undefined;
			try {
				onDisk = JSON.parse(fs.readFileSync(recordPath(this.house.runsDir(), rec), "utf8"));
			} catch {}
			if (!onDisk || onDisk.status === "running") writeRecord(this.house.runsDir(), rec);
		});
		step("moving the handled messages", () => this.moveHandled(a.run));
		if (rec.worker) step("delivering the report", () => this.deliverReport(rec, undefined));
		if (a.run.goal) step("ending the goal's round", () => this.goals.runOver(a.run, "failed", "", a.conv.id));
		step("the plugins", () => this.houses.runEnded(key, a.run.messages, why === "stopped" ? "stopped" : "failed"));
		step("telling the owner", () => {
			const who = rec.worker ? `${rec.worker.parent}'s worker ${rec.id}` : `${key}'s run`;
			this.notice(
				`${who} did not end after ${why === "stopped" ? "it was stopped" : "it timed out"}: a tool in it does not answer. bots gave up on it so other runs can start; ${rec.worker ? "the worker" : key} runs again once that tool returns or bots restarts. (run ${rec.id})`,
				`run-failed-${rec.id}`,
				rec.worker?.parent ?? key,
			);
		});
		this.log(`EVENT run-end ${a.run.runId} ${key} failed ${error}`);
		this.bus.emitBots("run.finished", key, rec.id, { status: rec.status, error: rec.error, session_id: null, summary: null });
		this.queue.finish(key);
		this.kick();
		void a.conv
			.commit(async (tx) => {
				const doc = await tx.doc(RunDoc, a.conv.id);
				if (doc.current?.runId === a.run.runId) doc.current.reported = true;
			}, context)
			.catch((e) => this.log(`ERROR marking ${a.run.runId} reported: ${(e as Error).message}`));
	}

	/**
	 * A settled run the finalizer cannot finish: a failed record (unless one already ended it on disk), a worker's report,
	 * one notice, `reported`, the run.finished event, and the slot back, each as far as it goes.
	 */
	private async giveUp(key: string, a: Active, err: unknown, sub: SettledSubmissionRecord): Promise<void> {
		// A run that cannot be finalized must not keep its browser or its place among the house's two.
		void this.browsers.close(a.run.runId);
		this.boxes.endRun(a.run.runId);
		const msg = (err as Error).message ?? String(err);
		const why = `bots could not finish this run: ${msg}`;
		const now = this.now();
		let run = a.run;
		// Its steers are decided as far as that still works; what cannot be, the next start1 decides before it batches.
		try {
			await this.foldSteers(a.conv, a.run.runId, sub);
			run = (await this.harness.snapshot(RunDoc, a.conv.id, context))?.current ?? a.run;
			this.moveHandled(run);
		} catch (e) {
			this.log(`ERROR folding the steers of ${a.run.runId}: ${(e as Error).message}`);
		}
		const rec = runningRecord(run, this.house.root, a.conv.id);
		Object.assign(rec, { status: "failed", error: why, outcome: "faulted", ended: localIso(now), duration_ms: now - a.run.started });
		const step = (what: string, fn: () => void) => this.step(a.run.runId, what, fn);
		step("writing the record", () => {
			let onDisk: RunRecord | undefined;
			try {
				onDisk = JSON.parse(fs.readFileSync(recordPath(this.house.runsDir(), rec), "utf8"));
			} catch {}
			if (!onDisk || onDisk.status === "running") writeRecord(this.house.runsDir(), rec);
		});
		if (rec.worker) step("delivering the report", () => this.deliverReport(rec, undefined));
		if (a.run.goal) step("ending the goal's round", () => this.goals.runOver(a.run, "failed", "", a.conv.id));
		step("the plugins", () => this.houses.runEnded(run.key, run.messages, run.stopped ? "stopped" : "failed"));
		step("telling alex", () => {
			const who = rec.worker ? `${rec.worker.parent}'s worker ${rec.id}` : `${key}'s run`;
			const senders = rec.worker || !rec.consumed.length ? [] : a.run.senders;
			this.notice(`${who} could not be finished: ${escapeControls(msg)}.${senderTail(senders, this.answeredTitle(key, a.run))} (run ${rec.id})`, `run-failed-${rec.id}`, rec.worker?.parent ?? key);
		});
		try {
			await a.conv.commit(async (tx) => {
				const doc = await tx.doc(RunDoc, a.conv.id);
				if (doc.current?.runId === a.run.runId) doc.current.reported = true;
			}, context);
		} catch (e) {
			this.log(`ERROR marking ${a.run.runId} reported: ${(e as Error).message}`);
		}
		this.log(`EVENT run-end ${a.run.runId} ${key} failed ${why}`);
		this.bus.emitBots("run.finished", key, rec.id, { status: rec.status, error: rec.error, session_id: null, summary: null });
		if (this.active.get(key) === a) this.active.delete(key);
		this.aborted.delete(a.run.runId);
		this.queue.finish(key);
		this.kick();
	}

	/** Progress lines from the run's LiveDoc: generation attempts, tool calls, a failure. The crash tests wait on them. */
	private async watchLive(key: string, conv: Conversation): Promise<{ stop(): Promise<unknown> }> {
		const live = await this.harness.watchDoc(LiveDoc, conv.id, context);
		if (!live) return { stop: async () => {} };
		let lastGen = "";
		const tools = new Map<string, string>();
		let liveTimer: NodeJS.Timeout | undefined;
		let pendingLive: { text: string; tools: { name: string; status: string }[] } = { text: "", tools: [] };
		live.start(async (call) => {
			if (call.kind !== "value") return;
			const v = call.value;
			const g = v?.generation;
			const gen = g ? `attempt=${g.attempt}${g.retry ? ` retry-at=${new Date(g.retry.at).toISOString()} error=${g.retry.error}` : ""}` : "";
			if (gen && gen !== lastGen) this.log(`EVENT generation ${key} ${gen}`);
			lastGen = gen;
			let step = false;
			for (const t of v?.tools ?? []) {
				if (tools.get(t.callId) !== t.status) {
					this.log(`EVENT tool ${key} ${t.name} ${t.status} call=${t.callId}`);
					if (t.status === "done") step = true;
				}
				tools.set(t.callId, t.status);
			}
			const run = this.active.get(key)?.run.runId ?? null;
			if (step) this.bus.emitBots("run.step", key, run, {});
			// The answer being written and the round's tools, at most every 250 ms, for the web UI.
			const msg = g?.message as { content?: { type: string; text?: string }[] } | undefined;
			const textNow = (msg?.content ?? [])
				.filter((c) => c.type === "text")
				.map((c) => c.text ?? "")
				.join("");
			pendingLive = { text: textNow, tools: (v?.tools ?? []).map((t) => ({ name: t.name, status: t.status })) };
			if (!liveTimer)
				liveTimer = setTimeout(() => {
					liveTimer = undefined;
					this.bus.emitBots("run.live", key, run, pendingLive);
				}, 250);
		});
		return {
			stop: async () => {
				clearTimeout(liveTimer);
				await live.stop();
			},
		};
	}

	/** The worker's conversation: the one the index names, else a new one recorded with its ConvDoc in one commit. */
	private async workerConversation(id: string, parent: string): Promise<Conversation> {
		const idx = await this.harness.snapshot(IndexDoc, context);
		const known = idx?.workers[id];
		if (known !== undefined) {
			const conv = await this.harness.conversation(known, context);
			if (conv) return conv;
		}
		return this.harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				init: async (tx, cid) => {
					const c = await tx.doc(ConvDoc, cid);
					c.kind = "worker";
					c.worker = id;
					c.parent = parent;
					(await tx.doc(IndexDoc)).workers[id] = cid;
				},
			},
			context,
		);
	}

	/** Starts worker `id` from its request file: brief.md in its folder, its own conversation, one submission. */
	private async startWorker(id: string, key: string, pending: Pending): Promise<void> {
		const req = readRequest(this.house, id);
		const done = () => this.queue.finish(key);
		if (!req || findRecord(this.house, id, req.created)) {
			if (req) removeRequest(this.house, id);
			return done();
		}
		const parent = this.personas.personas.get(req.from);
		if (!parent?.workers) {
			if (fs.existsSync(this.house.personaDir(req.from)))
				this.tellPersona(req.from, `Your worker ${id} did not run: you have no workers any more (bots.workers).`, `worker-gone-${id}`);
			else this.notice(`Worker ${id} did not run: ${escapeControls(req.from)} is gone.`, `worker-gone-${id}`);
			removeRequest(this.house, id);
			return done();
		}
		// Pinned (src/house.ts writeConfined): a persona's shell may swap work/workers/<id> for a symlink.
		writeConfined(this.house, `workers/${id}/brief.md`, req.brief);
		const conv = await this.workerConversation(id, parent.id);
		const info: ConvInfo = { kind: "worker", worker: id, parent: parent.id };
		const tools = this.tools.toolNames(info, parent);
		await this.configure(conv, info, parent, `Do the brief. ${REPORT}`);
		this.opts.faults?.beforeCommit?.(key);
		const now = this.now();
		const prompt = workerPrompt(id, parent.id, req.brief, tools, now);
		const run = await conv.commit(async (tx) => {
			// requestId is the worker's id: a crash between this commit and the next start finds the same submission.
			const submissionId = await conv.admit(tx, { type: "input", requestId: id, content: prompt, whenBusy: "reject", entry: { kind: "bots.run", data: { run: id, worker: id } } });
			const state: RunState = {
				runId: id,
				submissionId,
				key,
				triggers: ["worker"],
				priority: pending.priority,
				messages: [],
				senders: [parent.id],
				hop: req.hop,
				replyThreads: {},
				started: now,
				deadline: now + parent.timeoutMs,
				worker: { parent: parent.id, parent_run: req.run, brief: req.brief, hop: req.hop },
			};
			(await tx.doc(RunDoc, conv.id)).current = state;
			return state;
		}, context);
		this.log(`EVENT submitted ${id} ${key} worker of ${parent.id}`);
		this.committed(key, { conv, run, timeoutMs: parent.timeoutMs }, [
			["record", () => writeRecord(this.house.runsDir(), runningRecord(run, this.house.root, conv.id))],
			["events", () => this.bus.emitBots("run.started", key, id, { triggers: run.triggers, worker: { id, parent: parent.id } })],
		]);
	}

	/**
	 * A build that has not begun, whose persona no longer holds `build` or is gone altogether: failed with a notice to the owner, nothing run
	 * or pushed. A running build is not asked: it finishes. A persona that only fails to load is still there and is not read as a withdrawn
	 * tool. True when it was refused.
	 */
	private refuseBuild(b: Build): boolean {
		const p = this.personas.personas.get(b.persona);
		// A computer that cannot run builds refuses a queued one, whoever holds the tool: the build sandbox is a Mac's (the runner refuses it too).
		const here = hostUnavailable("build", this.host);
		if (!here && (p ? p.tools.includes("build") : this.personas.errors.has(b.persona))) return false;
		b.state = "failed";
		b.error ??= here ? `${here} The build did not start.` : p ? `${b.persona} no longer has the build tool, so the build did not start` : `${b.persona} no longer exists, so the build did not start`;
		b.ended ??= new Date(this.now()).toISOString();
		writeBuild(this.house, b);
		writeRecord(this.house.runsDir(), buildRecord(b, this.house.root));
		this.log(`EVENT build ${b.id} refused: ${b.error}`);
		this.notice(reportText(b, true, this.house.owner), `build-${b.id}`, b.persona);
		return true;
	}

	/** Runs build `id` in its slot until it ends (or the runtime closes); then the slot is free. */
	private startBuild(id: string, key: string): void {
		const b = readBuild(this.house, id);
		if (!b || b.state === "done" || b.state === "failed" || this.buildsGivenUp.has(id)) return this.queue.finish(key);
		if (b.state === "queued" && this.refuseBuild(b)) return this.queue.finish(key);
		const abort = new AbortController();
		this.bus.emitBots("run.started", key, id, { triggers: ["build"], build: { id, persona: b.persona, title: b.title } });
		const done = runBuild(
			b,
			{
				house: this.house,
				config: this.config,
				deps: this.buildDeps,
				log: this.log,
				now: this.now,
				notice: (text, nid, about) => this.notice(text, nid, about),
				tell: (who, text, nid, kind) => {
					if (this.house.exists(who, nid)) return;
					this.house.write({ id: nid, from: "bots", to: who, thread: nid, hop: 0, created: new Date(this.now()).toISOString(), kind }, text);
					this.bus.emitBots("message.created", who, null, { id: nid, from: "bots", to: who, kind });
				},
				exists: (who) => fs.existsSync(this.house.personaDir(who)),
				recorded: (rec) => {
					if (rec.status !== "running") this.bus.emitBots("run.finished", key, rec.id, { status: rec.status, error: rec.error, session_id: null, summary: rec.summary });
				},
				spent: (use) => this.charge(use, { persona: b.persona }),
			},
			abort.signal,
		)
			.then(() => void this.buildThrows.delete(id))
			.catch((err) => {
				// A bug, not a failed build: hold it a while; the next take fails the phase it was in with a notice.
				this.log(`ERROR build ${id}: ${(err as Error).stack ?? err}`);
				const takes = (this.buildThrows.get(id) ?? 0) + 1;
				this.buildThrows.set(id, takes);
				if (takes < BUILD_TAKES) return void this.held.set(key, this.now() + START_HOLD_MS);
				this.buildsGivenUp.add(id);
				const why = escapeControls(truncateBytes((err as Error).message ?? String(err), 500));
				this.log(`ERROR build ${id} given up for now: ${takes} takes threw; the next build goes ahead`);
				// The disk that refused the build may refuse the notice too: logged, and the build is passed over all the same.
				try {
					this.notice(`Build ${id} "${escapeControls(b.title)}" for ${b.persona} is stuck: ${takes} tries in a row failed with ${why}. The builds after it go ahead; it is tried again when bots restarts.`, `build-stuck-${id}`, b.persona);
				} catch (e) {
					this.log(`ERROR build ${id} stuck notice: ${(e as Error).message}`);
				}
			})
			.finally(() => {
				this.builds.delete(key);
				this.queue.finish(key);
				this.kick();
			});
		this.builds.set(key, { id, abort, done });
	}

	/** For a build's queue key: who asked for what, and how far it is (GET /api/status). */
	buildInfo(key: string): { build: { id: string; persona: string; title: string; state: string; phase: string | null } } | undefined {
		const id = buildId(key);
		const b = id ? readBuild(this.house, id) : undefined;
		return b ? { build: { id: b.id, persona: b.persona, title: b.title, state: b.state, phase: b.phase ?? null } } : undefined;
	}

	/** A message from bots to a persona, once by its id. */
	private tellPersona(who: string, text: string, id: string): void {
		if (this.house.exists(who, id)) return;
		this.house.notice(who, text, id);
	}

	/** The worker ended: report.md, then its report once to the parent as worker-<id> (to alex when the parent is gone). */
	private deliverReport(rec: RunRecord, report: string | undefined): void {
		const w = rec.worker!;
		const reportId = `worker-${rec.id}`;
		const dir = workerFolder(this.house, rec.id);
		const parentHere = fs.existsSync(this.house.personaDir(w.parent));
		// Finished again after a restart: report.md keeps what the persona was sent.
		if (!(parentHere && this.house.exists(w.parent, reportId))) {
			writeConfined(this.house, `workers/${rec.id}/report.md`, report ? `${report}\n` : "(The worker wrote no report.)\n");
		}
		if (!parentHere) {
			this.notice(`Worker ${rec.id} ${rec.status}, but ${escapeControls(w.parent)} is gone. Its report is in work/workers/${rec.id}/report.md.`, reportId);
			return;
		}
		if (this.house.exists(w.parent, reportId)) return;
		const body = reportBody(rec, report, folderFiles(dir));
		this.house.write({ id: reportId, from: rec.persona, to: w.parent, thread: reportId, hop: w.hop, created: new Date(this.now()).toISOString(), kind: "worker-report" }, body);
		this.bus.emitBots("message.created", w.parent, null, { id: reportId, from: rec.persona, to: w.parent, kind: "worker-report" });
		this.log(`EVENT worker-report ${reportId} to ${w.parent}`);
	}

	/**
	 * The run is over: its steers are settled. One the model saw joins the run's messages and moves to done/ with them; one
	 * it never saw (a queued steer the run ended without placing, or an abort withdrew) leaves the ledger and its message
	 * stays in the inbox for the next batch. Returns the submission that ended the run, the last that placed a steer.
	 */
	private async foldSteers<T extends SettledSubmissionRecord | undefined>(conv: Conversation, runId: string, first: T): Promise<SettledSubmissionRecord | T> {
		const settled = async (id: SubmissionId) => {
			const rec = await (await this.harness.submission(id, context))?.status(context);
			return rec?.status === "done" || rec?.status === "unanswered" ? (rec as SettledSubmissionRecord) : undefined;
		};
		const cur = (await this.harness.snapshot(RunDoc, conv.id, context))?.current;
		if (cur?.runId !== runId) return first;
		// Folded by an earlier attempt, which may have crashed or failed after it: the ledger is gone, the end is not.
		if (!cur.steers?.length) return (cur.endedBy !== undefined ? await settled(cur.endedBy) : undefined) ?? first;
		let last: SettledSubmissionRecord | T = first;
		let endedBy: SubmissionId | undefined;
		const seen: string[] = [];
		for (const s of cur.steers) {
			let rec = await (await this.harness.submission(s.submission, context))?.status(context);
			// The run ended before a boundary placed it (afterFailedRun keeps it queued): take it back, or the next run would place it too.
			if (rec?.status === "queued" && (await this.harness.abortSubmission(s.submission, context, conv.id)) === "aborted") rec = await (await this.harness.submission(s.submission, context))?.status(context);
			if (!rec || rec.entry === undefined) continue;
			seen.push(s.message);
			if (rec.status === "done" || rec.status === "unanswered") {
				last = rec as SettledSubmissionRecord;
				endedBy = s.submission;
			}
		}
		await conv.commit(async (tx) => {
			const doc = await tx.doc(RunDoc, conv.id);
			if (doc.current?.runId !== runId) return;
			if (seen.length) {
				doc.current.messages = [...doc.current.messages, ...seen];
				doc.current.senders = [...new Set([...doc.current.senders, this.house.owner.id])];
			}
			if (endedBy !== undefined) doc.current.endedBy = endedBy;
			delete doc.current.steers;
		}, context);
		return last;
	}

	/** Final record, then notices, then `reported` (which frees the slot). Each step is idempotent. */
	private async finalize(key: string, sub: SettledSubmissionRecord): Promise<void> {
		const a = this.active.get(key);
		if (!a) return;
		// The run's browser dies with it, before any await that can throw. Not awaited: the close is bounded but slow, and this holds the persona's slot.
		void this.browsers.close(a.run.runId);
		this.boxes.endRun(a.run.runId);
		const last = await this.foldSteers(a.conv, a.run.runId, sub);
		const latest = (await this.harness.snapshot(RunDoc, a.conv.id, context))?.current ?? a.run;
		const entries = sub.entry ? await runEntries(a.conv, sub.entry, last.status === "done" ? last.answer : undefined, context) : [];
		const { summary, tokens } = summarize(entries);
		let end = settle(last, !!latest.timedOut, a.timeoutMs, !!latest.stopped, (t) => this.scrubKeys(t, a.key));
		const now = this.now();
		const rec = runningRecord(latest, this.house.root, a.conv.id);
		const persona = rec.worker ? undefined : this.personas.personas.get(key);
		// A session upkeep: the save turn is over (whether or not it went well); now the compaction, then the commit below.
		const up = latest.triggers.includes("upkeep") ? (await this.harness.snapshot(ConvDoc, a.conv.id, context))?.upkeep : undefined;
		// A plain persona run whose context filled and that saved or sent nothing did not do its work; a worker's deliverable is its final text and a goal round's goes to the judge.
		const stoppedEarly = end.status === "succeeded" && !up && contextStopped(entries);
		if (stoppedEarly && persona && !latest.goal && keptWork(entries, this.tools.isRead) === 0) end = { status: "failed", error: "the run's context filled before it saved or sent anything", outcome: CONTEXT_FULL };
		// The persona said the work did not happen (bots_report_failure): the run failed, with its reason, whatever it answered after.
		const reported = end.status === "succeeded" && persona ? reportedFailure(entries) : undefined;
		if (reported !== undefined) end = { status: "failed", error: `the persona reported that it could not do the work: ${reported}`, outcome: REPORTED, detail: reported };
		const done = up?.action === "compact" ? await this.compactSession(key, a.conv) : undefined;
		const contextNow = persona ? contextTokens(await a.conv.context(context)) : undefined;
		Object.assign(rec, { status: end.status, error: end.error, outcome: end.outcome, summary, tokens, ended: localIso(now), duration_ms: now - latest.started });
		if (contextNow !== undefined) rec.context_tokens = contextNow;
		if (last !== sub) rec.last_answer = last.status === "done" ? (last.answer ?? null) : null;
		const compactions = entries.filter((e) => e.kind === "pi.compaction").map(compactionNote);
		if (done && "entry" in done) compactions.push(compactionNote(done.entry));
		if (compactions.length) rec.compactions = compactions;
		const cut = cutResults(entries);
		if (cut.length) rec.cut_results = cut;
		if (contextStopped(entries)) rec.context_stopped = true;
		const cleared = clearedIn(entries, latest.runId);
		if (cleared) rec.cleared = cleared;
		if (up) rec.upkeep = { action: up.action, why: up.why, saved: savedNotes(entries), ...(done && "error" in done ? { error: done.error } : {}) };
		if (latest.triggers.includes("reflect")) {
			rec.reflect = reflectOutcome(entries);
			this.reviewNotice(latest.messages[0], key);
		}
		if (rec.worker) {
			if (process.env.BOTS_TEST_EXIT_BEFORE_REPORT) process.kill(process.pid, "SIGKILL");
			this.deliverReport(rec, lastText(entries, REPORT_BYTES));
		}
		// A goal handles its own stopped runs: a Continue card beside it would be a second way to run the same round.
		// A task's run has its own retry, the attempts on the task; a continue card would be a second copy of it.
		const stopped = persona && !latest.goal && !up && !this.houses.retries(latest.messages) && !latest.triggers.includes("upkeep") && !latest.triggers.includes("reflect") && (end.status === "timeout" || end.outcome === "turn_limit") ? (end.status === "timeout" ? "timeout" : "turn_limit") : undefined;
		const progress = roundProgress(entries, end.error);
		const card = stopped ? this.offerContinue(key, persona!, a.conv.id, latest, stopped, summary, now, progress) : undefined;
		if (card) {
			rec.limit = { card: card.id, stopped: card.stopped, ...(card.decision ? { decision: card.decision } : {}) };
			rec.tool_calls = toolCalls(entries);
		}
		writeRecord(this.house.runsDir(), rec);
		if (rec.worker) removeRequest(this.house, rec.id);
		this.moveHandled(latest);
		// Before `reported` is committed: a finalizer that runs again finds the plugin's state already moved (a task's, say).
		this.houses.runEnded(key, latest.messages, end.status);
		// A refusal of the key is an outage of the model, not a broken run: the probe may be up (a public model list), and a session is not restarted for it.
		const refusal = end.outcome === "model_error" ? refusalStatus(end.detail) : undefined;
		// The owner stopped it himself, so there is nothing to tell him; a refusal has its one notice, the outage's.
		// A task's run that filled its context is tried again on its own: the board's notice, when its attempts are used up, is the one this task gets.
		const taskRetried = end.outcome === CONTEXT_FULL && !!this.houses.retries(latest.messages);
		if (end.status !== "succeeded" && end.status !== "stopped" && !rec.worker && !refusal && !taskRetried) {
			this.notice(failureNotice(key, rec.id, end, a.timeoutMs, rec.consumed.length ? latest.senders : [], !!card, card && originLine(card.origin, this.displayName, this.house.owner.id), this.answeredTitle(key, latest)), `run-failed-${rec.id}`, key);
		}
		// A persona's own failed run counts toward its mute, as the scorecard counts a bad run: infra failures are left out.
		if (persona && !up && !latest.triggers.includes("reflect") && isBad(rec) && !isInfra(rec)) this.noteFailed(key, rec.id, now);
		// Before `reported`: a crash from here finalizes again, and goalRunOver is a no-op for a round already moved on.
		if (latest.goal) this.goals.runOver(latest, end.status, goalReply(entries, this.house.owner.id), a.conv.id, progress);
		this.log(`EVENT run-end ${rec.id} ${key} ${end.status}${end.error ? ` ${end.error}` : ""}`);
		// The key the refused run started with, not today's: a key written meanwhile is not held.
		const other = a.model !== undefined && a.model !== this.defaultModel.name ? a.model : undefined;
		if (refusal && other) {
			// Another model's refusal holds that model's personas only; the probe keeps it (src/runtime.ts probeOthers).
			const o = this.others.get(other) ?? { state: undefined };
			this.others.set(other, o);
			o.refused = { status: refusal, key: a.key, at: now };
			this.setOther(other, o, refusedWhy(refusal));
		} else if (refusal) this.refused = { status: refusal, key: a.key, at: now };
		else if (end.status === "succeeded" && this.outageRefusal && !other) this.endRefusalOutage();
		if (end.outcome === "model_error" || end.outcome === "no_model") void this.probeNow();
		// What the run read, for the voice desk: a request spoken to a voice model carries that on to the next one.
		this.bus.emitBots("run.finished", key, rec.id, { status: rec.status, error: rec.error, session_id: null, summary: rec.summary, tainted: latest.tainted === true || latest.browsed === true, browsed: latest.browsed === true });
		const known = persona?.session === "continuous" ? this.known(persona, now) : undefined;
		// A session that keeps failing while the model answers others is started over, without a save turn.
		const failures = known && !up && !refusal && BROKEN.includes(end.outcome) ? ((await this.harness.snapshot(ConvDoc, a.conv.id, context))?.failures ?? 0) + 1 : 0;
		const restart = failures >= BROKEN_RUNS && (await this.modelUp(a.model));
		const upkeepNow = await a.conv.commit(async (tx) => {
			const doc = await tx.doc(RunDoc, a.conv.id);
			if (doc.current?.runId !== latest.runId) return false;
			doc.current.reported = true;
			if (!persona) return false;
			if (up) {
				await this.endUpkeep(tx, key, a.conv.id, up, contextNow);
				return false;
			}
			const info = await tx.doc(ConvDoc, a.conv.id);
			if (contextNow !== undefined) info.tokens = contextNow;
			if (!known) return false;
			// What the next run's notes compare against: the conversation saw the persona's own saves and schedule changes.
			info.memoryHash = known.memoryHash;
			info.schedulesHash = known.schedulesHash;
			info.skillsHash = known.skillsHash;
			if (end.status === "succeeded" && stoppedEarly) info.unfinished = CONTEXT_PARTIAL;
			else if (end.status === "succeeded") delete info.unfinished;
			else info.unfinished = end.error ?? end.outcome;
			if (failures) info.failures = failures;
			else delete info.failures;
			if (restart) {
				await this.archiveSession(tx, key, a.conv.id, "recovery");
				return false;
			}
			// Past the threshold: a save turn, then a compaction, ahead of whatever wakes the persona next.
			if (contextNow !== undefined && contextNow >= this.modelOf(persona.id).compactAt && !info.upkeep) {
				info.upkeep = { action: "compact", why: "threshold", save: true, requested: now };
				return true;
			}
			return false;
		}, context);
		if (up) this.upkeepEnded(key, up, done, rec.id);
		if (restart) {
			this.log(`EVENT session-restart ${key} after ${failures} failed runs`);
			this.notice(
				`${key}'s last ${failures} runs failed with the model up, so its conversation may be what breaks them. It starts a new session; the old one is kept, and ${key} now has only its memory.`,
				`session-recovery-${key}-${a.conv.id}`,
				key,
			);
			this.bus.emitBots("session.changed", key, rec.id, { action: "new", reason: "recovery" });
		}
		if (upkeepNow) {
			this.log(`EVENT upkeep ${key} compact (threshold, ${contextNow} tokens)`);
			this.queue.push(key, "upkeep", now);
			this.bus.emitBots("session.changed", key, rec.id, { upkeep: "compact" });
		}
		this.active.delete(key);
		this.aborted.delete(a.run.runId);
		this.queue.finish(key);
		this.kick();
	}

	/** A stopped run's continue card, once by its id, or undefined when the persona already has its limit of them waiting. */
	private offerContinue(key: string, persona: Persona, conv: ConversationId, run: RunState, stopped: ContinueCard["stopped"], summary: string | null, now: number, progress?: RoundProgress): ContinueCard | undefined {
		const id = continueCardId(run.runId);
		const found = readLimit(this.house, id);
		if (found?.card.kind === "continue") return found.card;
		if (readPendingLimits(this.house).filter((c) => c.kind === "continue" && c.persona === key).length >= MAX_CONTINUE_CARDS) return undefined;
		const card = this.continueCard(key, persona, conv, run, stopped, summary, now, progress);
		writeLimit(this.house, card);
		this.log(`EVENT continue-card ${key} ${run.runId} ${stopped}${card.stalled ? ` stalled: ${card.stalled}` : ""}`);
		this.bus.emitBots("approval.added", key, run.runId, { id, kind: "limit" });
		return card;
	}

	/** A continue card for a stopped run: what Continue, or Retry, quotes and whose run it was. */
	private continueCard(key: string, persona: Persona, conv: ConversationId, run: RunState, stopped: ContinueCard["stopped"], summary: string | null, now: number, progress?: RoundProgress): ContinueCard {
		// A continuation that stopped again still re-quotes the messages that started it all.
		const earlier = run.continues ? readLimit(this.house, run.continues)?.card : undefined;
		const prior = earlier?.kind === "continue" ? earlier : undefined;
		// The stall guard counts along the chain: the card's own run is a continuation when it continued an earlier card.
		const stall = progress ? stepStall(prior?.stall, progress, !!prior) : prior?.stall;
		const stalled = stalledWhy(stall);
		return {
			id: continueCardId(run.runId),
			kind: "continue",
			persona: key,
			run: run.runId,
			run_started: localIso(run.started),
			stopped,
			session: run.session ?? persona.session,
			conversation_id: conv,
			// A continued run's own `messages` hold only what was steered into it.
			messages: prior ? [...prior.messages, ...run.messages] : run.messages,
			senders: run.senders,
			hop: run.hop,
			replyThreads: run.replyThreads,
			...(run.origin ? { origin: run.origin } : {}),
			// No recorded session (a run from before this field): Continue's guard could not hold, so it fails closed.
			trusted: run.trusted === true && run.session !== undefined,
			...(run.tainted ? { tainted: true } : {}),
			...(run.browsed ? { browsed: true } : {}),
			summary,
			attempt: (prior?.attempt ?? 0) + 1,
			asked_at: localIso(now),
			...(stall ? { stall } : {}),
			...(stalled ? { stalled } : {}),
		};
	}

	/**
	 * The owner's Retry on a persona's latest run that failed, timed out, was interrupted or stopped: a continue card answered
	 * at once, marked so it starts over from the original messages even when the run is still the conversation's latest
	 * (startContinue); trust is what Continue would give it. A pending continue card for the run is that card.
	 */
	async retryRun(id: string): Promise<{ status: number; body: unknown }> {
		const refused = (error: string) => ({ status: 409, body: { error } });
		let rec: RunRecord | undefined;
		for (const d of days(this.house.runsDir()).slice(0, 8)) {
			rec = readDay(this.house.runsDir(), d).find((r) => r.id === id);
			if (rec) break;
		}
		if (!rec) return { status: 404, body: { error: `no run ${id}` } };
		const key = rec.persona;
		const persona = this.personas.personas.get(key);
		if (!persona || rec.worker || rec.build || rec.triggers.includes("upkeep") || rec.triggers.includes("reflect") || !rec.conversation_id) return refused("only a persona's own run can be retried");
		if (!["failed", "timeout", "interrupted", "stopped"].includes(rec.status)) return refused(`a run that ${rec.status === "running" ? "is still going" : "succeeded"} cannot be retried`);
		if (rec.limit?.decision) return refused(`this run was already ${rec.limit.decision}`);
		// A retry runs outside the round cap and the rate; while the goal is open it owns what happens next.
		// A later round's card holds no messages to start over from, only the goal.
		if (rec.goal && rec.goal.round > 1) return refused("a goal's later round cannot be retried; set the goal again");
		if (rec.goal && isOpen(readGoal(this.house, key))) return refused("this run belongs to a goal still going; end the goal first");
		if (!(await this.harness.conversation(rec.conversation_id as ConversationId, context))) return refused("this run's session was pruned");
		// The RunDoc holds who the run was for and its trust, and its being current is what makes it the latest.
		const run = (await this.harness.snapshot(RunDoc, rec.conversation_id as ConversationId, context))?.current;
		if (run?.runId !== id || !run.reported) return refused("a later run has started; only the latest run can be retried");
		const own = this.houses.retries(run.messages);
		if (own) return refused(own);
		const session = await this.currentSession(key);
		if (session && session.conv !== rec.conversation_id && (await this.harness.snapshot(RunDoc, session.conv, context))?.current) return refused("a later run has started; only the latest run can be retried");
		// From here to the push nothing is awaited, so no run can start between this check and the card.
		if (this.queue.isRunning(key)) return refused(`${key} is running`);
		const found = readLimit(this.house, continueCardId(id));
		if (found?.done) return refused("this run was already answered");
		if (found?.card.kind === "continue" && found.card.approved_at && !found.card.retry) return refused("this run is already being continued");
		const stopped: ContinueCard["stopped"] = rec.outcome === "turn_limit" ? "turn_limit" : (rec.status as ContinueCard["stopped"]);
		const card = found?.card.kind === "continue" ? found.card : this.continueCard(key, persona, rec.conversation_id as ConversationId, run, stopped, rec.summary, this.now());
		card.retry = true;
		card.approved_at = localIso(this.now());
		writeLimit(this.house, card);
		this.queue.push(key, "continue", this.now());
		this.log(`EVENT retry ${key} ${id}`);
		this.bus.emitBots("approval.removed", key, id, { id: card.id });
		this.kick();
		return { status: 202, body: { ok: true, running: true } };
	}

	/** The owner deletes a persona's skill: no approval, logged by alex. False when there is no such skill. */
	deleteSkill(persona: string, name: string): boolean {
		const old = skillText(this.house, persona, name);
		if (old === undefined) return false;
		removeSkill(this.house, persona, name);
		const change: SkillChange = { id: `skill_${ulid(this.now())}`, at: new Date(this.now()).toISOString(), persona, name, action: "deleted", by: this.house.owner.id, diff: skillDiff(old, "") };
		logChange(this.house, change);
		this.log(`EVENT skill-deleted ${persona} ${name} by ${this.house.owner.id}`);
		this.skillChanged(change);
		return true;
	}

	/**
	 * Everything a weekly review does before its digest, no model involved, each step on its own: a failure loses that
	 * step and never the review. Archives the idle skills, decides whether the week gave the review something
	 * (`needed`), writes the persona's scorecard line (once per fire, so a rerun after a crash keeps the first) and builds the
	 * digest's "Since your last review" section from it. A quiet week still gets its line.
	 */
	private prepareReview(key: string, persona: Persona, now: number, fireId: string, runId: string): { archived: string[]; needed: boolean; since: string; repeat: string; problems: string } {
		const weekly = persona.reflect === "weekly";
		const archived = weekly ? this.archiveSkills(key, now, fireId) : [];
		this.archiveMemory(key, "review");
		let needed = true;
		try {
			needed = reflectNeeded(this.house, key, now, this.config.memoryChars).length > 0;
		} catch (err) {
			this.log(`EVENT review-step-failed ${key} needed: ${(err as Error).message}`);
		}
		let line: Outcome | undefined;
		if (weekly)
			try {
				const id = `outcome_${fireId}`;
				line = readOutcomes(this.house, { records: 400 }).find((o) => o.id === id);
				if (!line) {
					line = computeOutcome(this.house, { id, persona: key, week: this.weekOf(fireId, now), now, held: needed, reviewRun: runId });
					logOutcome(this.house, line);
				}
			} catch (err) {
				line = undefined;
				this.log(`EVENT review-step-failed ${key} outcome: ${(err as Error).message}`);
			}
		let since = "";
		if (line && needed)
			try {
				since = sinceSection(this.house, key, now, line);
			} catch (err) {
				this.log(`EVENT review-step-failed ${key} since: ${(err as Error).message}`);
			}
		let repeat = "";
		if (line && needed)
			try {
				repeat = repeatSection(line.repeats, this.house.owner);
			} catch (err) {
				this.log(`EVENT review-step-failed ${key} repeat: ${(err as Error).message}`);
			}
		// The problems, with the probation rows the scorecard line already computed: not a second count.
		let problems = "";
		if (needed)
			try {
				problems = problemsSection(foldProblems(readRecord(this.house, key)), line?.probation ?? [], now, this.house.owner);
			} catch (err) {
				this.log(`EVENT review-step-failed ${key} problems: ${(err as Error).message}`);
			}
		return { archived, needed, since, repeat, problems };
	}

	/** The week stamp of a review fire: the UTC stamp of the base reflect_at fire, the same for every persona. */
	private weekOf(fireId: string, now: number): string {
		const due = fireDueOf(fireId);
		return utcStamp(baseFireTime(this.config.reflectAt, Number.isNaN(due) ? now : due));
	}

	/**
	 * One notice to the owner per week, naming every persona whose week was worse and so was its week before. The reviews are
	 * staggered, so a notice sent at the first finish would leave out the personas whose line comes later: this returns
	 * until every persona with `reflect: weekly` has its line for the week, and the finish or quiet skip that completes the
	 * set sends it. Backstop, so a persona whose fire never comes (added mid-week, fired recently) cannot hold it back
	 * forever: it is also sent when the persona finishing is the last weekly persona in id order, or when 24 hours have
	 * passed since the week's base stamp. The notice id is the week, so a later look says nothing again.
	 */
	private reviewNotice(fireId: string | undefined, key: string): void {
		try {
			if (!fireId) return;
			const now = this.now();
			this.sendReviewNotice(this.weekOf(fireId, now), key, now);
		} catch (err) {
			this.log(`EVENT review-notice-failed: ${(err as Error).message}`);
		}
	}

	/**
	 * The 24-hour backstop of the weekly notice, from the schedule pass: if the last persona's fire never comes, no review
	 * finishes to look. At most every ten minutes, and the ledger is read only once the week is a day old and unsent.
	 */
	private reviewBackstop(now: number): void {
		if (now - this.reviewChecked < REVIEW_BACKSTOP_EVERY_MS) return;
		this.reviewChecked = now;
		try {
			const week = utcStamp(baseFireTime(this.config.reflectAt, now));
			if (now - stampTime(week) < DAY_MS || this.reviewBackstopWeek === week) return;
			this.sendReviewNotice(week, "", now);
			// After the look, so one that failed is made again.
			this.reviewBackstopWeek = week;
		} catch (err) {
			this.log(`EVENT review-notice-failed: ${(err as Error).message}`);
		}
	}

	/** Sends the week's notice when it is due and not sent; `key` is the persona finishing, empty for the backstop alone. */
	private sendReviewNotice(week: string, key: string, now: number): void {
		const nid = `review-${week}`;
		if (this.house.exists(this.house.owner.id, nid)) return;
		const lines = readOutcomes(this.house, { records: 400 });
		const weekly = [...this.personas.personas.values()].filter((p) => p.reflect === "weekly").map((p) => p.id).sort();
		const have = new Set(lines.filter((o) => o.week === week).map((o) => o.persona));
		if (!reviewNoticeDue({ weekly, have, finishing: key, week, now })) return;
		const rows = worseTwice(lines, week);
		if (rows.length) this.notice(reviewNoticeText(week, rows, (p) => this.displayName(p)), nid);
	}

	/** The archiving step of a weekly review, no model involved. A failure costs a week's archiving, never the review. */
	private archiveSkills(persona: string, now: number, fireId: string): string[] {
		try {
			const { moved, names } = archiveDue(this.house, persona, now, fireId);
			for (const c of moved) {
				this.log(`EVENT skill-archived ${persona} ${c.name}`);
				this.skillChanged(c);
			}
			return names;
		} catch (err) {
			this.log(`EVENT skill-archive-failed ${persona}: ${(err as Error).message}`);
			return [];
		}
	}

	/** The owner restores an archived skill, logged by alex. Undefined when done, else why not, with its status. */
	restoreSkill(persona: string, name: string): { status: number; error: string } | undefined {
		const text = archivedText(this.house, persona, name);
		if (text === undefined) return { status: 404, error: `${persona} has no archived skill ${name}` };
		if (skillText(this.house, persona, name) !== undefined) return { status: 409, error: `${persona} already has a skill ${name}` };
		if (listSkills(this.house, persona).length >= MAX_SKILLS) return { status: 409, error: `${persona} has ${MAX_SKILLS} skills; delete one first` };
		unarchive(this.house, persona, name, this.now());
		const change: SkillChange = { id: `skill_${ulid(this.now())}`, at: new Date(this.now()).toISOString(), persona, name, action: "restored", by: this.house.owner.id, diff: skillDiff("", text) };
		logChange(this.house, change);
		this.log(`EVENT skill-restored ${persona} ${name} by ${this.house.owner.id}`);
		this.skillChanged(change);
		return undefined;
	}

	/**
	 * What a run on the owner's Not right sees of the persona's problems. First the evidence bots knows by itself: a reply written
	 * after a skill attempt, by a run that read the skill, gets a `later not right` line on that attempt (also for a persona
	 * whose feedback run may not save); it changes no state and the brief does not show it. Then the brief, which buildPrompt shows only to a persona that may save. A bad file never fails the run.
	 */
	private problemsBrief(key: string, runId: string, now: number, batch: Message[]): string {
		const ids = batch.filter((m) => isFeedback(m, this.house.owner.id)).map((m) => m.meta.id);
		if (!ids.length) return "";
		try {
			const written = markEvidence(this.house, key, { feedback: ids, run: runId, at: new Date(now).toISOString(), model: this.modelOf(key).ref.modelId });
			for (const problem of new Set(written.map((l) => (l as { problem: string }).problem))) this.bus.emitBots("problem.changed", key, runId, { problem, kinds: ["outcome"] });
			return problemsBrief(foldProblems(readRecord(this.house, key)));
		} catch (err) {
			this.log(`EVENT problems-brief-failed ${key}: ${(err as Error).message}`);
			return "";
		}
	}

	/** A skill was saved or deleted: the web page refreshes the persona's skills and the activity. */
	skillChanged(c: SkillChange): void {
		this.bus.emitBots("skill.changed", c.persona, c.run ?? null, { id: c.id, name: c.name, action: c.action, by: c.by });
	}

	/**
	 * The owner asks the admin to look at a flagged persona: one message from bots (kind cast, a fixed id per persona and week, so a
	 * second click and a restart write nothing more), then the admin's queue. The message is not the owner's: a delete proposal in
	 * a run woken only by bots' messages is refused. If the owner also wrote to the admin in the same batch, the delete check
	 * passes (bots' own notices may share a batch) and the proposal's card says "asked for by bots, not by you".
	 */
	askAdminAboutCast(persona: string): { status: number; body: Record<string, unknown> } {
		const now = this.now();
		if (!this.personas.personas.has(ADMIN)) return { status: 409, body: { error: "there is no admin persona" } };
		const row = castReport(this.house, this.personas.personas, now).find((r) => r.persona === persona);
		if (!row) return { status: 404, body: { error: `${persona} is not in the cast report (the admin is never assessed)` } };
		const id = castMessageId(persona, now);
		if (this.house.exists(ADMIN, id)) return { status: 200, body: { ok: true, id, already: true } };
		if (!row.flagged) return { status: 409, body: { error: `nothing is flagged for ${persona}` } };
		this.house.write({ id, from: "bots", to: ADMIN, thread: id, hop: 0, created: new Date(now).toISOString(), kind: "cast" }, `${castMessageText(row, now, this.house.owner)}\n`);
		this.markSeen(id);
		this.log(`EVENT cast-ask ${persona} ${id}`);
		this.bus.emitBots("message.created", ADMIN, null, { id, from: "bots", to: ADMIN, thread: id, kind: "cast" });
		this.queue.push(ADMIN, "message", now);
		this.kick();
		return { status: 201, body: { ok: true, id } };
	}

	/** A notice from `bots` to alex, `about` the persona it concerns, read with its conversation; a fixed id makes it idempotent. */
	notice(text: string, id?: string, about?: string): void {
		const nid = id ?? ulid(this.now());
		if (this.house.exists(this.house.owner.id, nid)) return;
		this.house.notice(this.house.owner.id, text, nid, about);
		this.bus.emitBots("message.created", about ?? null, null, { id: nid, from: "bots", to: this.house.owner.id, kind: "notice" });
	}

	/**
	 * The owner passes on a message the hop limit turned around: it goes to `rerouted_from` from its sender at hop 0, untrusted and
	 * at message priority, so the rate limit still counts it. Built from a whitelist, never from the stored meta. Deliver, then
	 * mark, then move: a repeat finishes whatever a crash left.
	 */
	passOn(id: string): { status: number; body: Record<string, unknown> } {
		const alex = this.house.inbox(this.house.owner.id);
		const inInbox = path.join(alex, `${id}.md`);
		const p = fs.existsSync(inInbox) ? inInbox : path.join(alex, "done", `${id}.md`);
		let m: { meta: Meta; body: string };
		try {
			m = parse(fs.readFileSync(p, "utf8"), id, this.house.owner.id);
		} catch {
			return { status: 404, body: { error: `no message ${id}` } };
		}
		const { meta } = m;
		const to = meta.rerouted_from;
		if (!to) return { status: 409, body: { error: "this message was not turned around at the hop limit" } };
		const mark = (): void => {
			if (!meta.passed_on) writeAtomic(p, render({ ...meta, passed_on: new Date().toISOString() }, m.body));
			if (p === inInbox) this.house.moveToDone({ meta, body: m.body, path: p });
		};
		if (meta.passed_on || this.house.exists(to, id)) {
			mark();
			return { status: 200, body: { ok: true, id, to, already: true } };
		}
		if (!this.house.isPersona(meta.from)) return { status: 409, body: { error: `${meta.from} is gone, so it could not answer` } };
		if (!this.house.isPersona(to)) return { status: 409, body: { error: `${to} is gone` } };
		const sent: Meta = { id, from: meta.from, to, thread: meta.thread, hop: 0, created: meta.created, kind: meta.kind === "worker-report" ? "worker-report" : "message", ...(meta.attachments ? { attachments: meta.attachments } : {}) };
		this.house.write(sent, m.body);
		mark();
		this.markSeen(id);
		this.bus.emitBots("message.created", to, null, { id, from: sent.from, to, thread: sent.thread, kind: sent.kind ?? null });
		this.bus.emitBots("messages.read", sent.from, null, { count: 1 });
		const loadError = this.personas.errors.get(to);
		if (loadError === undefined) this.queue.push(to, "message", this.now());
		this.kick();
		const body: Record<string, unknown> = { ok: true, id, to };
		if (loadError !== undefined) body.warning = `${to} has an error in persona.md: ${loadError}; the message waits until it loads`;
		return { status: 200, body };
	}

	/** A message the API wrote: the sweep does not announce it again. */
	markSeen(id: string): void {
		this.seen.add(id);
	}

	/** For a worker's queue key, who spawned it and with what brief (GET /api/status). */
	workerInfo(key: string): { worker: { id: string; parent: string; brief: string } } | undefined {
		const id = workerId(key);
		const r = id ? readRequest(this.house, id) : undefined;
		return r ? { worker: { id: r.id, parent: r.from, brief: r.brief } } : undefined;
	}

	/** Pending approvals: persona proposals and MCP cards, as the approvals list shows them. */
	async approvals(): Promise<unknown[]> {
		return this.cardList(await Promise.all(this.answerableLimits().map((c) => this.limitView(c))));
	}

	/** What waits on the owner on the Approvals page, as plugins read it (HouseEnv.waiting): each card's id, kind and persona, in the list's order. */
	waiting(): PluginWaiting[] {
		const out: PluginWaiting[] = [];
		for (const c of this.cardList(this.answerableLimits().map((l) => limitJson(l, this.displayName, this.house.owner.id))) as { id?: unknown; kind?: unknown; persona?: unknown; from?: unknown; state?: unknown }[]) {
			// A browser card already sent waits for a persona, not the owner (needsApproval in web/lib/status.ts).
			if (c.kind === "browser" && c.state !== "waiting" && c.state !== "later") continue;
			// Most cards name their persona `persona`; the ones a persona asks of the house (an app, a setting, a port) name it `from`.
			const persona = typeof c.persona === "string" ? c.persona : c.from;
			if (typeof c.id === "string" && typeof c.kind === "string" && typeof persona === "string") out.push({ id: c.id, kind: c.kind, persona });
		}
		return out;
	}

	/** The Approvals list with the limit cards given: the one order both the page and the plugins read. */
	private cardList(limits: unknown[]): unknown[] {
		// A browser card a run is waiting on comes first, before every other kind: it has about three minutes, and the run holds a slot and a
		// browser until he answers. The rest keep their order: script cards first, oldest first, so a card arriving later never moves a script
		// card, and its enabled Install, under the pointer of someone about to click. (A waiting card that appears or ends does move the list.)
		const browser = this.browserCards.list().flatMap((c) => {
			try {
				return [browserCardJson(c, this.displayName, this.house.owner.id, this.now(), this.browserCards.canSend(c.persona))];
			} catch (err) {
				// One card that cannot be drawn must not take the list down.
				this.log(`WARN browser card ${c.id} cannot be listed: ${(err as Error).message}`);
				return [];
			}
		});
		const scripts = readPendingScriptCards(this.house).map((c) => scriptCardJson(this.house, c, this.displayName, this.now(), this.config));
		return [...browser.filter((c) => c.state === "waiting"), ...scripts, ...readPending(this.house).map((p) => toJson(this.house, p, this.queue.isRunning(p.target))), ...readPendingCards(this.house).map((c) => cardJson(c, this.displayName, this.house.owner.id)), ...browser.filter((c) => c.state !== "waiting"), ...readPendingAbout(this.house).map((c) => aboutCardJson(c, this.displayName, this.house.owner.id)), ...readPendingApps(this.house).map((c) => appCardJson(c, this.displayName)), ...readPendingSettings(this.house).map((c) => settingsCardJson(c, this.displayName)), ...readPendingGit(this.house).map((c) => gitCardJson(c, this.displayName)), ...readPendingPorts(this.house).map((c) => portCardJson(c, this.displayName)), ...limits, ...readPendingNotes(this.house).map((c) => noteJson(c, this.displayName, this.house.owner.id))];
	}

	/** The standing grants, newest first, as the Approvals page lists them. */
	grants(): unknown[] {
		const now = this.now();
		const day = readUses(this.house, now - 86_400_000, now);
		return readGrants(this.house)
			.reverse()
			.map((g) => grantJson(this.house, g, now, day));
	}

	/**
	 * The owner's Undo on a call a grant let through (src/undo.ts): the inverse call, made once as the owner, through the same server. The
	 * decision log's `undo` line is written before the call, and nothing is called when it cannot be, so a crash never makes it twice; the
	 * outcome is a second line.
	 */
	async undoUse(id: string): Promise<{ status: number; body: unknown }> {
		if (!/^use_[0-9A-Z]{26}$/.test(id)) return { status: 400, body: { error: "bad use id" } };
		const now = this.now();
		const u = recentUses(this.house, now, 14, 100_000).find((x) => x.id === id);
		if (!u) return { status: 404, body: { error: "no such use in the last 14 days" } };
		if (readUndone(this.house, now).has(id) || this.undoing.has(id)) return { status: 409, body: { error: "this call was undone already" } };
		const inv = inverseOf(u);
		if (!inv) return { status: 409, body: { error: `${u.server}/${u.tool} has no undo, or its arguments were too long to keep` } };
		if (this.restartHold) return { status: 409, body: { error: RESTART_HOLD_SAID } };
		this.undoing.add(id);
		try {
			const line = (outcome: string) => ({ kind: "undo" as const, source: "undo" as const, persona: u.persona, run: u.run, op: `${u.server}/${inv.tool}`, reason: "", outcome, by: this.house.owner.id, use: id, ...(u.grant !== "words" ? { grant: u.grant } : {}), args: inv.args });
			try {
				writeDecision(this.house, line(UNDO_STARTED), this.now());
			} catch (err) {
				return { status: 500, body: { error: `nothing was undone: the decision log could not be written (${String((err as Error).message).slice(0, 200)})` } };
			}
			await this.mcp.ensure([u.server]);
			const r = await this.mcp.callDirect(u.server, inv.tool, inv.args, this.cardAbort.signal, { persona: u.persona, ...(u.run ? { run: u.run } : {}), via: "ui" });
			recordDecision(this.house, line(r.isError ? UNDO_FAILED : UNDO_WENT), this.now());
			this.log(`EVENT grant-undo ${id} ${u.server}/${inv.tool} ${r.isError ? "failed" : "ok"}`);
			this.bus.emitBots("grant.changed", u.persona, null, { use: id });
			return r.isError ? { status: 502, body: { error: `the undo did not go through: ${escapeControls(r.text).slice(0, 300)}` } } : { status: 200, body: { ok: true } };
		} finally {
			this.undoing.delete(id);
		}
	}

	/**
	 * The owner's Undo on the receipt of a persona's own change to a skill or schedule (src/receipts.ts): puts back what was there, once, and
	 * only while it is as the change left it.
	 */
	undoReceipt(id: string): { status: number; body: unknown } {
		const out = undoReceipt(this.house, id, this.now(), this.log);
		if (out.skill) this.skillChanged(out.skill);
		if (out.receipt) this.bus.emitBots("receipt.changed", out.receipt.persona, null, { id, undone: true });
		return { status: out.status, body: out.body };
	}

	/** The owner takes a standing grant back: the next such call asks on a card again. */
	revokeGrant(id: string): { status: number; body: unknown } {
		if (!/^grant_[0-9A-Z]{26}$/.test(id)) return { status: 400, body: { error: "bad grant id" } };
		const g = readGrants(this.house).find((x) => x.id === id);
		if (!revokeGrant(this.house, id)) return { status: 404, body: { error: `no grant ${id}` } };
		recordDecision(this.house, { kind: "grant-revoked", source: "grant", persona: g?.persona ?? "", run: "", op: g ? `${g.server}/${g.tool}` : "", reason: "", grant: id, by: this.house.owner.id }, this.now());
		this.log(`EVENT grant-revoked ${id}`);
		this.bus.emitBots("grant.changed", null, null, { id });
		return { status: 200, body: { ok: true } };
	}

	/** A limit card as the approvals list shows it: for a continue card, what Continue would do. */
	private async limitView(c: LimitCard) {
		if (c.kind !== "continue") return limitJson(c, this.displayName, this.house.owner.id);
		const persona = this.personas.personas.get(c.persona);
		const session = await this.currentSession(c.persona);
		const latest = session && session.conv === c.conversation_id ? (await this.harness.snapshot(RunDoc, session.conv, context))?.current?.runId : undefined;
		const picksUp = latest === c.run;
		const restartsFresh = !picksUp && persona?.session === "fresh";
		const untrusted = restartsFresh || !(c.trusted && persona?.session === c.session);
		const rec = readDay(this.house.runsDir(), localDate(Date.parse(c.run_started))).find((r) => r.id === c.run);
		return limitJson(c, this.displayName, this.house.owner.id, { picksUp, toolCalls: rec?.tool_calls ?? 0, asksForGated: untrusted && !!persona && this.gate.holdsGated(persona) });
	}

	/** How the owner is shown someone: a persona's display name, else its id; alex is "you", as on the web page. */
	readonly displayName = (id: string): string => (id === this.house.owner.id ? "you" : (this.personas.personas.get(id)?.name ?? id));
	approvalCount(): number {
		return readPending(this.house).length + readPendingCards(this.house).length + readPendingAbout(this.house).length + readPendingApps(this.house).length + readPendingGit(this.house).length + readPendingNotes(this.house).length + readPendingScriptCards(this.house).length + this.answerableLimits().length + this.browserCards.count();
	}

	/** Pending limit cards the owner can still answer: a retry is answered already, and only waits for its slot. */
	private answerableLimits(): LimitCard[] {
		return readPendingLimits(this.house).filter((c) => !(c.kind === "continue" && (c.retry || c.goal)));
	}

	/** A message from bots to a persona about its proposal (the admin), when it still exists. */
	private tell(who: string, text: string, id: string): void {
		if (!fs.existsSync(this.house.personaDir(who)) || this.house.exists(who, id)) return;
		this.house.notice(who, text, id);
	}

	/** The proposal is stale: the admin hears, the card goes, and the owner is told what to do. */
	private stale(p: Proposal, why: string): { status: number; body: unknown } {
		finishProposal(this.house, p, "stale", why, this.now());
		this.tell(p.from, `Your proposal ${p.id} was not applied: ${why}. Read it again and propose anew if the change still matters.`, `stale-${p.id}`);
		// One the owner approved and then lost to a change (a delete held for a running persona): he is told, once, since his page showed it as approved.
		if (p.approved_at) this.notice(`The ${p.action === "delete" ? "deletion of" : "change to"} ${this.displayName(p.target)} you approved (proposal ${p.id}) was not applied: ${escapeControls(why)}. Ask admin to propose it again if you still want it.`, `stale-alex-${p.id}`, p.target);
		this.bus.emitBots("approval.removed", ADMIN, p.run, { id: p.id });
		return { status: 409, body: { error: `${p.target} changed since admin proposed this; ask admin to propose again` } };
	}

	/**
	 * The owner's answer to any card. An MCP card and a held note write their own decision line, before what the answer does; every other
	 * kind gets one here once the answer is taken, naming the persona and run the card was listed with.
	 */
	async answerApproval(id: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
		if (/^(mcp|note)_/.test(id)) return this.answerOne(id, body);
		let listed: { persona?: unknown; target?: unknown; run?: unknown; kind?: unknown } | undefined;
		try {
			listed = ((await this.approvals()) as { id?: unknown }[]).find((a) => a.id === id) as typeof listed;
		} catch {}
		const out = await this.answerOne(id, body);
		if (out.status < 300 && listed) {
			const str = (v: unknown) => (typeof v === "string" ? v : "");
			recordDecision(this.house, { kind: "answered", source: "card", persona: str(listed.persona) || str(listed.target), run: str(listed.run), op: `${str(listed.kind) || "a"} card`, outcome: body.decision === "once" ? "approved" : "rejected", by: this.house.owner.id, reason: "", card: id }, this.now());
		}
		return out;
	}

	/** The owner's answer to a proposal: `once` (with the hash it was shown) applies it, `reject` drops it. */
	private async answerOne(id: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
		const decision = String(body.decision ?? "");
		if (decision !== "once" && decision !== "reject") return { status: 400, body: { error: "decision must be once or reject" } };
		if (/^mcp_[0-9A-Z]{26}$/.test(id)) return this.answerCard(id, decision, body);
		if (/^limit_[0-9A-Z]{26}$/.test(id)) return this.answerLimit(id, decision);
		if (CARD_ID.test(id)) return this.browserCards.answer(id, decision, body);
		if (/^about_[0-9A-Z]{26}$/.test(id)) return answerAbout(this.aboutEnv(), id, decision, body);
		if (/^note_[0-9A-Z]{26}$/.test(id))
			return answerNote({ house: this.house, now: this.now, log: this.log, changed: (c) => this.bus.emitBots("approval.removed", c.persona, c.run || null, { id: c.id }), archive: (p) => this.archiveMemory(p, "keep") }, id, decision, body);
		if (/^script_[0-9A-Z]{26}$/.test(id)) return this.answerScriptCard(id, decision, body);
		if (PORT_CARD_ID.test(id))
			return answerPort(
				{
					house: this.house,
					now: this.now,
					log: this.log,
					emit: (type, persona, run, data) => this.bus.emitBots(type, persona, run, data),
					tell: (persona, t, nid) => this.tell(persona, t, nid),
					share: (persona, port) => this.workspaces.share(this.house, persona, port),
				},
				id,
				decision,
				body,
			);
		// A settings card is staged from the Settings page's own route (POST /api/settings/card), never approved here.
		if (/^set_[0-9A-Z]{26}$/.test(id)) {
			if (decision === "once") return { status: 409, body: { error: "press Stage it on the card: a settings change is staged from your own device, then applied on the Settings page" } };
			return answerSettings(this.settingsAnswerEnv(), id, "reject", body);
		}
		if (/^app_[0-9A-Z]{26}$/.test(id))
			return answerApp(
				{
					...this.appCardEnv(),
					emit: (type, persona, run, data) => this.bus.emitBots(type, persona, run, data),
					tell: (t, nid) => this.tell(ADMIN, t, nid),
					app: (name) => {
						const c = this.broker.get(name);
						return c?.type === "mcp" ? { url: c.url } : undefined;
					},
				},
				id,
				decision,
				body,
			);
		if (GIT_CARD_ID.test(id))
			return answerGit(
				{
					...this.gitCardEnv(),
					emit: (type, persona, run, data) => this.bus.emitBots(type, persona, run, data),
					tell: (t, nid) => this.tell(ADMIN, t, nid),
					connection: (name) => this.broker.get(name),
					tokenSet: (name) => this.broker.store.has(name, "secret"),
				},
				id,
				decision,
				body,
			);
		const found = /^prop_[0-9A-Z]{26}$/.test(id) ? readProposal(this.house, id) : undefined;
		if (!found || found.done) return { status: 404, body: { error: `no pending approval ${id}` } };
		const p = found.p;
		if (decision === "reject") {
			const message = typeof body.message === "string" && body.message.trim() ? body.message.trim() : undefined;
			const tail = message ? `: ${escapeControls(message.trim().replace(/\.+$/, ""))}` : "";
			finishProposal(this.house, p, "rejected", message, this.now());
			this.tell(p.from, `${cap(this.house.owner.name)} rejected your proposal ${id} for ${proposalFile(p)}${tail}.`, `rejected-${id}`);
			this.bus.emitBots("approval.removed", ADMIN, p.run, { id });
			return { status: 200, body: { ok: true } };
		}
		if (typeof body.hash !== "string") return { status: 400, body: { error: "approving a proposal needs its hash" } };
		if (body.hash !== p.hash) return { status: 409, body: { error: `the proposal for ${p.target} is not the one you saw; reload the page and look again` } };
		// Answered already: a second approve while the first applies must not see the half-done result and call it stale.
		if (p.approved_at) return { status: 409, body: { error: `the proposal for ${p.target} is already approved and being applied` } };
		const target = path.join(this.house.personaDir(p.target), "persona.md");
		let now: string | null = null;
		try {
			now = fs.readFileSync(target, "utf8");
		} catch {}
		if (p.action === "write") {
			if (now !== p.content && now !== p.base) return this.stale(p, `${proposalFile(p)} changed since this was proposed`);
			// The owner's answer is recorded before the file changes, so recovery acts on his answer, never on file state.
			p.approved_at = localIso(this.now());
			writePending(this.house, p);
			this.applyWrite(p);
			return { status: 200, body: { ok: true } };
		}
		if (now === null) return this.stale(p, `${proposalFile(p)} is gone`);
		if (now !== p.base) return this.stale(p, `personas/${p.target}/persona.md changed since this was proposed`);
		p.approved_at = localIso(this.now());
		writePending(this.house, p);
		if (this.queue.isRunning(p.target)) {
			this.bus.emitBots("approval.changed", ADMIN, p.run, { id });
			return { status: 202, body: { ok: true, deferred: true, message: `approved; ${p.target} is deleted when its current run ends` } };
		}
		const archived = await this.applyDelete(p);
		return { status: 200, body: { ok: true, archived_to: archived } };
	}

	/** What a settings card reads: the plugin settings the Settings page writes, offered ones among them, and the house's personas. */
	settingsCardEnv(): SettingsCardEnv {
		return {
			house: this.house,
			now: this.now,
			log: this.log,
			view: async () => {
				await bundledOffers();
				return { fields: settingFields(this.plugins, this.config.pluginsOff), off: new Set(offeredNow(this.plugins, this.config.pluginsOff).map((o) => o.name)), personas: [...this.personas.personas.keys()] };
			},
		};
	}

	private settingsAnswerEnv() {
		return { house: this.house, now: this.now, log: this.log, emit: (type: string, persona: string, run: string, data: unknown) => this.bus.emitBots(type, persona, run, data), tell: (t: string, nid: string) => this.tell(ADMIN, t, nid) };
	}

	/** The Settings route staged a settings card's change: the card is answered, and the admin told. */
	settingsCardStaged(id: string): { status: number; body: unknown } {
		return answerSettings(this.settingsAnswerEnv(), id, "staged");
	}

	/** What an app card is checked against: the apps there are, the mcp.json servers, and the bots that can be given a server. */
	private appCardEnv(): AppCardEnv {
		return {
			house: this.house,
			now: this.now,
			log: this.log,
			taken: (name) => !!this.broker.get(name) || this.broker.config.invalid.has(name) || this.reserved.has(name),
			personas: () => [...this.personas.personas.keys()].filter((p) => p !== ADMIN),
		};
	}

	/** What a git card is checked against: the names a connection, an mcp.json server or a plugin's tool already has. */
	private gitCardEnv(): GitCardEnv {
		return { house: this.house, now: this.now, log: this.log, taken: (name) => !!this.broker.get(name) || this.broker.config.invalid.has(name) || this.reserved.has(name) || !!this.pluginToolOf(name) };
	}

	private aboutEnv(): AboutEnv {
		return { house: this.house, now: this.now, log: this.log, notice: (t, id, about) => this.notice(t, id, about), emit: (type, persona, run, data) => this.bus.emitBots(type, persona, run, data), kick: () => this.kick(), name: this.displayName };
	}

	/** When an approved script card added each job (persona/job), from the answered cards: read once, then kept up to date. */
	private jobsAdded?: Map<string, number>;
	private jobAddedAt(): Map<string, number> {
		if (!this.jobsAdded) {
			this.jobsAdded = new Map();
			// A pending card with an answer counts too: a crash after the job went in, before the card was finished. A partial ending (script installed, job not added) is stored as approved but added no job, as the live path in completeScriptCard says.
			for (const c of [...readDoneScriptCards(this.house), ...readPendingScriptCards(this.house)]) if (c.job && c.approved_at && (c.decision === undefined || c.decision === "approved") && (c.ending === undefined || c.ending.outcome === "installed")) this.jobsAdded.set(`${c.persona}/${c.job.id}`, Date.parse(c.approved_at));
		}
		return this.jobsAdded;
	}

	/** Test hook for the crash tests, off unless set: killed right after this step of an approval. */
	private scriptExit(step: string): void {
		if (process.env.BOTS_TEST_SCRIPT_EXIT === step) process.kill(process.pid, "SIGKILL");
	}

	/** Tells the persona how its card ended, as a `mcp-result` from bots in the thread of whoever asked. */
	private tellScript(c: ScriptCard, e: Ending): void {
		const id = `script-result-${c.id}`;
		if (!fs.existsSync(this.house.personaDir(c.persona)) || this.house.exists(c.persona, id)) return;
		const thread = c.origin.thread && TOKEN.test(c.origin.thread) ? c.origin.thread : id;
		const origin = { from: c.origin.from, thread: c.origin.thread, quote: c.origin.quote, card: c.id, tool: `script/${c.name}`, outcome: e.outcome , ...viaOutcome(c.origin) };
		this.house.write({ id, from: "bots", to: c.persona, thread, hop: c.origin.hop, created: new Date(this.now()).toISOString(), kind: "mcp-result", origin }, truncateBytes(e.message, 16 * 1024));
		this.bus.emitBots("message.created", c.persona, null, { id, from: "bots", to: c.persona, kind: "mcp-result" });
		this.kick();
	}

	/** The ending goes on the pending card first, so a kill between the steps below finishes this ending and no other. */
	private endScriptCard(c: ScriptCard, e: Ending): void {
		c.ending = e;
		writeScriptCard(this.house, c);
		this.finishEnding(c);
	}

	private finishEnding(c: ScriptCard): void {
		const e = c.ending!;
		this.tellScript(c, e);
		if (e.alex) this.notice(e.alex, `script-end-${c.id}`, c.persona);
		this.scriptExit("told");
		finishScriptCard(this.house, c, e.decision, e.note, this.now());
		this.bus.emitBots("approval.removed", c.persona, c.run, { id: c.id });
		this.log(`EVENT script-card-end ${c.id} ${c.name} ${e.outcome}`);
		this.kick();
	}

	/** The card went stale before anything was installed: the persona hears why, the owner hears, nothing runs. */
	private staleScript(c: ScriptCard, why: string): { status: number; body: unknown } {
		this.endScriptCard(c, { decision: "stale", outcome: "stale", note: why, message: `Script ${c.name} was not installed: ${escapeControls(why)}.`, alex: `${this.displayName(c.persona)}'s script ${c.name} was not installed: ${truncateBytes(escapeControls(why), 500)}` });
		return { status: 409, body: { error: `this card is out of date: ${why}` } };
	}

	/**
	 * The owner's answer to a script card. Synchronous from his answer to the card being finished, so nothing else in the process can
	 * see it half done; a crash leaves approved_at or the ending for the sweep. Approving executes nothing.
	 */
	private answerScriptCard(id: string, decision: string, body: Record<string, unknown>): { status: number; body: unknown } {
		const found = readScriptCard(this.house, id);
		if (!found) return { status: 404, body: { error: `no pending approval ${id}` } };
		const c = found.card;
		// Answering again the way it was answered is idempotent.
		if (found.done) return (decision === "once" && c.decision === "approved" && body.hash === c.hash) || (decision === "reject" && (c.decision === "rejected" || c.decision === "stale")) ? { status: 200, body: { ok: true, already: true } } : { status: 404, body: { error: `no pending approval ${id}` } };
		if (c.ending) return { status: 409, body: { error: "this script card is already answered" } };
		if (decision === "reject") {
			if (c.approved_at) return { status: 409, body: { error: "this script is already approved" } };
			// Dismissing a card that went stale is not a refusal: the persona hears it went stale, and may propose again.
			const why = staleReason(this.house, c, this.config);
			if (why) {
				this.staleScript(c, why);
				return { status: 200, body: { ok: true, stale: true } };
			}
			const note = typeof body.message === "string" && body.message.trim() ? escapeControls(body.message.trim()) : undefined;
			this.endScriptCard(c, { decision: "rejected", outcome: "refused", note, message: note ? `${cap(this.house.owner.name)} refused script ${c.name} and gave this reason: ${note}` : `${cap(this.house.owner.name)} refused script ${c.name} and gave no reason.` });
			return { status: 200, body: { ok: true } };
		}
		if (typeof body.hash !== "string") return { status: 400, body: { error: "approving a script needs its hash" } };
		if (body.hash !== c.hash) return { status: 409, body: { error: "this is not the card you saw; reload the page and look again" } };
		if (!c.approved_at) {
			const why = staleReason(this.house, c, this.config);
			if (why) return this.staleScript(c, why);
			try {
				c.persona_after = personaAfter(this.house, c, this.config);
			} catch (err) {
				return this.staleScript(c, `the job can no longer be added: ${(err as Error).message}`);
			}
			c.approved_at = localIso(this.now());
			writeScriptCard(this.house, c);
			this.scriptExit("approved");
		}
		return this.completeScriptCard(c);
	}

	/** Installs an approved card and finishes it. Safe to run again after a crash: each step looks at what is on disk first. */
	private completeScriptCard(c: ScriptCard): { status: number; body: unknown } {
		const r = applyScriptCard(this.house, c, this.config, (s) => scriptProblem(this.house.root, s), (step) => this.scriptExit(step));
		if (r.outcome === "stale") return this.staleScript(c, r.note ?? "it changed");
		if (r.outcome === "failed") {
			const why = r.note ?? "the install failed";
			this.endScriptCard(c, { decision: "failed", outcome: "failed", note: why, message: `Script ${c.name} was approved but ${escapeControls(why)}.`, alex: `${this.displayName(c.persona)}'s script ${c.name} was approved but ${truncateBytes(escapeControls(why), 500)}` });
			return { status: 500, body: { error: why } };
		}
		const job = c.job ? (r.note ? ` ${r.note}.` : ` Job ${c.job.id} is added to your persona.md on cron ${c.job.cron}; it starts at its next fire.`) : "";
		if (c.job && r.outcome === "installed" && c.approved_at) this.jobAddedAt().set(`${c.persona}/${c.job.id}`, Date.parse(c.approved_at));
		this.endScriptCard(c, {
			decision: "approved",
			outcome: r.outcome,
			note: r.note,
			message: `Script ${c.name} is installed at scripts/${c.name} (sha256 ${c.sha256}).${job} It runs only at a job's cron fire.`,
			...(r.note ? { alex: `${this.displayName(c.persona)}'s script ${c.name} is installed, but ${truncateBytes(escapeControls(r.note), 500)}` } : {}),
		});
		return { status: 200, body: { ok: true, installed: true, ...(r.note ? { note: r.note } : {}) } };
	}

	/** Finishes what the last process left. A card nobody answered is left alone: only the owner answers it. */
	private reconcileScriptCards(): void {
		for (const c of readPendingScriptCards(this.house)) {
			try {
				if (c.ending) this.finishEnding(c);
				else if (c.approved_at) this.completeScriptCard(c);
			} catch (err) {
				this.log(`ERROR script card ${c.id}: ${(err as Error).message}`);
			}
		}
	}

	/**
	 * Why a card can no longer run, or undefined: the persona lost the tool (a bots.mcp or bots.connections change), or for a
	 * connection card the operation is gone or was edited since the card was made (its hash covers the definition and base URL).
	 */
	private cardStale(c: McpCard): string | undefined {
		if (c.via === "connection") {
			if (!this.personas.personas.get(c.persona)?.connections[c.server]?.includes(c.tool)) return `${c.persona} no longer has ${c.server}/${c.tool}`;
			const def = this.broker.config.connections.get(c.server);
			const op = def?.type === "api" ? def.operations[c.tool] : undefined;
			if (def?.type !== "api" || !op) return `${c.server}/${c.tool} is not defined now`;
			return defHash(def, op) === c.def_hash ? undefined : `the definition of ${c.server}/${c.tool} changed since this card was made`;
		}
		return entriesGive(this.personas.personas.get(c.persona)?.mcp ?? [], c.server, c.tool) ? undefined : `${c.persona} no longer has ${c.server}/${c.tool}`;
	}

	/** Tells the persona how its card ended: a `mcp-result` from bots, in the thread of whoever asked. */
	private tellCard(c: McpCard, outcome: "done" | "failed" | "refused" | "stale" | "interrupted", text: string): void {
		const id = `mcp-result-${c.id}`;
		if (!fs.existsSync(this.house.personaDir(c.persona)) || this.house.exists(c.persona, id)) return;
		const thread = c.origin.thread && TOKEN.test(c.origin.thread) ? c.origin.thread : id;
		const args = truncateBytes(JSON.stringify(c.args), 4096);
		const origin = { from: c.origin.from, thread: c.origin.thread, quote: c.origin.quote, card: c.id, tool: `${c.server}/${c.tool}`, outcome , ...viaOutcome(c.origin) };
		this.house.write({ id, from: "bots", to: c.persona, thread, hop: c.origin.hop, created: new Date(this.now()).toISOString(), kind: "mcp-result", origin }, truncateBytes(`${c.server}/${c.tool} with ${args}:\n\n${text}`, 16 * 1024));
		this.bus.emitBots("message.created", c.persona, null, { id, from: "bots", to: c.persona, kind: "mcp-result" });
		this.kick();
	}

	/** The owner hears when a call he approved did not plainly succeed; a success stays quiet. */
	private cardFailed(c: McpCard, outcome: "failed" | "interrupted" | "stale", why: string): void {
		const what = outcome === "failed" ? "failed" : outcome === "interrupted" ? "may or may not have run" : "did not run";
		this.notice(`${this.displayName(c.persona)}'s approved call to ${c.server}/${c.tool} ${what}: ${truncateBytes(escapeControls(why), 500)}`, `card-end-${c.id}`, c.persona);
	}

	/** The card went stale before it ran: the persona hears why, nothing runs. */
	private staleCard(c: McpCard, why: string): { status: number; body: unknown } {
		recordDecision(this.house, { ...this.cardDecision(c), kind: "answered", outcome: "stale", by: "bots", reason: why }, this.now());
		finishCard(this.house, c, "stale", why, this.now());
		this.tellCard(c, "stale", why);
		this.cardFailed(c, "stale", why);
		this.bus.emitBots("approval.removed", c.persona, c.run, { id: c.id });
		return { status: 409, body: { error: `this card is out of date: ${why}` } };
	}

	/** The fields of a decision line about an MCP card. */
	private cardDecision(c: McpCard) {
		return { source: "card" as const, persona: c.persona, run: c.run, op: `${c.server}/${c.tool}`, card: c.id, args: c.args };
	}

	/** The owner's answer to an MCP card: `once` (with the hash it was shown) runs exactly that call in the background. */
	private async answerCard(id: string, decision: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
		const found = readCard(this.house, id);
		if (!found || found.done) return { status: 404, body: { error: `no pending approval ${id}` } };
		const c = found.card;
		if (this.cardsInFlight.has(id) || c.approved_at) return { status: 409, body: { error: "this call is already approved" } };
		if (decision === "reject") {
			const message = typeof body.message === "string" && body.message.trim() ? escapeControls(body.message.trim()) : undefined;
			recordDecision(this.house, { ...this.cardDecision(c), kind: "answered", outcome: "rejected", by: this.house.owner.id, reason: message ?? "" }, this.now());
			finishCard(this.house, c, "rejected", message, this.now());
			this.tellCard(c, "refused", message ? `${cap(this.house.owner.name)}'s reason: ${message}` : "No reason was given.");
			this.bus.emitBots("approval.removed", c.persona, c.run, { id });
			return { status: 200, body: { ok: true } };
		}
		if (this.restartHold) return { status: 409, body: { error: RESTART_HOLD_SAID } };
		if (typeof body.hash !== "string") return { status: 400, body: { error: "approving a card needs its hash" } };
		if (body.hash !== c.hash) return { status: 409, body: { error: "this is not the card you saw; reload the page and look again" } };
		if (c.unknown && body.unknown !== true) return { status: 400, body: { error: `what this call runs could not be read (${c.unknown}); approve it only as an explicit unknown` } };
		// "Always allow": the arguments to pin are checked before anything is approved, so a bad list approves nothing.
		const always = isObj(body.always) ? body.always : undefined;
		if (body.always !== undefined && !always) return { status: 400, body: { error: "always must be an object with keys" } };
		if (always && c.unknown) return { status: 400, body: { error: "a call whose workflow could not be read cannot be allowed always" } };
		const grantRefused = always ? grantProblem(this.house, c, always.keys, always.deny) : undefined;
		if (grantRefused) return { status: 400, body: { error: grantRefused } };
		// Held from here: the re-check below waits on the server, and a second answer or the sweep must not get past it.
		this.cardsInFlight.add(id);
		let written = false;
		try {
			const gone = this.cardStale(c);
			if (gone) return this.staleCard(c, gone);
			if (c.details) {
				await this.mcp.ensure([c.server]);
				const { details } = await readDetails(this.mcp, c.server, c.tool, c.args);
				if (!details) return { status: 409, body: { error: "the workflow cannot be read now, so it cannot be shown to be unchanged; try again" } };
				if (details.updatedAt !== c.details.updatedAt || details.version !== c.details.version) return this.staleCard(c, `the workflow changed since this card was made (${c.details.version} at ${c.details.updatedAt} to ${details.version} at ${details.updatedAt})`);
			}
			// The restart began while the re-check waited: the call is not carried out, the card stays as it was.
			if (this.restartHold) return { status: 409, body: { error: RESTART_HOLD_SAID } };
			// The decision line goes first: the approval is what lets the call run, and the broker's audit line comes only after its answer.
			recordDecision(this.house, { ...this.cardDecision(c), kind: "answered", outcome: "approved", by: this.house.owner.id, reason: always ? "and allowed from now on" : "" }, this.now());
			c.approved_at = localIso(this.now());
			writeCard(this.house, c);
			written = true;
		} finally {
			// Only a written answer keeps the id: a write that threw leaves the card as it is on disk, to answer again.
			if (!written) this.cardsInFlight.delete(id);
		}
		// The grant is written once the approval is: a failure to write it leaves this one approved call, and says so.
		let grant: Grant | undefined;
		if (always)
			try {
				grant = addGrant(this.house, c, always.keys as string[], this.now(), always.deny as Record<string, unknown[]> | undefined);
				recordDecision(this.house, { ...this.cardDecision(c), kind: "grant-added", source: "grant", grant: grant.id, by: this.house.owner.id, reason: Object.keys(grant.pinned).length ? `with ${Object.keys(grant.pinned).join(", ")} pinned` : "with nothing pinned" }, this.now());
				this.log(`EVENT grant-added ${grant.id} ${c.persona} ${c.server}/${c.tool} pinned ${Object.keys(grant.pinned).join(",") || "-"}`);
				this.bus.emitBots("grant.changed", c.persona, null, { id: grant.id });
			} catch (err) {
				this.log(`ERROR writing the grant for card ${c.id}: ${(err as Error).message}`);
			}
		this.runCard(c);
		return { status: 202, body: { ok: true, running: true, ...(always ? { grant: grant?.id ?? null } : {}) } };
	}

	/**
	 * Makes an approved card's call, once: `started_at` is written first, so a crash after it reports the outcome unknown
	 * instead of running it again. The caller holds the card in cardsInFlight.
	 */
	private runCard(c: McpCard): void {
		const run = (async () => {
			try {
				c.started_at = localIso(this.now());
				writeCard(this.house, c);
				// A connection card goes through the broker, as a card: the same audit line with the card's id.
				const r =
					c.via === "connection"
						? await this.broker.callApi(c.server, c.tool, c.args, { persona: c.persona, run: c.run, via: "card", card: c.id, signal: this.cardAbort.signal })
						: (await this.mcp.ensure([c.server]), await this.mcp.callDirect(c.server, c.tool, c.args, this.cardAbort.signal, { persona: c.persona, run: c.run, card: c.id, via: "card" }));
				// Stopping: left started, so the next process says the outcome is unknown.
				if (this.closing) return;
				// A call that never reported back may have run: the persona is told to check first.
				const outcome = r.unknown ? "interrupted" : r.isError ? "failed" : "done";
				// Held in memory first: if the answer cannot be filed or told, the sweep retries it with the true outcome.
				this.cardOutcomes.set(c.id, { card: c, outcome, text: r.text, filed: false, told: false });
				this.settleCard(c.id);
			} catch (err) {
				this.log(`ERROR running card ${c.id}: ${(err as Error).message}`);
			} finally {
				this.cardsInFlight.delete(c.id);
			}
		})();
		this.cardRuns.add(run);
		void run.finally(() => this.cardRuns.delete(run));
	}

	/**
	 * Files and tells the outcome this process holds for a card whose call has run, each step once: a step that throws
	 * stays undone and the sweep calls this again. The call itself is never made again.
	 */
	private settleCard(id: string): void {
		const o = this.cardOutcomes.get(id);
		if (!o) return;
		const c = o.card;
		try {
			if (!o.filed) {
				finishCard(this.house, c, o.outcome === "interrupted" ? "interrupted" : "approved", o.outcome === "interrupted" ? "the call did not report back" : o.outcome === "failed" ? "the call failed" : undefined, this.now());
				o.filed = true;
			}
			if (!o.told) {
				this.tellCard(c, o.outcome, o.text);
				if (o.outcome !== "done") this.cardFailed(c, o.outcome, o.text);
				o.told = true;
			}
			this.bus.emitBots("approval.removed", c.persona, c.run, { id: c.id });
			this.log(`EVENT mcp-card-done ${c.id} ${o.outcome === "done" ? "ok" : o.outcome}`);
			this.cardOutcomes.delete(id);
		} catch (err) {
			this.log(`ERROR finishing card ${c.id}: ${(err as Error).message}; trying again on the next sweep`);
		}
	}

	/** Cards with an answer that this process is not working on: an approved one left unstarted runs, one left mid-call is reported. */
	private reconcileCards(): void {
		if (!this.closing) for (const id of [...this.cardOutcomes.keys()]) this.settleCard(id);
		for (const c of readPendingCards(this.house)) {
			if (!c.approved_at || this.cardsInFlight.has(c.id) || this.cardOutcomes.has(c.id)) continue;
			if (c.started_at) {
				// Only the first pass can see a call the last process left: later ones hold every running call in flight.
				if (this.reconciled) continue;
				finishCard(this.house, c, "interrupted", "the runtime stopped during the call", this.now());
				this.tellCard(c, "interrupted", "The runtime stopped during this call; it is unknown whether it ran.");
				this.cardFailed(c, "interrupted", "The runtime stopped during this call; it is unknown whether it ran.");
				this.bus.emitBots("approval.removed", c.persona, c.run, { id: c.id });
			} else if (this.cardStale(c)) this.staleCard(c, this.cardStale(c)!);
			else if (this.restartHold) continue;
			else {
				this.cardsInFlight.add(c.id);
				this.runCard(c);
			}
		}
		this.reconciled = true;
	}

	/** Writes an approved proposal's persona.md (unless it already holds it) and finishes the proposal. */
	private applyWrite(p: Proposal): void {
		const target = path.join(this.house.personaDir(p.target), "persona.md");
		let now: string | null = null;
		try {
			now = fs.readFileSync(target, "utf8");
		} catch {}
		// An import's skills go first: a crash between them and persona.md leaves the proposal approved, and recovery writes both again.
		if (p.skills?.length) {
			this.house.ensurePersona(p.target);
			for (const s of p.skills) {
				const old = skillText(this.house, p.target, s.name);
				const after = writeSkill(this.house, p.target, s.name, s.summary, s.body);
				if (old !== after) logChange(this.house, { id: `skill_${p.id}_${s.name}`, at: new Date(this.now()).toISOString(), persona: p.target, name: s.name, action: old === undefined ? "created" : "updated", by: this.house.owner.id, diff: skillDiff(old ?? "", after) });
			}
		}
		if (now !== p.content) {
			this.house.ensurePersona(p.target);
			markPersonaWrite(this.house, p.target, p.content);
			writeAtomic(target, p.content);
		}
		this.approved(p, `${cap(this.house.owner.name)} approved your proposal ${p.id}: ${proposalFile(p)} is written and loads within a few seconds.`);
		this.kick();
	}

	private approved(p: Proposal, told: string): void {
		finishProposal(this.house, p, "approved", undefined, this.now());
		this.tell(p.from, told, `approved-${p.id}`);
		this.bus.emitBots("approval.removed", ADMIN, p.run, { id: p.id });
	}

	/** Moves the persona's directory to the archive first (files are the truth), then archives its conversation. Returns the archive path, relative to the house. */
	private async archivePersona(t: string): Promise<string> {
		const dest = archiveDest(this.house, t, this.now());
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		markPersonaWrite(this.house, t, null);
		fs.renameSync(this.house.personaDir(t), dest);
		this.queue.forget(t);
		forgetNoticed(this.house.runsDir(), t);
		await this.archiveIndex(t);
		return path.relative(this.house.root, dest);
	}

	private async applyDelete(p: Proposal): Promise<string> {
		const t = p.target;
		const archived = await this.archivePersona(t);
		const names = naming(this.house, t);
		const still =
			names.length === 0
				? ""
				: names.length === 1
					? ` ${names[0]}'s persona.md still names ${t}; propose a change to it if that should go too.`
					: ` ${names.join(", ")} still name ${t} in their persona.md; propose a change to each if that should go too.`;
		p.archived = archived;
		this.approved(p, `${cap(this.house.owner.name)} approved your proposal ${p.id}: ${t} is deleted and its directory is in ${archived}.${still}`);
		this.log(`EVENT deleted ${t} to ${archived}`);
		this.kick();
		return archived;
	}

	/** Why the owner cannot delete this persona from its setup page, or undefined when he can. The same checks as a delete proposal. */
	deleteRefusal(id: string): string | undefined {
		try {
			checkDelete(this.house, id, `${this.house.owner.name} asked`, [this.house.owner.id]);
		} catch (err) {
			return (err as Error).message;
		}
		if (this.queue.isRunning(id)) return `${id} is running; delete it when its run ends`;
		return undefined;
	}

	/** Why this computer cannot run a core tool the persona holds (shell and build off a Mac), or undefined. */
	private notHere(tool: string): string | undefined {
		return tool === "shell" || tool === "build" ? hostUnavailable(tool, this.host) : undefined;
	}

	/** What the Setup page's tool switches need to know now. */
	private toggleEnv(): ToggleEnv {
		return {
			house: this.house,
			mcpCheck: () => this.mcpCheck(),
			limits: this.config,
			name: this.displayName,
			release: (plugin, optIn, id) => this.houses.release(plugin, optIn, id),
			waiting: (id) => readPending(this.house).filter((p) => p.target === id).length + readPendingScriptCards(this.house).filter((c) => c.persona === id).length,
			unavailable: (tool: string) => {
				if (tool === "shell" || tool === "build") return ownerUnavailable(tool, this.host);
				if (tool === "browser") {
					const a = this.browsers.availability();
					return a.state === "not_ready" ? a.why : undefined;
				}
				return this.plugins.catalog.get(tool)?.available();
			},
			notHere: (tool: string) => (tool === "shell" || tool === "build" ? ownerUnavailable(tool, this.host) : undefined),
			workspaceFirst: () => this.boxes.availability().state === "ready",
		};
	}

	/** The tools section of a persona's setup JSON: every tool it holds is a switch, fixed, or set by Admin. */
	async toolsSetup(p: Persona) {
		const info: ConvInfo = { kind: "persona", persona: p.id, mcpDeferred: await this.mcpDeferred(p) };
		return viewTools(this.toggleEnv(), p.id, this.tools.toolNames(info, p), CONNECTION_CALL);
	}

	private runsOnEnv(): RunsOnEnv {
		return { house: this.house, mcpCheck: () => this.mcpCheck(), limits: this.config, name: this.displayName, availability: () => this.boxes.availability(), notHere: () => ownerUnavailable("shell", this.host) };
	}

	/** The "Where it works" row of a persona's setup JSON, or undefined for a persona with no shell; see runs-on.ts. */
	runsOnSetup(p: Persona) {
		return runsOnView(this.runsOnEnv(), p);
	}

	/** The owner moves a persona's shell between a container and this Mac from the Setup page. Synchronous from the read to the sweep. */
	setRunsOn(id: string, body: Record<string, unknown> | undefined): { status: number; body: Record<string, unknown> } {
		return changeRunsOn(this.runsOnEnv(), id, body, { ulid, now: this.now, log: this.log, afterWrite: () => this.sweep() });
	}

	private workspaceEnv(): WorkspaceEnv {
		return { house: this.house, workspaces: this.workspaces, jobs: this.bgJobs, log: this.log, name: this.displayName };
	}

	/** The Workspace card of a persona's setup JSON; see workspace-settings.ts. */
	workspaceSetup(p: Persona) {
		return workspaceView(this.workspaceEnv(), p);
	}

	/** The owner's settings, Stop, Close a port or Delete on a persona's Workspace card. */
	workspaceAction(id: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
		return workspaceAction(this.workspaceEnv(), this.personas.personas.get(id), id, body);
	}

	/** The Setup page's forms for a persona's schedule, limits, conversation and instructions; see persona-settings.ts. */
	personaSettingsSetup(p: Persona) {
		return personaSettingsView({ ...this.runsOnEnv(), models: this.modelOptions() }, p);
	}

	/** The house's model entries as the Setup page offers them: the default first. Empty for a runtime given no model settings. */
	private modelOptions() {
		const def = this.defaultModel.settings;
		if (!def) return [];
		return [...this.runModels.values()].map((m) => ({ name: m.name, id: m.ref.modelId, provider: m.settings ? (providerFor(m.settings.kind)?.label ?? m.settings.kind) : "", default: m === this.defaultModel }));
	}

	/** The owner changes a persona's schedule, limits, conversation or instructions from the Setup page. Synchronous from the read to the sweep. */
	setPersonaSettings(id: string, body: Record<string, unknown> | undefined): { status: number; body: Record<string, unknown> } {
		return changePersonaSettings(this.runsOnEnv(), id, body, { log: this.log, afterWrite: () => this.sweep() });
	}

	/** The Setup page's memory form for a persona: memory.md as it is and its hash; see memory-edit.ts. */
	memoryEditSetup(p: Persona) {
		return memoryEditView(this.house, p.id, this.config.memoryChars, this.displayName(p.id));
	}

	/** The owner replaces a persona's memory.md from the Setup page; then what is due moves to its archive, as after a Keep. */
	setMemory(id: string, body: Record<string, unknown> | undefined): { status: number; body: Record<string, unknown> } {
		return setMemoryText(
			{
				house: this.house,
				now: this.now,
				maxChars: this.config.memoryChars,
				name: this.displayName,
				exists: (p) => this.personas.personas.has(p),
				running: (p) => this.queue.isRunning(p) || this.active.has(p),
				openWork: (t) => this.houses.holds(t),
				log: this.log,
				changed: (c) => {
					this.bus.emitBots("memory.changed", c.persona, null, { id: c.id, review: false, shrink: c.shrink === true, edited: true });
					return this.archiveMemory(c.persona, "edit")?.moved?.length ?? 0;
				},
			},
			id,
			body,
		);
	}

	/**
	 * Who is still busy, for a restart: a run, a worker, a build, a scheduled script, an approved call being carried out, or work waiting in the queue.
	 * Empty when nothing is, and then a restart loses nothing. Names are the persona's own for a persona, else what it is.
	 */
	busyWith(): string[] {
		const who = (key: string) => (this.personas.personas.has(key) ? this.displayName(key) : key.startsWith("worker:") ? "a helper" : key.startsWith("build:") ? "a build" : key);
		return [
			...new Set([
				...[...this.active.keys()].map((k) => `${who(k)} is running`),
				...[...this.queue.running].map((k) => `${who(k)} is running`),
				...[...this.queue.pending.keys()].map((k) => `${who(k)} is waiting to run`),
				...[...this.builds.keys()].map(() => "a build is running"),
				...[...this.jobs.running.keys()].map((k) => `the script ${k} is running`),
				...(this.cardRuns.size || this.cardsInFlight.size || this.undoing.size ? ["an approved call is being carried out"] : []),
			]),
		];
	}

	/** On: nothing new starts until it is off again, so a restart that is about to close the runtime does not begin work it would cut off. */
	holdForRestart(on: boolean): void {
		this.restartHold = on;
		if (!on) this.kick();
	}

	/** The Settings page: the model, the plugins and a little of this computer, as this process runs them. Reads only; the plugins' own checks run now. */
	settingsSetup() {
		const personas = [...this.personas.personas.values()].map((p) => ({ id: p.id, name: this.displayName(p.id), tools: p.tools, helperTools: p.workers?.tools ?? [] }));
		return settingsView({
			model: this.opts.modelChoice?.settings,
			modelState: this.model,
			sessionCompactTokens: this.config.sessionCompactTokens,
			plugins: this.plugins,
			pluginsKey: pluginsKey(this.config),
			listed: (this.config.plugins ?? []).map((p) => realOr(p)),
			off: (this.config.pluginsOff ?? []).map((p) => realOr(p)),
			bundled: bundledOn(this.config).map((p) => realOr(p)),
			kept: keptOn(this.config).map((p) => realOr(p)),
			personas,
			repoPlugins: path.resolve(import.meta.dirname, "..", "plugins"),
			sha: this.sha,
			house: this.house.root,
			startedAt: localIso(this.startedAt),
			secrets: this.broker.store.kind === "keychain" ? "keychain" : this.broker.store.kind === "file" ? "file" : "memory",
			home: (this.opts.env ?? process.env).HOME ?? "/",
		});
	}

	private checking?: Promise<{ at: number; body: Record<string, unknown> }>;

	/**
	 * "Check now" on the Settings page: the same request `config check` makes, to the model this process runs. Callers at the same moment share one
	 * request, and an answer under 5 seconds old is reused. When the verdict differs from what the runtime holds, the runtime probes at once so the
	 * status line and the queue follow without waiting for the next scheduled probe. undefined when there is no model block.
	 */
	async checkModel(): Promise<Record<string, unknown> | undefined> {
		const s = this.opts.modelChoice?.settings;
		if (!s) return undefined;
		// Whoever is already asking is waited for, and what it found is the answer when it is under 5 seconds old.
		const last = this.checking ? await this.checking.catch(() => undefined) : undefined;
		if (last && this.now() - last.at < 5_000) return { ...last.body, cached: true };
		const asking = (this.checking = (async () => {
			const found: ProbeResult = await probeModel(s, this.opts.env ?? process.env);
			const differs = found.ok ? this.model !== true : typeof this.model !== "string";
			if (differs) void this.probeNow();
			const at = this.now();
			return { at, body: checkView(found, s, localIso(at), found.ok ? this.heldRefusal() : undefined) };
		})());
		return { ...(await asking).body, cached: false };
	}

	/** The reason runs wait while a refusal is held that a probe would still hold (see probeNow), else undefined. */
	private heldRefusal(): string | undefined {
		const r = this.refused;
		if (!r) return undefined;
		if (r.status === 401 && this.modelKeyNow() === r.key) return refusedWhy(401);
		if (r.status === 402 && this.now() - r.at < PAYMENT_HOLD_MS) return refusedWhy(402);
		return undefined;
	}

	/** The owner turns one `bots.tools` opt-in on or off from the Setup page; see tool-toggles.ts. Synchronous from the read to the sweep. */
	setTool(id: string, body: Record<string, unknown> | undefined): { status: number; body: Record<string, unknown> } {
		return changeTool(this.toggleEnv(), id, body, { ulid, now: this.now, log: this.log, afterWrite: () => this.sweep() });
	}

	/** The owner gives an MCP app to a persona, or takes it away, from the Apps page; see app-grants.ts. Synchronous from the read to the sweep. */
	setGrant(id: string, body: Record<string, unknown> | undefined): { status: number; body: Record<string, unknown> } {
		return changeGrant(this.toggleEnv(), id, body, (n) => this.broker.get(n)?.type === "mcp", { ulid, now: this.now, log: this.log, afterWrite: () => this.sweep() });
	}

	/** Each persona's row under an MCP app on the Apps page: whether it holds it, and what giving it would say first. */
	grantRows(server: string): GrantRow[] {
		return appGrantRows(this.toggleEnv(), server, [...this.personas.personas.keys(), ...this.personas.errors.keys()].sort());
	}

	/** The owner deletes a persona himself: no proposal, the same archive and cleanup as an approved one. `confirm` must be its id. */
	async deletePersona(id: string, confirm: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
		if (!PERSONA.test(id)) return { status: 400, body: { error: "bad persona id" } };
		if (!fs.existsSync(path.join(this.house.personaDir(id), "persona.md"))) return { status: 404, body: { error: `no persona ${id}` } };
		if (confirm !== id) return { status: 400, body: { error: `confirm must be the persona id, ${id}` } };
		const why = this.deleteRefusal(id);
		if (why) return { status: id === ADMIN ? 403 : 409, body: { error: why } };
		const archived = await this.archivePersona(id);
		this.log(`EVENT deleted ${id} to ${archived} (by ${this.house.owner.id})`);
		// The list the page reloads next must already lack it.
		this.sweep();
		this.kick();
		return { status: 200, body: { ok: true, persona: id, archived_to: archived } };
	}

	/**
	 * The owner's import of a shared persona (src/persona-share.ts), from the page or the CLI: a persona card on Approvals, never a write.
	 * No persona's tool reaches this.
	 */
	importPersona(bundle: Bundle, as?: string): { status: number; body: Record<string, unknown> } {
		let plan;
		try {
			plan = planImport(
				bundle,
				{
					house: this.house,
					mcpCheck: this.mcpCheck(),
					limits: this.config,
					hasSecret: (n) => fs.existsSync(path.join(secretsDir(), n)),
					scriptProblem: (s) => scriptProblem(this.house.root, s),
					shellProblem: (p) => shellPathProblem(this.house.root, p),
				},
				as,
			);
		} catch (err) {
			return { status: 400, body: { error: escapeControls(String((err as Error).message).split("\n")[0]) } };
		}
		const p = importProposal(plan, this.house.owner.id, this.now());
		writePending(this.house, p);
		this.log(`EVENT import ${p.id} ${p.target} from ${plan.source}`);
		this.bus.emitBots("approval.added", ADMIN, null, { id: p.id, kind: "persona" });
		return { status: 200, body: { ok: true, id: p.id, target: p.target, skills: plan.skills.map((s) => s.name), notes: plan.notes, warnings: plan.warnings } };
	}

	/** Marks a persona's conversation archived in the index, so a persona re-created under its id gets a fresh one. */
	private async archiveIndex(persona: string): Promise<void> {
		await this.harness.commit(async (tx) => {
			const ix = await tx.doc(IndexDoc);
			const last = ix.personas[persona]?.at(-1);
			if (last && !last.archived) Object.assign(last, { archived: true, ended: this.now(), reason: "deleted" });
		}, context);
	}

	/**
	 * Recovery, each sweep: an index entry whose persona directory is gone is archived; a write whose target already
	 * holds its content, or a delete whose directory is gone, is finished approved; an approved delete whose persona no
	 * longer runs is carried out.
	 */
	private async reconcile(): Promise<void> {
		// Each kind on its own: one that keeps failing (a bad file, a folder that cannot be written) must not starve the kinds after it.
		const step = async (name: string, f: () => unknown): Promise<void> => void (await this.attempt(`reconcile ${name}:`, f));
		await step("archives", async () => {
			const idx = await this.harness.snapshot(IndexDoc, context);
			for (const [persona, list] of Object.entries(idx?.personas ?? {})) {
				const last = list.at(-1);
				if (last && !last.archived && !fs.existsSync(this.house.personaDir(persona)) && !this.house.isThere(persona) && !this.queue.isRunning(persona)) await this.archiveIndex(persona);
			}
		});
		// Only an answer the owner gave (approved_at) is carried out; file state alone never counts as one.
		await step("proposals", async () => {
			for (const p of readPending(this.house)) {
				if (!p.approved_at) continue;
				let now: string | null = null;
				try {
					now = fs.readFileSync(path.join(this.house.personaDir(p.target), "persona.md"), "utf8");
				} catch {}
				if (p.action === "write") {
					if (now === p.content || now === p.base) this.applyWrite(p);
					else this.stale(p, `${proposalFile(p)} changed since this was proposed`);
				} else if (!this.queue.isRunning(p.target)) {
					if (!fs.existsSync(this.house.personaDir(p.target))) this.approved(p, `${cap(this.house.owner.name)} approved your proposal ${p.id}: ${p.target} is deleted.`);
					else if (now !== p.base) this.stale(p, `personas/${p.target}/persona.md changed since this was approved`);
					else await this.applyDelete(p);
				}
			}
		});
		await step("cards", () => this.reconcileCards());
		await step("goals", () => this.goals.reconcile());
		await step("script cards", () => this.reconcileScriptCards());
		await step("limits", () => this.reconcileLimits());
		await step("about cards", () => reconcileAbout(this.aboutEnv()));
		await step("browser cards", () => this.browserCards.reconcile((persona) => this.active.get(persona)?.run.messages, (persona) => this.active.get(persona)?.run.runId));
	}

	/** POST /api/runs and `cli run`: a manual run at the owner's priority. */
	runNow(persona: string): void {
		this.queue.push(persona, "manual", this.now());
		this.kick();
	}

	todayRecords() {
		return readDay(this.house.runsDir(), localDate(this.now()));
	}

	/** What was kept of a run whose session was pruned (src/session-prune.ts): the text recall reads, or undefined when there is none. */
	prunedTranscript(rec: RunRecord): string | undefined {
		if (rec.conversation_id === undefined || rec.build) return undefined;
		const text = keptTranscript(this.house.runsDir(), rec.id);
		return text === undefined ? undefined : this.scrubKeys(text);
	}

	/** The run's transcript from its conversation; undefined for a record without one (an opencode run) or whose session was pruned. */
	async transcript(rec: RunRecord): Promise<TxMessage[] | undefined> {
		if (rec.build) return buildTranscript(this.house, rec);
		if (rec.conversation_id === undefined || rec.submission_id === undefined) return undefined;
		const conv = await this.harness.conversation(rec.conversation_id as ConversationId, context);
		const sub = await this.harness.submission(rec.submission_id as SubmissionId, context);
		if (!conv || !sub) return undefined;
		const s = await sub.status(context);
		if (!s.entry) return [];
		// A steer can carry the run past its first answer, so while it goes there is no end yet, and after it the record says where it was.
		const end = rec.status === "running" ? undefined : rec.last_answer !== undefined ? (rec.last_answer ?? undefined) : s.status === "done" ? s.answer : undefined;
		const entries = await runEntries(conv, s.entry, end as EntryId | undefined, context);
		// The session keeps a failed turn's error as the server sent it, and a proxy may have echoed the key into it.
		return toTranscript(entries, rec.status === "running" ? undefined : (rec.outcome ?? rec.status), (t) => this.scrubKeys(t));
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.closing = true;
		if (this.timer) clearInterval(this.timer);
		if (this.watchdog) clearInterval(this.watchdog);
		clearTimeout(this.probeTimer);
		for (const w of this.watchers) w.close();
		while (this.ticking) await this.ticking;
		await this.jobs.close();
		this.cardAbort.abort();
		await Promise.all(this.cardRuns);
		await this.goals.close();
		await this.browsers.closeAll();
		await this.boxes.closeAll();
		await this.bgJobs.close();
		this.recall.close();
		await this.workspaces.closeAll();
		// A build stops where it is (its processes killed); the next start fails or resumes the phase it was in.
		for (const j of this.builds.values()) j.abort.abort();
		await Promise.all([...this.builds.values()].map((j) => j.done));
		await this.harness.close(context);
		await this.mcp.close();
		await this.proxy.close();
		clearPluginPaths(this.pluginDirs);
	}
}
