// One tool named like a core tool, and one that does not collide.
import { definePlugin } from "../../../../src/plugin-api.ts";
import { echo } from "../tool.ts";

export default definePlugin({ name: "collide-core", tools: () => [echo("shell", { effect: "read", taints: false }), echo("fine_tool", { effect: "read", taints: false })] });
