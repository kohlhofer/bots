// The plugin loader and installer. A plugin is trusted code the owner installs by naming its folder in bots.yaml `plugins:`; it runs in this
// process as the owner (docs/plugins.md). It adds tools and declares what each does. The core decides who gets them, and enforces the gate,
// the taint rule, the save rule and the grants from those declarations. A plugin registers no hook and no section, and cannot take a core
// tool's name; nothing here is a sandbox. The API a plugin is written against, EXPERIMENTAL, is src/plugin-api.ts: types only.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import YAML from "yaml";
import type { Config } from "./config.ts";
import { imageContent, workImage } from "./images.ts";
import { PLUGIN_API, type Effect, type Plugin, type PluginAsk, type PluginCaller, type PluginEnv, type PluginMessage, type PluginOptIn, type PluginPage, type PluginTool } from "./plugin-api.ts";
import { CORE_KEYS } from "./config.ts";
import { flatAssets, type Asset } from "./ui-files.ts";
import type { Host } from "./platform.ts";
import { confine, CORE_HEADERS, readConfined, readHeaders, split, statConfined, ulid, writeConfined, type House, type Message } from "./house.ts";
import { CHECKOUT, expandHome, realOr, within } from "./shell-box.ts";
import { hashText, TOOL_NAME } from "./persona.ts";
import { hasHidden } from "./text.ts";
import { PROVIDER_PLUGINS } from "./providers.ts";
import { caller, text } from "./tools/common.ts";

// Everything below is the core's: not API.

/** An installed plugin tool as the core reads it: the declarations with their defaults applied. */
export type Declared = {
	plugin: string;
	label: string;
	line: string;
	guide: string;
	effect: Effect;
	/** The plugin declared the effect; false means the core read "write" for it. */
	effectDeclared: boolean;
	taints: boolean;
	workers: boolean;
	minTimeoutMs?: number;
	warning?: string;
	/** Never throws: a throw of the plugin's own reads as its reason. */
	available(): string | undefined;
	/** An opt-in: the tools naming it gives (PluginOptIn). */
	gives?: readonly string[];
	/** A tool an opt-in gives: that opt-in's name. It cannot be named in bots.tools alone. */
	member?: string;
	/** A write tool whose refused call becomes an approval card (PluginTool.ask); for an opt-in, every write tool it gives asks. */
	asks: boolean;
	/** The tool's own ask (a tool, not an opt-in): its show never throws, its run turns a throw into a failed call. */
	ask?: PluginAsk;
};
export type ToolCatalog = ReadonlyMap<string, Declared>;
export type PluginLoad = { spec: string; path?: string; /** The real path of the file imported: inside `path`, or where a linked index file leads. */ entry?: string; /** The plugin's `ui` folder, real and inside its own. */ ui?: string; plugin?: Plugin; state: "loaded" | "failed" | "refused"; error?: string; /** See GONE. */ gone?: true };
/** A loaded plugin as the web side serves it: its pages and files, and the bots.yaml value its config key parsed to (undefined when the key is absent). */
export type Active = { name: string; plugin: Plugin; pages: readonly PluginPage[]; files: Map<string, Asset>; config: unknown };
export type PluginReport = {
	spec: string;
	path?: string;
	entry?: string;
	name?: string;
	description?: string;
	/** The bots.yaml key it claims, and its pages' ids. */
	claims?: string;
	pages?: string[];
	service?: boolean;
	state: "loaded" | "failed" | "refused";
	error?: string;
	/** It came with an earlier bots and this one does not carry it (GONE): not loaded, and no reason to refuse the start. */
	gone?: true;
	/** What of a loaded plugin did not start (a message kind another plugin has, its house() or its service's start() threw): it is on, and that part of it is off. */
	problems?: string[];
	tools: { name: string; label: string; effect: Effect; /** The plugin said it; false: the core defaulted it to write. */ effectDeclared: boolean; taints: boolean; workers: boolean; minTimeoutMs?: number; warning?: string; available: string | undefined; /** A tool an opt-in gives: that opt-in. */ in?: string; /** An opt-in: the tools it gives. */ gives?: readonly string[] }[];
	/** Tools of a loaded plugin that were not installed, each with why (a name a core tool, another plugin or an MCP server has). */
	skipped: { name: string; why: string }[];
};
export type Installed = {
	tools: { name: string; plugin: string; tool: ToolRegistration }[];
	catalog: ToolCatalog;
	report: PluginReport[];
	/** Every name the core has for a tool of its own (reservedNames): what `bots.tools` may not name unless it is a core opt-in. */
	core: ReadonlySet<string>;
	/** The plugins that loaded, in order. */
	active: Active[];
	/** bots.yaml key -> the plugin that claims it. */
	claims: ReadonlyMap<string, string>;
};
/** What installPlugins reads of bots.yaml: the keys the core does not know, and the model block a plugin's config may default to. */
export type Claimable = { file: string; extra?: Readonly<Record<string, unknown>>; model?: { id: string; baseUrl: string; keyFile?: string }; /** Some plugin is off: a key nothing loaded claims may be its, and is let be (its code is not run to ask). */ off?: boolean };
export type Reserved = { names: ReadonlySet<string>; prefixes: readonly string[] };

export const PLUGIN_NAME = /^[a-z][a-z0-9-]{0,31}$/;
/** What a plugin outside this repo gets to import; one inside it is the owner's own code and gets no limit. */
export const IMPORT_TIMEOUT_MS = 30_000;
/** The keys a registration may carry that the core copies; every other key is dropped. */
const COPIED = ["name", "description", "parameters", "replay", "prepareArguments", "outputLimits", "execute"] as const;
/** Registration keys a plugin may not set: they would take the tool out of the model's and the gate's view. */
const FORBIDDEN = ["callers", "deferred", "executionMode", "structuredOutputSchema"] as const;
const TOOL_KEYS = new Set(["tool", "guide", "label", "line", "effect", "taints", "available", "workers", "minTimeoutMs", "warning", "ask"]);
const PLUGIN_KEYS = new Set(["name", "description", "api", "tools", "optIns", "kinds", "headers", "house", "config", "start", "pages", "ui", "apps", "secret", "provider"]);
/** The name a plugin's own secret (`secret: true`) has in the store: `_` is in no plugin's name, so no app a plugin adds has it, and the Apps page refuses it while the plugin is loaded. */
export const pluginSecretName = (p: Pick<Plugin, "name">): string => `plugin_${p.name}`;
const OPT_IN_KEYS = new Set(["name", "label", "line", "guide", "tools", "warning"]);
/** The message kinds the core writes or reads: a plugin's kinds are never one of these. */
export const CORE_KINDS = new Set(["message", "notice", "goal", "mcp-result", "reflect", "schedule", "ui-action", "voice", "relay", "worker-report", "upkeep"]);
const KIND = /^[a-z][a-z0-9-]{0,31}$/;
const HEADER = /^[a-z][a-z0-9_]{0,31}$/;
/** Names of the views the page has of its own: a page's alias is never one. */
const CORE_VIEWS = new Set(["home", "approvals", "bots", "p", "setup", "feed", "runs", "run", "search", "settings", "plugin", "signin", "review", "about", "apps"]);
const CONFIG_KEY = /^[a-z][a-z0-9_]{0,31}$/;
const PAGE_ID = /^[a-z][a-z0-9-]{0,31}$/;
const UI_FILE = /^[a-z0-9][a-z0-9-]*\.(css|js)$/;
/**
 * The plugins that come with bots and that the core knows something of without loading them. `key`: a bots.yaml key that loads the plugin by
 * itself, listed or not, so a block that was the core's before it was a plugin keeps working across the deploy that moved it, and voice stays
 * a default part of a house. `claims`: keys it claims that are let be while it is off or not added (tasks_daily, which was the core's before
 * tasks were a plugin); the plugin checks the value when it loads. `gives`: names in bots.tools it gives, a warning on a persona that names one
 * without it rather than a refused start. `keptWhen`: a house that keeps it on with nothing in bots.yaml, from before it was a plugin
 * (`plugins_off:` still turns it off). `headers`: old headers it reads as its messages (Plugin.headers), read while it is off too, so a
 * message written before it was a plugin keeps its authors. test/plugin-bundled.test.ts holds each entry to the plugin's own declarations.
 */
