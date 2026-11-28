// Acts outside the house and brings nothing in.
import { definePlugin } from "../../../../src/plugin-api.ts";
import { echo } from "../tool.ts";

export default definePlugin({ name: "writer", tools: () => [echo("writer_tool", { effect: "write", taints: false })] });
