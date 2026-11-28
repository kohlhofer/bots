# Plugins

**Experimental: any release may change this API.**

A plugin is trusted code you install. It adds tools to your house and declares what each one does, and it may also own a bots.yaml key, run a service with routes and a socket, add pages to the web page, and (in this repo) provide models. Bots decides which persona gets a tool and enforces what the plugin declared. A plugin runs in the bots process as you, with your files and your Keychain; nothing here is a sandbox. Install only code you have read.

The types are in `src/plugin-api.ts`, which has nothing but types and one identity function; the loader in `src/plugin.ts` is not API. `plugins/moon/index.ts` is a complete example you can copy (one tool, no program, no network), `plugins/local-tools` is the owner's own six tools, `plugins/voice` is [Voice](voice.md), a plugin with no tools: a bots.yaml key, a service, a socket and a page, and `plugins/openai` is the model provider every house has. Both import core helpers, so neither is a template. While the API is experimental, Pi Durable's tool types (`ToolRegistration`, `ToolExecutionApi`) and chord's `Context` are part of it: a change to them in a Pi Durable release is a change to this API.

## Install one

In bots.yaml:

```yaml
plugins:
  - ~/code/my-plugin
  - ./plugins/another
```

Each entry is a folder (or one `.ts`, `.js` or `.mjs` file) given as an absolute path, `~/path`, or `./path` and `../path` from the house. There are no package names: a plugin is a folder on this computer.

- A folder is loaded from its `index.ts`, else `index.js`. Node strips types from a `.ts` file, so there is no build step.
- Inside the house only `<house>/plugins/` is accepted. A persona can write elsewhere in the house, and a folder it can write is code it could plant.
- A folder that overlaps any persona's `bots.shell.write`, in either direction, is refused before it is imported. The folders of loaded plugins are also places no shell may read or write, so a later shell grant over one is refused. A folder that holds the house is refused, and so is one whose `index.ts` is a link into a place a persona's shell can write; the folder such a link leads to is protected too. Only the plugin's own folder is protected: a file it imports from elsewhere (`../shared/x.ts`, a linked subfolder) is not checked, so keep a plugin's code in its folder.
- `plugins_off:` names installed plugins that are off: a folder there is not loaded even when `plugins:` lists it or its key would load a bundled one, and its entry and its block stay. The Settings page's switch writes it ([Settings Page](settings-page.md)). While any plugin is off, a key nothing loaded claims is let be, since bots does not run an off plugin's code to ask whether the key is its.
- Plugins load once, at start. A plugin that fails to import or is refused stops the start with the reason, as an unknown bots.yaml key does, so a deploy rolls back instead of a persona quietly losing a tool. A plugin outside this repo gets 30 seconds to import. A slow module is reported failed and keeps running; nothing can cancel an import.
- Check without starting anything: `node src/cli.ts plugins`. It imports each listed plugin, which runs its code as you (its first line says so), and lists each plugin and tool with what it declares (whether the effect was declared or left to the default, the `warning`, the timeout it needs), and the personas that name a tool no plugin gives. It exits 1 when a plugin does not load, a tool is left out for its name or a persona names a missing tool. `node src/cli.ts plugins <folder>` loads that one folder, listed or not, so you can look before you list it. The Settings page (`#/settings`) lists what is loaded, with whether each tool works on this computer now and which personas use it ([Settings Page](settings-page.md)).

A persona holds a plugin's tool by naming it in `bots.tools`, through its Setup page or an approved Admin card. A plugin cannot grant a tool to a persona.

## Write one

A plugin outside this repo loads from anywhere because it imports nothing at runtime: Node resolves a bare name such as `@earendil-works/pi-durable` from the importing file, so a plugin folder with no `node_modules` cannot import it. The one import is a type, which Node erases. `parameters` is plain JSON Schema and a result comes from `env.text`.

```ts
import type { Plugin } from "bots-plugin";

const plugin: Plugin = {
	name: "hello",
	tools: (env) => [
		{
			tool: {
				name: "hello_say",
				description: "Says hello.",
				parameters: { type: "object", properties: { who: { type: "string" } }, required: ["who"] },
				replay: "safe",
				execute: async ({ who }: { who: string }) => env.text(`Hello, ${who}.`),
			},
			guide: "hello_say(who): says hello.",
			label: "Hello",
			line: "Says hello",
			effect: "read",
			taints: false,
		},
	],
};

export default plugin;
```

