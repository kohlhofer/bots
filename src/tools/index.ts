// One `bots` extension: every tool the house has, the house section of the system prompt (built from the tools the
// conversation actually has), memory, schedules and skills sections fixed per context, and a beforeTool hook that blocks any call outside the conversation's own set. Each
// conversation is configured with exactly toolsFor(...): the model is never offered anything else, and the hook is
// defense in depth.
import type { Context } from "@earendil-works/chord/context";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { defineExtension, GenerationTask, hook, section, ToolTask, type HookApi, type JsonObject, type PromptInput, type ToolRegistration } from "@earendil-works/pi-durable";
import type { ConvInfo } from "../docs.ts";
import { ConvDoc, RunDoc, type RunState } from "../docs.ts";
import { keepResult } from "../kept-results.ts";
import { readDetails, requestCard } from "../approval.ts";
import { GRANT_PER_HOUR, matchGrant, nearGrant, newNames, readGrants, recordRan, recordUse, useGrant, type Call, type Grant } from "../grants.ts";
import { recordDecision, type DecisionInput } from "../decisions.ts";
import { CALL_CHECKS_PER_RUN, checkCall } from "../call-check.ts";
import { roomAt, SAVE_TOOLS, stopFor, type Budget } from "../budget.ts";
import { calibrationOf, noteText, noted, planClear, readClass, sizeOf, type ClearView } from "../clear.ts";
import { ADMIN, CORE_OPT_INS, effectiveRunsOn, type Persona } from "../persona.ts";
import type { Declared, Reserved } from "../plugin.ts";
import { loadOwn } from "../own-schedule.ts";
import { readSettings } from "../workspace-settings.ts";
import { hasArchive } from "../memory-archive.ts";
import { houseSection, memorySection, schedulesSection, UPKEEP_TOOLS, workerSection } from "../prompt.ts";
import { listSkills, skillsSection } from "../skills.ts";
import { REFLECT_TOOLS } from "../reflect.ts";
import { MCP_CALL, MCP_SEARCH, toolName } from "../mcp.ts";
import { adminTools, type AdminEnv } from "./admin.ts";
import { caller, personaOf as personaIdOf, text, type ToolEnv } from "./common.ts";
import { shellTool } from "./shell.ts";
import { browserTool } from "./browser.ts";
import { CONNECTION_CALL, connectionLines, connectionTool, defHash, taint, unwrap as unwrapConnection } from "./connections.ts";
import { fileTools } from "./files.ts";
import { mcpTools } from "./mcp.ts";
import { spawnTool } from "./spawn.ts";
import { buildTools } from "./build.ts";
import { scriptTools } from "./script.ts";
import { houseTools, moreHouseTools } from "./house.ts";
import { skillTools } from "./skills.ts";
import { problemTools } from "./problems.ts";
import { reportTool } from "./report.ts";
import { surfaceTools } from "./surface.ts";
import { showTool } from "./show.ts";
import { aboutTool } from "./about.ts";
import { aboutSection, readAbout } from "../about.ts";
import { docsTool } from "./manual.ts";
import { BROWSED_REFUSAL, saveBlock } from "./save-rule.ts";
import { escapeControls } from "../text.ts";

// Test hook for the crash tests, off unless set: BOTS_TEST_TOOL_DELAY=bots_remember=30 holds that tool 30 s before it runs.
const delays: Record<string, number> = Object.fromEntries(
	(process.env.BOTS_TEST_TOOL_DELAY ?? "")
		.split(",")
		.filter(Boolean)
		.map((kv) => [kv.split("=")[0], Number(kv.split("=")[1]) * 1000]),
);

/** Logs the start of every call (the crash tests wait on it) and applies the test delay. */
function traced<T extends ToolRegistration>(env: ToolEnv, tool: T): T {
	return {
		...tool,
		execute: async (args, api, context) => {
			env.log(`EVENT tool-exec ${tool.name}`);
			if (delays[tool.name])
				await new Promise<void>((resolve) => {
					const t = setTimeout(resolve, delays[tool.name]);
					context.abortSignal?.addEventListener("abort", () => {
						clearTimeout(t);
						resolve();
					});
				});
			if (context.abortSignal?.aborted) throw new Error("aborted");
			return tool.execute(args, api, context);
		},
	} as T;
}

/**
 * What the core does around every call of a plugin's tool, from what the plugin declared: a tool that brings in outside text marks the run
 * tainted before it runs (a call in a run only; it commits first, so a crash cannot leave the text in without the mark), and the call is
 * logged with what the plugin said it does. The plugin's own code runs last, with the real api.
 */
function governed(env: ToolEnv, declared: Declared, tool: ToolRegistration): ToolRegistration {
	return {
		...tool,
		execute: async (args, api, context) => {
			// What the plugin says now, not at start: a program installed or removed since is seen at once. A tool that cannot run neither runs nor marks the run.
			const why = declared.available();
			if (why) return { ...text(`Not run: ${tool.name} cannot run now: ${why} Do not retry; tell ${env.house.owner.id} with bots_ask what it should do.`), isError: true } as never;
			const c = await caller(api, context);
			if (declared.taints && c.run) await taint(api as never, context);
			env.log(`EVENT plugin ${declared.plugin}/${tool.name} ${personaIdOf(c) ?? c.conv.worker ?? "-"} ${c.run?.runId ?? "-"} ${declared.effect}${declared.taints ? " taints" : ""}`);
			return tool.execute(args, api, context);
		},
	} as ToolRegistration;
}

