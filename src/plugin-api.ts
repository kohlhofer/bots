// The plugin API, and nothing else: the types a plugin is written against and the identity function that types its default export. EXPERIMENTAL:
// any release may change it, and the Pi Durable types it names (ToolRegistration, ToolExecutionApi) and chord's Context are part of it
// while it is. Only type imports here, so a plugin outside this repo that imports from this file types-only needs nothing at runtime.
// The loader, the installer and the core's own types are in src/plugin.ts; docs/plugins.md has the rules.
import type { Context } from "@earendil-works/chord";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";

/**
 * What a call does, as its plugin declares it, defined by what the core does with it. "read": it may run in any run, including scheduled and
 * untrusted ones, because nothing it does needs the owner present (vox is the example: it makes a sound, and that is acceptable unattended). It
 * may still fetch any URL, which can carry data out. "write", or nothing declared: anything else, and it runs only in a `session: fresh` run the
 * owner alone started that has read nothing from outside. Bots cannot check a declaration.
 */
export type Effect = "read" | "write";

/** The run a call is in. */
export type PluginRun = { readonly id: string; readonly deadline: number };

/** Who made a call. */
export type PluginCaller =
	| { readonly kind: "persona"; readonly persona: string; readonly run?: PluginRun }
	| { readonly kind: "worker"; readonly worker: string; readonly parent: string; readonly run?: PluginRun }
	| { readonly kind: "other" };

/** What the core hands a plugin's tools(). Nothing else of the core is API. */
export type PluginEnv = {
	readonly owner: { readonly id: string; readonly name: string };
	/** The computer this runs on: "darwin", "linux" or "other", and its architecture. For a tool that behaves or says differently per computer. */
	readonly host: { readonly os: "darwin" | "linux" | "other"; readonly arch: string };
	/** The house's work/ folder, absolute. */
	readonly work: string;
	/**
	 * A work/ path (with or without the leading work/) made absolute; throws outside work/ or through a link out of it.
	 * A check only: a persona's shell can swap a folder on the way for a symlink after it, so never open, write or hand
	 * a program the path it returns; use readFile, writeFile, stat and image, which open from a pinned folder.
	 */
	confine(rel: string): string;
	/** The bytes of a regular file in work/, opened with no symlink anywhere on the way; throws over `max` bytes, outside work/ or when missing. */
	readFile(rel: string, max?: number): Buffer;
	/** Writes a file in work/ (folders made when missing) through a dot temp file and a rename, nothing landing outside work/. */
	writeFile(rel: string, data: string | Uint8Array): void;
	/** An lstat of a work/ path, undefined when it does not exist; throws outside work/ or through a symlink. */
	stat(rel: string): import("node:fs").Stats | undefined;
	/** Who made this call and which run it is in, from the conversation's documents. */
	caller(api: ToolExecutionApi, context: Context): Promise<PluginCaller>;
	/** An image file as image content the model takes (scaled, re-encoded), or undefined when it is not one. A path inside work/ is read as readFile reads it. */
	image(abs: string): Promise<ImageContent | undefined>;
	/** A time-ordered unique id, from now(). */
	ulid(): string;
	now(): number;
	log(line: string): void;
	/** A text result: `return env.text("...")`. A plugin outside this repo imports nothing at runtime, so this is the one way to make one. */
	text(s: string): { output: { type: "text"; text: string }[] };
};

export type PluginTool = {
	/**
	 * The Pi Durable registration (defineTool). Its name is the bots.tools value and the name Durable records calls by:
	 * never rename a tool that has run, nor change its replay. Not allowed: callers, deferred, executionMode, structuredOutputSchema.
	 */
	readonly tool: ToolRegistration<any>;
	/** The house guide's line for it: one line, shown in the system prompt of a persona or worker that holds it. */
	readonly guide: string;
	/** The Setup page's name for it, at most 40 characters, and one line of what it does. */
	readonly label: string;
	readonly line: string;
	/** Undeclared: "write". */
	readonly effect?: Effect;
	/** Its results carry text a third party wrote (a web page, a mail, a feed). Undeclared: true. It marks the run, which stops later writes there; a tainted run of a persona that holds a `write` tool also saves nothing to memory, skills or schedules; for a persona that holds none, only a browsed run stops saves. */
	readonly taints?: boolean;
	/** Why it cannot run on this computer now (a program that is not installed), or undefined. It still is offered to a persona that holds it. */
	available?(): string | undefined;
	/** A worker may be given it in bots.workers.tools. Default false; a tool whose effect is write never can be. */
	readonly workers?: boolean;
	/** The shortest bots.timeout its calls need, in ms; Admin's catalogue and the Setup page say so. */
	readonly minTimeoutMs?: number;
	/** One static sentence the Admin card and the Setup switch add before the tool is turned on, after the ones the core says from the declarations. */
	readonly warning?: string;
};

