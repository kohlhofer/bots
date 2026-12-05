// Companion (docs/companion.md): a small voice device on the desk, such as the AIPI Lite running the bots-companion firmware, that shows the house's
// voice persona as the page draws it and talks to it with a button. It is bundled (src/plugin.ts BUNDLED): a `companion:` block turns it on. The
// device reaches bots on a port of its own (7767) with a token it was given over USB, and is one more client of the voice plugin's bridge, so what
// it hears goes the way a spoken request on the Voice page goes: relayed by the core, never the owner's words.
import type { HouseEnv, Plugin } from "../../src/plugin-api.ts";
import { DEFAULT_PORT, parseCompanionBlock, type CompanionSettings } from "./config.ts";
import { CompanionService, type CompanionOpts } from "./service.ts";

const houses = new Map<string, HouseEnv>();

export function companionPlugin(opts: CompanionOpts = {}): Plugin {
	return {
		name: "companion",
		description: "A voice companion on your desk: a small device that shows your voice bot and talks to it with a button.",
		api: 12,
		config: {
			key: "companion",
			settings: [{ at: "port", label: "Port for companions", kind: "int", min: 1024, required: true, default: DEFAULT_PORT, help: "Companions on your Wi-Fi reach bots on this port of this computer." }],
			parse: (raw, ctx) => parseCompanionBlock(raw, ctx.file),
		},
		house(e: HouseEnv) {
			houses.set(e.work, e);
			return {};
		},
		start(env) {
			const house = houses.get(env.work);
			if (!house) throw new Error("the house has not opened");
			// Listed in `plugins:` with no `companion:` block, it runs on the defaults.
			const cfg = (env.config as CompanionSettings | undefined) ?? parseCompanionBlock(undefined, "bots.yaml");
			return new CompanionService(env, house, cfg, opts);
		},
		ui: "ui",
		pages: [{ id: "devices", label: "Companion", module: "companion.js", styles: ["companion.css"], place: "settings" }],
	};
}

export default companionPlugin();
