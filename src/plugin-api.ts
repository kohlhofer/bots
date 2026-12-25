// The plugin API, and nothing else: the types a plugin is written against and the identity function that types its default export. EXPERIMENTAL:
// any release may change it, and the Pi Durable types it names (ToolRegistration, ToolExecutionApi) and chord's Context are part of it
// while it is. Only type imports here, so a plugin outside this repo that imports from this file types-only needs nothing at runtime.
// The core's helpers a plugin may import are in src/plugin-util.ts; the loader, the installer and the core's own types are in src/plugin.ts;
// docs/plugins.md has the rules.
import type { Context } from "@earendil-works/chord/context";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PluginView } from "./block.ts";

export type { PluginView, Card as ViewCard, CardChild as ViewChild } from "./block.ts";

/**
 * What a call does, as its plugin declares it, defined by what the core does with it. "read": it may run in any run, including scheduled and
 * untrusted ones, because nothing it does needs the owner present (vox is the example: it makes a sound, and that is acceptable unattended). It
 * may still fetch any URL, which can carry data out. "write", or nothing declared: anything else, and it runs only in a `session: fresh` run the
 * owner alone started that has read nothing from outside. Bots cannot check a declaration.
 */
export type Effect = "read" | "write";

/**
 * The version of this API. A plugin may say which it needs (`Plugin.api`); one that needs a newer one than this bots has is refused with a
 * sentence instead of failing on a missing hook. 1: tools, config, start, pages, apps, providers. 2: opt-ins, house hooks, plugin messages,
 * the run's messages and hop, page routes, badges and events. 3: config.settings, a setting's fields on the Settings page. 4: HouseHooks.recall,
 * a ranking of recall's documents by meaning. 5: PluginService.open, a route the plugin authenticates itself, and RelayOpts.agent. 6: a page's
 * place "settings", a Settings tab of its own. 7: config.place "model" and the setting kinds "server", "key_file" and "model", for a key that
 * names a model of its own on an OpenAI-compatible server (a voice model, an embedding model). 8: HouseEnv.runs, the house's run records, and
 * PluginPersona.schedules, the cron expressions a persona runs on. 9: declarative pages, a page drawn by the core from a view the plugin's
 * service answers (PluginPage.query, PluginService.views and actions), with no code of the plugin's in the page. 10: the page SDK, a page
 * module that imports /ui/app/sdk-v1.js and default-exports a React component (`sdk = 1`), drawn with the page's own React and cache.
 * 11: PluginPersona.paused, the owner's pause. 12: ServiceEnv.personas, every persona with its name and the face the page draws for it, for a service that shows the house elsewhere.
 * 13: what a day in the house made and what waits on the owner: PluginRunRecord.summary, build and browsed, PluginPersona.capped and muted, HouseEnv.waiting
 * and HouseEnv.reports, and the HouseHooks.report that answers it. 14: src/plugin-util.ts, the core's helpers a plugin of this repo imports.
 * 15: Panel in the page SDK. 16: Plugin.headers, a header its messages carried before they were a plugin's, read as its plugin message.
 * 17: PluginTool.ask, a write tool whose call the core puts on an approval card where it would refuse it.
 * 18: SDK navigation slots and the readJson, quarantine and isObj helpers.
 * 19: Plugin.secret, one secret of the plugin's own without adding apps; RelayOpts.channel, a request that came in through a channel the owner paired
 * (a messenger) instead of an agent's; RelayOpts.id, a relay written once by the plugin's own id; PluginService.ownerDevice, routes the core answers only for the
 * owner's own device, PluginRequest.device, PluginService.access, who a plugin let in, for Settings, Devices, and PluginAsk.target, what a card's call acts on, checked again at the approval.
 * `failure` in HouseHooks.runEnded: why a run failed (src/failure.ts).
 * Reply in a declarative view, a line the owner types that goes to an action as ActionRequest.text.
 */
export const PLUGIN_API = 19;

