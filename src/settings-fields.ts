// The fields the Settings page may change in bots.yaml, and how a value from the page becomes an edit (src/config-edit.ts). A short list on purpose:
// the owner's name, the limits and the default model's entry (the keys every model has, and the fields its provider plugin declares). bind, port
// and allowed_hosts decide who can open the page, so a wrong value locks the owner out: they are shown, never written. mcp_config, build_repo,
// reflect_at, session_compact_tokens, a model's provider, api, compat, name and kind, and the models list itself stay by hand.
// Every key here but the two token caps (`daily_tokens`, `monthly_tokens`) and `check_updates`, all newer than the page, is one older code reads too.
import { isDeepStrictEqual } from "node:util";
import type { Op } from "./config-edit.ts";
import { providers } from "./providers.ts";
import type { PluginSetting } from "./plugin-api.ts";
import { isKeyFileName, KEY_FILE_RULE } from "./secret-file.ts";
import { formatDuration, type Config } from "./config.ts";

/** `optional`: left out of bots.yaml means none (a cap), and an empty field on the page takes it out. */
export type LimitField = { key: string; label: string; kind: "int" | "duration"; min: number; help: string; optional?: true };

export const LIMITS: readonly LimitField[] = [
	{ key: "concurrency", label: "Runs at once", kind: "int", min: 1, help: "How many bots may work at once, sharing the one model." },
	{ key: "hop_limit", label: "Hops before a message comes to you", kind: "int", min: 0, help: "A message passed on more often than this comes to you." },
	{ key: "runs_per_hour", label: "Runs an hour", kind: "int", min: 1, help: "More runs than this in an hour pauses a bot and asks you (a bot's own setting wins)." },
	{ key: "turns", label: "Tool rounds in a run", kind: "int", min: 1, help: "Rounds of tool calls one run may take (a bot's own setting wins)." },
	{ key: "timeout", label: "Longest run", kind: "duration", min: 1, help: "How long one run may take, like 15m or 1h (a bot's own setting wins)." },
	{ key: "max_messages_per_run", label: "Messages in a run", kind: "int", min: 1, help: "Inbox messages one run is given; the rest wait." },
	{ key: "memory_chars", label: "Memory shown to a bot", kind: "int", min: 0, help: "A bot sees only the last this-many characters of its memory." },
	{ key: "session_keep_days", label: "Days to keep ended conversations", kind: "int", min: 30, help: "After this, only the text that search reads is kept. Takes effect at the next start." },
	{ key: "builds_daily", label: "Builds a day", kind: "int", min: 0, help: "Code changes bots may ask for in a day, together." },
	{ key: "build_timeout", label: "Longest build", kind: "duration", min: 1, help: "How long a build may run, like 90m or 2h." },
	{ key: "daily_tokens", label: "Tokens a day", kind: "int", min: 1, optional: true, help: "The model tokens the house may use in a day before schedules, jobs, messages between bots, goals and agents wait until midnight. Your own messages always run. Empty: no cap." },
	{ key: "monthly_tokens", label: "Tokens a month", kind: "int", min: 1, optional: true, help: "The same over a calendar month. Empty: no cap." },
];

/** A limit's value in a parsed bots.yaml, as the page shows it: a number, or a length of time such as 15m. */
export function limitValue(c: Pick<Config, "concurrency" | "hopLimit" | "runsPerHour" | "turns" | "timeoutMs" | "maxMessagesPerRun" | "memoryChars" | "sessionKeepDays" | "buildsDaily" | "buildTimeoutMs" | "dailyTokens" | "monthlyTokens">, key: string): number | string | null {
	switch (key) {
		case "concurrency": return c.concurrency;
		case "hop_limit": return c.hopLimit;
		case "runs_per_hour": return c.runsPerHour;
		case "turns": return c.turns;
		case "timeout": return formatDuration(c.timeoutMs);
		case "max_messages_per_run": return c.maxMessagesPerRun;
		case "memory_chars": return c.memoryChars;
		case "session_keep_days": return c.sessionKeepDays;
		case "builds_daily": return c.buildsDaily;
		case "daily_tokens": return c.dailyTokens ?? null;
		case "monthly_tokens": return c.monthlyTokens ?? null;
		default: return formatDuration(c.buildTimeoutMs);
	}
}

/** A plugin's setting where the page writes it: `id` is its dotted path in bots.yaml (`tasks_daily`, `voice.persona`), the name `set` takes. */
export type PluginField = PluginSetting & { readonly plugin: string; readonly key: string; readonly path: readonly string[]; readonly id: string; readonly place: "general" | "model" };

