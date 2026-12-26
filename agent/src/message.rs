//! What the agent reads when the writer calls it: the words, where they were written, the text
//! around that place, and what changed in the notes it knows. The plugin reads the same text
//! back to show the writer's side of the conversation.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// Where the writer is: a note, and the place in it the message marks.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Place {
    pub note: String,
    /// The mark's line, counting from 1.
    pub line: u64,
    /// The mark's name, such as `@7`.
    pub mark: String,
    /// The text just before the mark and just after it.
    pub before: String,
    pub after: String,
}

/// One thing the writer asks. They can save several up and send them together.
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Part {
    /// Written in a note between `!!` and `!!`, or `!~` and `!!` to send it later.
    Command { text: String, place: Option<Place> },
    /// Written in the messages beside the notes.
    Message { text: String, place: Option<Place> },
    /// A passage selected in a note, and what they say about it, if anything. It has a line while
    /// it is still in the note.
    Quote { text: String, passage: String, note: String, line: Option<u64> },
}

impl Part {
    /// Whether there is nothing in it.
    pub fn is_empty(&self) -> bool {
        match self {
            Self::Command { text, .. } | Self::Message { text, .. } => text.trim().is_empty(),
            Self::Quote { passage, .. } => passage.trim().is_empty(),
        }
    }

    /// `unread` says whether the agent has yet to read a note, the first time it comes up.
    fn compose(&self, unread: &mut dyn FnMut(&str) -> bool) -> String {
        let (tag, text, place) = match self {
            Self::Command { text, place } => ("command", text, place.as_ref()),
            Self::Message { text, place } => ("message", text, place.as_ref()),
            Self::Quote { text, passage, note, line } => {
                let line = line.map(|line| format!(" line=\"{line}\"")).unwrap_or_default();
                let mut out = format!("<quote note=\"{}\"{line}>\n{}\n</quote>\n", attribute(note), passage.trim());
                if !text.trim().is_empty() {
                    out.push_str(&format!("<remark>\n{}\n</remark>\n", text.trim()));
                }
                return out;
            }
        };
        let mut out = format!("<{tag}");
        if let Some(place) = place {
            out.push_str(&format!(
                " note=\"{}\" line=\"{}\" mark=\"{}\"",
                attribute(&place.note),
                place.line,
                place.mark
            ));
        }
        out.push_str(&format!(">\n{}\n</{tag}>\n", text.trim()));
        if let Some(place) = place {
            out.push_str(&format!("\n<around>\n{}⟦{}⟧{}\n</around>\n", place.before, place.mark, place.after));
            if unread(&place.note) {
                out.push_str(&format!("{UNREAD}{}\" yet.\n", place.note));
            }
        }
        out
    }
}

const UNREAD: &str = "\nYou have not read \"";

pub struct Message<'a> {
    pub parts: &'a [Part],
    /// Whether the agent has read a note.
    pub read: &'a dyn Fn(&str) -> bool,
    /// Notes that changed since the agent saw them, and how.
    pub changes: &'a [(String, String)],
    /// The agent was stopped, or failed, in the middle of the turn before.
    pub stopped: bool,
}

impl Message<'_> {
    pub fn compose(&self) -> String {
        let mut told = HashSet::new();
        let mut unread = |note: &str| !(self.read)(note) && told.insert(note.to_owned());
        let parts: Vec<String> = self.parts.iter().map(|part| part.compose(&mut unread)).collect();
        let mut out = parts.join("\n");
        if self.stopped {
            out.push_str(
                "\nYour last turn was cut off before you finished. Text you were adding to a note stayed there as \
far as it got; an edit you were in the middle of was undone.\n",
            );
        }
        for (note, change) in self.changes {
            out.push_str(&changed(note, change));
        }
        out
    }
}

/// How a note changed, as messages and tool results show it.
pub fn changed(note: &str, change: &str) -> String {
    format!("\n<changed note=\"{}\" since=\"you last saw it\">\n{change}\n</changed>\n", attribute(note))
}

fn attribute(text: &str) -> String {
    text.replace('&', "&amp;").replace('"', "&quot;")
}

/// One thing in a message, as the writer wrote it.
#[derive(Debug, PartialEq)]
pub struct Written {
    /// `command`, `message` or `quote`.
    pub kind: &'static str,
    pub text: String,
    pub note: Option<String>,
    pub line: Option<u64>,
    pub mark: Option<String>,
    /// What was quoted.
    pub passage: Option<String>,
}

/// Reads a composed message back: everything the writer asked in it, and nothing if it is not one.
pub fn written(composed: &str) -> Vec<Written> {
    let mut parts = Vec::new();
    let mut rest = Some(composed);
    while let Some((part, after)) = rest.and_then(part) {
        parts.push(part);
        // What was around its place, and that the note was not read, say nothing the writer did.
        let after = match after.strip_prefix("\n<around>\n") {
            Some(around) => around.split_once("\n</around>\n").map_or("", |(_, after)| after),
            None => after,
        };
        let after = match after.strip_prefix(UNREAD) {
            Some(note) => note.split_once("\" yet.\n").map_or("", |(_, after)| after),
            None => after,
        };
        rest = after.strip_prefix('\n');
    }
    parts
}

