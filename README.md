# bots

"I want someone to plan dinners for the week and keep the shopping list."

You write that to `admin`, the bot that makes other bots. It answers with a card: a new bot called `cook`, what it is told to do, the tools it gets and that it wakes on Sundays at 17:00. You press Approve. From then on a plan and a shopping list wait for you every Sunday evening. Tell `cook` that nobody likes fennel, and it remembers.

![Writing the request on Home, approving the card for cook, then asking cook for a week without fennel](docs/images/demo.gif)

The app in this clip is real and the model is scripted, so yours will take longer and say it differently.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/home-dark.png">
  <img alt="The Home page: a box to write to your bots, a new bot waiting for approval, and the messages below it" src="docs/images/home.png" width="800">
</picture>

bots runs a house of such personas on your own computer. Each is a folder with a prompt, a memory and the tools you gave it. They wake for messages, schedules and tasks, and when a step needs your say they stop and show you a card.

You talk to them on a web page, from the computer or your phone. Your files, their memories and every conversation stay on your computer, except what is sent to the model and to the services you connect. Read [What can go wrong](docs/what-can-go-wrong.md) before you give one your mail.

## Install

On a Mac, download [Bots.dmg](https://github.com/kohlhofer/bots/releases/latest/download/Bots.dmg), drag Bots to Applications, open it and press Install bots. It needs no admin password, Homebrew or Node ([The Mac App](docs/mac-app.md)).

On Linux, or if you would rather use a terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/kohlhofer/bots/main/install/install.sh | bash
```

Both make your house in `~/Bots`, keep bots running in the background and open the page. Each release is signed, and the installer checks it.

<details>
<summary>Or have your agent do it</summary>

Paste this into Claude Code, Codex or another agent that can run commands on your computer. You paste any key yourself, so it stays out of the chat ([Setup by an Agent](docs/agent-setup.md)).

```text
Set up bots on this computer for me. Read
https://raw.githubusercontent.com/kohlhofer/bots/main/docs/agent-setup.md
and follow it. Ask me which model to use first.
```

</details>

## First Steps

1. Choose how your bots think. Home asks first: your ChatGPT plan (Plus or Pro, no key), Claude with an Anthropic API key, a model on your own computer through LM Studio or Ollama, or a hosted one such as OpenRouter.
2. Say hello to `example`.
3. Tell `admin` what you want help with. It proposes a persona, and nothing is made until you approve the card.

[Getting Started](docs/getting-started.md) has each step in detail. Updates are one button in Settings, System, `bots backup` copies the whole house into one file, and `bots uninstall` takes bots off again and leaves your house.

## Plugins

The task board, the app catalogue and even the model providers are plugins. A plugin can give personas tools, add a page to the sidebar, put a section on Home, run a service, take part in every run and add its own settings.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/board-dark.png">
  <img alt="The Board, a page added by the tasks plugin, with three tasks under way" src="docs/images/board.png" width="800">
</picture>

These come with bots. Each is one button in Settings, Plugins (`embeddings` asks for a model first):

| Plugin | What it adds |
| --- | --- |
| `tasks` | A board. Personas hand each other work and you see where it is ([Tasks](docs/tasks.md)) |
| `composio` | Gmail, Notion, Linear, Slack and the rest of Composio's catalogue, signed in once and given to the personas that need them ([Composio](docs/composio.md)) |
| `mcp-server` | Claude Code and other agents can ask your personas for things, each with its own token ([Agents](docs/agents.md)) |
| `telegram` | Write to your personas from Telegram and read their answers there, with no Tailscale. Telegram can read those messages ([Telegram](docs/telegram.md)) |
| `digest` | A weekly account of what each persona did, and a daily one if you want it ([Digest](docs/digest.md)) |
| `embeddings` | Recall by meaning as well as by words ([Learning](docs/learning.md)) |
| `herdr` | A persona that looks after your coding agents in Herdr ([Herdr](docs/herdr.md)) |
| `menu-order` | Your own order for the personas and the sidebar ([The Page](docs/ui.md)) |
| `moon` | The moon's phase. It is the example to copy |

### Write Your Own

A plugin is a folder with an `index.ts`. There is no build step and nothing to install. This is a whole one:

```ts
export default {
	name: "dice",
	description: "Rolls a die.",
	tools: (env) => [
		{
			tool: {
				name: "dice_roll",
				description: "Rolls one die and returns the number.",
				parameters: { type: "object", properties: { sides: { type: "integer", minimum: 2 } }, required: ["sides"] },
				replay: "safe",
				execute: async ({ sides }: { sides: number }) => env.text(String(1 + Math.floor(Math.random() * sides))),
			},
			guide: "dice_roll(sides): rolls one die.",
			label: "Dice",
			line: "Rolls a die",
			effect: "read",
			taints: false,
		},
	],
};
```

Save it as `~/Bots/plugins/dice/index.ts` and run `bots plugins ~/Bots/plugins/dice` to check it. Add it in Settings, Plugins, then switch it on for a persona on its Setup page.

Each tool declares whether it only reads or changes something, and whether its results carry text from outside. bots uses that to decide when a call may run and when it has to ask you. A plugin itself runs as you, with your files and your Keychain, so add only code you have read. [Plugins](docs/plugins.md) covers pages, services, house hooks and the versioned API, and an agent can write a plugin from it.

## What It Does and Does Not Protect

[The threat model](docs/threat-model.md) says more about each of these.

- A write through an MCP server or a connection waits on an approval card. It goes without one only when you started the run yourself, the persona began it with an empty conversation and nothing from a connection has been read in it. A shell connection is the exception: a command can use it while it runs with no card, a push to a listed host included.
- bots holds the credentials of connections, and a persona does not read them. The exception is `bots.shell.secrets`, which hands a secret file to every command of that persona's shell ([known issues](docs/known-issues.md#shell)).
- On macOS a shell command runs in a sandbox with your home closed and only listed hosts reachable. The browser runs in a VM and sends a form only when your words cover it or you approve a card. A model makes that check, and it can be wrong.
- Anything a persona knows can be sent to any public site, in a URL or through a page.
- Scripts you approve run as you, with no sandbox. Any program running as you can read the Keychain items and the token.
- Token caps for the house and for each persona are off until you set them, and are checked before a run, never during one ([Spend caps](docs/model.md#spend-caps)). Set a limit with a provider that bills by use as well.

## Requirements

| What | Needed for |
| --- | --- |
| macOS or Linux, arm64 or x64 | everything (the installer brings Node 24) |
| A model that calls tools, with a context length of at least 98304 tokens (131072 recommended) | runs ([Model](docs/model.md)) |
| macOS 26 on Apple silicon, and Apple's `container` | the browser and the container shell |
| git, `gh`, the `pi` coding agent and a repository of your own | builds |

macOS on Apple silicon is the main target. Linux runs the page, messages, memory, skills, tasks, goals, approval cards, connections, plugins, scripts and jobs. It has no shell, browser or builds ([On Linux](docs/linux.md)). Other systems are untested.

## From a Git Clone

For working on bots itself, with Node 24 of your own:

```sh
git clone https://github.com/kohlhofer/bots.git && cd bots
npm ci
node src/cli.ts init ~/Bots --name "Your Name"
node src/cli.ts up
```

Then `node src/cli.ts open` signs the browser in. A clone updates with `git pull` and `npm ci` ([Running](docs/running.md)).

## Status

bots is young, has one maintainer and is written with Claude. It is for one person on one computer: not multi-user, not hosted. One process runs every persona on [Pi Durable](https://www.npmjs.com/package/@earendil-works/pi-durable), so a run cut off by a crash or a restart carries on where it stopped.

## Documentation

[docs/README.md](docs/README.md) lists one file per area, in three parts: using bots, extending it, and how it works inside. Good ones to read next are [Running](docs/running.md), [Troubleshooting](docs/troubleshooting.md) and [known issues](docs/known-issues.md). See also [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## License

bots is made by [Field Bureau and Werkstatt LLC](https://fieldbw.com) and released under the Apache License 2.0 ([LICENSE](LICENSE), [NOTICE](NOTICE)).
