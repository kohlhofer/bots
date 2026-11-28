import { definePlugin } from "../../../../src/plugin-api.ts";
import { echo } from "../tool.ts";

export default definePlugin({ name: "dup-b", tools: () => [echo("same_tool", { effect: "read", taints: false }), echo("other_tool", { effect: "read", taints: false })] });
