// `config check`: loads bots.yaml as the runtime would, prints the model it resolves to (never the key), and asks the model's server
// with the same request the runtime's probe makes. It proves the file is valid, the server answers and the id is listed; it does not check that the model calls
// tools or the server's context length, and says so in its output. Exit 0 when the file and the server are fine, 1 for the file (an error, no model block,
// a key file that is missing or empty), 2 for the server (down, an error status, a redirect, or it does not list the id: the file itself
// is valid), 64 for usage. `--no-probe` asks nothing. It starts nothing.
import fs from "node:fs";
import path from "node:path";
import { CMD } from "./cmd-name.ts";
import { budgetFor } from "./budget.ts";
import { loadConfig } from "./config.ts";
import { probeModel, probeSaid, readModelKey, resolveModel } from "./model.ts";

const LISTED = 20;

export async function configCommand(houseDir: string, args: string[], env: NodeJS.ProcessEnv = process.env, out: (line: string) => void = console.log, err: (line: string) => void = console.error): Promise<number> {
	const probe = !args.includes("--no-probe");
	if (args[0] !== "check" || args.slice(1).some((a) => a !== "--no-probe") || args.length > 2) {
		err(`usage: ${CMD} config check [--no-probe]`);
		return 64;
	}
	if (!fs.existsSync(houseDir)) {
		err(`house ${houseDir} not found: create it with ${CMD} init ${houseDir}`);
		return 1;
	}
	try {
		const config = loadConfig(houseDir, env);
		const choice = resolveModel(config);
		const s = choice.settings;
		if (!s) {
			err(choice.why);
			return 1;
		}
		if (s.keyFile) {
			const read = readModelKey(s, env);
			if (!read.key) {
				err(read.problem ?? `~/.config/bots/${s.keyFile} is missing or empty: it must hold the model's key`);
				return 1;
			}
		}
		const found = await (probe ? probeModel(s, env) : undefined);
		const b = budgetFor(s.contextWindow, s.maxTokens);
		const key = s.keyFile ? "found" : "none";
		out(found && !found.ok ? `bots.yaml is valid: ${s.id} at ${s.baseUrl}, key ${key}; but the model's server is not ready (below)` : `bots.yaml OK: ${s.id} at ${s.baseUrl}, key ${key}; restart bots to use it`);
		if (found?.ok) out(`GET ${found.url} answered ${found.status} and lists ${s.id}`);
		if (!found || found.ok) out("Not checked: that the model calls tools, and the server's context length (at least 98304). Set both by hand; see docs/model.md.");
		out(
			JSON.stringify(
				{
					model: {
						api: s.api,
						provider: s.provider,
						id: s.id,
						base_url: s.baseUrl,
						thinking: s.thinking,
						...(s.chatThinking ? { chat_thinking: s.chatThinking } : {}),
						context_window: s.contextWindow,
						max_tokens: s.maxTokens,
						images: s.images,
						compat: s.compat,
						key_file: s.keyFile ?? null,
						key,
					},
					run_stops_at_tokens: b.stop,
					session_compact_tokens: config.sessionCompactTokens,
				},
				null,
				2,
			),
		);
		if (choice.warn) err(`WARN ${choice.warn}`);
		// A key the core does not read is a plugin's (voice:, for one): its plugin checks it, and loading plugins runs their code, which this command does not.
		for (const key of Object.keys(config.extra ?? {})) out(`${key}: a plugin's key, not checked here: ${CMD} plugins loads the plugins and checks it`);
		if (found && !found.ok) {
			const said = probeSaid(found, s.id, s.keyFile && `~/.config/bots/${s.keyFile}`);
			err(`GET ${found.url}: ${said}`);
			if (found.listed) err(`it lists ${found.listed.length ? `${found.listed.slice(0, LISTED).join(", ")} (${Math.min(LISTED, found.listed.length)} of ${found.listed.length})` : "no models"}`);
			err("bots.yaml itself is valid; the model's server is the problem. Fix the server, base_url or id, then run config check again.");
			return 2;
		}
		return 0;
	} catch (e) {
		err((e as Error).message);
		return 1;
	}
}
