// bots.yaml, the API token and durations, as the retired Rust daemon read them. The key set is the daemon's, strict: a key the core
// does not read must be claimed by a plugin (src/plugin.ts claimRefusal), or the start is refused. The opencode-only keys (agents, approval_timeout, opencode_accept_version) are accepted and ignored,
// so a house the Rust daemon ran loads unchanged.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Cron } from "croner";
import YAML from "yaml";
import { DEFAULT_MCP_CONFIG } from "./mcp.ts";
import { sessionDefault, budgetFor } from "./budget.ts";
import { parseModels, type ModelSettings } from "./model.ts";
import { HouseFolderError, parseOwner, type Owner } from "./owner.ts";
import { writeAtomic } from "./fsx.ts";
import { ensureOwnDir, readOwnSecret } from "./secret-file.ts";
import { hasHidden } from "./text.ts";

/** When the weekly reflection runs: Sunday 19:00. */
const DEFAULT_REFLECT_AT = "0 19 * * 0";

export type Config = {
	/** Canonical house root. */
	house: string;
	/** Who the house belongs to: the same object as `house.owner` (src/owner.ts). */
	owner: Owner;
	bind: string;
	port: number;
	concurrency: number;
	hopLimit: number;
	maxMessagesPerRun: number;
	memoryChars: number;
	/** Days an ended session stays whole in the session store (src/session-prune.ts). */
	sessionKeepDays: number;
	/** The default model: the `model:` block, or the entry of `models:` that `default_model:` names (the only one when there is one). Absent: no model. */
	model?: ModelSettings;
	/** Every model entry, the default among them; empty with no model. A persona runs on the one its `bots.model` names, else the default. */
	models: ModelSettings[];
	/** How bots.yaml writes its models: one `model:` block, or a `models:` list. Absent with neither. */
	modelShape?: "block" | "list";
	/** Top-level keys the core does not know, as written: each must be claimed by a plugin (src/plugin.ts claimRefusal), which parses it. */
	extra?: Record<string, unknown>;
	/** Folders of trusted code that adds tools (src/plugin.ts), absolute. Absent when the key is. */
	plugins?: string[];
	/** The `plugins:` key is there with nothing under it (YAML null): it loads none, as an absent key does, but the start's refusal says so. */
	pluginsEmpty?: true;
	/** Plugin folders that are installed but off (`plugins_off:`), absolute: not loaded even when `plugins:` lists one or its bots.yaml key would load a bundled one. Absent when the key is. */
	pluginsOff?: string[];
	/** A continuous session on the default model past this many tokens gets an upkeep run: a turn to save, then a compaction. Another model's is `sessionCompactFor`. */
	sessionCompactTokens: number;
	/** bots.yaml sets `session_compact_tokens`: every model's sessions compact there. Absent: each model's own default. */
	sessionCompactSet?: true;
	allowedHosts: string[];
	/** MCP servers: bots.yaml's mcp_config, else ~/.pi/agent/mcp.json. */
	mcpConfig: string;
	/** When the weekly reflections start, local time; personas follow 10 minutes apart. */
	reflectAt: string;
	/** Builds (the `build` tool) a day, house-wide. */
	buildsDaily: number;
	/** How long a build's coding agent may run. */
	buildTimeoutMs: number;
	/** The repository builds clone and push to: a URL or a local path. Unset: the live checkout's origin. */
	buildRepo?: string;
	/** A persona's runs an hour before it pauses and asks; persona.md's bots.runs_per_hour overrides it. */
	runsPerHour: number;
	/** A run's tool rounds; bots.turns overrides it. */
	turns: number;
	/** How long a run may take; bots.timeout overrides it. */
	timeoutMs: number;
	/** `daily_tokens`: the house's model tokens a day before unattended work waits (src/spend.ts). Absent: no cap. */
	dailyTokens?: number;
	/** `monthly_tokens`: the same over a calendar month. Absent: no cap. */
	monthlyTokens?: number;
	/** `check_updates`: whether bots asks GitHub once a week for a newer release (src/update-check.ts). Absent: the owner was not asked, or did not say; it does not ask. */
	checkUpdates?: boolean;
};

export type LimitDefaults = Pick<Config, "runsPerHour" | "turns" | "timeoutMs">;
export const DEFAULT_LIMITS: LimitDefaults = { runsPerHour: 15, turns: 40, timeoutMs: 15 * 60_000 };

