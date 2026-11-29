// OpenAI's models on the owner's ChatGPT plan, through Sign in with ChatGPT: OpenAI's own flow for other apps, which needs no API key and
// counts the use against the plan (Plus or Pro). The sign-in is made on the Settings page and kept in ~/.config/bots/signin-chatgpt.json
// (src/signin.ts); the models are pi-ai's OpenAI catalog (src/catalog.ts). The entry names only the model. Bundled and always loaded.
import type { Plugin, PluginProvider, ProviderEndpoint } from "../../src/plugin-api.ts";

export const KIND = "chatgpt";

export function parseChatGPT(raw: Readonly<Record<string, unknown>>, { file, at }: { file: string; at: string }): ProviderEndpoint {
	for (const k of Object.keys(raw)) throw new Error(`parsing ${file}: unknown field \`${at}.${k}\`: a chatgpt model takes only id, thinking, context_window, max_tokens and images`);
	return { api: "openai-responses", baseUrl: "https://api.openai.com/v1", label: "openai", catalog: "openai", signIn: true };
}

export const provider: PluginProvider = {
	kind: KIND,
	label: "ChatGPT plan",
	line: "OpenAI's models on your ChatGPT Plus or Pro plan, with Sign in with ChatGPT. No API key.",
	catalog: "openai",
	signIn: { button: "Sign in with ChatGPT", line: "Opens OpenAI's sign-in page. Use counts against your ChatGPT plan's limits." },
	fields: [],
	parse: parseChatGPT,
	values: () => ({}),
};

const plugin: Plugin = { name: "chatgpt", description: "OpenAI's models on your ChatGPT plan, with Sign in with ChatGPT. Every house has it.", provider };

export default plugin;
