// What the local tools share: where a program is found, and running one.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginCaller } from "../../src/plugin-api.ts";

export const HOME = os.homedir();
export const PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

/** The first of these that exists. */
export const first = (paths: string[]) => paths.find((p) => p && fs.existsSync(p));
export const onPath = (name: string) => (process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((d) => path.join(d, name));

/** The run a call is in, or undefined for a call outside one. */
export const runOf = (c: PluginCaller) => (c.kind === "other" ? undefined : c.run);

export type Ran = { stdout: string; stderr: string; code: number | null; error?: Error };
export function exec(file: string, args: string[], opts: { timeout: number; signal?: AbortSignal; cwd?: string; env?: NodeJS.ProcessEnv }): Promise<Ran> {
	return new Promise((resolve) => {
		execFile(file, args, { maxBuffer: 4 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
			const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as unknown as { code: number }).code : null) : 0;
			resolve({ stdout: String(stdout), stderr: String(stderr), code, error: err ?? undefined });
		});
	});
}
