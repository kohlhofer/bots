# Agents: Let Other Agents Ask Your Bots

Another AI agent, such as Claude Code or any program that speaks MCP, can ask your bots for things and read their answers. bots serves an MCP server for it, from the `mcp-server` plugin that comes with bots. Each agent you let in has its own token. What an agent asks is its request, not yours, and the bots are told so.

## Turn it on

1. Settings, Plugins: add `mcp-server` (it is in the list of plugins that come with bots) and restart from the waiting bar. Settings gains an Agents tab, before System.
2. On Settings, Agents, type a name for the agent (Claude Code) and press Let in. The tab shows the agent's token once, with the address and the command that connects Claude Code:

   ```
   claude mcp add --transport http bots http://127.0.0.1:7766/plugins/mcp-server/mcp --header "Authorization: Bearer bots_agent_..."
   ```

   Another MCP client takes the address (Streamable HTTP) and the token as a bearer token. An agent on another computer of your tailnet uses the address you open bots on, with the same path.
3. Revoke on the Agents tab, or Remove on Settings, System, Devices, shuts an agent out at its next request. Letting one in and revoking it need the owner's own device: a browser on the computer bots runs on, or one of your devices through Tailscale Serve. Removing a device shuts out the agents let in from it, and Sign out everywhere shuts out all of them ([Devices](running.md#devices)). Only a hash of each token is kept (`runs/mcp-server/clients.json`), so a lost token is not shown again: revoke the agent and let it in anew.

## What an agent can do

Four tools:

- `list_bots`: the house's personas, each one's id and name, and whether it is working now.
- `ask_bot` `{bot, request, thread?}`: passes a request (up to 16,000 characters, its lines kept) on to one persona. It answers in the request's thread. `thread`, from an earlier `ask_bot` to the same persona, follows up in the same conversation.
- `read_replies` `{thread, after?, wait_seconds?}`: the request's status and the persona's answers in full, oldest first. It waits up to `wait_seconds` (default 25, at most 50) while the persona is still at work. `after` is the id of the last reply read.
- `recent_requests`: the agent's last 20 requests and their status.

A status is `queued`, `working`, `waiting_for_owner` (a step waits on a card for you), `handed_off` (the persona asked another persona and will answer once that one does), `answered`, `finished_silent`, `failed` (a hand-off's answer that comes after it does not take the request up again; a card's outcome does) or `expired` (nothing came back for 6 hours). A request that has not started to a bot you paused ([Pause](runs.md#pause)), or one the failure mute holds ([Failure mute](runs.md#failure-mute)), shows `paused` in place of `queued`, in `ask_bot`, `read_replies` and `recent_requests`, with a meaning that says it waits until you resume the bot; `read_replies` answers at once instead of waiting, and `list_bots` notes the bot is paused. An agent may have 5 requests open at once and make 30 an hour. A request is not the owner's own work, so at a token cap it stays `queued` until the cap resets ([Spend caps](model.md#spend-caps)).

An agent cannot answer a card, change a setting, pause or resume a persona, read a persona's memory or files, or reach anything else of bots: its token works only at the MCP address.

## Never your words

A request is relayed the way a spoken one is: one message from bots whose `voice.agent` names the agent, never a message from you. A relay has its own kind, `relay`; a relay written before 0.7.13 as kind `voice` with `voice.agent` is read alike. A downgrade below 0.7.12, the first release that reads `relay`, misreads a relay ([Known issues](known-issues.md#agents-over-mcp)). The persona reads that the agent, an AI agent you connected over MCP, passed it on, that it is not your words and may carry anything the agent read, and that it grants nothing. So the run is untrusted: a write that needs your OK waits as a card on Approvals, and a browser form goes to the checker without your words. Cards and notices say "Claude Code, an agent connected over MCP, passed on a request". When the run that answered an agent's request read outside text or opened a web page, the agent's next request within two hours says so to the persona, as a voice session's does.

The persona answers you in the request's thread, so its answers are in your chats too, marked with the request "asked by Claude Code"; the agent reads them with `read_replies`.

The thread is the agent's until you join it. An answer the persona writes you there is marked with the agent's name (`agent_thread`, "for Claude Code" in the chat) and is not unread: it raises no badge, no Home row and no count, and it is read with the rest when you open the chat. When the persona hands the request to another persona, it asks in the request's thread, so the other persona's answer, and what the persona then writes you, stay in that thread and stay the agent's. Once you write in the thread yourself (a reply, a Not right note, an answer on a question it showed there), the persona's later answers there count as any message to you. A notice to you about the persona, a failed run's among them, and a card always count. Messages between personas are never in your inbox at all: only one turned back at the hop limit reaches you, since it waits for you to pass it on.

## How it is built

The plugin is `plugins/mcp-server` ([Plugins](plugins.md)). The Agents tab is its page placed in Settings (plugin API 6), written with the page SDK (API 10), and the address its open route (`PluginService.open`, plugin API 5): the core checks the Host as for every request, refuses a web page's request (an Origin header, or a `Sec-Fetch-Site` other than `none` or `same-origin`), reads the body as JSON of at most 256 KB, and leaves the token to the plugin; the page's own bearer token is not an agent's. The MCP server is stateless: each POST gets a fresh server, answered as JSON; a GET is 405. The token is checked first, so a known one is always let in; after 30 refused tokens in a minute from one peer (the tailnet user behind Tailscale Serve, else the address), that peer's requests are refused for the rest of it. The desk (`plugins/mcp-server/desk.ts`) follows the house's events to tie runs, cards, hand-offs and answers to each request, and keeps the requests in `runs/mcp-server/requests.json` for 7 days.
