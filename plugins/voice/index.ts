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
		api: 3,
		config: {
			key: "voice",
			// The page changes who answers and which voice model; the server, its key and the rest of the block stay by hand (docs/voice.md).
			settings: [
				{ at: "persona", label: "Persona that answers", kind: "persona", required: true, help: "Spoken requests go to this persona." },
				{ at: "id", label: "Voice model", kind: "text", required: true, help: "The realtime model's id, as its server lists it." },
			],
			parse: (raw, ctx) => parseVoiceBlock(raw, ctx.file, ctx.model),
		},
		start: (env) => (env.config ? new VoiceService(env, env.config as VoiceSettings, opts) : offService()),
		ui: "ui",
		pages: [{ id: "talk", label: "Voice", module: "voice.js", styles: ["voice.css"] }],
	};
}

export default voicePlugin();
