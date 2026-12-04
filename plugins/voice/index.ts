// Voice (docs/voice.md): talk to the house instead of typing. A realtime voice model answers in a sentence and hands the request to one persona;
// the persona's answer is read aloud. The plugin claims bots.yaml's `voice:` block, runs the bridge and the desk as its service, and ships the Voice
// page. It is bundled (src/plugin.ts BUNDLED): a house whose bots.yaml has a `voice:` block loads it whether or not `plugins:` lists it.
// What a spoken request may do is the core's: the plugin relays it (ServiceEnv.relay), and the core writes it as a voice message, never the owner's words.
import type { Plugin } from "../../src/plugin-api.ts";
import { parseVoiceBlock, type VoiceSettings } from "./config.ts";
import { offService, VoiceService, type VoiceOpts } from "./service.ts";

/** The plugin, with a test's own realtime session, speech, probe and timings. */
export function voicePlugin(opts: VoiceOpts = {}): Plugin {
	return {
		name: "voice",
		description: "Talk to a persona by voice from the web page, through a realtime voice model.",
		api: 10,
		config: {
			key: "voice",
			// The whole block is on the Settings page's Model tab (docs/voice.md); with no block there, filling it in turns voice on.
			place: "model",
			settings: [
				{ at: "id", label: "Voice model", kind: "model", required: true, help: "A realtime model's id, as its server lists it." },
				{ at: "base_url", label: "Server", kind: "server", help: "The voice server's address, ending at /v1. Empty: the house model's server." },
				{ at: "key_file", label: "Key", kind: "key_file", help: "The file in bots' config folder that holds the voice server's key." },
				{ at: "persona", label: "Persona that answers", kind: "persona", required: true, help: "Spoken requests go to this persona." },
			],
			parse: (raw, ctx) => parseVoiceBlock(raw, ctx.file, ctx.model),
		},
		start: (env) => (env.config ? new VoiceService(env, env.config as VoiceSettings, opts) : offService()),
		ui: "ui",
		pages: [{ id: "talk", label: "Voice", module: "voice.js", styles: ["voice.css"] }],
	};
}

export default voicePlugin();
