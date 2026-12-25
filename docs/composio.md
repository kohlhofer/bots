# Composio

[Composio](https://composio.dev) signs in to about a thousand services for you (Gmail, Notion, Linear, Slack, GitHub and the rest) and serves each one's actions as tools. The `composio` plugin brings that catalogue into Settings, on a Composio tab of its own that shows only while the plugin is loaded: set your Composio API key once, pick an app, sign in on Composio's page, and it becomes an app in the table like any other, which you then give to the bots that need it. It is a plugin, `plugins/composio`, built on the seam for plugins that add apps ([Plugins](plugins.md#add-apps)). It has no tools of its own: the bots reach each app as an MCP server, so the gate, the cards and the taint rule are the core's, unchanged.

## Turn it on

In Settings, Plugins, press Turn on beside Composio, then Apply and restart. It needs nothing in bots.yaml: the Composio tab then asks for the key.

The plugin is also bundled: a `composio:` block in bots.yaml loads it whether or not `plugins:` lists it, and holds its two optional fields.

```yaml
composio: {}
```

`user_id` is the Composio user every account of this house is made under (default: one made once, `bots-<owner id>-<8 letters>`, kept in the state file), and `base_url` Composio's API (default `https://backend.composio.dev/api/v3.1`; https, or http on this computer for a test). With no block, both are their defaults. The key is new: a bots.yaml with it does not start on a build from before this plugin, so add it after the deploy.

## What the Composio tab shows

The table of the apps it added (`composio-<app>`), with the same state, Bots switches and More as on MCP & APIs; Remove there takes the app from the bots that hold it, then deletes it here and at Composio. Under the table, Composio's own section:

- With no key, a field for it. The key is a project API key (`ak_...`) from Composio's developer dashboard (Settings, API Keys). A Composio Connect consumer key (`ck_...`, sent as `x-consumer-api-key` to `connect.composio.dev/mcp`) is refused by the API; that endpoint can be added by hand as one MCP app, but it serves search-and-execute tools rather than each app's actions, so a bot gets every app or none and every action asks first. Setting it, connecting, finishing a sign-in and removing an app all need the owner's own device, which the core checks before the plugin hears of the request (`ownerDevice`). It is set only from the owner's own device, a browser on the computer bots runs on or one on its tailnet through Tailscale Serve (elsewhere the section links to the first), so a stolen page token cannot swap it, tried with Composio first (a key it refuses is not kept), and kept with the house's app secrets (the login Keychain on a Mac) under the name `composio`. Replace key sets the new one on every app the plugin added too.
- An app deleted from the table but still connected at Composio, with Remove to clear it there.
- Any sign-in still open, with its link and Cancel. The section asks Composio every 3 seconds while it is open (for up to 10 minutes) and notices when you finish.
- A search over Composio's catalogue, most used first, as cards with the logo, description, category and number of tools, and Connect. An app Composio does not sign in to for you (it needs an auth config of your own in Composio's dashboard), one that needs no sign-in, and one whose name is too long for an app here (`composio-` plus the slug is at most 32 characters) say so instead of Connect. Logos come through the plugin's route as data, because the page loads no outside image.

## What Connect does

1. Finds a Composio-managed auth config for the toolkit, or makes one (`POST /auth_configs`, `use_composio_managed_auth`).
2. Asks for a connect link for this house's user (`POST /connected_accounts/link`) and shows it as a link you click. Composio sends the browser back to the Composio tab (`#/settings/plugin/composio/catalogue`) at the address the page was opened on (a Tailscale name, say), when that is the host the core checked for the request; otherwise to `127.0.0.1`.
3. Once the account is `ACTIVE`, reads every tool of the toolkit (`GET /tools`), makes a Composio MCP server for exactly those tools (`POST /mcp/servers/custom`), or reuses the one another account of the app has. Composio generates the account's address as `/v3/mcp/<id>?include_composio_helper_actions=true&connected_account_id=<account>`, which redirects to `/v3/mcp/<id>/mcp`; the app keeps the `/mcp` address with `&user_id=<the house's Composio user>` added (without it Composio's server takes another user and refuses every call with "Connected account user ID does not match the provided user ID", measured 2026-11-26), because the core never follows an MCP app's redirect, and drops `include_composio_helper_actions`, which would add Composio's own tools to the app (`COMPOSIO_INITIATE_CONNECTION` among them, a bot starting sign-ins). Measured against Composio on 2026-11-24, as were the `x-api-key` the server requires (401 without it) and the `readOnlyHint` tags (29 of Gmail's 63 tools).
4. Asks for the server's address for this one connected account, and adds the app `composio-<toolkit>` to connections.json through the Apps page's own code:

```json
{ "type": "mcp", "url": "https://backend.composio.dev/v3/mcp/<id>/mcp?connected_account_id=<account>&user_id=<user>", "description": "Gmail through Composio",
  "auth": { "kind": "header", "name": "x-api-key" }, "reads": ["GMAIL_FETCH_EMAILS", "..."] }
```

with the API key in its `secret` slot, so the broker sends it as `x-api-key` on every request to that server and nowhere else. `reads` are the tools Composio tags `readOnlyHint`; every other tool asks you first, as any MCP app's do. A toolkit with more than 20 tools reaches a bot through `mcp_search` and `mcp_call` ([Connections](connections.md#mcp)), which is most of them.

If adding the app is refused, the MCP server is deleted again at Composio. What the plugin made (the account, auth config and MCP server per toolkit, and open sign-ins) is in `~/.config/bots/composio.json` (0600).

## More than one account

Composio connects several accounts of one app (a work and a personal Google Calendar, say). On an app's card, Add account asks for a label, a name such as `work` or the account's email (one line, at most 100 characters), and connects the next account as `composio-<app>-<part>`, where the part is the label's lowercase letters and digits before any `@`, cut so the whole name is at most 32 characters (`sam.lee@example.com` is `composio-gmail-samlee`). The label as typed describes the app (`Gmail (sam.lee@example.com) through Composio`). Which account it is, is chosen at the provider's sign-in. Each account is its own app here, so each can go to different bots. All accounts of one app share one Composio MCP server, and each app's address names its account (`?connected_account_id=...`, from `POST /mcp/servers/generate` with `connected_account_ids`). Removing an account deletes that account at Composio, and the server only with the last one.

An app connected before accounts were named in the address (the first release, which named the house's Composio user) keeps working, but a second account of that app is refused until it is removed and connected again, because a user's address is ambiguous once the user has two accounts of the app.

## Give it to a bot

In the table, an MCP app has Bots: a switch per persona ([Connections](connections.md#apps)). Turning one on writes `bots.mcp` in that persona's persona.md after the card's own sentences (what only reads, that every other tool asks first, and that holding it stops saves to memory and skills in a run you did not start). Admin has no switch: it gets no MCP servers.

## Remove

Remove is refused while a bot holds the app; take it from them first. Then it deletes the app and its secret, the MCP server and the connected account at Composio. If Composio would not delete its part, the app is still gone here and the section says to finish in Composio's dashboard. An app deleted from the table directly stays listed in the section until Remove clears Composio's side.

## Limits

- Composio's docs mark the per-toolkit MCP server endpoints as legacy in favour of sessions. Sessions serve a few meta-tools (search, then execute) rather than each action, which would put every action behind one gated tool, so the plugin keeps the per-toolkit servers while Composio serves them.
- The key is copied into each app's slot, because a connection holds its own secret. Replace key updates them; one it could not update is named.
- Composio sees the arguments and results of every call: it runs the action with the account you connected. What leaves the house through it is what leaves through any MCP app.
