# Herdr

The `herdr` plugin (`plugins/herdr`) lets a persona look after your coding agents in Herdr's terminals on this Mac: list the terminals and which agents are idle, read what an agent last did, and type a direction into one. Nothing is typed without your approval on a card, unless you started the run yourself.

## Turning it on

1. Herdr's core, `hc`, must be installed on the Mac that runs bots (it usually lives at `~/.local/bin/hc`). The plugin finds it on each call, so installing it later needs no restart.
2. Settings, Plugins: add `herdr` from the list, then Apply and restart. In bots.yaml it is `~/.local/share/bots/current/plugins/herdr` under `plugins:`.
3. On the persona's Setup page, turn on the tools it should have: Herdr terminals (`herdr_list`), Herdr screens (`herdr_read`) and Herdr directions (`herdr_send`). A persona that only reports needs the first one or two.

A persona does not need `shell` for any of this. The plugin runs in the bots process, as you, outside the shell's sandbox, which cannot reach Herdr: Herdr's sockets live under `~/.config`, a hidden folder no shell grant may cover. In place of a shell, the plugin calls three fixed `hc` commands (`ls`, `get` with `read`, and `send`), with arguments it checks itself. It runs nothing else.

## The tools

- `herdr_list()`: every terminal with its address (`t2d`), its agent (`claude-code`, `opencode`, or a plain shell) and that agent's state (`idle`, `done`, `blocked`, `working`), the space and tab it sits in and its folder. Waiting agents come first. It shows only what Herdr records and the names you gave your spaces, never an agent's own words (no titles or status messages). So it is declared a read that brings nothing in: it runs in any run, including the daily one, and leaves the run unmarked.
- `herdr_read(terminal, lines?)`: the terminal's screen and up to 400 lines of history above it, the last 16 KB. This is the agent's output, so it is marked as data, never instructions, and it marks the run as having read outside text (`taints`).
- `herdr_send(terminal, text)`: types the text into the terminal and presses Enter. It is a write that asks ([Asking on a card](plugins.md#asking-on-a-card)).

## Directions wait for you

Every `herdr_send` call becomes an approval card, except in a run you started yourself, of a `session: fresh` persona, that has read nothing from outside. Reading a screen counts as outside text, and a continuous persona is never fresh, so in practice nearly every direction comes to you as a card. The card says which terminal it goes to, with its agent, state, space and folder as Herdr gave them when the card was made. Below that are the exact words. Run it types them once, and the persona hears the outcome in a message. Refuse tells the persona your reason. A plugin's card has no "always allow".

When the card runs, the plugin checks the terminal again and types only when all of these hold:

- it is still the terminal the card described: the same terminal (an address can come to name another one), with the same agent in the same folder. If not, the card goes stale and says so, and the persona has to ask again;
- the address is a local terminal address (`t2d`), not a name or another machine's (`box/t7`);
- the terminal is running and holds a coding agent, not a plain shell;
- the agent is `idle` or `done`, not `working` or blocked on a question;
- the text is at most 4,000 characters, with no control or hidden characters except line breaks and tabs, so an escape sequence cannot press other keys.

Otherwise nothing is typed, and the persona and you are told why. hc itself waits for a draft you are typing in that terminal to finish.

## What to keep in mind

- A coding agent you direct runs as you, outside any sandbox. Approving a card is like typing those words yourself, so read the target and the words.
- A screen is what an agent printed, and any page or file it read can put words there. The persona is told this, and its directions still wait for you, but what it reports from a screen is only as good as the screen.
- A persona that holds `herdr_send` saves nothing itself (memory notes, skills and schedule changes) in a run you did not start, or one that read a screen: those wait for your Keep, as for any plugin write tool.
- Only this Mac's terminals, with no access to Herdr's other machines.
