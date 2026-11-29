// A setting block with fields the Settings page writes (config.settings): a level, a switch, a choice, a name it needs and a persona. `secret` stays by hand.
import { definePlugin } from "../../../../src/plugin-api.ts";
import { echo } from "../tool.ts";

export default definePlugin({
	name: "dial",
	api: 3,
	tools: () => [echo("dial_tool", { effect: "read" })],
	config: {
		key: "dial",
		settings: [
			{ at: "level", label: "Level", kind: "int", min: 1, default: 3 },
			{ at: "loud", label: "Loud", kind: "yesno", default: false },
			{ at: "tone", label: "Tone", kind: "choice", choices: [["warm", "Warm"], ["cool", "Cool"]] },
			{ at: "name", label: "Name", kind: "text", required: true },
			{ at: "who", label: "Who", kind: "persona" },
		],
		parse(raw) {
			const r = (raw ?? {}) as Record<string, unknown>;
			if (r.level !== undefined && (r.level as number) > 9) throw new Error("dial.level must be 9 or less");
			return r;
		},
	},
});
