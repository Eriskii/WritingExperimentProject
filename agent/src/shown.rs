//! The conversation as the plugin shows it: what the writer asked, what the agent said, and what
//! it did, in a few words each. Every entry has its `size`, about how many tokens of the context
//! it takes, and a change to a note has the text before and after.

use crate::message::{Written, written};
use crate::summary::SUMMARY;
use erisharness::agent::{Entry, Item};
use erisharness::provider::Hold;
use erisharness::tools::Content;
use serde_json::{Value, json};
use std::collections::HashMap;

/// Reads the transcript in order, remembering which note each mark is in.
#[derive(Default)]
pub struct Shown {
    marks: HashMap<String, String>,
    last: u64,
}

impl Shown {
    /// The number after the last mark's.
    pub fn next_mark(&self) -> u64 {
        self.last + 1
    }

    /// An item as the plugin shows it, if it does. A failed call comes as a `result` naming it.
    pub fn entry(&mut self, entry: &Entry) -> Option<Value> {
        let mut shown = match &entry.item {
            Item::Input { text, .. } => {
                let mut parts: Vec<Value> = written(text).into_iter().map(|part| self.part(part)).collect();
                match &parts[..] {
                    [] => return None,
                    [one] if one["quote"].is_null() => parts.remove(0),
                    _ => {
                        let said = |part: &Value| match (part["text"].as_str(), part["quote"].as_str()) {
                            (Some(""), Some(quote)) => format!("“{quote}”"),
                            (text, _) => text.unwrap_or_default().to_owned(),
                        };
                        let text = parts.iter().map(said).collect::<Vec<_>>().join("\n");
                        json!({"kind": "message", "text": text, "parts": parts})
                    }
                }
            }
            Item::Assistant { text } if !text.trim().is_empty() => json!({"kind": "says", "text": text}),
            // Not every model says what it thought, but it takes room all the same.
            Item::Reasoning { summary, .. } => json!({"kind": "thinks", "text": summary.join("\n\n").trim()}),
            Item::ToolCall { call_id, name, arguments } => {
                let mut shown = self.call(name, &serde_json::from_str(arguments).unwrap_or_default())?;
                shown["call"] = json!(call_id);
                shown
            }
            Item::ToolResult { call_id, output } => {
                json!({"kind": "result", "call": call_id, "failed": output.is_error})
            }
            Item::Compaction { summary } => json!({"kind": "sums", "text": summary}),
            _ => return None,
        };
        shown["seq"] = json!(entry.seq);
        shown["size"] = json!(size(&entry.item));
        Some(shown)
    }

    /// One thing the writer asked, remembering where its mark is.
    fn part(&mut self, part: Written) -> Value {
        let mut shown = json!({"kind": part.kind, "text": part.text});
        if let Some(note) = part.note {
            if let Some(mark) = part.mark {
                let number = mark.trim_start_matches('@').parse().unwrap_or(0);
                self.last = self.last.max(number);
                self.marks.insert(mark, note.clone());
            }
            shown["note"] = json!(note);
            shown["line"] = json!(part.line);
        }
        if let Some(passage) = part.passage {
            shown["quote"] = json!(passage);
        }
        shown
    }

    fn call(&self, name: &str, args: &Value) -> Option<Value> {
        let text = |key: &str| args[key].as_str().unwrap_or_default();
        let does = |text: String, note: Option<&str>| json!({"kind": "does", "text": text, "note": note});
        if [text("note"), text("to")].contains(&SUMMARY) {
            return Some(does(if name == "read" { "Read the summary" } else { "Changed the summary" }.into(), None));
        }
        Some(match name {
            "read" => does(format!("Read {}", title(text("note"))), Some(text("note"))),
            "list" => match text("folder") {
                "" => does("Looked through the vault".into(), None),
                folder => does(format!("Looked in {folder}"), None),
            },
            "search" => does(format!("Searched for “{}”", text("query")), None),
            "write" => {
                let to = text("to");
                let note = self.marks.get(to).map_or(to, String::as_str);
                let words = text("text").split_whitespace().count();
                let mut shown = does(
                    format!("Wrote {words} word{} in {}", if words == 1 { "" } else { "s" }, title(note)),
                    Some(note),
                );
                shown["change"] = json!({"old": "", "new": text("text")});
                shown
            }
            "edit" => {
                let mut shown = does(format!("Edited {}", title(text("note"))), Some(text("note")));
                shown["change"] = json!({"old": text("old"), "new": text("new")});
                shown
            }
            "move" => {
                let to = text("to");
                let note = Some(to).filter(|to| to.ends_with(".md") || to.ends_with(".txt"));
                does(format!("Moved {} to {}", title(text("from")), title(to)), note)
            }
            "tabs" => does("Looked at the open tabs".into(), None),
            "open" => {
                let beside = if text("where") == "beside" { " alongside" } else { "" };
                does(format!("Opened {}{beside}", title(text("note"))), Some(text("note")))
            }
            "close" => match text("which") {
                "all" => does("Closed all tabs".into(), None),
                "others" => does("Closed the other tabs".into(), None),
                // It used to take a `note`.
                "" => does(format!("Closed {}", title(text("note"))), Some(text("note"))),
                which if which.starts_with('(') => does(format!("Closed {}", which.trim_matches(['(', ')'])), None),
                which => does(format!("Closed {}", title(which)), Some(which)),
            },
            "ask" => json!({"kind": "asks", "text": text("question")}),
            _ => return None,
        })
    }
}

