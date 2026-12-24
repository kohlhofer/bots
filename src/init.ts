// `init`: makes a house from house-template/, with the owner's name and a model block when the flags give them, and makes the API token.
// Flags only: it never asks a question. Exit 0 when it made the house (or the folder already is one and nothing was asked of it),
// 1 when the target cannot take a house or the new bots.yaml does not load, 64 for usage and for a value the validators refuse (a --build-repo path
// that does not exist included), 0 also for --help and -h, which print the usage and change nothing
// (nothing written in either case). A house that exists is never changed: it would be the owner's own files.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { CMD } from "./cmd-name.ts";
import { ensureToken, loadConfig, tokenPath } from "./config.ts";
import { loadAll } from "./persona.ts";
import { ulid } from "./house.ts";
import { parseModelBlock } from "./model.ts";
import { aboutName, LEGACY_OWNER_ID, OWNER_ID, parseOwner } from "./owner.ts";
import { copyOf } from "./release.ts";

const USAGE = `usage: ${CMD} init [path] [--name <name>] [--model-url <url> --model-id <id> [--key-file <name>]] [--with-builder --build-repo <url|path>]`;
const FLAGS = ["--name", "--model-url", "--model-id", "--key-file", "--build-repo"];
const REPO = path.join(import.meta.dirname, "..");

export type InitIo = {
	out?: (line: string) => void;
	err?: (line: string) => void;
	cwd?: string;
	/** The template folder; the repository's house-template/ by default. */
	templateDir?: string;
	/** Whether something already listens on the default port, so a second house is told to pick another. */
	portInUse?: (port: number) => Promise<boolean>;
	/** A port nothing listens on. */
	freePort?: () => Promise<number>;
};

class Usage extends Error {}
class Help extends Error {}
class Refused extends Error {}

const listening = (port: number): Promise<boolean> =>
	new Promise((resolve) => {
		const s = net.connect({ host: "127.0.0.1", port });
		s.once("connect", () => (s.destroy(), resolve(true)));
		s.once("error", () => resolve(false));
	});

const anyFreePort = (): Promise<number> =>
	new Promise((resolve, reject) => {
		const s = net.createServer().once("error", reject).listen(0, "127.0.0.1", () => {
			const { port } = s.address() as net.AddressInfo;
			s.close(() => resolve(port));
		});
	});

type Parsed = { path?: string; values: Map<string, string>; withBuilder: boolean };

function parse(args: string[]): Parsed {
	const out: Parsed = { values: new Map(), withBuilder: false };
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--help" || a === "-h") throw new Help();
		if (a === "--with-builder") {
			if (out.withBuilder) throw new Usage("--with-builder was given twice");
			out.withBuilder = true;
		} else if (FLAGS.includes(a)) {
			const v = args[++i];
			if (v === undefined || v.startsWith("--")) throw new Usage(`${a} needs a value`);
			if (out.values.has(a)) throw new Usage(`${a} was given twice`);
			out.values.set(a, v);
		} else if (a.startsWith("-")) throw new Usage(`unknown flag ${a}`);
		else if (out.path !== undefined) throw new Usage("more than one path");
		else out.path = a;
	}
	const has = (f: string) => out.values.has(f);
	if (has("--model-url") !== has("--model-id")) throw new Usage("--model-url and --model-id go together");
	if (has("--key-file") && !has("--model-url")) throw new Usage("--key-file needs --model-url and --model-id");
	if (out.withBuilder && !has("--build-repo")) throw new Usage("--with-builder needs --build-repo <url|path>: a build pushes its branch there, and without it the branch goes to the origin of this clone");
	if (has("--build-repo") && !out.withBuilder) throw new Usage("--build-repo goes with --with-builder");
	return out;
}

/**
 * A folder is a house when it holds bots.yaml, or when it holds a persona (personas/<id>/persona.md): the config loads such a house with its defaults.
 * A folder with only `runs/`, or an empty `personas/`, is something else, and is refused as not empty.
 */
function isHouse(dir: string, names: string[]): boolean {
	if (names.includes("bots.yaml")) return true;
	try {
		return fs.readdirSync(path.join(dir, "personas"), { withFileTypes: true }).some((e) => e.isDirectory() && fs.existsSync(path.join(dir, "personas", e.name, "persona.md")));
	} catch {
		return false;
	}
}

