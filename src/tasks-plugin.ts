// The tasks plugin (plugins/tasks) as the core sees it: where it is, whether it loaded, and the house that keeps it on from before it was a
// plugin. Its own module, so the tools, the runtime and the loader can ask without importing one another.
import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.ts";
import { CHECKOUT, realOr } from "./shell-box.ts";

/** The tasks plugin's folder: tasks and the Board (plugins/tasks/index.ts). */
export const TASKS_DIR = path.join(CHECKOUT, "plugins", "tasks");

/**
 * The plugins a house keeps from before they were plugins: tasks, for a house that has a task in runs/tasks/ already, so a Board in use
 * stays on across the update that made it a plugin with nothing written to bots.yaml. `plugins_off:` still turns it off.
 */
export function keptOn(config: Pick<Config, "house">): string[] {
	try {
		return fs.readdirSync(path.join(config.house, "runs", "tasks")).some((n) => n.endsWith(".json") && !n.startsWith(".")) ? [TASKS_DIR] : [];
	} catch {
		return [];
	}
}

/** Whether the tasks plugin loaded. */
export function tasksOn(plugins: { readonly report: readonly { readonly state: string; readonly path?: string }[] } | undefined): boolean {
	const real = realOr(TASKS_DIR);
	return !!plugins?.report.some((r) => r.state === "loaded" && r.path !== undefined && realOr(r.path) === real);
}