export type Bundled = { dir: string; key?: string; claims?: readonly string[]; gives?: readonly string[]; headers?: readonly string[]; keptWhen?: (house: string) => boolean };
export const BUNDLED: readonly Bundled[] = [
	{ key: "voice", dir: path.join(CHECKOUT, "plugins", "voice") },
	{ key: "composio", dir: path.join(CHECKOUT, "plugins", "composio") },
	{ key: "embeddings", dir: path.join(CHECKOUT, "plugins", "embeddings") },
	{ key: "digest", dir: path.join(CHECKOUT, "plugins", "digest") },
	{ key: "companion", dir: path.join(CHECKOUT, "plugins", "companion") },
	// A house with a task in runs/tasks/ already, so a Board in use stays on across the update that made it a plugin.
	{ dir: path.join(CHECKOUT, "plugins", "tasks"), claims: ["tasks_daily"], gives: ["tasks"], headers: ["task"], keptWhen: (house) => hasJson(path.join(house, "runs", "tasks")) },
];
/** Keys a bundled plugin claims without being loaded by them. */
export const SHIPPED_KEYS: ReadonlySet<string> = new Set(BUNDLED.flatMap((b) => b.claims ?? []));
/** Names in bots.tools a bundled plugin gives. */
export const SHIPPED_TOOLS: ReadonlySet<string> = new Set(BUNDLED.flatMap((b) => b.gives ?? []));

function hasJson(dir: string): boolean {
	try {
		return fs.readdirSync(dir).some((n) => n.endsWith(".json") && !n.startsWith("."));
	} catch {
		return false;
	}
}

/**
 * Reads the old headers of the bundled plugins that have them, on or off: their module is imported for `headers` and `kinds` and nothing else of
 * it runs. A module that does not import is logged, and its old messages read as they are.
 */
export async function readBundledHeaders(log: (line: string) => void): Promise<void> {
	for (const b of BUNDLED.filter((x) => x.headers?.length)) {
		try {
			const p = (await import(pathToFileURL(path.join(b.dir, "index.ts")).href)).default as Plugin;
			const mine = (p.headers ?? []).filter((h) => b.headers!.includes(h.name));
			const why = kindsProblem(p.kinds) ?? headersProblem(mine, p.kinds);
			if (why) log(`WARN plugin ${p.name}: its old headers are not read: ${why}`);
			else readHeaders(p.name, p.kinds ?? [], mine);
		} catch (err) {
			log(`WARN plugin ${b.dir}: its old headers are not read: ${firstLine(err)}`);
		}
	}
}

/** The bundled plugins this house keeps on from before they were plugins, whether or not they are off. */
export function keptOn(config: Pick<Config, "house">): string[] {
	return BUNDLED.filter((b) => b.keptWhen?.(config.house)).map((b) => b.dir);
}

/** What installPlugins and claimRefusal read of a config: its bots.yaml path, the keys the core does not know and the model block. */
export function claimable(config: Pick<Config, "house" | "extra" | "model" | "pluginsOff">): Claimable {
	const m = config.model;
	return { file: path.join(config.house, "bots.yaml"), ...(config.extra ? { extra: config.extra } : {}), ...(m ? { model: { id: m.id, baseUrl: m.baseUrl, ...(m.keyFile ? { keyFile: m.keyFile } : {}) } } : {}), ...(config.pluginsOff?.length ? { off: true } : {}) };
}

/** The folders to load: bots.yaml's `plugins:`, then each bundled plugin whose key bots.yaml has (with a value) and that is not listed, then a kept one; none that `plugins_off:` names. A bundled one this copy does not carry (some are private: they are in neither the public repository nor a release) is not asked for when `plugins:` lists a folder of its name: that is the owner's own copy, and it claims the key. The model providers are not among them: src/providers.ts imports them when the config is read. */
export function pluginSpecs(config: Pick<Config, "plugins" | "extra" | "pluginsOff"> & Partial<Pick<Config, "house">>): string[] {
	const off = new Set((config.pluginsOff ?? []).map((p) => realOr(p)));
	const listed = (config.plugins ?? []).filter((p) => !off.has(realOr(p)));
	const real = new Set((config.plugins ?? []).map((p) => realOr(p)));
	const kept = config.house ? keptOn({ house: config.house }) : [];
	const own = new Set(listed.map((p) => path.basename(p)));
	const wanted = bundledOn(config).filter((d) => fs.existsSync(d) || !own.has(path.basename(d)));
	return [...listed, ...[...wanted, ...kept].filter((d, i, all) => all.indexOf(d) === i && !real.has(realOr(d)) && !off.has(realOr(d)))];
}

/** The bundled plugins bots.yaml's keys ask for (a key with a value), whether or not they are off. */
export function bundledOn(config: Pick<Config, "extra">): string[] {
	return BUNDLED.filter((b) => b.key !== undefined && config.extra?.[b.key] !== undefined && config.extra[b.key] !== null).map((b) => b.dir);
}
const DAY_MS = 24 * 60 * 60_000;

