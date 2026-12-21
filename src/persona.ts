// persona.md in the runtime's format: frontmatter with an optional display `name`, `description` and a `bots:` block, the body is the persona's
// instructions. `mode` and `permission`, opencode's, and `budget`, the daily count runs_per_hour replaced, are retired:
// they warn, at any level, until a later step strips them from the live files. Any other unknown key is a load error.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Cron } from "croner";
import YAML from "yaml";
import { DEFAULT_LIMITS, parseDuration, type LimitDefaults } from "./config.ts";
import { PERSONA, split } from "./house.ts";
import { CONN_NAME, type ConnectionsConfig } from "./connections.ts";
import { ENTRY } from "./mcp.ts";
import type { ToolCatalog } from "./plugin.ts";
import { RESERVED } from "./owner.ts";
import { parseShell, shellPathProblem, type ShellSpec } from "./shell-box.ts";
import { chars, hasHidden } from "./text.ts";

/** The opt-in tools of the core, named in `bots.tools`. The tools of installed plugins join them (optInNames); everything else a persona gets is the house's. */
export const CORE_OPT_INS = ["shell", "build", "script_propose", "browser"] as const;
/** Every name `bots.tools` may give a tool to: the core opt-ins, then the tools of the installed plugins. */
export const optInNames = (catalog?: ToolCatalog): string[] => [...CORE_OPT_INS, ...[...(catalog ?? [])].filter(([, d]) => !d.member && !d.granted).map(([n]) => n)];
/** A tool name in persona.md: what a plugin's tool may be called (src/plugin.ts), and so what bots.tools may name. */
export const TOOL_NAME = /^[a-z][a-z0-9_]{0,47}$/;
/** The load warning for a `bots.shell` block that waits for shell to come back on. */
export const SHELL_KEPT = "shell settings are kept for when shell is on again";
export { RESERVED };
export const ADMIN = "admin";
const TOP_KEYS = new Set(["name", "description", "bots"]);
/** Retired keys: read, ignored and warned about at every level. Every other unknown key fails the load. */
export const RETIRED = new Set(["mode", "permission", "budget"]);
/** The longest display name, in characters. */
export const MAX_NAME = 40;
export const BOTS_KEYS: ReadonlySet<string> = new Set(["schedule", "runs_per_hour", "daily_tokens", "turns", "timeout", "tools", "workers", "skills", "workdir", "mcp", "session", "reflect", "jobs", "shell", "connections", "runs_on", "model"]);
/**
 * `bots.runs_on`: where a persona's shell commands run: in a throwaway container, in its own workspace (a container that keeps its disk
 * between commands, src/workspace.ts), or directly on this Mac in a sandbox. The owner sets it on the persona's Setup page, or approves an Admin card that does.
 */
export type RunsOn = "container" | "workspace" | "mac";
export const RUNS_ON: readonly RunsOn[] = ["mac", "container", "workspace"];
/** What a persona with no `bots.runs_on` gets. */
export const RUNS_ON_DEFAULT: RunsOn = "mac";
export const effectiveRunsOn = (p: { runsOn?: RunsOn }): RunsOn => p.runsOn ?? RUNS_ON_DEFAULT;
const SKILL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** `bots.jobs`: at most this many a persona, each a script from the house's scripts/ folder on a cron. */
export const MAX_JOBS = 10;
export const DEFAULT_JOB_TIMEOUT_MS = 5 * 60_000;
export const MAX_JOB_TIMEOUT_MS = 15 * 60_000;
const JOB_ID = /^[a-z0-9][a-z0-9_]{0,31}$/;
const SCRIPT = /^[A-Za-z0-9._-]{1,64}$/;
/** A bare file name: no slash, and not `.` or `..`, which the character set alone would let through. */
export const isScriptName = (s: unknown): s is string => typeof s === "string" && SCRIPT.test(s) && s !== "." && s !== "..";
// `to: "alex"` is a state token, not the owner id (src/owner.ts): it is in persona.md files and hashed script cards. Left out, it means the owner.
export type Job = { id: string; cron: string; script: string; to: "alex" | "persona"; timeoutMs: number };

