# Documentation

One file per area. Each says what bots does there and where it stops. New here: start with [Getting Started](getting-started.md).

- [Architecture](architecture.md): how the parts fit together, in three diagrams: the system, the containers, and when a tool call needs a card.
- [For Personas](personas.md): written to a persona: how its house runs, what lasts, cards and trust, its tools, and how to read these docs with `bots_docs`.
- [Getting Started](getting-started.md): install, make a house, point it at a model, send a first message, and what an approval card is.
- [Setup by an Agent](agent-setup.md): the steps for an AI agent that sets up bots for someone: install, model, check, start, first answer.
- [The Mac App](mac-app.md): Bots.app, the window, menu bar, notifications and installer around the bots on a Mac, and how it is built.
- [Troubleshooting](troubleshooting.md): what to do when the page will not open, nothing answers, an update went back or a sign-in does not finish.
- [Running](running.md): installing, the `bots` commands, `init`, the login agent, signing in, updating, and upgrading and downgrading.
- [On Linux](linux.md): what runs on Linux and what does not, and why.
- [Model](model.md): the model server a house needs, the `model:` block and the checks.
- [Runs](runs.md): how a run goes, sessions, run limits, run control and goals.
- [Learning](learning.md): skills, the weekly review, feedback, problems, recall and the docs a persona reads.
- [The Owner](owner.md): who the owner is, and the profile every persona sees.
- [The House](house.md): the folders and files of a house, and attachments.
- [Home](home.md): the page that shows what needs the owner.
- [Surfaces](surfaces.md): the buttons and forms a persona shows in its chat.
- [Display blocks](blocks.md): the cards, tables, steps and charts a persona shows in its chat with `bots_show`.
- [Setup Page](setup-page.md): the per-persona page for what it can use.
- [Settings Page](settings-page.md): the read-only page for the model, the plugins and this computer.
- [The Page](ui.md): the web page's files, modules and layering.
- [Connections](connections.md): MCP servers, connections and the Apps page.
- [Plugins](plugins.md): writing and installing a plugin.
- [Plugins in the Core](plugins-core.md): what the core does with a plugin's declarations.
- [Builds](builds.md): how a persona's change request becomes a pull request.
- [Scripts](scripts.md): scripts, jobs and their approval cards.
- [Tasks](tasks.md): the task board personas share.
- [Shell](shell.md): the sandboxed shell, on the computer, in a container and in a workspace that keeps its files.
- [Browser](browser.md): the browser a persona can use, and its checks.
- [Agents](agents.md): let another agent, such as Claude Code, ask your bots for things over MCP with a token of its own.
- [House Digest](digest.md): the weekly notice of every persona's runs and the schedules that stopped firing, the daily one of what each persona made and what waits on you, and the `digest:` block.
- [Herdr](herdr.md): the `herdr` plugin: your coding agents in Herdr's terminals, listed and read by a persona, and a direction typed into one after your approval on a card.
- [Composio](composio.md): Composio's catalogue of apps in the Apps tab, the `composio:` block, and what Connect makes.
- [Testing](testing.md): what the tests cover and how to run the opt-in ones.
- [Threat model](threat-model.md): what each control stops, what it does not, and what is yours to do.
- [Releasing](releasing.md): the maintainer's checklist for publishing.
- [Known issues](known-issues.md): the one list of limits and open problems, grouped by control.
- [Retention](retention.md): every store that grows, what reads it and what is safe to delete.