/** The top-level keys of bots.yaml the core reads. Any other is a plugin's (`config.key`), or refused at start. */
export const CORE_KEYS: ReadonlySet<string> = new Set([
	"owner",
	"model",
	"models",
	"default_model",
	"plugins",
	"plugins_off",
	"bind",
	"port",
	"concurrency",
	"hop_limit",
	"agents",
	"max_messages_per_run",
	"memory_chars",
	"session_compact_tokens",
	"session_keep_days",
	"approval_timeout",
	"allowed_hosts",
	"opencode_accept_version",
	"mcp_config",
	"reflect_at",
	"builds_daily",
	"build_timeout",
	"build_repo",
	"runs_per_hour",
	"turns",
	"timeout",
	"daily_tokens",
	"monthly_tokens",
	"check_updates",
]);

function uint(raw: Record<string, unknown>, key: string, fallback: number): number {
	const v = raw[key];
	if (v === undefined || v === null) return fallback;
	if (!Number.isInteger(v) || (v as number) < 0) throw new Error(`bots.yaml: ${key} must be a whole number`);
	return v as number;
}

function atLeastOne(raw: Record<string, unknown>, key: string, fallback: number): number {
	const n = uint(raw, key, fallback);
	if (n < 1) throw new Error(`bots.yaml: ${key} must be at least 1`);
	return n;
}

/** A `plugins:` entry as the config resolves it: `~/` from HOME, `./` and `../` from the house, an absolute path as it is. */
export function resolveSpec(spec: string, house: string, home: string): string {
	return spec.startsWith("~/") ? path.join(home, spec.slice(2)) : path.resolve(house, spec);
}

/** `plugins:` checked: a list of folders or files, each made absolute (`~/` from HOME, `./` and `../` from the house), none twice. */
function parsePlugins(v: unknown, house: string, file: string, home: string, key = "plugins"): string[] {
	if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new Error(`parsing ${file}: ${key} must be a list of folders`);
	const out: string[] = [];
	for (const raw of v as string[]) {
		const spec = raw.trim();
		if (!spec || /[\r\n\t]/.test(spec) || hasHidden(spec)) throw new Error(`parsing ${file}: ${key} must be a list of folders, one line each`);
		if (!/^(\/|~\/|\.\/|\.\.\/)/.test(spec)) throw new Error(`parsing ${file}: ${key}: ${JSON.stringify(spec.slice(0, 80))} is not a folder path: start it with /, ~/, ./ or ../`);
		const abs = resolveSpec(spec, house, home);
		if (out.includes(abs)) throw new Error(`parsing ${file}: ${key} names ${abs} twice`);
		out.push(abs);
	}
	return out;
}

/** A bots.yaml that does not parse or hold together: the one kind of start failure a change from the Settings page can cause and a revert can fix. */
export class ConfigError extends Error {
	override name = "ConfigError";
}

