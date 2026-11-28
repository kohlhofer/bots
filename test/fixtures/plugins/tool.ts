// A plugin tool for the plugin tests: it echoes its arguments, and declares what the test gives it.
import { defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { PluginTool } from "../../../src/plugin-api.ts";
import { text } from "../../../src/tools/common.ts";

export const echo = (name: string, declared: Partial<Omit<PluginTool, "tool">> = {}): PluginTool => ({
	tool: defineTool({
		name,
		description: `${name}: echoes its note.`,
		parameters: obj({ note: opt(str()) }),
		// replay: "safe" is only for a read (src/plugin.ts).
		replay: declared.effect === "read" ? "safe" : "unsafe",
		execute: async ({ note }) => text(`${name} says ${note ?? "nothing"}`),
	}),
	guide: `${name}(note?): echoes the note.`,
	label: name,
	line: `Echoes ${name}`,
	...declared,
});
