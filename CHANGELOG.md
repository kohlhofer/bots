# Changelog

What changed in each release, in the words of someone who uses bots. A release is a tag `vX.Y.Z` with a GitHub release whose notes are its section here ([Releasing](docs/releasing.md)).

## 0.7.26

The first signed release. Updating to it still goes the old, unsigned way once. From here on your copy takes only updates signed with the release key.

- Home is the one inbox. Approvals, questions and blocked tasks are answered there, and one number says how many things need you. Reports from schedules are a line per bot, and Home offers a daily digest once there are four.
- Write to Anyone and the page shows which bot gets it before you send. Asking for someone new goes to `admin`.
- Four bots are ready to start from Home: a dinner planner, a writing editor, a language coach and a week planner. None needs a connection.
- Approvals of the same call stack up. After you have approved a call three times, its card offers to always allow it.
- Write to your bots from Telegram and read their answers there, with no Tailscale. Turn on `telegram` in Settings, Plugins and pair your phone on its tab. Telegram can read these messages, and nothing can be approved from there ([Telegram](docs/telegram.md)).
- A schedule missed while the computer slept or bots was off runs once when it is back, up to a day late, and says it is late. Home lists what did not run.
- Sleep no longer makes a bot time out in the middle of its work.
- When the model's server is busy or down, bots waits for it. Conversations stay and tasks lose no attempts.
- Thinking in chats is a setting of its own (Settings, Model), so a bot can answer you quickly and still think hard on scheduled work.
- `bots backup` copies the house into one file and `bots restore` brings it back. The file is not encrypted, and keys are left out ([Running](docs/running.md#backup-and-restore)).
- `bots uninstall` takes bots off the computer and leaves your house.
- Settings, System can look for a new version once a week. It is off until you turn it on.
- The conversation store no longer grows without end. After 90 days an ended conversation keeps only the text that search reads. Days to keep ended conversations changes that, and what is cut cannot be brought back.
- Search by meaning no longer gets stuck on one text the model refuses.
- A bot that has read outside text can no longer change its memory, skills or schedule unseen when it can also act outside. The change waits for your Keep.
- Always allow covers only the fields its card showed. A call with another field, a `bcc` for example, asks again.
- Adding an MCP server says so when its sign-in is on another site, and refuses a sign-in borrowed from another server.
- Removing a lost phone in Settings also removes the agents and links it made. Devices lists everything that can get in, and Sign out everywhere shuts out agents too.
- Agents are let in only from your own devices, and a Herdr direction goes only to the terminal its card described.
- Bots.app repairs an install that stopped halfway, offers Start when bots is not running and copies diagnostics for a bug report. The app and the `bots` command show your token only to a program that proves it is your bots.
- Running the installer again keeps your house and port.
- The page has stronger contrast, bigger touch targets and better screen reader support. On a phone the Board opens where it needs you.
- Going back to 0.7.25: first remove `chat_thinking`, `session_keep_days`, `check_updates` and the `telegram` plugin from `bots.yaml`, if you set them. 0.7.25 does not start with a key it does not know.
- For plugin authors: plugin API 19 has a secret of the plugin's own, a channel on `relay`, who a plugin let in, and `Reply` in a declarative view ([Plugins](docs/plugins.md)).

## 0.7.25

- `voice` and `companion` no longer come with bots for now. They need a voice server and a desk device that few people have. If you use one, bots still starts after this update: you get a notice, and it does nothing until you put a copy of its folder from the 0.7.24 source in your house's `plugins/`.

## 0.7.24

- A new house starts with one question on Home: how should your bots think? Pick your ChatGPT plan, Claude, a model on this computer or another service, and the right form opens. One button saves the model and restarts bots.
- Writing to a bot before choosing a model no longer locks you out. The waiting message used to switch Apply off, and the model could then only be added by hand. Now the change goes through and the message is answered after the restart. The same holds when a model stops answering, and the two-minute wait after a start is gone in that case.
- With a model in place, Home offers the first steps: have `admin` ask what you want help with and propose a bot, say hello to `example`, or look at the plugins.
- Settings, Plugins shows what each plugin that comes with bots is for, with a Turn on button. There is no more looking inside or typing a name for those. Folders you add yourself keep both steps. The model providers moved to the bottom.
- `bots model` shows the model, `bots model set` chooses one, `bots model list` prints what a provider has and `bots model key` saves a key without showing it ([Model](docs/model.md#from-a-terminal)). `bots help` lists every command.
- An agent such as Claude Code can set bots up for you. The README has the line to paste, and [Setup by an Agent](docs/agent-setup.md) is the page it follows.
- On Linux without systemd the installer ends well and says how to start bots. `bots open` no longer claims it opened a browser where there is none: it prints the link, and the `ssh` line for a computer you reach over SSH.
- For plugin authors: a `plugin.json` with a `title` and an `about` is what the Settings page shows before your code runs ([Plugins](docs/plugins.md)).

## 0.7.23

- The bots are redrawn so you can tell them apart at the size they are shown, and they are bigger everywhere. Each fills its space and has large eyes, there are new bodies, ears, feelers, glasses and one-eyed bots, and two bots of the same colour differ in tone. Most of your bots will look different from before.
- A bot's face says more at a glance: one waiting on you has a raised hand and an orange "!", a working one hammers away at its own size, a paused one is pale and asleep, and an idle one has its eyes open. Idle bots are no longer drawn smaller in the sidebar.

## 0.7.22

- Your bots and the sidebar links can be put in your own order. Add `menu-order` in Settings, Plugins, then drag a link or use the arrows in the Reorder dialog. The order is shared by all your devices. Each device can instead sort by most recent, most active or both. Without the plugin both lists stay as they were. Built by [dhsquires](https://github.com/dhsquires) (#3).
- For plugin authors: a page with `place: "navigation"` can arrange the sidebar and the bots list (plugin API 18, [Plugins](docs/plugins.md#navigation)).

## 0.7.21

- Another browser is let in from Settings, with no terminal. Settings, System has a Devices card: type a name, press Make a link, and open the link or scan its QR code on the phone or the other computer. It works once, for two minutes. Each device gets a token of its own, so Remove shuts one out and the others notice nothing. Sign out everywhere removes them all and gives this computer a new token, for a lost device or a token that leaked. Making a link and removing a device need the computer bots runs on, or one of your devices through Tailscale Serve. The token in `~/.config/bots/token` stays for the `bots` command, Bots.app and `bots open`.
- Composio works when it is added from Settings, Plugins. It used to show as installed and do nothing, because it waited for a `composio:` block in bots.yaml that the page never writes. Thanks to [dhsquires](https://github.com/dhsquires), who found it and sent the same fix (#1).
- `local-tools` no longer comes with bots. Its six tools (`oc`, `kb_search`, `vox`, `check`, `imagegen`, `videogen`) need programs of the maintainer's own computer and were of no use anywhere else. If you added it, bots still starts after this update: you get a notice, and its card in Settings, Plugins has Remove. On Linux this takes the `check` tool with it.

## 0.7.20

- Your bots can look after your coding agents in Herdr. The new `herdr` plugin (Settings, Plugins) gives a bot three tools: list your Herdr terminals with which agents are idle, read what an agent last did, and type a direction into an idle agent. Every direction waits for you on an approval card that names the terminal and the exact words, unless you started the run yourself ([Herdr](docs/herdr.md)).
- A plugin's write tool can now ask on a card instead of being refused (plugin API 17, `ask`), so it also works for a bot that keeps one conversation or runs on a schedule. The chat shows which run read another bot's message, and says when that run sent no reply.

## 0.7.19

- Pi Durable and its libraries are updated to 1.10.0 (from 1.7.0), along with the sandbox runtime, the MCP SDK, `ws` and `croner`. A bot's prompt and tools are no longer sent again in full when their order changes, so long runs keep their prompt cache, and images are shrunk for the model faster and with far less memory. Pi 1.8 migrates the session store, so the house's data format is now 3: once this version has opened a house, 0.7.18 and older refuse it, and Go back to them is not offered.
- Claude Sonnet 4.5 is no longer in the catalog. A house that still names it runs on Sonnet 4.6, at the same price, and the log says so at each start until you choose a model in Settings, Model.

## 0.7.18

- New tools on an MCP server reach the bots without a restart. Settings, MCP & APIs has Refresh tools on each MCP server's row, which lists its tools again and says which are new or gone, and a server that announces a change to its tools is listed again by itself.
- A working bot moves only in the sidebar. Its chat's header shows it still, and the line under the last message has a plain spinner.

## 0.7.17

- A bot's messages stay unread until you can see its chat. A chat left open in a background tab, in a window behind another or on another computer no longer clears the badge; the messages are read when you come back to it.

## 0.7.16

- Keep on a bot's held note works while that bot is running. The card goes away at once and the note is added to its memory when the run ends, instead of "is running; keep the note when it finishes".

## 0.7.15

- A bots.yaml where a plugin and the model share a key file at two addresses (for example the voice at 127.0.0.1 and the model through Tailscale Serve) no longer blocks every change from Settings or an approval card with "its key would go to two servers". Only a change that would send that key to a new server is refused.

## 0.7.14

- Setting up a model no longer runs into "Too many changes in ten minutes. Try again later." List models, finding the model servers on this computer and waiting for Sign in with ChatGPT used to count as changes; now only saving does.

## 0.7.13

A fix release from a survey of the places where bots keeps state without naming it: runs, cards, workspaces, voice, the page and the app.

- Pause stops a run that was just starting when you pressed it. A one-time schedule entry that came due during a pause or mute stays skipped after you resume.
- Stop tries again when stopping a run failed, instead of letting it go on unwatched two minutes later.
- A task reopened on the Board is taken up again at once. Before, it waited until bots restarted.
- A build that bots gave up on, or a paused bot's build, no longer holds back every other build.
- Deleting a bot also removes its standing grants, its held notes and changes, its waiting MCP cards and its open questions, so a bot made again under the same name starts clean.
- Undo on a grant's use only takes back a call that went through. Keep on a held memory note waits until the bot's run ends, so the run cannot write over it. Cancel on a delete that is already under way is refused instead of saying the bot was kept.
- A workspace started for a shared port now stops when idle, a stale port card no longer makes a workspace you deleted, and two commands of one run share its network allowance.
- Update in Settings checks again for work that started during the download before it restarts. Sign in with ChatGPT refreshes its token once at a time, and signing out stays signed out.
- A plugin whose hooks or service did not start shows as partly loaded. Another model's outage sends one notice, not a new pair every half hour.
- Switching the persona on the Voice page or a companion no longer ends the new voice session. A second companion no longer sees "Voice is busy" on every answer, and a failed re-setup keeps the device.
- The page says when it is reconnecting, keeps Stop while it does, and reads everything again once it is back. A card's buttons wait for each other, an app shows connected as soon as its sign-in finishes, and the reload after an update waits while you are editing a form.
- Bots.app offers Start or Stop by whether its login agent is loaded, says why the window cannot sign in, and keeps the page a notification asked for.
- Agents' MCP requests are written with their own message kind, `relay`.

## 0.7.12

- Drag a card on the Board onto Cancelled to cancel it, or a done, cancelled or blocked card onto Ready to take it up again.
- Filter the Board to one bot's tasks from the bar.
- A bot that reviewed and approved a task can send it back with a note (`task_reopen`). Each time counts as a round of changes, and you get a notice.
- A skill or schedule change from a scheduled run, or one another bot started, waits on Approvals for your Keep instead of being refused. A run that opened a web page still cannot make one, and Keep its notes never applies them without asking.
- A key file can no longer be shared between a plugin and a model on another server, or between two plugins, so one service's key is never sent to another.
- A browser card file that cannot be read is moved aside and reported, as other cards are.
- Plugins get API 16: `headers`, for a plugin to read an old message header as its own message. The tasks plugin now reads its pre-plugin task messages this way.
- Groundwork for giving agents' MCP requests their own message kind, `relay`: this release reads it, the next writes it.

## 0.7.11

- New task opens in a side panel, like a task. It says that only bots with the Tasks tool can take a task, and links the Setup of each bot that lacks it.
- New task is the Board's main button, and the boards' tabs sit in the top bar beside Boards, a side panel to make, rename or delete a board.
- A done or cancelled task can be reopened with a note on what to change. Its bot takes it up again with its last result in hand.
- Finished tasks can be deleted, one by one or with Delete all on the Done and Cancelled lanes.

## 0.7.10

- The Board's columns are lanes as tall as the page, each scrolling on its own, so the board scrolls sideways from anywhere and its scrollbar sits at the bottom of the page.
- A task opens in a side panel over the board instead of covering the whole page, and no longer jumps as it opens. Close it with the X, a click on the board, or Escape.
- Plugins get API 15: `Panel` in the page SDK, a side panel over the page.

## 0.7.9

A review release: security fixes, steadier state files and a faster search, with much of the inside rebuilt.

- A bot that read a web page or outside text can no longer write into its memory through a question to you, delete its skills or remove its schedules; the standing keep in Setup lets a question in as it does a note.
- A build a bot asks for can no longer change files your tools run when a branch is checked out (`.claude/`, `.mcp.json`, `.vscode/` and the like). Its pull request now says which bot asked, who started that run and whether it read outside text, and a build from such a run is opened as a draft.
- The Model form only reads a key file that bots.yaml names or that you just pasted, and a key file can no longer be one of the files bots keeps for itself.
- An agent over MCP is no longer locked out by someone else's wrong tokens, and the companion port cannot be filled by devices that never say hello.
- A file bots keeps its state in that does not read (after a power cut, say) is moved aside and you are told, instead of being started over. If it is the spend file, the caps count as reached for the rest of the day and month.
- Search across the house answers in a few milliseconds again on a house that has been running for months, and a deleted run's transcript leaves search at once.
- The Approvals count on the Dock, Home and notifications now includes settings and port cards.
- A shell command no longer sees git's own credential store.
- Plugins get API 14: `plugin-util`, the helpers a plugin may import from bots.

## 0.7.8

- From your own devices on your tailnet you can now do what you can on the computer bots runs on: set the Composio key, set up a companion, and connect an app whose sign-in only returns to that computer. For those, the sign-in tab ends on a page that does not load; copy its address into the field under the app and press Finish.
- The page moves: the place you are on slides to the next one you pick, buttons give a little when pressed, a new page settles in, a message arriving in an open chat rises into place, and dialogs, switches and counts have a bit of spring. Nothing moves if your system asks for reduced motion.

## 0.7.7

- A goal that stops getting anywhere ends on its own as stalled: two rounds with no tool call that worked, or the same error three rounds in a row. Continue picks it up again.
- A bot whose runs fail five times in an hour is muted: its schedules, jobs and messages from other bots wait until you press Unmute in its chat. Home, its Setup page, the daily digest and agents over MCP all say so. What you ask it still runs.
- Old sessions are cleared out of the session store 90 days after they ended, so `runs/pi-bots.sqlite` stops growing without end. Their transcripts are kept as files in `runs/transcripts/`.
- Edit a bot's memory on its Setup page, Admin's too. A save waits until the bot is not running, and Activity shows the edit.
- Paste an MCP server's settings (the JSON a service gives you, or a command line) into Settings, Connections to add an HTTP server: bots tries the connection first and keeps the key in the Keychain. A plain address still opens Look.
- Each bot can run on its own model: name one of the `models:` entries in its persona.md with `bots.model`. The checks and builds stay on the default model. Older releases refuse a bot that has this key.
- When a bot changes its own skills or schedule, its chat shows what changed with an Undo button, for 14 days.
- The daily digest: turn on `digest: {daily: true}` for a short note each evening (18:00, or `daily_at`) on what each bot made that day and what of it waits for you, with links into the page. A muted or paused bot is named there too. Older releases refuse a house with these keys.
- Each message a bot gets says how far to trust it: your own request, a teammate's, a scheduled one on your behalf, or information only.
- Answers in an agent's thread no longer fill Home's unread, until you join that thread.
- Allowed and Undo in Activity, and the cap on a standing permission, now read the decision log.
- Bots.app saves downloads (a bot's Export, for one) to your Downloads folder.
- Plugins get API 13: a run's summary, build and browsing, a persona's `capped` and `muted`, and what waits for the owner.

## 0.7.6

- A companion: a small voice device for your desk. An AIPI Lite running the bots companion firmware shows your voice bot as the page draws it, moving with what the bot is doing, and talks to it. Hold its right button and speak, or tap it and just talk; the left button shows all your bots. Turn it on in Settings, General (voice must be on too), then set it up in Settings, Companion with the device plugged in: choose the Wi-Fi network, type its password, and it connects. The password goes over the cable to the device and nowhere else.
- Each companion can talk to a bot of its own: choose it under Talks to in Settings, Companion. The Voice page keeps the voice bot.
- Pause a bot, or every bot at once. A paused bot stops what it is doing, sleeps in the sidebar and says "paused by you"; its messages wait and its schedules are skipped until you press Resume in its chat or on Home. `bots pause` and `bots resume` do the same from Terminal, and an agent asking a paused bot over MCP is told it is paused.
- Spend caps: set a daily or monthly token cap for the house in Settings, General, Limits, or for one bot on its Setup page. At a cap, work nobody is waiting on (schedules, jobs, bots messaging each other, agents) stays queued while what you ask still runs. Home warns from 80%, and Settings, Model shows the tokens used, with a price when one is known.
- A bot's memory no longer gets cut off when it grows too long: the oldest dated notes move to an archive that recall still searches, and a note with "until" a date leaves after that day. Setup shows the archive, and Activity shows what moved.
- Share a bot: Export on its Setup page downloads its persona, skills and a README, with its memory, secrets and grants left out and your name replaced by "the owner". Import a bot on the Bots page takes a zip or a GitHub address and asks you on a card first.
- Every run's page lists its decisions: one line for each thing the house let a bot do without a card, and why, and for each card, grant and refusal.
- Plugins get API 11 (`paused` on each persona) and API 12: a service can read every bot's name and face (`personas()`).

## 0.7.5

- Bots come in more shapes: besides round, squat and tall, a bot can now be a rounded square, a pentagon, a cloud or a pear. The name still picks the shape, so some of your bots will look a little different.
- A resting bot sways slowly and gently, so the sidebar never looks frozen.
- Next to its own past messages, a bot is awake with its eyes open instead of asleep, and in its own chat it is a little bigger.
- In the sidebar, bots with nothing going on are drawn a little smaller, so the ones working, asking or with news stand out.

## 0.7.4

- Every bot has its own little character now instead of a letter. A bot's name decides its color, its body shape and its tuft of hair, so it always looks the same.
- Its face shows what it is doing. A bot that needs your answer jumps with a hand up. One with news sways happily with both arms up. A working bot zips around a glowing blob of work, hammering, screwing and wrenching it. A resting bot barely breathes, a paused one sleeps, and a broken one goes gray with X eyes. Bots only move in the sidebar, the Bots list and at the top of a chat, and nothing moves if your computer is set to reduce motion.
- The logo at the top of the sidebar is the whole crew: it waves when a bot needs you, swirls while a bot works, and sleeps when all is quiet. Bots.app has the new icon, and its Dock icon raises a hand while a card waits and sleeps when nothing runs.
- Runs moved from the sidebar into Activity, as its own section at the bottom of Activity's list. It still shows one day at a time, and runs stay out of All, since most of them start from a message All already shows. Old links to Runs still work.

## 0.7.3

- The Board, the Agents tab, Composio's tab and the Voice page are rebuilt on the same React as the rest of the page, so they update in place like it: a new task, a connected agent or an app's sign-in shows without the page redrawing around you.
- Plugins get API 10 and two ways to make a page. A page can be described as data (cards, items, links and buttons that run the plugin's actions), which bots draws itself; tasks' sections on Home and in a chat work this way now. Or a page can be a React component written with the page SDK (`/ui/app/sdk-v1.js`), which gives it the page's own data, events, dialog and parts. The older way of writing a page still works for now; a later release will say before it goes ([Plugins](docs/plugins.md)).
- The sandbox keeps your own temp folder closed also when the temp folder bots is given lies inside it.

## 0.7.2

- The web page is rebuilt (React instead of hand-made pages). It looks the same, but a new message, a card or a run's progress now updates only the part of the page it touches: what you were typing, where the cursor was and where you had scrolled stay as they were.
- A bot can show you what it found as a small designed block in its chat with `bots_show`: numbers at a glance, a comparison, a plan in steps, a list of found things or a short chart, instead of a long list in words. A scheduled report can be one too. Going back to 0.7.1 shows the words of such a block without its design.
- A standing permission on the Approvals page reads as one sentence instead of breaking into lines.

## 0.7.1

- `oc` has a `links` command: `links <url> [words]` lists a page's links with their full addresses, optionally only those holding one of the words. A bot that needs a page's addresses no longer reads the whole page for them, which is a fraction of the tokens.
- Pi Durable and its libraries are updated to 1.7.0 (from 1.5.0), along with the sandbox runtime, `ws` and `croner`. Pi 1.6 stores running tool calls in a newer form, so the house's data format is now 2: once this version has opened a house, 0.7.0 and older refuse it, and Go back to them is not offered.

## 0.7.0

- A tool result too long for one call is no longer lost past the cut. The whole result is kept in the persona's `work/results/` folder for a week, and the cut line says where it is and where to read on: `read_file` takes `from` and reads a long file in parts.
- `bots_persona_options` lists each MCP server on one line with its count of tools; ask it with `server` for that server's tools.
- The docs a persona reads through `bots_docs` say which version of bots they came with, and a tool's own description wins where the two disagree.
- When a persona.md is changed by hand or by another program, also while bots was stopped, Admin is told once the edit has settled, so it reads the file again before proposing a change.
- A weekly digest: add the `digest` plugin on Settings, General (or `digest: {}` in bots.yaml) and every Sunday at 18:00 you get a notice with each bot's runs of the week, how they ended, how often the conversation was summarized or the context filled up, and the schedules that have not fired for a while. The time and the quiet period are settings. Take the block out before going back to an older release.
- Plugins get API 8: a plugin can read the house's run records and each persona's schedules.

## 0.6.0

- bots is now under the Apache License 2.0 instead of MIT. The copyright line moved to a NOTICE file.
- Admin can change settings for you on request. It reads what Settings shows and proposes a change on a card that lists each setting from and to; Stage it puts the change on the Settings page, where you apply it with a restart as usual.
- Settings, Model now has the voice model and the embedding model beside the house's model, each with its server, its key and List models. A house without them can turn voice and search by meaning on there.
- Agents moved from the sidebar into Settings, as a tab before System. A link to its old address opens the tab.

## 0.5.0

- Cards fold to one line (who, what, a few words of it, when) until you open them, and each bot's chat shows the cards it is waiting on you for, above the conversation. A browser card whose run is waiting for you right now stays open.
- Other agents can ask your bots for things. Add the `mcp-server` plugin on Settings, Plugins; its Agents page lets an agent such as Claude Code in with a token of its own and gives the command that connects it. The agent can list your bots, ask one, and read the answer. What it asks is never taken as your words: anything that needs your OK waits on a card, and the answers show in your chats, marked with the agent's name.
- Bots.app no longer shows a blank window when bots was restarting as it opened: it says bots is not answering and signs in by itself once it is back.
- The Apps switch works for a persona whose `bots.mcp` list is written one item per line.
- Signing in to a Composio app happens in the page's own dialog.
- A download through a container's or the browser's network path no longer loses its last bytes when the site closes the connection early.
- A persona whose browser step was refused on a button the page's own scripts handle (a booking widget's time slot, a Schedule button) now asks you on a card, like it does for a form. The card shows the step, the page and what the persona typed there, and says the page's scripts decide what it sends; Allow lets that one step go once, and a form the page then sends may go only to the same site. Any run may ask you on a card now, also one another persona started.

## 0.4.0

- You can comment on a task on the Board while it waits, is ready, is under way or is in review. The persona on it gets the comment: with the task if it has not started, and before it can finish the task if it is already working.
- A persona whose task waits on another persona's work now hands that work over as its own task and parks its task until it is done, instead of asking you again and again whether it can go on.
- A task's comments are easier to read: yours stand apart, and only the newest few show until you open the rest.
- A persona that holds tools acting outside bots (an MCP app, a connection that writes) can keep its own memory up to date from scheduled runs and runs others started: turn on Keep its notes on its Setup page, or tick the box on a held note. Each note it keeps this way is in Activity, where Undo takes it out. Notes from a run that opened a web page still wait for you.
- Recall finds what was said and done in your bots' past runs, not only their summaries: what woke a run, what it answered, which tools it called and what came back.
- Search by meaning: add an `embeddings:` block to bots.yaml naming an embedding model (for example `{id: Qwen3-Embedding-0.6B}` on the same server as your model, or any OpenAI-compatible server), and recall also finds things said in other words. Settings, General then shows its card. Take the block out before going back to an older release.

## 0.3.0

- A workspace can install software. Every workspace has `uv` for Python and `pixi` for conda-forge tools (ffmpeg, jq, imagemagick and more), installing into the workspace's own disk.
- Turning shell on for a persona on Setup puts it in a workspace when containers are ready and it uses no folders on this Mac. Personas that already have shell stay where they are.
- Shell secrets work in containers and workspaces. A command that holds one reaches only the persona's listed sites.
- A workspace has a Reaches any public website switch. Off, its commands reach only the listed sites and the package registries.
- After a restart of this Mac, bots starts the container system itself when a persona needs it, and Setup has a Start it button.
- Setup offers the throwaway container only to personas already in one or with folders on this Mac.
- A container persona's scheduled scripts run in its container.
- A build's coding agent and its checks run in throwaway containers instead of on this Mac. The agent reaches only the model.

## 0.2.2

- An open bots page notices when bots was updated under it. On screen it says so and offers Reload; in the background, with nothing typed or attached, it reloads by itself. Pages opened before this version still need one reload by hand.

## 0.2.1

- bots is now copyright Field Bureau and Werkstatt LLC, still under the MIT license.
- Bots.app is signed and notarized by Apple, so it opens on any Mac without the Open Anyway step.

## 0.2.0

- Bots.app for the Mac: a window onto bots and a menu bar with approvals waiting, Start and Stop, Keep this Mac awake and the log. It also installs bots for you. It is not yet notarized by Apple, so the first time macOS refuses it: open System Settings, Privacy & Security, and press Open Anyway.
- Start and stop bots with `bots service start` and `bots service stop`, or from the app's menu.
- Use a ChatGPT plan (Sign in with ChatGPT) or an Anthropic key as the model, chosen on Settings, Model. LM Studio and Ollama on this computer are found for you.
- Approvals reach your phone as notifications: Settings, System, Notifications turns them on for that device.
- Tasks and the Board are now a plugin that comes with bots. A new house has it off: add it on Settings, Plugins. A house that already has tasks keeps them, with no change.
- Boards: as many as you like, one per project, each task on one.
- Waiting tasks show on Home, and a persona's open tasks at the top of its chat.
- A plugin's settings are changed on Settings, General: Tasks a day, and the Voice persona and model.
- A persona that cannot do its work ends the run as failed and says why, instead of reporting success.
- The browser can take several steps in one call.
- A troubleshooting page in the docs, by what you see.
- For plugin authors: plugin API 3, with opt-ins, house hooks, plugin messages, settings fields, and sections on Home and in the chat ([Plugins](docs/plugins.md)).
- bots now records which data format a house is in, so an older version refuses newer house data instead of misreading it.

## 0.1.0

The first public release.

- A house of personas in one process, with messages, schedules, tasks, goals, memory, skills and a weekly review.
- Approval cards for anything that changes the world outside a persona's folder, with standing grants and Undo for some.
- Connections to outside services (MCP servers, Composio apps) whose secrets bots keeps; a persona never reads them.
- A sandboxed shell, a container shell and workspaces on macOS, a browser in a VM, and builds that open pull requests.
- A web page for all of it, on this computer or your phone over Tailscale.
- An installer that needs nothing first, a login agent, `bots open` to sign the browser in, and updates from Settings, System or `bots update` that go back by themselves when a new version does not start.