/**
 * The settings the plugins declare (PluginConfig.settings), in order: the loaded ones, and a bundled one the page offers while its key is absent.
 * A plugin that is off or not added has none here.
 */
export function pluginFields(active: readonly { name: string; plugin: { config?: { key: string; settings?: readonly PluginSetting[]; place?: "general" | "model" } } }[]): PluginField[] {
	return active.flatMap((a) => {
		const c = a.plugin.config;
		return (c?.settings ?? []).map((f) => {
			const path = f.at ? [c!.key, f.at] : [c!.key];
			return { ...f, plugin: a.name, key: c!.key, path, id: path.join("."), place: c!.place ?? "general" };
		});
	});
}

/** Plain words for a value that cannot be a plugin's setting; `personas` are the house's persona ids, for a "persona" field. */
export function settingProblem(f: PluginSetting, v: unknown, personas: readonly string[] = []): string | undefined {
	if (f.kind === "int" || f.kind === "duration") return limitProblem({ key: "", label: f.label, kind: f.kind, min: f.min ?? 0, help: "" }, v);
	if (f.kind === "yesno") return typeof v === "boolean" ? undefined : `${f.label} must be yes or no.`;
	if (typeof v !== "string" || !v.trim() || /[\r\n]/.test(v) || v.length > 500) return `${f.label} must be one line of text.`;
	if (f.kind === "choice" && !f.choices?.some(([c]) => c === v.trim())) return `${f.label} must be one of ${f.choices?.map(([c]) => c).join(", ")}.`;
	if (f.kind === "persona" && !personas.includes(v.trim())) return `${f.label} must be one of the house's bots.`;
	if (f.kind === "server") {
		let u: URL;
		try {
			u = new URL(v.trim());
		} catch {
			return `${f.label} must be an address such as http://127.0.0.1:1234/v1.`;
		}
		if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password || u.search || u.hash) return `${f.label} must be an http or https address with no user name, password, query or fragment.`;
	}
	if (f.kind === "key_file" && !isKeyFileName(v.trim())) return `${f.label} must be ${KEY_FILE_RULE}.`;
	return undefined;
}

type KeyCfg = Pick<Config, "model" | "models" | "extra">;

/**
 * A sentence when two settings of `cfg` name one key file in ~/.config/bots and its key would go to another server, else undefined. Models may
 * share one (the entries of one provider do); a plugin's key_file may not be a model's, unless the plugin reaches that model's server (no server
 * of its own is the house model's), nor another plugin's. Otherwise approving a changed file name would send one service's key to another.
 * With `before` (bots.yaml as it is), a clash `before` already had, the same file between the same settings and servers, is let through: the
 * change sends the key nowhere new, and a file written before this check existed must not block every other change from the page.
 */
export function keyFileClash(cfg: KeyCfg, plugged: readonly PluginField[], before?: KeyCfg): string | undefined {
	const had = before ? new Set(clashes(before, plugged).map((c) => c.key)) : new Set<string>();
	return clashes(cfg, plugged).find((c) => !had.has(c.key))?.said;
}

function clashes(cfg: KeyCfg, plugged: readonly PluginField[]): { key: string; said: string }[] {
	const at = (f: PluginField): unknown => f.path.reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), cfg.extra ?? {});
	const root = (u: string) => {
		try {
			const url = new URL(u.trim());
			return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
		} catch {
			return u.trim();
		}
	};
	const out: { key: string; said: string }[] = [];
	const named = new Map<string, { id: string; server: string }>();
	for (const f of plugged.filter((x) => x.kind === "key_file")) {
		const v = at(f);
		if (typeof v !== "string" || !v.trim()) continue;
		const file = v.trim();
		const s = plugged.find((x) => x.kind === "server" && x.plugin === f.plugin);
		const own = s ? at(s) : undefined;
		const server = typeof own === "string" && own.trim() ? own : cfg.model?.baseUrl;
		const models = cfg.models.filter((m) => m.keyFile === file);
		if (models.length) {
			if (server !== undefined && models.some((m) => root(m.baseUrl) === root(server))) continue;
			const roots = [...new Set(models.map((m) => root(m.baseUrl)))].sort();
			out.push({ key: JSON.stringify([f.id, file, server === undefined ? null : root(server), roots]), said: `${f.id} and ${cfg.models.length > 1 ? `the model ${models[0].name}` : "the model"} both name the key file ${file}, so its key would go to two servers. A key file holds one server's key: save each one's key in a file of its own.` });
			continue;
		}
		const mine = server === undefined ? "" : root(server);
		const other = named.get(file);
		if (other) {
			out.push({ key: JSON.stringify([other.id, other.server, f.id, mine, file]), said: `${f.id} and ${other.id} both name the key file ${file}. A key file holds one server's key: save each one's key in a file of its own.` });
			continue;
		}
		named.set(file, { id: f.id, server: mine });
	}
	return out;
}

