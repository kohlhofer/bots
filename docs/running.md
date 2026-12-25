# Running

## Installing

`install/install.sh` installs bots for the user who runs it, with no admin password and nothing installed first ([Getting Started](getting-started.md) has the one line). It downloads the latest release from GitHub (or `--version <tag>`) into `~/.local/share/bots/versions/<tag>` once its signature is good ([Signed releases](#signed-releases)), the Node that release names in `.node-version` from nodejs.org into `~/.local/share/bots/node/<version>` (checked against the hash the release carries in `.node-sha256`), and runs `npm ci --omit=dev` with that Node. It points `~/.local/share/bots/current` at the release, copies `install/launch.sh` and `install/bots.sh` to `bin/launch` and `bin/bots`, writes `~/.local/bin/bots` (and, when `~/.local/bin` is not on PATH, one line marked `# added by the bots installer` in `~/.zprofile`, `~/.bash_profile` or `~/.profile`), makes a house with `init` when `~/Bots` (or `BOTS_HOUSE`) does not exist, runs `bots service install` and `bots open`. Every step is skipped when it is done already, so running it again repairs an install, with the house and port of the login agent that is there (unless `BOTS_HOUSE` or `BOTS_PORT` say otherwise), and `--version` with the tag of a copy still in `versions/` goes back to it. It removes the release folders and Node versions that neither `current` nor `previous` uses. `--no-service`, `--no-open` and `--name` change what it does; `--from-dir <dir>` installs a tree on disk instead of a download, for testing the installer. `BOTS_APP_ROOT` moves the app folder and `BOTS_REPO` names another GitHub repository.

`bots uninstall` takes bots off the computer. It lists what goes, asks for a `yes` (`--yes` answers it, for a script), stops bots, and removes the login agent, the `bots` command, the line in your profile, the app folder and the log. Your house and `~/.config/bots` (the token, keys, sign-ins) stay, and the last lines say where. `--delete-house` removes the house too, after you type `delete my house`; it refuses a folder that is no house, a link, or one that holds your home folder. A connection's secret in the Keychain is taken out with `bots connection delete` before you uninstall. For a git clone use `bots service uninstall` and delete the clone.

## Running It

```
bots up                                      # run the house in this terminal (BOTS_HOUSE, default ~/Bots; BOTS_PORT overrides bots.yaml)
bots status
bots version                                 # the version that runs, and the one kept for going back
bots update [--check] [--to <tag>]           # take the latest release, or a named one (see Updating)
bots open                                    # open the page in this computer's browser, signed in
bots service install|uninstall|start|stop|status  # the login agent that keeps bots running (see The login agent)
bots uninstall [--yes] [--delete-house]     # take bots off this computer; the house stays unless you say so
bots init ~/Bots --name "Your Name"          # make a house from house-template/ (see below)
bots send example "say hi"
bots run ops                                 # a run at the owner's priority
bots pause ops | bots pause                  # pause one persona, or every one; resume takes the same (see Runs, Pause)
bots migrate-reflect                         # drop the personas' own tidy-memory schedules (once; the weekly review does it now)
bots connection list|set|delete              # the secrets behind ~/.config/bots/connections.json, in the Keychain
bots skill import ops ./my-skill [--name x] [--summary y] [--replace]   # an agentskills.io SKILL.md as a persona's skill
bots persona export ops [folder|ops.zip]      # a copy of a persona to share, without what is this house's
bots persona import <folder|file.zip|github url> [--as id]   # a shared persona, as a card on Approvals (bots must be running)
bots browser setup                           # check Apple's container tool, pull the browser's image, run a smoke test
bots model [list|set|key]                    # show the model, list a hosted provider's, set the default one, or save a key (docs/model.md, From a terminal)
bots config check                            # load bots.yaml, print the model it resolves to (no key), exit 1 on an error
bots fixture [--keep] [--json]               # a throwaway house on a free port for a check, removed on Ctrl-C (see A throwaway house)
node src/inspect.ts [persona|worker:<id>]    # from a clone: what the storage holds, read-only
```

`bots` is the installer's command. From a git clone every command is `node src/cli.ts <command>` instead ([Getting Started](getting-started.md#from-a-git-clone)).

One runtime runs per house: `up` takes `runs/pi-bots.lock` (its pid) and writes `runs/pi-bots.lock.start` beside it (that process's start time from `ps -o lstart=`, and its argv). A lock whose pid is dead, or alive but started at another time (a reboot gave the pid to another program), is stale and taken over. A lock with no start file (older code) or a start time `ps` cannot read counts a live pid as holding it.

A promise rejection nobody handled or an exception nobody caught ends `up` on purpose: the log gets `ERROR unhandled rejection: <stack>` (or `exception`) and the process exits with status 1, so the supervisor starts a clean one and recovery finishes what was cut off. It counts as a failed start for the Settings page's revert when it comes in the first minute ([Settings Page](settings-page.md)).

The model is the `model:` block of bots.yaml (the [Model](model.md) section). The web UI and API are on port 7766.

## The login agent

`bots service install` writes a login agent and loads it, so bots runs now and at every login, and starts again when it ends. On a Mac it is `~/Library/LaunchAgents/local.bots.plist` (KeepAlive true, loaded with `launchctl bootstrap gui/<uid>`), and the log is `~/Library/Logs/bots.log`, which bots rotates at 8 MB into `bots.log.1` and in which a repeating ERROR or WARN line is written once per 10 minutes with a count ([Retention](retention.md#what-is-swept)). On Linux it is the user unit `~/.config/systemd/user/local.bots.service` (Restart=always, `systemctl --user enable --now`), read with `journalctl --user -u local.bots` ([On Linux](linux.md)). An installed copy's agent runs `<app root>/bin/launch up`, which follows `current` across updates; a clone's runs its own `src/cli.ts` with the Node that ran the command (the `node` on PATH when it is the same binary, so a Homebrew upgrade does not break it). The agent gets `BOTS_HOUSE`, `HOME`, a PATH with Homebrew's folders, and `BOTS_PORT`, `BOTS_KEYCHAIN_SERVICE` and `BOTS_APP_ROOT` when they are set. Installing again replaces a loaded agent (out, then in) and keeps the house and port it had, unless this shell sets others. Install and start wait up to a minute for bots to answer, and exit 1 when it does not, naming the log. On Linux with no systemd user session (a container, some WSL setups) install writes nothing, says to run `bots up`, and exits 3; the installer takes that as a good install. Install refuses while something else answers on the house's port, most likely bots started in a terminal: stop that first. `bots service stop` unloads it and keeps its file, so bots is off until `bots service start` or the next login (on Linux, `systemctl --user stop` and `start`); start refuses while something else answers on the port, and stop of an agent that is not loaded unloads nothing: it says bots is not running, or fails when something else (a bots started in a terminal) answers on the port, so it never reports that one stopped. Bots.app's Start and Stop run these two. `bots service uninstall` unloads and removes it; `bots service status` says whether it is installed and loaded and whether bots answers. `BOTS_SERVICE_LABEL` names another agent, for a second house or a test.

Both agents pass the supervisor check of the Settings page, so Apply and restart and Update work under them. `launchd/bots.plist` and `systemd/bots.service` stay as templates for an owner who writes their own.

## Signing in

A browser on the computer bots runs on signs in with `bots open`: it asks the running bots for a code that works once and for two minutes (`POST /api/signin/code`, which needs the token), and opens `http://127.0.0.1:<port>/#/signin/<code>`. The page takes the code out of the address first, then trades it for the token (`POST /api/signin`, which needs no token but answers a code of `bots open` only to a browser on this computer: loopback Host and peer, no proxy header, no Origin or a loopback one), and keeps the token as a pasted one is kept. With no browser to open (Linux without a display), `bots open` prints the link and, for a computer reached over SSH, the `ssh -L` line that brings the page to yours. A used, unknown or expired code answers 410. At most five codes wait at once. That token is this computer's, the file `~/.config/bots/token`: the `bots` command, Bots.app and a browser opened with `bots open` use it, and the page still takes it pasted.

### Devices

Every other browser (a phone, another computer over Tailscale Serve) is let in from a browser that is signed in, with no terminal: Settings, System, Devices. Type a name for the device and press Make a link. The card shows a link and its QR code that work once, for two minutes, at each address another device can open bots on (every `allowed_hosts` name, over https for a name with no port or `:443`, else http; with none, only this computer's own address, and the card says a phone needs one it can reach). Opening the link on the device trades the code (`POST /api/signin`, on any address the house allows: the link is the secret) for a token made for that browser alone. bots keeps only a hash of it, in `~/.config/bots/devices.json` (0600), beside the token and shared by every house of this user, as the token is.

The card lists everything that can get in: the devices let in, each with its name, the day it was let in, from which device, and the day it was last used, with the browser you are looking at marked; and what plugins let in with a token of its own, such as the [agents](agents.md) that reach your bots over MCP, each with Remove.

- **Remove** shuts one device out at its next request: its token stops working, the event stream it holds open ends, and the notifications it turned on stop. What it let in goes too: the links it made that still wait, and the agents it let in, which the card names before you confirm. A device it let in earlier stays, and the card names that as well, so you can remove what you do not know. The others notice nothing. An agent let in before bots kept track of this (0.7.26) shows no device and is not removed with one: remove it by itself.
- **Sign out everywhere**, for a lost device or a token that leaked, asks once, then removes every device and every agent, forgets the links that wait, turns notifications off everywhere and writes a new `~/.config/bots/token`, which the running bots uses at once. The browser that pressed it keeps working only when it held this computer's token: it is handed the new one. The `bots` command and Bots.app read the new file by themselves.
- Making a link, letting an agent in, removing another device or an agent and signing everything out need the owner's own device, as every Settings change does: a browser on the computer bots runs on, or one of your devices through Tailscale Serve. Any other signed-in browser sees the list and may sign itself out.

The routes are `GET /api/devices`, `POST /api/devices/link {name}`, `POST /api/devices/<id>/revoke`, `POST /api/devices/access/<plugin>/<id>/revoke` and `POST /api/devices/signout {confirm: true}` (`src/web-devices.ts`, `src/devices.ts`). At most 20 devices are let in and five links wait at once. A value typed into the page that is the page's own token, this computer's or a device's, is refused wherever a secret is typed, as before.

A program on this computer that is about to send the token can first ask whether what listens on the port holds it: `GET /api/prove?nonce=<64 hex digits>` answers `{"proof": "<64 hex digits>"}`, the HMAC-SHA256, under the token, of `bots-prove-v1:<port>:<nonce>`. It needs no token, answers this computer only, and always with the same size. `bots open`, `bots send` and the other commands that need the token ask first and send nothing to a listener that cannot answer; Bots.app does the same before every sign-in ([The Mac App](mac-app.md)).

## Updating

An installed copy updates itself. Settings, System, Updates shows the version that runs. Check for updates asks GitHub for the latest release of the repository `package.json` names (`GET /api/update?check=1`, kept for ten minutes). Nothing else asks GitHub, unless you turn on the weekly look below. When it is newer the card links to its release notes and offers Update, which asks once more before it does anything. `bots update` does the same from Terminal: it asks the running bots when it answers, and updates the folders itself when bots is stopped. `bots update --check` only says whether a newer release is out, and `bots update --to <tag>` takes a named release, or goes back to the older one that is kept.

An update (`POST /api/settings/update`, `src/release.ts`) has the guards of Apply and restart ([Settings Page](settings-page.md)): the owner's own device, two minutes after bots reported up, idle, and a supervisor that starts bots again. Nothing new starts while it works. It downloads the release's tarball, checks its signature, and unpacks it into `versions/<tag>`, beside the running one, downloads the Node its `.node-version` names when that is not there yet, runs `npm ci --omit=dev`, marks the folder with `.bots-release`, then points `previous` at the running version and `current` at the new one (one rename each), writes `update-pending`, removes release folders and Node versions neither link uses, checks once more that nothing started meanwhile (a script's job, a queued message), and restarts. When something did, it does not restart: the new version stays installed (the links and `update-pending` as above, so whatever start comes next runs it), the route answers 409 with `installed: <tag>`, and Update again restarts on it once bots is idle (the folder is there, so nothing is downloaded). Nothing the running process reads changes before the restart. Under no supervisor the new version is ready and the page says to restart by hand.

The launcher counts the starts of the new version in `update-pending`. A start that lasts a minute removes the file and copies the new version's `install/launch.sh` and `install/bots.sh` into `bin/`. The fourth start without that points `current` back at the version in `from=`, and that version tells the owner in a notice and the log ("The update to bots vX did not start, so bots went back to vY"). The house and `~/.config/bots` are never part of an update, and a release never rewrites `bots.yaml`: a new key goes in after the new code runs (below).

A git clone does not update itself: the card and `bots update` say to `git pull`, `npm ci` and restart.

### The weekly look

`check_updates: true` in bots.yaml has bots ask GitHub once a week whether a newer release is out. It is off until you turn it on: Settings, System, Updates, Every week. The request is the one Check for updates makes, `GET https://api.github.com/repos/<repository>/releases/latest`, and carries nothing about you, your house or the version you run (GitHub sees your network's address, as with any request). When a newer release is out, `GET /api/status` has it as `update: {tag, url}` (else null) and the page shows a quiet notice that leads to Update. Nothing is downloaded or installed by itself. What the last look found is kept in `runs/update-check.json`, so a restart does not ask again; with no answer it tries again a day later (`src/update-check.ts`). A git clone never asks.

### The data format

A house records the form its data is kept in as one number, `runs/data-format.json` (`src/data-format.ts`, `DATA_FORMAT`). A release raises the number only when it writes something an older release cannot read: a migration of `runs/state.sqlite`, a renamed folder, a record in a new shape. A new key that older code refuses is not that: it follows Upgrading and downgrading below. Each start writes the number when its own is higher, and refuses to start, touching nothing, when the house's is higher: a newer bots opened it, and the message names that version.

Going back reads the same number. Go back is not offered on the card when the version kept beside this one cannot read the house, and `bots update --to <tag>` and the installer's `--version` refuse such a tag before anything switches. The launcher does not go back to it after three failed starts either: it stays on the new version and logs why, since the older one would only refuse in turn. A release from before the file reads format 1, and an unmarked house counts as readable by every version.

A release is a tag `vX.Y.Z` with a GitHub release ([Releasing](releasing.md)).

### Signed releases

A release carries its own source as `bots-<tag>.tar.gz`, a list `SHA256SUMS` with the hash of every file in it, and `SHA256SUMS.sig`, a signature over that list (ECDSA P-256 over SHA-256, which the `openssl` of a stock Mac and Linux can check). The installer and an update download the list and the signature first, and install only when one of the public keys they carry made the signature, the list names this tag's tarball, its hash is that of the file that came, and the tree inside says it is that version. Anything else is refused with a sentence, and nothing changes. The keys are the `RELEASE_KEYS` list at the top of `install/install.sh`: an installed copy reads them from its own, and Bots.app runs the installer it carries, so a new key arrives with a release the old key signed.

Releases before v0.7.26 carry no signature. Going back to one works while its folder is still in `versions/`, which needs no download; it is not downloaded again. `--from-dir` checks nothing: it installs a tree you already have.

By hand, with the key in a file: `openssl dgst -sha256 -verify key.pem -signature SHA256SUMS.sig SHA256SUMS`, then `shasum -a 256 -c SHA256SUMS`.

## Making a house

`init` makes a house from `house-template/`: `bots.yaml`, the personas `admin` and `example`, `scripts/`, `owner/inbox` and `work/`. It takes flags only and asks nothing:

```
node src/cli.ts init [path] [--name <name>] [--model-url <url> --model-id <id> [--key-file <name>]] [--with-builder --build-repo <url|path>]
```

`path` defaults to `BOTS_HOUSE`, else `~/Bots`. `--name` is how the personas address the owner. `--model-url` and `--model-id` write the `model:` block ([Model](model.md)); `--key-file` names a file in `~/.config/bots/` that holds the server's key, and `init` never writes that file. `--with-builder` adds the builder persona and needs `--build-repo`, the repository a build pushes its branch to: without it a build would push to the origin of this clone. Without any flag you get a house that starts with no model and no owner name, and runs wait until `bots.yaml` has a model block.

`init` writes nothing into a house that exists, and it refuses a folder that holds anything else, a file, and a folder inside this repository (its files would be committed). It makes the API token, `~/.config/bots/token`, when there is none. That token, `connections.json` and the key files in `~/.config/bots/` belong to the user, not to the house: every house of one user shares them. The token and the model's key file are read as the secret store reads its files (`src/secret-file.ts`): never through a symbolic link, only a regular file of the user's. One that others can read (an old install wrote the token before setting its mode; a key written with `echo key > file` is 0644) is set to 0600 with a `WARN ... it is now 0600` line, and `~/.config/bots` itself is made 0700, or set to 0700 with a WARN when bots reads the token; a link or another user's file or folder is refused with a sentence saying what to do: `up` and the CLI stop on the token, and a refused key file means no key (the probe, Settings' Check now and `config check` say why). When the default port is already in use, it prints the next steps with a free `BOTS_PORT=`. Exit codes: 0 made, or already a house and no flag given, or `--help`; 1 the target or the new `bots.yaml` is wrong, which includes an existing house given any flag (nothing in it is changed); 64 usage or a value a validator refused, such as a `--build-repo` path that does not exist. A folder is a house when it holds `bots.yaml` or a persona (`personas/<id>/persona.md`; the config loads such a house with its defaults). `init` ends with the next commands (`bots` for an installed copy, `node src/cli.ts` in a clone): `config check` when it wrote a model block, `up` or `service install`, and `open`; a house made with no model flags is told to choose a model in Settings, Model ([Model](model.md)).

## Backup and restore

```sh
bots backup                              # bots-backup-<date>.tar.gz in this folder
bots backup ~/Backups/bots.tar.gz        # a file you name
bots restore ~/Backups/bots.tar.gz ~/Bots-restored
```

`bots backup` puts the whole house in one file: personas, memory, skills, messages, files, bots.yaml and the state, with every conversation. It is safe while bots runs: the databases in `runs/` go through SQLite's own backup, so each is one consistent state, and other files are read whole. For a copy of one exact moment, run `bots service stop` first. The file is readable by you alone (mode 600) and nothing in it is encrypted, so keep it somewhere private. It is never written over another file, nor into the house.

Not in it: your keys and sign-ins (`~/.config/bots`) and connections' secrets (the Keychain, or the store on Linux), which are not in the house; a file in the house whose name says it holds a key (`.env`, `*.pem`, `*.key`, `id_ed25519` and the like); links; the builds' clone and worktrees (`builds/`); and a workspace's volume ([Shell](shell.md)). The command names what it left out. A key you pasted into bots.yaml, a message or a note is in it.

`bots restore` makes a house in a new or empty folder, and refuses any other. It refuses an archive with a link or a path that leads out of the folder, one that is damaged, and one a newer bots made whose [data format](#the-data-format) this one cannot read; then nothing is left behind. A restored house brings its plugins and scripts, which run as you, so restore only a backup you know the origin of. Do not run the restored house and the one it came from at the same time: both would answer the same messages and fire the same schedules.

To move to another computer: install bots there, `bots service stop`, move the new `~/Bots` aside, `bots restore <file> ~/Bots`, `bots service start`. Then enter the model's key in Settings and the connections' secrets in Apps, and sign your other devices in again. The code is `src/backup.ts` and `src/tar.ts`.

## A throwaway house

`fixture` starts a house for a check (a browser look, a run, a screenshot) that cannot reach a real one:

```
node src/cli.ts fixture [--dir <folder>] [--port <n>] [--model-url <url> [--model-id <id>] | --no-model] [--name <owner>] [--keep] [--json]
```

It makes a scratch `HOME` and house in a new folder under the system's temp folder (or `--dir`, new or empty), with an owner named Sam and a `model:` block that points at a local port nothing listens on, so a run fails fast as a model that is down. `--model-url` points it at a real server instead (`--model-id` defaults to `x`; a key file has to be copied into the scratch home by hand), and `--no-model` writes no block, so runs wait. It picks a free port, starts `up` there with every other `BOTS_` variable dropped and its own Keychain service (`bots-fixture`), waits for `/api/status`, and prints `url`, `signin` (a one-time signed-in link), `port`, `dir`, `house`, `home`, `pid`, `log` and `token`, one per line, or as one JSON line with `--json`. Ctrl-C (or SIGTERM) stops it and removes the folder; `--keep` leaves it, and a later `--dir` on that folder starts the same house again.

It refuses before writing anything: port 7766 and the port the default house's `bots.yaml` names, a port already in use, a folder that is, holds or sits inside `BOTS_HOUSE`, `~/Bots` (under `HOME` and under the user's real home), `~/.local/share/bots` or `~/.config/bots`, a folder that is not empty and was not made by `fixture`, and a house whose `runs/pi-bots.lock` names a live process. Exit codes: 0 stopped on a signal, 1 refused or did not start, 64 usage.

bots runs from a folder of its own, not from an npm package: Node refuses TypeScript files under `node_modules`, so `npm install -g` does not work. The installer is the way to get the `bots` command; from a clone, `alias bots="node $PWD/src/cli.ts"`.

## Upgrading and downgrading

Newer versions add keys to `bots.yaml` and `persona.md`, and new values to `bots.tools`. Older code refuses a key it does not know, and a house that carries one does not start on it. So a new key goes in after the new code is running, and every key the older code does not know comes out before you run older code:

- After an upgrade, add a new key only when the new code is running (`node src/cli.ts status` shows it). Check the file first with `node src/cli.ts config check` and, for plugins, `node src/cli.ts plugins`.
- Before a downgrade, remove those keys without restarting (a running process has already read the file), then run the older code.
- The keys added since the daemon bots replaced: in `bots.yaml` `model`, `models`, `default_model`, `owner`, `plugins`, `plugins_off`, `voice`, `tasks_daily`, `digest` (and its later fields `daily` and `daily_at`), `daily_tokens`, `monthly_tokens` and `check_updates`; in `persona.md` `bots.jobs`, `bots.shell`, `bots.shell.connections`, `bots.connections`, `bots.runs_on`, `bots.daily_tokens` and `bots.model` (and `bots.runs_on`'s value `workspace`, newer than the key: older code fails a persona that has it); and the `bots.tools` values `script_propose`, `tasks` and `browser`, plus any name a plugin gives. A model's `kind` gained the values `anthropic` and `chatgpt`: older code refuses an entry that has one.
- A persona import's card carries its skills (`skills`, `source` and `notes` in the proposal file). Older code reads the card and, approved there, writes persona.md without the skills: answer import cards before a downgrade.
- A grant's uses and Undo moved into the decision log after 0.7.6 ([Connections](connections.md#the-decision-log)); the data format did not change, since an older release reads every file it read before. On one, Activity's Allowed and the Approvals page's uses today miss the uses since the upgrade, a grant's hourly cap counts only its own files, so it may run up to 30 more times in the hour after the downgrade, and a use from before the upgrade that was undone after it offers Undo again: do not press it. The receipts of personas' own changes are ignored, with their chat lines left as plain notices.
- A persona named `owner` made after a downgrade to code that does not reserve the name fails to load when you upgrade again.
- A new house rolled back to code from before the owner setting is read as one that has an `alex/` folder. Rolling forward again then refuses with both folders: move `owner/inbox` into `alex/inbox`, or move `alex/` and `about-alex.md` out first ([The Owner](owner.md)).

bots.yaml still accepts three keys of the daemon bots replaced and ignores them: `agents` (`symlink` or `copy`), `approval_timeout` (a duration) and `opencode_accept_version`. Each is checked for its shape so an old house starts unchanged; removing them is the contract step. persona.md's `workdir` is refused with the reason: hand work to a worker with `bots.workers` instead.

## Restarting from Settings

The Settings page can write a changed bots.yaml and restart bots ([Settings Page](settings-page.md)). It ends the process with status 75 and relies on a supervisor to start it again: the templates restart on any exit, and a supervisor of your own sets `BOTS_SUPERVISED=restart-on-exit` to say it does. Without one, the page writes the file and tells you to restart bots yourself. While the model answers, or an update is settling, it refuses in the first two minutes after a start, because a start that has not lasted a minute counts as a failed one (for the revert below, and for an update's launcher). It refuses unless bots is idle; messages that only wait for a model that does not answer do not count.

The file bots last started with is `bots.yaml.previous`, and a start that cannot use the file the page wrote puts it back and keeps the failed one as `bots.yaml.rejected`. Before a downgrade to code from before this page, restart once from Settings until nothing is waiting, or delete `runs/settings-marker.json` and `runs/settings-candidate.*`: older code ignores these files, but it would not revert a failed start.