/** The run a call is in: its id, its deadline, the ids of the messages it holds, and its hop (how many hands the work passed through). */
export type PluginRun = { readonly id: string; readonly deadline: number; readonly messages: readonly string[]; readonly hop: number };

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
	/** Its results carry text a third party wrote (a web page, a mail, a feed). Undeclared: true. It marks the run, which stops later writes there; a tainted run of a persona that holds a gated tool (a `write` tool, a gated MCP tool or a connection write) also saves nothing to memory, skills or schedules itself (a note, a skill or a schedule change waits for the owner's Keep); for a persona that holds none, only a browsed run stops saves. */
	readonly taints?: boolean;
	/** Why it cannot run on this computer now (a program that is not installed), or undefined. It still is offered to a persona that holds it. */
	available?(): string | undefined;
	/** A worker may be given it in bots.workers.tools. Default false; a tool whose effect is write never can be. */
	readonly workers?: boolean;
	/** The shortest bots.timeout its calls need, in ms; Admin's catalogue and the Setup page say so. */
	readonly minTimeoutMs?: number;
	/** One static sentence the Admin card and the Setup switch add before the tool is turned on, after the ones the core says from the declarations. */
	readonly warning?: string;
	/**
	 * API 17, for a write tool only: where the core would refuse a call (a run the owner did not start alone, a continuous session, or one that read
	 * outside text), it makes an approval card instead, and the owner's Run it makes exactly that call once, through `run`, outside any run; the
	 * persona hears the outcome as a message. A run that is free to write calls `execute` as before.
	 */
	readonly ask?: PluginAsk;
};

/** How a write tool's call is put to the owner (PluginTool.ask). */
export type PluginAsk = {
	/** One plain line the card shows above the arguments: what the call will do, in the owner's terms (where it goes, what it sends). Read when the card is made; a throw shows that it could not be said. */
	show(args: Record<string, unknown>): string | Promise<string>;
	/**
	 * What the call would act on, as one short text that is the same only while it is the same thing (API 19): read when the card is made, before
	 * `show`, and again at the approval. Another answer, or a throw at either, ends the card as stale and nothing runs.
	 */
	target?(args: Record<string, unknown>): string | Promise<string>;
	/** Makes the approved call, once. A throw, or isError, is a failed call; the owner hears of a failure, the persona of every outcome. */
	run(args: Record<string, unknown>, signal: AbortSignal): Promise<{ readonly text: string; readonly isError?: boolean }>;
};

/**
 * A top-level bots.yaml key the plugin owns. The core refuses a key that neither it nor a loaded plugin claims, as it always refused an unknown key,
 * and refuses a plugin that claims a core key or one another plugin claimed first. `parse` is called at start, and when the Settings page checks a
 * change, with the key's value; a throw stops the start with its message, as a bad core key does. What it returns is `ServiceEnv.config`.
 */
export type PluginConfig = {
	/** a-z, 0-9 and _, at most 32, starting with a letter. */
	readonly key: string;
	/** The fields of the key the Settings page shows and changes, on the General tab under the plugin's name (API 3). The rest of the key stays by hand. */
	readonly settings?: readonly PluginSetting[];
	/**
	 * Where the settings are drawn: "general" (the default), or "model", the Model tab after the house's model, for a key that names a model of its own
	 * (API 7). A plugin bundled with bots whose key is absent is offered there too, off, so filling in its required fields turns it on.
	 */
	readonly place?: "general" | "model";
	parse(raw: unknown, ctx: { readonly file: string; /** The house's model block, for a setting that defaults to the model's server. */ readonly model?: { readonly id: string; readonly baseUrl: string; readonly keyFile?: string } }): unknown;
};

/**
 * One field of a plugin's bots.yaml key the Settings page writes. The page checks the kind, then stages the change through the same checks a start
 * makes, the plugin's own `parse` among them, so a value `parse` refuses is refused on the page with its sentence. Empty removes the line.
 */
