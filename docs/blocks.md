# Display blocks

A persona can show the owner what it found as a small designed block in its chat, instead of a list or a table in words: `bots_show(block, text?, thread?)`. A block is numbers at a glance, a comparison, a plan in steps, a list of found things or a short chart, with a sentence or two of `text` above it. It is for reports and summaries; a one-line answer, a single number, small talk or a question stays a message (`bots_send`). Every persona holds the tool, the admin too, and a worker never does; it is not a `bots.tools` opt-in and adds no persona.md or bots.yaml key. It adds about 490 tokens to every persona's prompt head (its registration, about 408, and its guide line, about 80). The tool name must never be renamed: a stored call names it.

**Writing a block.** The block is OpenUI Lang (openui.com), a line-oriented language models write well: one statement per line, `name = Component(arguments)`, the first `root = Card(...)`, a name defined on one line usable on a later one. Arguments are positional, optional ones last and left out from the end (`null` skips one), and one may be given by name instead (`Step("Tests", state="done")`), as models often write; strings are in double quotes, numbers bare, lists in square brackets; a `//` line is a comment, and a fenced code block around the whole is ignored. The catalog (`CATALOG` in `src/block.ts`) is display-only, with no link, image, button or state:

```
Card(title, children)            the block's frame; children are any of the rest but Step, Item and Bar
Row(children)                    Stats and Tags side by side
Stat(label, value, change?, tone?)
Callout(tone, title, text?)      a warning, a tip, the one thing to act on
Steps(items)                     of Step(title, detail?, state?), state "done", "now" or "todo"
EntityList(items)                of Item(title, meta?)
Table(columns, rows)             rows are lists of strings, one per column; a short row is padded
BarChart(title, bars, unit?)     of Bar(label, value)
Tag(text, tone?)
```

A tone is `"neutral"`, `"good"`, `"warn"` or `"bad"`. For example:

```
root = Card("Backups this week", [stats, warn])
stats = Row([Stat("Succeeded", "19"), Stat("Failed", "2", "+2", "bad")])
warn = Callout("warn", "The laptop missed Tuesday", "Its disk was full; it ran again on Wednesday.")
```

**What is refused.** Our own parser reads the block (`readBlock` in `src/block.ts`, no dependency, nothing from the model is run), resolves every name and checks the tree; a refusal is `Not shown: VALIDATION_FAILED at <path>: <what to fix>. Fix it and call again, or say it in words with bots_send.`, so the model can repair it in one round. It refuses a component the catalog lacks or one where it cannot go, too many arguments, a name used but never defined or one that refers to itself, a wrong tone or state, a value that should be a number and is not, a table row with more cells than columns, an argument name the component lacks or one given twice, a string over 200 characters (a Stat's value over 40, a column name over 60, a Callout's text over 300), more than 12 children in a Card, 6 in a Row, 20 Steps, 40 Items, 24 Bars, 8 columns or 40 rows, more than 120 items in all, a block over 8,000 characters, text over 2,000, control and invisible characters anywhere, and a web address in any string: a block never links anywhere. A block needs at least two items (a Stat, Callout, Tag, Step, Item or Bar each, and each Table row): one number or one fact is a sentence.

**What it writes.** One message from the persona to the owner, through the same path as `bots_send` (`sendMessage`, written once, replay safe), kind `message`, with the checked tree in a `block` header (`{v: 1, words?, root}`, JSON) and a body of plain Markdown: the text, then the block as lines a person can read (a Stat as `- label: value (change)`, a Table as a Markdown table, Steps numbered, a BarChart as one line per bar). Activity, recall, voice, the MCP server and a build that does not draw blocks read the body. The header is checked again whenever the message is read (`parseBlock`): a tree that would not have been written is dropped, and the message reads as its body.

**What the owner sees.** In that persona's chat, in place of the body: the text, then the block drawn from the house's components (`web/blocks`), in the persona's own colour, in light and dark. Nothing in a block can be pressed, and no URL, image or HTML reaches the page from it: every string is text.

**Trust.** A block is a message from the persona, shown as one: it grants nothing, asks nothing and wakes nobody. A run that read the web can show a block as it can send a message; what it says is the persona's words.

**Rollback.** Code from before blocks drops the `block` header and shows the body, which reads on its own. A durable session that replays a call to `bots_show` on code that lacks it ends that call as `tool_unavailable`.

**How well the house's model uses it.** `test/show-eval.ts` measures it on the house's model (fourteen cases, `test/fixtures/show-cases.json`, nine where a block belongs and five where it does not; `BOTS_EVAL=1 BOTS_EVAL_REPEATS=3 node test/show-eval.ts`, never in `npm test`). On the shipped tool, three runs of three repeats: a block where one belongs 89%, 81% and 78% after a repair round (70 to 78% on the first try), and no block where none belongs in every case of every run. The bar the surface eval set, 90%, is not met. A miss is the report sent as a plain message, with the same content in words, so the owner loses the look, not the answer. The misses move from case to case between runs; the line about a report a schedule asks for took the scheduled reports from none of nine to eight of nine. Every block the model wrote that was refused was fixed in the repair round but one in 27. Rerun it when the model or these texts change.
