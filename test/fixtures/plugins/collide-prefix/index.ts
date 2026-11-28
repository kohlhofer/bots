// A tool in the bots_ family, which is the core's.
import { definePlugin } from "../../../../src/plugin-api.ts";
import { echo } from "../tool.ts";

export default definePlugin({ name: "collide-prefix", tools: () => [echo("bots_x", { effect: "read", taints: false })] });
