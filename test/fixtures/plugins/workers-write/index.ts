// A tool that acts outside the house but asks to go to workers.
import { definePlugin } from "../../../../src/plugin-api.ts";
import { echo } from "../tool.ts";

export default definePlugin({ name: "workers-write", tools: () => [echo("worker_writer", { effect: "write", workers: true })] });