/// Why the agent is waiting, if it is.
pub fn held(hold: Option<Hold>) -> Value {
    match hold {
        None => Value::Null,
        Some(Hold::Queued) => json!({"until": null}),
        Some(Hold::RateLimited { until }) => json!({"until": until}),
    }
}

/// About how many tokens some text is.
pub fn tokens(text: &str) -> usize {
    text.len().div_ceil(4)
}

/// About how many tokens of the context an item takes.
fn size(item: &Item) -> usize {
    match item {
        Item::Input { text, .. } | Item::Assistant { text } | Item::Compaction { summary: text } => tokens(text),
        // What it thought is sent back sealed, in base64, which is a third longer.
        Item::Reasoning { summary, encrypted } => {
            let sealed = encrypted.as_ref().map_or(0, |sealed| sealed.len() * 3 / 16);
            summary.iter().map(|text| tokens(text)).sum::<usize>().max(sealed)
        }
        Item::ToolCall { arguments, .. } => tokens(arguments),
        Item::ToolResult { output, .. } => (output.content.iter())
            .map(|content| if let Content::Text(text) = content { tokens(text) } else { 0 })
            .sum(),
    }
}

/// A note's path without its extension, as Obsidian names notes.
fn title(note: &str) -> &str {
    note.strip_suffix(".md").unwrap_or(note)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::message::{Message, Part, Place};

    #[test]
    fn it_says_what_was_done_and_where() {
        let mut shown = Shown::default();
        let mut show = |item| shown.entry(&Entry { seq: 1, at: 0, event: None, item });
        let place =
            Place { note: "Ch/3.md".into(), line: 9, mark: "@12".into(), before: String::new(), after: String::new() };
        let compose = |parts: &[Part]| Message { parts, read: &|_| true, changes: &[], stopped: false }.compose();
        let command = Part::Command { text: "go on".into(), place: Some(place) };
        let quote = |text: &str| Part::Quote {
            text: text.into(),
            passage: "The kettle.".into(),
            note: "Cast.md".into(),
            line: Some(2),
        };
        let text = compose(std::slice::from_ref(&command));
        assert_eq!(
            show(Item::Input { from: "user".into(), text, images: vec![] }),
            Some(json!({"kind": "command", "text": "go on", "note": "Ch/3.md", "line": 9, "seq": 1, "size": 23}))
        );
        let quoted =
            |text: &str| json!({"kind": "quote", "text": text, "quote": "The kettle.", "note": "Cast.md", "line": 2});
        let text = compose(&[quote("")]);
        assert_eq!(
            show(Item::Input { from: "user".into(), text, images: vec![] }),
            Some(json!({"kind": "message", "text": "“The kettle.”", "parts": [quoted("")], "seq": 1, "size": 14}))
        );
        let text = compose(&[command, quote("colder")]);
        let both = show(Item::Input { from: "user".into(), text, images: vec![] }).unwrap();
        let first = json!({"kind": "command", "text": "go on", "note": "Ch/3.md", "line": 9});
        assert_eq!((&both["text"], &both["parts"]), (&json!("go on\ncolder"), &json!([first, quoted("colder")])));
        let mut call = |name: &str, args: Value| {
            let shown = show(Item::ToolCall { call_id: "c".into(), name: name.into(), arguments: args.to_string() });
            shown.unwrap()["text"].as_str().unwrap().to_owned()
        };
        assert_eq!(call("write", json!({"to": "@12", "text": "She left at once."})), "Wrote 4 words in Ch/3");
        assert_eq!(call("write", json!({"to": "Cast.md", "text": "Anna"})), "Wrote 1 word in Cast");
        assert_eq!(call("edit", json!({"note": "Ch/3.md", "old": "a", "new": "b"})), "Edited Ch/3");
        assert_eq!(call("read", json!({"note": "Cast.md"})), "Read Cast");
        assert_eq!(call("search", json!({"query": "letter"})), "Searched for “letter”");
        assert_eq!(call("ask", json!({"question": "Who wrote it?"})), "Who wrote it?");
        let edit = json!({"note": "Cast.md", "old": "kind", "new": "cold"});
        let edit = Item::ToolCall { call_id: "c".into(), name: "edit".into(), arguments: edit.to_string() };
        assert_eq!(show(edit).unwrap()["change"], json!({"old": "kind", "new": "cold"}));
        assert_eq!(shown.next_mark(), 13);
    }
}
