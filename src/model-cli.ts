// `bots model`: the default model from a terminal, for an owner or an agent setting bots up without the page. `set` stages the same edits the
// Settings page does (modelBlockOps) and writes them the same way (applyCandidate, src/config-apply.ts): through the running bots, which restarts on
// it, or straight to the file while bots is not running. `key` writes a key file from a hidden prompt or stdin, so a key is never an argument (an
// argument is in the shell's history and in `ps`). `list` asks what can be chosen. No key is ever printed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { catalogModels } from "./catalog.ts";
import { CMD } from "./cmd-name.ts";
import { applyCandidate, readCandidate, readYaml, writeCandidate } from "./config-apply.ts";
import { loadConfig, parseConfig } from "./config.ts";
import { edit } from "./config-edit.ts";
import { writeAtomic } from "./fsx.ts";
import { KEY_OVER_HTTP, keyOverPlainHttp, listModels, modelKey, resolveModel } from "./model.ts";
import { DEFAULT_KIND, providerFor, providers } from "./providers.ts";
import { ensureOwnDir, isKeyFileName, KEY_FILE_RULE } from "./secret-file.ts";
import { modelBlockOps } from "./settings-write.ts";
import { sha256 } from "./text.ts";
import { reachable, type Api } from "./update-cli.ts";

export type ModelIo = {
	api: Api;
	out: (line: string) => void;
	err: (line: string) => void;
	env?: NodeJS.ProcessEnv;
	/** The key: typed at a hidden prompt on a terminal, else all of stdin. */
	readKey?: () => Promise<string>;
};

const kinds = () => providers().map((p) => p.kind).join("|");
export const modelUsage = () => `usage: ${CMD} model                                    the model bots uses now
       ${CMD} model list --kind <${kinds()}> [--url <address>] [--key-file <name>]
       ${CMD} model key <name>                         save a key in ~/.config/bots/<name>, from a hidden prompt or stdin
       ${CMD} model set --kind <${kinds()}> --id <model> [--url <address>] [--key-file <name>] [--thinking <level>] [--context <tokens>]`;

class Usage extends Error {}

const FLAGS: Record<string, string> = { "--kind": "kind", "--id": "id", "--url": "base_url", "--key-file": "key_file", "--thinking": "thinking", "--context": "context_window" };