/**
 * A top-level bots.yaml key the plugin owns. The core refuses a key that neither it nor a loaded plugin claims, as it always refused an unknown key,
 * and refuses a plugin that claims a core key or one another plugin claimed first. `parse` is called at start, and when the Settings page checks a
 * change, with the key's value; a throw stops the start with its message, as a bad core key does. What it returns is `ServiceEnv.config`.
 */
export type PluginConfig = {
	/** a-z, 0-9 and _, at most 32, starting with a letter. */
	readonly key: string;
	parse(raw: unknown, ctx: { readonly file: string; /** The house's model block, for a setting that defaults to the model's server. */ readonly model?: { readonly id: string; readonly baseUrl: string; readonly keyFile?: string } }): unknown;
};

/** An event of the house, as the page's event stream carries it: `message.created`, `run.started`, `run.finished`, `approval.added` and the rest. */
export type PluginEvent = { readonly type: string; readonly persona: string | null; readonly run: string | null; readonly data: unknown };

/** One message in a box (a persona's inbox, or the owner's), read-only. */
export type PluginMessage = {
	readonly id: string;
	readonly from: string;
	readonly to: string;
	readonly thread: string;
	readonly created: string;
	readonly kind?: string;
	readonly body: string;
	/** On the outcome of a card: who and what the run that made it was working on. */
	readonly origin?: { readonly from: string; readonly thread?: string; readonly via?: "surface" | "voice" };
};

/** A request a model heard or read on the owner's behalf (speech, for voice), relayed to a persona. It is never the owner's words: the persona's run is untrusted and told so. */
export type RelayOpts = { readonly session: string; readonly thread?: string; /** A reply this session delivered earlier came from a run that read outside text. */ readonly tainted?: boolean; /** ... or browsed. */ readonly browsed?: boolean };

/** What a change of an app answers: done, or the Apps page's own refusal with its HTTP status. */
export type PluginAppAnswer = { readonly ok: true } | { readonly ok: false; readonly status: number; readonly error: string };

/**
 * The apps (connections.json entries) a plugin that declares `apps: true` adds and removes, each named `<plugin>-<something>`. A change goes
 * through the Apps page's own code: the same definition rules (no `auth.keychain`, no `shell`, no credential in a fixed header), the same lock
 * and limits, the audit line and the event, and the running broker follows with no restart. Giving an app to a persona stays the owner's,
 * on the Apps page. A plugin cannot read an app's secret back.
 */
export type PluginApps = {
	/** The apps this plugin keeps the names of, as connections.json has them now. */
	list(): readonly { readonly name: string; readonly type: "api" | "mcp" }[];
	/** Adds an app, then stores `secret` in its `secret` slot when one is given. A failed secret leaves the app added and says so. */
	define(name: string, definition: unknown, secret?: string): Promise<PluginAppAnswer>;
	/**
	 * Removes an app and its secrets. Refused while a persona holds it, as on the page; with `release` (the owner confirmed it on the
	 * plugin's page) each persona holding it through bots.mcp loses it first, and only a hold Admin keeps still refuses.
	 */
	undefine(name: string, opts?: { release?: boolean }): Promise<PluginAppAnswer>;
	/** Replaces the `secret` slot of one of its apps. */
	setSecret(name: string, value: string): Promise<PluginAppAnswer>;
};

/** One secret of the plugin's own (an API key), kept where the house keeps app secrets (the Keychain on a Mac), under the plugin's name. */
export type PluginSecret = {
	get(): Promise<string | undefined>;
	set(value: string): Promise<void>;
	/** Whether there was one. */
	delete(): Promise<boolean>;
};

