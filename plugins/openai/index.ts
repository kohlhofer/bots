// The model provider every house has: an OpenAI-compatible server (Ollama, LM Studio, vLLM, oMLX, OpenRouter) reached through pi-ai's
// openai-completions API. It owns a model entry's server keys (base_url, key_file, compat, provider, api) and the Model tab's fields for them;
// the core owns the rest of the entry, the budget, the check and the runs (docs/model.md). It is bundled and always loaded: a model entry
// with no `kind` is this one's. It imports pi-ai's compat schema, so it is a plugin of this repo, not a template.
import { OpenAICompletionsCompatSchema } from "@earendil-works/pi-ai/providers/compat-schema";
import { compile } from "@earendil-works/pi-schema";
import type { Plugin, PluginProvider, ProviderEndpoint } from "../../src/plugin-api.ts";

export const KIND = "openai";
/** The keys of a model entry this provider reads; the core reads name, kind, id, thinking, context_window, max_tokens and images. */
export const OWN_KEYS: ReadonlySet<string> = new Set(["api", "provider", "base_url", "key_file", "compat"]);
const compat = compile(OpenAICompletionsCompatSchema);
/** pi-ai's schema lets any key through (additionalProperties); a misspelt flag would be dropped silently, so the keys are checked here. */
const COMPAT_KEYS = new Set(Object.keys(OpenAICompletionsCompatSchema.properties as Record<string, unknown>));

const isMapping = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseServer(raw: Readonly<Record<string, unknown>>, { file, at }: { file: string; at: string }): ProviderEndpoint {
	const bad = (key: string, why: string): never => {
		throw new Error(`parsing ${file}: ${at}.${key} ${why}`);
	};
	for (const k of Object.keys(raw)) if (!OWN_KEYS.has(k)) throw new Error(`parsing ${file}: unknown field \`${at}.${k}\``);
	const own = (k: string) => raw[k] !== undefined && raw[k] !== null;
	const str = (k: string): string => (typeof raw[k] === "string" ? (raw[k] as string).trim() : bad(k, "must be text"));
	if (own("api") && raw.api !== "openai-completions") bad("api", "must be openai-completions (the one API built in)");
	const label = own("provider") ? str("provider") : "house";
	if (!/^[a-z][a-z0-9-]{0,31}$/.test(label)) bad("provider", "must be lower case letters, digits and dashes, starting with a letter (at most 32)");
	if (!own("base_url")) bad("base_url", "is required: the server's URL, for example http://127.0.0.1:11434/v1");
	let url: URL;
	try {
		url = new URL(str("base_url"));
	} catch {
		return bad("base_url", "must be a URL such as http://127.0.0.1:11434/v1");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") bad("base_url", "must start with http:// or https://");
	if (url.username || url.password) bad("base_url", "must not hold a user name or password (the key goes in key_file)");
	if (url.search || url.hash) bad("base_url", "must not have a query or a fragment");
	if (/\/(chat\/completions|models)\/*$/.test(url.pathname)) bad("base_url", "must be the server's root, which ends at /v1: remove the /chat/completions or /models at its end");
	let keyFile: string | undefined;
	if (own("key_file")) {
		keyFile = str("key_file");
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(keyFile)) bad("key_file", "must be a file name in ~/.config/bots/, no folder");
		if (["token", "connections.json", "store.key"].includes(keyFile.toLowerCase())) bad("key_file", `must not be ${keyFile}: that file is not the model's key`);
	}
	if (own("compat")) {
		if (!isMapping(raw.compat)) bad("compat", "must be a mapping of OpenAI-compatible flags");
		for (const k of Object.keys(raw.compat as object)) if (!COMPAT_KEYS.has(k)) throw new Error(`parsing ${file}: unknown field \`${at}.compat.${k}\``);
		const errors = compat.errors(raw.compat);
		if (errors.length) bad("compat", `is not valid: ${errors[0].path || "(value)"} ${errors[0].message}`);
	}
	return {
		api: "openai-completions",
		baseUrl: `${url.origin}${url.pathname.replace(/\/+$/, "")}`,
		...(keyFile ? { keyFile } : {}),
		// Safe on every server this speaks to; every other flag is left to pi-ai's detection by URL.
		compat: { supportsDeveloperRole: false, supportsStore: false, ...(raw.compat as Record<string, unknown> | undefined) },
		label,
	};
}

export const provider: PluginProvider = {
	kind: KIND,
	label: "OpenAI-compatible server",
	line: "Ollama, LM Studio, vLLM, oMLX, OpenRouter, or any server with an OpenAI-style /v1 API.",
	fields: [
		{ key: "base_url", label: "Server address", kind: "url", required: true, placeholder: "http://127.0.0.1:11434/v1", help: "Ends at /v1. Ollama, LM Studio, vLLM, oMLX and OpenRouter all work." },
		{
			key: "key_file",
			label: "Key",
			kind: "file",
			help: "The name of the file in bots' config folder that holds the key. bots reads it on every call, so a new key needs no restart.",
		},
	],
	parse: parseServer,
	values: (e) => ({ base_url: e.baseUrl, key_file: e.keyFile ?? null }),
};

const plugin: Plugin = {
	name: "openai",
	description: "Models on an OpenAI-compatible server. Every house has it.",
	provider,
};

export default plugin;