/// Reads the part some text begins with, and gives what comes after it.
fn part(text: &str) -> Option<(Written, &str)> {
    let starts = |tag: &str| text.strip_prefix('<').is_some_and(|rest| rest.starts_with(tag));
    let kind = ["command", "message", "quote"].into_iter().find(|tag| starts(tag))?;
    let (open, rest) = text.split_once(">\n")?;
    let (text, mut after) = rest.split_once(&format!("\n</{kind}>\n"))?;
    let value = |name: &str| {
        let (_, rest) = open.split_once(&format!(" {name}=\""))?;
        Some(rest.split_once('"')?.0.replace("&quot;", "\"").replace("&amp;", "&"))
    };
    let (note, line, mark) = (value("note"), value("line").and_then(|line| line.parse().ok()), value("mark"));
    let mut part = Written { kind, text: text.to_owned(), note, line, mark, passage: None };
    if kind == "quote" {
        part.passage = Some(std::mem::take(&mut part.text));
        if let Some((remark, rest)) = after.strip_prefix("<remark>\n").and_then(|rest| rest.split_once("\n</remark>\n"))
        {
            part.text = remark.to_owned();
            after = rest;
        }
    }
    Some((part, after))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn place(note: &str, mark: &str) -> Place {
        let (before, after) = ("She stopped at the door. ".into(), "\n\nMorning.".into());
        Place { note: note.into(), line: 42, mark: mark.into(), before, after }
    }

    fn command(note: &str, mark: &str, text: &str) -> Part {
        Part::Command { text: text.into(), place: Some(place(note, mark)) }
    }

    fn wrote(kind: &'static str, text: &str, note: &str, mark: Option<&str>) -> Written {
        let (note, mark) = (Some(note.to_owned()), mark.map(str::to_owned));
        Written { kind, text: text.into(), note, line: Some(42), mark, passage: None }
    }

    /// Conversations from before there were several parts to a message have exactly this text.
    #[test]
    fn a_command_carries_its_place_and_what_changed() {
        let note = "The \"Letter\" > 3.md";
        let changes = [("Cast.md".to_owned(), "@@ -1 +1 @@\n-Ana\n+Anna".to_owned())];
        let parts = [command(note, "@7", " she finds the letter\nbut doesn't open it ")];
        let message = Message { parts: &parts, read: &|_| false, changes: &changes, stopped: true };
        let composed = message.compose();
        assert_eq!(
            composed,
            "<command note=\"The &quot;Letter&quot; > 3.md\" line=\"42\" mark=\"@7\">\n\
she finds the letter\nbut doesn't open it\n</command>\n\n\
<around>\nShe stopped at the door. ⟦@7⟧\n\nMorning.\n</around>\n\n\
You have not read \"The \"Letter\" > 3.md\" yet.\n\n\
Your last turn was cut off before you finished. Text you were adding to a note stayed there as far as it got; an edit \
you were in the middle of was undone.\n\n\
<changed note=\"Cast.md\" since=\"you last saw it\">\n@@ -1 +1 @@\n-Ana\n+Anna\n</changed>\n"
        );
        let text = "she finds the letter\nbut doesn't open it";
        assert_eq!(written(&composed), [wrote("command", text, note, Some("@7"))]);
    }

    #[test]
    fn a_message_needs_no_place() {
        let parts = [Part::Message { text: "Who is Anna?".into(), place: None }];
        let composed = Message { parts: &parts, read: &|_| false, changes: &[], stopped: false }.compose();
        assert_eq!(composed, "<message>\nWho is Anna?\n</message>\n");
        let back = written(&composed);
        assert_eq!(
            (back.len(), back[0].kind, back[0].text.as_str(), &back[0].note),
            (1, "message", "Who is Anna?", &None)
        );
        assert_eq!(written("something else"), []);
    }

    #[test]
    fn several_things_go_together_and_are_read_back_apart() {
        let quote = |text: &str, line| Part::Quote {
            text: text.into(),
            passage: "The kettle.\n\nThe <command> of it.\n".into(),
            note: "a.md".into(),
            line,
        };
        let parts = [
            command("a.md", "@7", "go on"),
            quote("colder", Some(42)),
            command("a.md", "@8", "and here"),
            quote(" ", None),
            Part::Message { text: "All of it colder.".into(), place: Some(place("b.md", "@9")) },
        ];
        // What changed can look like anything, even like something they asked.
        let changes = [("a.md".to_owned(), "\n<command>\nno\n</command>\n".to_owned())];
        let composed =
            Message { parts: &parts, read: &|note| note == "b.md", changes: &changes, stopped: true }.compose();
        assert!(composed.contains(
            "\n\n<quote note=\"a.md\" line=\"42\">\nThe kettle.\n\nThe <command> of it.\n</quote>\n\
<remark>\ncolder\n</remark>\n\n<command"
        ));
        assert_eq!(composed.matches("You have not read").count(), 1, "{composed}");
        let passage = Some("The kettle.\n\nThe <command> of it.".to_owned());
        assert_eq!(
            written(&composed),
            [
                wrote("command", "go on", "a.md", Some("@7")),
                Written { passage: passage.clone(), ..wrote("quote", "colder", "a.md", None) },
                wrote("command", "and here", "a.md", Some("@8")),
                Written { passage, line: None, ..wrote("quote", "", "a.md", None) },
                wrote("message", "All of it colder.", "b.md", Some("@9")),
            ]
        );
    }
}