export type PluginSetting = {
	/** Absent: the key's own value (`tasks_daily: 30`). A name: one key inside the key's mapping (`voice: {persona: ops}` is `at: "persona"`). a-z, 0-9 and _. */
	readonly at?: string;
	/** One plain line, at most 40 characters. */
	readonly label: string;
	/**
	 * "int" a whole number (at least `min`), "duration" a length such as 15m or 2h, "text" one line, "yesno" a switch, "choice" one of `choices`,
	 * "persona" one of the house's personas (its id). API 7: "server" an OpenAI-compatible server's address ending at /v1 (empty: the house model's),
	 * "key_file" a file name in ~/.config/bots/ that holds that server's key (the page saves a pasted key into it), "model" a model id the page can
	 * list from the plugin's "server" field (or the house model's server) with its "key_file".
	 */
	readonly kind: "int" | "duration" | "text" | "yesno" | "choice" | "persona" | "server" | "key_file" | "model";
	/** One plain line, at most 200 characters. */
	readonly help?: string;
	/** For "int": the least it may be; absent, 0. */
	readonly min?: number;
	/** For "choice": [value, words]. */
	readonly choices?: readonly (readonly [string, string])[];
	/** What it is when bots.yaml leaves it out, as the page shows it. */
	readonly default?: string | number | boolean;
	/** It may not be left out: the page offers no way to remove it. */
	readonly required?: boolean;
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
export type RelayOpts = {
	readonly session: string;
	readonly thread?: string;
	/** A reply this session delivered earlier came from a run that read outside text. */
	readonly tainted?: boolean;
	/** ... or browsed. */
	readonly browsed?: boolean;
	/**
	 * An agent passed the request on in writing (API 5), not a voice model from speech: its name as the owner gave it (letters and digits first,
	 * at most 40 characters). The persona is told who passed it on and that it is not the owner's words; the request keeps its lines, up to 16,000 characters.
	 */
	readonly agent?: string;
	/**
	 * API 19, with `agent`: `agent` is the name of a channel the owner paired (Telegram), not of an agent. The persona, the cards and the notices say
	 * the request came in through it, from the paired account, and that this does not make it the owner's words. Trust is an agent's: none.
	 */
	readonly channel?: boolean;
	/**
	 * API 19: the message's id, a ULID (`env.ulid()`) the plugin wrote down before it asked. A relay of an id the persona already has writes nothing
	 * and answers with that message, so a request sent again after a crash is asked once.
	 */
	readonly id?: string;
};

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
	/** For a plugin that declares `apps: true`: its apps. Absent for any other. */
	readonly apps?: PluginApps;
	/** For a plugin that declares `apps: true` or `secret: true` (API 19): its own secret. Absent for any other. */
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
	/** Every persona of the house (API 11): its id, its display name and its face as the page draws it (faceOf in web/lib/status.ts). */
	personas(): Promise<readonly PluginPersonaState[]>;
	/** Whether text carries the page's bearer token or any 16 characters of it. The core already refuses such a socket frame or route reply; this is for what a plugin sends elsewhere. */
	holdsToken(text: string): boolean;
	/** Writes the request to the persona as a relayed request (kind voice; with `agent`, kind relay) and wakes it at the owner's priority. A saved secret in it is replaced first. */
	relay(persona: string, request: string, opts: RelayOpts): { ok: true; id: string; thread: string } | { ok: false; error: string };
};

/**
 * A persona as the page's sidebar shows it: `failed` its persona.md has an error, `waiting` a card waits on the owner, `working` a run is going,
 * `unread` it wrote to the owner and he has not read it, `asleep` it is paused, else `idle`; the first that holds wins.
 */
export type PluginPersonaState = { readonly id: string; readonly name: string; readonly face: "failed" | "waiting" | "working" | "unread" | "asleep" | "idle" };

/** A GET or POST to /api/plugins/<plugin>/<path>, after the core checked the bearer token. A POST's body is JSON of at most 64 KB. */
export type PluginRequest = {
	readonly method: "GET" | "POST";
	readonly path: string;
	readonly query: Readonly<Record<string, string>>;
	readonly body?: unknown;
	/** The request came from the owner's own device (a browser on the computer bots runs on, or one on its tailnet through Tailscale Serve), by the Apps page's own test: where a secret may be typed. */
	readonly local: boolean;
	/** The Host the page was opened on, one the house allows (127.0.0.1:<port>, or an allowed host such as a Tailscale name): for a link back to it. */
	readonly host: string;
	/** The id of the device whose token the request carried (API 19); absent for this computer's own token. What `PluginAccess.by` takes. */
	readonly device?: string;
};

