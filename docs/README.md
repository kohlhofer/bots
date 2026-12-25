# Documentation

One file per area. Each says what bots does there and where it stops. New here: start with [Getting Started](getting-started.md), then read [What Can Go Wrong](what-can-go-wrong.md).

## Use

Setting bots up and living with it.

- [Getting Started](getting-started.md): install, make a house, point it at a model, send a first message, and what an approval card is.
- [What Can Go Wrong](what-can-go-wrong.md): one page on what a bot can do to you, what limits it and how to stop everything.
- [Troubleshooting](troubleshooting.md): what to do when the page will not open, nothing answers, an update went back or a sign-in does not finish.
- [The Mac App](mac-app.md): Bots.app, the window, menu bar, notifications and installer around the bots on a Mac, and how it is built.
- [On Linux](linux.md): what runs on Linux and what does not, and why.
- [Setup by an Agent](agent-setup.md): the steps for an AI agent that sets up bots for someone: install, model, check, start, first answer.
- [Model](model.md): the model server a house needs, the `model:` block and the checks.
- [Running](running.md): installing, the `bots` commands, the login agent, signing in, updating, backup and restore, and downgrading.
- [Home](home.md): the page that shows what needs the owner.
- [Setup Page](setup-page.md): the per-persona page for what it can use.
- [Settings Page](settings-page.md): the model, the plugins, updates, devices and this computer.
- [The Owner](owner.md): who the owner is, and the profile every persona sees.
- [Connections](connections.md): MCP servers, connections and the Apps page.
- [Composio](composio.md): Composio's catalogue of apps in the Apps tab, the `composio:` block, and what Connect makes.
- [Tasks](tasks.md): the task board personas share.
- [Telegram](telegram.md): reach your bots from Telegram on your phone, what it can and cannot do, and who can read it.
- [House Digest](digest.md): the weekly notice of every persona's runs and the schedules that stopped firing, the daily one of what each persona made and what waits on you, and the `digest:` block.
- [Herdr](herdr.md): the `herdr` plugin: your coding agents in Herdr's terminals, listed and read by a persona, and a direction typed into one after your approval on a card.
- [Agents](agents.md): let another agent, such as Claude Code, ask your bots for things over MCP with a token of its own.
- [Browser](browser.md): the browser a persona can use, and its checks.
- [Shell](shell.md): the sandboxed shell, on the computer, in a container and in a workspace that keeps its files.
- [Scripts](scripts.md): scripts, jobs and their approval cards.

## Extend

Giving bots something new to do or show.

- [Plugins](plugins.md): writing and installing a plugin.
- [Display blocks](blocks.md): the cards, tables, steps and charts a persona shows in its chat with `bots_show`.
- [Surfaces](surfaces.md): the buttons and forms a persona shows in its chat.
- [Builds](builds.md): how a persona's change request becomes a pull request.
- [For Personas](personas.md): written to a persona: how its house runs, what lasts, cards and trust, its tools, and how to read these docs with `bots_docs`.

## Internals

How it works, what it holds back and how it is made.

- [Architecture](architecture.md): how the parts fit together, in three diagrams: the system, the containers, and when a tool call needs a card.
- [Runs](runs.md): how a run goes, sessions, run limits, run control and goals.
- [Learning](learning.md): skills, the weekly review, feedback, problems, recall and the docs a persona reads.
- [The House](house.md): the folders and files of a house, and attachments.
- [The Page](ui.md): the web page's files, modules and layering.
- [Plugins in the Core](plugins-core.md): what the core does with a plugin's declarations.
- [Retention](retention.md): every store that grows, what reads it and what is safe to delete.
- [Threat model](threat-model.md): what each control stops, what it does not, and what is yours to do.
- [Known issues](known-issues.md): the one list of limits and open problems, grouped by control.
- [Testing](testing.md): what the tests cover and how to run the opt-in ones.
- [Releasing](releasing.md): the maintainer's checklist for publishing.