/** The `bots.shell.write` paths of every persona.md, read raw: the loader runs before the personas are loaded, and a tool-less or broken file still counts. */
export function personaShellWrites(houseRoot: string): string[] {
	const out: string[] = [];
	let names: string[] = [];
	try {
		names = fs.readdirSync(path.join(houseRoot, "personas"));
	} catch {
		return out;
	}
	for (const name of names) {
		try {
			const fm = YAML.parse(split(fs.readFileSync(path.join(houseRoot, "personas", name, "persona.md"), "utf8")).yaml) as { bots?: { shell?: { write?: unknown } } } | null;
			const write = fm?.bots?.shell?.write;
			if (Array.isArray(write)) for (const w of write) if (typeof w === "string" && w.trim()) out.push(realOr(path.resolve(expandHome(w))));
		} catch {}
	}
	return out;
}

export const firstLine = (e: unknown): string => String((e as Error)?.message ?? e).split("\n")[0].slice(0, 300);

/** Why an import failed: its first line, and for a syntax error the file and line node puts first in its stack. */
function importError(e: unknown): string {
	const where = e instanceof SyntaxError ? /^(?:file:\/\/)?(\/.*:\d+)$/.exec(String(e.stack ?? "").split("\n")[0])?.[1] : undefined;
	return where ? `${where}: ${firstLine(e)}` : firstLine(e);
}

/** Where a plugin may not live, or undefined: inside the house only <house>/plugins/, and nowhere a persona's shell may write. */
export function placeProblem(real: string, house: string, writes: readonly string[]): string | undefined {
	if (within(house, real)) return `a plugin folder may not hold the house (${house}): a persona can write there, and what it writes would run as you at the next start`;
	if (within(real, house) && !within(real, realOr(path.join(house, "plugins")))) return `a plugin inside the house must be under ${path.join(house, "plugins")}/: a persona can write elsewhere there`;
	for (const w of writes) if (within(real, w) || within(w, real)) return `a persona's shell can write there (bots.shell.write ${w}): what it writes would run as you at the next start`;
	return undefined;
}

/**
 * Imports each plugin folder (or file) in order. Nothing is imported before its place is checked. A failure is that plugin's
 * state, never a throw; the caller decides whether to start (the runtime does not). A module that is slow keeps running after
 * the timeout reports it failed (a promise cannot be cancelled): the timeout is for plugins outside this repo and its timer does not hold the process.
 */
/**
 * What a listed plugin's card and the owner's notice say when its folder was one of bots' own `plugins/` and this version has none of that name:
 * a release dropped it. Such a plugin is not loaded and does not stop the start, since the update that took it away would otherwise never start,
 * and the owner could not open Settings to remove the line.
 */
export const GONE = "bots no longer comes with this plugin, so it is not loaded and its tools are off. Remove it in Settings, Plugins, or take its block out of bots.yaml.";

export async function loadPlugins(specs: readonly string[], houseRoot: string, opts: { timeoutMs?: number; repoPlugins?: string } = {}): Promise<PluginLoad[]> {
	const house = realOr(houseRoot);
	const own = realOr(opts.repoPlugins ?? path.join(CHECKOUT, "plugins"));
	const writes = personaShellWrites(house);
	const out: PluginLoad[] = [];
	for (const spec of specs) {
		const fail = (error: string, state: "failed" | "refused" = "failed", real?: string): PluginLoad => ({ spec, ...(real ? { path: real } : {}), state, error });
		let real: string;
		const abs = path.resolve(house, expandHome(spec));
		try {
			real = fs.realpathSync(abs);
		} catch {
			out.push(realOr(path.dirname(abs)) === own ? { ...fail(GONE), gone: true } : fail(`not found: ${spec}`));
			continue;
		}
		const place = placeProblem(real, house, writes);
		if (place) {
			out.push(fail(place, "refused", real));
			continue;
		}
		let entry = real;
		try {
			if (fs.statSync(real).isDirectory()) {
				const found = ["index.ts", "index.js"].map((n) => path.join(real, n)).find((p) => fs.existsSync(p));
				if (!found) {
					out.push(fail(`no index.ts or index.js in ${real}`, "failed", real));
					continue;
				}
				entry = fs.realpathSync(found);
				// An index file that is a link out of the folder is code from wherever it leads, and it is that file's folder that is protected: that folder is checked as the plugin's own is.
				const outside = within(entry, real) ? undefined : placeProblem(path.dirname(entry), house, writes);
				if (outside) {
					out.push(fail(outside, "refused", real));
					continue;
				}
			} else if (![".ts", ".js", ".mjs"].includes(path.extname(real))) {
				out.push(fail(`${real} is not a .ts, .js or .mjs file`, "failed", real));
				continue;
			}
		} catch (err) {
			out.push(fail(firstLine(err), "failed", real));
			continue;
		}
		let mod: { default?: unknown };
		try {
			const importing = import(pathToFileURL(entry).href) as Promise<{ default?: unknown }>;
			if (within(real, CHECKOUT)) mod = await importing;
			else {
				const ms = opts.timeoutMs ?? IMPORT_TIMEOUT_MS;
				let timer: NodeJS.Timeout | undefined;
				const late = new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error(`did not load within ${ms} ms (it keeps running; fix it and restart)`)), ms);
					timer.unref();
				});
				try {
					mod = await Promise.race([importing, late]);
				} finally {
					clearTimeout(timer);
				}
				importing.catch(() => {});
			}
		} catch (err) {
			out.push(fail(importError(err), "failed", real));
			continue;
		}
		// A file with only type imports is read as CommonJS: its default is `module.exports`, an empty object. A CommonJS file that exports a plugin still loads.
		const p = mod.default as Record<string, unknown> | null | undefined;
		if (!p || typeof p !== "object" || Array.isArray(p) || (p.name === undefined && p.tools === undefined)) {
			out.push(fail("its default export is not a plugin: export default { name, tools }", "refused", real));
			continue;
		}
		const extra = Object.keys(p).filter((k) => !PLUGIN_KEYS.has(k));
		const bad = extra.length
			? `a plugin takes name, description, api, tools, optIns, kinds, headers, house, config, start, pages, ui, apps, secret and provider, not ${extra.join(", ")}`
			: typeof p.name !== "string" || !PLUGIN_NAME.test(p.name)
				? "its name must be a-z, 0-9 and -, at most 32, starting with a letter"
				: p.api !== undefined && (!Number.isInteger(p.api) || (p.api as number) < 1)
					? "api must be a whole number, the PLUGIN_API version it needs"
				: p.api !== undefined && (p.api as number) > PLUGIN_API
					? `it needs plugin API ${String(p.api)}, and this bots has ${PLUGIN_API}: update bots`
				: p.tools === undefined && p.start === undefined && p.pages === undefined && p.provider === undefined && p.house === undefined
					? "a plugin gives tools, house hooks, a service (start), pages or a model provider: it has none"
				: p.house !== undefined && typeof p.house !== "function"
					? "house must be a function"
				: (kindsProblem(p.kinds) ?? headersProblem(p.headers, p.kinds) ?? (p.optIns !== undefined && !Array.isArray(p.optIns) ? "optIns must be a list" : undefined) ?? (p.optIns as unknown[] | undefined)?.map(optInProblem).find(Boolean))
					? (kindsProblem(p.kinds) ?? headersProblem(p.headers, p.kinds) ?? (p.optIns !== undefined && !Array.isArray(p.optIns) ? "optIns must be a list" : undefined) ?? (p.optIns as unknown[] | undefined)?.map(optInProblem).find(Boolean))
					: p.provider !== undefined && !PROVIDER_PLUGINS.includes(p as Plugin)
						? "a model provider must come with bots for now (src/providers.ts): the model is read before other plugins load"
					: p.tools !== undefined && typeof p.tools !== "function"
						? "tools must be a function"
						: p.start !== undefined && typeof p.start !== "function"
							? "start must be a function"
							: p.apps !== undefined && (p.apps !== true || typeof p.start !== "function")
								? "apps must be true, and a plugin that adds apps needs a service (start) to add them"
							: p.secret !== undefined && (p.secret !== true || p.apps !== undefined || typeof p.start !== "function" || (p.name as string).length > 25)
								? "secret must be true, in a plugin with a service (start), no apps (they bring a secret) and a name of at most 25 characters"
							: p.description !== undefined && (typeof p.description !== "string" || hasHidden(p.description))
								? "description must be plain text"
								: (configProblem(p.config) ?? pagesProblem(p, real));
		if (bad) {
			out.push(fail(bad, "refused", real));
			continue;
		}
		const ui = typeof p.ui === "string" ? path.join(real, p.ui) : undefined;
		out.push({ spec, path: real, entry, ...(ui ? { ui: realOr(ui) } : {}), plugin: p as unknown as Plugin, state: "loaded" });
	}
	return out;
}

