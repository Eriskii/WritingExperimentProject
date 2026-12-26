# WritingExperimentProject

An Obsidian plugin for writing with an agent. The two of you share the vault's notes like a
whiteboard: you type, it types, in the same text at the same time. One agent, with one
conversation, looks after the whole vault.

- **Commands in the text.** `!!she finds the letter, but doesn't open it!!` runs when you type
  the closing `!!`, disappears, and the agent takes it from there: it reads what it needs, then
  writes where the command was. A `!!` right after a word is just emphasis.
- **Several at once.** A command that opens with `!~` instead, `!~what does she hear?!!`, is queued:
  a dot stays where it was, and it goes to the agent together with the next `!!command!!` or message,
  or when you press the button with their number above the arrow.
- **Quoting.** Select something in a note and press the quote button in the margin (or right-click,
  or give *Quote the selection to the agent* a hotkey). It joins the queue, and you can say something
  about it there. The queue is above the message box, where you can reword things or take them out. It
  is still there after Obsidian restarts.
- **The line** down the right of the note is the agent's context window, filling from the top.
  Lengths on it are tokens: thick where the agent read, dotted where it thought, thin for messages.
  Each dot is a change it made: filled if it is in this note, hollow if it is in another. Click one
  for its diff. Where there are too many to tell apart, those made close together share a larger dot,
  which steps through them. The line stands for the first 40,000 tokens to begin with, fading out at the end,
  and for twice as many each time it fills up. Once it stands for the whole context and is full, the
  conversation is summed up and the line starts again.
- **The ring** under the line closes as the context fills. Hover it for how many tokens there are, or
  click it for what they are.
- **The messages** slide out from behind the line, with a box to write to the agent. Click the
  arrow at the bottom, or drag the line; drag it back to make them narrower or shut them. They open
  by themselves when the agent asks you something. **Stop** ends its turn where it is.
- **By the way.** The button beside Send asks on the side: the agent answers from the conversation as
  it is, even while it is working, and can read your notes but change nothing. Ask more, then
  **Close** it, and the agent forgets it, or **Add to chat**, and it goes on in the conversation as if
  it had been said there. Quotes in the queue go along; queued commands stay.
- **Your tabs and folders.** Ask it to open a note, put two side by side, close some, or move and
  rename notes and folders. Obsidian updates the links, and asks you first unless you have told it
  to do so always.
- **Your own instructions.** What you write in a note called `prompt.md` at the top of the vault is
  added to the agent's instructions, and goes before them where they differ. It applies from your
  next message. **Prompt**, above the messages, shows everything the agent is told.
- **Compacting.** At 80% of the model's context window the agent sums the conversation up by itself
  and goes on from its summary. **Compact**, above the messages, does it when you want, and shows you
  the summary first: change it yourself, or ask the agent to below it, then confirm or cancel. What
  stands there when you confirm is what the agent goes on with. The conversation stays to look back
  on, with the summary in it. **Clear** ends the conversation and starts a new one.
- **Taking things back.** One undo takes back one change in its note. **Revert** under a command
  takes back everything it led to, in every note, moves included, except what you have since made
  your own. It lasts until Obsidian restarts.

## What the agent can do

Ten tools: `read`, `list`, `search`, `write`, `edit`, `move`, `tabs`, `open`, `close` and `ask`.
They work on the vault's `.md` and `.txt` notes, through Obsidian. It has no shell, no network and no
file system, cannot delete or overwrite a note, and is refused any path outside the vault or in a
hidden folder such as `.obsidian` (`src/shelf.ts`). ErisSandbox is not used: it needs Linux, and there are no commands
to run in it.

What it reads goes to the model you signed in to.

## Install

Needs Node 22+ and Rust. Desktop only.

```sh
npm install
npm run build
npm run install-plugin -- "/path/to/vault"
```

Then turn on **Writing Experiment Project** in Obsidian's settings under Community plugins, and
sign in with ChatGPT or Claude in the plugin's own settings, where the model is picked too.

## How it works

```text
Obsidian  ── plugin (src/) ──stdin/stdout──  helper (agent/) ── ErisHarness ── ChatGPT or Claude
             notes, editors, the line         agent, conversation, logins
```

| Path | What it does |
| --- | --- |
| `src/commands.ts` | Finds commands as they are typed |
| `src/queue.ts` | What is queued, kept between runs, and showing it |
| `src/desk.ts` | The agent's writing: streamed in, settled, undone, reverted, while you type around it |
| `src/tabs.ts` | The writer's tabs and panes |
| `src/shelf.ts`, `src/vault.ts` | The way to the notes, and what is not one |
| `src/rail.ts`, `src/diff.ts` | The line, its dots and their diffs, and the sliding |
| `src/messages.ts`, `src/settings.ts` | The messages, and the settings |
| `src/aside.ts`, `agent/src/btw.rs` | Asking on the side, and adding it to the conversation |
| `agent/src/aside.rs` | Talking beside the conversation, for that and for summaries |
| `src/summary.ts`, `agent/src/summary.rs` | Compacting by hand: the summary, and the talk about it beside the conversation |
| `src/conversation.ts` | What was said and done, and how much of the context it fills |
| `src/helper.ts`, `agent/src/bridge.rs` | The line protocol between the two (`src/protocol.ts`) |
| `agent/src/prompt.md`, `src/prompt.ts` | The agent's instructions, and showing them |
| `agent/src/message.rs`, `agent/src/seen.rs` | What a command tells the agent, and what you changed since it last looked |
| `agent/src/fill.rs` | How many tokens the context held at every model call |
| `agent/src/stream.rs` | Reads a tool call's text while the model is still writing it |
| `agent/src/tools.rs`, `agent/src/writer.rs` | The tools, and the agent itself |

**Two hands in one text.** The model's words go into the note as they arrive, outside the undo
history, and are recorded as one step when the call finishes. An edit revises its passage in place,
a sentence at a time as the model finishes them, and changes only the words that differ
(`src/revise.ts`). Places are kept as marks that move with the text, so typing above or below
changes nothing. If a turn is cut off, text being added stays as far as it got, and a half-made
edit is undone.

**How long things are on the line.** Every model call says how many tokens it was given, and the
helper keeps those counts (`agent/src/fill.rs`). What came between two calls shares the tokens
between their counts, by an estimate of its size (`src/conversation.ts`). Dots less than 8 pixels
apart are moved just far enough to tell them apart (`spread` in `src/rail.ts`).

**Keeping up with you.** The helper keeps each note as the agent last saw it. Every message, and
every result of a write or edit, carries what you have changed since.

Conversations and logins are kept outside the vault, so they are never synced with it: in
`~/Library/Application Support/WritingExperimentProject/<vault>-<id>/`.

## Tests

```sh
npm run check
npm run test:agent                                   # the helper's own tests
cargo build --manifest-path agent/Cargo.toml         # the next ones run the real helper
npm test
```

`tests/whole.test.ts` runs real editors, the real helper and a stand-in model server.
`tests/plugin.test.ts` runs the plugin itself on a stand-in for Obsidian (`tests/obsidian.ts`).

## License

[GPL-3.0](LICENSE)
