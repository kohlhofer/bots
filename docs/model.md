# Model

bots needs a model that can call tools, with a context window of at least 96k tokens (98304); 128k (131072) is recommended, and thinking needs it. There are three kinds, each a provider: your ChatGPT plan (`kind: chatgpt`, Sign in with ChatGPT), Claude with an Anthropic API key (`kind: anthropic`), or any OpenAI-compatible server (the default kind, `openai`: Ollama, LM Studio, vLLM, oMLX, OpenRouter, and the OpenAI and Gemini APIs with a key). For a server, a model limited to 32k, 40k, 48k, 64k or 80k is not supported: a persona's prompt, its tools and a compaction's summary do not fit, and every run would end in a save turn. If your Mac cannot hold the cache of a 128k context, use a hosted provider. `context_window` in bots.yaml only describes the server and does not set it: set the server's own context length to the same number (Ollama: `OLLAMA_CONTEXT_LENGTH`; LM Studio: the load setting), or the server cuts the prompt silently.

The easy way to set it is the page: Settings, Model, Edit. LM Studio, Ollama and OpenRouter fill in the address, a key is pasted once and kept in a file only you can read, and List models offers the models the server has, leaving out those it says cannot call tools ([Settings Page](settings-page.md)). Save, then Apply and restart.

Which to pick. A model on your own Mac (LM Studio is the easiest; Ollama works too) is free and private, and needs memory: a model that calls tools well and the cache of a 131072 context want about 32 GB or more, and a smaller Mac runs smaller models that make more mistakes. In LM Studio, download a model whose page lists tool use, load it with a context length of 131072, and start the server (Developer, Start Server). A hosted model through OpenRouter needs no hardware and is paid per use: make a key at openrouter.ai, set a credit limit on it (bots' own token caps, below, count tokens, not the provider's bill), and pick a model with a long context from List models. Either way, a model that cannot call tools makes personas that seem to ignore you.

The model is the `model:` block of bots.yaml, which the page writes. By hand, two lines are needed, and the server must serve the default window of 131072:

```yaml
model:
  base_url: http://127.0.0.1:11434/v1
  id: your-model-id    # the id GET <base_url>/models lists
```

Ollama (set `OLLAMA_CONTEXT_LENGTH=131072` for the server):

```yaml
model:
  base_url: http://127.0.0.1:11434/v1
  id: your-model-id
  context_window: 131072
```

LM Studio (load the model with a context length of 131072):

```yaml
model:
  base_url: http://127.0.0.1:1234/v1
  id: your-model-id
  context_window: 131072
```

OpenRouter (the key is a file, never in bots.yaml):

```sh
printf %s "$KEY" > ~/.config/bots/openrouter_key; chmod 600 ~/.config/bots/openrouter_key
```

```yaml
model:
  base_url: https://openrouter.ai/api/v1
  id: your-model-id
  key_file: openrouter_key
  context_window: 131072
```

## Hosted providers

Two providers are hosted services bots knows by name. Their models come from pi-ai's catalog (`src/catalog.ts`), so an entry names only the model and how to reach it, and the Model tab lists the catalog's models instead of asking a server:

```yaml
model:
  kind: chatgpt          # your ChatGPT Plus or Pro plan
  id: gpt-6.2-sol
```

```yaml
model:
  kind: anthropic        # Claude, paid per use
  id: claude-sonnet-5-5
  key_file: anthropic_key
```

