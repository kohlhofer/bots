// The Settings page's one read: what this house runs with, as JSON. A pure builder over a small env object, so a test builds it from fakes and
// no route reaches into the runtime. It shows the model (never its key: only whether one was found, and the key file's name), the plugins the
// house lists with what each declares, who uses each tool and what is left out, and a few facts about this computer. It writes nothing, and every
// string a plugin or the model's server supplied passes escapeControls. Fields are only ever added, so a later stage can add more.
import path from "node:path";
import { budgetFor } from "./budget.ts";
import type { Config } from "./config.ts";
import { type ModelSettings, modelKey, NO_MODEL, probeSaid, type ProbeResult } from "./model.ts";
import { PROVIDER_DIRS, PROVIDER_PLUGINS, providerFor } from "./providers.ts";
import { readSignIn } from "./signin.ts";
import { CORE_OPT_INS } from "./persona.ts";
import { declarationWords, type Installed } from "./plugin.ts";
import { formatDuration } from "./config.ts";
import { escapeControls } from "./text.ts";
import { packageVersion } from "./release.ts";

/** A persona, as far as this page needs. */
export type SettingsPersona = { id: string; name: string; tools: readonly string[]; helperTools: readonly string[] };

export type SettingsEnv = {
	/** The model this process runs, or undefined with no model block. */
	model: ModelSettings | undefined;
	/** The model's state: true answers, a string is why not, undefined has not been checked yet. */
	modelState: true | string | undefined;
	sessionCompactTokens: number;
	plugins: Installed;
	/** Whether bots.yaml has a `plugins:` key with folders, a key with none, or no key. */
	pluginsKey: "listed" | "empty" | "absent";
	/** The folders `plugins:` lists, those `plugins_off:` turns off, and the bundled ones a bots.yaml key asks for: absolute, as this process read them. */
	listed: readonly string[];
	off: readonly string[];
	bundled: readonly string[];
	/** Plugins a house keeps on from before they were plugins (tasks, for a house with tasks): keptOn in src/plugin.ts. */
	kept?: readonly string[];
	personas: readonly SettingsPersona[];
	/** The folder holding the plugins that come with bots, so the page can say which ones those are. */
	repoPlugins: string;
	sha: string | null;
	house: string;
	/** When this process started, as the runtime's clock says it: the page tells a restart that came back by this changing. */
	startedAt: string;
	secrets: "keychain" | "file" | "memory";
	/** The only part of the process's environment this reads: the folder the model's key file sits under. */
	home: string;
};

/** A URL as the page may show it: no user name or password, no query and no fragment. Anything that is not a URL comes back empty. */
export function plainUrl(raw: string): string {
	try {
		const u = new URL(raw);
		u.username = "";
		u.password = "";
		u.search = "";
		u.hash = "";
		return u.toString();
	} catch {
		return "";
	}
}

/** A path with the home folder as `~`, so a folder under it reads the way the owner types it. */
export function tilde(p: string, home: string): string {
	return home.length > 1 && (p === home || p.startsWith(`${home}/`)) ? `~${p.slice(home.length)}` : p;
}

const clean = (s: string | undefined) => (s === undefined ? null : escapeControls(s));