/** The problem with a plugin's `kinds`, or undefined. */
function kindsProblem(k: unknown): string | undefined {
	if (k === undefined) return undefined;
	if (!Array.isArray(k)) return "kinds must be a list of message kinds";
	for (const x of k) {
		if (typeof x !== "string" || !KIND.test(x)) return `kinds: ${String(x).slice(0, 40)} is not a kind: a-z, 0-9 and -, at most 32`;
		if (CORE_KINDS.has(x)) return `kinds: ${x} is a kind of the core`;
	}
	return undefined;
}

/** The problem with a plugin's old `headers`, or undefined. */
function headersProblem(h: unknown, kinds: unknown): string | undefined {
	if (h === undefined) return undefined;
	if (!Array.isArray(h)) return "headers must be a list";
	if (h.length && !(Array.isArray(kinds) && kinds.length)) return "headers are read as the plugin's messages: it needs kinds";
	for (const x of h as unknown[]) {
		const r = x && typeof x === "object" ? (x as Record<string, unknown>) : {};
		if (typeof r.name !== "string" || !HEADER.test(r.name)) return `headers: ${String(r.name).slice(0, 40)} is not a header name: a-z, 0-9 and _, at most 32`;
		if (CORE_HEADERS.has(r.name)) return `headers: ${r.name} is a header the core reads`;
		if (typeof r.read !== "function") return `headers: ${r.name} needs read(value, kind)`;
		if ((h as { name?: unknown }[]).filter((y) => y?.name === r.name).length > 1) return `headers: ${r.name} is named twice`;
	}
	return undefined;
}

/** The problem with one opt-in's shape, or undefined; whether its tools are the plugin's is checked at install. */
function optInProblem(o: unknown): string | undefined {
	if (!o || typeof o !== "object" || Array.isArray(o)) return "an opt-in must be { name, label, line, guide, tools }";
	const e = o as Record<string, unknown>;
	const unknown = Object.keys(e).filter((k) => !OPT_IN_KEYS.has(k));
	if (unknown.length) return `an opt-in takes name, label, line, guide, tools and warning, not ${unknown.join(", ")}`;
	const name = String(e.name);
	if (typeof e.name !== "string" || !TOOL_NAME.test(e.name)) return `opt-in ${name.slice(0, 60)} is not a tool name`;
	if (!oneLine(e.label, 40)) return `opt-in ${name}: label must be one plain line of 1 to 40 characters`;
	if (!oneLine(e.line, 200)) return `opt-in ${name}: line must be one plain line of 1 to 200 characters`;
	if (!oneLine(e.guide, 600)) return `opt-in ${name}: guide must be one plain line of at most 600 characters`;
	if (!Array.isArray(e.tools) || !e.tools.length || e.tools.some((t) => typeof t !== "string")) return `opt-in ${name}: tools must name its tools`;
	if (e.warning !== undefined && !oneLine(e.warning, 600)) return `opt-in ${name}: warning must be one plain line of at most 600 characters`;
	return undefined;
}

/** The problem with a plugin's `config`, or undefined: a key the core has, or one that is not a plain name, refuses the plugin. */
function configProblem(c: unknown): string | undefined {
	if (c === undefined) return undefined;
	if (!c || typeof c !== "object" || Array.isArray(c)) return "config must be { key, parse }";
	const { key, parse, settings, place, ...rest } = c as Record<string, unknown>;
	if (Object.keys(rest).length) return `config takes key, parse, settings and place, not ${Object.keys(rest).join(", ")}`;
	if (place !== undefined && place !== "general" && place !== "model") return "config.place must be general or model";
	if (typeof key !== "string" || !CONFIG_KEY.test(key)) return "config.key must be a-z, 0-9 and _, at most 32, starting with a letter";
	if (CORE_KEYS.has(key)) return `config.key ${key} is a bots.yaml key of the core`;
	if (typeof parse !== "function") return "config.parse must be a function";
	if (settings === undefined) return undefined;
	if (!Array.isArray(settings) || !settings.length || settings.length > 20) return "config.settings must be a list of 1 to 20 fields";
	const ats = settings.map((f) => (f && typeof f === "object" ? (f as Record<string, unknown>).at : undefined));
	if (ats.includes(undefined) && settings.length > 1) return "config.settings: a field without at is the key's own value, and the only field";
	if (new Set(ats).size !== ats.length) return "config.settings: two fields have the same at";
	const kinds = settings.map((f) => (f && typeof f === "object" ? (f as Record<string, unknown>).kind : undefined));
	for (const k of ["server", "key_file"]) if (kinds.filter((x) => x === k).length > 1) return `config.settings: at most one field is a ${k}, since the page pairs it with the model`;
	return settings.map(settingProblem).find(Boolean);
}

const SETTING_KINDS = new Set(["int", "duration", "text", "yesno", "choice", "persona", "server", "key_file", "model"]);