- `chatgpt` (`plugins/chatgpt`) uses Sign in with ChatGPT, OpenAI's own flow for other apps: Settings, Model, ChatGPT plan, Sign in with ChatGPT opens OpenAI's page, and the answer comes back to this computer on `127.0.0.1:1455`. From a browser on another computer (a phone on the tailnet) the page it ends on does not load: paste that whole address into the box on the Model tab. The sign-in is kept in `~/.config/bots/signin-chatgpt.json` (mode 0600) and refreshed by bots when it runs out, one refresh at a time across the whole process (a second request reads the token the first wrote); Sign out removes it, and a refresh under way at that moment is not written back. The lock is this process's own: another process reading the same file is not serialized with it. Use counts against the plan's limits, and a run past them fails as a refused account does. The entry takes no other keys. It reaches the OpenAI Responses API (`openai-responses`).
- `anthropic` (`plugins/anthropic`) takes an API key from console.anthropic.com in `key_file` (required), and reaches Anthropic's Messages API (`anthropic-messages`). A Claude.ai subscription is not offered: Anthropic does not let other apps sign in with one.
- For both, `context_window` defaults to the model's own window, up to 262144 (a larger one costs more per run), and may not be larger than the model's; `max_tokens` may not be larger than the model's longest reply; `images` defaults to whether the model takes pictures; and `thinking` must be `off` for a model that does not think. The check (State, Check now) asks Anthropic's model list with the key, and for a sign-in, that it still holds (refreshing it when it ran out).
- When a pi-ai update drops a model from its catalog, an entry that still names it runs on the successor `src/catalog.ts` names for it at the same price (`claude-sonnet-4-5` runs on `claude-sonnet-4-6`), and each start logs a WARN saying so until the Model tab saves a model. A dropped model with no successor there fails the start, as an unknown id does.
- A build's coding agent gets an Anthropic model with its key as it gets a server's. It does not get a ChatGPT sign-in: a build with `kind: chatgpt` fails and says so ([Builds](builds.md)).

The OpenAI API and the Gemini API with a key are OpenAI-compatible servers: the Model tab's OpenAI API and Gemini API buttons fill in `https://api.openai.com/v1` and `https://generativelanguage.googleapis.com/v1beta/openai`.

On the Model tab, the provider is a choice at the top. Moving to another provider removes the old one's keys from the entry (`base_url`, `key_file`, and the hand-written `compat`, `provider` and `api`) and keeps the model's own (`id`, `thinking`, `context_window`, `max_tokens`, `images`); a `compat` written as a block is changed by hand first. Every conversation moves to the new provider at its next run. The tab also asks whether LM Studio (`127.0.0.1:1234`) or Ollama (`127.0.0.1:11434`) answers on this computer (`POST /api/settings/model/detect`) and offers the one it finds.

## Providers and the models list

A model entry is read by a provider, a plugin that knows one kind of server or service. The core reads the keys every model has (`id`, `thinking`, `chat_thinking`, `context_window`, `max_tokens`, `images`) and owns the budget, the check and the runs; the provider reads the rest of the entry (for an OpenAI-compatible server: `base_url`, `key_file`, `compat`, `provider`, `api`) and tells the Settings page which fields to draw for them. `kind` picks the provider, and an entry without one is `openai`, the provider every house has ([`plugins/openai`](../plugins/openai/index.ts)). The other two are `chatgpt` and `anthropic` (Hosted providers, above).

Several models go in a `models:` list, each with a `name`, and `default_model:` names the one a persona runs on unless it picks another (Per-persona models, below). With one entry `default_model` may be left out. `model:` and `models:` are not both allowed, and `model:` is the same as a list of one entry:

```yaml
models:
  - name: local
    base_url: http://127.0.0.1:8000/v1
    id: your-model-id
  - name: hosted
    base_url: https://openrouter.ai/api/v1
    id: another-model-id
    key_file: openrouter_key
default_model: local
```

