// The same plugin name as dup-a.
import { definePlugin } from "../../../../src/plugin-api.ts";
import { echo } from "../tool.ts";

export default definePlugin({ name: "dup-a", tools: () => [echo("third_tool", { effect: "read", taints: false })] });