/** The keys of a model entry the page writes whatever its provider; a provider's own are its `fields`. */
export const CORE_PAGE_MODEL_KEYS = ["id", "thinking", "chat_thinking", "context_window", "max_tokens", "images"] as const;
/** Every key of a model entry the page may write, in the order it lists them: the server's keys of every provider, then the core's. */
export const MODEL_KEYS: readonly string[] = [...new Set(["kind", ...providers().flatMap((p) => p.fields.map((f) => f.key)).filter((k) => k === "base_url"), "id", ...providers().flatMap((p) => p.fields.map((f) => f.key)), ...CORE_PAGE_MODEL_KEYS])];
/** The keys of an OpenAI-compatible entry that only a hand edit writes, and that a change of provider on the page removes with the rest. */
export const SWITCH_DROPS: ReadonlySet<string> = new Set(["compat", "provider", "api"]);

/**
 * The edits that move the default model's entry to another provider (`to`, a kind): every key of the old provider's goes (its fields, and
 * SWITCH_DROPS), the core's stay, and `kind` names the new one (or goes, for the default kind). The new provider's fields follow as modelOps.
 */
export function switchOps(explicit: ReadonlySet<string>, to: string, at: ModelAt, defaultKind: string): Op[] {
	const keep = new Set<string>(["name", ...CORE_PAGE_MODEL_KEYS]);
	const ops: Op[] = [];
	for (const k of explicit) if (!keep.has(k) && k !== "kind") ops.push({ kind: "remove", path: [...at.path, k] });
	if (to === defaultKind) {
		if (explicit.has("kind")) ops.push({ kind: "remove", path: [...at.path, "kind"] });
	} else ops.push({ kind: "set", path: [...at.path, "kind"], value: to });
	return ops;
}

/** Core keys a model entry may lose by sending null: the rest are required or have a value the parser would otherwise default. */
const MODEL_REMOVABLE = new Set<string>(["max_tokens", "context_window", "thinking", "chat_thinking", "images"]);

/** Plain words for a value that cannot be a limit. */
export function limitProblem(f: LimitField, v: unknown): string | undefined {
	if (f.kind === "duration") return typeof v === "string" && /^\d+[smh]$/.test(v.trim()) && Number(v.trim().slice(0, -1)) > 0 ? undefined : `${f.label} must be a length of time such as 15m, 90m or 2h.`;
	return typeof v === "number" && Number.isInteger(v) && v >= f.min && v <= 1_000_000_000 ? undefined : `${f.label} must be a whole number${f.min ? `, at least ${f.min}` : ""}.`;
}

/** The label of `check_updates`, the switch on the Updates card. */
export const CHECK_UPDATES = "Look for updates every week";

/** Edits for `{key: value | null}` of the owner's name, the limits and the plugins' settings; a string is the sentence for the first value that cannot be one. */
export function changeOps(set: Record<string, unknown>, plugged: readonly PluginField[] = [], personas: readonly string[] = []): Op[] | string {
	const ops: Op[] = [];
	for (const [key, v] of Object.entries(set)) {
		const pf = plugged.find((f) => f.id === key);
		if (pf) {
			if (v === null || (pf.kind !== "yesno" && typeof v === "string" && !v.trim())) {
				if (pf.required) return `${pf.label} cannot be left out.`;
				ops.push({ kind: "remove", path: [...pf.path] });
				continue;
			}
			const bad = settingProblem(pf, v, personas);
			if (bad) return bad;
			ops.push({ kind: "set", path: [...pf.path], value: typeof v === "string" ? v.trim() : (v as number | boolean) });
			continue;
		}
		if (key === "owner.name") {
			if (v === null) ops.push({ kind: "remove", path: ["owner", "name"] });
			else if (typeof v === "string") ops.push({ kind: "set", path: ["owner", "name"], value: v.trim() });
			else return "Your name must be text.";
			continue;
		}
		if (key === "check_updates") {
			if (typeof v !== "boolean") return `${CHECK_UPDATES} must be yes or no.`;
			ops.push({ kind: "set", path: [key], value: v });
			continue;
		}
		const f = LIMITS.find((l) => l.key === key);
		if (!f) {
			if (["bind", "port", "allowed_hosts"].includes(key)) return `${key} is changed in bots.yaml by hand, because it decides who can open this page and a wrong value would lock you out.`;
			return `${key.slice(0, 40)} is not a setting this page changes. Change it in bots.yaml by hand.`;
		}
		if (v === null) {
			ops.push({ kind: "remove", path: [key] });
			continue;
		}
		const bad = limitProblem(f, v);
		if (bad) return bad;
		ops.push({ kind: "set", path: [key], value: f.kind === "duration" ? (v as string).trim() : (v as number) });
	}
	return ops;
}