const IGNORED = new Set([".DS_Store"]);

/** The folder that is, or would be, the target, with its nearest existing ancestor resolved, so a link into the clone is seen. */
function resolved(target: string): string {
	let head = target;
	const tail: string[] = [];
	while (!fs.existsSync(head)) {
		tail.unshift(path.basename(head));
		const up = path.dirname(head);
		if (up === head) break;
		head = up;
	}
	return path.join(fs.realpathSync.native(head), ...tail);
}

function inside(child: string, parent: string): boolean {
	const rel = path.relative(parent, child);
	return rel === "" || (!(rel === ".." || rel.startsWith(".." + path.sep)) && !path.isAbsolute(rel));
}

/** The root of the git work tree holding `dir`, if any. */
function workTree(dir: string): string | undefined {
	for (let d = dir; ; d = path.dirname(d)) {
		if (fs.existsSync(path.join(d, ".git"))) return d;
		if (path.dirname(d) === d) return undefined;
	}
}

function copyTemplate(templateDir: string, stage: string, withBuilder: boolean): void {
	fs.cpSync(templateDir, stage, {
		recursive: true,
		errorOnExist: true,
		force: false,
		filter: (src) => {
			const rel = path.relative(templateDir, src);
			const base = path.basename(src);
			if (base === ".gitkeep" || IGNORED.has(base)) return false;
			return withBuilder || rel !== path.join("personas", "builder");
		},
	});
}

const OWNER_COMMENT = "# owner:\n#   name: Sam";

function edit(yaml: string, values: Map<string, string>, owner: string | undefined, model: ReturnType<typeof parseModelBlock> | undefined, buildRepo: string | undefined): string {
	let text = yaml;
	if (owner !== undefined) {
		if (!text.includes(OWNER_COMMENT)) throw new Error("house-template/bots.yaml no longer holds the commented owner block that init edits");
		text = text.replace(OWNER_COMMENT, `owner:\n  name: ${JSON.stringify(owner)}`);
	}
	if (buildRepo !== undefined) text = `${text.replace(/\n*$/, "\n")}build_repo: ${JSON.stringify(buildRepo)}\n`;
	if (model) {
		const key = values.get("--key-file");
		text = `${text.replace(/\n*$/, "\n")}model:\n  base_url: ${JSON.stringify(model.baseUrl)}\n  id: ${JSON.stringify(model.id)}\n${key ? `  key_file: ${JSON.stringify(model.keyFile)}\n` : ""}`;
	}
	return text;
}