/** What `start` gets: the tools' env, the plugin's parsed config, and read access to the house with one write, `relay`. */
export type ServiceEnv = PluginEnv & {
	/** For a plugin that declares `apps: true`: its apps and its own secret. Absent for any other. */
	readonly apps?: PluginApps;
	readonly secret?: PluginSecret;
	/** What `config.parse` returned, or undefined when bots.yaml has no such key. */
	readonly config: unknown;
	/** The port the page is served on. */
	readonly port: number;
	subscribe(fn: (e: PluginEvent) => void): () => void;
	/** A message in `box` (a persona's id, or the owner's) by id, waiting or done; undefined when there is none or the id is not one. */
	message(box: string, id: string): PluginMessage | undefined;
	/** The messages waiting in `box`. */
	messages(box: string): PluginMessage[];
	/** A persona's display name, or the id. */
	name(id: string): string;
	/** Why a persona cannot take a request: not one of this house, or its persona.md has an error. Undefined when it can. */
	personaProblem(id: string): "missing" | "broken" | undefined;
	/** Whether text carries the page's bearer token or any 16 characters of it. The core already refuses such a socket frame or route reply; this is for what a plugin sends elsewhere. */
	holdsToken(text: string): boolean;
	/** Writes the request to the persona as a relayed request (kind voice) and wakes it at the owner's priority. A saved secret in it is replaced first. */
	relay(persona: string, request: string, opts: RelayOpts): { ok: true; id: string; thread: string } | { ok: false; error: string };
};

/** A GET or POST to /api/plugins/<plugin>/<path>, after the core checked the bearer token. A POST's body is JSON of at most 64 KB. */
export type PluginRequest = {
	readonly method: "GET" | "POST";
	readonly path: string;
	readonly query: Readonly<Record<string, string>>;
	readonly body?: unknown;
	/** The request came from a browser on the computer bots runs on, by the Apps page's own test: where a secret may be typed. */
	readonly local: boolean;
	/** The Host the page was opened on, one the house allows (127.0.0.1:<port>, or an allowed host such as a Tailscale name): for a link back to it. */
	readonly host: string;
};
/** Sent as JSON with `cache-control: no-store`. Default status 200. */
export type PluginReply = { readonly status?: number; readonly body: unknown };

/** One page's socket, after the core checked its Host, its Origin and a single-use ticket. A text frame arrives parsed as JSON; one that is not JSON is dropped. */
export type PluginSocket = {
	json(m: unknown): void;
	binary(b: Uint8Array): void;
	close(code?: number, reason?: string): void;
	onJson(fn: (m: unknown) => void): void;
	onBinary(fn: (b: Uint8Array) => void): void;
	onClose(fn: () => void): void;
};

export type PluginService = {
	/** Whether the sidebar shows the plugin's pages now. Default true. */
	nav?(): boolean;
	/** Answers /api/plugins/<plugin>/<path>. Absent: every such route is 404. */
	route?(req: PluginRequest): PluginReply | Promise<PluginReply>;
	/** A WebSocket for the plugin's pages: POST /api/plugins/<plugin>/socket/ticket, then a socket to /api/plugins/<plugin>/socket with the ticket. */
	socket?: { /** The largest frame in bytes, at most 1 MB. */ readonly maxPayload?: number; accept(s: PluginSocket): void };
	/** At shutdown: close what it opened. */
	close?(): void;
};

/** A page in the sidebar, at #/plugin/<plugin>/<id>: a module in the plugin's `ui` folder and the stylesheets it needs from there. docs/plugins.md has the module's contract. */
export type PluginPage = {
	readonly id: string;
	readonly label: string;
	readonly module: string;
	readonly styles?: readonly string[];
	/** Where it shows: "sidebar" (the default), or "apps", a section of Settings' Apps tab under its table, for a plugin that adds apps. */
	readonly place?: "sidebar" | "apps";
};

/**
 * One setting of a provider that the Settings page's Model tab draws and writes, a key of a bots.yaml model entry. The core draws it from this
 * description and sends what the owner typed to the provider's `parse`, so a provider gets a form with no page code of its own.
 */
