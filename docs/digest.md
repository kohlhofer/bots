# House Digest

Once a week the `digest` plugin sends you a notice that sums up the house: each persona's runs of the last seven days and how they ended, how often its conversation was summarized, how often its context filled up, and the schedules that have stopped firing. A persona can recall only its own runs; this is the one view of all of them, and it costs no model call.

Asked to, it also sends one notice a day: what each persona made that day and what of it waits on you, with links into the page ([The day](#the-day)). It too is built from the run records and the house's own state, with no model call.

## Turn it on

```yaml
digest: {}
```

The plugin is bundled: a `digest:` block in bots.yaml loads it whether or not `plugins:` lists it. The Settings page's General tab offers it while the block is absent: saving any of its fields stages the block, which loads it at the restart. Every field is optional:

- `at`: when the weekly notice is sent, a cron expression in this computer's time. Default `0 18 * * 0`, Sundays at 18:00.
- `stale_days`: how many days a persona with a schedule may go without a scheduled run before the digest lists the schedule as not firing, 1 to 60. Default 7.
- `daily`: `true` sends the daily notice too. Default `false`.
- `daily_at`: when the daily notice is sent, a cron expression in this computer's time. Default `0 18 * * *`, every day at 18:00: by then the working day is over, so the notice tells the whole of it, and there is still an evening to answer what waits. A morning time (`0 8 * * *`) reports the day before instead. It does nothing while `daily` is not `true`.

An older bots refuses a bots.yaml with a `digest:` block, and a bots from before the daily notice refuses `daily` and `daily_at` (`digest.daily is not a field`). So add them once the new code runs, and take them out (or the whole block) before going back (expand then contract: [Upgrading and downgrading](running.md#upgrading-and-downgrading)).

## What it says

```
The week in the house, Nov 29 to Dec 6.

- Ops (ops): 1 run: 1 ok.
- Webmaster (web): 3 runs: 1 ok, 1 failed, 1 stopped; 1 worker; summarized 1 time; context full in 1 run.
- No runs: idle.

Schedules that have not fired in 7 days:
- Webmaster (web): 0 7 * * *
```

A run counts under its persona when the owner, a message, a schedule, Run now or Continue started it; failed counts a run that failed, timed out or was interrupted. Session upkeep and the weekly review are bots' own turns: they are not counted as runs, but the summaries they made are. A worker's run counts under its parent as a worker. A schedule is persona.md's `bots.schedule` or a repeating entry of the persona's own schedule.json, and it fired when a run started by a schedule began within `stale_days`.

## The day

```
The day in the house, Dec 4.

[Ops (ops)](#/p/ops)
- Needs you: 2 cards wait for your answer. [Approvals](#/approvals)
- Needs you: A run ended at its time limit. [See the run](#/runs/01KB.../2026-12-04)
- Needs you: Asks you about the task "Rotate the keys". [Open it](#/board/01KB...)

[Webmaster (web)](#/p/web)
- "Updated the pricing page and pushed it" [See the run](#/runs/01KB.../2026-12-04)
- Finished the task "Footer links". [Open it](#/board/01KB...)
- Opened a pull request, "Fix the footer": https://github.com/owner/repo/pull/3
```

Each persona that made something since the last daily notice, or has something waiting on you now, gets its name (a link to its chat) and its lines, what waits first. The page draws each `[words](#/...)` as a link that opens there. What waits on you:

- the cards and held notes of the persona on the Approvals page (`waiting()`, plugin API 13), counted, with a link to Approvals;
- its runs that failed, timed out or were interrupted, a worker's under its parent, the newest three with a link to each and a count of the rest;
- its pause, if you paused it, with a link to its chat where Resume is;
- the failure mute, when it holds the persona ([Failure mute](runs.md#failure-mute)), with a link to Unmute in its chat;
- a spend cap that holds its work ([Spend caps](model.md#spend-caps)), with a link to its Setup page;
- what another plugin says waits on you (`report`, API 13): the Board's tasks that are blocked on your answer or wait for your review.

What it made: its runs that ended well, the newest three, each as the first line of the run's last answer in quotes (at most 120 characters, its Markdown and links taken out, so a persona's words never read as a link of bots') with a link to the run, and a count of the rest; what another plugin says it did (the Board's tasks it finished); and the pull requests its builds opened. Session upkeep, the weekly review and workers' own runs are not listed as made. A day with nothing to list sends nothing.

## How it runs

The plugin's sweep hook looks at the time on every sweep. Its state is `runs/digest/state.json`, the time of the last digest and, while `daily` is on, of the last daily notice. On the first start with the block (or the first with `daily` on) it only writes the time; after that, once the cron has fired since the last digest, it sends one notice (id `digest-<date of the fire>`, so a crash between the send and the state write does not send it twice) and writes the time. A bots that was stopped through the fire sends it at the next start. The daily notice works the same way with its own time and the id `digest-day-<local date of the fire>`, so it goes once a day across restarts; it covers the time since the last daily notice, at most the day before the fire, and on a quiet day it only writes the time. Turning `daily` off drops its time, so turning it on again starts afresh. It reads the run records (`runs(since)`, API 8), the personas, the cards and the other plugins' lines through the plugin API (API 13) and writes nothing but the notices and its state file.