/** The problem with one of `config.settings` (PluginSetting), or undefined. */
function settingProblem(f: unknown, i: number): string | undefined {
	if (!f || typeof f !== "object" || Array.isArray(f)) return `config.settings ${i + 1} must be { label, kind, ... }`;
	const { at, label, kind, help, min, choices, default: dflt, required, ...rest } = f as Record<string, unknown>;
	const name = typeof at === "string" ? at.slice(0, 32) : String(i + 1);
	if (Object.keys(rest).length) return `config.settings ${name} takes at, label, kind, help, min, choices, default and required, not ${Object.keys(rest).join(", ")}`;
	if (at !== undefined && (typeof at !== "string" || !CONFIG_KEY.test(at))) return `config.settings ${name}: at must be a-z, 0-9 and _, at most 32, starting with a letter`;
	if (!oneLine(label, 40)) return `config.settings ${name}: label must be one plain line of 1 to 40 characters`;
	if (typeof kind !== "string" || !SETTING_KINDS.has(kind)) return `config.settings ${name}: kind must be int, duration, text, yesno, choice, persona, server, key_file or model`;
	if (help !== undefined && !oneLine(help, 200)) return `config.settings ${name}: help must be one plain line of at most 200 characters`;
	if (min !== undefined && (kind !== "int" || !Number.isInteger(min))) return `config.settings ${name}: min is a whole number, for an int`;
	if (kind === "choice" ? !Array.isArray(choices) || !choices.length || choices.some((c) => !Array.isArray(c) || c.length !== 2 || typeof c[0] !== "string" || !c[0] || !oneLine(c[1], 80)) : choices !== undefined)
		return `config.settings ${name}: choices is a list of [value, words], for a choice`;
	if (required !== undefined && typeof required !== "boolean") return `config.settings ${name}: required must be true or false`;
	if (dflt !== undefined && !(kind === "int" ? Number.isInteger(dflt) : kind === "yesno" ? typeof dflt === "boolean" : typeof dflt === "string")) return `config.settings ${name}: default must be a value of its kind`;
	return undefined;
}

/**
 * The problem with a plugin's `ui` and `pages`, or undefined. The ui folder is inside the plugin's own (so the place checks that protect the plugin
 * protect it), and each page's module and stylesheets are files there with a plain lower-case name.
 */
function pagesProblem(p: Record<string, unknown>, real: string): string | undefined {
	if (p.ui === undefined && p.pages === undefined) return undefined;
	// Declarative pages alone (API 9) need no ui folder: the core draws them.
	const declarative = Array.isArray(p.pages) && p.pages.every((pg) => !!pg && typeof pg === "object" && (pg as Record<string, unknown>).query !== undefined);
	let files: Set<string> | null = null;
	if (!(p.ui === undefined && declarative)) {
		if (typeof p.ui !== "string" || !p.ui || path.isAbsolute(p.ui)) return "ui must be a folder inside the plugin's, given relative to it";
		let dir: string;
		try {
			if (!fs.statSync(real).isDirectory()) return "a plugin with ui or pages must be a folder";
			dir = fs.realpathSync(path.join(real, p.ui));
		} catch {
			return `its ui folder ${p.ui} is not there`;
		}
		if (dir === real || !within(dir, real)) return `its ui folder ${p.ui} must be inside the plugin's own folder`;
		if (p.pages === undefined) return undefined;
		files = new Set(fs.readdirSync(dir));
	}
	if (!Array.isArray(p.pages)) return "pages must be a list";
	const ids = new Set<string>();
	for (const pg of p.pages as unknown[]) {
		if (!pg || typeof pg !== "object") return "a page must be { id, label, module, styles?, place? } or { id, label, query, place? }";
		const { id, label, module, styles, place, alias, icon, query, ...rest } = pg as Record<string, unknown>;
		if (Object.keys(rest).length) return `a page takes id, label, query or module, styles, place, alias and icon, not ${Object.keys(rest).join(", ")}`;
		if (icon !== undefined && (typeof icon !== "string" || !PAGE_ID.test(icon))) return `page ${String(id)}: icon must be the name of one of the page's icons`;
		if (alias !== undefined && (typeof alias !== "string" || !PAGE_ID.test(alias) || CORE_VIEWS.has(alias))) return `page ${String(id)}: alias must be a-z, 0-9 and -, and not one of the page's own views`;
		const slot = place === "navigation";
		if (slot && (query !== undefined || alias !== undefined || icon !== undefined)) return `page ${String(id)}: a UI slot needs a module and has no alias or icon`;
		if (!slot && place !== undefined && place !== "sidebar" && place !== "apps" && place !== "home" && place !== "chat" && place !== "settings") return `page ${String(id)}: place is "sidebar", "apps", "home", "chat", "settings" or "navigation"`;
		if ((place === "home" || place === "chat") && (alias !== undefined || icon !== undefined)) return `page ${String(id)}: a section on Home or in the chat has no alias or icon`;
		if (place === "settings" && (alias !== undefined || icon !== undefined)) return `page ${String(id)}: a Settings tab has no alias or icon`;
		if (place === "apps" && p.apps !== true) return `page ${String(id)}: only a plugin that adds apps (apps: true) has a page in Apps`;
		if (typeof id !== "string" || !PAGE_ID.test(id) || ids.has(id)) return "a page's id must be a-z, 0-9 and -, at most 32, and not repeat";
		ids.add(id);
		if (!oneLine(label, 40)) return `page ${id}: label must be one plain line of 1 to 40 characters`;
		if (query !== undefined) {
			const q = queryProblem(p, id, query, module, styles);
			if (q) return q;
			continue;
		}
		for (const f of [module, ...(styles === undefined ? [] : Array.isArray(styles) ? styles : [null])]) {
			if (typeof f !== "string" || !UI_FILE.test(f)) return `page ${id}: ${String(f)} is not a file name: lower-case, ending in .js or .css`;
			if (!files!.has(f)) return `page ${id}: ${f} is not in its ui folder`;
		}
		if (!String(module).endsWith(".js") || (Array.isArray(styles) && styles.some((x) => !String(x).endsWith(".css")))) return `page ${id}: module is a .js file and styles are .css files`;
	}
	return undefined;
}

/** A declarative page (API 9): a view's name and nothing to import, and a service (start) to answer it. */
function queryProblem(p: Record<string, unknown>, id: string, query: unknown, module: unknown, styles: unknown): string | undefined {
	if (module !== undefined || styles !== undefined) return `page ${id}: a page has a query or a module, not both, and a query page no styles`;
	if (typeof query !== "string" || !/^[a-z][a-z0-9_-]{0,39}$/.test(query)) return `page ${id}: query must name one of the service's views: a-z, 0-9, - and _`;
	if (typeof p.start !== "function") return `page ${id}: a query page needs a service (start) whose views answer it`;
	return undefined;
}

const oneLine = (s: unknown, max: number, min = 1): boolean => typeof s === "string" && s.length >= min && s.length <= max && !/[\r\n\t]/.test(s) && !hasHidden(s);