/** Someone a plugin let in with a token of its own (API 19): a row of Settings, Devices. */
export type PluginAccess = {
	/** Letters, digits, `-` and `_`, at most 64. */
	readonly id: string;
	readonly name: string;
	/** What it is, one word the page shows: "agent". */
	readonly kind: string;
	/** ISO time. */
	readonly added: string;
	readonly last_used?: string | null;
	/** The device that let it in (`PluginRequest.device`), null for this computer's token, absent when it is not known. */
	readonly by?: string | null;
	/** Sign out everywhere leaves it in, and says so: for a thing that would have to be set up by hand again. Default false. */
	readonly stays?: boolean;
};
/** Sent as JSON with `cache-control: no-store`. Default status 200. */
export type PluginReply = { readonly status?: number; readonly body: unknown };

/**
 * Where a declarative page is drawn (API 9): the persona of the chat a section is in (null elsewhere), the rest of the page's address after it
 * (`["t1"]` on `#/board/t1`), and the request's `local` and `host` as a route has them.
 */
export type ViewRequest = { readonly persona: string | null; readonly path: readonly string[]; readonly local: boolean; readonly host: string };
/** A Button pressed on a declarative page, or a Reply sent (API 19): where it was, the plain arguments the view gave it, and what the owner typed into the Reply. */
export type ActionRequest = ViewRequest & { readonly args: Readonly<Record<string, string | number | boolean>>; readonly text?: string };
/** What an action answers: done (with a short line the page shows), or a refusal in one sentence. The page reads its views again either way. */
export type ActionReply = { readonly ok: true; readonly notice?: string } | { readonly ok: false; readonly error: string };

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
	/**
	 * Which requests the core answers with a 403 and a sentence unless they come from the owner's own device (`local`), before the plugin hears of
	 * them (API 19): `true` for every POST (routes, actions and the socket's ticket), or a list of `"POST clients"`, `"GET poll"`, with `*` for one
	 * part of the path. For what lets someone in, spends or changes something at a provider, or stores a secret.
	 */
	readonly ownerDevice?: true | readonly string[];
	/**
	 * Who this plugin let in with a token of its own (API 19). Settings, Devices lists them beside the browsers. The core calls `revoke` for one the
	 * owner removes there, for those a removed device let in, and for all but the ones that `stay` at Sign out everywhere; it takes effect at that
	 * one's next request. False: there is none of that id.
	 */
	readonly access?: { list(): readonly PluginAccess[]; revoke(id: string): boolean };
	/** A WebSocket for the plugin's pages: POST /api/plugins/<plugin>/socket/ticket, then a socket to /api/plugins/<plugin>/socket with the ticket. */
	socket?: { /** The largest frame in bytes, at most 1 MB. */ readonly maxPayload?: number; accept(s: PluginSocket): void };
	/**
	 * Answers any method at /plugins/<plugin>/<path> (API 5), for another program rather than the page: the bearer token does not guard it, and the
	 * plugin checks who is asking itself. The core has checked the Host (one the house allows), refused a request that carries an Origin (a web
	 * page's), and read a POST's body as JSON of at most 1 MB (`body`; a body that is not JSON is refused before this). The plugin writes the
	 * whole response to `res`; a throw before it did is a 500. Nothing the plugin writes is checked for the bearer token: use holdsToken.
	 */
	open?(req: IncomingMessage, res: ServerResponse, ctx: { readonly path: string; readonly body?: unknown }): void | Promise<void>;
	/**
	 * The views of its declarative pages (API 9), by the name a page's `query` gives: each answers what the page shows now, a Card of the house's
	 * components (`PluginView`), or null for nothing (a section then takes no room). Read only: a view changes nothing. The core checks the answer
	 * against the plugin catalog (`checkPluginView` in src/block.ts) and draws it; an answer it refuses is shown as the page's error, named.
	 * The page reads a view again when it is opened and on each of the plugin's own events (`HouseEnv.emit`).
	 */
	views?: Readonly<Record<string, (req: ViewRequest) => PluginView | Promise<PluginView>>>;
	/** What a view's Button (API 9) or Reply (API 19) runs, by the `action` it names: POST /api/plugins/<plugin>/actions/<name>, after the bearer token. */
	actions?: Readonly<Record<string, (req: ActionRequest) => ActionReply | Promise<ActionReply>>>;
	/** At shutdown: close what it opened. */
	close?(): void;
};

