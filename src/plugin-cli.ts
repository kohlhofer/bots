// `plugins`: what bots.yaml's `plugins:` gives, as the runtime would load it, without starting it: each plugin with its spec, real path and
// state, each tool with what its plugin declares and whether its program is here, the tools a plugin could not install, and the personas that
// name a tool no plugin gives. Exit 0 when every plugin loads and no persona names a missing tool, 1 otherwise, 64 for usage. It takes no lock,
// opens no storage and sends nothing; it does import the plugins, which is code that runs as you, exactly as a start does.
import fs from "node:fs";
import path from "node:path";
import { CMD } from "./cmd-name.ts";
import { formatDuration, loadConfig } from "./config.ts";
import { readConnections } from "./connections.ts";
import { House } from "./house.ts";
import { readMcpConfig } from "./mcp.ts";
import { CORE_OPT_INS, loadAll } from "./persona.ts";
import { claimable, claimRefusal, declarationWords, installPlugins, loadPlugins, pluginEnv, pluginSpecs, startRefusal } from "./plugin.ts";
import { host } from "./platform.ts";
import { PROVIDER_PLUGINS } from "./providers.ts";
import { reservedNames } from "./tools/index.ts";

/** What `plugins --json` prints, on one line: the report the Settings page reads. `ok` is the exit code's verdict (0); the page judges the parts. */
export type PluginsJson = {
	ok: boolean;
	/** The file the report is about: the plugins bots.yaml lists, or the one folder asked for. */
	listed: number;
	only: string | null;
	plugins: { name: string | null; spec: string; path: string | null; state: "loaded" | "failed" | "refused"; error: string | null; gone?: true; description: string | null; tools: { name: string; says: string; available: string | null; warning: string | null; min_timeout: string | null }[]; skipped: { name: string; why: string }[] }[];
	/** Personas that do not load, and personas that name a tool no listed plugin gives; empty when one folder alone was asked for. */
	persona_errors: { persona: string; why: string }[];
	persona_missing: { persona: string; tools: string[] }[];
	/** startRefusal's answer for this file and these plugins (src/plugin.ts): the sentence a start would stop on for the plugins key and the tools the personas name, or null. */
	start_refusal: string | null;
} | { ok: false; error: string };

/**
 * Why the plugins a bots.yaml lists would not start, from `plugins --json`, or undefined: a plugin that did not load stops a start, so any state but
 * loaded does, and a plugin whose name another has is "refused" so it does too. A tool left out for its name does not (the start allows it), and
 * neither does a persona that names a missing tool (the start only tells the owner). Judged from the JSON, never from the exit code, which also
 * reads 1 for those two.
 */
export function judgePlugins(j: PluginsJson | undefined): string | undefined {
	if (!j) return "the check did not answer";
	if ("error" in j) return j.error;
	const bad = j.plugins.filter((p) => p.state !== "loaded" && !p.gone);
	if (bad.length) return bad.map((p) => `${p.name ?? p.spec}: ${p.state}${p.error ? ` (${p.error})` : ""}`).join("; ");
	return j.start_refusal ?? undefined;
}

