# bots

bots runs a house of AI personas on your own computer. A persona is a folder with a prompt, a memory and a set of tools: one reads your mail and tells you what matters, another keeps a task board, another writes code and opens pull requests. They work from messages, schedules and tasks, and for anything that changes the world outside their folder they stop and ask you on an approval card first. You talk to them in a web page that works on your phone too.

Everything stays on your computer except what you send to the model. The model can be your ChatGPT plan (Sign in with ChatGPT), Claude with an Anthropic key, one that runs on your Mac (LM Studio, Ollama), or another hosted one (OpenRouter, the OpenAI or Gemini API).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/home-dark.png">
  <img alt="The Home page: a box to write to a persona, and what needs you" src="docs/images/home.png" width="800">
</picture>

## Install

On a Mac, download `Bots.dmg` from the latest [release](https://github.com/kohlhofer/bots/releases/latest), drag Bots to Applications and open it: it installs bots and opens it in its own window, with approvals as notifications ([The Mac App](docs/mac-app.md)). Or open Terminal and paste:

```sh
curl -fsSL https://raw.githubusercontent.com/kohlhofer/bots/main/install/install.sh | bash
```

No admin password, Homebrew or Node needed. It installs bots for you, makes your house in `~/Bots`, keeps bots running in the background and opens it in your browser. Then choose a model in Settings, Model. [Getting Started](docs/getting-started.md) walks through it, and updates are one button in Settings, System.

## Status

- Young software with one maintainer. Written for one person on one computer who wants personas that ask before they act. It is not multi-user and not hosted.
- macOS on Apple silicon is the main target. Linux runs the core and says what it does not run (table below).
- One process runs every persona, on [Pi Durable](https://www.npmjs.com/package/@earendil-works/pi-durable): a run cut off by a crash or a restart carries on where it stopped.
- Written with Claude.

## What it does and does not protect

Each line cites [the threat model](docs/threat-model.md), which says more.

- A write through an MCP server or a connection waits on an approval card, a request on the Approvals page that you answer. It goes without a card only when you started the run yourself, the persona began that run with an empty conversation (a fresh run) and nothing a connection returned has been read in it. A shell connection is the exception: a command can use it while it runs with no card, a push to a listed host included.
- The runtime holds the credentials of connections, and a persona does not read them. One exception: `bots.shell.secrets` hands a secret file to every command of that persona's shell as an environment variable, so a steered persona can read it and send it to a listed host ([known issues](docs/known-issues.md#shell)). Shell connections and keys exported in your own terminals are covered in the threat model.
- On macOS a shell command runs in a sandbox with your home closed and only listed hosts reachable. The browser runs in a VM and sends a form only when your words cover it or you approve a card. The check of your words is done by a model: "The checker is the house's local model and can be wrong."
- It does not stop a persona misusing what it may already do: "anything the persona knows can be sent to any public site, in a URL or through a page".
- Approved scripts run as you with no sandbox. "A shell command can read the environment of every process the owner runs outside a sandbox", and any program running as you can read the Keychain items and the token. There is no spend limit.

## Requirements

| What | Needed for |
| --- | --- |
| macOS or Linux, arm64 or x64 | everything (the installer brings Node 24) |
| A model that calls tools, on a server that speaks the OpenAI API, with a context length of at least 98304 tokens (131072 recommended) | runs ([Model](docs/model.md)) |
| macOS 26 on Apple silicon, and Apple's `container` | the browser and the container shell |
| git, `gh`, the `pi` coding agent and a repository of your own | builds |

## Platforms

| | macOS | Linux |
| --- | --- | --- |
| Core, web page, messages, memory, skills, tasks, goals | yes | yes |
| Approval cards, connections, plugins, scripts and jobs | yes | yes, with an encrypted file store for secrets |
| Shell on the computer | yes | unavailable |
| Shell in a container | yes | unavailable |
| Browser | yes | unavailable |
| Builds | yes | unavailable |
| Login agent (`bots service install`) | launchd | systemd user unit |

Linux says what is unavailable and why, in Setup and in the tool's own answer ([On Linux](docs/linux.md)). Other systems are untested.

## From a git clone

For working on bots, or running it without the installer (Node 24 of your own):

```sh
git clone https://github.com/kohlhofer/bots.git && cd bots
npm ci
node src/cli.ts init ~/Bots --name "Your Name"
node src/cli.ts up
```

Then `node src/cli.ts open` signs the browser in. A clone updates with `git pull` and `npm ci` ([Running](docs/running.md)).

## Documentation

New here? [Getting Started](docs/getting-started.md) is one page from install to first answer. [docs/README.md](docs/README.md) lists one file per area. [Architecture](docs/architecture.md) shows how the parts fit together. Then [Model](docs/model.md), [Running](docs/running.md), [the threat model](docs/threat-model.md) and [known issues](docs/known-issues.md). See also [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) and [LICENSE](LICENSE).

## License

bots is made by [Field Bureau and Werkstatt LLC](https://fieldbw.com) and released under the Apache License 2.0 ([LICENSE](LICENSE), [NOTICE](NOTICE)).