export function settingsView(env: SettingsEnv) {
	const s = env.model;
	const model = s
		? {
				configured: true,
				state: env.modelState === true ? "ok" : env.modelState === undefined ? "checking" : "unreachable",
				why: typeof env.modelState === "string" ? escapeControls(env.modelState) : null,
				provider: s.provider,
				name: s.name,
				kind: s.kind,
				kind_label: providerFor(s.kind)?.label ?? s.kind,
				id: s.id,
				base_url: plainUrl(s.baseUrl),
				thinking: s.thinking,
				chat_thinking: s.chatThinking ?? null,
				context_window: s.contextWindow,
				max_tokens: s.maxTokens,
				images: s.images,
				// Only whether: the key and its folder never leave this function.
				key: s.signIn
					? { source: "signin", file: null, found: (() => { try { return !!readSignIn(s.kind, { HOME: env.home }); } catch { return false; } })() }
					: s.keyFile
						? { source: "file", file: s.keyFile, found: modelKey(s, { HOME: env.home }) !== undefined }
						: { source: "none", file: null, found: false },
				hosted: !!s.catalog,
				run_stops_at_tokens: budgetFor(s.contextWindow, s.maxTokens).stop,
				session_compact_tokens: env.sessionCompactTokens,
			}
		: { configured: false, state: "unreachable", why: NO_MODEL };

	const using = (tool: string, field: "tools" | "helperTools") => env.personas.filter((p) => p[field].includes(tool)).map((p) => ({ id: p.id, name: p.name }));
	const inRepoOf = (p: string | undefined) => p !== undefined && (p === env.repoPlugins || p.startsWith(`${env.repoPlugins}/`));
	// How bots.yaml asks for a folder: listed in plugins:, or a bundled plugin its key loads.
	const how = (abs: string | undefined) =>
		abs === undefined || env.listed.includes(abs) ? "listed" : env.bundled.includes(abs) ? "bundled" : env.kept?.includes(abs) ? "kept" : "listed";
	const items = env.plugins.report.map((r) => {
		const inRepo = inRepoOf(r.path);
		const active = env.plugins.active.find((a) => a.name === r.name);
		return {
			name: r.name === undefined ? null : escapeControls(r.name),
			on: true,
			how: how(r.path ?? r.spec),
			claims: r.claims ?? null,
			pages: (active?.pages ?? []).map((p) => ({ id: p.id, label: escapeControls(p.label) })),
			service: r.service === true,
			state: r.state,
			error: clean(r.error),
			problems: (r.problems ?? []).map((p) => escapeControls(p)),
			spec: tilde(r.spec, env.home),
			path: r.path === undefined ? null : tilde(r.path, env.home),
			in_repo: inRepo,
			description: clean(r.description),
			tools: r.tools.map((t) => ({
				name: t.name,
				label: escapeControls(t.label),
				line: clean(env.plugins.catalog.get(t.name)?.line),
				says: declarationWords(t),
				effect: t.effect,
				effect_declared: t.effectDeclared,
				taints: t.taints,
				workers: t.workers,
				min_timeout: t.minTimeoutMs === undefined ? null : formatDuration(t.minTimeoutMs),
				warning: clean(t.warning),
				// Asked now, on every read: a plugin's check can change (a program installed, a folder made) after the start.
				available: clean(env.plugins.catalog.get(t.name)?.available()),
				used_by: using(t.name, "tools"),
				helpers_of: using(t.name, "helperTools"),
				// An opt-in: the tools naming it gives; a tool an opt-in gives: that opt-in (PluginOptIn).
				...(t.gives ? { gives: [...t.gives] } : {}),
				...(t.in ? { in: t.in } : {}),
			})),
			skipped: r.skipped.map((k) => ({ name: escapeControls(k.name), why: escapeControls(k.why) })),
			provides: null as { label: string; used: boolean } | null,
		};
	});
	// An installed plugin that is off is not loaded, so nothing of it is known but its folder: its code does not run to say more.
	const offItems = env.off.map((abs) => ({
		name: escapeControls(path.basename(abs).replace(/\.(ts|js|mjs)$/, "")),
		on: false,
		how: how(abs),
		claims: null,
		pages: [],
		service: false,
		state: "off" as const,
		error: null,
		spec: tilde(abs, env.home),
		path: tilde(abs, env.home),
		in_repo: inRepoOf(abs),
		description: null,
		tools: [],
		skipped: [],
		provides: null,
	}));
	// The model providers: imported when the config is read, so always on and in no list of bots.yaml's. Shown so they do not read as missing.
	const providerItems = PROVIDER_PLUGINS.map((p, i) => ({
		name: escapeControls(p.name),
		on: true,
		how: "always" as const,
		claims: null,
		pages: [],
		service: false,
		state: "loaded" as const,
		error: null,
		spec: tilde(PROVIDER_DIRS[i], env.home),
		path: tilde(PROVIDER_DIRS[i], env.home),
		in_repo: true,
		description: clean(p.description),
		tools: [],
		skipped: [],
		provides: { label: escapeControls(p.provider!.label), used: s !== undefined && s.kind === p.provider!.kind },
	}));
	const known = new Set<string>([...CORE_OPT_INS, ...env.plugins.catalog.keys()]);
	const missing = env.personas.flatMap((p) => {
		const tools = p.tools.filter((t) => !known.has(t));
		return tools.length ? [{ persona: p.id, name: p.name, tools }] : [];
	});

	return {
		model,
		plugins: { key: env.pluginsKey, items: [...items, ...providerItems, ...offItems], missing },
		computer: { version: packageVersion(), sha: env.sha, house: tilde(env.house, env.home), started_at: env.startedAt, secrets: { kind: env.secrets } },
	};
}

/** The Config's view of its plugins key, for SettingsEnv. */
export const pluginsKey = (c: Pick<Config, "plugins" | "pluginsEmpty">): SettingsEnv["pluginsKey"] => (c.plugins ? "listed" : c.pluginsEmpty ? "empty" : "absent");

const LISTED = 20;

/** What the page says of one request to the model's server: the verdict in words, the models it listed (at most 20, each cut and cleaned), and when. */
export function checkView(found: ProbeResult, s: ModelSettings, checkedAt: string, held?: string) {
	const list = (ids: string[]) => ({ listed: ids.slice(0, LISTED).map((id) => escapeControls(id.slice(0, 200))), listed_count: ids.length });
	if (found.ok) {
		return {
			ok: true,
			url: plainUrl(found.url),
			status: found.status,
			said: `answered ${found.status} and lists ${escapeControls(s.id)}`,
			checked_at: checkedAt,
			// An answering list does not lift a refusal the runtime holds: say why runs still wait, so this does not read as State's opposite.
			...(held ? { held } : {}),
			not_checked: "Not checked: that the model calls tools, and the server's context length (at least 98304). Set both by hand; see docs/model.md.",
		};
	}
	return {
		ok: false,
		kind: found.kind,
		url: plainUrl(found.url),
		...(found.status !== undefined ? { status: found.status } : {}),
		said: escapeControls(probeSaid(found, s.id, s.keyFile)),
		...(found.listed ? list(found.listed) : {}),
		checked_at: checkedAt,
	};
}