export type Persona = {
	id: string;
	/** `name:`, a display name for people, trimmed; the id stays the address. */
	name?: string;
	description?: string;
	schedule: string[];
	tools: string[];
	/** MCP servers, or single tools as `server/tool`, from `bots.mcp`. */
	mcp: string[];
	/** `bots.runs_per_hour`, else the house's: runs an hour before the persona pauses and asks. */
	runsPerHour: number;
	/** `bots.daily_tokens`: its own model tokens a day before its unattended work waits (src/spend.ts). Absent: only the house's caps. */
	dailyTokens?: number;
	/** `bots.turns`, else the house's: a run's tool rounds. */
	turns: number;
	timeoutMs: number;
	workers?: { daily: number; tools: string[] };
	/** `bots.session`: one conversation that goes on run to run (continuous, the default), or a reset before every run. */
	session: "continuous" | "fresh";
	/** `bots.reflect`: a weekly review of its runs and the owner's feedback (the default), or none. */
	reflect: "weekly" | "off";
	/** `bots.connections`: the operations of each api connection this persona may call through connection_call. */
	connections: Record<string, string[]>;
	/** `bots.jobs`: scripts the runtime runs on a cron, outside the queue, with no model. */
	jobs: Job[];
	/** `bots.shell`: what shell may write, reach and inherit beyond work/; absent is work/ only and no network. Set only while shell is in tools. */
	shell?: ShellSpec;
	/** `bots.runs_on` as written; absent is RUNS_ON_DEFAULT (`effectiveRunsOn`). */
	runsOn?: RunsOn;
	/** `bots.model`: the name of the bots.yaml model entry its runs, workers, upkeep and weekly review use. Absent: the house's default model. */
	model?: string;
	/** The instructions: the body after the frontmatter, trimmed. */
	body: string;
	raw: string;
	/** sha256 of the file, first 16 hex digits. */
	hash: string;
	/** Load warnings, shown in /api/personas: keys that are read and ignored. */
	warnings: string[];
};

export const hashText = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** Parses a five-field cron expression (or six with seconds), as the retired Rust daemon did. */
export function parseCron(expr: string): Cron {
	try {
		return new Cron(expr.trim(), { paused: true });
	} catch (err) {
		throw new Error(`bad schedule ${JSON.stringify(expr)}: ${(err as Error).message}`);
	}
}

function strings(v: unknown, what: string): string[] {
	if (v === undefined || v === null) return [];
	if (!Array.isArray(v) || v.some((s) => typeof s !== "string")) throw new Error(`${what} must be a list of names`);
	return v as string[];
}

/**
 * How `bots.mcp` names are checked: against the servers of a readable MCP config (an unknown one is an error), or, when
 * the config is unreadable, not at all, with a warning. Absent: not checked.
 */
export type McpCheck = {
	servers?: ReadonlySet<string>;
	unreadable?: string;
	/** A server's tools as it lists them now, undefined when it is down: lets a proposal spell out what a glob matches. */
	tools?: (server: string) => string[] | undefined;
	/** The connections of connections.json, to check `bots.connections` against; absent: not checked. */
	connections?: ConnectionsConfig;
	/**
	 * The tools the installed plugins give (src/plugin.ts). A `bots.tools` name that is neither a core opt-in nor in it still loads, with a warning
	 * and no tool offered: a missing plugin never drops a persona. Absent: not checked.
	 */
	catalog?: ToolCatalog;
	/** The names the core has for tools of its own (src/plugin.ts Installed.core). One that is not a core opt-in cannot be named in `bots.tools` or `bots.workers.tools`: the load fails, as it did before plugins. Absent: not checked. */
	core?: ReadonlySet<string>;
	/** Why this computer cannot run shell or build (src/platform.ts): a proposal that would add either is refused with it, so no card promises what cannot run. Absent: nothing is refused. */
	notHere?: (tool: "shell" | "build") => string | undefined;
	/** The names of bots.yaml's model entries, to check `bots.model` against (one the house lacks fails the load). Absent: not checked (a house with no model). */
	models?: ReadonlySet<string>;
};

