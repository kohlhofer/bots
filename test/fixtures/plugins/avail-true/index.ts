// An author's easy mistake: available() answers true, a name that reads like a boolean.
import { definePlugin } from "../../../../src/plugin-api.ts";
import { echo } from "../tool.ts";

export default definePlugin({ name: "avail-true", tools: () => [echo("avail_say", { effect: "read", taints: false, available: (() => true) as never })] });