export async function initCommand(args: string[], defaultHouse: string, env: NodeJS.ProcessEnv = process.env, io: InitIo = {}): Promise<number> {
	const out = io.out ?? console.log;
	const err = io.err ?? console.error;
	const cwd = io.cwd ?? process.cwd();
	const templateDir = io.templateDir ?? path.join(REPO, "house-template");
	const home = env.HOME ?? "/";
	let parsed: Parsed;
	try {
		parsed = parse(args);
	} catch (e) {
		if (e instanceof Help) {
			out(USAGE);
			return 0;
		}
		err(`init: ${(e as Error).message}`);
		err(USAGE);
		return 64;
	}
	const given = parsed.path ?? defaultHouse;
	const target = path.resolve(cwd, given === "~" ? home : given.startsWith("~/") ? path.join(home, given.slice(2)) : given);
	const { values } = parsed;

	// Everything the flags say is checked before a byte is written.
	let name: string | undefined;
	let model: ReturnType<typeof parseModelBlock> | undefined;
	let buildRepo: string | undefined;
	try {
		if (values.has("--name")) {
			// A folder that does not exist reads as a new house, whose owner id is `owner`.
			name = parseOwner({ name: values.get("--name") }, path.join(target, `.no-such-${ulid()}`)).name;
		}
		if (values.has("--model-url")) {
			const block: Record<string, string> = { base_url: values.get("--model-url")!, id: values.get("--model-id")! };
			if (values.has("--key-file")) block.key_file = values.get("--key-file")!;
			model = parseModelBlock(block, "the flags");
		}
		if (values.has("--build-repo")) {
			const r = values.get("--build-repo")!.trim();
			if (!r) throw new Error("--build-repo must be a URL or a path");
			const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(r) || /^[^/\s]+@[^/\s]+:/.test(r);
			buildRepo = url ? r : r.startsWith("~/") ? path.join(home, r.slice(2)) : path.resolve(cwd, r);
			if (!url && !(fs.existsSync(buildRepo) && fs.statSync(buildRepo).isDirectory())) throw new Error(`--build-repo ${buildRepo} is not a folder that exists: give a URL, or the path of the repository a build pushes to`);
		}
	} catch (e) {
		err(`init: ${(e as Error).message}`);
		return 64;
	}

	// The clone's own folders are never a house: its files would be committed, and a dirty live checkout is not deployed.
	const real = resolved(target);
	if (inside(real, fs.realpathSync.native(REPO))) {
		err(`init: ${target} is inside the bots repository (${REPO}); a house belongs in a folder of its own, outside the clone`);
		return 1;
	}

	const exists = fs.existsSync(target);
	if (exists && !fs.statSync(target).isDirectory()) {
		err(`init: ${target} is a file, not a folder`);
		return 1;
	}
	const names = exists ? fs.readdirSync(target).filter((n) => !IGNORED.has(n)) : [];
	const house = exists && isHouse(target, names);

	if (house) {
		if (values.size || parsed.withBuilder) {
			err(`init: ${target} is already a house; init changes nothing in it. Set owner.name and the model block in ${path.join(target, "bots.yaml")} (docs/model.md).`);
			return 1;
		}
		let cfg;
		try {
			cfg = loadConfig(target, env);
		} catch (e) {
			err((e as Error).message);
			return 1;
		}
		const tokenFile = tokenPath(home);
		const had = tokenExists(tokenFile);
		ensureToken(tokenFile);
		out(`${target} is already a house; nothing in it was changed.`);
		await finish(out, target, cfg.port, had, env, cwd, defaultHouse, io, cfg.model !== undefined);
		return 0;
	}
	if (exists && names.length) {
		const shown = [...names].sort().slice(0, 3).join(", ");
		err(`init: ${target} is not empty and is not a house (it holds ${shown}${names.length > 3 ? ` and ${names.length - 3} more` : ""}): give init a new or empty folder`);
		return 1;
	}

	const parent = path.dirname(target);
	const base = path.basename(target);
	fs.mkdirSync(parent, { recursive: true });
	// A killed init leaves its stage behind; the next one removes it.
	for (const n of fs.readdirSync(parent)) if (n.startsWith(`.${base}.init-`)) fs.rmSync(path.join(parent, n), { recursive: true, force: true });
	const stage = path.join(parent, `.${base}.init-${ulid()}`);
	const moved: string[] = [];
	let cfg;
	try {
		copyTemplate(templateDir, stage, parsed.withBuilder);
		fs.mkdirSync(path.join(stage, "scripts"), { recursive: true });
		fs.mkdirSync(path.join(stage, OWNER_ID, "inbox"), { recursive: true });
		fs.mkdirSync(path.join(stage, "work"), { recursive: true });
		const yamlFile = path.join(stage, "bots.yaml");
		fs.writeFileSync(yamlFile, edit(fs.readFileSync(yamlFile, "utf8"), values, name, model, buildRepo));
		try {
			cfg = loadConfig(stage, { ...env, BOTS_PORT: undefined });
			const loaded = loadAll(stage);
			if (loaded.errors.size) throw new Error([...loaded.errors.values()].join("; "));
			if (name !== undefined && cfg.owner.name !== name) throw new Error(`the owner name came out as ${JSON.stringify(cfg.owner.name)}`);
			if (model && (cfg.model?.baseUrl !== model.baseUrl || cfg.model?.id !== model.id || cfg.model?.keyFile !== model.keyFile)) throw new Error("the model block did not round-trip");
			if (buildRepo !== undefined && cfg.buildRepo !== buildRepo) throw new Error("build_repo did not round-trip");
		} catch (e) {
			fs.rmSync(stage, { recursive: true, force: true });
			err(`init: the new bots.yaml does not load: ${(e as Error).message}`);
			return 1;
		}
		if (exists) {
			for (const n of fs.readdirSync(stage)) {
				fs.renameSync(path.join(stage, n), path.join(target, n));
				moved.push(path.join(target, n));
			}
			fs.rmdirSync(stage);
		} else fs.renameSync(stage, target);
	} catch (e) {
		fs.rmSync(stage, { recursive: true, force: true });
		for (const m of moved) fs.rmSync(m, { recursive: true, force: true });
		err(`init: could not create ${target}: ${(e as Error).message}; nothing was left behind`);
		return 1;
	}

	const tokenFile = tokenPath(home);
	const had = tokenExists(tokenFile);
	ensureToken(tokenFile);
	out(`Created a house at ${target}: personas admin and example${parsed.withBuilder ? " and builder" : ""}.`);
	out(name === undefined ? `Owner: no name yet (id ${OWNER_ID}); set owner.name in bots.yaml to be greeted by name.` : `Owner: ${name} (id ${OWNER_ID}).`);
	out(
		model
			? `Model: ${model.id} at ${model.baseUrl}${model.keyFile ? `, key file ~/.config/bots/${model.keyFile}` : ""}. The server's context length must be at least 98304 tokens, and 131072 is recommended (docs/model.md).`
			: "Model: none yet. bots starts, and runs wait until bots.yaml has a model block (docs/model.md).",
	);
	if (parsed.withBuilder) out(`Builder: builds push to ${buildRepo}. A build needs git, gh, the pi coding agent and that repository (docs/builds.md).`);
	else out(`Builder is not created: builds need git, gh, the pi coding agent and a repository of your own (docs/builds.md). To add it, copy house-template/personas/builder into ${path.join(target, "personas")} and set build_repo in bots.yaml first.`);
	if (model?.keyFile) {
		const kf = path.join(home, ".config", "bots", model.keyFile);
		let size = 0;
		try {
			size = fs.statSync(kf).size;
		} catch {}
		if (!size) err(`WARN ~/.config/bots/${model.keyFile} does not exist or is empty: printf %s "$KEY" > ~/.config/bots/${model.keyFile}; chmod 600 ~/.config/bots/${model.keyFile}`);
	}
	const tree = workTree(real);
	if (tree) err(`WARN ${target} is inside the git work tree at ${tree}; keep a house outside it so its files stay out of commits`);
	await finish(out, target, cfg.port, had, env, cwd, defaultHouse, io, model !== undefined);
	return 0;
}

