//! What the agent can do: read, search, write, edit and move the vault's notes, open and close
//! them in front of the writer, and ask the writer something. There is no shell, network or file system behind these. Each goes to the plugin,
//! which works through Obsidian's own vault and refuses any path that is not one of its notes.
//!
//! Writing and editing may already show in the note when their call runs: the plugin puts the
//! words there as the model writes them (see `stream`), and the call settles them.

use crate::bridge::Bridge;
use crate::message::{Message, Part, changed};
use crate::seen::Seen;
use erisharness::tools::{Tool, ToolContext, ToolOutput};
use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::Mutex;

/// How much of a note one read gives.
const READ_LIMIT: usize = 60_000;

/// The notes the writer and the agent share: the way to them, and how the agent last saw them.
/// Holding `seen` keeps what the agent is told and what it has seen in step.
pub struct Desk {
    pub bridge: Bridge,
    pub seen: Mutex<Seen>,
}

type Run = for<'a> fn(&'a Desk, &'a str, &'a Value) -> BoxFuture<'a, Result<String, String>>;

/// A tool: its name, description, parameters (each with its description and whether it is
/// required) and what it does.
struct Desked {
    desk: Arc<Desk>,
    name: &'static str,
    description: &'static str,
    parameters: &'static [(&'static str, &'static str, bool)],
    run: Run,
}

pub const NAMES: [&str; 10] = ["read", "list", "search", "write", "edit", "move", "tabs", "open", "close", "ask"];

/// About how many tokens the tools' descriptions take.
pub const TOOLS_SIZE: usize = 1100;

/// Whether a tool's words go into a note, and so are shown as they are written.
pub fn writes(name: &str) -> bool {
    matches!(name, "write" | "edit")
}

pub fn all(desk: &Arc<Desk>) -> Vec<Arc<dyn Tool>> {
    let tool = |name, description, parameters, run| {
        Arc::new(Desked { desk: desk.clone(), name, description, parameters, run }) as Arc<dyn Tool>
    };
    vec![
        tool(
            "read",
            "Read a note. A long note comes in parts, and the end of each part says where the next begins.",
            &[
                ("note", "The note's path in the vault, such as `Chapters/3.md`.", true),
                ("from_line", "The line to start at, counting from 1. Leave it out to start at the top.", false),
            ],
            |desk, _, args| Box::pin(read(desk, args)),
        ),
        tool(
            "list",
            "List the vault's notes with their sizes.",
            &[("folder", "List only the notes in this folder.", false)],
            |desk, _, args| Box::pin(list(desk, args)),
        ),
        tool(
            "search",
            "Find words in the vault's notes, ignoring case. Gives the note and line of each match with the text around it.",
            &[("query", "The exact words to find.", true), ("folder", "Search only the notes in this folder.", false)],
            |desk, _, args| Box::pin(search(desk, args)),
        ),
        tool(
            "write",
            "Add text to a note. The writer watches it appear as you write it. To a mark such as `@7`, it goes in \
exactly at that place, and writing to the same mark again carries on after what you wrote there before. To a note's \
path, it goes at the end of the note, and a note that does not exist is created.",
            &[
                ("to", "A mark such as `@7`, or a note's path such as `Chapters/3.md`. Give this first.", true),
                (
                    "text",
                    "The text, exactly as it should stand in the note, with the spaces and line breaks it needs.",
                    true,
                ),
            ],
            |desk, call, args| Box::pin(settle(desk, call, "write", args)),
        ),
        tool(
            "edit",
            "Replace a passage in a note. The writer watches it change as you write it, so take only as much text as \
changes: a few small edits are better than one that repeats a long passage to change some words in it.",
            &[
                ("note", "The note's path. Give this first.", true),
                (
                    "old",
                    "The passage as it stands now, word for word, long enough to appear only once in the note.",
                    true,
                ),
                ("new", "What to put in its place. Empty takes the passage out.", true),
            ],
            |desk, call, args| Box::pin(settle(desk, call, "edit", args)),
        ),
        tool(
            "move",
            "Move or rename a note, or a folder with everything in it. Obsidian updates the links to it.",
            &[
                ("from", "The path of the note or folder.", true),
                (
                    "to",
                    "Its new path, such as `Drafts/Old opening.md`, or a folder to put it in, ending with `/`. Folders \
that do not exist are created.",
                    true,
                ),
            ],
            |desk, call, args| Box::pin(relocate(desk, call, args)),
        ),
        tool(
            "tabs",
            "List the tabs the writer has open, pane by pane, and which one they are in.",
            &[],
            |desk, _, _| Box::pin(tabs(desk)),
        ),
        tool(
            "open",
            "Show the writer a note. If it is open already, its tab comes to the front.",
            &[
                ("note", "The note's path.", true),
                (
                    "where",
                    "`tab` for a tab of its own, `beside` for a pane next to the note they are in, or `here` to show it in \
place of that note. Left out, it is `tab`.",
                    false,
                ),
                ("at_line", "A line to scroll to, counting from 1.", false),
            ],
            |desk, _, args| {
                Box::pin(async move {
                    required(args, "note")?;
                    let answer = desk.ask(json!({"open": args})).await?;
                    Ok(format!("{} is open in front of them.", required(&answer, "note")?))
                })
            },
        ),
        tool(
            "close",
            "Close tabs. The notes in them stay as they are.",
            &[(
                "which",
                "`all` for every tab, `others` for all but the one the writer is in, or a single one: a note's path, or \
another tab just as `tabs` lists it, such as `(New tab)`. `all` and `others` leave pinned tabs open.",
                true,
            )],
            |desk, _, args| Box::pin(close(desk, args)),
        ),
        tool(
            "ask",
            "Ask the writer something you cannot work out from the notes and need to know before you go on. It opens the \
messages, for them to answer in.",
            &[("question", "The question, in a sentence or two.", true)],
            |_, _, args| {
                Box::pin(async move {
                    required(args, "question")?;
                    Ok("Asked. End your turn now: the answer comes as the writer's next message.".into())
                })
            },
        ),
    ]
}

