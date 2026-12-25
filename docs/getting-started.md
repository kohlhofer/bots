# Getting Started

This page takes you from nothing to a first answer from a persona. You need a Mac (or a Linux computer), about ten minutes, and a model for bots to think with. Every step links to the page that says more.

## 1. Install

The easiest way is the app: download `Bots.dmg` from the latest [release](https://github.com/kohlhofer/bots/releases/latest), drag Bots to Applications, open it and press Install bots ([The Mac App](mac-app.md)). It runs the same installer as the line below and then opens bots in its own window.

Or open Terminal (in Applications, Utilities), paste this line and press Return:

```sh
curl -fsSL https://raw.githubusercontent.com/kohlhofer/bots/main/install/install.sh | bash
```

It needs no admin password and nothing installed first: it brings its own copy of Node. It puts bots in `~/.local/share/bots`, adds a `bots` command, makes your house in `~/Bots` (the folder that holds your personas and everything they keep), starts bots in the background so it keeps running after you log out and back in, and opens it in your browser, already signed in.

An agent such as Claude Code can do all of this for you: [Setup by an Agent](agent-setup.md) has the steps, and the README the line to give it.

You get two personas. `example` is a plain starter to try things on. `admin` is the one that makes new personas for you.

If the browser did not open, open a new Terminal window and type `bots open`. That is also how you sign in another browser on this computer later.

## 2. Choose a model

bots has no model of its own, so Home first asks how your bots should think: a ChatGPT plan, Claude, a model on this computer or another service. Press one and the form for it opens. ([Model](model.md) says more about each.)

- **Your ChatGPT plan, no key.** If you pay for ChatGPT Plus or Pro, choose ChatGPT plan and press Sign in with ChatGPT. OpenAI's page opens; sign in there and come back. Pick a model (`gpt-6.2-sol` is a good start). Use counts against your plan's limits.
- **Claude, paid per use.** Make a key at [console.anthropic.com](https://console.anthropic.com), and give the account a spending limit. Choose Anthropic, paste the key (bots keeps it in a file only you can read and never shows it again), and pick a model (`claude-sonnet-5-5` is a good start).
- **On this Mac, free and private.** Install [LM Studio](https://lmstudio.ai), download a model whose page lists tool use, load it with a context length of 131072, and start its server (Developer, Start Server). In bots choose OpenAI-compatible server: when LM Studio is running, the form finds it and offers Use LM Studio, which lists its models. A Mac with 32 GB of memory or more is comfortable; a smaller one needs a smaller model, which makes more mistakes.
- **Another hosted model.** OpenRouter, the OpenAI API and the Gemini API are buttons under OpenAI-compatible server: press one, paste its key, press List models and pick one.

Press Use this model. bots restarts, which takes a few seconds, and Start using bots takes you to Home. A message you wrote before there was a model is answered now. To change the model later, go to Settings, Model, press Edit, then Save, then Apply and restart at the top of the page.

On your own server the model must be able to call tools, and the server must give it a context length of at least 98304 tokens (131072 recommended). A model that cannot call tools answers but never uses its tools, so personas seem to ignore you. If the first answer fails with an error from the model, look at those two first.

## 3. Say hello

The Home page has a box in the middle. It starts on `example`. Under it are two first steps you can press, which write the message for you to send: say hello to `example`, or have `admin` ask what you want help with. Below them are four bots that are ready, like a dinner planner; press one and approve the card that appears. Later the box starts on Anyone and shows which bot your words go to before you send them. Write a line, press Enter, and the page takes you to the conversation, where the answer appears as it is written. A message is how you give a persona work, and a persona answers in the same conversation.

To get a persona of your own, write to `admin` and say what it should do. It does not make it on the spot: it proposes the persona and waits for you.

## What an approval card is

A persona does a lot without asking, such as reading, remembering and writing in its own folder. For most things that change the house or an outside system, it stops and shows a card on the Approvals page. The card says exactly what will happen: the whole file, the whole script, the call and its arguments. The thing waits until you press the button, and a refusal is told to the persona. The same card shows in that persona's chat, above the conversation, so you can answer it there too. Each card is folded to who, what and when, with its buttons on it, so a card you can judge at a glance is answered without opening it; Show details opens the rest, since some carry a whole file or form. A browser card whose run waits for your answer right now is shown open. Once you press one of a card's buttons, all of its buttons are off, here and in the chat, until the answer is done and the cards are read again; an answer the server refused is said on the card itself, in its own words, and the buttons come back.

Not everything asks. A write you started yourself, by a persona whose session is fresh (a continuous session always asks), in a run that has read nothing from outside goes without a card, a shell connection needs none, and the browser sends a form when your own words cover it. [The threat model](threat-model.md) lists each case. The new persona that `admin` proposes is the first card you will see. Read it before you approve it, as a card is only as honest as what it shows.

## Updating

Settings, System, Updates has Check for updates. When a new version is out it says so, links to what changed, and Update installs it next to the one you run, waits until nothing is running and restarts on it. If the new version does not start, bots goes back to the one before by itself and tells you. An update never touches your house or your settings. In Terminal, `bots update` does the same. bots looks for a new version by itself only if you turn on Every week there. [Running](running.md#updating) says more.

`bots backup` puts your whole house in one file ([Backup and restore](running.md#backup-and-restore)). `bots uninstall` takes bots off this computer and leaves your house.

## Where to go next

- [Model](model.md): the model block, thinking, context and what to do when the server goes down.
- [Running](running.md): the `bots` commands, the login agent, updating and uninstalling.
- [Home](home.md) and [Setup Page](setup-page.md): what the page shows and how to turn a persona's tools on or off.
- [Connections](connections.md): give a persona an outside service, with its secret kept by bots.
- [What Can Go Wrong](what-can-go-wrong.md): one page to read before you connect your mail.
- [Troubleshooting](troubleshooting.md): when something does not work.
- [The threat model](threat-model.md) and [known issues](known-issues.md): what is protected, what is not, and what is yours to do.

## From a git clone

For working on bots itself, or to run it without the installer:

```sh
git clone https://github.com/kohlhofer/bots.git && cd bots
npm ci                                   # needs Node 24 or later of your own
node src/cli.ts init ~/Bots --name "Your Name"
node src/cli.ts up
```

`node src/cli.ts` takes every command `bots` does. A clone does not update itself: `git pull`, `npm ci`, then restart. `node src/cli.ts service install` keeps a clone running at login too. [CONTRIBUTING.md](../CONTRIBUTING.md) has the rest.
