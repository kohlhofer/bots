# Setup by an Agent

This page is for an AI agent (Claude Code, Codex or another that can run commands) whose user asked it to set up bots on their computer. A person can follow it too, though [Getting Started](getting-started.md) is the easier read. To connect an agent to a house that already runs, see [Agents](agents.md).

Keep to the order below: with the model set before bots first starts, the page opens ready to use.

## Rules

- Use the installer. A git clone is for working on bots itself, and `AGENTS.md` at the root of the repository is for that work, not for this.
- Never ask for an API key in the chat, and never print one. The user puts it in its file in their own terminal (step 3).
- Do not read or show `~/.config/bots/token` or a file in `~/.config/bots/` that holds a key.
- Do not change a house that exists. Step 1 finds one.
- Do not answer an approval card for the user, and add no plugin they did not ask for.

## 1. Look first

```sh
uname -sm
ls -d ~/Bots ~/.local/share/bots 2>/dev/null
curl -s -o /dev/null -m 3 http://127.0.0.1:7766/ && echo "port 7766 is taken"
```

bots runs on macOS and Linux, arm64 or x86_64. On Windows, stop and say so.

If `~/Bots` or `~/.local/share/bots` exists, bots was installed before. Run `~/.local/bin/bots service status`, tell the user what you found and ask what they want. `~/.local/bin/bots update` takes a new release.

If something else has the port, go on and set another `port:` in step 3.

## 2. Ask, then install

Ask the user two things: what the personas should call them, and which model to use.

| Model | What the user needs |
| --- | --- |
| ChatGPT plan | ChatGPT Plus or Pro. They sign in on the page in step 5 |
| Claude | An API key from console.anthropic.com, paid per use. A Claude subscription does not work here |
| On this computer | LM Studio or Ollama running, with a model that calls tools and a context length of 131072. About 32 GB of memory or more |
| Another server | An OpenAI-compatible address, a model id and its key if it has one (OpenRouter, the OpenAI API, the Gemini API, a server on their network) |

Then install without starting:

```sh
curl -fsSL https://raw.githubusercontent.com/kohlhofer/bots/main/install/install.sh | bash -s -- --name "Sam" --no-service --no-open
```

It exits 0 when it is done. The `bots` command is `~/.local/bin/bots`, which your shell may not have on its PATH yet, so call it by that path.

## 3. Set the model

Run the line for what the user chose:

```sh
~/.local/bin/bots model set --kind chatgpt --id gpt-6.2-sol
~/.local/bin/bots model set --kind anthropic --id claude-sonnet-5-5 --key-file anthropic_key
~/.local/bin/bots model set --url http://127.0.0.1:1234/v1 --id the-id-the-server-lists
```

The last is LM Studio; Ollama is `http://127.0.0.1:11434/v1`, and `curl -s <url>/models` lists the ids. Add `--key-file openrouter_key` (any name) for a server that asks for a key. `bots model list --kind anthropic` or `chatgpt` prints the ids that provider has. It writes the `model:` block in `~/Bots/bots.yaml` and refuses what bots would not start with.

`--key-file` names a file in `~/.config/bots/`. Ask the user to run this in their own terminal, with the same name, and to paste the key at the prompt. Nothing shows as they paste:

```sh
~/.local/bin/bots model key anthropic_key
```

For another port, change the `port: 7766` line in that file. If the user asked for a plugin, add it now too ([Turning on a plugin](#turning-on-a-plugin)), and no restart is needed.

## 4. Check it

```sh
~/.local/bin/bots config check
```

| Exit | Meaning |
| --- | --- |
| 0 | The file is right, the server answers and lists the model |
| 1 | The file is wrong, or the key file is missing or empty. The message says which |
| 2 | The file is right and the server is not ready: it is off, refused the key or does not list the id. With `kind: chatgpt` this is expected until the user signs in |

It does not check that the model calls tools, or how long a context the server gives it. On the user's own server, tell them to set the context length there to 131072 (Ollama: `OLLAMA_CONTEXT_LENGTH`; LM Studio: the load setting). A shorter one cuts the prompt silently ([Model](model.md)).

## 5. Start and open

```sh
~/.local/bin/bots service install
~/.local/bin/bots open
```

`service install` keeps bots running and starts it at login. It exits 0 once bots answers, and 1 when it did not within a minute: read the end of the log it names. `open` signs the browser on this computer in. It prints a link too, which works once and for two minutes. Give the user that link if no browser opened.

For the ChatGPT plan, the user now goes to Settings, Model, presses Edit and then Sign in with ChatGPT.

- No systemd (a container, some WSL setups): `service install` says so and exits 3. Start bots yourself, and tell the user it stops with the machine:

  ```sh
  nohup ~/.local/bin/bots up > ~/bots.log 2>&1 &
  ```
- No browser on that computer: `open` says so and prints the link. Give it to the user.
- A container: 127.0.0.1 inside it is not the user's own, so the page needs the container's host network, or a tunnel into it.
- A computer reached over SSH: the page listens on 127.0.0.1 only. The user runs `ssh -L 7766:127.0.0.1:7766 <host>` on their own computer and opens the link there. Leave `bind` as it is.

## 6. See an answer

```sh
~/.local/bin/bots status
~/.local/bin/bots send example "Say hello in one line."
```

`status` shows `"model": "ok"` once the model answers. `send` writes as the user, so send only this one line, and say that you did. The answer is a new file in `~/Bots/owner/inbox/` and shows in the chat with `example`. With no answer after a minute or two, read the newest record in `~/Bots/runs/<date>/`, then [Troubleshooting](troubleshooting.md). A model that answers but never calls tools leaves no message.

## 7. Hand over

Tell the user:

- where the house is (`~/Bots`), which model runs and that `bots open` brings the page back
- to tell `admin`, in their own words, what they want help with. It proposes a persona and they approve the card
- that Settings, Plugins has the task board and more ([Plugins](plugins.md))
- what bots does not protect ([The Threat Model](threat-model.md)), and that token caps are off until they set them ([Spend caps](model.md#spend-caps))

## Turning on a plugin

Ask first. The user can press Turn on in Settings, Plugins. From a terminal, list its folder in `~/Bots/bots.yaml`, through `current` so it survives updates:

```yaml
plugins:
  - ~/.local/share/bots/current/plugins/tasks
```

Check with `~/.local/bin/bots plugins`, which exits 0 when every plugin loads. If bots already runs, restart it while `bots status` shows nothing under `running`: `~/.local/bin/bots service stop`, then `~/.local/bin/bots service start`. Without the login agent, end the `bots up` process and start it again. To write a plugin, read [Plugins](plugins.md) and copy `plugins/moon`.

## Undoing it

`~/.local/bin/bots uninstall --yes` removes what the installer and `service install` made, and lists it. `~/Bots` and `~/.config/bots` hold the user's own data and stay: leave them unless the user asks.
