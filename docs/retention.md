# Retention

bots prunes very little. A house is a folder of files, and most of what grows is read again later: by recall, by the weekly review, by the checks a browser step makes, or by a rule that looks back a few days. This page lists every store, what reads it, what is safe to delete by hand and what is not.

There is no retention setting and no code that prunes these stores. The only sweeps are the ones named at the bottom. Sizes are what one house showed after 16 days with 12 personas; they are a rough guide, not a limit.

Stop bots before you delete anything by hand, and keep a copy of what you remove.

## Stores that grow

| Store | Read by | If you delete it | Seen | By hand |
| --- | --- | --- | --- | --- |
| `runs/pi-bots.sqlite` and its WAL | Pi Durable: every run, recovery, transcripts, sessions | everything durable goes | 42 MB and 4 MB | Never. Pi Durable has no API to prune it, and removing rows breaks recovery and archived sessions. |
| `runs/YYYY-MM-DD/*.json` | recall (run and compaction summaries), the weekly review (28 days), the cast (29 days), the Retry and thread upkeep lines (today), transcripts | recall and history | 4 MB, 923 files | Not advised: recall and the review read them. |
| `personas/*/inbox/done/` and `owner/inbox/done/` | recall, chat threads, the browser checker's view of the owner's words, Continue originals, id checks for fixed-id notices, the upload sweep's reference checks | duplicate notices, lost recall, uploads swept once nothing names them | 5.6 MB, 1,427 files | Not advised. |
| `runs/proposals/*/done/` | `readDoneScriptCards` (a job's `approved_at` decides when it may fire), card id checks on rerun, Approvals | job firing and idempotency | 288 KB | Never for script cards. |
| `runs/browser/commits.jsonl` | every form check (the 6-day rule, read whole, fails closed) and the cards | the 6-day rule and the cards | under 12 KB | Never while the rule matters. |
| `runs/browser/<date>.jsonl` (decisions) | nothing in the code reads it: only the decision log writes it | the audit trail | under 12 KB | Yes. |
| `runs/decisions/<YYYY-MM>.jsonl` | a run's page, the month the run started and the next | that month's record of why things ran without a card; nothing else reads it | new; one line per gated call, card or checked step | Yes, months you no longer need. |
| `runs/grants.json` | the gate, on every call that would make a card; the Approvals page | every standing grant: those calls ask on cards again | new | Revoke on the Approvals page instead. |
| `runs/grants/undone.jsonl` | Activity (which uses were undone) and the Undo route (refuses a second) | a second Undo of the same use | new | Not advised within 14 days of the use. |
| `runs/grants/<date>.jsonl` | the gate's hourly cap (the last hour) and the Approvals page's uses today | the cap and the count; nothing else | new | Yes, files older than two days. |
| `runs/connections/<date>.jsonl` | the Apps page reads the newest 14 date files, the last 256 KB of each | the audit trail; what the page shows does not change past the newest 14 | 76 KB | Yes, files past the newest 14. |
| `runs/spend.json` | the spend caps at every start and every call ([Spend caps](model.md#spend-caps)) | today's and this month's counts start from zero, so the caps allow a full day and month again | one line per day and persona, cut to the last 62 days by bots | Not advised while a cap is set. |
| `runs/opencode-orphans.done` | each start, to skip the opencode-era scan of every run record | the next start scans every record once and writes it again | under 100 bytes | Yes, at the cost of one slow start. |
| `runs/tasks/*.json` | the sweep, the daily `task_create` count, `task_list`, `GET /api/plugins/tasks/tasks` | the Board and `task_list` | 16 KB | Not advised. |
| `runs/jobs/*.json` | `fire()` looks at a claim only for fires due within 10 minutes, and `recover()` reads claims without a result | nothing, for a finished claim | none yet | A finished claim (one with a `result`) older than a day, yes. Never one without a result. A job every minute leaves 1,440 files a day. |
| `runs/builds/<id>.log` | the build transcript in the UI | the old transcript shows only the outcome | 10 MB for 8 builds | Yes, the log of a build that is done or failed. |
| `runs/builds/<id>.json` and `builds/repo` | build counts, `build_status`, the queue, the next build | the counts; the clone is made again | small and 3.6 MB | The `.json` never. The clone only when no build runs. |
| `runs/skill-changes.jsonl` | `/api/feed` (the whole file) | Activity; archived skill text survives only here | 364 KB | Never. |
| `runs/skill-use.jsonl` | skill reads, the stale (30 days) and archive (90 days) rules, probation (the last 2 MB) | earlier archiving | 5.5 KB | Not advised. |
| `runs/feedback.jsonl` and `runs/outcomes.jsonl` | the review digest, the scorecards, the problems' evidence, the "since" section | the scorecards | 4 KB and 8 KB | Not advised. |
| `runs/memory-changes.jsonl` and `personas/<id>/memory.history/` | `/api/feed` (the last 2 MB), recall (the last 16 MB); that folder is already cut to the newest 8 or under 14 days | recall of dropped memory lines | 268 KB | The ledger never; it is what recall of dropped lines reads. |
| `personas/<id>/memory.archive.md` | recall, the Setup page, the weekly digest, the upload sweep (a file over 8 MB makes the sweep remove nothing) | recall of archived memory lines | new | Yes, lines you no longer want recalled; no prompt reads it. |
| `personas/*/problems.jsonl` | Not right runs, the digest, Setup, saves | the correction record, which is append-only by design | 8 KB | Never. |
| `runs/tool-changes.jsonl` and `runs/workers/` | Activity and workers | the audit trail | small | Not advised. |
| `work/<persona>/browser/*.png` | messages may name them | a message that names one shows nothing | not measured | Only what no message names. |
| `work/uploads/` | the upload sweep | | | See below. |
| `work/results/<persona>/` | a cut result's line names its file | reading on past a cut | one file per cut result | Yes; files over 7 days old go at that persona's next cut. |
| `~/Library/Logs/bots.log` (the launchd template's stdout and stderr) | the owner, by hand | nothing | 5.2 MB after 17 days | Yes. bots rotates it itself (below). |

## What is swept

bots removes these on its own, each time it starts, and logs every file:

- `work/uploads/<id>/`: an upload over 30 days old that no message, `memory.md` or text file names.
- Surface files in `runs/surfaces/`: 90 days after the surface was answered or expired.
- `/tmp/bb-*` (a browser's socket folder) older than 24 hours, `/tmp/bs-*` (a container shell's) older than 60 minutes, and the sandbox's `srt-*.json` settings files with no marker, older than 60 minutes.
- `personas/<id>/memory.history/` is cut to the newest 8, or to what is under 14 days old.

And while it runs: `work/results/<persona>/` loses its files over 7 days old each time a result of that persona is cut ([Long results](house.md#long-results)).

The log is the one store bots trims while it runs (`src/log.ts`). When its stdout is a regular file it can name (the launchd template's `~/Library/Logs/bots.log`, matched by inode, or what `/proc/self/fd/1` names on Linux), a log past 8 MB is copied to `bots.log.1`, replacing the copy before it, and cut to nothing in place, so the two stay under 16 MB. An ERROR or WARN line identical to one written in the last 10 minutes is counted instead of written, and the count is one line when the 10 minutes end. A journal (the systemd unit) or a terminal is never rotated: journald keeps its own limits. A stdout opened without append (a shell's `>`, not `>>`) is cut once, then rotation stops with a WARN until a restart.

## Where the limits are written down

[Known issues](known-issues.md) says per area what is never pruned and what that costs: [Browser and checker](known-issues.md#browser-and-checker), [Connections and secrets](known-issues.md#connections-and-secrets), [Tasks](known-issues.md#tasks), [Scripts and jobs](known-issues.md#scripts-and-jobs), [Builds](known-issues.md#builds), [Sessions and compaction](known-issues.md#sessions-and-compaction), [Memory, skills and weekly review](known-issues.md#memory-skills-and-weekly-review) and [Attachments and the house](known-issues.md#attachments-and-the-house).
