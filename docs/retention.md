# Retention

bots prunes very little. A house is a folder of files, and most of what grows is read again later: by recall, by the weekly review, by the checks a browser step makes, or by a rule that looks back a few days. This page lists every store, what reads it, what is safe to delete by hand and what is not.

The one retention setting is bots.yaml's `session_keep_days` ([The session store](#the-session-store)). The only sweeps are the ones named at the bottom, the session store's among them. Sizes are what one house showed after 16 days with 12 personas; they are a rough guide, not a limit.

Stop bots before you delete anything by hand, and keep a copy of what you remove (`bots backup` copies the whole house, [Backup and restore](running.md#backup-and-restore)).

A state file that does not parse (`runs/spend.json`, a goal, a limit card, an approval card, a run record, a worker request) is never read as empty and overwritten: bots moves it aside to `<name>.corrupt-<time>` beside it, logs a WARN in the log of the house it is in and gives that house's owner one notice naming the new name. What it held is not shown until it is put back by hand; delete the `.corrupt-` file once you have looked at it.

## Stores that grow

| Store | Read by | If you delete it | Seen | By hand |
| --- | --- | --- | --- | --- |
| `runs/pi-bots.sqlite` and its WAL | Pi Durable: every run, recovery, transcripts, sessions | everything durable goes | 42 MB and 4 MB | Never: bots prunes it itself (below). Removing rows by hand breaks recovery and sessions. |
| `runs/transcripts/<date>.jsonl` | recall, and the page of a run whose session was pruned | recall of what pruned runs said and did, and their pages show nothing | one JSON line per pruned run, the text recall indexes | Yes, at that cost. |
| `runs/YYYY-MM-DD/*.json` | recall (run and compaction summaries), the weekly review (28 days), the cast (29 days), the Retry and thread upkeep lines (today), transcripts | recall and history | 4 MB, 923 files | Not advised: recall and the review read them. |
| `personas/*/inbox/done/` and `owner/inbox/done/` | recall, chat threads, the browser checker's view of the owner's words, Continue originals, id checks for fixed-id notices, the upload sweep's reference checks | duplicate notices, lost recall, uploads swept once nothing names them | 5.6 MB, 1,427 files | Not advised. |
| `runs/proposals/*/done/` | `readDoneScriptCards` (a job's `approved_at` decides when it may fire), card id checks on rerun, Approvals | job firing and idempotency | 288 KB | Never for script cards. |
| `runs/browser/commits.jsonl` | every form check (the 6-day rule, read whole, fails closed) and the cards | the 6-day rule and the cards | under 12 KB | Never while the rule matters. |
| `runs/browser/<date>.jsonl` (decisions) | nothing in the code reads it: it keeps each checked step's detail (the control, the form's field names, the owner's verified words) beside its line in the decision log | the audit trail | under 12 KB | Yes. |
| `runs/decisions/<YYYY-MM>.jsonl` | a run's page (the month the run started and the next); from the end backwards: a grant's hourly cap (the last hour), the Approvals page's uses today, Activity's Allowed and which uses were undone (14 days), and the Undo route | that month's record of why things ran without a card; the current month's and the last 14 days' also the grants' uses, their counts and their Undo | new; one line per gated call, card or checked step | Months older than the last two, yes. Never the current month while a grant is used: its hourly cap would start from zero, and a second Undo of a use would be allowed. |
| `runs/grants.json` | the gate, on every call that would make a card; the Approvals page | every standing grant: those calls ask on cards again | new | Revoke on the Approvals page instead. |
| `runs/grants/undone.jsonl` | Activity and the Undo route, for presses from before the decision log held them; no longer written | a second Undo of such a use | new | Yes, once it is 14 days old: nothing then lists its uses. |
| `runs/grants/<date>.jsonl` | the uses from before the decision log held them: Activity's Allowed (14 days), the hourly cap and the uses today; no longer written | those uses in Activity | new | Yes, files older than 14 days. |
| `runs/connections/<date>.jsonl` | the Apps page reads the newest 14 date files, the last 256 KB of each | the audit trail; what the page shows does not change past the newest 14 | 76 KB | Yes, files past the newest 14. |
| `runs/spend.json` | the spend caps at every start and every call ([Spend caps](model.md#spend-caps)) | today's and this month's counts start from zero, so the caps allow a full day and month again | one line per day and persona, cut to the last 62 days by bots | Not advised while a cap is set. |
| `runs/schedule-state.json` | the schedule pass at each start and after a sleep | a start looks 10 minutes back for schedules, once, and the list of missed ones is empty | small; missed fires are kept a week | Yes. |
| `runs/retried.json` | every finalizer and dispatch | a message put back for another try is taken for handled, or gets one more | small; a week is kept | Not advised. |
| `runs/update-check.json` | the weekly look for a newer release, and its notice | the look asks GitHub again at the next start | under 200 bytes | Yes. |
| `runs/opencode-orphans.done` | each start, to skip the opencode-era scan of every run record | the next start scans every record once and writes it again | under 100 bytes | Yes, at the cost of one slow start. |
| `runs/tasks/*.json` | the sweep, the daily `task_create` count, `task_list`, `GET /api/plugins/tasks/tasks` | the Board and `task_list` | 16 KB | Not advised. |
| `runs/telegram/state.json` | the [Telegram](telegram.md) plugin, at each start | the pairing, how far messages were read and what waits to be sent: pair again | a few KB, its lists cut to the newest 200 to 500 | Use Unpair or Turn off on its tab instead. |
| `runs/menu-order/order.json` | the shared order of the bots and the sidebar links | both menus go back to their usual order | two short lists of ids | Yes, to reset the order. |
| `runs/jobs/*.json` | `fire()` looks at a claim only for fires due within 10 minutes, and `recover()` reads claims without a result | nothing, for a finished claim | none yet | A finished claim (one with a `result`) older than a day, yes. Never one without a result. A job every minute leaves 1,440 files a day. |
| `runs/builds/<id>.log` | the build transcript in the UI | the old transcript shows only the outcome | 10 MB for 8 builds | Yes, the log of a build that is done or failed. |
| `runs/builds/<id>.json` and `builds/repo` | build counts, `build_status`, the queue, the next build | the counts; the clone is made again | small and 3.6 MB | The `.json` never. The clone only when no build runs. |
| `runs/skill-changes.jsonl` | `/api/feed` (the whole file) | Activity; archived skill text survives only here | 364 KB | Never. |
| `runs/receipts/<id>.json` | the Undo of a persona's own skill or schedule change, and whether its chat line offers Undo | that change's Undo | one file per own change, at most a skill's 8 KB twice; swept after 14 days | Yes; the line in the chat stays, without Undo. |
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
- Receipts in `runs/receipts/`: 14 days after the change ([Learning](learning.md#receipts)); one log line for the count.
- `/tmp/bb-*` (a browser's socket folder) older than 24 hours, `/tmp/bs-*` (a container shell's) older than 60 minutes, and the sandbox's `srt-*.json` settings files with no marker, older than 60 minutes.
- `personas/<id>/memory.history/` is cut to the newest 8, or to what is under 14 days old.
- Sessions in `runs/pi-bots.sqlite` past `session_keep_days` (90 days; below).

And while it runs: `work/results/<persona>/` loses its files over 7 days old each time a result of that persona is cut ([Long results](house.md#long-results)).

The log is the one store bots trims while it runs (`src/log.ts`). When its stdout is a regular file it can name (the launchd template's `~/Library/Logs/bots.log`, matched by inode, or what `/proc/self/fd/1` names on Linux), a log past 8 MB is copied to `bots.log.1`, replacing the copy before it, and cut to nothing in place, so the two stay under 16 MB. An ERROR or WARN line identical to one written in the last 10 minutes is counted instead of written, and the count is one line when the 10 minutes end. A journal (the systemd unit) or a terminal is never rotated: journald keeps its own limits. A stdout opened without append (a shell's `>`, not `>>`) is cut once, then rotation stops with a WARN until a restart.

## The session store

Each start, before the runs begin, bots deletes from `runs/pi-bots.sqlite` the sessions that ended more than `session_keep_days` ago (bots.yaml, default 90, at least 30; Settings, Limits, "Days to keep ended conversations"): a persona's archived sessions (New session, a broken session started over, the upgrade, a deleted persona) by the time they ended, and a worker's conversation by the time its run started, once that run is reported. A session goes whole: its entries, tasks, submissions, its documents and their revisions, and any conversation under it. No model is called. A persona's current session is never pruned, however old; nor is a session a pending continue card or an open goal names, or one with a task that has not ended or a submission still queued. An upkeep left on an archived session does not keep it: only the current session's upkeep ever runs. The pruned sessions leave the index, so the persona's session list no longer shows them.

A persona with `session: fresh` keeps one conversation for all its runs though none reads the ones before it, so its conversation is replaced once it is a week old, at the persona's next run (the log's `EVENT session-new`, reason `age`), and the old one is pruned like any other. Nothing about the persona's runs changes, and the chat shows no divider for it.

A continuous session is not replaced, so what is behind its compactions is cut instead: at each start, in runs older than `session_keep_days`, tool results lose what is past their first 2,000 characters and images are dropped. Pi Durable builds a context from the newest compaction on, so no run reads those entries again; recall reads less of a result than is kept and finds the same; only the run's page shows the cut, and says so. What the bot and the model said, the calls and their arguments stay. A session with work that did not end is left alone.

Before a session's rows go, the text recall reads of each of its runs (the input line that says what woke it, the answers, the tool calls and results, cut as recall cuts them, no thinking; [Learning](learning.md)) is appended to `runs/transcripts/<date>.jsonl` and synced to disk. Recall reads those files at its first search, so a pruned run is still found as before, and the run's page shows that text under a line saying the full transcript was removed. The full transcript (thinking, whole tool results, images, the system prompt) and the compaction markers are gone; a run record's summary and `compactions` stay in `runs/YYYY-MM-DD/`.

Pi Durable has no API for this, so it is SQL on its tables, done while no part of bots has the file open: the runtime opens the store read-only to find what is due, closes it, deletes, then opens it for the runs. Each session is one transaction, written only after its transcripts are on disk; a crash between the two writes the same text again at the next start. A start spends at most 10 seconds deleting and leaves the rest for the next one, and lets the event loop run between sessions. The log has one `SWEEP pruned session` line per session and one `EVENT pruned` line with the counts and the store's size before and after.

Deleting rows frees pages inside the file; new writes reuse them, but the file does not shrink by itself. Pi Durable opens the file with `auto_vacuum` off, and changing that takes one `VACUUM`, which copies the whole file and blocks bots while it does. So the first start that prunes anything converts the file to `auto_vacuum = INCREMENTAL` with one `VACUUM` (logged with how long it took), and only when the disk has room for a second copy; later prunes give the freed pages back with `PRAGMA incremental_vacuum` in steps, then cut the WAL. Without room, the pages stay free for reuse and a WARN says so. An older bots reads the file as before: the setting is SQLite's own, and a run whose session is gone shows an empty transcript there.

## Where the limits are written down

[Known issues](known-issues.md) says per area what is never pruned and what that costs: [Browser and checker](known-issues.md#browser-and-checker), [Connections and secrets](known-issues.md#connections-and-secrets), [Tasks](known-issues.md#tasks), [Scripts and jobs](known-issues.md#scripts-and-jobs), [Builds](known-issues.md#builds), [Sessions and compaction](known-issues.md#sessions-and-compaction), [Memory, skills and weekly review](known-issues.md#memory-skills-and-weekly-review) and [Attachments and the house](known-issues.md#attachments-and-the-house).