impl Tool for Desked {
    fn name(&self) -> &str {
        self.name
    }

    fn description(&self) -> String {
        self.description.into()
    }

    fn parameters(&self) -> Value {
        let properties: serde_json::Map<String, Value> = (self.parameters.iter())
            .map(|(name, description, _)| {
                let kind = if name.ends_with("_line") { "integer" } else { "string" };
                (name.to_string(), json!({"type": kind, "description": description}))
            })
            .collect();
        let required: Vec<&str> = self.parameters.iter().filter(|p| p.2).map(|p| p.0).collect();
        json!({"type": "object", "properties": properties, "required": required, "additionalProperties": false})
    }

    fn call<'a>(&'a self, context: &'a ToolContext, args: Value) -> BoxFuture<'a, ToolOutput> {
        Box::pin(async move {
            match (self.run)(&self.desk, &context.call_id, &args).await {
                Ok(text) => ToolOutput::text(text),
                Err(error) => ToolOutput::error(error),
            }
        })
    }
}

fn required<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args[key].as_str().ok_or_else(|| format!("Give `{key}`."))
}

impl Desk {
    /// What the writer asks as the agent reads it, with what changed in the notes it has seen.
    pub async fn compose(&self, seen: &mut Seen, parts: &[Part], stopped: bool) -> anyhow::Result<String> {
        let texts = self.bridge.ask(json!({"texts": seen.notes()})).await?;
        let mut changes = Vec::new();
        for note in seen.notes() {
            let text = texts[&note].as_str();
            if let Some(change) = seen.changes(&note, text) {
                changes.push((note.clone(), change));
                seen.now(&note, text)?;
            }
        }
        Ok(Message { parts, read: &|note| seen.has(note), changes: &changes, stopped }.compose())
    }

    async fn ask(&self, question: Value) -> Result<Value, String> {
        self.bridge.ask(question).await.map_err(|error| format!("{error:#}"))
    }
}

