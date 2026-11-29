// Claude through Anthropic's own API, with an API key from console.anthropic.com kept in a key file. The models are pi-ai's Anthropic catalog
// (src/catalog.ts), so the entry names only the model and its key: no address, no compatibility flags. A Claude.ai subscription is not offered:
// Anthropic does not let other apps sign in with one (docs/model.md, Hosted providers). Bundled and always loaded, like plugins/openai.
import type { Plugin, PluginProvider, ProviderEndpoint } from "../../src/plugin-api.ts";

export const KIND = "anthropic";
export const OWN_KEYS: ReadonlySet<string> = new Set(["key_file"]);
const KEY_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function parseAnthropic(raw: Readonly<Record<string, unknown>>, { file, at }: { file: string; at: string }): ProviderEndpoint {
	for (const k of Object.keys(raw)) if (!OWN_KEYS.has(k)) throw new Error(`parsing ${file}: unknown field \`${at}.${k}\``);
	const keyFile = typeof raw.key_file === "string" ? raw.key_file.trim() : undefined;
	if (!keyFile) throw new Error(`parsing ${file}: ${at}.key_file is required: the name of the file in ~/.config/bots/ that holds your Anthropic API key`);
	if (!KEY_FILE.test(keyFile) || ["token", "connections.json", "store.key"].includes(keyFile.toLowerCase())) throw new Error(`parsing ${file}: ${at}.key_file must be a file name in ~/.config/bots/, no folder, and not token, connections.json or store.key`);
	return { api: "anthropic-messages", baseUrl: "https://api.anthropic.com", keyFile, label: "anthropic", catalog: "anthropic" };
}

export const provider: PluginProvider = {
	kind: KIND,
	label: "Anthropic (Claude)",
	line: "Claude with an API key from console.anthropic.com, paid per use.",
	catalog: "anthropic",
	fields: [{ key: "key_file", label: "Key", kind: "file", required: true, help: "Your Anthropic API key, kept in a file in bots' config folder that only you can read." }],
	parse: parseAnthropic,
	values: (e) => ({ key_file: e.keyFile ?? null }),
};

const plugin: Plugin = { name: "anthropic", description: "Claude through Anthropic's API, with your API key. Every house has it.", provider };

export default plugin;