A name is lower case letters, digits and dashes, starting with a letter (at most 32), and no two entries share one. Every entry is checked at start as `model:` is, and an error names the entry (`models[1].base_url ...`). `models:` and `default_model:` are new keys, so code from before them refuses the file: see [Upgrading and downgrading](running.md#upgrading-and-downgrading).

Entries run side by side, so two more rules hold for a list. Pi Durable keeps a conversation's `provider` and model id, and one provider name is one server: an OpenAI-compatible entry that names no `provider` and reaches another server (or another key) than an earlier entry of its name is given `<provider>-<entry name>` (`house-hosted` above), the default entry keeping its own; an entry whose `provider` is written and taken by another server is refused, and so are two `anthropic` entries with different `key_file`s. Two entries of one provider and model id are one model to pi-ai: they may differ in `thinking` only, so one model can serve a quick persona and a thinking one.

## From a terminal

`bots model` prints the model this house uses, and exits 1 when it has none. `bots model list --kind anthropic` (or `chatgpt`) prints the ids that provider has. `bots model key anthropic_key` asks for a key without showing it and saves it in `~/.config/bots/`, readable only by you; it also reads one from a pipe, and never takes it as an argument. `bots model set` writes the default entry:

```sh
bots model set --kind chatgpt --id gpt-6.2-sol
bots model set --kind anthropic --id claude-sonnet-5-5 --key-file anthropic_key
bots model set --url http://127.0.0.1:1234/v1 --id the-id [--key-file openrouter_key] [--context 131072] [--thinking low]
```

While bots runs, `set` goes through the same routes and checks as the Settings page and restarts it; it refuses while another change waits there. While bots is stopped it writes bots.yaml through the same function. It exits 0 when the model is set, 1 when it is refused and 64 on a usage error.

Check the file before a restart with `node src/cli.ts config check` (add `--no-probe` to skip the request to the server). It loads bots.yaml as the runtime would and prints a verdict, the model it resolves to (never the key), the URL it asked and the status. It proves three things: the file is valid, the server answers and the id is listed. It does not ask the model anything, so it cannot tell whether the model calls tools or whether the server was given a context length of at least 98304; those two are set by hand (the server's own settings, and `context_window` here), and its success output says so in one line. Exit 1 means the file or its key file is wrong, exit 2 means the file is valid but the server is down, answers an error or a redirect, or does not list the id (it prints up to 20 of the ids it does list), exit 64 is a usage error. The Settings page's Check now makes the same request ([Settings Page](settings-page.md)). Restart bots after a change: the block is read at start.

| key | |
| --- | --- |
| `name` | in `models:` only, required: what `default_model` names |
| `kind` | optional, default `openai`: the provider that reads the entry's other keys |
| `base_url` | required; http or https, no user:password, query or fragment; ends at `/v1`, not at `/chat/completions` or `/models` |
| `id` | required; the id `GET <base_url>/models` lists |
| `key_file` | optional: a file name in `~/.config/bots/`, no folder; never a `.json` file (the sign-ins, `connections.json`, the push keys and plugins' state are JSON) or one of bots's own files there (`token`, `store.key`, `store`, `secrets`, `device-id`). The same rule holds for every key file a plugin names and for the Model form's key route (`isKeyFileName`, `src/secret-file.ts`). A key file holds one server's key: models may share one (the entries of one provider do), but a plugin's `key_file` (voice, embeddings) may name a model's file only when the plugin reaches that model's server (no `base_url` of its own is the house model's), and never another plugin's (`keyFileClash`, `src/settings-fields.ts`). The Settings page and Apply refuse a change that breaks this, so approving a changed file name cannot send one service's key to another; a bots.yaml that already breaks it still starts, with a WARN, and the page still stages other changes to it: only a change that sends the shared file's key to a server it did not reach before is refused (two addresses of one server, such as Tailscale Serve's and 127.0.0.1, look like two servers to the check). Absent: no key, and the placeholder `none` is sent as the bearer, which servers without a key ignore |
| `thinking` | optional, default `off`: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max` |
| `chat_thinking` | optional: the level of a run your own message starts (a chat, an answer on a surface, a spoken request, and Continue on such a run), when it should be another than `thinking`; "Thinking in chats" on the Model tab ([Quicker answers in chats](#quicker-answers-in-chats)) |
| `context_window` | optional, default 131072; at least 98304 with thinking off, 131072 with thinking on |
| `max_tokens` | optional, default `min(32768, context_window / 8)`; from 4096 up to a ceiling of the window (13312 at 98304, 16384 at 114688, 20480 at 131072, 48128 at 262144); at least 16384 with thinking on |
| `images` | optional, default false: the model takes image input |
| `compat` | optional: pi-ai's OpenAI-compatible flags, merged over `{supportsDeveloperRole: false, supportsStore: false}`; a key pi-ai does not know is an error |
| `provider` | optional, default `house`: a label Pi Durable keeps in every conversation; set it once and never change it |
| `api` | optional; `openai-completions`, the one API built in |

The keys from `base_url` on, other than `id`, `thinking`, `chat_thinking`, `context_window`, `max_tokens` and `images`, are the `openai` provider's. Unknown keys are errors, as everywhere in bots.yaml. `thinking: xhigh` and `max` get the `{<level>: "<level>"}` entry pi-ai needs.

The window and max tokens set where runs stop and compact: Pi Durable compacts in the background `min(65536, window / 4)` tokens before `window - max_tokens`, a run's tools stop at `window - 2 * max_tokens - min(65536, window / 4)` (`src/budget.ts`), the context stops being full of old reads at `clear = stop - max_tokens / 2` and is brought down to `clearTo = min(stop / 2, clear - 16384)` ([Sessions](runs.md#sessions): 114688 and 65536 at 262144 and 32768; 57344 and 32768 at 131072 and 16384; 43008 and 24576 at 98304 and 12288), and `session_compact_tokens` defaults to the lower of 100000 and four fifths of that line (an explicit value at or above the line is an error). At 262144 and 32768 these are the numbers of the [Sessions](runs.md#sessions) section. A persona's context right after a run is 4k to 15k tokens before any conversation, and a compaction's summary spends 0.8 of max tokens. The ceiling on `max_tokens` is the largest value for which that floor plus what compaction keeps stays under the session threshold: above it every run is followed by a save turn and a compaction, and the block is refused with the ceiling named. A window from 98304 to 131071 logs a WARN at start, and a run whose first look at its context is already past its stop line logs a WARN naming the persona. A thinking model needs `max_tokens` of 16384 or more: the compaction summary runs at the conversation's thinking level.

The key is the file `~/.config/bots/<key_file>`, read on every call, so a new key needs no restart. It is never in an environment variable of the runtime, so a persona's shell (which never passes `OMLX_API_KEY` or any `BOTS_*`) cannot read it, and the shell sandbox cannot read the folder. A build's coding agent gets it as `BOTS_MODEL_KEY` in its own sandbox environment. What a build says is cleaned of it (the agent's summary, every failure and check tail become `[model key]`), a pull request whose title or body would hold it is refused, and before the push the branch's patches and commit messages are scanned for it; if the key cannot be read at that point the scan fails closed and nothing is pushed. The scan catches accidents, not a key split, encoded or hidden on purpose: if a key may have leaked, rotate it. A key sent over plain http to a host that is not this computer logs a WARN at start.

Runs start only while `GET <base_url>/models` answers 200 and lists the id, with the same bearer a run sends (the key, or `none`), and a redirect is never followed. A server with no `/models` never comes up. `GET /api/status` (no token) keeps `model` (`ok`, `checking`, `unreachable`) and `model_error`, and says only `model_configured`; its sentences name no host, URL, model id or key file. The sentences that a restart fixes (no model block, an id the server does not list, a 4xx from `/models`) end with "then restart bots". `GET /api/model` (token) has `{configured, api, provider, id, base_url, thinking, context_window}` and never the key; the sidebar shows the id, as a link to the Model tab whose hover names the host. The probe does not check the key on a provider whose model list is public (OpenRouter): a run the server refuses with 401 or 402 is not a broken run. It marks the model down with "the model's server refused the key (401): fix the key file or the account, then restart bots" (or, for 402, "refused the account (402): add credit; the next run checks again in 30 minutes"), runs wait, and one notice says why. A 401 holds until the key file's key changes or bots restarts; a 402 is released after 30 minutes, and the next run is the check. The refused run sends no failure notice of its own, and "The model answers again" waits for a run that succeeded. A 403 is not a refusal of the key (a proxy or a content filter sends it too): it is a broken run of that conversation, and two in a row start its session over. 

A run that ends on another error of the server's holds the model too, so the runs behind it do not all fail against the same trouble: a rate limit (429), an error of the server's own (5xx), or no answer. The first hold is a minute, doubling with each failure in a row up to 30 minutes; an allowance that is used up (a plan's usage limit, an account's quota) holds 30 minutes, then an hour, then two; a longer wait the server names is kept to, five hours at most. The reason says when bots tries again ("the model's server answered that it takes no more requests for now (429); bots tries it again at 14:32"). The first two holds of a passing failure send no notice: the page's banner and the log say it. From the third, and at once for a used-up allowance, the owner gets the outage's one notice, and "The model answers again" when a run succeeds. What the failure costs and does not is in [Why a run failed](runs.md#why-a-run-failed).

One probe runs at a time, every 30 s while the model is down and every 5 minutes while it is up, and after a run that ends on a model error; one asked for while another is in flight runs once right after it. Where the model list is large, the probe downloads all of it every 5 minutes ([known issues](known-issues.md#model)).

`runs_per_hour` bounds persona runs only: upkeep, the weekly review, workers, builds, the checker and the judge do not count towards it. What bounds the model's whole use is the token caps ([Spend caps](#spend-caps)). The checker's level (`medium`) was measured on one model only (`test/checker-eval.ts`), and a hosted provider can serve any model its key allows to a build's coding agent, since the sandbox pins the host and port, not the path.

Changing the model: every conversation moves to the new provider and id at its next run, so old conversations are kept. What a restart that changes `provider` or `id` loses is durable work in flight: a run, or a compaction at its summarize step, fails `no_model` and its messages are settled unanswered. Restart for such a change only while `node src/cli.ts status` shows nothing running. Lowering `context_window` below the size of an existing continuous session blocks that session's save tools until it is compacted or restarted: lower it only after compacting, or expect fresh sessions.

With no model block the house starts with no model: the UI works, `GET /api/status` says `model: unreachable`, `model_configured: false` and `no model configured: choose one in Settings, Model (or add a model block to bots.yaml), then restart bots`, one notice says so, and runs wait: every message queues, and its run starts once a model is configured and bots is restarted. There is no default model, host or key, and `OMLX_BASE_URL`, `BOTS_MODEL` and `OMLX_API_KEY` are not read; `OMLX_API_KEY` and every `BOTS_*` name stay out of a persona's shell all the same.

## Per-persona models

`bots.model` in persona.md names an entry of `models:` (`bots.model: hosted`); with none, the persona runs on the default. The Setup page sets it under Limits when the house has two models or more ([Setup Page](setup-page.md)), and the admin can propose it on a card; it applies from the persona's next run, with no restart. A name bots.yaml does not have fails the persona's load, with the names it has: it never falls back to the default, since a persona put on a local model for privacy must not move to a hosted one without the owner's word.

What runs on the persona's model: its runs, its workers, its session's upkeep (the save turn and Pi Durable's compaction summary) and its weekly review, each at that entry's `thinking`. Its context lines are its model's own: the stop and clear lines of a run come from that entry's window and max tokens, Pi Durable compacts at them (its per-model compaction overrides, keyed `provider/id`), and its session's upkeep threshold is that model's default (`session_compact_tokens`, when set, holds for every model and must be below each entry's stop line). Its Setup page shows its context against its model's window.

What stays on the default: the browser's checker, the call checker (the words check), the goal judge and builds. The checks are controls whose level was measured on one model ([known issues](known-issues.md#model)); moving a persona to a smaller or cheaper model must not weaken the check of its own steps. A build's coding agent gets one model and its key in its sandbox, pinned to that server's host and port, and a second key there is a second secret to leak. So a persona put on a local model for privacy still has its browser forms, its goal replies and its calls' arguments read by the default model: put that persona on the default, or make the default local, when that matters ([known issues](known-issues.md#model)).

A session that moves to another model goes on there: pi-ai carries a transcript across providers, and the next run's configure sets the new model. When the session's size is at or past the new model's upkeep threshold (a model with a smaller window), it starts over instead, as a change of mode does (`EVENT session-new`, the thread's divider says "it moved to a model with less room"): compacting it would ask the new model to summarize more than it holds. The same holds when the default changes.

The default model's probe holds every run while it is down (the checks run on it). Each other entry a loaded persona names is probed with it, one after another (every 30 s while one is down, else every 5 minutes, and after a run on it ends on a model error); while one does not answer, only its personas and their workers wait (`EVENT model-held`), with one notice when it goes down and one when it answers again, and the other personas run. A refused key on such a model (401, 402) holds it as the default's does, until the key changes or for 30 minutes, and is one outage as the default's is: a 402 that comes back at each half-hour re-check says nothing new, and its "answers again" waits for a run on it that succeeded. Its outage is kept in memory only: a restart during it says it again. `concurrency` is the house's: personas on different servers still share its slots, so two local servers do not run two generations at once unless `concurrency` is 2 or more.

Spend is counted as before: a call is charged to the persona whose conversation it is, whichever model served it, and the price is that model's ([Spend caps](#spend-caps)).

### Quicker answers in chats

`chat_thinking` lets a chat answer sooner while everything else keeps thinking: with `thinking: high` and `chat_thinking: low`, a run your own message starts asks for `low`, and a schedule's, a task's, a goal's, a teammate's message, a weekly review and upkeep ask for `high`. Absent, chats think as the rest do. It is a key of a model entry, so in a house with a `models:` list each entry has its own, and a persona follows the entry it runs on (`bots.model`). A message you send into a run that is already going is answered at that run's level. The two levels share one conversation: some servers keep their prompt cache per level, so the first answer after a switch may read the prompt again. A level above off in either key needs the window and the longest reply that thinking needs. An older bots that does not know the key refuses to start on it: take it out before going back to one.

## Spend caps

Every call the house makes to its model is counted: persona runs, workers, session upkeep and the weekly review, Pi Durable's compaction summaries, the browser's checker and the call checker, the goal judge, and a build's coding agent (from the usage in its JSON log). The count is tokens as the provider reports them: input, output and cache writes, and not cache reads. A cache read repeats the whole prompt on every turn of a cached session and costs a tenth of fresh input or nothing, so counting it would make a cap mostly a measure of context size. The price is the call's whole price, cache reads included, as pi-ai works out from the model's catalog entry: the hosted providers have one, so the page shows "about $1.25" beside the tokens; an OpenAI-compatible server has none, and the page shows tokens only. A call is charged to the house and, when bots knows whose it is, to a persona: its own conversation's, a worker's parent, the persona a check or a judge call was made for, the persona that asked for a build. The embeddings plugin calls its own server, not the house's model, and is not counted.

The count is `runs/spend.json`, one file with a line per local day for the house and each persona, written after every call and read at start, so a restart keeps it. It holds the last 62 days and drops older ones, so it does not grow. An older release ignores the file. A `spend.json` that does not parse is not counted from zero, which would lift every cap mid-month: bots moves it aside to `spend.json.corrupt-<time>`, writes a fresh count with `lost` set to the day, and until midnight (a daily cap, the house's or a persona's) and the first of next month (`monthly_tokens`) every cap that is set counts as reached, the page shows it as reached, and the owner gets one notice that says so. Taking a cap out lets work go on. The count is synced to disk on every write.

Three caps, each a whole number of tokens and each off until it is set:

- `daily_tokens` in bots.yaml: the house's tokens in a local day.
- `monthly_tokens` in bots.yaml: the house's tokens in a calendar month.
- `bots.daily_tokens` in persona.md: one persona's own tokens in a day, on top of the house's (`daily_tokens: null` is none of its own).

A cap is checked when work is about to start, never during a run: a run that started under it finishes, and so can go past it. At a cap, work nobody asked for just now does not start: a schedule's or a job's message, a message from another persona, a task from a persona, a goal's next round, a request an agent passed on over MCP ([Agents](agents.md)), the weekly review, and workers and builds asked for by such a run. The owner's own work always starts: a message, Run now, feedback, the first round of a goal the owner set, a Continue the owner pressed, an answer on a card or a surface, a spoken request, a session's upkeep, and workers and builds an owner's run asked for. Upkeep runs at a cap on purpose: it is one save turn and a compaction for a session already past its threshold, and holding it would leave the session over the line, so the owner's next message would run in a context that is full. What waits keeps its place in the queue and its messages in the inbox, and starts when the day (or the month) turns or the cap is raised. A persona's own cap holds only its work; the house's holds every persona's.

When a cap is reached the owner gets one notice (`spend-house-day-<date>`, `spend-house-month-<YYYY-MM>` or `spend-<persona>-day-<date>`), and nothing when it resets. From 80% of a cap Home shows a soft note, and a warmer one at the cap, with a line per cap that links to where it is set; the persona's sidebar line says "used its tokens for today" or, with work waiting, "waiting: the token cap is reached". `GET /api/personas` carries `spend: {today, month}` for the house and `spend` on each persona, each `{tokens, cost, cap, level}` with `level` `ok`, `near` (80%) or `reached`. Settings, Model has a Tokens used card (today, this month, today by persona); the house's caps are edited under Settings, General, Limits, and a persona's on its Setup page under Limits.

`daily_tokens`, `monthly_tokens` and `bots.daily_tokens` are new keys: older code refuses a house that has them ([Upgrading and downgrading](running.md#upgrading-and-downgrading)).