/** What every persona holds, the admin too: messages, memory, recall, its own schedules and skills, and a card for About you. */
export const HOUSE_TOOLS = ["bots_send", "bots_remember", "bots_ask", "bots_rewrite_memory", "bots_schedule_set", "bots_schedule_remove", "recall", "bots_skill_save", "bots_skill_read", "bots_skill_delete", "bots_about_propose", "bots_problem_outcome", "bots_report_failure", "bots_docs"] as const;
/** The two tools that show the owner a question with buttons or a form in the chat (src/surface.ts): every persona holds them, the admin too, a worker never. */
export const SURFACE_TOOLS = ["bots_ui_choice", "bots_ui_form"] as const;
/** The tool that shows the owner a display block in the chat (src/block.ts): every persona holds it, the admin too, a worker never. */
export const DISPLAY_TOOLS = ["bots_show"] as const;
/** The file tools, on a persona's work folder and a worker's own; the admin gets only the reading two. */
export const FILE_TOOLS = ["read_file", "write_file", "edit_file", "list_files"] as const;
/** What only the admin holds. */
export const ADMIN_TOOLS = ["bots_persona_read", "bots_persona_options", "bots_persona_propose", "bots_persona_delete", "bots_app_propose", "bots_git_propose", "bots_settings_read", "bots_settings_propose"] as const;
/** The tools a core opt-in in `bots.tools` gives besides its own name (build and script_propose are not tools themselves), in the order toolNames lists them. A plugin's opt-in gives its own (PluginOptIn). */
export const OPT_IN_GIVES = { build: ["build_status"], script_propose: ["bots_script_propose"] } as const;

/**
 * What a plugin's tool may not be called: every name the core registers (a test checks that this covers them) and the prefixes the core and the MCP
 * servers use (`bots_`, and `<server>_` for each server or connection that is an MCP server). A new core tool takes only a `bots_` name or one listed here.
 */
export function reservedNames(servers: Iterable<string>): Reserved {
	return {
		names: new Set<string>([...HOUSE_TOOLS, ...SURFACE_TOOLS, ...DISPLAY_TOOLS, ...FILE_TOOLS, ...ADMIN_TOOLS, ...CORE_OPT_INS, ...Object.values(OPT_IN_GIVES).flat(), "bots_spawn", "build_status", MCP_SEARCH, MCP_CALL, CONNECTION_CALL, "browser", "shell", "n8n"]),
		// A server name with a dot or other odd character reaches the model sanitised (mcp.ts toolName), so that prefix is reserved too.
		prefixes: ["bots_", ...new Set([...servers].flatMap((s) => [`${s}_`, toolName(s, "")]))],
	};
}

/**
 * What outlives a run in a persona's own head: its memory, its skills and its schedule (a removal is a change to them too; a schedule's note later
 * fires as a message into a clean run). Blocked in an untrusted run of a persona holding a gated tool, and in a run that opened a web page or read
 * outside text by save-rule.ts's rule. bots_remember holds its note instead, and bots_ask keeps no memory line, by the same rule, unless the
 * owner's standing keep lets the line in.
 */
const SAVED = ["bots_remember", "bots_rewrite_memory", "bots_skill_save", "bots_skill_delete", "bots_schedule_set", "bots_schedule_remove", "bots_problem_outcome"];
/**
 * The saves the tool itself holds for the owner's Keep in such a run rather than being refused here: a note (src/notes.ts), and a change to a
 * skill or the schedule (src/held-saves.ts). A run that opened a web page still has every one but the note refused.
 */
const HELD = ["bots_remember", "bots_skill_save", "bots_skill_delete", "bots_schedule_set", "bots_schedule_remove"];

/**
 * What an untrusted run of a persona holding a gated tool is told when it tries to rewrite memory or record an outcome: why, that a later run someone else
 * starts is refused the same way, and the one way through (the owner asked in words, and a run he starts saves it).
 */
export function notSaved(origin: { from: string } | undefined, owner: { id: string; name: string }): string {
	const from = origin?.from;
	const who =
		from === owner.id
			? `not every message that started it is ${owner.name}'s own`
			: from && from !== "bots"
				? `${from} started it, not ${owner.name}`
				: `${owner.name} did not start it (a schedule, a notice or an answer on a page did)`;
	const waiting = from && from !== "bots" && from !== owner.id ? ` ${from} is waiting: tell them with bots_send that it was not saved, why, and that ${owner.name} has been asked.` : "";
	return (
		`Not saved: this run may not rewrite memory or record an outcome. Finish the task without it.` +
		` Why: ${who}, and you hold a tool that acts outside the house, so what this run saved could later steer that tool.` +
		` Every run ${owner.name} does not start alone is refused the same way, so do not promise to save it in a later run.` +
		` A note with bots_remember, a skill or a schedule change is held for ${owner.name}'s Keep instead. If more is worth keeping, ask ${owner.id} with bots_ask, giving what you would save word for word; a run ${owner.name} starts can save it.` +
		waiting
	);
}

