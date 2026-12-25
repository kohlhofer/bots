# Telegram: Your Bots on Your Phone

Write to your bots from Telegram and read their answers there. It needs no Tailscale and no public address: bots asks Telegram for new messages, and nothing reaches in to your computer. It is the `telegram` plugin that comes with bots, off until you add it, give it a Telegram bot and pair your account.

**Telegram can read these messages.** A chat with a Telegram bot is not end-to-end encrypted: what you write there and what your bots answer passes through Telegram's servers and stays on them. That is why it is off until you set it up. For anything you would not put there, use the page.

## Turn it on

1. Settings, Plugins: press Turn on beside Telegram, then Apply and restart. Settings gains a Telegram tab, before System.
2. In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot` and answer its two questions. It gives you a bot token. Paste it on the tab. bots tries it with Telegram first and keeps it with your other keys (the login Keychain on a Mac, the encrypted store on Linux), never in bots.yaml.
3. Press Get a code, and send the code to your Telegram bot from your own account, or press Open Telegram with the code. A code works once, for 10 minutes. The tab changes when it arrives.
4. Choose who Your messages go to.

Setting it up works from the computer bots runs on or one of your own devices on its tailnet. Unpair, Turn off and switching the extra messages off work wherever the page is open. The paired account is listed in Settings, System, Devices: removing the device that paired it, or Sign out everywhere, unpairs it. Turn off deletes the token here; delete the bot with BotFather too if you will not use it again. Removing the plugin in Settings, Plugins leaves the token in the store, so press Turn off first.

## Use it

- A message goes to the bot you chose. Start one with another bot's id or name and a colon (`gardener: water the figs`), or with `@gardener`, to send that one elsewhere.
- Reply to a bot's message in Telegram to answer that bot, in the same thread.
- `/bots` lists your bots, `/to <name>` changes who gets your messages, `/help` says all this.
- Answers come back as plain text, each opening with the bot's name. A long one is split at a paragraph, a line or a sentence, into at most 8 messages; the rest is in bots. A card, table or chart a bot shows comes as its text, and a question with buttons too: answer that one in bots.
- A message without a thread goes on in that bot's last one from Telegram, while it was used in the last 12 hours.
- When a run fails, is stopped or ends with no answer, Telegram says so. When a bot is paused, muted or at its spend cap, it says that your message waits.
- It takes text only. A picture, a file or a voice message gets a short answer saying so.

**Also send what bots write on their own** is off. On, Telegram also gets what a bot writes you unasked (from a schedule, a goal, another bot's request) and a word when something waits for your answer. An answer to something you wrote on the page is never sent, nor is one to an agent ([Agents](agents.md)), nor a notice from bots itself (the digest, a failed run). Unpair turns the switch off.

## Never your words

A message from Telegram reaches a bot as an agent's request does ([Agents](agents.md#never-your-words)): from bots, kind `relay`, with `voice.agent` naming Telegram and `voice.channel` saying it is a channel you paired. bots cannot check who holds the phone or the Telegram account, so it does not count as your own words. The run is untrusted: a step that needs your OK waits as a card on Approvals, and cards say "A request that came in through Telegram".

No card can be answered from Telegram, whatever you write there. When a step waits, Telegram says that something waits and which bot it is, and nothing of what the card says.

When a run behind an answer read outside text or opened a web page, your next message within two hours tells the bot so, and so does a message you forward from someone else.

The answers are in your chats in bots too, marked "for Telegram", and not unread there. Once you write in such a thread on the page, its later answers stay on the page, until you write in it from Telegram again.

## Who is answered

Only the paired account, by its number, in a private chat with the bot. Anyone else who finds the bot gets no answer at all, and so does a group it is added to. While a code is open, an account may try five. What was written while nobody was paired is dropped. One house pairs one account; Unpair it to pair another.

The account may pass on 60 messages in an hour.

## How it is built

`plugins/telegram`, with no bots.yaml key and no tools ([Plugins](plugins.md)). It uses plugin API 19: `secret: true` for the token, and `relay` with `channel` and `id`. The Telegram tab is its page placed in Settings.

It reads by long polling (`getUpdates`, 50 seconds), only while an account is paired or a code is open, from `https://api.telegram.org` and nowhere else. It follows no redirect, reads at most 4 MB of an answer and gives up on one that takes too long. A 429 waits as long as Telegram asks (at most an hour); any other failure waits 1 second, then twice as long each time, up to 5 minutes. A token Telegram no longer knows stops everything until you paste a new one. The tab shows the trouble. The token is part of Telegram's addresses, so no error or log line carries an address, and the token is cut out of what Telegram answers and what bots write there. Link previews are off, so Telegram does not open the addresses a bot writes. An answer that holds the page's own token is held back.

`runs/telegram/state.json` (mode 600) holds the bot's name, the paired account, how far messages were read, which threads are Telegram's and what still has to be sent, by message id. Never the token. A message's place is written down after it was passed on, and its request's id before, so a restart loses none and passes none on twice. An answer written while bots was going down is sent at the next start.

Its limits are in [known issues](known-issues.md#telegram).
