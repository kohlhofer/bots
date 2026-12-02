# House Digest

Once a week the `digest` plugin sends you a notice that sums up the house: each persona's runs of the last seven days and how they ended, how often its conversation was summarized, how often its context filled up, and the schedules that have stopped firing. A persona can recall only its own runs; this is the one view of all of them, and it costs no model call.

## Turn it on

```yaml
digest: {}
```

The plugin is bundled: a `digest:` block in bots.yaml loads it whether or not `plugins:` lists it. The Settings page's General tab offers it while the block is absent: saving When or Quiet schedule after stages the block, which loads it at the restart. Both fields are optional:

- `at`: when it is sent, a cron expression in this computer's time. Default `0 18 * * 0`, Sundays at 18:00.
- `stale_days`: how many days a persona with a schedule may go without a scheduled run before the digest lists the schedule as not firing, 1 to 60. Default 7.

An older bots refuses a bots.yaml with a `digest:` block (expand then contract: [Upgrading and downgrading](running.md#upgrading-and-downgrading)); take the block out before going back to one.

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

## How it runs

The plugin's sweep hook looks at the time on every sweep. Its state is `runs/digest/state.json`, the time of the last digest. On the first start with the block it only writes that time; after that, once the cron has fired since the last digest, it sends one notice (id `digest-<date of the fire>`, so a crash between the send and the state write does not send it twice) and writes the time. A bots that was stopped through the fire sends it at the next start. It reads the run records through the plugin API (`runs(since)`, API 8) and writes nothing but the notice and its state file.
