// tools() throws.
import { definePlugin } from "../../../../src/plugin-api.ts";

export default definePlugin({
	name: "tools-throw",
	tools: () => {
		throw new Error("no thanks");
	},
});
