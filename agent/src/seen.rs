//! The notes as the agent last saw them. The writer keeps editing what the agent has read, so
//! every message and every tool result about a note says what changed in it since.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use similar::TextDiff;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// The longest change shown; a note that changed more is read again.
const CHANGES_LIMIT: usize = 12_000;

#[derive(Default, Serialize, Deserialize)]
pub struct Seen {
    notes: BTreeMap<String, String>,
    #[serde(skip)]
    file: PathBuf,
}

impl Seen {
    /// What was kept in `file`; nothing when it is missing or unreadable, so notes are read again.
    pub fn load(file: PathBuf) -> Self {
        let kept = std::fs::read(&file).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok());
        Self { file, ..kept.unwrap_or_default() }
    }

    pub fn has(&self, note: &str) -> bool {
        self.notes.contains_key(note)
    }

    pub fn notes(&self) -> Vec<String> {
        self.notes.keys().cloned().collect()
    }

    /// The agent has now seen the note as `text`, or knows it is gone.
    pub fn now(&mut self, note: &str, text: Option<&str>) -> Result<()> {
        match text {
            Some(text) if self.notes.get(note).is_some_and(|before| before == text) => return Ok(()),
            Some(text) => _ = self.notes.insert(note.to_owned(), text.to_owned()),
            None => _ = self.notes.remove(note),
        }
        self.save()
    }

    /// What changed in a note the agent has seen, if anything did.
    pub fn changes(&self, note: &str, text: Option<&str>) -> Option<String> {
        let before = self.notes.get(note)?;
        let Some(text) = text else { return Some("This note is gone: deleted, renamed or moved.".into()) };
        if before == text {
            return None;
        }
        let diff = TextDiff::from_lines(before.as_str(), text).unified_diff().context_radius(1).to_string();
        Some(if diff.len() > CHANGES_LIMIT {
            "It changed too much to show here. Read it again before you work on it.".into()
        } else {
            diff.trim_end().to_owned()
        })
    }

    /// The same, for an agent that looks at the notes on the side: what it sees there is not kept.
    pub fn aside(&self) -> Self {
        Self { notes: self.notes.clone(), file: PathBuf::new() }
    }

    /// Takes in what is different in `now` from how it was `then`, except in notes this has come to
    /// know otherwise since. Gives the notes it took in.
    pub fn follow(&mut self, then: &Seen, now: &Seen) -> Result<Vec<String>> {
        let mut notes: Vec<String> = then.notes.keys().chain(now.notes.keys()).cloned().collect();
        notes.sort();
        notes.dedup();
        notes.retain(|note| {
            let was = then.notes.get(note);
            was != now.notes.get(note) && was == self.notes.get(note)
        });
        for note in &notes {
            self.like(note, now)?;
        }
        Ok(notes)
    }

    /// Knows a note as `other` does.
    pub fn like(&mut self, note: &str, other: &Seen) -> Result<()> {
        self.now(note, other.notes.get(note).map(String::as_str))
    }

    /// A note was moved, or a folder with the notes in it.
    pub fn moved(&mut self, from: &str, to: &str) -> Result<()> {
        let moved = std::mem::take(&mut self.notes).into_iter().map(|(note, text)| {
            let rest = note.strip_prefix(from).filter(|rest| rest.is_empty() || rest.starts_with('/'));
            (rest.map(|rest| format!("{to}{rest}")).unwrap_or(note), text)
        });
        self.notes = moved.collect();
        self.save()
    }

    /// Forgets every note: the agent no longer remembers what it read.
    pub fn clear(&mut self) -> Result<()> {
        self.notes.clear();
        self.save()
    }

    fn save(&self) -> Result<()> {
        if self.file.as_os_str().is_empty() {
            return Ok(());
        }
        write_whole(&self.file, &serde_json::to_vec(self)?)
    }
}

/// Writes a file so that it is whole or as it was.
pub fn write_whole(file: &Path, bytes: &[u8]) -> Result<()> {
    let next = file.with_extension("next");
    std::fs::write(&next, bytes)
        .and_then(|()| std::fs::rename(&next, file))
        .with_context(|| format!("writing {}", file.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changes_are_what_the_writer_did_since() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("seen.json");
        let mut seen = Seen::load(file.clone());
        assert!(!seen.has("a.md") && seen.changes("a.md", Some("x")).is_none());
        seen.now("a.md", Some("One.\n\nTwo.\n\nThree.\n")).unwrap();
        assert_eq!(seen.changes("a.md", Some("One.\n\nTwo.\n\nThree.\n")), None);
        let diff = seen.changes("a.md", Some("One.\n\nTwo, then.\n\nThree.\n")).unwrap();
        assert_eq!(diff, "@@ -2,3 +2,3 @@\n \n-Two.\n+Two, then.\n \n".trim_end());

        // It survives a restart.
        let mut seen = Seen::load(file);
        assert!(seen.changes("a.md", None).unwrap().contains("gone"));
        let long = "A new line.\n".repeat(2_000);
        assert!(seen.changes("a.md", Some(&long)).unwrap().contains("Read it again"));
        seen.now("a.md", None).unwrap();
        assert!(!seen.has("a.md"));
    }

    #[test]
    fn what_was_seen_on_the_side_can_be_taken_in() {
        let known = |notes: &[(&str, &str)]| {
            let mut seen = Seen::default();
            notes.iter().for_each(|(note, text)| seen.now(note, Some(text)).unwrap());
            seen
        };
        let then = known(&[("a", "1"), ("b", "1"), ("gone", "1"), ("same", "1")]);
        let mut seen = known(&[("a", "1"), ("b", "2"), ("gone", "1"), ("same", "3")]);
        // `b` has been read again since, and `same` was not seen on the side.
        let side = known(&[("a", "5"), ("b", "5"), ("new", "5"), ("same", "1")]);
        assert_eq!(seen.follow(&then, &side).unwrap(), ["a", "gone", "new"]);
        assert_eq!(seen.notes, known(&[("a", "5"), ("b", "2"), ("new", "5"), ("same", "3")]).notes);
    }

    #[test]
    fn notes_are_known_by_their_new_paths() {
        let dir = tempfile::tempdir().unwrap();
        let mut seen = Seen::load(dir.path().join("seen.json"));
        for note in ["Ch/1.md", "Ch/2.md", "Chaff.md"] {
            seen.now(note, Some(note)).unwrap();
        }
        seen.moved("Ch/2.md", "Old/2.md").unwrap();
        seen.moved("Ch", "Part 1").unwrap();
        assert_eq!(seen.notes(), ["Chaff.md", "Old/2.md", "Part 1/1.md"]);
        assert_eq!(seen.changes("Part 1/1.md", Some("Ch/1.md")), None);
    }
}