export function botsExtension(env: AdminEnv) {
	/** Words checks made per run (src/call-check.ts), so a run cannot ask the model without end; a run's count goes when it ends (endRun). */
	const callChecks = new Map<string, number>();
	/** Runs whose context was measured once at their first tool call (see the stop line's warning). */
	const sized = new Set<string>();
	/**
	 * A use a grant or the owner's words wrote for a call that has not answered yet, by conversation and call id: afterTool writes how it ended
	 * (src/grants.ts recordRan), which Undo needs. Lost in a restart, which leaves that use with no Undo.
	 */
	const usesOpen = new Map<string, { use: string; source: "grant" | "words"; persona: string; run: string; op: string }>();
	const h = houseTools(env);
	const m = moreHouseTools(env);
	const f = fileTools(env);
	const a = adminTools(env);
	const sk = skillTools(env);
	const pr = problemTools(env);
	const bt = buildTools(env);
	const mt = mcpTools(env);
	const scr = scriptTools(env);
	const ui = surfaceTools(env);
	const list: ToolRegistration[] = [h.send, h.remember, h.recall, m.ask, m.rewrite, m.scheduleSet, m.scheduleRemove, sk.save, sk.read, sk.del, pr.outcome, reportTool(env), f.readFile, f.writeFile, f.editFile, f.listFiles, shellTool(env), browserTool(env), a.read, a.options, a.propose, a.del, a.app, a.git, a.settingsRead, a.settingsPropose, spawnTool(env), bt.build, bt.status, mt.search, mt.call, connectionTool(env), scr.propose, ui.choice, ui.form, showTool(env)] as ToolRegistration[];
	list.push(aboutTool(env) as ToolRegistration, docsTool(env) as ToolRegistration);
	const all = Object.fromEntries(list.map((t) => [t.name, traced(env, t)])) as Record<string, ToolRegistration>;
	/** What the core registers itself, before any plugin: a test holds reservedNames() to cover it. */
	const coreNames = Object.keys(all);
	for (const p of env.plugins?.tools ?? []) all[p.name] = traced(env, governed(env, env.plugins!.catalog.get(p.name)!, p.tool));
	/** The guide lines of the plugins' tools; the house and worker sections list them with the core's. */
	const guides = Object.fromEntries([...(env.plugins?.catalog ?? [])].map(([n, d]) => [n, d.guide]));
	/** A worker holds a tool only when an installed plugin gives it and allows workers to have it: never a core tool. */
	const workerMay = (n: string) => env.plugins?.catalog.get(n)?.workers === true;

	/**
	 * The tools a conversation gets, by construction. A persona: the house tools, the two surface tools, the file tools and its opt-ins; the
	 * admin: the house tools, the surface tools, its three admin tools and read-only file tools; a worker (its parent persona given): the
	 * file tools on its own folder and the parent's workers.tools.
	 */
	function toolNames(conv: ConvInfo, persona: Persona | undefined): string[] {
		if (!persona) return [];
		const optIn = (names: string[]) => names.filter((n) => all[n]);
		// What persona.md names is offered only when it is a core opt-in or a plugin's tool, never because a core tool of that name exists. A plugin's
		// opt-in is not a tool itself, and a tool an opt-in gives is never offered by its own name: the opt-in's tools come with the others an opt-in gives.
		const named = (names: string[]) => optIn(names.filter((n) => (CORE_OPT_INS as readonly string[]).includes(n) || (env.plugins?.catalog.has(n) && !env.plugins.catalog.get(n)!.member && !env.plugins.catalog.get(n)!.gives)));
		// What the opt-ins give, in one place after the named tools: build's, then each plugin opt-in's (in persona.md's order), then script_propose's.
		// The order is what tasks had when they were the core's, so a persona's tool list did not move when they became a plugin.
		const gives = (persona: Persona) => [
			...(persona.tools.includes("build") ? OPT_IN_GIVES.build : []),
			...persona.tools.flatMap((n) => [...(env.plugins?.catalog.get(n)?.gives ?? [])]),
			...(persona.tools.includes("script_propose") ? OPT_IN_GIVES.script_propose : []),
		];
		if (conv.kind === "worker") return [...FILE_TOOLS, ...named(persona.workers?.tools ?? []).filter(workerMay)];
		if (conv.kind !== "persona") return [];
		if (persona.id === ADMIN) return [...HOUSE_TOOLS, ...SURFACE_TOOLS, ...DISPLAY_TOOLS, ...optIn([...ADMIN_TOOLS]), "read_file", "list_files"];
		return [
			...HOUSE_TOOLS,
			...SURFACE_TOOLS,
			...DISPLAY_TOOLS,
			...FILE_TOOLS,
			...optIn(persona.workers ? ["bots_spawn"] : []),
			...named(persona.tools),
			// build comes with build_status, script_propose with the tool bots_script_propose. The admin
			// (returned above) and workers get none of these.
			...optIn(gives(persona)),
			// MCP tools of the servers that are up, or the fixed pair for a persona with many; workers and the admin get none.
			// A persona with grants in bots.connections gets the one fixed tool; the admin (returned above) and workers none.
			...optIn(Object.keys(persona.connections).length ? [CONNECTION_CALL] : []),
			...(persona.mcp.length && conv.mcpDeferred ? [MCP_SEARCH, MCP_CALL] : (env.mcp?.toolNames(persona.mcp) ?? [])),
		];
	}
	const toolsFor = (conv: ConvInfo, persona: Persona | undefined): ToolRegistration[] =>
		toolNames(conv, persona)
			.map((n) => all[n] ?? env.mcp?.tool(n))
			.filter((t): t is ToolRegistration => !!t);

	/** The persona a persona conversation belongs to; undefined for a worker's. */
	const personaOf = async (input: PromptInput, context: Context): Promise<Persona | undefined> => {
		const conv = await input.read.snapshot(ConvDoc, input.conversationId, context);
		return conv?.kind === "persona" && conv.persona ? env.personas().personas.get(conv.persona) : undefined;
	};

	/** Why this computer cannot run a shell or a build, for the house section: empty on a Mac. */
	const notHere = (): { shell?: string; build?: string } => {
		const shell = env.notHere?.("shell");
		const build = env.notHere?.("build");
		return { ...(shell ? { shell } : {}), ...(build ? { build } : {}) };
	};

	/** Runs whose clear failed: their credit is 0 from then on, so the stop line binds as it did before elision. */
	const clearFailed = new Set<string>();
	/** Elision runs in a run that is not over and is not an upkeep's save turn (which only saves), and where the runtime gives access to the context. */
	const clearingOn = (run: RunState | undefined): boolean => !!run && !run.reported && !run.triggers.includes("upkeep") && !clearFailed.has(run.runId) && !!env.clearContext;
	const isRead = readClass({ isGated: (s, t) => env.gate.isGated(s, t), isWrite: (c, o) => env.gate.isWrite(c, o), origin: (n) => env.mcp?.origin(n) }, MCP_CALL, CONNECTION_CALL);
	/** The tokens the elision would take off a context of `size` now: counted before a call or a cut, so a run is not stopped for what the round's end will clear. */
	const credit = (view: ClearView, run: RunState | undefined, size: number, budget: Budget): number => (clearingOn(run) ? (planClear(view, size, budget, isRead)?.freed ?? 0) : 0);
	/** The budget of the model a conversation runs on: its persona's (a worker's parent's), else the default. */
	const budgetIn = (conv: ConvInfo): Budget => env.budgetOf?.(conv.kind === "worker" ? conv.parent : conv.persona) ?? env.budget;

	const extension = defineExtension({
		name: "bots",
		tools: Object.values(all),
		sections: [
			section(
				"house",
				async (input, context) => {
					const conv = await input.read.snapshot(ConvDoc, input.conversationId, context);
					const names = input.agent.tools.map((t) => t.name);
					if (conv?.kind === "worker") return workerSection(env.house.owner, names, env.config.memoryChars, guides);
					const persona = conv?.persona ? env.personas().personas.get(conv.persona) : undefined;
					const mcp = persona?.mcp.length && persona.id !== ADMIN ? env.mcp?.describe(persona.mcp) : undefined;
					const lines = persona && persona.id !== ADMIN && env.broker && Object.keys(persona.connections).length ? connectionLines(persona.connections, env.broker.config, env.gate.isWrite, env.house.owner) : [];
					return houseSection(env.house.owner, names, env.config.memoryChars, mcp, persona?.session, persona?.shell, lines, persona ? effectiveRunsOn(persona) : "mac", guides, notHere(), persona && effectiveRunsOn(persona) === "workspace" ? { web: readSettings(env.house, persona.id).web } : {});
				},
				{ tag: false },
			),
			// Fixed per context: what the context already shows stays, so a bots_remember or a schedule change never rewrites
			// the prompt head (and oMLX's prefix cache) between runs. A reset or a compaction starts a context that shows
			// nothing, and they render afresh.
			section(
				"memory",
				async (input, context) => {
					if (input.shown.memory !== undefined) return input.shown.memory;
					const persona = await personaOf(input, context);
					return persona ? memorySection(env.house.memory(persona.id), env.config.memoryChars, { now: env.now(), archive: hasArchive(env.house, persona.id) }) : undefined;
				},
				{ tag: false },
			),
			section(
				"schedules",
				async (input, context) => {
					if (input.shown.schedules !== undefined) return input.shown.schedules;
					const persona = await personaOf(input, context);
					return persona ? schedulesSection(env.house.owner, persona.schedule, loadOwn(env.house.personaDir(persona.id), env.now())) : undefined;
				},
				{ tag: false },
			),
			section(
				"skills",
				async (input, context) => {
					if (input.shown.skills !== undefined) return input.shown.skills;
					const persona = await personaOf(input, context);
					return persona ? skillsSection(env.house.owner, listSkills(env.house, persona.id)) : undefined;
				},
				{ tag: false },
			),
			// A profile rendered when empty too: returning nothing would add this section mid-context once a line is approved.
			section(
				"about",
				async (input, context) => {
					if (input.shown.about !== undefined) return input.shown.about;
					return (await personaOf(input, context)) ? aboutSection(env.house.owner, readAbout(env.house)) : undefined;
				},
				{ tag: false },
			),
		],
		hooks: [
			hook(ToolTask, {
				beforeTool: async (call, api, context) => {
					const conv = (await api.snapshot(ConvDoc, api.conversationId, context)) ?? {};
					const owner = conv.kind === "worker" ? conv.parent : conv.persona;
					const persona = owner ? env.personas().personas.get(owner) : undefined;
					if (!toolNames(conv, persona).includes(call.name)) return { block: `${call.name} is not one of your tools` };
					// mcp_call carries the real call: refuse one outside this persona's entries before anything else, then gate what it
					// names, so a card shows and hashes the real server, tool and arguments and nothing below can see only "mcp_call".
					const inner = call.name === MCP_CALL ? (env.mcp?.unwrap(persona?.mcp ?? [], call.arguments) ?? { refused: "MCP is not set up." }) : undefined;
					if (inner && "refused" in inner) return { block: inner.refused };
					// connection_call is read the same way: refused outside the grants, and a write is gated below as an MCP call is.
					const conn = call.name === CONNECTION_CALL && env.broker ? unwrapConnection(env.broker.config, persona?.connections ?? {}, env.gate.isWrite, call.arguments as { connection?: unknown; operation?: unknown; args?: unknown }, env.house.owner) : undefined;
					if (conn && "refused" in conn) return { block: conn.refused };
					// A session upkeep turn keeps the conversation's tools (so the prompt head stays) and may only save.
					const run = (await api.snapshot(RunDoc, api.conversationId, context))?.current;
					// bots gave up on this run (it did not end after its abort) and its record says it failed: nothing it still tries may happen.
					if (run && (run.reported || env.isOver?.(run.runId))) return { block: "This run is over: bots gave up on it. No tool runs in it any more." };
					if (run && !run.reported && run.triggers.includes("upkeep") && !UPKEEP_TOOLS.includes(call.name))
						return { block: `Not now: this turn is for saving to memory. Only ${UPKEEP_TOOLS.join(", ")} work in it.` };
					// A weekly review keeps the tools too, and may only work on memory and skills.
					if (run && !run.reported && run.triggers.includes("reflect") && !REFLECT_TOOLS.includes(call.name))
						return { block: `Not now: this is your weekly review. Only ${REFLECT_TOOLS.join(", ")} work in it; send nothing.` };
					if (conv.kind === "persona" && persona) {
						// Fresh only when the run started fresh (its stamped session) and persona.md still says so: a change of bots.session mid-run
						// does not make a continuous context, which holds earlier runs' text, a fresh one. A run with no stamp is not fresh.
						const fresh = run?.session === "fresh" && persona.session === "fresh";
						// A page can carry instructions meant for the persona: once a run has opened one it saves nothing of its own. The browser is for
						// fresh personas only (persona.ts), so no later run, upkeep or review of the conversation has the page in context.
						// bots_remember is not blocked here: it holds the note for the owner instead (src/notes.ts), by the same rule (save-rule.ts). Its
						// skills and schedule stay refused: a note is one line the owner reads, and the page's words should not reach standing instructions.
						if (run?.browsed === true && SAVED.includes(call.name) && call.name !== "bots_remember")
							return { block: BROWSED_REFUSAL };
						// What a run read from outside (a connection, the browser, a plugin tool that brings in text) could later steer a tool that acts outside the house:
						// a persona that holds one (a gated MCP tool, a connection write or a plugin write) saves nothing in that run, whoever started it. Text saved by an earlier run, which was not marked, is not counted.
						// A skill or schedule change is held by its tool too (src/held-saves.ts), as a note is.
						if (run?.tainted === true && SAVED.includes(call.name) && !HELD.includes(call.name) && saveBlock(env, run, persona) === "tainted")
							return { block: `Not saved: this run read text from outside, and ${persona.id} holds a tool that acts outside the house, so what it saved could later steer that tool. Finish the task without saving, and say what is worth keeping in your answer.` };
						// A standing grant the owner made from a card (src/grants.ts) lets a gated call run without one, in any run but one that opened a web page.
						// Past its hourly cap the call asks on a card again, with the reason told to the persona after the card's words.
						let capped = "";
						// The decision log (src/decisions.ts): each allowance, refusal and card of the gate, written here, before the call runs.
						const decide = (d: Omit<DecisionInput, "persona" | "run">) => recordDecision(env.house, { persona: persona.id, run: run?.runId ?? "", ...d }, env.now());
						const free = run?.trusted === true && fresh;
						/** Why a gated call is not free in this run, for its card's line. */
						const whyAsk = (taintedHere: boolean): string =>
							!run ? "no run on record" : run.browsed === true ? "this run opened a web page" : run.trusted !== true ? `${env.house.owner.name} did not start this run alone` : !fresh ? "a continuous session holds earlier runs' text" : taintedHere ? "this run read outside text through a connection" : "";
						// A grant bound to a workflow's version reads the workflow now, as an approval does, and holds only while it is unchanged.
						const current = async (g: Grant) => {
							if (!env.mcp || !g.details) return false;
							const { details } = await readDetails(env.mcp, g.server, g.tool, inner?.args ?? (call.arguments as JsonObject));
							return details?.updatedAt === g.details.updatedAt && details.version === g.details.version;
						};
						const opened = (use: string, source: "grant" | "words", c: Call) => {
							if (usesOpen.size >= 1000) usesOpen.clear();
							usesOpen.set(`${api.conversationId}\0${call.id}`, { use, source, persona: c.persona, run: run?.runId ?? "", op: `${c.server}/${c.tool}` });
						};
						const granted = async (c: Call): Promise<boolean> => {
							const op = `${c.server}/${c.tool}`;
							if (run?.browsed === true) {
								const would = matchGrant(readGrants(env.house), c);
								if (would) decide({ kind: "grant-refused", source: "grant", op, grant: would.id, reason: "this run opened a web page", args: c.args });
								return false;
							}
							const g = await useGrant(env.house, { ...c, run: run?.runId ?? "" }, env.now(), current);
							// useGrant wrote the use as the decision log's `allowed` line (src/grants.ts recordUse).
							if (g && "grant" in g) {
								opened(g.use, "grant", c);
								env.log(`EVENT grant-used ${g.grant.id} ${c.persona} ${c.server}/${c.tool} run ${run?.runId ?? "-"}`);
								return true;
							}
							if (g && "capped" in g) {
								capped = ` (Your standing permission for it has run ${GRANT_PER_HOUR} times in the last hour, so this one asks.)`;
								decide({ kind: "grant-refused", source: "grant", op, grant: g.capped.id, reason: `it ran ${GRANT_PER_HOUR} times in the last hour`, args: c.args });
							}
							if (g && "changed" in g) {
								capped = " (Your standing permission was for the workflow as it was then; it has changed since, so this one asks.)";
								decide({ kind: "grant-refused", source: "grant", op, grant: g.changed.id, reason: "the workflow changed since it was granted", args: c.args });
							}
							const near = g ? undefined : nearGrant(readGrants(env.house), c);
							if (near) {
								if (near.why === "names")
									capped = near.grant.names
										? ` (Your standing permission was for a call without ${newNames(near.grant, c.args).slice(0, 5).map((k) => escapeControls(k).slice(0, 60)).join(", ")}, so this one asks.)`
										: " (Your standing permission does not say which arguments it was given for, so this one asks; approving it settles that.)";
								decide({ kind: "grant-refused", source: "grant", op, grant: near.grant.id, reason: near.why === "names" ? "it has an argument the grant's card did not have" : "the operation's definition changed since it was granted", args: c.args });
							}
							// The words check (src/call-check.ts): only where the run would be free but for what it read through a connection.
							if (!run || run.trusted !== true || !fresh || run.tainted !== true || !env.check || !env.modelReady?.()) return false;
							const n = callChecks.get(run.runId) ?? 0;
							if (n >= CALL_CHECKS_PER_RUN) return false;
							callChecks.set(run.runId, n + 1);
							const v = await checkCall({ house: env.house, now: env.now, log: env.log, check: env.check, modelReady: env.modelReady, ...(env.checkMs ? { checkMs: env.checkMs } : {}) }, { id: persona.id, body: env.personas().personas.get(persona.id)?.body ?? persona.body }, run, c);
							env.log(`EVENT call-check ${c.persona} ${c.server}/${c.tool} run ${run.runId} ${v.run ? "run" : "card"}`);
							if (!v.run) {
								capped = ` (${env.house.owner.name}'s words in this run did not cover it: ${v.why})`;
								decide({ kind: "refused", source: "words", op, reason: v.why, args: c.args });
								return false;
							}
							// The use is the decision log's `allowed` line, with the entry it quoted and never the quote.
							opened(recordUse(env.house, { ...c, run: run.runId }, "words", env.now(), { source: v.source }), "words", c);
							return true;
						};
						// A write through a connection asks unless the owner alone started a fresh persona's run and nothing outside came back through a connection in it.
						if (conn && !("refused" in conn)) {
							const op = `${conn.connection}/${conn.operation}`;
							// A read is not logged: one line per read would flood a persona that works through an inbox.
							if (!conn.write) {
								/* a read runs */
							} else if (free && run?.tainted !== true) decide({ kind: "allowed", source: "gate", op, reason: "trusted", args: conn.args });
							else if (!(await granted({ persona: persona.id, server: conn.connection, tool: conn.operation, args: conn.args, via: "connection", def_hash: defHash(conn.def, conn.op) })))
								return {
									block: (await requestCard(env, api, context, {
										persona: persona.id,
										run,
										server: conn.connection,
										tool: conn.operation,
										args: conn.args,
										connection: { def_hash: defHash(conn.def, conn.op), request: `${conn.op.method} ${conn.def.base_url}${conn.op.path}` },
										why: whyAsk(run?.tainted === true),
									})) + capped,
								};
						}
						// A plugin's tool that acts outside the house (or declares nothing, which counts as that) runs only in a fresh run the owner alone started
						// in which nothing from outside has come back. Anywhere else one that asks (PluginTool.ask) makes a card for exactly this call, and
						// any other is refused and the run is told to ask.
						const declared = env.plugins?.catalog.get(call.name);
						const ask = declared?.ask;
						if (declared?.effect === "write" && !(free && run?.tainted !== true) && ask)
							return {
								block: await requestCard(env, api, context, {
									persona: persona.id,
									run,
									server: declared.plugin,
									tool: call.name,
									args: call.arguments as JsonObject,
									plugin: { show: async (a) => ask.show(a), ...(ask.target ? { target: async (a: JsonObject) => ask.target!(a) } : {}) },
									why: whyAsk(run?.tainted === true),
								}),
							};
						if (declared?.effect === "write" && !(free && run?.tainted !== true)) {
							decide({ kind: "refused", source: "gate", op: call.name, reason: `it acts outside the house: ${whyAsk(run?.tainted === true)}`, args: call.arguments });
							return { block: `Not run: ${call.name} acts outside the house, and it runs only in a fresh run that ${env.house.owner.name} alone started and that has read nothing from outside. Do not retry; tell ${env.house.owner.id} with bots_ask what it should do.` };
						}
						if (declared?.effect === "write") decide({ kind: "allowed", source: "gate", op: call.name, reason: "trusted", args: call.arguments });
						const from = inner ?? env.mcp?.origin(call.name);
						// A continuous session always gets a card (by the run's session or persona.md's): an earlier run's untrusted text is still in its context.
						// Past a connection's server a trusted fresh run asks too once anything outside has come back through a connection in it.
						const tainted = !!from && env.gate.isConnection(from.server) && run?.tainted === true;
						const mcpArgs = inner?.args ?? (call.arguments as JsonObject);
						if (from) {
							const op = `${from.server}/${from.tool}`;
							if (!env.gate.isGated(from.server, from.tool)) {
								/* a read runs, and is not logged */
							} else if (free && !tainted) decide({ kind: "allowed", source: "gate", op, reason: "trusted", args: mcpArgs });
							else if (!(await granted({ persona: persona.id, server: from.server, tool: from.tool, args: mcpArgs })))
								return { block: (await requestCard(env, api, context, { persona: persona.id, run, server: from.server, tool: from.tool, args: mcpArgs, why: whyAsk(tainted) })) + capped };
						}
						const upkept = run?.triggers.includes("upkeep") || run?.triggers.includes("reflect");
						// What the run started with or what persona.md says now: a gated tool dropped mid-run leaves what it read in the context.
						// A run with no stamp (started before it existed) reads persona.md alone, as it always did.
						const held = run?.heldGated === true || env.gate.holdsGated(persona);
						if (SAVED.includes(call.name) && !HELD.includes(call.name) && !upkept && run?.trusted !== true && held)
							return { block: notSaved(run?.origin, env.house.owner) };
					}
					// An upkeep's save turn is what a full context is waiting for, and its tools only save.
					if (run && !run.reported && !run.triggers.includes("upkeep")) {
						const budget = budgetIn(conv);
						const view = await env.contextOf(api.conversationId);
						const measured = sizeOf(view);
						const size = measured - credit(view, run, measured, budget);
						// The first look at a run's context: one already at the stop line is a window too small for this persona's prompt and tools.
						if (!sized.has(run.runId)) {
							if (sized.size >= 1000) sized.clear();
							sized.add(run.runId);
							if (measured >= budget.stop) env.log(`WARN ${persona?.id ?? conv.worker ?? "-"} run ${run.runId} starts with a context of ${measured} tokens, at or past the stop line of ${budget.stop}: the model's window is too small for it`);
						}
						const stop = stopFor(call.name, size, budget);
						if (stop) return { block: stop };
					}
					return undefined;
				},
				afterTool: async (call, result, api, context) => {
					// A call a grant or the owner's words let through: how it ended, before anything else here can return. A block after the use was
					// written (the stop line), a refusal, a failure or an interruption all count as not gone through.
					const key = `${api.conversationId}\0${call.id}`;
					const opened = usesOpen.get(key);
					if (opened) {
						usesOpen.delete(key);
						const why = result.diagnostics?.find((d) => d.code)?.code ?? "the call returned an error";
						recordRan(env.house, opened, result.isError !== true, why, env.now());
					}
					const output = result.output;
					if (!output) return undefined;
					const text = output.map((c) => (c.type === "text" ? c.text : "")).join("");
					// The harness bounds what a tool returns after this hook (50 KB or 2,000 lines unless the tool sets its own) and drops the rest
					// unseen: a longer result is cut here first, so the cut line can say where the rest is.
					const limits = (all[call.name] ?? env.mcp?.tool(call.name))?.outputLimits;
					let limit = limits?.retain === "tail" ? undefined : overLimits(text, limits, LONGEST_LINE);
					let why: "size" | "context" = "size";
					const run = (await api.snapshot(RunDoc, api.conversationId, context))?.current;
					if (run && !run.reported && !run.triggers.includes("upkeep")) {
						const budget = budgetIn((await api.snapshot(ConvDoc, api.conversationId, context)) ?? {});
						// The result is not in the context yet: it counts at its estimate times the calibration, and the credit is for the context with it in.
						const view = await env.contextOf(api.conversationId);
						const shown = limit === undefined ? text : text.slice(0, limit) + "x".repeat(LONGEST_LINE);
						const base = sizeOf(view);
						const size = sizeOf(view, estimateTextTokens(shown));
						// The credit of the context with the result in can fall to 0 once its own size is counted (the waiver is for a context that stays past the line): the larger of the two holds.
						const held = Math.max(credit(view, run, base, budget), credit(view, run, size, budget));
						const under = base - held;
						// A result of a tool that may not run past the stop line is measured to that line, never to the margin above it; a saving tool may use the margin.
						const room = SAVE_TOOLS.includes(call.name) ? roomAt(under, budget) : Math.max(0, budget.stop - under);
						if (size - base > room) {
							const fits = Math.floor(room / calibrationOf(view));
							// With a credit the round-end waiver needs the context strictly under the stop line: the cut counts its own line (at its longest) and a token for the rounding, at the estimator's 3.5 characters a token. With none the cut keeps filling the room by four characters a token, which lands just past the line, so the next call is blocked as it always was.
							const chars = held > 0 ? Math.max(0, Math.floor((fits - 1 - Math.ceil(LONGEST_LINE / 3.5)) * 3.5)) : fits * 4;
							if (limit === undefined || chars < limit) [limit, why] = [chars, "context"];
						}
					}
					if (limit === undefined) return undefined;
					const kept = cutAt(text, limit);
					const args = (call.arguments ?? {}) as { path?: unknown; from?: unknown };
					const reading = call.name === "read_file" && typeof args.path === "string";
					// A read_file's result is the file's bytes from `from`, so its line names the next byte; anything else is kept whole in work/results/.
					const conv = reading ? undefined : ((await api.snapshot(ConvDoc, api.conversationId, context)) ?? {});
					const who = conv?.kind === "worker" ? `worker-${conv.worker}` : conv?.persona;
					const saved = reading || !who ? undefined : keepResult(env.house, who, run?.runId ?? "norun", call.id, text);
					const cut = { total: Buffer.byteLength(text), kept: Buffer.byteLength(kept), why };
					const line = cutLine(why, reading ? { from: (typeof args.from === "number" ? args.from : 0) + cut.kept } : saved ? { file: saved, total: cut.total, from: cut.kept } : {});
					const others = output.filter((c) => c.type !== "text");
					return { ...result, output: [{ type: "text", text: `${kept}${line}` }, ...others], details: { ...(result.details as object), bots_cut: cut } };
				},
			}),
			// At the end of a round past the clear line: the oldest large read results are replaced by stubs in one durable write, placed at the round's boundary, before the next request.
			hook(GenerationTask, {
				afterTools: async (assistant, results, api, context) => {
					const run = (await api.snapshot(RunDoc, api.conversationId, context))?.current;
					if (!run || !clearingOn(run)) return;
					try {
						const view = await env.contextOf(api.conversationId);
						const plan = planClear(view, sizeOf(view), budgetIn((await api.snapshot(ConvDoc, api.conversationId, context)) ?? {}), isRead);
						if (!plan) return;
						// The note rides on the round's newest result that is no error: it is not sent yet, so it costs no cache.
						const at = view.entries.findLastIndex((e) => results.includes(e.id) && view.contributions[view.entries.indexOf(e)]?.[0]?.role === "toolResult" && (view.contributions[view.entries.indexOf(e)][0] as { isError?: boolean }).isError !== true);
						const edits = [...plan.edits, ...(at < 0 ? [] : [{ target: view.entries[at].id, action: "replace" as const, messages: [noted(view.contributions[at][0] as never, noteText(plan.results, plan.bytes))] }])];
						await env.clearContext!(api.conversationId, `bots-clear-${api.conversationId}-${assistant}`, edits, { run: run.runId, results: plan.results, bytes: plan.bytes, freed: plan.freed, targets: plan.targets });
						env.log(`EVENT context-cleared ${run.key} ${run.runId} ${plan.results} results ${plan.freed} tokens`);
					} catch (e) {
						// No clear landed: counting a credit for one would let the run past the stop line on room it does not have.
						if (clearFailed.size >= 1000) clearFailed.clear();
						clearFailed.add(run.runId);
						env.log(`WARN context clear failed ${run.key} ${run.runId}: ${e instanceof Error ? e.message : String(e)}; this run is stopped at the stop line as without it`);
					}
				},
			}),
		],
	});
	/** What the extension keeps for a run, dropped when the runtime ends it. */
	const endRun = (runId: string) => void callChecks.delete(runId);
	return { extension, toolsFor, toolNames, coreNames, isRead, endRun };
}

