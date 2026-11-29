// A setting field the loader refuses: two fields with the same `at`.
import { definePlugin } from "../../../../src/plugin-api.ts";
import { echo } from "../tool.ts";

export default definePlugin({
	name: "badsettings",
	tools: () => [echo("badsettings_tool", { effect: "read" })],
	config: { key: "badsettings", settings: [{ at: "a", label: "A", kind: "int" }, { at: "a", label: "B", kind: "text" }], parse: (raw) => raw },
});
