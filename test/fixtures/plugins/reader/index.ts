// Reads only, brings in outside text, and workers may have it.
import { definePlugin } from "../../../../src/plugin-api.ts";
import { echo } from "../tool.ts";

export default definePlugin({ name: "reader", tools: () => [echo("reader_tool", { effect: "read", taints: true, workers: true, warning: "reader_tool reads a feed on this Mac.", minTimeoutMs: 20 * 60_000 })] });