async fn read(desk: &Desk, args: &Value) -> Result<String, String> {
    let mut seen = desk.seen.lock().await;
    let answer = desk.ask(json!({"read": {"note": required(args, "note")?}})).await?;
    let (note, text) = (required(&answer, "note")?, required(&answer, "text")?);
    seen.now(note, Some(text)).map_err(|error| format!("{error:#}"))?;
    part(note, text, args["from_line"].as_u64().unwrap_or(1).max(1) as usize)
}

/// Runs a tool beside the conversation, where only those that change nothing do anything. `refused`
/// is what the others say.
pub async fn look(desk: &Desk, name: &str, args: &Value, refused: &str) -> Result<String, String> {
    match name {
        "read" => read(desk, args).await,
        "list" => list(desk, args).await,
        "search" => search(desk, args).await,
        "tabs" => tabs(desk).await,
        "ask" => Err("Ask them in your reply instead.".into()),
        _ => Err(refused.into()),
    }
}

/// The note's lines from `from` on, as many as one read gives.
fn part(note: &str, text: &str, from: usize) -> Result<String, String> {
    if text.is_empty() {
        return Ok(format!("{note} is empty."));
    }
    let lines: Vec<&str> = text.lines().collect();
    let total = lines.len();
    if from > total {
        return Err(format!("{note} has only {total} lines."));
    }
    let mut out = String::new();
    let mut next = from - 1;
    while next < total && (out.is_empty() || out.len() + lines[next].len() < READ_LIMIT) {
        out.push_str(lines[next]);
        out.push('\n');
        next += 1;
    }
    if from > 1 || next < total {
        out.push_str(&format!("\n[Lines {from} to {next} of {total} in {note}."));
        out.push_str(&if next < total { format!(" Read on with from_line {}.]", next + 1) } else { "]".into() });
    }
    Ok(out)
}

async fn list(desk: &Desk, args: &Value) -> Result<String, String> {
    let answer = desk.ask(json!({"list": {"folder": args["folder"]}})).await?;
    let notes: Vec<String> = (answer.as_array().into_iter().flatten())
        .filter_map(|n| Some(format!("{} ({} KB)", n["note"].as_str()?, n["size"].as_u64()?.div_ceil(1024))))
        .collect();
    Ok(if notes.is_empty() { "There are no notes there.".into() } else { notes.join("\n") })
}

async fn search(desk: &Desk, args: &Value) -> Result<String, String> {
    let query = required(args, "query")?;
    let answer = desk.ask(json!({"search": {"query": query, "folder": args["folder"]}})).await?;
    let mut found: Vec<String> = (answer["matches"].as_array().into_iter().flatten())
        .filter_map(|m| Some(format!("{}:{}: {}", m["note"].as_str()?, m["line"], m["text"].as_str()?)))
        .collect();
    if found.is_empty() {
        return Ok(format!("No note has “{query}”."));
    }
    if answer["more"] == true {
        found.push("There are more matches; search for something longer, or in a folder.".into());
    }
    Ok(found.join("\n"))
}

async fn relocate(desk: &Desk, call: &str, args: &Value) -> Result<String, String> {
    let mut seen = desk.seen.lock().await;
    let question = json!({"call": call, "move": {"from": required(args, "from")?, "to": required(args, "to")?}});
    let answer = desk.ask(question).await?;
    let (from, to) = (required(&answer, "from")?, required(&answer, "to")?);
    seen.moved(from, to).map_err(|error| format!("{error:#}"))?;
    Ok(format!("{from} is now {to}."))
}

async fn tabs(desk: &Desk) -> Result<String, String> {
    let answer = desk.ask(json!({"tabs": true})).await?;
    let panes: Vec<String> = (answer.as_array().into_iter().flatten().enumerate())
        .map(|(index, pane)| {
            let tabs = pane.as_array().into_iter().flatten().map(|tab| {
                let state = match (tab["here"] == true, tab["front"] == true) {
                    (true, _) => " — the writer is here",
                    (false, true) => " — in front",
                    (false, false) => "",
                };
                let pinned = if tab["pinned"] == true { " — pinned" } else { "" };
                format!("- {}{state}{pinned}\n", tab["shows"].as_str().unwrap_or_default())
            });
            format!("Pane {}:\n{}", index + 1, tabs.collect::<String>())
        })
        .collect();
    Ok(if panes.is_empty() { "Nothing is open.".into() } else { panes.join("\n") })
}