function tokenExists(file: string): boolean {
	try {
		return fs.readFileSync(file, "utf8").trim().length > 0;
	} catch {
		return false;
	}
}

async function finish(out: (l: string) => void, target: string, configured: number, had: boolean, env: NodeJS.ProcessEnv, cwd: string, defaultHouse: string, io: InitIo, hasModel: boolean): Promise<void> {
	const port = env.BOTS_PORT ? Number(env.BOTS_PORT) : configured;
	const inUse = await (io.portInUse ?? listening)(port);
	const alt = inUse && !env.BOTS_PORT ? await (io.freePort ?? anyFreePort)() : undefined;
	const shared = "The token, connections.json and the key files in ~/.config/bots are shared by every house of this user.";
	out(`Token: ~/.config/bots/token (${had ? "already there" : "created now"}). The page asks for it once. ${shared}`);
	const isDefault = path.resolve(target) === path.resolve(defaultHouse) && !env.BOTS_HOUSE;
	const cli = path.relative(cwd, path.join(REPO, "src", "cli.ts")) === path.join("src", "cli.ts") ? "src/cli.ts" : path.join(REPO, "src", "cli.ts");
	const prefix = `${isDefault ? "" : `BOTS_HOUSE=${target} `}${alt ? `BOTS_PORT=${alt} ` : ""}`;
	// An installed copy has the `bots` command; a clone runs its cli.ts.
	const cmd = copyOf(REPO).kind === "installed" ? "bots" : `node ${cli}`;
	const shown = alt ?? port;
	out("Next:");
	if (hasModel) out(`  ${prefix}${cmd} config check`);
	out(`  ${prefix}${cmd} up          (or ${prefix}${cmd} service install, to keep it running)`);
	out(`  ${prefix}${cmd} open        opens http://127.0.0.1:${shown}/ signed in`);
	if (!hasModel) out(`  then choose a model in Settings, Model (or add a model block to ${path.join(target, "bots.yaml")}, docs/model.md).`);
	if (alt) out(`Port ${port} is already in use on this computer, so the lines above set BOTS_PORT=${alt}. Set port in bots.yaml to keep it.`);
}
