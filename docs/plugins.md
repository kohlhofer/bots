# Plugins: Extending bots

**Versioned, still young: `PLUGIN_API` in `src/plugin-api.ts` is 19. A plugin says which version it needs (`api: 14`) and an older bots refuses it with a sentence instead of failing on a missing hook ([API versions](#api-versions)).**

A plugin is how bots grows without the core growing: trusted code you install that adds tools, and may own a bots.yaml key, add a house feature that runs on the house's own loop, run a service with routes and a socket, add pages to the web page, and (in this repo) provide models. Bots decides which persona gets a tool and enforces what the plugin declared. A plugin runs in the bots process as you, with your files and your Keychain; nothing here is a sandbox. Install only code you have read.

## What a plugin can add

| To add | Declare | Example |
| --- | --- | --- |
| A tool a persona can hold | `tools(env)` | `plugins/moon` |
| Several tools behind one switch | `optIns` | `plugins/tasks` (`tasks` gives eight) |
| A setting in bots.yaml | `config: {key, parse}` | `voice:`, `tasks_daily` |
| Fields of that setting on the Settings page | `config.settings` | `tasks_daily`, `voice.persona` |
| A feature that runs on the house's loop: its own messages, a check before each run, a step when each run ends | `kinds`, `house(env)` | `plugins/tasks` |
| Routes, a socket, a background service | `start(env)` | `plugins/mcp-server` |
| A sidebar page (with a short address, an icon and a count) | `ui`, `pages` | the Board |
| A section on Home or in a persona's chat | `pages` with `place: "home"` or `"chat"` | the tasks waiting on you, a persona's open tasks |
| A page the core draws from data, with no code in the page | `pages` with `query`, a service's `views` and `actions` | the tasks plugin's sections |
| Apps in connections.json | `apps: true` | `plugins/composio` |
| A secret of its own (a service's token) | `secret: true` | `plugins/telegram` |
| A way to reach the bots from another service | `start(env)` with `relay`'s `channel` | `plugins/telegram` |
| A source of models | `provider` (this repo only) | `plugins/openai`, `plugins/anthropic` |

`plugins/tasks` is the reference for a feature-sized plugin: it uses every row but apps and models, and it was the core's own code before it moved out, so everything it needed is now API.

A folder may also hold a `plugin.json` with a `title` and an `about` of one or two plain sentences (`{"title": "Moon", "about": "The moon's phase."}`). The Settings page shows them before any of the plugin's code runs. It is read as data: 4 KB at most, no link, and anything else in it is ignored.

## The life of a plugin

1. **Load.** At start bots imports each folder bots.yaml asks for (`plugins:`, a bundled plugin's key, or a plugin a house keeps on), checks its shape and its `api`, and refuses the start with the reason when one does not load.
2. **Install.** `tools(env)` is called once; each tool and each opt-in is checked and joins the catalog. `config.parse` reads its key.
3. **House.** When the house opens, before crash recovery and the first sweep, `house(env)` is called once; what it returns is called at fixed points of the house's loop for as long as it runs ([Extend the house](#extend-the-house)).
4. **Serve.** When the web server attaches, `start(env)` is called; its service answers `/api/plugins/<plugin>/...` and its socket. Its pages are listed in the sidebar.
5. **Stop.** At shutdown its service's `close()` is called.

A tool, a hook and a route of one plugin are one module: state they share lives in the module, kept per house (a process can open several houses; the tests do), keyed by `env.work`.

The types are in `src/plugin-api.ts`, which has nothing but types, `PLUGIN_API` and one identity function, and the core's helpers a plugin may import are in `src/plugin-util.ts` ([The helpers](#the-helpers)); the loader in `src/plugin.ts`, the hooks' host in `src/plugin-house.ts` and every other file of `src/` are not API. `plugins/moon/index.ts` is a complete example you can copy (one tool, no program, no network), `plugins/local-tools` is the maintainer's own six tools, in the repository for its tests and left out of a release ([Plugins in the core](plugins-core.md)), and `plugins/openai` is the model provider every house has. Both import `src/plugin-util.ts` at runtime, so neither is a template for a plugin outside this repo. While the API is experimental, Pi Durable's tool types (`ToolRegistration`, `ToolExecutionApi`) and chord's `Context` are part of it: a change to them in a Pi Durable release is a change to this API.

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
- `ask` (API 17), for a `write` tool only: `{show(args), run(args, signal), target?(args)}`. Where the core would refuse the call, it puts it on an approval card instead ([Asking on a card](#asking-on-a-card)).

Bots cannot check a declaration. It believes the plugin.

### What the core does with them

- A `write` tool runs only in a `session: fresh` persona's run that the owner alone started and in which nothing from outside has come back. Anywhere else the call is refused and the persona is told to ask the owner, unless the tool declares `ask`: then it makes a card. Setup does not turn on a write tool without `ask` for a persona that keeps one conversation from run to run (`session: continuous`, the default), and a proposal for it is refused, because the gate would never run it; one with `ask` may go on any persona.
- What marks a run tainted is a connection's answer (`connection_call`, a connection's MCP server, a shell command a connection answered), the browser, and a plugin tool that declares `taints`. Nothing else does: the results of an mcp.json server, the shell's network output and a tool with `taints: false` (`kb_search`) leave a run unmarked, and text saved to memory in an earlier run is not counted, so a later run that loads it is not tainted by it.
- A tool that `taints` marks its run tainted before it runs. In that run a later plugin write is refused (not carded), a connection write or a gated call to a connection's MCP server needs a card, and a container shell reaches only its listed hosts. A persona that holds a gated tool (a `write` plugin tool, a gated MCP tool or a connection write) also saves nothing itself in a tainted run, one the owner started included: a memory note, a skill or a schedule change it makes is held for the owner's Keep ([Held notes](connections.md#held-notes), [Held skill and schedule changes](connections.md#held-skill-and-schedule-changes)), and a memory rewrite is refused with a sentence that says why. For a persona that holds none, `taints` does not stop saves: only a browsed run does.
- A persona that holds any tool in `bots.tools` that is not a core opt-in and not a declared `read` saves nothing itself in a run the owner did not start: its memory notes, skill changes and schedule changes there wait for the owner's Keep, and its `bots_ask` there keeps no line in memory, unless the owner keeps its notes without asking (which covers notes only). A tool that declares nothing, one whose plugin did not load and a name nothing gives all count. This fails closed.
- The card and the Setup switch always print the core's sentences for a write and for outside text, then the plugin's `warning`. The card also says of every tool declared `read` that it may still send what the persona knows to any site it fetches. A plugin cannot take a core sentence away.
- Every call is logged: `EVENT plugin <plugin>/<tool> <persona or worker> <run> <effect>[ taints]`.

### Asking on a card

A `write` tool that declares `ask` is carded where it would otherwise be refused: a run the owner did not start alone, a continuous session, or a run that read outside text. The card is the same kind as a gated MCP call's (`runs/proposals/mcp/pending/<id>.json`, `via: "plugin"`, `server` the plugin, `tool` the tool): it shows the line `show(args)` returns, read when the card is made (what the call will do, in the owner's terms: where it goes, what it sends), then the exact arguments. The persona is told to end its turn. Run it calls `run(args, signal)` once, outside any run, after the answer is on disk; a crash during it reports the outcome unknown and never runs it again. The persona hears every outcome as an `mcp-result` message, the owner hears of a failure, and Refuse tells the persona the reason. A card goes stale, and runs nothing, when the plugin is no longer loaded or the persona no longer holds the tool. `target(args)` (API 19) is for a call whose arguments name something that can become another thing (a terminal's address): it answers one short text that stays the same only while the thing does, is read when the card is made and again at the approval, and another answer, or a throw at either, makes the card stale too. There is no Always allow for a plugin's card: each call is answered on its own. In a fresh run the owner alone started that read nothing from outside, the tool's own `execute` runs at once, as for any write. A `show` that throws, or returns nothing, puts a line on the card that says so; a `run` that throws is a failed call. The [herdr](herdr.md) plugin is the example.

### Unavailable is not missing

A tool whose program is gone is installed but unavailable: its switch is off and says why, and a persona that already holds it keeps it offered, sees the reason under its Setup row, and gets the refusal with the reason when it calls it. An `available()` that answers anything but a reason or `undefined` (`() => true`) reads as a failed check. A name in persona.md that no plugin gives is missing: the persona loads, the tool is not offered, the owner gets one notice at start and at each reload, and the Setup page shows a row that can only be turned off. Every way of adding a missing name is refused.

### Names

A tool whose name a core tool, an MCP server's prefix (`<server>_`, a connection that is an MCP server included), another plugin or an earlier tool of the plugin has is left out alone; the plugin's other tools stay, and the owner gets one notice. The first plugin listed keeps a name. A plugin whose own name is taken is refused. New core tools take only `bots_`-prefixed names or names already reserved (`reservedNames` in `src/tools/index.ts`), so a plugin that works today does not lose a name to a core release.

A plugin may not register a hook other than the house hooks below, a prompt section or a wrap, take a core tool's name or be a package. A persona cannot name a core tool that is not an opt-in either: `mcp_call`, `bots_persona_read` and the rest fail the load of its persona.md, so a hand edit cannot hand one over. An mcp.json server name with a dot reaches the model with the dot as `_`, and that prefix is reserved too.

### The helpers

`src/plugin-util.ts` is the one file of `src/` besides `src/plugin-api.ts` a plugin may import, and every plugin of this repo uses it for what it needs of the core: `writeAtomic` (a temp file, fsynced and renamed over the old one), `ulid`, the id shapes `PERSONA`, `TOKEN` and `AGENT_NAME`, `localDate`, the text checks (`hasHidden`, `HIDDEN`, `escapeControls`, `quote`, `truncateBytes`, `chars`), the key file helpers (`isKeyFileName`, `KEY_FILE_RULE`, `readKeyFile`, `sayOnce`), `keyOverPlainHttp` and `probeModel` for a model on a server of the plugin's own, and `host`. Its names are API: they change only with `PLUGIN_API` (14 made the file), and only ever grow. `test/plugin-imports.test.ts` fails on a plugin under `plugins/` that imports any other file of `src/`; the model providers need nothing more, so there is no exception. These are runtime imports, so a plugin outside this repo, which imports nothing at runtime, uses its env (`env.ulid`, `env.text`, `env.writeFile`) or its own code instead.

## Opt-ins: several tools as one name

`optIns: [{name, label, line, guide, tools, warning?}]` puts one name in `bots.tools` for several of the plugin's tools, as `tasks` gives `task_create`, `task_complete`, `task_wait`, `task_block`, `task_comment`, `task_review`, `task_reopen` and `task_list`. The Setup page shows one switch for it, with its `label` and `line`; its `guide` is a line of the house guide above its tools' own. `tools` names tools the plugin gives (from `tools(env)`), and the plugin is refused when one is missing or the name is taken. Each tool keeps its own declarations; the opt-in's effect is the widest of them (a `write` among them makes the opt-in `write`), and an opt-in is never a worker's.

A tool an opt-in gives cannot be named alone: persona.md that names `task_list` is refused with `task_list comes with tasks; name tasks instead`, so no persona gets part of a feature without its switch. Before the Setup switch turns an opt-in off for a persona, the plugin's `release(optIn, persona)` hook is asked ([Extend the house](#extend-the-house)): the Board refuses while the persona holds open tasks.

## Claim a bots.yaml key

A key bots.yaml has that the core does not read is a plugin's. `config: {key, parse}` claims it: `key` is a-z, 0-9 and `_`, never a core key, and the first plugin listed keeps it. `parse(raw, {file, model})` is called at start with the key's value (not for an empty one) and when the Settings page checks a change; a throw stops the start with its message, as a bad core key does, so write the message as `parsing <file>: <key>.<field> ...`. `model` is the house's model block, for a setting that defaults to the model's server. What `parse` returns is `config` in the service's env. A key that no loaded plugin claims refuses the start with `unknown field`, as it always did; `config check` names such a key and leaves it to `node src/cli.ts plugins`, which loads the plugins and parses it.

A plugin in this repo may be bundled (`BUNDLED` in `src/plugin.ts`): its key loads it whether or not `plugins:` lists it, so a block that was the core's keeps working across the deploy that made it a plugin, and a plugin in this repo is turned on by its block alone. `voice:`, `composio:`, `embeddings:`, `digest:` and `companion:` are the five. `voice` and `companion` are not in the public repository for now; a listed folder of the same name in the house then takes the block. An entry may also name keys the plugin claims without being loaded by them (`claims`: `tasks_daily`), let be while that plugin is off or not added, and names in `bots.tools` it gives (`gives`: `tasks`), a warning on the persona while it is not loaded, not a refused start; `SHIPPED_KEYS` and `SHIPPED_TOOLS` are read from those. `keptWhen` keeps a plugin on with no line in bots.yaml for a house that used it before it was a plugin. The tasks plugin ([Tasks](tasks.md)) has no key: it is added like any plugin that comes with bots, from Settings, Plugins, and a house with a task in `runs/tasks/` keeps it on. `test/plugin-bundled.test.ts` holds each entry to the plugin's own `config.key` and `optIns`.

A plugin's key is edited in bots.yaml, and the Settings page shows on the plugin's card that it owns it. `config.settings` puts fields of it on the Settings page's General tab, a card per plugin after Limits, there only while the plugin is loaded. `config.place: "model"` (API 7) puts the card on the Model tab after the house's model instead, for a key that names a model of its own (voice, embeddings). A bundled plugin (`BUNDLED` in `src/plugin.ts`) with settings is offered on its tab while its key is absent and it is not off: its card says it is off, and saving its required fields stages its block, which loads it at the restart. Its own `parse` judges the staged block, as a loaded plugin's does. Each is `{at?, label, kind, help?, min?, choices?, default?, required?}`:

- `at` names a key inside the key's mapping (`voice: {persona: ops}` is `at: "persona"`); without `at` the field is the key's own value (`tasks_daily: 30`), and then it is the only field.
- `kind` is `int` (a whole number, at least `min`), `duration` (15m, 2h), `text` (one line), `yesno`, `choice` (one of `choices`, each `[value, words]`) or `persona` (one of the house's personas, picked by name; the page refuses an id that is not one). API 7 adds three for a model on a server of the plugin's own: `server` (an http or https address ending at /v1; empty, the house model's server), `key_file` (a plain file name in `~/.config/bots/`, never `token`, `connections.json` or `store.key`; the page offers none, or the house model's key while the server is empty, or a file it saves a pasted key into through `POST /api/settings/model/key`) and `model` (an id, with List models asking the plugin's server with its key, or the house model's server with the model's key). A plugin has at most one `server` and one `key_file`, and a staged block whose server is plain http to another computer with a key file is refused, as the house model's is. So is a `key_file` that a model or another plugin names for another server ([Model](model.md), `key_file`).
- `default` is what the page shows while bots.yaml leaves the field out; it does not change what `parse` does with a missing field, so give it the same value `parse` uses.
- `required` takes away the way to empty it. Emptying any other field removes its line.

The page checks the kind, then stages the change with the checks a start makes, the plugin's own `parse` among them, so a value `parse` refuses is refused on the page with its sentence. The key's other fields are never written from the page: a staged file that changes one is refused at Apply. The change waits at the top of the page and takes effect on restart, like a limit. A plugin that uses `settings` declares `api: 3`.

## Extend the house

A feature that does its work as runs (a task is a message to its assignee, a review a message to its reviewer) needs more than tools: its own messages, a say over whether one of them still starts a run, and a step when a run ends. `kinds` and `house(env)` are that.

`kinds: ["task", "task-review"]` are the message kinds the plugin writes: a-z, 0-9 and `-`, never the core's (`message`, `notice`, `goal`, `mcp-result`, `reflect`, `schedule`, `ui-action`, `voice`, `relay`, `worker-report`, `upkeep`) and never another plugin's; a second plugin that declares one is logged and gets no hooks, and the Settings page shows it partly loaded.

`house(env)` is called once when the house opens, before crash recovery and the first sweep; a `house(env)` that throws leaves the plugin's tools on and its hooks off, and so does a `start(env)` that throws for its service, each logged and shown on the Settings page as partly loaded (`problems` on its report). `env` is the tools' env and:

- `config`: what its `config.parse` returned. `hopLimit`: the house's `hop_limit`.
- `dataDir`: `<house>/runs/<plugin>`, its own files, made when missing (the tasks plugin keeps `runs/tasks/<id>.json` and `_boards.json` there).
- `personas()`: each persona as `{id, name, tools, broken, admin, schedules, paused, capped}`; `broken` is one whose persona.md has an error (it is there, and its messages wait); `schedules` (API 8) the cron expressions it runs on, persona.md's `bots.schedule` and its own schedule.json's repeating entries; `paused` (API 11) whether the owner paused it, alone or with the whole house ([Pause](runs.md#pause)); `capped` (API 13) whether a spend cap holds its work now, its own day's or the house's ([Spend caps](model.md#spend-caps)).
- `runs(since)` (API 8): the records of runs that started at or after `since` (epoch ms), oldest first, at most the last 60 days, each `{id, persona, worker, triggers, status, started, outcome, compactions, contextStopped}`, and since API 13 `summary` (the run's last answer, at most 2 KB, or null), `browsed` and, on a build's run, `build: {persona, title, pr}`; a worker's run has its parent as `persona`, a build's run `build:<id>`. Read only. The digest plugin is the example.
- `waiting()` (API 13): what waits on the owner on the Approvals page now, each `{id, kind, persona}` in the page's order: a card (its kind), a held note (`note`), a run to continue or an hourly limit (`limit`). A browser card already sent is not in it.
- `reports(since)` (API 13): what every other loaded plugin's `report` hook says of the time from `since` on, each `{persona, text, href?, needs?}`. The daily digest reads the Board's tasks this way.
- `mail`: `send({id, to, kind, thread, hop, body, data?, authors?, owner?})` writes a message from bots into a persona's inbox or the owner's, of one of its kinds, or a `notice` to the owner. It writes each id once, so a send repeated after a crash writes nothing. `data` is its own JSON (at most 4 KB) and comes back on the message; `authors` are whose words the body carries, which a card the run makes names instead of bots; `owner: true` marks work the owner asked for, which runs at the owner's priority and outside the hourly rate and is no more trusted. `exists(box, id)` and `waiting(box, id)` say whether a message is there, and whether it still waits for a run.
- `emit(type, data)`: an event `<plugin>.<type>` on the page's stream; the plugin's pages get it (`event(ctx, e)`), and the sidebar's counts are read again.

It returns hooks, each optional and synchronous, each called inside the core's own order; a throw is logged and the house goes on:

- `sweep({isRunning})`: each sweep, before the inboxes are read, so a message sent now is seen in this sweep. The Board dispatches ready tasks here.
- `current(m)`: before a message of its kinds starts a run, and when the sweep looks at the inbox. False: the plugin has moved on from it (a task cancelled or answered since), and it goes to done/ without a run.
- `runEnded({persona, messages, status, failure})`: every run that ends, with the ids of the messages it held, before the run's record is final. It is called again for the same run after a crash between the two, so it must find its own earlier write and do nothing twice (the Board keeps the id of each task's current message and ends an attempt only while it is current). `failure` (API 19) says of a run that did not succeed whose failure it was: `infra` (the model's server or the network), `conversation` or `persona` ([Why a run failed](runs.md#why-a-run-failed)); the Board takes no attempt from a task for an `infra` one.
- `retries(messages)`: a run of its own that it retries itself. The sentence it returns is why: the run gets no Continue card, a context that filled up sends no notice, and Retry answers with the sentence (`this run was working on a task; try the task again on the Board`).
- `frame(m)`: the words bots puts above one of its messages in a run's input, what the message is and how to end it; the body follows quoted, as another author's words.
- `badge(page)`: the number its sidebar page shows, what waits for the owner there.
- `report(since)` (API 13): what its own work came to from `since` (epoch ms) on, a line per thing, each `{persona, text, href?, needs?}`: `text` one plain sentence, `href` an address in the page (`#/board/<id>`; any other is dropped), `needs` true for something that waits on the owner. Read only and quick: it is asked inside the sweep. The Board gives each task a persona finished and each that waits on the owner.
- `holds(id)`: whether an id names open work it holds. A memory rewrite that drops a line naming one keeps the line.
- `release(optIn, persona)`: why a persona may not lose one of its opt-ins now, or nothing.
- `recall`: a second ranking for `recall`, by meaning (API 4), as `{sync(added, removed), search(query, limit, allow)}`; the first plugin that gives one is used. The core keeps every document and who may see it, and gives the plugin texts only, by key (a hash of the text): `sync` gets what came and went (every text at start) and must return at once, indexing in the background; `search` is async and answers with keys, best first, each one `allow(key)` says the asker may see (the core filters again). Recall merges its word hits and these by reciprocal rank fusion, and answers with words alone when `search` throws or takes over 8 seconds. `plugins/embeddings` is the example ([Search by meaning](learning.md#search-by-meaning)).

`headers` (API 16) are headers its messages carried before the feature was a plugin's, each `{name, read(value, kind)}`. A message of one of its kinds with that header and no `plugin` is read as the plugin's message: `read` turns the header's value into its `data` and `authors`, or answers undefined to leave the message as it is. It is a read, every time the message is read; nothing on disk is rewritten, so the house's data format stays. A header's name is a-z, 0-9 and `_`, never one the core reads, and a header another plugin reads refuses the second one. `read` must be pure and quick; a throw, data over 4 KB or an author that is not an id leaves the message as it is. A plugin that comes with bots names its headers in its `BUNDLED` entry (`src/plugin.ts`), and the core imports its module for them at every start, on or off, so an old message keeps its authors while the plugin is off. The tasks plugin reads the `task` header of a dispatch or review request written before tasks were a plugin (`plugins/tasks/headers.ts`).

A message of a plugin carries `plugin`, `data`, `authors` and `owned` in its header. The chat shows a run woken by one as working on it: `data.title` names it, `data.what` says what it is (`task`) and `data.verb` what the run does (`working on`, `reviewing`), and `data.id` links it to the plugin's sidebar page at that id.

## Provide models

A plugin that declares `provider` is a source of models: a bots.yaml model entry whose `kind` is its `kind` is read by it ([Model](model.md#providers-and-the-models-list)). The core reads the keys every model has (`name`, `kind`, `id`, `thinking`, `context_window`, `max_tokens`, `images`) and hands the rest of the entry to `parse(raw, {file, at})`, which returns the endpoint or throws `parsing <file>: <at>.<key> ...` (`at` is `model` or `models[<i>]`). The endpoint is `{api, baseUrl, keyFile?, compat?, label}`; `openai-completions` is the one `api` built in, so the core makes the check (`GET <baseUrl>/models`), the runs, the builds' model and the key handling from it, with no code of the provider's.

`fields` describes the entry's own keys for the Settings page's Model tab: each `{key, label, kind, help?, placeholder?, required?, choices?}`, `kind` being `text`, `url`, `file` (a file name in `~/.config/bots/`: the page never takes or shows a key, and one that is not required gets a None or In a file choice) or `choice`. The page draws them, sends what was typed as the entry's keys, and stages the change through the provider's own `parse`, so a provider has a form with no page code. `values(endpoint)` fills the form from what `parse` read.

A provider is a plugin of this repo for now, imported by `src/providers.ts` and never listed in `plugins:`: bots.yaml's model is read before plugins load. A plugin outside the repo that declares `provider` is refused. `plugins/openai` is the one there is, in every house.

## Pages and Services

`start(env)` is called once the house is running, with the tools' env plus `config`, `port`, `subscribe(fn)` for the house's events (the page's event stream), `message(box, id)` and `messages(box)` to read a persona's or the owner's inbox, `name(id)`, `personaProblem(id)`, `personas()` (API 12: every persona's id, display name and face as the page draws it, `failed`, `waiting`, `working`, `unread`, `asleep` or `idle`; the companion plugin shows them on its device), `holdsToken(text)` and one write, `relay(persona, request, {session, thread?, tainted?, browsed?, agent?, channel?, id?})`. A relayed request is the core's to frame: it is written from `bots`, kind `voice`, never as the owner's words, and the run it wakes is untrusted and told so. With `agent` (API 5), the agent's name as the owner gave it (letters and digits first, at most 40 characters), an agent passed it on in writing instead of a voice model from speech (kind `relay`: [Agents](agents.md#never-your-words)): the persona, the cards and the chat name the agent, and the request keeps its lines, up to 16,000 characters ([Agents](agents.md)). With `channel: true` as well (API 19), `agent` is the name of a channel the owner paired, such as a messenger, and not an agent: the persona, the cards and the notices say the request came in through it, and it is trusted no more than an agent's. `id` (API 19) is a ULID the plugin wrote down before it asked (`env.ulid()`): a relay of an id the persona already has writes nothing and answers with that message, so a request sent again after a crash is asked once ([Telegram](telegram.md)). A plugin cannot write a message any other way through this env.

`start` returns a service, or nothing:

- `route(req)` answers `GET` and `POST` at `/api/plugins/<plugin>/<path>`. The core checks the bearer token first and reads a POST's body as JSON of at most 64 KB; `req` is `{method, path, query, body?, local, host, device?}`, `device` being the id of the device whose token the request carried (absent for this computer's own token), `local` being the Apps page's test for the owner's own device, a browser on this computer or one on its tailnet through Tailscale Serve (where a secret may be typed) and `host` the Host the page was opened on, already one the house allows. The reply `{status?, body}` goes out as JSON with `cache-control: no-store`. A throw is a 500 that names no detail, and a reply that holds the bearer token, or any 16 characters of it, is held back.
- `ownerDevice` names the requests the core answers with a 403 and a sentence unless they come from the owner's own device (`local`), before the plugin hears of them: `true` for every POST (routes, actions and the socket's ticket), or a list such as `["POST clients", "POST clients/*/revoke", "GET poll"]`, `*` standing for one part of the path. Use it for a route that lets someone in, stores a secret, or changes something at a provider: a page token taken from a lost phone then cannot reach it from elsewhere. A list that cannot be read keeps the service from starting.
- `access: {list(), revoke(id)}` is for a plugin that lets someone in with a token of its own (an agent, a device). `list()` answers `{id, name, kind, added, last_used?, by?, stays?}`, `by` being the request's `device` when it was let in (null when it had none), and Settings, Devices shows each beside the browsers, with Remove. The core calls `revoke` for one removed there, for those a removed device let in, and for all but the ones that `stay` at Sign out everywhere; a plugin that was off then is caught up at its next start.
- `socket: {maxPayload?, accept(s)}` gives the plugin's pages one WebSocket. The page asks `POST /api/plugins/<plugin>/socket/ticket` for a single-use ticket that lives 30 seconds (at most eight wait) and opens `/api/plugins/<plugin>/socket` with the subprotocols `bots-plugin` and `ticket.<ticket>`. The core refuses the upgrade unless the Host is one the house allows, the Origin is this page's own and the ticket is fresh, pings every 25 seconds, and closes the sockets at shutdown; `accept` gets a socket that passed all of that, with text frames parsed as JSON (one that is not JSON is dropped), frames up to `maxPayload` (default 64 KB, at most 1 MB), and a frame to the page that holds the token is never sent.
- `open(req, res, {path, body?})` (API 5) answers any method at `/plugins/<plugin>/<path>`, for another program rather than the page: the bearer token does not guard it, and the plugin checks who asks itself. The core checks the Host (one the house allows), refuses a web page's request with 403 (one with an Origin header, or with a `Sec-Fetch-Site` other than `none` or `same-origin`: a browser's no-cors request sends no Origin), and reads a POST's body as JSON of at most 256 KB within 10 seconds, at most eight such bodies at once across all plugins, the next answered 503 with `retry-after` (a body that is not JSON is a 400 before the plugin sees it); the plugin writes the whole response to Node's `res`. A throw before it did is a 500 that names no detail. Nothing the plugin writes there is checked for the bearer token: use `holdsToken`. `plugins/mcp-server` is the example, the MCP server agents reach ([Agents](agents.md)).
- `nav()` says whether the sidebar shows the plugin's pages now (default yes). `close()` is called at shutdown.

A `start` that throws is logged, and the plugin's files are still served with no service behind them.

A page's `place` is `"sidebar"` (the default), `"apps"`, `"settings"`, `"home"` or `"chat"`. `"apps"` is for a plugin that adds apps, a Settings tab of its own after MCP & APIs, named by the page's label, at `#/settings/plugin/<plugin>/<page>`, there only while the plugin is loaded. The tab lists the plugin's apps (the listing's `plugin` field names the plugin that keeps each name) in the same table as MCP & APIs, with the same switches per bot, and draws the page under it with the same context and `view(ctx)`, without the bar; its `load(ctx)` runs each time the tab opens. MCP & APIs no longer lists those apps and says how many are on the plugin's tab. The table's Remove on one of them calls the page module's `removeApp(ctx, name)` when it exports one (Composio's removes the app at Composio too), and the core's delete dialog when it does not or the function answers `false`. `ctx.refreshApps()` reads the table again, for a page that added or removed an app.

A page placed `"settings"` (API 6) is a Settings tab of its own before System, named by the page's label, at the same kind of address, `#/settings/plugin/<plugin>/<page>`, there only while the plugin is loaded: for a plugin's own settings that are more than a few fields (`config.settings`). The tab draws the page alone, in a card under its label, with the same context and `view(ctx)`, without the bar; its `load(ctx)` runs each time the tab opens. It has no `alias` or `icon` (the loader refuses those), and a link to the page's sidebar address, `#/plugin/<plugin>/<page>`, opens the tab. The mcp-server plugin's Agents is the example ([Agents](agents.md)).

A page placed `"home"` or `"chat"` is a section, not a page: no sidebar entry, address, `alias` or `icon` (the loader refuses those). A Home section is one more group of Needs you, after the core's (and Home no longer says nothing needs you while one is drawn); a plugin with one has its `badge` counted in Home's number, and its sidebar page then shows none, a chat section in every persona's chat above the thread, each under the page's label and only when the module's `view(ctx)` returns something, so a section that has nothing to say takes no room. In the chat `ctx.persona` is that persona's id (null elsewhere). The module's `load(ctx)` runs when Home or the chat opens, and its `event(ctx, e)` gets the plugin's events as a page's does. Several pages may name one module: it is imported once, and `ctx.page` says which is being drawn. A section may also be declarative ([Declarative pages](#declarative-pages)), as the tasks plugin's are: the tasks waiting on you on Home, a persona's open tasks in its chat. Sections are API 3.

`ui: "ui"` names a folder inside the plugin's own whose plain lower-case `.js` and `.css` files are served with no token at `/ui/plugins/<plugin>/<file>`, by exact URL, listed at start. `pages: [{id, label, module, styles?, alias?, icon?}]` puts each page in the sidebar at `#/plugin/<plugin>/<id>`, or at `#/<alias>` when it has an alias (`board`: a page that was the core's keeps its address; never one of the page's own views), with the icon it names (one of the page's own, `board`, `page` and the rest of `web/shell/icons.ts`) and the count its `badge` hook gives. The rest of the address after the page is the page's own (`#/board/<task id>`); the module and stylesheets must be files in that folder, checked when the plugin loads. The page's own script policy holds: scripts and styles only from this origin, so a page is built from its files and never from markup or a `blob:`.

A page's module is a plain ES module that imports nothing of the core. The page's host (`web/plugins/host.ts`) imports it the first time the page is shown, links its stylesheets, and calls what it exports, each with a context; what `view(ctx)` returns is placed in the page as it is, inside an element the page leaves to it (the page itself is React, and never reads inside):

- `view(ctx)` returns the page's `main` element, drawn with `ctx.h` (`ctx.withBar(ctx.barView({title}), main)` gives it the page's bar). Required.
- `load(ctx)` before the first draw and each time the page is opened (a move inside the page, to another of its addresses, loads nothing and keeps the scroll), `leave(ctx)` when the owner goes to another page, `hidden(ctx)` when the tab is hidden, `back(ctx)` when it comes back on this page. All optional.
- `event(ctx, {type, data})` for each of the plugin's own events (`HouseEnv.emit`), the type without the plugin's name; `escape(ctx)` for the Escape key, after the page's dialog, menu and Setup have had it, returning true when it took it (the Board closes an open task); `wide = true` (an export, not a function) for a page that wants the whole width of the column. All optional.

The context holds `path` (the rest of the address, decoded: `["t1"]` on `#/board/t1`), `href(...parts)` (the page's address with more of the path), `owner()`, `personas()` (each `{id, name, tools}`), the page's drawing helpers `h`, `icon(name, size)`, `hue(id)`, `who(id)` (how the page names a persona or the owner), `avatar(id, size)`, `time(iso)`, `md(text)` (markdown as the page draws it), `plural(n, one, many?)`, `barView`, `withBar`, `rerender()`, `api(path, opts)` (its own routes: `ctx.api("status")` is `/api/plugins/<plugin>/status` with the token), `file(name)` (a URL in its ui folder, for a worklet), `confirm({id, title, body, confirm, cancel, danger, run})` (the page's own dialog: `run` is what Confirm does, and what it throws is shown in the dialog; with `link: {href, label}`, `after` and `onCancel` it holds a step in another tab, a sign-in say, until the page closes it with `closeConfirm(id)` or opens the next step under the same id), `socket()` (a fresh ticket, then `{url, protocols}` to open), `plugin` and `page`. A plugin page that keeps to the context does not break when the core's own modules move. It may use the page's shared classes, which stay: `btn` (`primary`, `danger`), `link`, `actions`, `empty`, `error-line`, `muted`, `faint`, `picker` with `chev`, `set-tabs` with `set-tab`, `about-h` and `count`; a panel over the page that scrolls on its own marks itself `data-keep-scroll` and keeps its place across renders. No page in this repo is written this way any more: each is written with the SDK ([Pages written with the SDK](#pages-written-with-the-sdk)), and this way stays for plugins from outside until a release whose notes say it goes.

## Pages written with the SDK

A page's module may be a React component instead of `view(ctx)` (API 10): it exports `sdk = 1` and a default function component, and imports what it draws with from the page's SDK by its URL, `import { h, Page, useApi } from "/ui/app/sdk-v1.js"`. The SDK is the page's own React and data cache, so the page draws and updates as the core's do: a change redraws what changed, typed text and the scroll stay where they were, and nothing is rebuilt whole. `h` is React's `createElement`, so a page needs no build step: `h("button", { className: "btn", onClick }, "Go")`. Version 1 only ever adds; a change that would break a page becomes `sdk-v2.js`, served beside it.

What it gives, all under the page's own plugin:

- `usePage()`: `{plugin, page, label, persona, path, href(...parts)}`, where the page is drawn (as the context's fields: `path` the rest of the address, `href` the page's address with more of it).
- `useApi(path)`: a GET of one of the plugin's routes, `{data, error, ready, reload}`, kept in the page's cache: read when the page opens, again on each of the plugin's own events (`HouseEnv.emit`) and after a change through `useCall`. `useCall()` gives `call(path, {method?, body?})` (a body is sent as JSON, with POST unless a method is given). `useEvent(fn)` hears the plugin's events; `useSocket()` gives the socket's ticket and where to open it.
- `useHouse()`: `{owner, personas}` (each persona `{id, name, tools}`), and `who(id)`, `hue(id)`, `plural(n, one, many?)` as the page names things.
- `useEscape(active, close)`: Escape closes what the page opened, after the page's dialog and menu. `confirm({title, body, confirm, cancel, danger, run})` asks in the page's own dialog; with `link: {href, label}`, `after` and `onCancel` it holds a step in another tab (a sign-in) until `closeConfirm(id)` or the next step under the same id. `refreshApps()` reads a Settings tab's apps table again.
- For a page whose state lives outside its components (an engine with a microphone and a socket): `signal()` gives `{bump(), use()}`, where a component that calls `use()` draws again, before `bump()` returns, each time the engine bumps it; `tools(plugin)` gives the plugin's routes (`call`, `cached`), its socket (`socket()`) and its files (`file(name)`) to code outside a component. The page's host still calls a module's `load`, `leave`, `hidden` and `back` exports when the page is opened, left, hidden and back.
- Parts: `Page({title, line, acts, className})` is a sidebar page's frame (its bar, the shell's banners, then its `main`); `Panel({label, top, onClose})` (API 15) is a side panel over the page for one thing opened from it, drawn outside the sheet on a scrim, where the scrim, its close button and Escape call `onClose` and `top` is a line beside the close button (the Board opens a task in one); and `Bar`, `Avatar`, `Icon`, `Markdown`, `Time` and `ViewCard` (a declarative view's Card) are the page's own. React's hooks (`useState`, `useEffect`, `useRef`, `useMemo`, `useCallback`, `useLayoutEffect`, `useContext`, `createContext`) and `Fragment` come with it.

A page placed in Apps may also export `removeApp(name, page)`: the table's Remove on one of the plugin's apps calls it with plain helpers, since the table is not the page's component (`page.call(path, {method?, body?})`, `page.cached(path)` for what the page read with `useApi`, `page.confirm`, `page.closeConfirm`, `page.refreshApps()`); it returns false to leave the app to the core's own delete. A component that throws is shown as one line saying the page could not be drawn, and the rest of the page goes on. `wide = true` works as for a module page. Stylesheets are the page's `styles`, as before. The Board (`plugins/tasks/ui/board.js`) is the example, with the Agents tab (`plugins/mcp-server/ui/agents.js`), Composio's (`plugins/composio/ui/composio.js`) and Voice (`plugins/voice/ui/voice.js`, an engine with a signal). Pages written with `view(ctx)` keep working; the ones in this repo move to the SDK one by one, and the older way is removed only in a release whose notes say so first.

## Declarative pages

A page may name a view instead of a module (API 9): `{id, label, query, place?}`, where `query` names one of the service's `views`. No code of the plugin's runs in the page; the core draws the view with the house's own components, the ones a persona's display block uses ([Display blocks](blocks.md)), in light and dark. A plugin whose pages are all declarative needs no `ui` folder; one page has a `query` or a `module`, never both, and a query page has no `styles`. The places are the same as a module page's: the sidebar (with `alias` and `icon`), a Settings tab, a section on Home or in the chat.

The service answers it: `views: {<name>(req)}` returns a Card, or `null` for nothing to show (a section then takes no room, and Home still says nothing needs you), where `req` is `{persona, path, local, host}`: the chat's persona for a chat section (null elsewhere) and the rest of the page's address (`["t1"]` on `#/board/t1`). A view is read only: it changes nothing. The page reads it at `GET /api/plugins/<plugin>/views/<name>?persona=&path=`, behind the bearer token, each time the page or section is shown and again on each of the plugin's own events (`HouseEnv.emit`), so a view is as fresh as the events the plugin sends.

A Card is the block's tree as JSON (`PluginView`, `ViewCard` and `ViewChild` in the API's types): `{c: "Card", title?, children}` of `Stat`, `Tag`, `Row`, `Callout`, `Steps`, `EntityList`, `Table` and `BarChart` as a block has them, and four of a view's own: an `Item` may have `href` (an address in the page, `#/...`) and `persona` (that persona's picture beside it); `{c: "Link", label, href}` links to an address in the page; and `{c: "Button", label, action, args?, tone?}` runs one of the service's `actions`; and `{c: "Reply", label, action, args?, placeholder?}` (API 19) is a line the owner types and the button that sends it to an action. The core checks the answer (`checkPluginView` in `src/block.ts`) before the page gets it: an address that is not `#/...`, an action name that is not a-z, 0-9, `-` and `_`, a component where it cannot go and the counts a block has (24 children in a Card) refuse the view, and the page shows the refusal where the view would be, naming where and why. Text is cleaned rather than refused, since a view often quotes what a persona wrote: hidden characters are dropped, a string is cut at its length with an ellipsis, and a web address in it is plain text. Nothing becomes HTML.

`actions: {<name>(req)}` answers a Button: `POST /api/plugins/<plugin>/actions/<name>` with `{args, persona, path}`, after the bearer token. `args` are the Button's own, at most 8 plain values (a string of at most 200 characters, a number, true or false) under plain names, checked again when the press comes back; `req` is the view's `req` with `args`, and for a Reply `text`, what the owner typed, as it is (at most 4000 characters). It answers `{ok: true, notice?}`, a short line shown beside the button, or `{ok: false, error}`, the sentence shown instead; a throw is a plain 500 that names no detail, and a reply holding the bearer token is held back. After either, the page reads the plugin's views again. An action is the owner's press on the page, as a route's POST is: what it may change is the plugin's to decide, through the same checks its tools make. The tasks plugin's sections are the example (`plugins/tasks/views.ts`).

## Add apps

A plugin that declares `apps: true` (and has a `start`) adds apps to connections.json. Its service env then has `apps` and `secret` ([Composio](composio.md) is the example):

- `apps.define(name, definition, secret?)`, `apps.undefine(name)`, `apps.setSecret(name, value)` and `apps.list()` change and list its own apps, named `<plugin>-<something>`. Each change runs the Apps page's own code: the definition rules of the page (no `auth.keychain`, no `shell`, no credential in a fixed header), the file written atomically, the lock and the Keychain limits, the audit line (`via: ui`), the `connection.changed` event, and the running broker following with no restart. A delete is refused while a persona holds the app, as on the page; `apps.undefine(name, {release: true})`, for a remove the owner confirmed on the plugin's page, first takes it from each persona that holds it through `bots.mcp` (the Apps page's own switch, its ledger line included), so only a hold Admin keeps still refuses. Each answers `{ok: true}` or `{ok: false, status, error}` with the page's sentence.
- `secret.get()`, `set(value)` and `delete()` keep one secret of its own (an API key) in the house's store under the plugin's name.
- A plugin that needs a secret and adds no apps declares `secret: true` instead (API 19, with a `start` and a name of at most 25 characters) and gets the same `secret`, kept under `plugin_<name>`. No app can be added under that name while the plugin is loaded. Removing the plugin does not delete the secret, so give its page a way to.
- While it is loaded, the page adds no app named the plugin's name or starting with it and a `-`; it may still delete one.
- Giving an app to a persona stays the owner's, on the Apps page. A plugin cannot read an app's secret back, and adds no tool by adding an app: the bots reach it as a connection.

## Navigation

Add `menu-order` in Settings → Plugins and restart to enable shared ordering and device-specific sorting. Removing it leaves saved preferences untouched. See [The page](ui.md).

An SDK page with `place: "navigation"` receives `menu` ("places", "bots" or "banner"). The first registered page wraps each list. Call `render(items, attributesForId, control)` with the supplied items in display order, a function returning link attributes, and an optional React control. The current messages and runs are available for ranking. For the banner return a notification or null. With no module, the shell draws its usual links.

## API versions

`PLUGIN_API` is the version of this API, a number that goes up when it gains something a plugin may need. A plugin declares the version it needs as `api`; absent, it is 1. A bots whose `PLUGIN_API` is lower refuses the plugin at load with `it needs plugin API <n>, and this bots has <m>: update bots`, which stops the start like any refused plugin, so an update rolls back instead of a feature quietly half-working.

- 1: tools, a bots.yaml key, a service with routes and a socket, pages, apps, providers.
- 2: opt-ins, house hooks and kinds, plugin messages (`mail`, `data`, `authors`, `owner`), the run's `messages` and `hop` in a tool's caller, a page's `alias`, `icon` and badge, the page context's `path`, `href`, house helpers, `event`, `escape` and `wide`.
- 3: `config.settings`, a setting's fields on the Settings page (the `persona` kind among them); sections on Home and in the chat (`place: "home"` and `"chat"`, `ctx.persona`).
- 4: the `recall` house hook, a ranking of recall's documents by meaning.
- 5: a service's `open` route, which the plugin authenticates itself, and `relay`'s `agent`.
- 6: a page placed in Settings (`place: "settings"`), a tab of its own.
- 7: `config.place` (`"model"`, the Model tab), and the setting kinds `server`, `key_file` and `model`.
- 8: `runs(since)` in the house env, the house's run records, and `schedules` on each of `personas()`.
- 9: declarative pages: a page's `query`, the service's `views` and `actions`, and the view's types (`PluginView`).
- 10: the page SDK (`/ui/app/sdk-v1.js`): a page module with `sdk = 1` and a default React component.
- 11: `paused` on each of `personas()`, the owner's pause.
- 12: `personas()` in the service env, every persona with its name and the face the page draws.
- 13: `summary`, `browsed` and `build` on `runs(since)`, `capped` on `personas()`, `waiting()` and `reports(since)` in the house env, and the `report` house hook.
- 14: `src/plugin-util.ts`, the core's helpers a plugin of this repo imports ([The helpers](#the-helpers)).
- 15: `Panel` in the page SDK, a side panel over the page.
- 16: `headers`, old message headers a plugin reads as its own messages.
- 17: a tool's `ask`, an approval card for a write the core would refuse.
- 18: SDK navigation slots and the readJson, quarantine and isObj helpers.
- 19: `secret: true`, one secret of the plugin's own with no apps; `relay`'s `channel` and `id`. A service's `ownerDevice`, requests the core answers only for the owner's own device, `device` on a route's request, `access`, who the plugin let in, and `target` in a tool's `ask`, checked again at the approval. `failure`, why a run failed, in the `runEnded` house hook. `Reply` in a declarative view, and the `text` of an action's request.

A change that would break a plugin written for an earlier version (a field removed or changed in meaning) is named in the release's notes and in [Known Issues](known-issues.md) before it ships; the version only ever adds.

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

Tools, opt-ins, a bots.yaml key, house hooks with their own messages, a service with routes and a socket, pages, a channel other than the web page ([Telegram](telegram.md)), and apps a plugin adds (a catalog of ready-made definitions, as Composio's) are built. A plugin's setting is edited on the Settings page only through the fields it declares (`config.settings`): a list or a nested block stays in bots.yaml. Model providers are built for plugins of this repo ([Provide models](#provide-models)); one from outside it is not. These are named so a later change has somewhere to go, with no code behind them: secret stores (somewhere other than the Keychain), sandbox backends (something other than Seatbelt and the container tool) and surfaces (a plugin tool that returns a question or form through the core's validator, or a server macro that expands into `bots:house@1`; new components stay core-only, since the page draws only what the catalog lists).
