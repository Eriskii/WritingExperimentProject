//! How the agent's context filled up: after which entry of its transcript it held how many tokens,
//! as counted by the provider at every model call.

use crate::seen::write_whole;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Default, Serialize, Deserialize)]
pub struct Fill {
    agent: String,
    /// The last entry a call was given, and the tokens of all it was given.
    points: Vec<(u64, u64)>,
    #[serde(skip)]
    file: PathBuf,
}

impl Fill {
    /// What was kept in `file`; nothing when it is missing or unreadable.
    pub fn load(file: PathBuf) -> Self {
        let kept = std::fs::read(&file).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok());
        Self { file, ..kept.unwrap_or_default() }
    }

    pub fn points(&self, agent: &str) -> &[(u64, u64)] {
        if self.agent == agent { &self.points } else { &[] }
    }

    pub fn add(&mut self, agent: &str, entry: u64, tokens: u64) -> Result<()> {
        if self.agent != agent {
            self.agent = agent.to_owned();
            self.points.clear();
        }
        self.points.push((entry, tokens));
        self.save()
    }

    /// The conversation was summed up: what was counted before is no longer in the context.
    pub fn clear(&mut self) -> Result<()> {
        self.points.clear();
        self.save()
    }

    fn save(&self) -> Result<()> {
        write_whole(&self.file, &serde_json::to_vec(self)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_are_kept_for_one_agent_until_it_is_summed_up() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("context.json");
        let mut fill = Fill::load(file.clone());
        fill.add("a", 3, 5000).unwrap();
        fill.add("a", 7, 9000).unwrap();
        assert_eq!(Fill::load(file.clone()).points("a"), [(3, 5000), (7, 9000)]);
        assert!(fill.points("b").is_empty());
        fill.add("b", 1, 100).unwrap();
        assert_eq!(fill.points("b"), [(1, 100)]);
        fill.clear().unwrap();
        assert!(Fill::load(file).points("b").is_empty());
    }
}