export type ProviderField = {
	/** The key in the model entry: a-z, 0-9 and _, at most 32, never one the core reads (name, kind, id, thinking, context_window, max_tokens, images). */
	readonly key: string;
	readonly label: string;
	/** "text" a line, "url" an address, "file" a file name in ~/.config/bots/ (a key file: the page never takes or shows a key), "choice" one of `choices`. */
	readonly kind: "text" | "url" | "file" | "choice";
	readonly help?: string;
	readonly placeholder?: string;
	/** Must be given. One that is not may be left empty, which removes it from the entry. */
	readonly required?: boolean;
	/** For "choice": [value, words]. */
	readonly choices?: readonly (readonly [string, string])[];
};

/**
 * How the core reaches a model a provider describes. `openai-completions` is the one API built in: an OpenAI-compatible server, `GET <base>/models`
 * for the check and `POST <base>/chat/completions` for runs, with the key as the bearer.
 */
export type ProviderEndpoint = {
	readonly api: "openai-completions";
	/** Ends at /v1 (or the server's root), no user, password, query or fragment. */
	readonly baseUrl: string;
	/** A file name in ~/.config/bots/ that holds the key, read on every call; absent: no key, and the placeholder `none` is sent. */
	readonly keyFile?: string;
	/** pi-ai's OpenAI-compatible flags. */
	readonly compat?: Readonly<Record<string, unknown>>;
	/** The provider name Pi Durable keeps in every conversation. Set once and never changed. */
	readonly label: string;
};

/**
 * A source of models: a bots.yaml model entry whose `kind` is this provider's is parsed by it, drawn on the Model tab from its `fields`, and run
 * through the endpoint it returns. The core parses and checks the keys every model has (name, kind, id, thinking, context_window, max_tokens,
 * images) and owns the budget, the check and the runs; the provider owns only its own keys.
 */
export type PluginProvider = {
	/** What a model entry's `kind` names: a-z, 0-9 and -, at most 32. */
	readonly kind: string;
	/** What the Model tab calls it ("OpenAI-compatible server"). */
	readonly label: string;
	/** One line under the label. */
	readonly line?: string;
	readonly fields: readonly ProviderField[];
	/**
	 * The entry's own keys (everything but the core's) as the endpoint, or a throw whose message is `parsing <file>: <at>.<key> ...`, `at` being
	 * `model` or `models[<i>]`. A key it does not know is an error: the core refuses unknown keys everywhere in bots.yaml.
	 */
	parse(raw: Readonly<Record<string, unknown>>, ctx: { readonly file: string; readonly at: string }): ProviderEndpoint;
	/** The entry's own keys as the Model tab's form fills them in, from what `parse` read (never the key itself). */
	values(endpoint: ProviderEndpoint): Readonly<Record<string, string | null>>;
};

export type Plugin = {
	/** a-z, 0-9 and -, at most 32: how the logs and the plugins command name it. */
	readonly name: string;
	readonly description?: string;
	/** A source of models: bots.yaml model entries of its `kind`. Bundled plugins only for now: the model is resolved before other plugins load. */
	readonly provider?: PluginProvider;
	/** Called once at startup, with this house's env. A throw refuses the whole plugin. */
	tools?(env: PluginEnv): readonly PluginTool[];
	readonly config?: PluginConfig;
	/** Called once the house is running; what it returns answers the plugin's routes and socket. A throw is logged and the plugin has no service. */
	start?(env: ServiceEnv): PluginService | undefined;
	readonly pages?: readonly PluginPage[];
	/** It adds apps to connections.json (ServiceEnv.apps) named `<name>-...`, and may place a page in the Apps tab. Needs `start`. */
	readonly apps?: true;
	/** A folder in the plugin's own folder whose .js and .css files (lower-case names, no subfolders) are served at /ui/plugins/<plugin>/<file>. */
	readonly ui?: string;
};

/** For types only: the loader takes any default export of this shape. A plugin outside this repo writes `const plugin: Plugin = {...}; export default plugin` instead. */
export const definePlugin = (plugin: Plugin): Plugin => plugin;