/** `name:` checked: absent or null is no name; otherwise one line of 1 to 40 characters, trimmed, nothing hidden. */
function parseName(v: unknown): string | undefined {
	if (v === undefined || v === null) return undefined;
	if (typeof v !== "string") throw new Error("name must be text");
	const name = v.trim();
	if (!name) throw new Error("name is empty; leave the key out for no name");
	if (/[\r\n\t]/.test(name)) throw new Error("name must be one line");
	if (hasHidden(name)) throw new Error("name has control, bidi or zero-width characters");
	if (chars(name) > MAX_NAME) throw new Error(`name is over ${MAX_NAME} characters`);
	return name;
}

/** A count key that has to be a whole number of at least 1; absent or null is the house's value. */
function atLeastOne(v: unknown, key: string, fallback: number): number {
	if (v === undefined || v === null) return fallback;
	if (!Number.isInteger(v) || (v as number) < 1) throw new Error(`${key} must be a whole number of at least 1`);
	return v as number;
}

/**
 * `bots.jobs` checked. Only the owner or an approved proposal writes persona.md, so a script named here is one the owner chose.
 * A job id has no `-`, and the persona and job id together leave room for the stamp in a 64-character message id, so
 * `job-<persona>-<id>-<stamp>` names one job and one slot and never two.
 */
function parseJobs(v: unknown, persona: string): Job[] {
	if (v === undefined || v === null) return [];
	// A delete counts a batch of the owner's message and bots' as his own request; the admin must never hold script output in one.
	if (persona === ADMIN && Array.isArray(v) && v.length) throw new Error("the admin runs no jobs");
	if (!Array.isArray(v)) throw new Error("bots.jobs must be a list");
	if (v.length > MAX_JOBS) throw new Error(`bots.jobs has more than ${MAX_JOBS} entries`);
	const out: Job[] = [];
	for (const e of v) {
		if (!e || typeof e !== "object" || Array.isArray(e)) throw new Error("bots.jobs: each entry must be a mapping");
		const j = e as Record<string, unknown>;
		for (const k of Object.keys(j)) if (!["id", "cron", "script", "to", "timeout"].includes(k)) throw new Error(`bots.jobs: unknown field \`${k}\``);
		if (typeof j.id !== "string" || !JOB_ID.test(j.id)) throw new Error(`bots.jobs: bad id ${JSON.stringify(j.id)}: use a-z, 0-9 and _, at most 32`);
		if (persona.length + j.id.length > 46) throw new Error(`bots.jobs: ${j.id} is too long for persona ${persona}: the two together have at most 46 characters`);
		if (out.some((x) => x.id === j.id)) throw new Error(`bots.jobs: the id ${j.id} is used twice`);
		if (typeof j.cron !== "string") throw new Error(`bots.jobs: ${j.id} has no cron`);
		parseCron(j.cron);
		if (!isScriptName(j.script)) throw new Error(`bots.jobs: ${j.id}: bad script ${JSON.stringify(j.script)}: a bare file name in the scripts folder, letters, digits, ., _ and -, at most 64`);
		const to = j.to ?? "alex";
		if (to !== "alex" && to !== "persona") throw new Error(`bots.jobs: ${j.id}: to must be persona, or left out for the owner`);
		const timeoutMs = j.timeout === undefined || j.timeout === null ? DEFAULT_JOB_TIMEOUT_MS : parseDuration(String(j.timeout));
		if (timeoutMs > MAX_JOB_TIMEOUT_MS) throw new Error(`bots.jobs: ${j.id}: timeout is over 15m`);
		out.push({ id: j.id, cron: j.cron.trim(), script: j.script, to, timeoutMs });
	}
	return out;
}

const OP_NAME = /^[a-z][a-z0-9_]{0,47}$/;

/**
 * `bots.connections` checked: `{github: [get_issue, create_issue]}`. A name must be an api connection of connections.json
 * and each operation one it defines (an unknown one fails the load); a definition that is invalid only warns, and its
 * calls fail with the reason. Not checked when no connections are given to check against. The admin gets none.
 */
