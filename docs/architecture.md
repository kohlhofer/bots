# Architecture

One page on how the parts fit together, with a link to the file that says exactly what each part does. Where this page and that file differ, the file wins.

## The System

```mermaid
flowchart LR
  owner([Owner: web page, Bots.app, voice])
  others([Another persona, a schedule, a card answered, a task, a job])

  subgraph proc [One Node process: bots up]
    web[Web API and page<br/>src/web.ts, src/web-*.ts]
    plugins[Plugin loader<br/>src/plugin.ts]
    queue[Queue<br/>src/queue.ts]
    runtime[Runtime on Pi Durable<br/>src/runtime.ts]
    tools[House and file tools]
    outward[Shell, browser,<br/>connections, build]
    gate{Trust gate<br/>src/gate.ts}
    card[Approval card]
  end

  house[(The house<br/>BOTS_HOUSE)]
  model[Model server]
  world[Public web, apps,<br/>MCP servers, GitHub]

  owner -- sends --> web
  web -- live events --> owner
  web -- writes the message --> house
  others -- a file --> house
  house -- each sweep --> queue
  queue -- a slot is free --> runtime
  plugins -. tools, routes, pages .-> runtime
  runtime -- prompt --> model
  runtime -- tool calls --> tools
  runtime -- tool calls --> outward
  tools -- memory, skills, work/ --> house
  outward --> gate
  gate -- allowed --> world
  gate -- else --> card
  card -- the owner's answer is a new message --> house
```

Everything that wakes a run arrives as a file in the house, and the queue is rebuilt from those files on every sweep, so a restart loses nothing. The queue puts the owner first, then messages, then schedules, and holds each persona to a rate and a deadline ([Runs](runs.md#how-a-run-goes)). The runtime is one Pi Durable harness and one SQLite store for every persona; each persona keeps one conversation from run to run ([Sessions](runs.md#sessions)).

The model is the house's `model:` block: an OpenAI-compatible server, an Anthropic key or a ChatGPT sign-in, each a provider plugin every house has ([Model](model.md)). Plugins add tools, routes, pages and house hooks ([Plugins](plugins.md)).

House tools (messages, memory, recall, skills, schedules, these docs) and the file tools on work/ act inside the house. Anything that acts outside it, or changes what a persona is, passes the trust gate or waits on a card ([Threat model](threat-model.md), [What an approval card is](getting-started.md#what-an-approval-card-is)). A new persona.md, a script and a line for the owner's profile always take a card.

Each kind of card (an Admin proposal, an MCP or connection call, a script, a browser step, a line for About you, a held note, a held skill or schedule change, an app, a setting, a git connection, a shared port, a limit) is a `CardKind` from `src/cards.ts`, exported by the kind's own module: how the Approvals page draws its cards, the persona and run each is listed under, the owner's notice when one is added, and what the owner's answer does. The runtime keeps one list of kinds and lists, counts, announces and answers every card, and writes the decision log's lines for them, by going through it; the MCP card's answer and call are `src/mcp-cards.ts`. A plugin cannot add a kind yet ([Known issues](known-issues.md#plugins)).

The house is data: persona folders, work/, run records, cards and the SQLite state. [The House](house.md#the-house) lists every file and what writes it. bots.yaml is written only from the Settings page ([Settings Page](settings-page.md)).

## The Containers

```mermaid
flowchart TB
  subgraph mac [Mounted from this Mac]
    rw[work/ and listed write paths<br/>read-write]
    ro[listed read paths, own folder<br/>read-only]
    vol[(the workspace's volume<br/>at /ws)]
  end

  subgraph vms [Apple container VMs: no network interface]
    browser[Browser<br/>one per run]
    shell[Shell in a container<br/>one per command]
    ws[Workspace<br/>one per persona]
  end

  link[Guest link<br/>a unix socket per guest]
  egress[Egress proxy<br/>src/egress.ts]
  conn[Connection proxy<br/>adds the credential]
  web[Public https sites]
  apps[Connected apps and git hosts]

  rw --> shell
  ro --> shell
  rw -- work/ only --> ws
  vol --> ws
  browser --> link
  shell --> link
  ws --> link
  link --> egress --> web
  link --> conn --> apps
```

On a Mac with Apple silicon three things run in Apple's `container` VMs: the browser, a shell with `bots.runs_on: container` and a shell with `bots.runs_on: workspace`. A guest has no network interface and no DNS, a read-only root and no capabilities. The browser gets no folder of the Mac. A container shell is a fresh VM for each command and sees work/, its listed paths and its own folder. A workspace is one container across commands and runs, and keeps what a command left in `/ws` on a volume that outlives it ([Shell](shell.md#in-a-container), [In a workspace](shell.md#in-a-workspace), [Browser](browser.md)).

The only way out of a guest is its socket back to the runtime. A connection to a site goes through the egress proxy, which allows public https and refuses loopback, the LAN, the tailnet and `.local` names. A connection of `bots.shell.connections` goes through the connection proxy, which adds the credential on the Mac, so the secret never enters the guest. A run that is tainted or has browsed reaches only the persona's listed hosts. On Linux none of these run ([On Linux](linux.md)).

## A Tool Call That Writes

```mermaid
flowchart LR
  call[A gated tool call] --> read{A listed read?}
  read -- yes --> runs([Runs])
  read -- no --> owner{Started by the owner alone,<br/>session: fresh?}
  owner -- no --> card([Approval card])
  owner -- yes --> clean{Nothing came back through<br/>a connection or the browser?}
  clean -- yes --> runs
  clean -- no --> card
```

A tool not listed as a read in `src/gate.ts` is gated, default-deny. A schedule, a job, a button's answer or a continuation is never a run the owner alone started, and a browser result or a connection's answer taints the run for its remaining calls ([Trust per run and taint](threat-model.md#trust-per-run-and-taint)). Two things let a call past a card the diagram would make: a standing grant the owner set for it, and, in a tainted run the owner alone started, the owner's own words of that run asking for it ([Standing grants](connections.md#standing-grants), [Words check](connections.md#words-check)).