/** Where the page writes the default model: `model` for the one block, `models.<i>` for its entry of the list. */
export type ModelAt = { path: string[]; kind: string };

/**
 * Edits for the default model's entry from the page: a key that is absent is left alone, null removes one that may go. `explicit` is the entry's
 * own keys in the file, `now` what it reads as. The keys are the core's and the fields its provider declares (src/plugin-api.ts ProviderField).
 */
export function modelOps(block: Record<string, unknown>, explicit: ReadonlySet<string>, now: Partial<Record<string, unknown>>, at: ModelAt = { path: ["model"], kind: "openai" }): Op[] | string {
	const ops: Op[] = [];
	const name = at.path.join(".");
	const fields = providers().find((p) => p.kind === at.kind)?.fields ?? [];
	for (const [key, v] of Object.entries(block)) {
		const field = fields.find((f) => f.key === key);
		if (!field && !(CORE_PAGE_MODEL_KEYS as readonly string[]).includes(key)) return `${name}.${key.slice(0, 40)} is not a setting this page changes. Change it in bots.yaml by hand.`;
		if (v === null || (field && !field.required && typeof v === "string" && !v.trim())) {
			if (field ? field.required : !MODEL_REMOVABLE.has(key)) return `${name}.${key} cannot be left out.`;
			if (explicit.has(key)) ops.push({ kind: "remove", path: [...at.path, key] });
			continue;
		}
		const ok = key === "images" ? typeof v === "boolean" : key === "context_window" || key === "max_tokens" ? typeof v === "number" && Number.isInteger(v) : typeof v === "string";
		if (!ok) return `${name}.${key} must be ${key === "images" ? "yes or no" : key === "context_window" || key === "max_tokens" ? "a whole number" : "text"}.`;
		if (field?.kind === "choice" && !field.choices?.some(([c]) => c === (v as string).trim())) return `${name}.${key} must be one of ${field.choices?.map(([c]) => c).join(", ")}.`;
		const value = typeof v === "string" ? v.trim() : (v as number | boolean);
		// A value that is what the file already reads as changes nothing: for a key the file does not write it would add a line, and for one it writes it would re-quote the line as written.
		if (now[key] === value) continue;
		ops.push({ kind: "set", path: [...at.path, key], value });
	}
	return ops;
}

// ---- what a staged file changes, read from the two files and not from anything the candidate says about itself ----

/** The keys the page writes, as dotted paths: everything else in bots.yaml (bind, port, allowed_hosts, mcp_config, build_repo, model.compat ...) it never changes. */
export const PAGE_KEYS: ReadonlySet<string> = new Set(["owner.name", "check_updates", ...LIMITS.map((l) => l.key), ...MODEL_KEYS.map((k) => `model.${k}`), "plugins", "plugins_off"]);

/** Whether a dotted key from changedKeys is one the page writes: PAGE_KEYS, a model key of an entry of `models:` (`models.<i>.<key>`), or a loaded plugin's setting. */
export const pageKey = (k: string, plugged: readonly PluginField[] = []): boolean => PAGE_KEYS.has(k) || plugged.some((f) => f.id === k) || (/^models\.\d+\./.test(k) && MODEL_KEYS.includes(k.replace(/^models\.\d+\./, "")));