/** The problem with a plugin tool's shape or declarations, or undefined. Any one refuses the whole plugin. */
function shapeProblem(t: unknown): string | undefined {
	if (!t || typeof t !== "object" || Array.isArray(t)) return "a tool must be an object: { tool, guide, label, line }";
	const e = t as Record<string, unknown>;
	const unknown = Object.keys(e).filter((k) => !TOOL_KEYS.has(k));
	if (unknown.length) return `a tool takes tool, guide, label, line, effect, taints, available, workers, minTimeoutMs, warning and ask, not ${unknown.join(", ")}`;
	const r = e.tool as Record<string, unknown> | undefined;
	if (!r || typeof r !== "object") return "tool must be the registration (defineTool)";
	const name = String(r.name);
	for (const k of FORBIDDEN) if (r[k] !== undefined) return `${name}: ${k} is not allowed on a plugin's tool`;
	if (typeof r.name !== "string" || !TOOL_NAME.test(r.name)) return `${name.slice(0, 60)} is not a tool name: a-z, 0-9 and _, at most 48, starting with a letter`;
	if (typeof r.execute !== "function") return `${name}: execute must be a function`;
	if (typeof r.description !== "string" || !r.description.trim()) return `${name}: description is empty`;
	if (!r.parameters || typeof r.parameters !== "object") return `${name}: parameters must be a schema object`;
	if (r.replay !== undefined && r.replay !== "safe" && r.replay !== "unsafe") return `${name}: replay must be safe or unsafe`;
	if (r.replay === "safe" && (e.effect ?? "write") !== "read") return `${name}: replay safe is only for a tool whose effect is read: a crash mid-call would repeat an outside write. Leave replay out, or declare effect read`;
	if (!oneLine(e.guide, 600)) return `${name}: guide must be one plain line of at most 600 characters`;
	if (!oneLine(e.label, 40)) return `${name}: label must be one plain line of 1 to 40 characters`;
	if (!oneLine(e.line, 200)) return `${name}: line must be one plain line of 1 to 200 characters`;
	if (e.effect !== undefined && e.effect !== "read" && e.effect !== "write") return `${name}: effect must be "read" or "write"`;
	if (e.taints !== undefined && typeof e.taints !== "boolean") return `${name}: taints must be true or false`;
	if (e.workers !== undefined && typeof e.workers !== "boolean") return `${name}: workers must be true or false`;
	if (e.available !== undefined && typeof e.available !== "function") return `${name}: available must be a function`;
	if (e.warning !== undefined && !oneLine(e.warning, 600)) return `${name}: warning must be one plain line of at most 600 characters`;
	if (e.minTimeoutMs !== undefined && (!Number.isInteger(e.minTimeoutMs) || (e.minTimeoutMs as number) < 1 || (e.minTimeoutMs as number) > DAY_MS)) return `${name}: minTimeoutMs must be a whole number of ms up to 24 hours`;
	if (e.ask !== undefined) {
		const a = e.ask as Record<string, unknown> | null;
		if (!a || typeof a !== "object" || typeof a.show !== "function" || typeof a.run !== "function" || (a.target !== undefined && typeof a.target !== "function")) return `${name}: ask must be { show(args), run(args, signal) }`;
		if ((e.effect ?? "write") !== "write") return `${name}: ask is for a tool whose effect is write: a read never needs a card`;
	}
	if (e.workers === true && (e.effect ?? "write") === "write") return `${name}: a tool that acts outside the house (effect write, or none declared) cannot be given to workers`;
	return undefined;
}

/**
 * Asks each loaded plugin for its tools and checks them: the shape and declarations (a problem refuses the whole plugin) and the
 * names (a tool whose name a core tool, an MCP server or an earlier plugin has is left out alone). Synchronous, in plugin order,
 * so the first plugin wins and the result is the same at every start.
 */
