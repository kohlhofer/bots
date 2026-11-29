// The model providers: plugins that declare `provider` (src/plugin-api.ts). bots.yaml's model entries are parsed when the config is, before
// plugins load, so a provider is a plugin of this repo imported here, not through `plugins:`. Every house has all three: `plugins/openai` (an
// OpenAI-compatible server, the default kind), `plugins/anthropic` (Claude with an API key) and `plugins/chatgpt` (Sign in with ChatGPT).
import { fileURLToPath } from "node:url";
import anthropic from "../plugins/anthropic/index.ts";
import chatgpt from "../plugins/chatgpt/index.ts";
import openai from "../plugins/openai/index.ts";
import type { Plugin, PluginProvider } from "./plugin-api.ts";

/** The provider plugins in this repo, in order. */
export const PROVIDER_PLUGINS: readonly Plugin[] = [openai, chatgpt, anthropic];
/** Each provider plugin's folder, absolute, in the same order: always loaded, so Settings lists them as on and its picker never offers them. */
export const PROVIDER_DIRS: readonly string[] = ["openai", "chatgpt", "anthropic"].map((d) => fileURLToPath(new URL(`../plugins/${d}`, import.meta.url)));
/** A model entry with no `kind` is this provider's. */
export const DEFAULT_KIND = "openai";

const byKind = new Map(PROVIDER_PLUGINS.map((p) => [p.provider!.kind, p.provider!]));

/** The provider a model entry's `kind` names, or undefined. */
export function providerFor(kind: string): PluginProvider | undefined {
	return byKind.get(kind);
}

/** Every provider, for the Model tab's choice. */
export function providers(): PluginProvider[] {
	return [...byKind.values()];
}