function parseConnections(v: unknown, persona: string, check: McpCheck): { grants: Record<string, string[]>; warnings: string[] } {
	const grants: Record<string, string[]> = {};
	const warnings: string[] = [];
	if (v === undefined || v === null) return { grants, warnings };
	if (typeof v !== "object" || Array.isArray(v)) throw new Error("bots.connections must be a mapping of connection name to its operations");
	if (persona === ADMIN && Object.keys(v).length) throw new Error("the admin gets no connections");
	const cfg = check.connections;
	for (const [name, ops] of Object.entries(v as Record<string, unknown>)) {
		if (!CONN_NAME.test(name)) throw new Error(`bots.connections: bad connection name ${JSON.stringify(name)}`);
		const list = strings(ops, `bots.connections.${name}`);
		if (!list.length) throw new Error(`bots.connections.${name} lists no operation`);
		for (const o of list) if (!OP_NAME.test(o)) throw new Error(`bots.connections.${name}: bad operation name ${JSON.stringify(o)}`);
		grants[name] = [...new Set(list)];
		if (!cfg) continue;
		if (cfg.error) {
			warnings.push(`bots.connections is not checked: ${cfg.error}`);
			continue;
		}
		const def = cfg.connections.get(name);
		const why = cfg.invalid.get(name);
		if (why !== undefined) warnings.push(`bots.connections: ${name} is invalid (${why}); calls to it fail until connections.json is fixed`);
		else if (!def) throw new Error(`bots.connections: no connection ${name} (${[...cfg.connections].filter(([, c]) => c.type === "api").map(([n]) => n).join(", ") || "none defined"})`);
		else if (def.type !== "api") throw new Error(`bots.connections: ${name} is an MCP server; list it under bots.mcp`);
		else for (const o of grants[name]) if (!def.operations[o]) throw new Error(`bots.connections: ${name} has no operation ${o} (${Object.keys(def.operations).join(", ")})`);
	}
	return { grants, warnings };
}

/**
 * `bots.model` checked: absent or null is the house's default; otherwise the name of a bots.yaml model entry. A name the house lacks fails the load
 * rather than falling back: a persona put on a model of its own (a local one, for privacy) must never run on another without the owner's word.
 */
function parseModelName(v: unknown, names: ReadonlySet<string> | undefined): string | undefined {
	if (v === undefined || v === null) return undefined;
	if (typeof v !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(v.trim())) throw new Error("bots.model must be the name of a model entry in bots.yaml (lower case letters, digits and dashes)");
	const name = v.trim();
	if (names && !names.has(name)) throw new Error(`bots.model: bots.yaml has no model named ${name} (${[...names].join(", ")}); add it under models: or take bots.model out to use the house's default`);
	return name;
}

