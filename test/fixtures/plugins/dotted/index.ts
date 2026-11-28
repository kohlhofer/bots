// A tool that a server called a.b would reach the model as: its name is sanitised to a_b_.
import { definePlugin } from "../../../../src/plugin-api.ts";
import { echo } from "../tool.ts";

export default definePlugin({ name: "dotted", tools: () => [echo("a_b_tool", { effect: "read", taints: false })] });
