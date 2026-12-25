# What Can Go Wrong

One page on what bots can do to you, how likely it is to matter, and what limits it. [The threat model](threat-model.md) has the full account of each control, and [known issues](known-issues.md) every limit.

## A bot does the wrong thing

A model can misread you, or make something up. bots does not know when that happens.

- What helps: a call that changes something outside waits on an approval card, unless you started the run yourself and it had read nothing from outside. Read a card before you press the button. The note above it is the bot's own claim; what will be sent is below it.
- What does not: a card you press without reading, and a standing grant that leaves an argument free.
- Undo exists for a skill or schedule a bot changed. A mail that was sent stays sent.

## Something it reads tells it what to do

A web page, a mail or a file can hold text written to steer the model. Take it as given that this works some of the time.

- What helps: once a run has read something from outside, its writes through a connection ask on a card. What such a run wants to remember waits for your Keep.
- What does not: anything a bot knows can be sent to any public site, in a web address or through a page. A bot that reads strangers' mail and also knows your secrets is a bad mix, so give those jobs to two bots.

## Something private leaves your computer

- What a bot reads for a run goes to the model you chose. With a hosted model that is another company. With a model on your own computer it stays there.
- A connected service sees the calls you gave a bot leave to make.
- Your files, memories and conversations are otherwise kept in `~/Bots`, in plain form, as is a backup of it. Whoever can read your account's files can read them.

## A key gets out

bots keeps connections' secrets in the Keychain (in an encrypted file on Linux) and hands a bot the answer, never the secret. The exceptions: `bots.shell.secrets` gives a secret to every command of that bot's shell, and a script you approved can read what you can. Do not paste a key into a chat: it goes to the model and stays in the conversation.

## It costs money

With a provider that bills by use, a busy schedule or a long run adds up. Token caps in Settings, General, Limits are off until you set them, and are checked before a run starts, never during one. Set a limit with the provider too.

## Code you added does harm

A plugin, a script you approve and a restored backup's plugins run as you, with no sandbox. Add only what you have read or whose author you trust.

## Something breaks

- The computer sleeps: schedules wait, and run once when it wakes.
- The model does not answer: messages are kept, and run when it is back.
- An update does not start: bots goes back to the version before by itself.
- The disk dies: your bots go with it, unless you have a copy. Run `bots backup` now and then ([Backup and restore](running.md#backup-and-restore)).

## Stopping everything

Pause every bot, at the end of Home, stops what runs and starts nothing until you resume; `bots pause` does the same in Terminal. `bots service stop` turns bots off, as Stop bots does in the Mac app's menu. To take back what a bot may do, turn its tools and connections off on its Setup page. For a service, revoke the access there as well.
