# The house

Everything bots knows is a file here. The installer made it, and `bots init <folder>` (or `node src/cli.ts init <folder>` in a clone) makes another like it.

- `bots.yaml`: settings.
- `personas/<id>/persona.md`: frontmatter with `description` and a `bots:` block (schedule,
  runs_per_hour, turns, timeout, tools, workers, jobs); the body is the persona's system prompt. `tools` opts in to
  `shell`, `build`, `tasks`, `script_propose` and `browser`. More tools appear there after a plugin is listed in `bots.yaml` ([plugins](https://github.com/kohlhofer/bots/blob/main/docs/plugins.md)); `workers: {daily: N}` lets the persona hand a task to a
  worker with `bots_spawn`. Older files may carry `mode:` and `permission:`; both load with a warning.
- `scripts/`: programs a persona's `bots.jobs` runs on a cron, put here by hand or from a script card you approved (`bots_script_propose`). A persona cannot write this folder.
- `personas/builder/`: turns capability requests into briefs for `build` and reports the pull requests.
- `personas/admin/`: the persona that writes persona files by proposing them, and proposes
  deleting a persona when the owner asks; the owner approves each proposal in the web UI.
- `archive/personas/`: deleted personas, each directory as it was. Move one back to
  `personas/` to restore it.
- `personas/<id>/memory.md`: the persona's notes, appended by `bots_remember` and replaced by
  `bots_rewrite_memory`, which keeps the previous file as `memory.prev.md`.
- `personas/<id>/schedule.json`: the persona's own schedules, set with `bots_schedule_set` and
  `bots_schedule_remove`.
- `personas/<id>/inbox/*.md`: messages waiting for the persona; `inbox/done/` once handled.
- `owner/inbox/*.md`: messages, questions and failure notices for the owner (a house that already has an `alex/` folder keeps `alex/inbox/`, and its profile is `about-alex.md`).
- `about-owner.md`: the profile every persona sees, which personas add to only through a card the owner approves.
- `runs/YYYY-MM-DD/<run>.json`: one record per run.
- `runs/builds/<id>.json` and `.log`: builds and their coding agent's events; `builds/`: the repo clone and each running build's worktree.
- `runs/workers/<id>.json`: worker requests. `work/workers/<id>/`: a worker's folder, with its
  `brief.md` and `report.md`.
- `runs/proposals/{pending,done}/<id>.json`: persona proposals.
- `runs/proposals/mcp/{pending,done}/<id>.json`: approval cards for MCP tools that change things.
- `runs/proposals/limit/{pending,done}/<id>.json`: cards for a persona past its hourly rate and for a run stopped at its timeout or turn cap.
- `runs/pi-bots.sqlite`: the runtime's durable state (conversations, transcripts, run state).