`plugins/moon/index.ts` is this form, running. Its type import is a relative path into the checkout; yours is the bare name `bots-plugin`, which only the type checker reads. To check types outside the repo, give the plugin folder a `package.json` with `{"type": "module"}` and a `tsconfig.json`:

```json
{
	"compilerOptions": {
		"target": "es2024",
		"module": "nodenext",
		"moduleResolution": "nodenext",
		"allowImportingTsExtensions": true,
		"erasableSyntaxOnly": true,
		"verbatimModuleSyntax": true,
		"noEmit": true,
		"strict": true,
		"skipLibCheck": true,
		"paths": { "bots-plugin": ["/path/to/bots-pi/src/plugin-api.ts"] }
	}
}
```

`erasableSyntaxOnly` and `verbatimModuleSyntax` keep you to what Node can strip, and `target` is `es2024` because the core types use `toWellFormed`. The `"type": "module"` field is for the type check only: Node 24 loads a plugin without it, and `tsc` reports TS1295 without it under `verbatimModuleSyntax`.

`tools(env)` is called once at start with this house's `env`: `owner`, `host` (`{os: "darwin" | "linux" | "other", arch}`, for a tool that behaves or says differently per computer; read it, never `process.platform`, so a test can give another), `work`, `confine(rel)`, `readFile(rel, max?)`, `writeFile(rel, data)`, `stat(rel)`, `caller(api, context)`, `image(abs)`, `ulid()`, `now()`, `log(line)` and `text(s)`. Nothing else of the core is API. `confine` is a check only: a persona's shell can swap a folder in work/ for a symlink after it, so a plugin never opens, writes or hands a program the path it returns. It reads and writes work/ with `readFile`, `writeFile` and `stat`, and `image` of a path in work/ reads it the same way ([Files in work/](house.md#files-in-work)); a program that takes a path gets a copy in a private temp folder, as imagegen and videogen do.

### What each tool declares

- `tool`: the Pi Durable registration. Its `name` is what `bots.tools` names and what Durable records calls by. Never rename a tool that has run, and never change its `replay`: `"safe"` lets Durable run an interrupted call again after a crash, `"unsafe"` (its default) never does, so a tool that sends or charges is `unsafe`. The plugin is refused when it declares `replay: "safe"` on a tool whose effect is not `read`. `callers`, `deferred`, `executionMode` and `structuredOutputSchema` are refused; only `name`, `description`, `parameters`, `replay`, `prepareArguments`, `outputLimits` and `execute` are copied.
- `guide`: the one line the house's system prompt shows a persona or worker that holds it (at most 600 characters).
- `label` (at most 40 characters) and `line`: what the Setup page calls it and says it does.
- `effect` is defined by what the core does with it. `"read"`: it may run in any run, including scheduled and untrusted ones, because nothing it does needs the owner present. `vox` is the example: it makes a sound on the speaker, and that is acceptable unattended. A `read` tool may still fetch any URL, which can carry data out, as `oc` does. `"write"`, or nothing declared, is anything else: it runs only in a `session: fresh` run the owner alone started.
- `taints`: its results carry text a third party wrote (a web page, a mail, a feed). Undeclared is `true`.
- `workers`: a helper may be given it in `bots.workers.tools`. Default false. A tool whose effect is `write` (or undeclared) can never be, and the plugin is refused if it says so.
- `minTimeoutMs`: the shortest `bots.timeout` its calls need; Admin's catalogue and the Setup page say so.
- `available()`: why it cannot run on this computer now (a program that is not installed), or undefined. It is read each time, so installing a program needs no restart.
- `warning`: one static sentence the Admin card and the Setup switch add after the core's own.

Bots cannot check a declaration. It believes the plugin.

### What the core does with them

- A `write` tool runs only in a `session: fresh` persona's run that the owner alone started and in which nothing from outside has come back. Anywhere else the call is refused and the persona is told to ask the owner. There is no approval card for a plugin tool yet. Setup does not turn one on for a persona that keeps one conversation from run to run (`session: continuous`, the default), and a proposal for it is refused, because the gate would never run it.
- What marks a run tainted is a connection's answer (`connection_call`, a connection's MCP server, a shell command a connection answered), the browser, and a plugin tool that declares `taints`. Nothing else does: the results of an mcp.json server, the shell's network output and a tool with `taints: false` (`kb_search`) leave a run unmarked, and text saved to memory in an earlier run is not counted, so a later run that loads it is not tainted by it.
- A tool that `taints` marks its run tainted before it runs. In that run a later plugin write is refused (not carded), a connection write or a gated call to a connection's MCP server needs a card, and a container shell reaches only its listed hosts. A persona that holds a `write` plugin tool also saves no skills or schedules in a tainted run, the set a browsed run is refused, with a refusal that says why; a memory note it saves is held for the owner's Keep ([Held notes](connections.md#held-notes)). For a persona that holds none, `taints` does not stop saves: only a browsed run does.
- A persona that holds any tool in `bots.tools` that is not a core opt-in and not a declared `read` cannot save skills or set a schedule in a run the owner did not start, and its memory notes there wait for the owner's Keep. A tool that declares nothing, one whose plugin did not load and a name nothing gives all count. This fails closed.
- The card and the Setup switch always print the core's sentences for a write and for outside text, then the plugin's `warning`. The card also says of every tool declared `read` that it may still send what the persona knows to any site it fetches. A plugin cannot take a core sentence away.
- Every call is logged: `EVENT plugin <plugin>/<tool> <persona or worker> <run> <effect>[ taints]`.

### Unavailable is not missing

A tool whose program is gone is installed but unavailable: its switch is off and says why, and a persona that already holds it keeps it offered, sees the reason under its Setup row, and gets the refusal with the reason when it calls it. An `available()` that answers anything but a reason or `undefined` (`() => true`) reads as a failed check. A name in persona.md that no plugin gives is missing: the persona loads, the tool is not offered, the owner gets one notice at start and at each reload, and the Setup page shows a row that can only be turned off. Every way of adding a missing name is refused.

### Names

A tool whose name a core tool, an MCP server's prefix (`<server>_`, a connection that is an MCP server included), another plugin or an earlier tool of the plugin has is left out alone; the plugin's other tools stay, and the owner gets one notice. The first plugin listed keeps a name. A plugin whose own name is taken is refused. New core tools take only `bots_`-prefixed names or names already reserved (`reservedNames` in `src/tools/index.ts`), so a plugin that works today does not lose a name to a core release.

A plugin may not register a hook, a prompt section or a wrap, take a core tool's name or be a package. A persona cannot name a core tool that is not an opt-in either: `mcp_call`, `bots_persona_read` and the rest fail the load of its persona.md, so a hand edit cannot hand one over. An mcp.json server name with a dot reaches the model with the dot as `_`, and that prefix is reserved too.

## Claim a bots.yaml key

A key bots.yaml has that the core does not read is a plugin's. `config: {key, parse}` claims it: `key` is a-z, 0-9 and `_`, never a core key, and the first plugin listed keeps it. `parse(raw, {file, model})` is called at start with the key's value (not for an empty one) and when the Settings page checks a change; a throw stops the start with its message, as a bad core key does, so write the message as `parsing <file>: <key>.<field> ...`. `model` is the house's model block, for a setting that defaults to the model's server. What `parse` returns is `config` in the service's env. A key that no loaded plugin claims refuses the start with `unknown field`, as it always did; `config check` names such a key and leaves it to `node src/cli.ts plugins`, which loads the plugins and parses it.

A plugin in this repo may be bundled (`BUNDLED` in `src/plugin.ts`): its key loads it whether or not `plugins:` lists it, so a block that was the core's keeps working across the deploy that made it a plugin, and a plugin in this repo is turned on by its block alone. `voice:` and `composio:` are the two.

## Provide models

A plugin that declares `provider` is a source of models: a bots.yaml model entry whose `kind` is its `kind` is read by it ([Model](model.md#providers-and-the-models-list)). The core reads the keys every model has (`name`, `kind`, `id`, `thinking`, `context_window`, `max_tokens`, `images`) and hands the rest of the entry to `parse(raw, {file, at})`, which returns the endpoint or throws `parsing <file>: <at>.<key> ...` (`at` is `model` or `models[<i>]`). The endpoint is `{api, baseUrl, keyFile?, compat?, label}`; `openai-completions` is the one `api` built in, so the core makes the check (`GET <baseUrl>/models`), the runs, the builds' model and the key handling from it, with no code of the provider's.

`fields` describes the entry's own keys for the Settings page's Model tab: each `{key, label, kind, help?, placeholder?, required?, choices?}`, `kind` being `text`, `url`, `file` (a file name in `~/.config/bots/`: the page never takes or shows a key, and one that is not required gets a None or In a file choice) or `choice`. The page draws them, sends what was typed as the entry's keys, and stages the change through the provider's own `parse`, so a provider has a form with no page code. `values(endpoint)` fills the form from what `parse` read.

A provider is a plugin of this repo for now, imported by `src/providers.ts` and never listed in `plugins:`: bots.yaml's model is read before plugins load. A plugin outside the repo that declares `provider` is refused. `plugins/openai` is the one there is, in every house.

## Pages and Services

`start(env)` is called once the house is running, with the tools' env plus `config`, `port`, `subscribe(fn)` for the house's events (the page's event stream), `message(box, id)` and `messages(box)` to read a persona's or the owner's inbox, `name(id)`, `personaProblem(id)`, `holdsToken(text)` and one write, `relay(persona, request, {session, thread?, tainted?, browsed?})`. A relayed request is the core's to frame: it is written from `bots`, kind `voice`, never as the owner's words, and the run it wakes is untrusted and told so ([Voice](voice.md#never-the-owners-words)). A plugin cannot write a message any other way through this env.

`start` returns a service, or nothing:

- `route(req)` answers `GET` and `POST` at `/api/plugins/<plugin>/<path>`. The core checks the bearer token first and reads a POST's body as JSON of at most 64 KB; `req` is `{method, path, query, body?, local, host}`, `local` being the Apps page's test for a browser on this computer (where a secret may be typed) and `host` the Host the page was opened on, already one the house allows. The reply `{status?, body}` goes out as JSON with `cache-control: no-store`. A throw is a 500 that names no detail, and a reply that holds the bearer token, or any 16 characters of it, is held back.
- `socket: {maxPayload?, accept(s)}` gives the plugin's pages one WebSocket. The page asks `POST /api/plugins/<plugin>/socket/ticket` for a single-use ticket that lives 30 seconds (at most eight wait) and opens `/api/plugins/<plugin>/socket` with the subprotocols `bots-plugin` and `ticket.<ticket>`. The core refuses the upgrade unless the Host is one the house allows, the Origin is this page's own and the ticket is fresh, pings every 25 seconds, and closes the sockets at shutdown; `accept` gets a socket that passed all of that, with text frames parsed as JSON (one that is not JSON is dropped), frames up to `maxPayload` (default 64 KB, at most 1 MB), and a frame to the page that holds the token is never sent.
- `nav()` says whether the sidebar shows the plugin's pages now (default yes). `close()` is called at shutdown.

A `start` that throws is logged, and the plugin's files are still served with no service behind them.

A page's `place` is `"sidebar"` (the default) or `"apps"`: for a plugin that adds apps, a Settings tab of its own after MCP & APIs, named by the page's label, at `#/settings/plugin/<plugin>/<page>`, there only while the plugin is loaded. The tab lists the plugin's apps (the listing's `plugin` field names the plugin that keeps each name) in the same table as MCP & APIs, with the same switches per bot, and draws the page under it with the same context and `view(ctx)`, without the bar; its `load(ctx)` runs each time the tab opens. MCP & APIs no longer lists those apps and says how many are on the plugin's tab. The table's Remove on one of them calls the page module's `removeApp(ctx, name)` when it exports one (Composio's removes the app at Composio too), and the core's delete dialog when it does not or the function answers `false`. `ctx.refreshApps()` reads the table again, for a page that added or removed an app.

`ui: "ui"` names a folder inside the plugin's own whose plain lower-case `.js` and `.css` files are served with no token at `/ui/plugins/<plugin>/<file>`, by exact URL, listed at start. `pages: [{id, label, module, styles?}]` puts each page in the sidebar at `#/plugin/<plugin>/<id>`; the module and stylesheets must be files in that folder, checked when the plugin loads. The page's own script policy holds: scripts and styles only from this origin, so a page is built from its files and never from markup or a `blob:`.

A page's module is a plain ES module that imports nothing of the core. The page imports it the first time the page is shown, links its stylesheets, and calls what it exports, each with a context:

- `view(ctx)` returns the page's `main` element, drawn with `ctx.h` (`ctx.withBar(ctx.barView({title}), main)` gives it the page's bar). Required.
- `load(ctx)` before the first draw and each time the page is opened, `leave(ctx)` when the owner goes to another page, `hidden(ctx)` when the tab is hidden, `back(ctx)` when it comes back on this page. All optional.

The context holds `h`, `hue(id)`, `barView`, `withBar`, `rerender()`, `api(path, opts)` (its own routes: `ctx.api("status")` is `/api/plugins/<plugin>/status` with the token), `file(name)` (a URL in its ui folder, for a worklet), `confirm({title, body, confirm, cancel, danger, run})` (the page's own confirm dialog: `run` is what Confirm does, and what it throws is shown in the dialog), `socket()` (a fresh ticket, then `{url, protocols}` to open), `plugin` and `page`. A plugin page that keeps to the context does not break when the core's own modules move. `plugins/voice/ui/voice.js` is the example.

## Add apps

A plugin that declares `apps: true` (and has a `start`) adds apps to connections.json. Its service env then has `apps` and `secret` ([Composio](composio.md) is the example):

- `apps.define(name, definition, secret?)`, `apps.undefine(name)`, `apps.setSecret(name, value)` and `apps.list()` change and list its own apps, named `<plugin>-<something>`. Each change runs the Apps page's own code: the definition rules of the page (no `auth.keychain`, no `shell`, no credential in a fixed header), the file written atomically, the lock and the Keychain limits, the audit line (`via: ui`), the `connection.changed` event, and the running broker following with no restart. A delete is refused while a persona holds the app, as on the page; `apps.undefine(name, {release: true})`, for a remove the owner confirmed on the plugin's page, first takes it from each persona that holds it through `bots.mcp` (the Apps page's own switch, its ledger line included), so only a hold Admin keeps still refuses. Each answers `{ok: true}` or `{ok: false, status, error}` with the page's sentence.
- `secret.get()`, `set(value)` and `delete()` keep one secret of its own (an API key) in the house's store under the plugin's name.
- While it is loaded, the page adds no app named the plugin's name or starting with it and a `-`; it may still delete one.
- Giving an app to a persona stays the owner's, on the Apps page. A plugin cannot read an app's secret back, and adds no tool by adding an app: the bots reach it as a connection.

## Security

A plugin can do anything you can, from the moment it is imported: read and write every file (the house, `~/.config/bots`), reach the network, start programs, read the Keychain, mutate exported core objects and use the real Durable api its `execute` receives. "Cannot" in the lists above is a statement about the API, not about isolation.

What a persona cannot do: install, change or load a plugin. bots.yaml is the owner's, a plugin folder in the house must be under `<house>/plugins/`, and a persona's shell may not write a plugin folder or a folder holding one.

## Rules for authors

- Never rename a tool that has run, nor change its `replay`: Durable memoizes by name.
- Declare `effect` and `taints` honestly. Undeclared is the safe default and costs the owner a refused run; a wrong `read` costs more. `replay: "safe"` only with `effect: "read"`.
- Never put a plugin where a persona's shell writes.
- A plugin outside this repo uses `env.text` and plain JSON Schema, takes types with `import type` and exports `const plugin: Plugin = {...}` as its default. `plugins/moon` is that form.
- Read the programs and variables you need at call time, in `available()` too.

## Seams that do not exist yet

Tools, a bots.yaml key, a service with routes and a socket, pages, and apps a plugin adds (a catalog of ready-made definitions, as Composio's) are built. Model providers are built for plugins of this repo ([Provide models](#provide-models)); one from outside it is not. These are named so a later change has somewhere to go, with no code behind them: secret stores (somewhere other than the Keychain), sandbox backends (something other than Seatbelt and the container tool) and channels (a way to reach the owner other than the web page), and surfaces (a plugin tool that returns a question or form through the core's validator, or a server macro that expands into `bots:house@1`; new components stay core-only, since the page draws only what the catalog lists).