/**
 * A page in the sidebar, at #/plugin/<plugin>/<id>. Either declarative (API 9): `query` names one of the service's `views`, which the core draws
 * with its own components; or a module in the plugin's `ui` folder and the stylesheets it needs from there. docs/plugins.md has both contracts.
 */
export type PluginPage = {
	readonly id: string;
	readonly label: string;
	/** The view the core draws the page from (API 9): a key of the service's `views`. A page has this or a module, not both. */
	readonly query?: string;
	readonly module?: string;
	readonly styles?: readonly string[];
	/**
	 * Where it shows: "sidebar" (the default); "apps", a section of Settings' Apps tab under its table, for a plugin that adds apps; "home", a
	 * section of Home after what needs you; "chat", a section of each persona's chat above the thread, with `ctx.persona` (API 3); "settings", a
	 * Settings tab of its own before System, for a plugin's own settings (API 6). A section is drawn under the page's label only when its view
	 * returns something, and has no address, alias or icon of its own; a Settings tab has no alias or icon either.
	 */
	readonly place?: "sidebar" | "apps" | "home" | "chat" | "settings" | "navigation";
	/** A short address of its own, `#/<alias>[/...]`, that opens the page with the rest of the path: for a page that was the core's (the Board's #/board). Never one of the page's own views. */
	readonly alias?: string;
	/** The sidebar's icon for it: one of the page's own icon names (board, page, ...; web/shell/icons.ts). Default page. */
	readonly icon?: string;
};

/**
 * One setting of a provider that the Settings page's Model tab draws and writes, a key of a bots.yaml model entry. The core draws it from this
 * description and sends what the owner typed to the provider's `parse`, so a provider gets a form with no page code of its own.
 */