export function parsePersona(id: string, raw: string, mcpCheck: McpCheck = {}, limits: LimitDefaults = DEFAULT_LIMITS): Persona {
	if (!PERSONA.test(id)) throw new Error(`bad persona id ${JSON.stringify(id)}: use a-z, 0-9, _ and -, at most 32`);
	if (RESERVED.includes(id)) throw new Error(`${id} is a reserved name (${RESERVED.join(", ")}); pick another persona id`);
	const { yaml, body } = split(raw);
	const fm = yaml.trim() ? YAML.parse(yaml) : {};
	if (fm !== null && (typeof fm !== "object" || Array.isArray(fm))) throw new Error("the frontmatter must be a mapping");
	const front = (fm ?? {}) as Record<string, unknown>;
	const ignored: string[] = [];
	/** Throws for an unknown key; the retired ones at this level become one warning. */
	const level = (keys: string[], known: (k: string) => boolean, prefix: string, unknown: (k: string) => Error) => {
		for (const k of keys) if (!known(k) && !RETIRED.has(k)) throw unknown(k);
		const hit = keys.filter((k) => RETIRED.has(k));
		if (hit.length) ignored.push(`${prefix}keys this runtime ignores: ${hit.join(", ")}`);
	};
	level(Object.keys(front), (k) => TOP_KEYS.has(k), "", (k) => new Error(`unknown key ${k}: persona.md takes name, description and bots`));
	if (front.description !== undefined && front.description !== null && typeof front.description !== "string")
		throw new Error("description must be text");
	const name = parseName(front.name);
	const b = front.bots ?? {};
	if (typeof b !== "object" || Array.isArray(b)) throw new Error("bots: must be a mapping");
	const bots = b as Record<string, unknown>;
	level(Object.keys(bots), (k) => BOTS_KEYS.has(k), "bots: ", (k) => new Error(`bots: unknown field \`${k}\``));
	if (bots.workdir !== undefined) throw new Error("workdir is not supported; hand work to a worker with bots.workers instead");
	const s = bots.schedule;
	const schedule = s === undefined || s === null ? [] : typeof s === "string" ? [s] : strings(s, "bots.schedule");
	for (const expr of schedule) parseCron(expr);
	const tools = strings(bots.tools, "bots.tools");
	const toolWarnings: string[] = [];
	for (const t of tools) {
		if (t === "n8n") throw new Error("bots.tools: n8n is an MCP server; list it under bots.mcp instead");
		if (!TOOL_NAME.test(t)) throw new Error(`bots.tools: ${JSON.stringify(t.slice(0, 40))} is not a tool name (a-z, 0-9 and _, starting with a letter)`);
		// A core tool that is not an opt-in is the house's (or the admin's): naming it would hand it over without the opt-in's checks.
		// A name under the reserved `bots_` prefix is the core's: no plugin can give one, so one that is not a core tool is a typo of one, not a missing plugin.
		if (mcpCheck.core && (mcpCheck.core.has(t) || t.startsWith("bots_")) && !(CORE_OPT_INS as readonly string[]).includes(t)) throw new Error(`bots.tools: ${t} is not a tool a persona can name (${optInNames(mcpCheck.catalog).join(", ")})`);
		// A tool an opt-in gives is named by the opt-in: alone it would skip the switch (and the check before a persona loses it).
		if (mcpCheck.catalog?.get(t)?.granted) throw new Error(`bots.tools: ${t} is managed by its plugin in Settings`);
		const of = mcpCheck.catalog?.get(t)?.member;
		if (of) throw new Error(`bots.tools: ${t} comes with ${of}; name ${of} instead`);
		if (mcpCheck.catalog && !(CORE_OPT_INS as readonly string[]).includes(t) && !mcpCheck.catalog.has(t))
			toolWarnings.push(`bots.tools: ${t} is not installed: no plugin in bots.yaml gives it, so it is not offered`);
	}
	const mcp = strings(bots.mcp, "bots.mcp");
	const mcpWarnings: string[] = [];
	for (const e of mcp) {
		const m = ENTRY.exec(e);
		if (!m) throw new Error(`bots.mcp: bad entry ${JSON.stringify(e)}: a server name, server/tool, or server/tool_* with * as a glob`);
		if (mcpCheck.servers && !mcpCheck.servers.has(m[1])) throw new Error(`bots.mcp: no MCP server ${m[1]} (${[...mcpCheck.servers].join(", ") || "none configured"})`);
	}
	if (mcp.length && mcpCheck.unreadable) mcpWarnings.push(`bots.mcp is not checked: ${mcpCheck.unreadable}`);
	const conns = parseConnections(bots.connections, id, mcpCheck);
	mcpWarnings.push(...conns.warnings);
	const skills = strings(bots.skills, "bots.skills");
	const bad = skills.find((k) => !SKILL.test(k));
	if (bad) throw new Error(`bots.skills: bad skill name ${JSON.stringify(bad)}: use letters, digits, ., _ and -, at most 64`);
	const runsPerHour = atLeastOne(bots.runs_per_hour, "bots.runs_per_hour", limits.runsPerHour);
	const turns = atLeastOne(bots.turns, "bots.turns", limits.turns);
	const dailyTokens = bots.daily_tokens === undefined || bots.daily_tokens === null ? undefined : atLeastOne(bots.daily_tokens, "bots.daily_tokens", 0);
	const timeoutMs = bots.timeout === undefined || bots.timeout === null ? limits.timeoutMs : parseDuration(String(bots.timeout));
	let workers: Persona["workers"];
	if (bots.workers !== undefined && bots.workers !== null) {
		if (typeof bots.workers !== "object" || Array.isArray(bots.workers)) throw new Error("bots.workers must be a mapping");
		const w = bots.workers as Record<string, unknown>;
		level(Object.keys(w), (k) => k === "daily" || k === "tools", "bots.workers: ", (k) => new Error(`bots.workers: unknown field \`${k}\``));
		const daily = w.daily ?? 5;
		if (!Number.isInteger(daily) || (daily as number) < 0) throw new Error("bots.workers.daily must be a whole number");
		const wtools = strings(w.tools, "bots.workers.tools");
		for (const t of wtools) {
			const given = mcpCheck.catalog?.get(t);
			// A core tool is never a worker's. A tool of a plugin that does not allow workers (it may have changed) or is not installed loads with a warning; toolNames withholds it.
			if (!given && ((CORE_OPT_INS as readonly string[]).includes(t) || mcpCheck.core?.has(t) || !TOOL_NAME.test(t)))
				throw new Error(`bots.workers.tools: ${t} is not a worker tool (${[...(mcpCheck.catalog ?? [])].filter(([, d]) => d.workers).map(([n]) => n).join(", ") || "none here"})`);
			if (!tools.includes(t)) throw new Error(`bots.workers.tools: ${t} is not in bots.tools`);
			if (given && !given.workers) toolWarnings.push(`bots.workers.tools: ${t} is not a tool its plugin lets workers have, so workers are not offered it`);
		}
		workers = { daily: daily as number, tools: wtools };
	}
	const session = bots.session ?? "continuous";
	if (session !== "continuous" && session !== "fresh") throw new Error("bots.session must be continuous or fresh");
	if (tools.includes("browser") && session !== "fresh") throw new Error("bots.tools: browser needs session: fresh: in a continuous session the page stays in the conversation, and a later run could save it to memory");
	// YAML reads a bare off as the string "off" (yaml 1.2), and false is accepted for it too.
	const reflect = bots.reflect === undefined || bots.reflect === null ? "weekly" : bots.reflect === false ? "off" : bots.reflect;
	if (reflect !== "weekly" && reflect !== "off") throw new Error("bots.reflect must be weekly or off");
	// A block is checked for its shape whatever the tools say, but it is the persona's shell only while the tool is on: with it off the block
	// waits in the file for the tool to come back, and no reader sees it.
	if (bots.runs_on !== undefined && !RUNS_ON.includes(bots.runs_on as RunsOn)) throw new Error("bots.runs_on must be container, workspace or mac");
	const runsOn = bots.runs_on as RunsOn | undefined;
	const model = parseModelName(bots.model, mcpCheck.models);
	const kept = parseShell(bots.shell);
	const shell = tools.includes("shell") ? kept : undefined;
	// A shell may use only what the owner opened to one: a definition with `shell`, so neither a persona nor a proposal can widen a broad token into a shell.
	const cfg = mcpCheck.connections;
	if (shell?.connections.length && cfg && !cfg.error)
		for (const n of shell.connections) {
			const def = cfg.connections.get(n);
			if (cfg.invalid.has(n)) mcpWarnings.push(`bots.shell.connections: ${n} is invalid (${cfg.invalid.get(n)}); the shell cannot use it`);
			else if (!def) throw new Error(`bots.shell.connections: no connection ${n} (${[...cfg.connections].filter(([, c]) => c.type === "api" && c.shell).map(([k]) => k).join(", ") || "none is open to a shell"})`);
			else if (def.type !== "api" || !def.shell) throw new Error(`bots.shell.connections: ${n} is not open to a shell: only the owner adds \`shell\` to its definition`);
		}
	const warnings = [...ignored];
	if (kept && !shell) warnings.push(SHELL_KEPT);
	if (skills.length) warnings.push("bots.skills is ignored: personas save their own skills with bots_skill_save");
	warnings.push(...toolWarnings, ...mcpWarnings);
	return {
		id,
		...(name === undefined ? {} : { name }),
		description: (front.description as string | undefined) ?? undefined,
		schedule,
		tools,
		mcp: [...new Set(mcp)],
		runsPerHour,
		...(dailyTokens !== undefined ? { dailyTokens } : {}),
		turns,
		timeoutMs,
		workers,
		session,
		reflect,
		connections: conns.grants,
		jobs: parseJobs(bots.jobs, id),
		...(shell ? { shell } : {}),
		...(runsOn ? { runsOn } : {}),
		...(model ? { model } : {}),
		body: body.trim(),
		raw,
		hash: hashText(raw),
		warnings,
	};
}

