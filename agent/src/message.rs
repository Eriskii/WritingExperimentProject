//! What the agent reads when the writer calls it: the words, where they were written, the text
//! around that place, and what changed in the notes it knows. The plugin reads the same text
//! back to show the writer's side of the conversation.

use serde::{Deserialize, Serialize};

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

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// Written in a note between `!!` and `!!`.
    Command,
    /// Written in the messages beside the notes.
    Message,
}

impl Kind {
    fn tag(self) -> &'static str {
        match self {
            Self::Command => "command",
            Self::Message => "message",
        }
    }
}

pub struct Message<'a> {
    pub kind: Kind,
    pub text: &'a str,
    pub place: Option<&'a Place>,
    /// Whether the agent has read the note it was written in.
    pub read: bool,
    /// Notes that changed since the agent saw them, and how.
    pub changes: &'a [(String, String)],
    /// The agent was stopped, or failed, in the middle of the turn before.
    pub stopped: bool,
}

impl Message<'_> {
    pub fn compose(&self) -> String {
        let tag = self.kind.tag();
        let mut out = format!("<{tag}");
        if let Some(place) = self.place {
            out.push_str(&format!(
                " note=\"{}\" line=\"{}\" mark=\"{}\"",
                attribute(&place.note),
                place.line,
                place.mark
            ));
        }
        out.push_str(&format!(">\n{}\n</{tag}>\n", self.text.trim()));
        if let Some(place) = self.place {
            out.push_str(&format!("\n<around>\n{}⟦{}⟧{}\n</around>\n", place.before, place.mark, place.after));
            if !self.read {
                out.push_str(&format!("\nYou have not read \"{}\" yet.\n", place.note));
            }
        }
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

/// A message as the writer wrote it.
#[derive(Debug, PartialEq)]
pub struct Written {
    pub kind: Kind,
    pub text: String,
    /// The note, line and mark, when it has a place.
    pub place: Option<(String, u64, String)>,
}

/// Reads a composed message back.
pub fn written(composed: &str) -> Option<Written> {
    let kind = [Kind::Command, Kind::Message]
        .into_iter()
        .find(|kind| composed.strip_prefix('<').is_some_and(|rest| rest.starts_with(kind.tag())))?;
    let (open, rest) = composed.split_once(">\n")?;
    let (text, _) = rest.split_once(&format!("\n</{}>\n", kind.tag()))?;
    let value = |name: &str| {
        let (_, rest) = open.split_once(&format!(" {name}=\""))?;
        Some(rest.split_once('"')?.0.replace("&quot;", "\"").replace("&amp;", "&"))
    };
    let place = (|| Some((value("note")?, value("line")?.parse().ok()?, value("mark")?)))();
    Some(Written { kind, text: text.to_owned(), place })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_carries_its_place_and_what_changed() {
        let place = Place {
            note: "The \"Letter\" > 3.md".into(),
            line: 42,
            mark: "@7".into(),
            before: "She stopped at the door. ".into(),
            after: "\n\nMorning.".into(),
        };
        let changes = [("Cast.md".to_owned(), "@@ -1 +1 @@\n-Ana\n+Anna".to_owned())];
        let message = Message {
            kind: Kind::Command,
            text: " she finds the letter\nbut doesn't open it ",
            place: Some(&place),
            read: false,
            changes: &changes,
            stopped: true,
        };
        let composed = message.compose();
        assert!(composed.contains("<around>\nShe stopped at the door. ⟦@7⟧\n\nMorning.\n</around>"), "{composed}");
        assert!(composed.contains("You have not read \"The \"Letter\" > 3.md\" yet."), "{composed}");
        assert!(composed.contains("Your last turn was cut off"), "{composed}");
        assert!(
            composed.ends_with(
                "<changed note=\"Cast.md\" since=\"you last saw it\">\n@@ -1 +1 @@\n-Ana\n+Anna\n</changed>\n"
            )
        );
        assert_eq!(
            written(&composed),
            Some(Written {
                kind: Kind::Command,
                text: "she finds the letter\nbut doesn't open it".into(),
                place: Some(("The \"Letter\" > 3.md".into(), 42, "@7".into())),
            })
        );
    }

    #[test]
    fn a_message_needs_no_place() {
        let message = Message {
            kind: Kind::Message,
            text: "Who is Anna?",
            place: None,
            read: false,
            changes: &[],
            stopped: false,
        };
        assert_eq!(message.compose(), "<message>\nWho is Anna?\n</message>\n");
        assert_eq!(
            written(&message.compose()),
            Some(Written { kind: Kind::Message, text: "Who is Anna?".into(), place: None })
        );
        assert_eq!(written("something else"), None);
    }
}