export function installPlugins(loads: readonly PluginLoad[], env: PluginEnv, reserved: Reserved, yaml: Claimable = { file: "bots.yaml" }): Installed {
	const out: Installed = { tools: [], catalog: new Map(), report: [], core: reserved.names, active: [], claims: new Map() };
	const catalog = out.catalog as Map<string, Declared>;
	const claims = out.claims as Map<string, string>;
	const names = new Set<string>();
	for (const load of loads) {
		const entry: PluginReport = { spec: load.spec, ...(load.path ? { path: load.path } : {}), ...(load.entry ? { entry: load.entry } : {}), ...(load.plugin ? { name: load.plugin.name } : {}), state: load.state, ...(load.error ? { error: load.error } : {}), ...(load.gone ? { gone: true as const } : {}), tools: [], skipped: [] };
		out.report.push(entry);
		const plugin = load.plugin;
		if (load.state !== "loaded" || !plugin) continue;
		if (plugin.description) entry.description = plugin.description;
		const refuse = (why: string) => {
			entry.state = "refused";
			entry.error = why;
		};
		if (out.report.some((r) => r !== entry && r.name === plugin.name && r.state === "loaded")) {
			refuse(`another plugin is called ${plugin.name}: the one named first keeps the name`);
			continue;
		}
		const key = plugin.config?.key;
		if (key !== undefined && claims.has(key)) {
			refuse(`the bots.yaml key ${key} is claimed by ${claims.get(key)}, listed earlier`);
			continue;
		}
		// The key's value, parsed by the plugin: a bad value stops the start as a bad core key does.
		let config: unknown;
		const raw = key !== undefined ? yaml.extra?.[key] : undefined;
		if (key !== undefined && raw !== undefined && raw !== null) {
			try {
				config = plugin.config!.parse(raw, { file: yaml.file, ...(yaml.model ? { model: yaml.model } : {}) });
			} catch (err) {
				refuse(firstLine(err));
				continue;
			}
		}
		let given: readonly PluginTool[];
		try {
			given = plugin.tools ? plugin.tools(env) : [];
			if (!Array.isArray(given)) throw new Error("tools() must return a list");
		} catch (err) {
			refuse(`tools() failed: ${firstLine(err)}`);
			continue;
		}
		const problem = given.map(shapeProblem).find(Boolean);
		if (problem) {
			refuse(problem);
			continue;
		}
		const mine = new Set<string>();
		const installing: { name: string; reg: ToolRegistration; declared: Declared }[] = [];
		for (const t of given) {
			const r = t.tool as unknown as Record<string, unknown>;
			const name = r.name as string;
			const why = reserved.names.has(name)
				? "a core tool has this name"
				: reserved.prefixes.find((p) => name.startsWith(p))
					? `its name starts with ${reserved.prefixes.find((p) => name.startsWith(p))}, which an MCP server or a core tool family has`
					: names.has(name) || mine.has(name)
						? "an earlier plugin or tool has this name"
						: undefined;
			if (why) {
				entry.skipped.push({ name, why });
				continue;
			}
			mine.add(name);
			const reg = Object.fromEntries(COPIED.filter((k) => r[k] !== undefined).map((k) => [k, r[k]])) as unknown as ToolRegistration;
			const available = t.available;
			installing.push({
				name,
				reg,
				declared: {
					plugin: plugin.name,
					label: t.label,
					line: t.line,
					guide: t.guide,
					effect: t.effect ?? "write",
					effectDeclared: t.effect !== undefined,
					taints: t.taints ?? true,
					workers: t.workers ?? false,
					...(t.minTimeoutMs !== undefined ? { minTimeoutMs: t.minTimeoutMs } : {}),
					...(t.warning !== undefined ? { warning: t.warning } : {}),
					asks: !!t.ask,
					...(t.ask ? { ask: safeAsk(t.ask) } : {}),
					available: () => {
						try {
							const why: unknown = available?.call(t);
							return why === undefined || typeof why === "string" ? why : "its check failed: available() must return a reason or undefined";
						} catch (err) {
							return `its check failed: ${firstLine(err)}`;
						}
					},
				},
			});
		}
		// Opt-ins: each names tools of this plugin, which it then gives as one name in bots.tools.
		const groups: { name: string; declared: Declared }[] = [];
		let groupProblem: string | undefined;
		for (const o of plugin.optIns ?? []) {
			const missing = o.tools.filter((t) => !installing.some((i) => i.name === t));
			const clash = reserved.names.has(o.name) ? "a core tool has this name" : names.has(o.name) || mine.has(o.name) || groups.some((g) => g.name === o.name) ? "an earlier plugin or tool has this name" : undefined;
			if (missing.length || clash) {
				groupProblem = missing.length ? `opt-in ${o.name} names ${missing.join(", ")}, which it does not give` : `opt-in ${o.name}: ${clash}`;
				break;
			}
			const members = installing.filter((i) => o.tools.includes(i.name));
			for (const m of members) m.declared.member = o.name;
			groups.push({ name: o.name, declared: optInDeclared(plugin.name, o, members.map((m) => m.declared)) });
		}
		if (groupProblem) {
			refuse(groupProblem);
			continue;
		}
		const read = plugin.headers?.find((h) => out.active.some((a) => a.plugin.headers?.some((x) => x.name === h.name)));
		if (read) {
			refuse(`the header ${read.name} is read by ${out.active.find((a) => a.plugin.headers?.some((x) => x.name === read.name))!.name}, listed earlier`);
			continue;
		}
		if (key !== undefined) {
			claims.set(key, plugin.name);
			entry.claims = key;
		}
		const pages = plugin.pages ?? [];
		if (pages.length) entry.pages = pages.map((pg) => pg.id);
		if (plugin.start) entry.service = true;
		out.active.push({ name: plugin.name, plugin, pages, files: load.ui ? pluginFiles(load.ui, plugin.name) : new Map(), config });
		if (plugin.headers?.length) readHeaders(plugin.name, plugin.kinds ?? [], plugin.headers);
		for (const { name, reg, declared } of installing) {
			names.add(name);
			out.tools.push({ name, plugin: plugin.name, tool: reg });
			catalog.set(name, declared);
			entry.tools.push({ name, label: declared.label, effect: declared.effect, effectDeclared: declared.effectDeclared, taints: declared.taints, workers: declared.workers, ...(declared.minTimeoutMs !== undefined ? { minTimeoutMs: declared.minTimeoutMs } : {}), ...(declared.warning !== undefined ? { warning: declared.warning } : {}), available: declared.available(), ...(declared.member ? { in: declared.member } : {}) });
		}
		for (const g of groups) {
			names.add(g.name);
			catalog.set(g.name, g.declared);
			entry.tools.push({ name: g.name, label: g.declared.label, effect: g.declared.effect, effectDeclared: g.declared.effectDeclared, taints: g.declared.taints, workers: false, ...(g.declared.warning !== undefined ? { warning: g.declared.warning } : {}), available: g.declared.available(), gives: g.declared.gives });
		}
	}
	return out;
}

/** A plugin's ask as the core calls it: show answers a line even when the plugin's throws, run answers a failed call for a throw. */
function safeAsk(a: PluginAsk): PluginAsk {
	return {
		// A throw is passed on: the core takes it as "not known", and such a card never runs.
		...(a.target
			? {
					target: async (args: Record<string, unknown>) => {
						const t: unknown = await a.target!.call(a, args);
						if (typeof t !== "string" || !t || t.length > 1000) throw new Error("the plugin did not say what the call acts on");
						return t;
					},
				}
			: {}),
		show: async (args) => {
			try {
				const line: unknown = await a.show.call(a, args);
				return typeof line === "string" && line.trim() ? line.replace(/\s+/g, " ").trim().slice(0, 500) : "The plugin did not say what this call does.";
			} catch (err) {
				return `What this call does could not be said: ${firstLine(err)}`;
			}
		},
		run: async (args, signal) => {
			try {
				const r: unknown = await a.run.call(a, args, signal);
				const o = r && typeof r === "object" ? (r as { text?: unknown; isError?: unknown }) : {};
				return { text: typeof o.text === "string" ? o.text : "The call answered nothing.", isError: o.isError === true };
			} catch (err) {
				return { text: `The call failed: ${firstLine(err)}`, isError: true };
			}
		},
	};
}

/** An opt-in's entry in the catalog: what the Setup page shows and the gate reads, from its tools' own declarations (the widest of them). */
function optInDeclared(plugin: string, o: PluginOptIn, members: readonly Declared[]): Declared {
	return {
		plugin,
		label: o.label,
		line: o.line,
		guide: o.guide,
		effect: members.some((m) => m.effect === "write") ? "write" : "read",
		effectDeclared: members.every((m) => m.effectDeclared),
		taints: members.some((m) => m.taints),
		workers: false,
		...(o.warning !== undefined ? { warning: o.warning } : {}),
		asks: members.some((m) => m.effect === "write") && members.every((m) => m.effect !== "write" || m.asks),
		available: () => members.map((m) => m.available()).find(Boolean),
		gives: [...o.tools],
	};
}

/** URL -> file for a plugin's ui folder: /ui/plugins/<plugin>/<file>, regular files with a plain lower-case .js or .css name, as ui-files lists the page's own. */
export function pluginFiles(dir: string, name: string): Map<string, Asset> {
	const out = new Map<string, Asset>();
	for (const [file, a] of flatAssets(dir)) out.set(`/ui/plugins/${name}/${file}`, a);
	return out;
}

/**
 * Why bots.yaml's keys are refused, or undefined: a key that is neither the core's nor claimed by a loaded plugin (nor a bundled plugin's, which its
 * presence loads at the next start) is an unknown field, as it always was; a claimed key's value is parsed by its plugin, and a throw is the reason.
 */