export type Loaded = { personas: Map<string, Persona>; errors: Map<string, string> };

/** What the loader makes of one persona.md text: `parsePersona`, and the check that a shell path reaches no refused place. Throws why it does not load. */
export function loadPersona(root: string, id: string, raw: string, mcpCheck: McpCheck = {}, limits: LimitDefaults = DEFAULT_LIMITS): Persona {
	const p = parsePersona(id, raw, mcpCheck, limits);
	// A shell path that reaches a refused place fails the load; one that is gone is only left out of each command.
	for (const key of ["write", "read"] as const)
		for (const w of p.shell?.[key] ?? []) {
			const why = shellPathProblem(root, w);
			if (why === "does not exist") p.warnings.push(`bots.shell.${key}: ${w} does not exist; shell leaves it out`);
			else if (why) throw new Error(`bots.shell.${key}: ${w} ${why}`);
		}
	return p;
}

/** Every `personas/<id>/persona.md`; a directory without one, or with one that fails, is an error by its name. */
/**
 * What loadAll parsed, per persona, by persona.md's stat (mtime, ctime, size, inode): a file unchanged since is not read and
 * parsed again. Valid only for the same mcpCheck and limits; the caller starts a new one when they change. A persona with
 * shell paths, and one that does not load, are not kept: their check looks at the folders too, not only the file.
 */