/** The plugin keys changedKeys compares one level down: those whose settings are inside their mapping. */
export const deepKeys = (plugged: readonly PluginField[]): Set<string> => new Set(plugged.filter((f) => f.path.length > 1).map((f) => f.key));

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The dotted keys whose values differ between two parsed bots.yaml: top-level keys, and one level down inside `owner` and `model`, which the page writes key by key. */
export function changedKeys(was: unknown, now: unknown, deep: ReadonlySet<string> = new Set()): string[] {
	const a = isMap(was) ? was : {};
	const b = isMap(now) ? now : {};
	const out: string[] = [];
	for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
		if (isDeepStrictEqual(a[k], b[k])) continue;
		// The models list, entry by entry while its length and names stay: the page changes keys inside an entry, never the list.
		if (k === "models" && Array.isArray(a[k]) && Array.isArray(b[k]) && (a[k] as unknown[]).length === (b[k] as unknown[]).length) {
			const xs = a[k] as unknown[];
			const ys = b[k] as unknown[];
			if (xs.every((x, i) => isMap(x) && isMap(ys[i]) && x.name === (ys[i] as Record<string, unknown>).name)) {
				xs.forEach((x, i) => {
					const y = ys[i] as Record<string, unknown>;
					const xm = x as Record<string, unknown>;
					for (const j of new Set([...Object.keys(xm), ...Object.keys(y)])) if (!isDeepStrictEqual(xm[j], y[j])) out.push(`models.${i}.${j}`);
				});
				continue;
			}
		}
		// A plugin's key whose settings sit inside its mapping is compared key by key too, so a field the page writes is told from the rest.
		if (k === "owner" || k === "model" || deep.has(k)) {
			const x = a[k] ?? {};
			const y = b[k] ?? {};
			// Not a mapping on one side (a scalar, a list): the whole key changed, and the page does not write that.
			if (!isMap(x) || !isMap(y)) {
				out.push(k);
				continue;
			}
			for (const j of new Set([...Object.keys(x), ...Object.keys(y)])) if (!isDeepStrictEqual(x[j], y[j])) out.push(`${k}.${j}`);
		} else out.push(k);
	}
	return out;
}

/** The words for what a staged file changes, in the order the page lists them: the name, the limits, the model's keys, the plugins. Read from the two files. */
export function changeLabels(was: unknown, now: unknown, plugged: readonly PluginField[] = []): string[] {
	const keys = changedKeys(was, now, deepKeys(plugged));
	const pf = (k: string) => plugged.findIndex((f) => f.id === k);
	const entryKey = (k: string) => (k.startsWith("model.") ? k.slice(6) : /^models\.\d+\./.test(k) ? k.replace(/^models\.\d+\./, "") : undefined);
	const label = (k: string): string => (k === "owner.name" ? "Your name" : k === "check_updates" ? CHECK_UPDATES : pf(k) >= 0 ? plugged[pf(k)].label : entryKey(k) === "chat_thinking" ? "Thinking in chats" : entryKey(k) !== undefined ? `Model ${entryKey(k)}` : (LIMITS.find((l) => l.key === k)?.label ?? k));
	const rank = (k: string): number => (k === "owner.name" ? 0 : LIMITS.findIndex((l) => l.key === k) >= 0 ? 1 + LIMITS.findIndex((l) => l.key === k) : pf(k) >= 0 ? 50 + pf(k) : entryKey(k) !== undefined && MODEL_KEYS.includes(entryKey(k)!) ? 100 + MODEL_KEYS.indexOf(entryKey(k)!) : k === "plugins" ? 200 : 300);
	const out = keys.filter((k) => k !== "plugins" && k !== "plugins_off").sort((x, y) => rank(x) - rank(y)).map(label);
	if (keys.includes("plugins")) {
		const list = (v: unknown) => (isMap(v) ? [] : Array.isArray(v) ? v.map(String) : []);
		const w = list(isMap(was) ? was.plugins : undefined);
		const n = list(isMap(now) ? now.plugins : undefined);
		if (n.some((x) => !w.includes(x))) out.push("Plugin added");
		if (w.some((x) => !n.includes(x))) out.push("Plugin removed");
		if (!out.some((x) => x.startsWith("Plugin"))) out.push("Plugins");
	}
	if (keys.includes("plugins_off")) {
		const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
		const w = list(isMap(was) ? was.plugins_off : undefined);
		const n = list(isMap(now) ? now.plugins_off : undefined);
		const name = (x: string) => x.replace(/\/+$/, "").split("/").pop()!.replace(/\.(ts|js|mjs)$/, "");
		for (const x of n.filter((x) => !w.includes(x))) out.push(`${name(x)} off`);
		for (const x of w.filter((x) => !n.includes(x))) out.push(`${name(x)} on`);
	}
	return out;
}