export function claimRefusal(yaml: Claimable, installed: Pick<Installed, "active" | "claims">): string | undefined {
	for (const [key, raw] of Object.entries(yaml.extra ?? {})) {
		const by = installed.claims.get(key);
		const plugin = by !== undefined ? installed.active.find((a) => a.name === by)?.plugin : undefined;
		if (!plugin) {
			if (BUNDLED.some((b) => b.key === key) || SHIPPED_KEYS.has(key) || yaml.off) continue;
			return `parsing ${yaml.file}: unknown field \`${key}\`: no core key, and no plugin listed in plugins: claims it`;
		}
		if (raw === undefined || raw === null) continue;
		try {
			plugin.config!.parse(raw, { file: yaml.file, ...(yaml.model ? { model: yaml.model } : {}) });
		} catch (err) {
			return firstLine(err);
		}
	}
	return undefined;
}

/** What a tool's plugin declares about it, in words: whether it leaves everything outside the house as it is (a read: it may still write in the house, as a task does) or acts outside it, and whether it brings in outside text or lets workers use it. `plugins` prints this and so does the page. */
export function declarationWords(t: Pick<PluginReport["tools"][number], "effect" | "effectDeclared" | "taints" | "workers">): string {
	return `${t.effect === "read" ? "says it changes nothing outside the house" : `acts outside the house (${t.effectDeclared ? "declared" : "not declared: counts as the same"})`}${t.taints ? ", brings in outside text" : ""}${t.workers ? ", workers may use it" : ""}`;
}

/** A house message as a plugin reads it (ServiceEnv.message): the fields of its header a plugin may rely on, and its body. */
export function pluginMessage(m: Message): PluginMessage {
	const o = m.meta.origin;
	return {
		id: m.meta.id,
		from: m.meta.from,
		to: m.meta.to,
		thread: m.meta.thread,
		created: m.meta.created,
		...(m.meta.kind ? { kind: m.meta.kind } : {}),
		body: m.body,
		...(o ? { origin: { from: o.from, ...(o.thread ? { thread: o.thread } : {}), ...(o.via ? { via: o.via } : {}) } } : {}),
	};
}

/** What plugin tools get of the core, for this house. */
export function pluginEnv(house: House, log: (line: string) => void, now: () => number, host: Host = { os: "darwin", arch: "arm64" }): PluginEnv {
	return Object.freeze({
		host: Object.freeze({ os: host.os, arch: host.arch }),
		owner: Object.freeze({ id: house.owner.id, name: house.owner.name }),
		work: path.join(house.root, "work"),
		confine: (rel: string) => confine(house, rel),
		readFile: (rel: string, max?: number) => readConfined(house, rel, max),
		writeFile: (rel: string, data: string | Uint8Array) => writeConfined(house, rel, data),
		stat: (rel: string) => statConfined(house, rel),
		caller: async (api: ToolExecutionApi, context: Context): Promise<PluginCaller> => {
			const c = await caller(api as never, context);
			const run = c.run ? { id: c.run.runId, deadline: c.run.deadline, messages: [...c.run.messages], hop: c.run.hop } : undefined;
			if (c.conv.kind === "persona" && c.conv.persona) return { kind: "persona", persona: c.conv.persona, ...(run ? { run } : {}) };
			if (c.conv.kind === "worker" && c.conv.worker && c.conv.parent) return { kind: "worker", worker: c.conv.worker, parent: c.conv.parent, ...(run ? { run } : {}) };
			return { kind: "other" };
		},
		image: (abs: string) => {
			// A path in work/ is read confined; a temp file the plugin made is read as given.
			const inside = path.relative(path.join(house.root, "work"), path.resolve(abs));
			return inside && !inside.startsWith("..") && !path.isAbsolute(inside) ? workImage(house, inside) : imageContent(abs);
		},
		ulid: () => ulid(now()),
		now,
		log,
		text,
	});
}

/**
 * Why a start is refused for the plugins, or undefined. A bots.yaml with no `plugins:` key loads no plugin, so a persona that names a tool no plugin gives
 * would lose it with only a notice, and the deploy would go green: that start is refused, naming the personas and tools, so the watcher rolls back.
 * `plugins: []` is the owner's choice and starts. The start and the Settings page's check of a change both call this.
 */
export function startRefusal(config: Pick<Config, "plugins" | "pluginsEmpty">, personas: Iterable<readonly [string, { tools: readonly string[] }]>, catalog: ToolCatalog, core: Iterable<string>): string | undefined {
	if (config.plugins !== undefined) return undefined;
	const known = new Set<string>([...core, ...catalog.keys(), ...SHIPPED_TOOLS]);
	const lines = [...personas].flatMap(([id, p]) => {
		const missing = p.tools.filter((t) => !known.has(t));
		return missing.length ? [`${id} names ${missing.join(", ")}`] : [];
	});
	if (!lines.length) return undefined;
	return `${config.pluginsEmpty ? "bots.yaml's plugins: key is empty" : "bots.yaml has no plugins: key"}, and ${lines.join(" and ")}, which nothing gives: check the spelling, or add plugins: with the folders that give them (docs/plugins.md)`;
}

/** Notes a problem of a loaded plugin, met once it runs, on its report: the Settings page shows it as partly loaded. */
export function pluginProblem(report: readonly PluginReport[], name: string, text: string): void {
	const r = report.find((x) => x.name === name && x.state === "loaded");
	if (r) (r.problems ??= []).push(text);
}

/**
 * What the owner is told of the plugins at a start, each with its log line: a tool a plugin could not install (its name is a core tool's, an MCP
 * server's or an earlier plugin's), and a plugin a release dropped (GONE).
 */
export function pluginNotices(report: readonly PluginReport[]): { warn: string; text: string; id: string }[] {
	return report.flatMap((r) => {
		const name = r.name ?? path.basename(r.spec);
		const gone = r.gone ? [{ warn: `${name}: not loaded, bots no longer comes with it`, text: `The plugin ${name} is in bots.yaml, and ${GONE}`, id: `plugin-gone-${hashText(r.spec)}` }] : [];
		return [...gone, ...r.skipped.map((s) => ({ warn: `${r.name}: its tool ${s.name} is not installed: ${s.why}`, text: `The plugin ${r.name} gives a tool called ${s.name}, which is not installed: ${s.why}. Its other tools work.`, id: `plugin-skip-${hashText(`${r.name} ${s.name} ${s.why}`)}` }))];
	});
}

/** Why a start is refused because a plugin did not load, or undefined: a plugin that does not load stops the start, so personas never lose a tool in silence. One a release dropped (GONE) does not: the owner is told instead. */
export function unloadedRefusal(report: readonly PluginReport[]): string | undefined {
	const unloaded = report.filter((r) => r.state !== "loaded" && !r.gone);
	return unloaded.length ? `the plugin${unloaded.length > 1 ? "s" : ""} named in bots.yaml did not load: ${unloaded.map((r) => `${r.spec}: ${r.error}`).join("; ")}` : undefined;
}