export type LoadCache = Map<string, { stamp: string; persona: Persona }>;

export function loadAll(root: string, mcpCheck: McpCheck = {}, limits: LimitDefaults = DEFAULT_LIMITS, cache?: LoadCache): Loaded {
	const out: Loaded = { personas: new Map(), errors: new Map() };
	let names: string[] = [];
	try {
		names = fs.readdirSync(path.join(root, "personas")).sort();
	} catch {
		return out;
	}
	for (const name of names) {
		const dir = path.join(root, "personas", name);
		if (name.startsWith(".")) continue;
		try {
			if (!fs.statSync(dir).isDirectory()) continue;
		} catch (err) {
			// A dangling link (a folder on an unmounted volume): an error by its name, like a persona that does not load.
			out.errors.set(name, `reading ${dir}: ${(err as Error).message}`);
			continue;
		}
		const file = path.join(dir, "persona.md");
		let stamp: string | undefined;
		if (cache) {
			try {
				const st = fs.statSync(file);
				stamp = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
			} catch {}
			const hit = cache.get(name);
			if (hit && stamp !== undefined && hit.stamp === stamp) {
				out.personas.set(name, hit.persona);
				continue;
			}
			cache.delete(name);
		}
		try {
			const p = loadPersona(root, name, fs.readFileSync(file, "utf8"), mcpCheck, limits);
			out.personas.set(name, p);
			if (cache && stamp !== undefined && !p.shell?.write?.length && !p.shell?.read?.length) cache.set(name, { stamp, persona: p });
		} catch (err) {
			const e = err as NodeJS.ErrnoException;
			out.errors.set(name, e.code ? `reading ${file}: ${e.message}` : e.message);
		}
	}
	if (cache) for (const k of [...cache.keys()]) if (!out.personas.has(k)) cache.delete(k);
	return out;
}