async fn close(desk: &Desk, args: &Value) -> Result<String, String> {
    let answer = desk.ask(json!({"close": {"which": required(args, "which")?}})).await?;
    let names = |key: &str| {
        let names: Vec<&str> = answer[key].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        names.join(", ")
    };
    let (closed, pinned) = (names("closed"), names("pinned"));
    let mut told = if closed.is_empty() { "There was nothing to close.".into() } else { format!("Closed: {closed}.") };
    if !pinned.is_empty() {
        told.push_str(&format!(" Still open, since the writer pinned them: {pinned}."));
    }
    Ok(told)
}

/// Settles a write or an edit: the plugin leaves the note as the finished call says. The result
/// tells the agent what the writer changed meanwhile, so it always knows the note as it is.
async fn settle(desk: &Desk, call: &str, tool: &str, args: &Value) -> Result<String, String> {
    let mut seen = desk.seen.lock().await;
    let mut question = json!({"call": call});
    question[tool] = args.clone();
    let saved = |error: anyhow::Error| format!("{error:#}");
    match desk.ask(question).await {
        Ok(answer) => {
            let (note, after) = (required(&answer, "note")?, required(&answer, "after")?);
            let changes = seen.changes(note, answer["before"].as_str());
            // A note the agent never read is no better known for a line added to it.
            if seen.has(note) || answer["before"].is_null() {
                seen.now(note, Some(after)).map_err(saved)?;
            }
            let done = if tool == "write" { "Written" } else { "Edited" };
            let told = changes.map(|change| changed(note, &change)).unwrap_or_default();
            Ok(format!("{done} in {note}, line {}.\n{told}", answer["line"]).trim_end().to_owned())
        }
        Err(error) => {
            // A passage that is not there has usually just been changed by the writer.
            let Some(note) = args["note"].as_str().filter(|note| seen.has(note)) else { return Err(error) };
            let texts = desk.ask(json!({"texts": [note]})).await?;
            let Some(change) = seen.changes(note, texts[note].as_str()) else { return Err(error) };
            seen.now(note, texts[note].as_str()).map_err(saved)?;
            Err(format!("{error}\n{}", changed(note, &change)).trim_end().to_owned())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_note_is_read_in_parts() {
        assert_eq!(part("a.md", "One.\n\nTwo.", 1).unwrap(), "One.\n\nTwo.\n");
        assert_eq!(part("a.md", "", 1).unwrap(), "a.md is empty.");
        assert!(part("a.md", "One.", 2).unwrap_err().contains("only 1 lines"));
        let long = format!("{}\nmiddle\n{}\nlast", "a".repeat(READ_LIMIT - 10), "b".repeat(READ_LIMIT));
        let first = part("a.md", &long, 1).unwrap();
        assert!(first.ends_with("middle\n\n[Lines 1 to 2 of 4 in a.md. Read on with from_line 3.]"));
        assert!(part("a.md", &long, 3).unwrap().contains("[Lines 3 to 3 of 4"));
        assert!(part("a.md", &long, 4).unwrap().ends_with("last\n\n[Lines 4 to 4 of 4 in a.md.]"));
    }

    #[test]
    fn where_words_go_comes_before_the_words() {
        let desk = Arc::new(Desk { bridge: Bridge::default(), seen: Mutex::default() });
        let tools = all(&desk);
        assert_eq!(tools.iter().map(|t| t.name()).collect::<Vec<_>>(), NAMES);
        let order = |name: &str| {
            let tool = tools.iter().find(|t| t.name() == name).unwrap();
            let parameters = tool.parameters();
            parameters["properties"].as_object().unwrap().keys().cloned().collect::<Vec<_>>()
        };
        assert_eq!(order("write"), ["to", "text"]);
        assert_eq!(order("edit"), ["note", "old", "new"]);
    }
}