/** `<house>/bots.yaml` as text, or "" when there is none. */
export function readConfigText(house: string): string {
	try {
		return fs.readFileSync(path.join(house, "bots.yaml"), "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		return "";
	}
}

/** `<house>/bots.yaml` (defaults when missing or empty), then BOTS_PORT. */
export function loadConfig(houseDir: string, env: NodeJS.ProcessEnv = process.env): Config {
	let house: string;
	try {
		house = fs.realpathSync(houseDir);
	} catch {
		throw new Error(`house ${houseDir} not found`);
	}
	return parseConfig(readConfigText(house), house, env);
}

/**
 * The text of a bots.yaml as a Config: the one function a start, `config check`, `plugins` and the Settings page's check of a change all use, so a
 * change is judged by the code that will read it. `house` is the canonical house root. Any failure is a ConfigError.
 */
export function parseConfig(text: string, house: string, env: NodeJS.ProcessEnv = process.env): Config {
	try {
		return parseConfigText(text, house, env);
	} catch (err) {
		throw err instanceof ConfigError || err instanceof HouseFolderError ? err : new ConfigError((err as Error).message);
	}
}

function parseConfigText(text: string, house: string, env: NodeJS.ProcessEnv): Config {
	const file = path.join(house, "bots.yaml");
	let raw: Record<string, unknown> = {};
	if (text.trim()) {
		const parsed = YAML.parse(text);
		if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) throw new Error(`parsing ${file}: not a mapping`);
		raw = parsed ?? {};
	}
	const extra: Record<string, unknown> = {};
	for (const k of Object.keys(raw)) if (!CORE_KEYS.has(k)) extra[k] = raw[k];
	if (raw.approval_timeout !== undefined && raw.approval_timeout !== null) parseDuration(String(raw.approval_timeout));
	if (raw.agents !== undefined && raw.agents !== null && !["symlink", "copy"].includes(String(raw.agents)))
		throw new Error(`parsing ${file}: agents must be symlink or copy`);
	const hosts = raw.allowed_hosts ?? [];
	if (!Array.isArray(hosts) || hosts.some((h) => typeof h !== "string")) throw new Error(`parsing ${file}: allowed_hosts must be a list of strings`);
	const { models, model, shape } = parseModels(raw, file);
	// The session threshold sits below the line where a run of each model stops: its default follows the model, an explicit one may pass none.
	if (typeof raw.session_compact_tokens === "number")
		for (const m of models) {
			const stop = budgetFor(m.contextWindow, m.maxTokens).stop;
			const at = shape === "list" ? `models entry ${m.name}` : "this model";
			if (raw.session_compact_tokens >= stop)
				throw new Error(`parsing ${file}: session_compact_tokens (${raw.session_compact_tokens}) must be below ${stop}, where a run of ${at} stops: remove session_compact_tokens or raise ${shape === "list" ? "its" : "model."}context_window`);
		}
	const cfg: Config = {
		house,
		owner: parseOwner(raw.owner, house),
		bind: raw.bind === undefined || raw.bind === null ? "127.0.0.1" : String(raw.bind),
		port: uint(raw, "port", 7766),
		concurrency: uint(raw, "concurrency", 1),
		hopLimit: uint(raw, "hop_limit", 4),
		maxMessagesPerRun: Math.max(1, uint(raw, "max_messages_per_run", 20)),
		memoryChars: uint(raw, "memory_chars", 16000),
		sessionKeepDays: Math.max(30, uint(raw, "session_keep_days", 90)),
		...(model ? { model } : {}),
		models,
		...(shape ? { modelShape: shape } : {}),
		sessionCompactTokens: Math.max(1000, uint(raw, "session_compact_tokens", model ? sessionDefault(budgetFor(model.contextWindow, model.maxTokens)) : 100_000)),
		...(raw.session_compact_tokens !== undefined && raw.session_compact_tokens !== null ? { sessionCompactSet: true as const } : {}),
		allowedHosts: hosts as string[],
		mcpConfig: DEFAULT_MCP_CONFIG,
		reflectAt: DEFAULT_REFLECT_AT,
		buildsDaily: uint(raw, "builds_daily", 3),
		buildTimeoutMs: raw.build_timeout === undefined || raw.build_timeout === null ? 90 * 60_000 : parseDuration(String(raw.build_timeout)),
		runsPerHour: atLeastOne(raw, "runs_per_hour", DEFAULT_LIMITS.runsPerHour),
		turns: atLeastOne(raw, "turns", DEFAULT_LIMITS.turns),
		timeoutMs: raw.timeout === undefined || raw.timeout === null ? DEFAULT_LIMITS.timeoutMs : parseDuration(String(raw.timeout)),
	};
	for (const [key, field] of [["daily_tokens", "dailyTokens"], ["monthly_tokens", "monthlyTokens"]] as const)
		if (raw[key] !== undefined && raw[key] !== null) cfg[field] = atLeastOne(raw, key, 0);
	if (raw.check_updates !== undefined && raw.check_updates !== null) {
		if (typeof raw.check_updates !== "boolean") throw new Error(`parsing ${file}: check_updates must be true or false`);
		cfg.checkUpdates = raw.check_updates;
	}
	if (Object.keys(extra).length) cfg.extra = extra;
	if (raw.plugins !== undefined && raw.plugins !== null) cfg.plugins = parsePlugins(raw.plugins, house, file, env.HOME ?? "/");
	else if (raw.plugins === null) cfg.pluginsEmpty = true;
	if (raw.plugins_off !== undefined && raw.plugins_off !== null) cfg.pluginsOff = parsePlugins(raw.plugins_off, house, file, env.HOME ?? "/", "plugins_off");
	if (raw.build_repo !== undefined && raw.build_repo !== null) {
		if (typeof raw.build_repo !== "string" || !raw.build_repo.trim()) throw new Error(`parsing ${file}: build_repo must be a URL or a path`);
		const given = raw.build_repo.trim();
		// A URL (https://, ssh://, file://) or scp-style git@host:path stays as written; a path is made absolute.
		const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(given) || /^[^/\s]+@[^/\s]+:/.test(given);
		cfg.buildRepo = url ? given : given.startsWith("~/") ? path.join(env.HOME ?? "/", given.slice(2)) : path.resolve(house, given);
	}
	if (raw.reflect_at !== undefined && raw.reflect_at !== null) {
		const expr = String(raw.reflect_at).trim();
		try {
			new Cron(expr, { paused: true });
		} catch (err) {
			throw new Error(`parsing ${file}: reflect_at must be a cron expression: ${(err as Error).message}`);
		}
		cfg.reflectAt = expr;
	}
	if (raw.mcp_config !== undefined && raw.mcp_config !== null) {
		if (typeof raw.mcp_config !== "string" || !raw.mcp_config.trim()) throw new Error(`parsing ${file}: mcp_config must be a path`);
		const given = raw.mcp_config.trim();
		const home = env.HOME ?? "/";
		cfg.mcpConfig = given.startsWith("~/") ? path.join(home, given.slice(2)) : path.resolve(house, given);
	}
	if (cfg.concurrency === 0) throw new Error("concurrency must be at least 1");
	if (cfg.port > 65535) throw new Error("bots.yaml: port must be a port number");
	if (env.BOTS_PORT) {
		const p = Number(env.BOTS_PORT);
		if (!Number.isInteger(p) || p < 0 || p > 65535) throw new Error("BOTS_PORT must be a port number");
		cfg.port = p;
	}
	return cfg;
}

