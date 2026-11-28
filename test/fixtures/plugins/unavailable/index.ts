// A tool whose program is missing, and one whose check throws.
import { definePlugin } from "../../../../src/plugin-api.ts";
import { echo } from "../tool.ts";

export default definePlugin({
	name: "unavailable",
	tools: () => [
		echo("gone_prog", { effect: "read", taints: false, available: () => "Gone needs the gone program, which is not installed on this Mac." }),
		echo("bad_check", { effect: "read", taints: false, available: () => { throw new Error("oops"); } }),
	],
});
