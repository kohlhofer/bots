# OpenUI in chat

By default, `bots_show` displays reports. For questions use `bots_ui_choice` or `bots_ui_form`. Add `openui` in Settings → Plugins and restart to enable the additional syntax below. Removing the plugin leaves earlier messages readable.

With the plugin, prefer `bots_show(block, text?, thread?)` for reports, comparisons, steps, lists and structured questions to the owner. Use a plain message (`bots_send`) for one fact, conversation or an explanation. Use `bots_ask` for one open question. Every persona has these tools, including Admin. Workers do not. Stored calls depend on the tool names.

**Writing a block.** Bots reads a subset of OpenUI Lang. Write one statement per line, `name = Component(arguments)`, starting with `root`. A name can refer to a later line. Arguments are positional, optional ones last. Use `null` to skip one, or name it as in `Step("Tests", state="done")`. Put strings in double quotes, numbers and booleans bare and lists in square brackets. A line starting with `//` is a comment. Bots ignores a code fence around the whole block.

```
Card(title, children)            the block's frame; display components, optionally followed by one Choice or Form
Row(children)                    Stats and Tags side by side
Stat(label, value, change?, tone?)
Callout(tone, title, text?)      a warning, a tip, the one thing to act on
Steps(items)                     of Step(title, detail?, state?), state "done", "now" or "todo"
EntityList(items)                of Item(title, meta?)
Table(columns, rows)             rows are lists of strings, one per column; a short row is padded
BarChart(title, bars, unit?)     of Bar(label, value)
Tag(text, tone?)
Choice(question, options)        2 to 8 buttons, each up to 80 characters
Form(title, fields, submit)      1 to 12 Fields and the submit button’s label
Field(label, type, required?, options?)   text, number, date or choice. Only choice takes options
```

A tone is `"neutral"`, `"good"`, `"warn"` or `"bad"`. For example:

```
root = Card("Backups this week", [stats, warn])
stats = Row([Stat("Succeeded", "19"), Stat("Failed", "2", "+2", "bad")])
warn = Callout("warn", "The laptop missed Tuesday", "Its disk was full; it ran again on Wednesday.")
```

**Asking for input.** Only ask when you need an answer. Add a single `Choice` or `Form` last in the card. For example, compare the routes and ask which to use in one message.

```
root = Card("Routes", [times, pick])
times = BarChart("Travel", [Bar("Train", 35), Bar("Bus", 50)], "min")
pick = Choice("Which route?", ["Train", "Bus"])
```

For a question alone, make `Choice` or `Form` the root and omit `text`. The tools `bots_ui_choice` and `bots_ui_form` remain shortcuts. Use a form for several values.

```
root = Form("Trip details", [day, seats, fare], "Send details")
day = Field("Day", "date", true)
seats = Field("Passengers", "number", true)
fare = Field("Ticket", "choice", false, ["Single", "Return"])
```

End the turn and wait. The [surface rules](surfaces.md) apply to all three tools together, including the limit of one question per run. The answer contains the question and options or field labels. Make them clear enough to stand alone in a fresh session.

**What is refused.** Our own parser reads the block (`readDisplay` in `src/block.ts` and `readShow` in `src/tools/show.ts`, without running model code), resolves every name and checks the tree; a refusal is `Not shown: VALIDATION_FAILED at <path>: <what to fix>. Fix it and call again.`, so the model can repair it in one round. It refuses a component the catalog lacks or one where it cannot go, too many arguments, a name used but never defined or one that refers to itself, a wrong tone or state, a value that should be a number and is not, a table row with more cells than columns, an argument name the component lacks or one given twice, a string over 200 characters (a Stat's value over 40, a column name over 60, a Callout's text over 300), more than 12 display children in a Card, 6 in a Row, 20 Steps, 40 Items, 24 Bars, 8 columns or 40 rows, more than 120 items in all, a block over 8,000 characters, text over 2,000, control and invisible characters anywhere, and a web address in any string: a block never links anywhere. A report without a question needs at least two items (a Stat, Callout, Tag, Step, Item or Bar each, and each Table row): one number or one fact is a sentence.

**What it writes.** One replay-safe message to the owner in the reply thread or the supplied `thread`. A report uses kind `message` and carries only its display tree in the `block` header (`{v: 1, words?, root}`). The caption is `words`. A question uses kind `question` and carries a `surface` id, alongside `block` when there is a report. The body contains both parts as readable Markdown for Activity, recall, voice and other text readers.

**What the owner sees.** The chat shows the report and controls together. The file behind the surface supplies the controls, the origin notice, Undo and the answer state. The report stays visible after the answer. If the surface is missing or cannot be drawn, chat shows the whole body. An invalid display header is dropped on read by `parseBlock`.

**Trust.** The parser separates the question before validating the display tree. A stored block cannot supply buttons, links or plugin actions. Bots checks the question with the same validators as the standalone tools. When a report accompanies input, the surface checks for secret requests, invisible characters and URLs apply to the report and caption too. A refusal sends neither half. A press sends an untrusted `ui-action` from bots to the author. Only the separate approval cards can grant permission.

**Rollback.** Both headers keep their existing formats. An older page that draws surfaces first shows only the question in chat. A text-only reader sees both parts. Code without `bots_show` ends a replay as `tool_unavailable`.

**How well the house's model uses it.** `test/show-eval.ts` measures it on the house's model (sixteen cases in `test/fixtures/show-cases.json`, including two that require a report and input together; `BOTS_EVAL=1 BOTS_EVAL_REPEATS=3 node test/show-eval.ts`, never in `npm test`). On the earlier display-only tool, three runs of three repeats: a block where one belongs 89%, 81% and 78% after a repair round (70 to 78% on the first try), and no block where none belongs in every case of every run. The bar the surface eval set, 90%, is not met. A miss is the report sent as a plain message, with the same content in words, so the owner loses the look, not the answer. The misses move from case to case between runs; the line about a report a schedule asks for took the scheduled reports from none of nine to eight of nine. Every block the model wrote that was refused was fixed in the repair round but one in 27. Rerun it when the model or these texts change.
