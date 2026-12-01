# The House

## Attachments

The owner uploads with `POST /api/files` (raw bytes, the name in `X-Filename`, at most 20 MB: png jpg gif webp heic pdf txt md csv json mp4 mov, checked against their first bytes) into `work/uploads/<ulid>/<name>` (at each start, an upload over 30 days old that no message, memory.md or text file in work/ names is removed and logged; nothing is removed when a place it must read cannot be read), and `POST /api/messages` takes `attachments`, at most 8 work/ paths. `bots_send` takes them too. A run's prompt lists each message's attachments, and gives the model up to 8 of the images, scaled. `GET /api/files?path=work/...` serves a file with the token; the page fetches it and shows a blob URL.

## Files in work/

work/ is the one folder a persona's sandboxed shell and the unsandboxed runtime both write, so the shell can swap any folder in it for a symlink at any moment, between a check and a use. A path the runtime got from a check (`confine` in `src/house.ts`) is therefore never opened, written or handed to a program. Every read and write of a work/ path goes through `readConfined`, `openConfined`, `writeConfined`, `statConfined`, `listConfined` or `removeConfined` (src/house.ts): the file tools, `/api/files` and uploads, message attachments and the images shown to the model, browser screenshots, a worker's brief.md and report.md, recall's index of work/, the upload sweep's removals, and plugins through `env.readFile`, `env.writeFile`, `env.stat` and `env.image`. Node has no `openat`, so the process's working folder stands in for a directory fd: from work/ down, each name is lstat'ed in the folder already entered (a symlink refuses), entered with a one-name `chdir`, and the folder entered must be the inode the lstat saw (a swap in between is refused with "changed while it was being opened"). The last name is then one lookup in a folder inside work/: a read opens it with `O_NOFOLLOW|O_NONBLOCK` and takes a regular file only, a write goes to a dot temp file (`O_EXCL|O_NOFOLLOW`) renamed over the name, and a missing folder on the way is made with a one-name `mkdir`. A folder swapped after it was entered changes nothing: the write lands in the real folder, which is inside work/. The section is synchronous and puts the working folder back before anything else runs; the runtime uses absolute paths everywhere (the house root is a realpath), which this relies on. imagegen and videogen are never given a work/ path: their inputs are copied into a private temp folder through `env.readFile`, the CLI writes there, and the result goes into work/ through `env.writeFile`. `test/confine-race.test.ts` swaps a folder at each step of the walk and runs a process that flips one between a folder and a symlink to an inbox all the while.

## The House

