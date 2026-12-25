// The house's models: each a bots.yaml model entry that a provider plugin turns into an endpoint (plugins/openai, the one bundled: an
// OpenAI-compatible server through pi-ai's openai-completions API). The core parses the keys every model has and owns the budget, the check
// and the runs. Its settings are one object (ModelSettings) that feeds the runs, compaction, the checker, the judge, the probe and the builds.
import fs from "node:fs";
import { createModels, createProvider, type Api, type ApiKeyAuth, type CredentialStore, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { maxTokensCeiling } from "./budget.ts";
import type { BuildModel } from "./build.ts";
import type { Config } from "./config.ts";
import type { PluginProvider } from "./plugin-api.ts";
import { DEFAULT_KIND, providerFor } from "./providers.ts";
import { readKeyFile, sayOnce } from "./secret-file.ts";
import { KEY_OVER_HTTP, keyOverPlainHttp } from "./plain-http.ts";
import { catalogModel, catalogProvider, retiredModel, type CatalogId } from "./catalog.ts";
import { credentialStore, readSignIn } from "./signin.ts";

/** The thinking level of a runtime given no model settings (a test, with its faux model). */
export const THINKING_LEVEL = "xhigh" as const;

type Compat = NonNullable<Model<"openai-completions">["compat"]>;

export type ModelSettings = {
	/** The entry's name in `models:`; `default` for a lone `model:` block. */
	name: string;
	/** The provider plugin's kind that parsed the entry's own keys. */
	kind: string;
	api: "openai-completions" | "anthropic-messages" | "openai-responses";
	/** A hosted provider bots knows by name (src/catalog.ts): the model is the catalog's, and pi-ai's provider sends the request. */
	catalog?: CatalogId;
	/** The key is a sign-in from the Settings page (~/.config/bots/signin-<kind>.json), not a key file. */
	signIn?: boolean;
	/** The provider name Pi Durable keeps in every conversation. */
	provider: string;
	baseUrl: string;
	id: string;
	thinking: ModelThinkingLevel;
	/** The level of a run the owner's own message started, when it is another one. */
	chatThinking?: ModelThinkingLevel;
	contextWindow: number;
	maxTokens: number;
	images: boolean;
	compat: Compat;
	/** What the model is told for a level, where pi-ai needs an entry (xhigh and max). */
	thinkingMap?: Record<string, string | null>;
	/** A file name in ~/.config/bots/ that holds the key; absent: no key is sent. */
	keyFile?: string;
	/** The id bots.yaml names when its catalog retired it and `id` is the successor (src/catalog.ts, retiredModel). */
	retired?: string;
	/** The environment variable a build's coding agent gets the key in. */
	keyEnv: "BOTS_MODEL_KEY";
};

/** The model of this process, or why there is none. The only source is the model entries of bots.yaml. */
export type ModelChoice = { settings: ModelSettings; warn?: string } | { settings?: undefined; why: string; warn?: undefined };

/** Said by the probe, the status route and the log when bots.yaml has no model. Names no host. */
export const NO_MODEL = "no model configured: choose one in Settings, Model (or add a model block to bots.yaml), then restart bots";

export const LEVELS: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** The keys of a model entry the core reads, whatever its provider; every other key is the provider's. */
export const CORE_MODEL_KEYS: ReadonlySet<string> = new Set(["name", "kind", "id", "thinking", "chat_thinking", "context_window", "max_tokens", "images"]);
export const MODEL_NAME = /^[a-z][a-z0-9-]{0,31}$/;
/** Below this window a tool-rich persona's context after a run can be past the session threshold: it compacts after most runs. */
export const COMFORTABLE_WINDOW = 131_072;
/** A hosted model's context window when the entry names none: its own, but no more than this. */
export const HOSTED_WINDOW = 262_144;
/** The smallest window, with thinking off and with thinking on: below them a tool-rich persona's session has no room to save before it compacts (src/budget.ts, maxTokensCeiling). */
const MIN_WINDOW = 98_304;
const MIN_THINKING_WINDOW = 131_072;
/** With thinking on, a compaction's summary runs at the conversation's level and spends 0.8 of max tokens: below this it has no room to think and answer. */
const MIN_THINKING_MAX_TOKENS = 16_384;

function isMapping(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * The settings of one bots.yaml model entry, or an error that names the file and the key (`parsing <file>: <at>.<key> ...`). `at` is `model` for
 * the lone `model:` block (which has no `name`) and `models[<i>]` for an entry of the list. Its `kind` (default openai) picks the provider plugin
 * that reads the entry's own keys; the core reads the rest.
 */
export function parseModelEntry(raw: unknown, file: string, at = "model", find: (kind: string) => PluginProvider | undefined = providerFor): ModelSettings {
	const bad = (key: string, why: string): never => {
		throw new Error(`parsing ${file}: ${at}.${key} ${why}`);
	};
	if (!isMapping(raw)) throw new Error(`parsing ${file}: ${at} must be a mapping`);
	const own = (k: string) => raw[k] !== undefined && raw[k] !== null;
	const str = (k: string): string => (typeof raw[k] === "string" ? (raw[k] as string).trim() : bad(k, "must be text"));
	let name = "default";
	if (at === "model") {
		if (raw.name !== undefined) throw new Error(`parsing ${file}: unknown field \`model.name\`: a name is for an entry of models:`);
	} else {
		if (!own("name")) bad("name", "is required: a short name such as local, lower case letters, digits and dashes");
		name = str("name");
		if (!MODEL_NAME.test(name)) bad("name", "must be lower case letters, digits and dashes, starting with a letter (at most 32)");
	}
	const kind = own("kind") ? str("kind") : DEFAULT_KIND;
	const provider = find(kind);
	if (!provider) bad("kind", `names no provider: ${JSON.stringify(kind.slice(0, 40))} is not one bots has (${DEFAULT_KIND} is)`);
	const rest: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(raw)) if (!CORE_MODEL_KEYS.has(k)) rest[k] = v;
	const endpoint = provider!.parse(rest, { file, at });
	if (!own("id")) bad("id", endpoint.catalog ? `is required: a ${provider!.label} model, as Settings, Model lists them` : "is required: the model id the server lists at GET <base_url>/models");
	const named = str("id");
	if (!/^[^\s\p{C}]{1,200}$/u.test(named)) bad("id", "must be one word of up to 200 characters, as the server lists it");
	// A model the catalog dropped runs on its successor, as Settings then shows it, instead of stopping the start.
	const successor = endpoint.catalog ? retiredModel(endpoint.catalog, named) : undefined;
	const id = successor ?? named;
	// A hosted provider's model is its catalog's: what it is, how much it holds, whether it thinks and sees.
	const known = endpoint.catalog ? catalogModel(endpoint.catalog, id) : undefined;
	if (endpoint.catalog && !known) bad("id", `names no ${provider!.label} model bots knows: choose one in Settings, Model`);
	const thinking = own("thinking") ? ((typeof raw.thinking === "string" ? raw.thinking.trim() : "") as ModelThinkingLevel) : "off";
	if (!LEVELS.includes(thinking)) bad("thinking", `must be one of ${LEVELS.join(", ")}`);
	if (known && !known.reasoning && thinking !== "off") bad("thinking", `must be off: ${id} does not think`);
	const chatThinking = own("chat_thinking") ? ((typeof raw.chat_thinking === "string" ? raw.chat_thinking.trim() : "") as ModelThinkingLevel) : undefined;
	if (chatThinking !== undefined && !LEVELS.includes(chatThinking)) bad("chat_thinking", `must be one of ${LEVELS.join(", ")}`);
	if (known && !known.reasoning && chatThinking !== undefined && chatThinking !== "off") bad("chat_thinking", `must be off: ${id} does not think`);
	/** The key that makes this a thinking model, for the two bounds below: both levels run in one conversation. */
	const thinks = thinking !== "off" ? "thinking" : chatThinking !== undefined && chatThinking !== "off" ? "chat_thinking" : undefined;
	const int = (k: string, fallback: number): number => {
		if (!own(k)) return fallback;
		return Number.isInteger(raw[k]) ? (raw[k] as number) : bad(k, "must be a whole number");
	};
	// A hosted model's default is its own window, up to HOSTED_WINDOW: a larger one costs more per run and is rarely needed.
	const contextWindow = int("context_window", known ? Math.min(known.contextWindow, HOSTED_WINDOW) : COMFORTABLE_WINDOW);
	if (known && contextWindow > known.contextWindow) bad("context_window", `must be at most ${known.contextWindow}, the most ${id} holds`);
	const minWindow = !thinks ? MIN_WINDOW : MIN_THINKING_WINDOW;
	if (contextWindow < minWindow)
		bad(
			"context_window",
			`must be at least ${minWindow}${!thinks ? "" : ` when ${at}.${thinks} is not off`}: a persona's prompt, tools and summary do not fit a smaller window; use a model and a server context length of at least ${minWindow}`,
		);
	const maxTokens = int("max_tokens", Math.min(32_768, Math.floor(contextWindow / 8), known?.maxTokens ?? Infinity));
	if (known && maxTokens > known.maxTokens) bad("max_tokens", `must be at most ${known.maxTokens}, the longest reply ${id} writes`);
	if (maxTokens < 4_096) bad("max_tokens", "must be at least 4096");
	const ceiling = Math.min(Math.floor(contextWindow / 4), maxTokensCeiling(contextWindow));
	if (maxTokens > ceiling) bad("max_tokens", `must be at most ${ceiling} for a context_window of ${contextWindow}: a larger value leaves a persona's session no room to save before it compacts`);
	if (thinks && maxTokens < MIN_THINKING_MAX_TOKENS)
		bad("max_tokens", `must be at least ${MIN_THINKING_MAX_TOKENS} when ${at}.${thinks} is not off: a compaction's summary runs at the same thinking level and spends 0.8 of it`);
	if (own("images") && typeof raw.images !== "boolean") bad("images", "must be true or false");
	if (known && raw.images === true && !known.input.includes("image")) bad("images", `must be false: ${id} does not take pictures`);
	return {
		name,
		kind,
		api: endpoint.api,
		provider: endpoint.label,
		baseUrl: endpoint.baseUrl,
		id,
		thinking,
		...(chatThinking !== undefined ? { chatThinking } : {}),
		contextWindow,
		maxTokens,
		images: own("images") ? raw.images === true : !!known?.input.includes("image"),
		compat: { ...(endpoint.compat as Compat | undefined) },
		// pi-ai offers xhigh and max only with a non-null entry; a catalog model has its own map.
		...(!known && [thinking, chatThinking].some((l) => l === "xhigh" || l === "max") ? { thinkingMap: Object.fromEntries([thinking, chatThinking].filter((l) => l === "xhigh" || l === "max").map((l) => [l, l])) } : {}),
		...(endpoint.keyFile ? { keyFile: endpoint.keyFile } : {}),
		...(endpoint.catalog ? { catalog: endpoint.catalog } : {}),
		...(endpoint.signIn ? { signIn: true } : {}),
		...(successor ? { retired: named } : {}),
		keyEnv: "BOTS_MODEL_KEY",
	};
}

/** The lone `model:` block of bots.yaml: `parseModelEntry` at `model`. */
export const parseModelBlock = (raw: unknown, file: string): ModelSettings => parseModelEntry(raw, file, "model");

/** The house's models from bots.yaml's `model:` block or its `models:` list and `default_model:`, and which is the default (the one a persona with no `bots.model` runs on). */
export function parseModels(raw: Readonly<Record<string, unknown>>, file: string): { models: ModelSettings[]; model?: ModelSettings; shape?: "block" | "list" } {
	const has = (k: string) => raw[k] !== undefined && raw[k] !== null;
	if (has("model") && has("models")) throw new Error(`parsing ${file}: model and models are both set: keep one (models: is the list, model: the one block it replaces)`);
	if (has("default_model") && !has("models")) throw new Error(`parsing ${file}: default_model names an entry of models:, and there is no models: list`);
	if (has("model")) {
		const m = parseModelEntry(raw.model, file, "model");
		return { models: [m], model: m, shape: "block" };
	}
	if (!has("models")) return { models: [] };
	if (!Array.isArray(raw.models)) throw new Error(`parsing ${file}: models must be a list of model entries`);
	const models = raw.models.map((e, i) => parseModelEntry(e, file, `models[${i}]`));
	const seen = new Set<string>();
	for (const m of models) {
		if (seen.has(m.name)) throw new Error(`parsing ${file}: models has two entries named ${m.name}`);
		seen.add(m.name);
	}
	let model: ModelSettings | undefined;
	if (has("default_model")) {
		const d = typeof raw.default_model === "string" ? raw.default_model.trim() : "";
		model = models.find((m) => m.name === d);
		if (!model) throw new Error(`parsing ${file}: default_model must name an entry of models: (${models.map((m) => m.name).join(", ") || "there are none"})`);
	} else if (models.length === 1) model = models[0];
	else if (models.length > 1) throw new Error(`parsing ${file}: default_model is required when models has more than one entry: name the one a persona with no bots.model runs on`);
	const given = (raw.models as unknown[]).map((e) => isMapping(e) && e.provider !== undefined && e.provider !== null);
	return { models: separateProviders(models, model, given, file), ...(model ? { model: models.find((m) => m.name === model!.name)! } : {}), shape: "list" };
}

/** What makes two entries one provider in the house's models: the same API, server, key and sign-in. */
const endpointOf = (m: ModelSettings) => JSON.stringify([m.api, m.baseUrl, m.keyFile ?? null, m.catalog ?? null, !!m.signIn]);

/**
 * The entries of a `models:` list made fit to run side by side. Pi Durable keeps a conversation's provider and model id, and the house's models
 * hold one provider per name: two entries of one provider name must reach the same server with the same key. An OpenAI-compatible entry that
 * names no `provider` and reaches another server than an earlier one of its name gets `<name>-<entry name>`; the default keeps its own, so its
 * conversations keep theirs. Two entries of one provider and model id are one model to pi-ai: they may differ in thinking only.
 */
function separateProviders(models: ModelSettings[], def: ModelSettings | undefined, given: boolean[], file: string): ModelSettings[] {
	const order = models.map((m, i) => i).sort((a, b) => Number(models[b] === def) - Number(models[a] === def));
	const owner = new Map<string, number>();
	const out = [...models];
	for (const i of order) {
		let m = out[i];
		const first = owner.get(m.provider);
		if (first !== undefined && endpointOf(out[first]) !== endpointOf(m)) {
			if (m.catalog || out[first].catalog)
				throw new Error(`parsing ${file}: models[${i}] and models[${first}] are both ${m.provider} models with another key: entries of one hosted provider share its key_file`);
			const label = `${m.provider}-${m.name}`;
			if (given[i] || owner.has(label)) throw new Error(`parsing ${file}: models[${i}].provider ${m.provider} is already models[${first}]'s, which reaches another server: give this entry a provider of its own`);
			m = out[i] = { ...m, provider: label };
		}
		if (!owner.has(m.provider)) owner.set(m.provider, i);
	}
	for (let i = 0; i < out.length; i++)
		for (let j = 0; j < i; j++) {
			const [a, b] = [out[j], out[i]];
			if (a.provider === b.provider && a.id === b.id && (a.contextWindow !== b.contextWindow || a.maxTokens !== b.maxTokens || a.images !== b.images))
				throw new Error(`parsing ${file}: models[${i}] and models[${j}] are the same model (${b.id}) with another context_window, max_tokens or images: they may differ only in thinking`);
		}
	return out;
}

export { KEY_OVER_HTTP, keyOverPlainHttp } from "./plain-http.ts";

const retiredWarn = (at: string, m: ModelSettings) =>
	`${at === "model" ? "model.id" : `${at} id`} ${m.retired} is no longer offered, so bots runs ${m.id} in its place: choose a model in Settings, Model to keep this choice or make another`;

/** The model this process runs, and what the log should say about it; with no model block, why there is none. */
export function resolveModel(config: Pick<Config, "model"> & Partial<Pick<Config, "models">>): ModelChoice {
	const s = config.model;
	if (!s) return { why: NO_MODEL };
	const warns: string[] = [];
	if (s.contextWindow < COMFORTABLE_WINDOW) warns.push(`model.context_window is below ${COMFORTABLE_WINDOW}: a persona with many tools may compact after most runs`);
	if (keyOverPlainHttp(s)) warns.push(KEY_OVER_HTTP);
	if (s.retired) warns.push(retiredWarn("model", s));
	// The other entries a persona may run on: the same two warnings, named.
	for (const m of config.models ?? []) {
		if (m === s) continue;
		if (m.contextWindow < COMFORTABLE_WINDOW) warns.push(`models entry ${m.name}: context_window is below ${COMFORTABLE_WINDOW}: a persona with many tools may compact after most runs`);
		if (keyOverPlainHttp(m)) warns.push(`models entry ${m.name}: ${KEY_OVER_HTTP}`);
		if (m.retired) warns.push(retiredWarn(`models entry ${m.name}:`, m));
	}
	return { settings: s, ...(warns.length ? { warn: warns.join("; ") } : {}) };
}


/**
 * The model's key as read now, or `problem`, the sentence for a key file bots will not read (a link, another user's, not a file): read
 * through src/secret-file.ts's checks, a file others may read set to 0600 with a WARN. A missing or empty file has no key and no problem.
 */
export function readModelKey(s: Pick<ModelSettings, "keyFile">, env: NodeJS.ProcessEnv = process.env, warn: (line: string) => void = sayOnce): { key?: string; problem?: string } {
	if (!s.keyFile) return {};
	try {
		const key = readKeyFile(s.keyFile, env, warn);
		return key ? { key } : {};
	} catch (err) {
		const problem = (err as Error).message;
		warn(`WARN the model's key is not read: ${problem}`);
		return { problem };
	}
}

/** The model's key, read when asked so a new key needs no restart; undefined when there is none or its file is refused. */
export function modelKey(s: Pick<ModelSettings, "keyFile">, env: NodeJS.ProcessEnv = process.env): string | undefined {
	return readModelKey(s, env).key;
}

/** What a run and the probe send as the key: the key file's key; with no key_file the placeholder `none` (the one a build's models.json holds), which Ollama and LM Studio ignore and pi-ai needs to send a request; undefined for a key_file that is missing or empty. */
export function modelApiKey(s: Pick<ModelSettings, "keyFile">, env: NodeJS.ProcessEnv = process.env): string | undefined {
	return s.keyFile ? modelKey(s, env) : "none";
}

/** The model as pi-ai takes it. A catalog model is the catalog's, with the entry's window, reply, thinking and pictures. */
export function modelObject(s: ModelSettings): Model<Api> {
	const known = s.catalog ? catalogModel(s.catalog, s.id) : undefined;
	if (known) return { ...known, contextWindow: s.contextWindow, maxTokens: s.maxTokens, input: s.images ? ["text", "image"] : ["text"] };
	return {
		id: s.id,
		name: s.id,
		api: s.api,
		provider: s.provider,
		baseUrl: s.baseUrl,
		reasoning: s.thinking !== "off" || (s.chatThinking ?? "off") !== "off",
		input: s.images ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: s.contextWindow,
		maxTokens: s.maxTokens,
		compat: s.compat,
		...(s.thinkingMap ? { thinkingLevelMap: s.thinkingMap } : {}),
	};
}

/** Credential stores by provider id, as one: each hosted provider's auth from its own key file or sign-in. */
function storesByProvider(stores: Map<string, CredentialStore>): CredentialStore {
	return {
		read: async (id, o) => stores.get(id)?.read(id, o),
		list: async (o) => (await Promise.all([...stores.values()].map((s) => s.list(o)))).flat(),
		modify: async (id, fn, o) => {
			const s = stores.get(id);
			return s ? s.modify(id, fn, o) : undefined;
		},
		delete: async (id, o) => stores.get(id)?.delete(id, o),
	};
}

/**
 * The models Pi Durable and the runtime's own closures look the house's models up in: every entry of bots.yaml, one provider per provider name
 * (parseModels has made entries of one name share their server and key). A hosted provider is pi-ai's own with its auth read from the key file
 * or the sign-in, and the house's entries in place of its catalog; an OpenAI-compatible server is a provider of its own with its entries' models.
 */
export function houseModels(given: ModelSettings | readonly ModelSettings[] | undefined, env: NodeJS.ProcessEnv = process.env) {
	const list: readonly ModelSettings[] = given === undefined ? [] : Array.isArray(given) ? given : [given as ModelSettings];
	const groups = new Map<string, ModelSettings[]>();
	for (const s of list) groups.set(s.provider, [...(groups.get(s.provider) ?? []), s]);
	const stores = new Map<string, CredentialStore>();
	for (const [, [s]] of groups) if (s.catalog) stores.set(s.catalog, credentialStore({ catalog: s.catalog, ...(s.signIn ? { signIn: s.kind } : { key: () => modelKey(s, env) }) }, env));
	const models = stores.size ? createModels({ credentials: storesByProvider(stores) }) : createModels();
	for (const [, group] of groups) {
		const s = group[0];
		// One model object per id: two entries of one id differ in thinking only, which a conversation sets for itself.
		const objects = [...new Map(group.map((g) => [g.id, modelObject(g)])).values()];
		if (s.catalog) {
			const p = catalogProvider(s.catalog);
			const only = () => objects;
			models.setProvider(new Proxy(p, { get: (t, k) => (k === "getModels" || k === "getAllModels" ? only : typeof Reflect.get(t, k) === "function" ? (Reflect.get(t, k) as Function).bind(t) : Reflect.get(t, k)) }));
			continue;
		}
		const auth: ApiKeyAuth = {
			name: "model key",
			resolve: async () => {
				const key = modelApiKey(s, env);
				return key ? { auth: { apiKey: key }, source: s.keyFile ? `~/.config/bots/${s.keyFile}` : "no key_file" } : undefined;
			},
		};
		models.setProvider(
			createProvider({
				id: s.provider,
				name: s.provider,
				baseUrl: s.baseUrl,
				auth: { apiKey: auth },
				models: objects as Model<"openai-completions">[],
				api: openAICompletionsApi(),
			}),
		);
	}
	return models;
}

/** The model as the token-gated GET /api/model shows it. Never the key; the base URL without any user, query or fragment. */
export function modelView(s: ModelSettings) {
	const u = new URL(s.baseUrl);
	return { api: s.api, provider: s.provider, id: s.id, base_url: `${u.origin}${u.pathname}`, thinking: s.thinking, ...(s.chatThinking ? { chat_thinking: s.chatThinking } : {}), context_window: s.contextWindow };
}

/** What Pi Durable stores in a conversation: the provider and the model id. With no model, a pair that no conversation is ever given a run under. */
export const modelRef = (s: ModelSettings | undefined) => (s ? { provider: s.provider, modelId: s.id } : { provider: "none", modelId: "none" });

/** The sentences of a model whose server answered but that is not ready (a missing key, an unlisted id, an error status, a refusal), as opposed to one that does not answer. */
export const notReady = (why: string) => /^(no model key|the model's server (does not list|answered|refused))/.test(why);

/** What asking the model's server found: ok, or why not, with the URL asked and what came back. `why` names no host, URL or model id: it reaches GET /api/status, which needs no token. */
export type ProbeResult =
	| { ok: true; url: string; status: 200; listed: string[] }
	| { ok: false; kind: "key" | "status" | "refused" | "redirect" | "format" | "unlisted" | "down"; why: string; url: string; status?: number; listed?: string[]; code?: string };

/** The words for a probe that did not find the model ready, as `config check` prints them: what the server did, with where the key is read from (as the caller names it) when it refused the key. The page says the same, naming the key file only. */
export function probeSaid(found: Exclude<ProbeResult, { ok: true }>, id: string, keyWhere?: string): string {
	return {
		down: `no answer (${found.code})`,
		status: `answered ${found.status}`,
		refused: `answered ${found.status}: the server refused the key in ${keyWhere ?? "(no key_file)"}`,
		redirect: "answered with a redirect, which is not followed: base_url must be the final URL",
		format: "answered 200 but not with a model list: check model.base_url",
		unlisted: `answered ${found.status} and does not list ${id}`,
		key: "no key",
	}[found.kind];
}

/** One GET <base>/models with the key a run sends (the same helper) and no redirect followed: 200 and lists the model. */
export async function probeModel(s: Pick<ModelSettings, "baseUrl" | "id" | "keyFile"> & Partial<ModelSettings>, env: NodeJS.ProcessEnv = process.env, fetcher: typeof fetch = fetch): Promise<ProbeResult> {
	if (s.catalog) return probeHosted(s as ModelSettings, env, fetcher);
	const url = `${s.baseUrl}/models`;
	const key = modelApiKey(s, env);
	if (!key) return { ok: false, kind: "key", why: (s.keyFile && readModelKey(s, env).problem) || "no model key: the model's key file is missing or empty", url };
	try {
		const res = await fetcher(url, { headers: { authorization: `Bearer ${key}` }, redirect: "error", signal: AbortSignal.timeout(10_000) });
		if (res.status !== 200) {
			// The key file's key was refused: the key is read on every call, so no restart is needed for a new key.
			if (res.status === 401 || res.status === 403) return { ok: false, kind: "refused", why: `the model's server refused the key (${res.status} to GET /models)`, url, status: res.status };
			// A 4xx is a wrong base_url or path: bots.yaml is read at start. A pace limit or a payment is not.
			const config = res.status >= 400 && res.status < 500 && ![402, 408, 429].includes(res.status);
			return { ok: false, kind: "status", why: `the model's server answered ${res.status} to GET /models${config ? ": check model.base_url in bots.yaml, then restart bots" : ""}`, url, status: res.status };
		}
		let body: { data?: { id?: unknown }[] };
		try {
			body = (await res.json()) as { data?: { id?: unknown }[] };
		} catch {
			return { ok: false, kind: "format", why: "the model's server answered 200 but not with a model list: check model.base_url, then restart bots", url, status: 200 };
		}
		const listed = (body.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
		if (!listed.includes(s.id)) return { ok: false, kind: "unlisted", why: "the model's server does not list the configured model: check model.id in bots.yaml, then restart bots", url, status: 200, listed };
		return { ok: true, url, status: 200, listed };
	} catch (err) {
		const f = fetchFailure(err);
		if (f.redirect) return { ok: false, kind: "redirect", why: "the model's server answered with a redirect, which is not followed: model.base_url must be the final URL, then restart bots", url };
		return { ok: false, kind: "down", why: `the model's server is unreachable: ${f.said}`, url, code: f.said };
	}
}

/** What a fetch that threw was: a redirect it refused, a timeout, the network error's code; `said` is the code, else the timeout or no answer, in words. */
function fetchFailure(err: unknown): { redirect: boolean; timeout: boolean; code?: string; said: string } {
	const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
	const timeout = e?.name === "TimeoutError";
	const code = e?.cause?.code;
	return { redirect: /redirect/i.test(e?.cause?.message ?? e?.message ?? ""), timeout, ...(code ? { code } : {}), said: code ?? (timeout ? "no answer in 10 seconds" : "no answer") };
}

/**
 * The check of a hosted provider: its auth resolves (a sign-in is refreshed here when it has run out, which proves it still holds), and for a
 * key, one GET of Anthropic's model list with it. The model is the catalog's, so it is known; listed is the one id.
 */
async function probeHosted(s: ModelSettings, env: NodeJS.ProcessEnv, fetcher: typeof fetch): Promise<ProbeResult> {
	const url = s.catalog === "anthropic" ? `${s.baseUrl}/v1/models` : s.baseUrl;
	if (s.signIn) {
		let signed: unknown;
		try {
			signed = readSignIn(s.kind, env);
		} catch (err) {
			return { ok: false, kind: "key", why: (err as Error).message, url };
		}
		if (!signed) return { ok: false, kind: "key", why: "no model key: bots is not signed in to the ChatGPT plan; sign in on Settings, Model", url };
		try {
			const auth = await houseModels(s, env).getAuth(s.catalog!);
			if (!auth) return { ok: false, kind: "key", why: "no model key: bots is not signed in to the ChatGPT plan; sign in on Settings, Model", url };
		} catch (err) {
			return { ok: false, kind: "refused", why: `the model's server refused the sign-in (${String((err as Error).message).slice(0, 120)}): sign in again on Settings, Model`, url, status: 401 };
		}
		return { ok: true, url, status: 200, listed: [s.id] };
	}
	const read = readModelKey(s, env);
	if (!read.key) return { ok: false, kind: "key", why: read.problem || "no model key: the model's key file is missing or empty", url };
	try {
		const res = await fetcher(url, { headers: { "x-api-key": read.key, "anthropic-version": "2023-06-01" }, redirect: "error", signal: AbortSignal.timeout(10_000) });
		if (res.status === 401 || res.status === 403) return { ok: false, kind: "refused", why: `the model's server refused the key (${res.status} to GET /models)`, url, status: res.status };
		if (res.status !== 200) return { ok: false, kind: "status", why: `the model's server answered ${res.status} to GET /models`, url, status: res.status };
		return { ok: true, url, status: 200, listed: [s.id] };
	} catch (err) {
		const { said } = fetchFailure(err);
		return { ok: false, kind: "down", why: `the model's server is unreachable: ${said}`, url, code: said };
	}
}

/** One model a server lists, for the Model form's picker: its id, and what the server says of its context and tools when it says (OpenRouter does). */
export type ListedModel = { id: string; context: number | null; tools: boolean | null };

/**
 * GET <base_url>/models for the Model form, before anything is saved: the ids the server lists, sorted, at most 1000, or why not. The key is
 * the key file's (or none). A redirect is not followed. A model the server says cannot call tools is listed with tools false, not left out.
 */
export async function listModels(baseUrl: string, keyFile: string | undefined, env: NodeJS.ProcessEnv = process.env, fetcher: typeof fetch = fetch): Promise<{ ok: true; models: ListedModel[] } | { ok: false; why: string }> {
	const key = modelApiKey({ keyFile }, env);
	if (!key) return { ok: false, why: (keyFile && readModelKey({ keyFile }, env).problem) || `the key file ${keyFile} is missing or empty: paste the key first` };
	try {
		const res = await fetcher(`${baseUrl.replace(/\/+$/, "")}/models`, { headers: { authorization: `Bearer ${key}` }, redirect: "error", signal: AbortSignal.timeout(10_000) });
		if (res.status === 401 || res.status === 403) return { ok: false, why: `the server refused the key (${res.status})` };
		if (res.status !== 200) return { ok: false, why: `the server answered ${res.status}: is the address right? It ends at /v1` };
		const body = (await res.json().catch(() => null)) as { data?: unknown } | null;
		if (!body || !Array.isArray(body.data)) return { ok: false, why: "the server answered, but not with a list of models: is the address right? It ends at /v1" };
		const models = body.data
			.map((m: unknown): ListedModel | undefined => {
				const e = m as { id?: unknown; context_length?: unknown; max_context_length?: unknown; supported_parameters?: unknown };
				if (typeof e?.id !== "string" || !e.id || e.id.length > 200 || /[\0-\x1f\x7f]/.test(e.id)) return undefined;
				const ctx = typeof e.context_length === "number" ? e.context_length : typeof e.max_context_length === "number" ? e.max_context_length : null;
				const tools = Array.isArray(e.supported_parameters) ? e.supported_parameters.includes("tools") : null;
				return { id: e.id, context: ctx, tools };
			})
			.filter((m): m is ListedModel => !!m)
			.sort((a, b) => a.id.localeCompare(b.id))
			.slice(0, 1000);
		return models.length ? { ok: true, models } : { ok: false, why: "the server lists no models: load or download one there first" };
	} catch (err) {
		const f = fetchFailure(err);
		if (f.redirect) return { ok: false, why: "the server answered with a redirect: give its final address" };
		return { ok: false, why: f.timeout ? "the server did not answer in 10 seconds" : `the server is not reachable (${f.code ?? "no answer"}): is it running?` };
	}
}

/** Whether the model's server answers (with no model: why there is none, with no request). Resolves undefined when it does, else why not. */
export function probeFor(choice: ModelChoice, env: NodeJS.ProcessEnv = process.env): () => Promise<string | undefined> {
	const s = choice.settings;
	return async () => {
		if (!s) return choice.why;
		const r = await probeModel(s, env);
		return r.ok ? undefined : r.why;
	};
}

/** The model as a build's coding agent gets it, in its own models.json. */
export function buildModel(s: ModelSettings | undefined): BuildModel | undefined {
	if (!s) return undefined;
	return {
		api: s.api,
		...(s.signIn ? { signIn: true } : {}),
		provider: s.provider,
		id: s.id,
		baseUrl: s.baseUrl,
		keyEnv: s.keyEnv,
		keyless: !s.keyFile,
		reasoning: s.thinking !== "off",
		contextWindow: s.contextWindow,
		maxTokens: s.maxTokens,
		compat: s.compat,
	};
}