function flags(args: string[], allowed: string[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (let i = 0; i < args.length; i += 2) {
		const key = FLAGS[args[i]!];
		const v = args[i + 1];
		if (!key || !allowed.includes(key)) throw new Usage(`unknown option ${args[i]}`);
		if (v === undefined || v.startsWith("--")) throw new Usage(`${args[i]} needs a value`);
		if (key in out) throw new Usage(`${args[i]} was given twice`);
		out[key] = v;
	}
	return out;
}

/** Reads a line with nothing shown on a terminal, or all of stdin when it is not one. */
export function readHidden(): Promise<string> {
	const stdin = process.stdin;
	return new Promise((resolve, reject) => {
		let text = "";
		stdin.setEncoding("utf8");
		if (!stdin.isTTY) {
			stdin.on("data", (c) => (text += c));
			stdin.on("end", () => resolve(text));
			stdin.on("error", reject);
			return;
		}
		process.stderr.write("Paste the key and press Enter (nothing shows): ");
		stdin.setRawMode(true);
		stdin.resume();
		const done = (f: () => void) => {
			stdin.setRawMode(false);
			stdin.pause();
			stdin.off("data", on);
			process.stderr.write("\n");
			f();
		};
		const on = (chunk: string | Buffer) => {
			for (const c of String(chunk).replace(/\x1b\[20[01]~/g, "")) {
				if (c === "\r" || c === "\n") return done(() => resolve(text));
				if (c === "\x03" || c === "\x04") return done(() => reject(new Error("Nothing was saved.")));
				text = c === "\x7f" || c === "\b" ? text.slice(0, -1) : text + c;
			}
		};
		stdin.on("data", on);
	});
}

export async function modelCommand(house: string, args: string[], io: ModelIo): Promise<number> {
	const env = io.env ?? process.env;
	const [sub, ...rest] = args;
	try {
		if (sub === undefined) return show(house, env, io);
		if (sub === "key") return await key(rest, env, io);
		if (sub === "list") return await list(rest, env, io);
		if (sub === "set") return await set(house, rest, env, io);
		if (sub === "--help" || sub === "-h") return io.out(modelUsage()), 0;
		throw new Usage(`unknown command model ${sub}`);
	} catch (e) {
		io.err((e as Error).message);
		if (!(e instanceof Usage)) return 1;
		io.err(modelUsage());
		return 64;
	}
}

function show(house: string, env: NodeJS.ProcessEnv, io: ModelIo): number {
	const s = resolveModel(loadConfig(house, env)).settings;
	if (!s) return io.err(`No model yet. Choose one with ${CMD} model set, or in Settings, Model.`), 1;
	io.out(`${s.id} (${providerFor(s.kind)?.label ?? s.kind}${s.catalog ? "" : `, ${s.baseUrl}`})`);
	io.out(`${CMD} config check asks it whether it is ready.`);
	return 0;
}

async function key(args: string[], env: NodeJS.ProcessEnv, io: ModelIo): Promise<number> {
	const [file] = args;
	if (!file || args.length > 1) throw new Usage("model key takes one name");
	if (!isKeyFileName(file)) throw new Error(`The name must be ${KEY_FILE_RULE}.`);
	const value = (await (io.readKey ?? readHidden)()).trim();
	if (!value || value.length > 4096 || /[\s\0-\x1f\x7f]/.test(value)) throw new Error("That is not a key: paste the key alone, with no spaces or line breaks. Nothing was saved.");
	const dir = path.join(env.HOME ?? os.homedir(), ".config", "bots");
	ensureOwnDir(dir, io.err);
	writeAtomic(path.join(dir, file), `${value}\n`, { mode: 0o600 });
	io.out(`Saved in ~/.config/bots/${file}, readable only by you. bots reads it on every call, so no restart is needed.`);
	return 0;
}

async function list(args: string[], env: NodeJS.ProcessEnv, io: ModelIo): Promise<number> {
	const f = flags(args, ["kind", "base_url", "key_file"]);
	const p = providerFor(f.kind ?? DEFAULT_KIND);
	if (!p) throw new Usage(`--kind must be one of ${kinds()}`);
	if (p.catalog) {
		for (const m of catalogModels(p.catalog)) io.out(m.id);
		return 0;
	}
	if (!f.base_url) throw new Usage("--url is needed: the server's address, ending at /v1");
	if (f.key_file && !isKeyFileName(f.key_file)) throw new Error(`--key-file must be ${KEY_FILE_RULE}.`);
	const base = f.base_url.replace(/\/+$/, "");
	if (keyOverPlainHttp({ baseUrl: base, ...(f.key_file ? { keyFile: f.key_file } : {}) })) throw new Error(KEY_OVER_HTTP);
	const found = await listModels(base, f.key_file, env);
	if (!found.ok) throw new Error(`Could not list the models: ${found.why}.`);
	for (const m of found.models.filter((x) => x.tools !== false)) io.out(m.id);
	return 0;
}

const OTHERS = "Settings has other changes waiting. Apply or discard them there first; nothing was changed.";

async function set(house: string, args: string[], env: NodeJS.ProcessEnv, io: ModelIo): Promise<number> {
	const { context_window, ...f } = flags(args, Object.values(FLAGS));
	if (!f.id) throw new Usage("--id is needed: the model's id");
	if (context_window !== undefined && !/^\d+$/.test(context_window)) throw new Usage("--context must be a whole number of tokens");
	// An address names an OpenAI-compatible server, so it moves the entry off a hosted provider; a key kept for the last server never goes to this one.
	const server = f.base_url !== undefined && (f.kind === undefined || f.kind === "openai");
	const block: Record<string, unknown> = { ...(server ? { kind: "openai", key_file: null } : {}), ...f, ...(context_window ? { context_window: Number(context_window) } : {}) };
	if (!fs.existsSync(house)) throw new Error(`There is no house at ${house}. ${CMD} init makes one.`);
	const running = await reachable(io.api);
	if (running) {
		type View = { edit: { staged: unknown; version: string; candidate: string | null } };
		if (((await io.api("GET", "/api/settings")) as View).edit.staged) throw new Error(OTHERS);
		const staged = (await io.api("POST", "/api/settings/model", { block })) as { staged: boolean; version: string; candidate: string | null };
		if (staged.staged) {
			let done: { restarting?: boolean; said?: string };
			try {
				done = (await io.api("POST", "/api/settings/restart", { version: staged.version, candidate: staged.candidate })) as typeof done;
			} catch (e) {
				throw new Error(`${(e as Error).message.replace(/^\d+: /, "")} The change waits in Settings, where Apply and restart takes it.`);
			}
			io.out(done.restarting ? `${f.id} is set, and bots is restarting on it.` : (done.said ?? "bots.yaml is written. Restart bots to use it."));
		} else io.out(`${f.id} is the model already.`);
	} else {
		if (readCandidate(house)) throw new Error(OTHERS);
		const file = readYaml(house);
		const ops = modelBlockOps(house, file.text, block);
		if (typeof ops === "string") throw new Error(ops);
		const text = ops.length ? edit(file.text, ops).text : file.text;
		check(house, text, env);
		if (text === file.text) io.out(`${f.id} is the model already.`);
		else {
			writeCandidate(house, text, file.sha, ["Model"], new Date().toISOString());
			const done = await applyCandidate(house, { validate: () => undefined, check: async () => undefined, now: () => new Date() }, { candidate: sha256(text), version: file.sha });
			if (!done.ok) throw new Error(done.error);
			io.out(`${f.id} is set in ${path.join(house, "bots.yaml")}. bots uses it when it starts.`);
		}
	}
	const s = resolveModel(loadConfig(house, env)).settings;
	if (s?.signIn) io.out("Now sign in on the page: Settings, Model, Edit, Sign in with ChatGPT.");
	else if (s?.keyFile && !modelKey(s, env)) io.out(`Now save its key: ${CMD} model key ${s.keyFile}`);
	else io.out(`Check it with ${CMD} config check.`);
	return 0;
}

/** What a start would refuse, before a byte is written. */
function check(house: string, text: string, env: NodeJS.ProcessEnv): void {
	const s = resolveModel(parseConfig(text, house, env)).settings;
	if (s && keyOverPlainHttp(s)) throw new Error(`${KEY_OVER_HTTP}. Use an https address, or leave --key-file out.`);
}