| File | Written by |
| --- | --- |
| `personas/<id>/persona.md` | The owner, or an approved admin proposal |
| `personas/<id>/schedule.json` | `bots_schedule_set` and `bots_schedule_remove` |
| `personas/<id>/skills/<name>.md` | `bots_skill_save` and `bots_skill_delete`; the owner deletes from the web page and imports with `skill import` |
| `runs/YYYY-MM-DD/<run>.json` | the runtime, in the record shape of the daemon bots replaced plus `runtime`, `conversation_id`, `submission_id` |
| `runs/skill-changes.jsonl`, `runs/skill-use.jsonl`, `runs/feedback.jsonl` | the skill tools, the owner's deletes and restores, and archiving; `bots_skill_read`; the owner's Good and Not right |
| `personas/<id>/problems.jsonl` | the runtime, for the skill and memory saves given a problem, `bots_problem_outcome`, and a problem that came back or has evidence; append-only, never pruned (see [Problems](learning.md#problems)) |
| `runs/memory-changes.jsonl`, `personas/<id>/memory.history/<mem id>.md` | `bots_rewrite_memory`: one line per rewrite that changed memory.md (`{id, at, persona, by, run?, review?, before_chars, after_chars, dropped, shrink?, snapshot?, diff}`) and the old file, the newest 8 or any under 14 days. `dropped` lists lines the rewrite left out, annotated `keep` (`recent`, `work`, `task`); it only informs, nothing is carried back or refused. Activity shows each rewrite (kind `memory`) |
| `runs/tool-changes.jsonl` | the Setup page's tool switches: one line per change (`{id, at, persona, by: "<owner id>", via: "setup", tool, action, before, after, warnings}`, the tool lists before and after and the sentences in force when it was written); read with a cap for Activity |
| `runs/outcomes.jsonl` | the runtime, once per persona per weekly review: the scorecard (see [Weekly Review](learning.md#weekly-review)); never pruned |
| `runs/connections/<local date>.jsonl` | the broker: one line per call of a connection, never pruned (see [Connections](connections.md)) |
| `runs/proposals/{pending,done}/` | the admin's tools and the owner's answers |
| `runs/surfaces/<persona>/<id>.json` | the surface tools and the owner's answers (see [Surfaces](surfaces.md)); pruned at start 90 days after answered or expired |
| `runs/proposals/mcp/{pending,done}/` | MCP approval cards and their answers |
| `runs/proposals/script/{pending,done}/` | script cards and their answers |
| `runs/proposals/limit/{pending,done}/` | rate cards, continue cards (a goal's rounds among them) and their answers |
| `runs/proposals/about/{pending,done}/` | About you cards and their answers |
| `runs/proposals/browser/{pending,done}/` | browser cards (a form the owner's words do not cover) and their answers |
| `about-<owner id>.md` | the owner on the About you tab of Settings, and a line the owner approves on a card |
| `runs/workers/<id>.json` | `bots_spawn` |
| `runs/builds/<id>.json`, `.log`; `builds/` | `build` and the build phases (the clone and each build's worktree) |
| `runs/jobs/<id>.json` | the runtime: one per scheduled script's fire, with its result |
| `runs/goals/<persona>.json` | the runtime, on the owner's goal, end and resume and on each round and verdict |
| `runs/tasks/<id>.json` | the task tools, the sweep and the owner's Board; never pruned |
| `runs/embeddings/vectors.sqlite` | the embeddings plugin: one vector per text recall indexes, with its model; a text gone from recall is deleted ([Search by meaning](learning.md#search-by-meaning)) |
| `scripts/<name>` | The owner, or a script card the owner approved; a persona has no way to write here |
| `work/<persona>/browser/<ulid>.png` | the browser tool's screenshots |
| `runs/.srt-shell/` | the shell tool: each running command's srt settings and process group, removed when it ends |
| `runs/pi-bots.sqlite` | Pi Durable: conversations, transcripts, run state |

persona.md takes an optional `name` (a display name for people, one line of at most 40 characters, like `Chief of Staff`; the web page shows it in place of the id, the run's prompt says "You are Chief of Staff (id chief)", and the id stays the address everywhere: `bots_send`, URLs, the API), `description` and a `bots:` block (`schedule`, `runs_per_hour`, `turns` (tool rounds a run may take), `timeout`, `session` (`continuous` or `fresh`), `reflect` (`weekly` or `off`), `tools` from `shell`, `build`, `tasks`, `script_propose` and `browser` and the tools of the installed plugins (the owner's `oc`, `kb_search`, `vox`, `check`, `imagegen` and `videogen` come from the plugin `local-tools`; give a persona with `videogen` a `timeout` of 15m or more), `mcp`, `workers: {daily, tools}`, `jobs` (see [Scripts](scripts.md)), `shell` (see [Shell](shell.md))). A name in `tools` that nothing gives loads with a warning and is not offered (see [Plugins](plugins-core.md)); a core tool that is not an opt-in fails the load. `mode`, `permission` and `budget` are retired: they load with one warning per level until the live files drop them, and a proposal may not add one; any other unknown key fails the load. `house-template/` holds a fresh house. bots.yaml's `runs_per_hour`, `turns` and `timeout` set the house's defaults for those keys (15, 40 and 15m when unset); each is at least 1. Workers, session upkeep and the weekly review keep 40 turns whatever the persona's `turns` says. A proposal that raises one of the three says from what to what.

The persona `admin` is the one that changes the cast, and only by asking. It holds the house and surface tools, `read_file` and `list_files`, and eight of its own: `bots_persona_read(persona?)` (the cast, or one persona.md whole), `bots_persona_options()` (every key, tool and MCP server a persona may have, with defaults and rules), `bots_persona_propose(persona, content, reason)` (a complete new persona.md, shown to the owner as a diff on a card in `runs/proposals/pending/`), `bots_persona_delete(persona, reason)` (only when the owner asked for it in a message of the same run; an approved delete moves the folder to the archive), `bots_app_propose` and `bots_git_propose` (see [Connections](connections.md)), `bots_settings_read()` and `bots_settings_propose(set?, model?, why)` (see [Settings Page](settings-page.md#admins-settings-cards)). Nothing changes until the owner approves the card. It gets no opt-ins, workers or MCP tools.
