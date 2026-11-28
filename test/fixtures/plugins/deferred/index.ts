// A registration with a key a plugin may not set.
import { definePlugin } from "../../../../src/plugin-api.ts";
import { echo } from "../tool.ts";

const t = echo("deferred_tool", { effect: "read", taints: false });
export default definePlugin({ name: "deferred", tools: () => [{ ...t, tool: { ...t.tool, deferred: true } }] });