/** The harness's bound on a tool's output when the tool sets none (pi-durable's DEFAULT_MAX_BYTES and DEFAULT_MAX_LINES; a test holds them equal). */
export const HARNESS_LIMITS = { maxBytes: 50 * 1024, maxLines: 2000 };
/** Room kept for the cut line: longer than any line cutLine writes, in characters and in bytes (it is ASCII apart from the path). */
const LONGEST_LINE = 400;

/**
 * How many characters of `text` fit the harness's bound with a cut line of `reserve` after them, or undefined when the whole text fits.
 * Counted as the harness counts: UTF-8 bytes, and lines as newlines plus one.
 */
export function overLimits(text: string, limits: { maxBytes?: number; maxLines?: number } | undefined, reserve: number): number | undefined {
	const maxBytes = limits?.maxBytes ?? HARNESS_LIMITS.maxBytes;
	const maxLines = limits?.maxLines ?? HARNESS_LIMITS.maxLines;
	const bytes = Buffer.byteLength(text);
	let lines = 1;
	for (let i = text.indexOf("\n"); i >= 0 && lines <= maxLines; i = text.indexOf("\n", i + 1)) lines++;
	if (bytes <= maxBytes && lines <= maxLines) return undefined;
	// The lines first: the text up to the newline that leaves room for the cut line's own two.
	let end = text.length;
	if (lines > maxLines) {
		let n = 0;
		for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) if (++n === maxLines - 2) {
			end = i + 1;
			break;
		}
	}
	// Then the bytes: a UTF-8 character is at most 4 bytes and a UTF-16 unit at least 1, so walk down from a safe guess.
	let chars = Math.min(end, Math.max(0, maxBytes - reserve));
	while (chars < end && Buffer.byteLength(text.slice(0, chars + 1024)) <= maxBytes - reserve) chars += 1024;
	while (chars > 0 && Buffer.byteLength(text.slice(0, chars)) > maxBytes - reserve) chars -= Math.max(1, Math.ceil((Buffer.byteLength(text.slice(0, chars)) - (maxBytes - reserve)) / 4));
	return Math.min(chars, end);
}

/** The first `chars` characters, never ending in half of a surrogate pair. */
function cutAt(text: string, chars: number): string {
	const c = text.charCodeAt(chars - 1);
	return text.slice(0, c >= 0xd800 && c <= 0xdbff ? chars - 1 : chars);
}

/**
 * The line a cut result ends with: why it was cut, and where to read the rest. A read_file names the byte to read on from in the same
 * file; any other result names the file in work/results/ (src/kept-results.ts) that holds it whole, and the byte where this part stops.
 */
export function cutLine(why: "size" | "context", at: { from?: number; file?: string; total?: number }): string {
	const head = why === "context" ? "\n[cut: this run's context is nearly full; read less at a time." : "\n[cut: longer than one tool call returns.";
	if (at.file) return `${head} The whole result (${Math.ceil(at.total! / 1024)} KB) is in work/${at.file}: to read on, call read_file with that path and from: ${at.from}]`;
	if (at.from !== undefined) return `${head} To read on, call read_file with the same path and from: ${at.from}]`;
	return `${head}]`;
}
