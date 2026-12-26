//! Talking with the agent beside its conversation: it sees the conversation as it is, and nothing
//! said here is in it. The plugin is told what is said as it is in the conversation, under a name
//! of its own.

use crate::bridge::Bridge;
use crate::shown::{Shown, held};
use anyhow::Result;
use erisharness::Harness;
use erisharness::agent::{Entry, Item};
use erisharness::provider::{Completion, Progress, ProviderEvent};
use erisharness::tools::{ToolOutput, parse_arguments};
use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;

/// What the agent's tools do in a talk.
pub trait Hands: Send {
    fn run<'a>(&'a mut self, name: &'a str, args: &'a Value) -> BoxFuture<'a, Result<String, String>>;
}

pub struct Aside {
    harness: Arc<Harness>,
    bridge: Bridge,
    /// What the plugin knows this talk by.
    name: &'static str,
    /// Dropped, it stops the reply being written.
    going: Mutex<Option<oneshot::Sender<()>>>,
}

impl Aside {
    pub fn new(harness: Arc<Harness>, bridge: Bridge, name: &'static str) -> Self {
        Self { harness, bridge, name, going: Mutex::default() }
    }

    /// Whatever was still being written stops for what is about to be. Gives what says when that
    /// is to stop in turn.
    pub fn begin(&self) -> oneshot::Receiver<()> {
        let (going, stopped) = oneshot::channel();
        *self.going.lock().unwrap() = Some(going);
        stopped
    }

    /// Stops the reply being written, if there is one.
    pub fn stop(&self) {
        self.going.lock().unwrap().take();
    }

    /// Runs model calls and tools until the agent is done answering the last of `items`, which it
    /// adds to. `note` goes with the first of them, but is not kept in it.
    pub async fn answer(
        &self,
        agent: &str,
        items: &mut Vec<Item>,
        note: Option<&str>,
        hands: &mut dyn Hands,
    ) -> Result<()> {
        loop {
            let mut given = items.clone();
            if let (Some(Item::Input { text, .. }), Some(note)) = (given.first_mut(), note) {
                text.push_str(note);
            }
            let mut said = self.ask(agent, &given).await?.items;
            let calls: Vec<(String, String, String)> = (said.iter())
                .filter_map(|item| match item {
                    Item::ToolCall { call_id, name, arguments } => {
                        Some((call_id.clone(), name.clone(), arguments.clone()))
                    }
                    _ => None,
                })
                .collect();
            for (index, item) in said.iter().enumerate() {
                self.tell(items.len() + index, item);
            }
            for (call_id, name, arguments) in &calls {
                let output = match parse_arguments(arguments) {
                    Ok(args) => hands.run(name, &args).await,
                    Err(error) => Err(format!("Invalid JSON arguments: {error}.")),
                };
                let output = output.map_or_else(ToolOutput::error, ToolOutput::text);
                let result = Item::ToolResult { call_id: call_id.clone(), output };
                self.tell(items.len() + said.len(), &result);
                said.push(result);
            }
            // All at once, so that no call is ever left without its result.
            items.extend(said);
            if calls.is_empty() {
                return Ok(());
            }
        }
    }

    /// One model call.
    pub async fn ask(&self, agent: &str, items: &[Item]) -> Result<Completion> {
        let progress = |progress: Progress| match progress {
            Progress::Text(text) => self.say(json!({"event": "says", "text": text})),
            Progress::Held(hold) => self.say(json!({"event": "held", "held": held(hold)})),
            Progress::Event(ProviderEvent::Retry { .. }) => self.say(json!({"event": "retry"})),
            _ => {}
        };
        self.harness.aside(agent, items, &progress).await
    }

    /// Shows the plugin an item of the talk.
    pub fn tell(&self, seq: usize, item: &Item) {
        let entry = Entry { seq: seq as u64, at: 0, event: None, item: item.clone() };
        if let Some(entry) = Shown::default().entry(&entry) {
            self.say(json!({"event": "entry", "entry": entry}));
        }
    }

    fn say(&self, of: Value) {
        self.bridge.event(self.name, json!({"of": of}));
    }
}

/// What the writer says, as the agent reads it.
pub fn input(text: String) -> Item {
    Item::Input { from: "user".into(), text, images: Vec::new() }
}