export type ProviderField = {
	/** The key in the model entry: a-z, 0-9 and _, at most 32, never one the core reads (name, kind, id, thinking, chat_thinking, context_window, max_tokens, images). */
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
 * How the core reaches a model a provider describes. `openai-completions` is an OpenAI-compatible server: `GET <base>/models` for the check and
 * `POST <base>/chat/completions` for runs, with the key as the bearer. A provider that names a `catalog` is a hosted provider bots knows by name
 * (src/catalog.ts): the model comes from pi-ai's catalog and the request goes through pi-ai's provider for it, with its own API.
 */
export type ProviderEndpoint = {
	readonly api: "openai-completions" | "anthropic-messages" | "openai-responses";
	/** Ends at /v1 (or the server's root), no user, password, query or fragment. */
	readonly baseUrl: string;
	/** A file name in ~/.config/bots/ that holds the key, read on every call; absent: no key, and the placeholder `none` is sent. */
	readonly keyFile?: string;
	/** pi-ai's OpenAI-compatible flags. */
	readonly compat?: Readonly<Record<string, unknown>>;
	/** The provider name Pi Durable keeps in every conversation. Set once and never changed. A catalog provider's is the catalog's id. */
	readonly label: string;
	/** The pi-ai catalog the model is looked up in (src/catalog.ts): "anthropic" or "openai". Bundled providers only. */
	readonly catalog?: "anthropic" | "openai";
	/** The key is a sign-in the owner made on the Settings page (Sign in with ChatGPT), kept in ~/.config/bots/signin-<kind>.json, not a key file. */
	readonly signIn?: boolean;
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
	/** The pi-ai catalog its models come from: the Model tab offers the catalog's models instead of asking a server, and needs no address. */
	readonly catalog?: "anthropic" | "openai";
	/** It takes a sign-in instead of a key: the Model tab draws a Sign in button for it, with these words. */
	readonly signIn?: { readonly button: string; readonly line: string };
	/**
	 * The entry's own keys (everything but the core's) as the endpoint, or a throw whose message is `parsing <file>: <at>.<key> ...`, `at` being
	 * `model` or `models[<i>]`. A key it does not know is an error: the core refuses unknown keys everywhere in bots.yaml.
	 */
	parse(raw: Readonly<Record<string, unknown>>, ctx: { readonly file: string; readonly at: string }): ProviderEndpoint;
	/** The entry's own keys as the Model tab's form fills them in, from what `parse` read (never the key itself). */
	values(endpoint: ProviderEndpoint): Readonly<Record<string, string | null>>;
};

/**
 * One name in `bots.tools` that gives several of the plugin's tools, as `tasks` gives the eight task tools: the Setup page shows one switch for it,
 * and its tools cannot be named alone. Each tool it lists keeps its own declarations (effect, taints, guide line).
 */
export type PluginOptIn = {
	/** What `bots.tools` names: the rules of a tool name, never a tool's or a core opt-in's. */
	readonly name: string;
	/** The Setup page's name for it, at most 40 characters, and one line of what it does. */
	readonly label: string;
	readonly line: string;
	/** The house guide's line for the group, above its tools' own lines. */
	readonly guide: string;
	/** Names of this plugin's tools (from tools()) that naming it gives. */
	readonly tools: readonly string[];
	/** One static sentence the Setup switch adds before it is turned on. */
	readonly warning?: string;
};

/** A persona as a plugin's house hooks see it. */
export type PluginPersona = {
	readonly id: string;
	readonly name: string;
	readonly tools: readonly string[];
	/** Its persona.md has an error: it is there, and its messages wait. */
	readonly broken: boolean;
	readonly admin: boolean;
	/** The cron expressions it runs on: persona.md's `bots.schedule` and its own schedule.json's repeating entries (API 8). */
	readonly schedules: readonly string[];
	/** The owner paused it, alone or with the whole house (API 11): nothing of it starts and its messages wait until the owner resumes it. Absent before API 11. */
	readonly paused?: boolean;
	/** A spend cap holds its work back now (API 13): its own day's, or the house's day or month. The owner's own messages still run. Absent before API 13. */
	readonly capped?: boolean;
	/** The failure mute holds it (API 13): 5 of its runs failed within an hour, so its unattended work waits until the owner unmutes it. The owner's own messages still run. Absent before API 13. */
	readonly muted?: boolean;
};

/** One run as its record says (API 8): what started it and how it ended. Read only; a persona's own records are runs/YYYY-MM-DD/<id>.json. */
export type PluginRunRecord = {
	readonly id: string;
	/** The persona, or for a worker's run its parent. */
	readonly persona: string;
	readonly worker: boolean;
	/** Why it ran: `cron` (a schedule), `message`, the owner's id, `manual`, `upkeep`, `reflect`, `continue`, `worker`, `build`. */
	readonly triggers: readonly string[];
	readonly status: "running" | "succeeded" | "failed" | "timeout" | "interrupted" | "stopped";
	/** ISO time. */
	readonly started: string;
	readonly outcome: string | null;
	/** How many times its conversation was summarized in it. */
	readonly compactions: number;
	/** Its context filled up and its tools were stopped. */
	readonly contextStopped: boolean;
	/** The run's last answer, at most 2 KB, or null (API 13). The persona's words: page-influenced when `browsed`. Absent before API 13. */
	readonly summary?: string | null;
	/** It opened a web page (API 13). */
	readonly browsed?: boolean;
	/** A build's run (API 13): the persona that asked for it, its title, and its pull request once one is open. Its `persona` is `build:<id>`. */
	readonly build?: { readonly persona: string; readonly title: string; readonly pr: string | null };
};

/** Something that waits on the owner's answer on the Approvals page (API 13): a card, a held note, a run to continue. */
export type PluginWaiting = {
	readonly id: string;
	/** `note` for a held note, `limit` for a run to continue or an hourly limit, else the card's kind (`mcp`, `script`, `browser`, `proposal`, ...). */
	readonly kind: string;
	readonly persona: string;
};

/** One line a plugin gives a summary of the house to the owner (API 13): what a persona did with the plugin's work, or what of it waits on him. */
export type PluginReport = {
	readonly persona: string;
	/** One sentence, plain text. */
	readonly text: string;
	/** Where the page shows it: an address in the page (`#/board/<id>`). */
	readonly href?: string;
	/** It waits on the owner (a question to answer, a review), not work done. */
	readonly needs?: boolean;
};

/** A message a plugin writes: always from bots, of one of the kinds it declared (or `notice`, to the owner only). */
export type PluginMail = {
	/**
	 * Writes the message into `to`'s inbox (a persona's, or the owner's), once by its id: a second send of the same id does nothing, which is what
	 * makes a send after a crash safe. `data` is the plugin's own (JSON, at most 4 KB), read back on the message. `authors` are whose words the body
	 * carries (persona ids or the owner's): a card the run makes names them, never bots. `owner` marks work the owner asked for: it runs at the owner's
	 * priority and outside the hourly rate, and is no more trusted. A persona that is gone, or an id that is not a token, is refused with a throw.
	 */
	send(m: { readonly id: string; readonly to: string; readonly kind: string; readonly thread: string; readonly hop: number; readonly body: string; readonly data?: Readonly<Record<string, unknown>>; readonly authors?: readonly string[]; readonly owner?: boolean }): void;
	/** Whether a message of that id is in the box, waiting or done. */
	exists(box: string, id: string): boolean;
	/** Whether it waits in the box's inbox, not yet taken by a run. */
	waiting(box: string, id: string): boolean;
};

/** A message the house hooks are asked about: one the plugin wrote, as it reads back. */
export type PluginOwnMessage = PluginMessage & { readonly hop: number; readonly data?: Readonly<Record<string, unknown>>; readonly authors?: readonly string[] };

/**
 * A header a plugin's messages carried before the feature was a plugin's (API 16): a message of one of its kinds with this header and no
 * `plugin` is read as the plugin's message, with the `data` and `authors` `read` gives. Nothing on disk is rewritten.
 */
export type PluginHeader = {
	/** The header's name in the message's front matter: a-z, 0-9 and _, never one the core reads. */
	readonly name: string;
	/**
	 * The header's value and the message's kind (one of the plugin's) as its plugin message's `data` (at most 4 KB) and `authors` (whose words
	 * the body carries), or undefined to read the message as it is. Pure and quick: it runs on every read of the message, while the plugin is
	 * off too for a plugin that comes with bots. A throw, or authors that are not ids, reads the message as it is.
	 */
	read(value: unknown, kind: string): { readonly data: Readonly<Record<string, unknown>>; readonly authors?: readonly string[] } | undefined;
};

/** What `house(env)` gets: the tools' env, the plugin's parsed config, the personas, the house's limits, its own data folder, its mail and its events. */
export type HouseEnv = PluginEnv & {
	readonly config: unknown;
	/** The house's message hop limit (`hop_limit`): a chain of work longer than this goes to the owner instead. */
	readonly hopLimit: number;
	/** `<house>/runs/<plugin>`: the plugin's own files, made when missing. A persona cannot write there. */
	readonly dataDir: string;
	personas(): readonly PluginPersona[];
	/** The records of runs that started at or after `since` (epoch ms), oldest first, at most the last 60 days (API 8). */
	runs(since: number): readonly PluginRunRecord[];
	/** What waits on the owner on the Approvals page now, oldest kinds first as the page lists them (API 13). */
	waiting(): readonly PluginWaiting[];
	/** What every other plugin's `report` hook says of the time from `since` on (API 13); a hook that throws is left out. */
	reports(since: number): readonly PluginReport[];
	readonly mail: PluginMail;
	/** Tells the page something changed: an event `<plugin>.<type>` on the page's stream, which the plugin's pages get (`event(ctx, e)`). */
	emit(type: string, data?: unknown): void;
};

/**
 * Hooks into the house's own loop, for a plugin whose work runs as messages (tasks). All synchronous: each runs inside the core's crash-safe
 * order and must finish its writes before it returns. A throw is logged and the house goes on.
 */
export type HouseHooks = {
	/** Each sweep, before the inboxes are read, so a message sent now is seen in this sweep. `isRunning(persona)`: a run of that persona is live. */
	sweep?(ctx: { isRunning(persona: string): boolean }): void;
	/** For a message of one of its kinds about to start a run: false when the plugin has moved on from it (cancelled, answered). It goes to done/ without a run. */
	current?(m: PluginOwnMessage): boolean;
	/**
	 * A run ended, with the ids of the messages it held: act only on ids you wrote. Called before the run's record is final, and again for the same
	 * run after a crash between the two, so it must find its own earlier write and do nothing twice. `status` is succeeded, failed, timeout or stopped.
	 * `failure` (API 19), for a run that did not succeed: `infra` the model's server or the network failed it, so it says nothing of the work;
	 * `conversation` its conversation was turned down; `persona` it did not do the work.
	 */
	runEnded?(run: { readonly persona: string; readonly messages: readonly string[]; readonly status: string; readonly failure?: "infra" | "conversation" | "persona" }): void;
	/** A run whose messages the plugin retries itself: why, in one sentence. The run gets no Continue card, and Retry answers with this. */
	retries?(messages: readonly string[]): string | undefined;
	/** The words above one of its messages in the run's input: what it is and how to end it. The body follows, quoted, as another author's words. */
	frame?(m: PluginOwnMessage): string | undefined;
	/** The number the plugin's sidebar page shows (things waiting for the owner), by page id. */
	badge?(page: string): number;
	/**
	 * What the plugin's own work came to from `since` (epoch ms) on, a line per thing, for a summary to the owner such as the daily digest
	 * (API 13): a task finished, a question waiting. Read only, and quick: it is asked inside the sweep.
	 */
	report?(since: number): readonly PluginReport[];
	/** Whether an id (a ulid a persona may write in its memory) names open work the plugin holds: a memory rewrite that drops a line naming it keeps the line. */
	holds?(id: string): boolean;
	/** Why a persona may not lose one of the plugin's opt-ins now (it holds open work), or undefined. Asked before the Setup switch turns it off. */
	release?(optIn: string, persona: string): string | undefined;
	/**
	 * A second ranking for recall, by meaning (API 4): the first plugin that gives one is used. The core keeps every document and who may see it;
	 * the plugin gets texts by key (a hash of the text) and never who wrote them or who may read them. `sync` is told what came and went, at start
	 * every text, and must return at once (index in the background). `search` answers with keys, best first, at most `limit`, only ones `allow`
	 * says yes to; recall merges them with its word search and answers with the word search alone when it throws or takes over 8 seconds.
	 */
	recall?: {
		sync(added: readonly { readonly key: string; readonly text: string }[], removed: readonly string[]): void;
		search(query: string, limit: number, allow: (key: string) => boolean): Promise<readonly { readonly key: string; readonly score: number }[]>;
	};
};

export type Plugin = {
	/** a-z, 0-9 and -, at most 32: how the logs and the plugins command name it. */
	readonly name: string;
	readonly description?: string;
	/** The PLUGIN_API version it needs; absent: 1. */
	readonly api?: number;
	/** Names in `bots.tools` that each give several of its tools. */
	readonly optIns?: readonly PluginOptIn[];
	/** Message kinds it writes (a-z, 0-9 and -): never the core's, never another plugin's. Needed for house(). */
	readonly kinds?: readonly string[];
	/** Called once when the house opens, before crash recovery and the first sweep: what it returns hooks the plugin into the house's loop. */
	house?(env: HouseEnv): HouseHooks | undefined;
	/** Old headers it reads as its messages (API 16). Needs `kinds`. */
	readonly headers?: readonly PluginHeader[];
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
	/** It keeps one secret of its own (a service's token) in the house's store: ServiceEnv.secret (API 19). Needs `start`, and a name of at most 25 characters. A plugin with `apps` has one already. */
	readonly secret?: true;
	/** A folder in the plugin's own folder whose .js and .css files (lower-case names, no subfolders) are served at /ui/plugins/<plugin>/<file>. */
	readonly ui?: string;
};

/** For types only: the loader takes any default export of this shape. A plugin outside this repo writes `const plugin: Plugin = {...}; export default plugin` instead. */
export const definePlugin = (plugin: Plugin): Plugin => plugin;
