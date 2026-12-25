# Troubleshooting

When something does not work, find what you see below. Each answer starts with what is safe, then gives one thing to check. Your house (`~/Bots`) holds your personas, their memory and their conversations: no step here deletes it, and none needs you to.

The log says most. On a Mac it is `~/Library/Logs/bots.log`; on Linux, `journalctl --user -u local.bots`. `bots service status` says whether the login agent is there and running. These commands are typed in Terminal (in Applications, Utilities).

## The page does not open

The browser says it cannot reach `127.0.0.1`. bots is not running, or not yet.

1. Run `bots service status`. If no login agent is installed, run `bots service install`.
2. If it is installed but bots stops again, the last lines of the log say why. A line about the port means another program uses it: set another `port:` in `~/Bots/bots.yaml`, then `bots service install` again.
3. Then `bots open`.

## The page asks for a token

This browser has not signed in yet, or it forgot (a private window, cleared data). Run `bots open`: it signs in the browser on this computer. Another computer or a phone is let in from a browser that is signed in: Settings, System, Devices makes a link and a QR code for it ([Running](running.md#signing-in)).

## Messages wait and nothing answers

Look at Settings, Model.

- **No model configured.** Choose one: Edit, then a provider ([Getting Started](getting-started.md#2-choose-a-model)). Your messages are kept and run once there is a model.
- **Not answering.** For a model on this Mac, LM Studio or Ollama is not running or has no model loaded: start it, then press Check now. For a hosted one, the line under State says what the provider answered: a refused key means the key is wrong or has no credit, and a ChatGPT plan past its limit waits until the plan allows more.
- **Ready, but a persona never uses its tools.** The model cannot call tools, or its server gives it too little context (at least 98304 tokens). Pick another model, or raise the server's context length ([Model](model.md)).

## A persona says it could not do something

That run ended as failed on purpose: the persona said why (`bots_report_failure`), and the notice quotes it. Fix what it names (a site it cannot reach, a connection that needs signing in again), then ask again.

## An update did not start, and bots went back

Nothing in your house changed. When a new version does not stay up for three starts, bots goes back to the one before by itself and tells you on the page. The log has the new version's error: report it, then try the update again later from Settings, System.

If the page says going back is not offered, the newer version changed how your house keeps its data, and the older one cannot read it. Stay on the newer version, or take a newer one still.

## bots says a newer bots last opened this house

An older copy started after a newer one changed the house's data, for example the installer run with `--version` and an old tag. bots stopped before it wrote anything. Run `bots update`, or run the installer again without `--version`.

## Sign in with ChatGPT does not finish

After you sign in, OpenAI's page sends the browser to `127.0.0.1:1455` on the computer bots runs on. On another computer or a phone that address does not load. Copy the whole address from the address bar and paste it into the box on Settings, Model. If bots says the port is in use, the Codex CLI is signing in at the same time: finish or cancel that, then start again.

## The Mac slept and a schedule did not run

A schedule runs only while the computer is awake and bots runs. After a sleep or a stop, each schedule that was due in the last 24 hours runs once, marked late; the times missed before that one do not each run again. A scheduled script runs only within 10 minutes of its time. Keep the Mac awake while it is plugged in (System Settings, Energy) if a schedule must run on time.

## Starting over

Do not delete `~/Bots` to fix something: it is everything your personas know. `bots backup` puts all of it in one file, also while bots runs, and `bots restore <file> <new folder>` makes a house from one ([Backup and restore](running.md#backup-and-restore)). To reinstall bots itself, run the installer again; it keeps the house and the port you use. To remove bots: `bots uninstall`. It lists what goes, asks, and leaves your house and `~/.config/bots` (the token, keys and sign-ins).

## Reporting a problem

Open an issue on GitHub with what you did, what you saw, what `bots version` and `bots config check` print, and the last lines of the log. Read them first: they name your folders and personas, so cut what you would rather not share. A security problem goes through GitHub's private reporting ([SECURITY.md](../SECURITY.md)).