export async function pluginCommand(houseDir: string, argv: string[], env: NodeJS.ProcessEnv = process.env, print: (line: string) => void = console.log, err: (line: string) => void = console.error, connectionsFile?: string): Promise<number> {
	// --json-file=PATH is --json with the line written to that file and nothing printed: the Settings page reads its verdict there, since a plugin's own
	// code runs in this process and can print to stdout, including a last line of its own.
	const jsonFile = argv.find((a) => a.startsWith("--json-file="))?.slice("--json-file=".length);
	const json = argv.includes("--json") || jsonFile !== undefined;
	const args = argv.filter((a) => a !== "--json" && !a.startsWith("--json-file="));
	if (jsonFile !== undefined) {
		const toFile = print;
		print = (line) => (jsonFile ? fs.writeFileSync(jsonFile, line, { mode: 0o600 }) : toFile(line));
	}
	// With --json the words are not printed: one line of JSON is, at the end, and an error is JSON too.
	const out = json ? () => {} : print;
	if (args.length > 1) {
		err(`usage: ${CMD} plugins [folder] [--json]`);
		return 64;
	}
	if (!fs.existsSync(houseDir)) {
		if (json) print(JSON.stringify({ ok: false, error: `house ${houseDir} not found` }));
		else err(`house ${houseDir} not found: create it with ${CMD} init ${houseDir}`);
		return 1;
	}
	try {
		const config = loadConfig(houseDir, env);
		const house = new House(config.house, config.owner);
		// One folder to look at before it is listed: it alone is loaded, and the house's own list is left alone.
		const only = args[0] ? path.resolve(args[0]) : undefined;
		const specs = only ? [only] : pluginSpecs(config);
		out("loading a plugin runs its code as you, so read a plugin before you list it");
		const bundled = only ? 0 : specs.length - (config.plugins?.length ?? 0);
		out(only ? `inspecting ${only}, which bots.yaml need not list` : `${config.plugins ? `bots.yaml plugins: ${config.plugins.length} listed` : "bots.yaml has no plugins: key"}${bundled ? `; ${bundled} bundled plugin${bundled === 1 ? "" : "s"} loaded by ${bundled === 1 ? "its" : "their"} bots.yaml key` : config.plugins ? "" : ", so no plugin is loaded"}`);
		if (!only) for (const p of PROVIDER_PLUGINS) out(`${p.name}: always on, the model provider for ${p.provider!.label} (kind ${p.provider!.kind})${config.model?.kind === p.provider!.kind ? ", which this house's model uses" : ""}`);
		if (!only && config.pluginsOff?.length) out(`off in plugins_off, not loaded: ${config.pluginsOff.map((p) => path.basename(p)).join(", ")}`);
		// The names an MCP server or connection has are reserved prefixes, as at a start.
		const mcp = readMcpConfig(config.mcpConfig);
		const connections = readConnections(connectionsFile);
		const servers = [...mcp.servers.keys(), ...[...connections.connections].filter(([, c]) => c.type === "mcp").map(([n]) => n)];
		const yaml = claimable(config);
		const installed = installPlugins(await loadPlugins(specs, config.house), pluginEnv(house, () => {}, Date.now, host()), reservedNames(servers), yaml);
		let bad = 0;
		let skipped = 0;
		const personaErrors: { persona: string; why: string }[] = [];
		const personaMissing: { persona: string; tools: string[] }[] = [];
		let refusal: string | null = null;
		for (const r of installed.report) {
			// A plugin that did not load has no name of its own: its folder labels it.
			out(`${r.name ?? path.basename(r.spec)}: ${r.state}${r.error ? ` (${r.error})` : ""}`);
			out(`  spec ${r.spec}${r.path && r.path !== r.spec ? `, at ${r.path}` : ""}`);
			if (r.description) out(`  ${r.description}`);
			if (r.claims) out(`  bots.yaml key ${r.claims}: ${config.extra?.[r.claims] !== undefined ? "set, and it parses" : "not set"}`);
			if (r.pages?.length) out(`  pages: ${r.pages.join(", ")}`);
			if (r.service) out("  runs a service while bots runs");
			for (const t of r.tools) {
				out(`  ${t.name}: ${declarationWords(t)}; ${t.available ?? "available"}`);
				if (t.warning) out(`    warning: ${t.warning}`);
				if (t.minTimeoutMs !== undefined) out(`    needs a timeout of at least ${formatDuration(t.minTimeoutMs)}`);
			}
			for (const s of r.skipped) out(`  ${s.name}: not installed, ${s.why}`);
			skipped += r.skipped.length;
			if (r.state !== "loaded" && !r.gone) bad++;
		}
		// A tool left out for its name is the documented design, and a deploy check must still see it.
		if (skipped) {
			out(`${skipped} tool${skipped === 1 ? " was" : "s were"} not installed`);
			bad++;
		}
		if (!installed.report.length) out("no plugins");
		// One folder alone has no say on what the personas name: the listed plugins give the rest, so only a listing checks them.
		if (only) out("personas are not checked: this folder alone is not what bots.yaml lists");
		else {
			const known = new Set<string>([...CORE_OPT_INS, ...installed.catalog.keys()]);
			const loaded = loadAll(config.house, { catalog: installed.catalog, core: installed.core }, config);
			const claims = claimRefusal(yaml, installed);
			if (claims) {
				out(claims);
				bad++;
			}
			refusal = startRefusal(config, loaded.personas, installed.catalog, CORE_OPT_INS) ?? claims ?? null;
			for (const [id, why] of loaded.errors) {
				out(`persona ${id} does not load: ${why}`);
				personaErrors.push({ persona: id, why });
				bad++;
			}
			for (const [id, p] of loaded.personas) {
				const missing = p.tools.filter((t) => !known.has(t));
				if (!missing.length) continue;
				out(`persona ${id} names ${missing.join(", ")}, which no plugin gives`);
				personaMissing.push({ persona: id, tools: missing });
				bad++;
			}
		}
		if (json) {
			const said: PluginsJson = {
				ok: !bad,
				listed: specs.length,
				only: only ?? null,
				plugins: installed.report.map((r) => ({
					name: r.name ?? null,
					spec: r.spec,
					path: r.path ?? null,
					state: r.state,
					error: r.error ?? null,
					...(r.gone ? { gone: true as const } : {}),
					description: r.description ?? null,
					tools: r.tools.map((t) => ({ name: t.name, says: declarationWords(t), available: t.available ?? null, warning: t.warning ?? null, min_timeout: t.minTimeoutMs === undefined ? null : formatDuration(t.minTimeoutMs) })),
					skipped: r.skipped,
				})),
				persona_errors: personaErrors,
				persona_missing: personaMissing,
				start_refusal: refusal,
			};
			print(JSON.stringify(said));
		}
		return bad ? 1 : 0;
	} catch (e) {
		if (json) print(JSON.stringify({ ok: false, error: (e as Error).message }));
		else err((e as Error).message);
		return 1;
	}
}
