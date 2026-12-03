// The bundled model providers as GET /api/settings describes them (providerView), for the Settings page's tests (web/settings), which run
// in Vitest and cannot load the server's modules: writes {openai, anthropic, chatgpt} as JSON on stdout.
import openai from "../../plugins/openai/index.ts";
import anthropic from "../../plugins/anthropic/index.ts";
import chatgpt from "../../plugins/chatgpt/index.ts";
import { providerView } from "../../src/settings-write.ts";

process.stdout.write(JSON.stringify({ openai: providerView(openai.provider!), anthropic: providerView(anthropic.provider!), chatgpt: providerView(chatgpt.provider!) }));
