// Loaded into srt's CLI with --import when a policy refuses programs or Mach services (Policy.denyExec, denyMach). srt's
// settings have no rule for what a command may run, and its macOS profile allows every exec and the keychain daemon's
// Mach services; this adds `(deny process-exec ...)` for the listed programs right after that one blanket allow, and
// `(deny mach-lookup ...)` for the listed services after srt's last allow of one, where a later rule wins. The lists
// sit beside the settings file as `<stem>.exec.json`, `{exec, mach}`. Anything unexpected throws, so srt exits and the
// command never runs unconfined.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const at = process.argv.indexOf("--settings");
const settings = at > 0 ? process.argv[at + 1] : undefined;
if (!settings?.endsWith(".json")) throw new Error("srt-exec-hook: no --settings file");
const lists = JSON.parse(fs.readFileSync(settings.replace(/\.json$/, ".exec.json"), "utf8")) as { exec?: unknown; mach?: unknown };
const strings = (v: unknown): string[] => (v === undefined ? [] : Array.isArray(v) ? (v as unknown[]).map(String) : ["\0"]);
const exec = strings(lists.exec);
const mach = strings(lists.mach);
if ((!exec.length && !mach.length) || exec.some((p) => !path.isAbsolute(p) || /["\\\n\0]/.test(p)) || mach.some((n) => !/^[A-Za-z0-9._-]+$/.test(n))) throw new Error("srt-exec-hook: bad exec or mach list");

// The same module instance srt's cli.js imports as ./index.js.
const require = createRequire(import.meta.url);
const index = path.join(path.dirname(require.resolve("@anthropic-ai/sandbox-runtime/package.json")), "dist", "index.js");
const { SandboxManager } = (await import(pathToFileURL(index).href)) as { SandboxManager: { wrapWithSandbox: (...a: unknown[]) => Promise<string> } };
const ALLOW = "(allow process-exec)";
const rule = exec.length ? `\n(deny process-exec ${exec.map((p) => `(literal "${p}")`).join(" ")})` : "";
// srt's last mach-lookup allow; the deny goes right after it, so it also beats the allows before it.
const MACH = '(allow mach-lookup (global-name "com.apple.SecurityServer"))';
const machRule = mach.length ? `\n(deny mach-lookup ${mach.map((n) => `(global-name "${n}")`).join(" ")})` : "";
const wrap = SandboxManager.wrapWithSandbox.bind(SandboxManager);
SandboxManager.wrapWithSandbox = async (...args: unknown[]) => {
	const cmd = await wrap(...args);
	const i = cmd.indexOf(ALLOW);
	if (i < 0 || cmd.indexOf(ALLOW, i + 1) >= 0 || !cmd.includes("sandbox-exec")) throw new Error("srt-exec-hook: srt's profile changed shape");
	let out = cmd.slice(0, i + ALLOW.length) + rule + cmd.slice(i + ALLOW.length);
	if (machRule) {
		const m = out.indexOf(MACH);
		if (m < 0 || out.indexOf(MACH, m + 1) >= 0) throw new Error("srt-exec-hook: srt's profile changed shape");
		out = out.slice(0, m + MACH.length) + machRule + out.slice(m + MACH.length);
	}
	return out;
};