/** Where a continuous session on model `m` gets its upkeep: bots.yaml's `session_compact_tokens` when set, else the model's own default. */
export function sessionCompactFor(config: Pick<Config, "sessionCompactTokens" | "sessionCompactSet">, m: Pick<ModelSettings, "contextWindow" | "maxTokens"> | undefined): number {
	if (config.sessionCompactSet || !m) return config.sessionCompactTokens;
	return Math.max(1000, sessionDefault(budgetFor(m.contextWindow, m.maxTokens)));
}

/** `Ns`, `Nm` or `Nh`, in milliseconds. */
export function parseDuration(s: string): number {
	const t = s.trim();
	const m = /^(\d+)([smh])$/.exec(t);
	if (!m) throw new Error(`bad duration ${JSON.stringify(t)}: use Ns, Nm or Nh`);
	const n = Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2] as "s" | "m" | "h"];
	if (n === 0) throw new Error(`bad duration ${JSON.stringify(t)}: must be more than zero`);
	return n * 1000;
}

/** The inverse of `parseDuration`: `4h`, `90m`, `45s`. */
export function formatDuration(ms: number): string {
	const s = Math.floor(ms / 1000);
	if (s > 0 && s % 3600 === 0) return `${s / 3600}h`;
	if (s > 0 && s % 60 === 0) return `${s / 60}m`;
	return `${s}s`;
}

export function tokenPath(home = process.env.HOME ?? "/"): string {
	return path.join(home, ".config", "bots", "token");
}

/**
 * Reads the API token, creating it (32 random bytes as hex, mode 0600) when missing or empty, in a folder made with mode 0700. The file
 * and its folder are checked as the secret store checks its own (src/secret-file.ts): a link or another user's throws, and a mode that
 * lets others read is set right with a WARN.
 */
export function ensureToken(file: string, warn: (line: string) => void = (l) => console.error(l)): string {
	ensureOwnDir(path.dirname(file), warn);
	const t = readOwnSecret(file, warn)?.trim();
	if (t) return t;
	const token = randomBytes(32).toString("hex");
	const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o600);
	try {
		fs.fchmodSync(fd, 0o600);
		fs.writeSync(fd, token);
	} finally {
		fs.closeSync(fd);
	}
	return token;
}

/** A new token in place of the one there, for Sign out everywhere: written whole, 0600, so a reader gets the old one or the new one. */
export function rotateToken(file: string, warn: (line: string) => void = (l) => console.error(l)): string {
	ensureOwnDir(path.dirname(file), warn);
	const token = randomBytes(32).toString("hex");
	writeAtomic(file, token, { mode: 0o600 });
	return token;
}
