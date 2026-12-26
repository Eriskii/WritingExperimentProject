//! Compacting by hand. The agent drafts the summary that would take the conversation's place, the
//! writer changes it as they like, by themselves or by talking with the agent about it, and what
//! they confirm goes in. The talk is beside the conversation, which it can see but which keeps
//! nothing of it; the draft itself is in the plugin, where both of them change it.

use crate::bridge::Bridge;
use crate::message::{Message, Part};
use crate::shown::{Shown, held};
use crate::tools::{self, Desk};
use anyhow::{Result, bail, ensure};
use erisharness::agent::{Entry, Item};
use erisharness::provider::{Completion, Progress, ProviderEvent};
use erisharness::tools::{ToolOutput, parse_arguments};
use erisharness::{COMPACT, Harness};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokio::sync::{Mutex as AsyncMutex, oneshot};

/// What the agent's tools call the draft.
pub const SUMMARY: &str = "@summary";

/// What the agent is told with the first thing the writer says about the draft.
const ABOUT: &str = "
The writer is looking over your summary before it takes the conversation's place, and this is about the summary. \
They can edit it too. To change passages of it, use `edit` with `@summary` as the note. To write it anew, `write` to \
`@summary`: there it puts your text in place of the whole summary. `read`, `list` and `search` work as always, and your \
other tools do not until the writer is done. Nothing you say here is kept, only the summary, so whatever you will need \
later has to be in it.
";

/// What was said about a draft, from the request for it on.
struct Talk {
    items: Vec<Item>,
    /// The draft as the agent knows it, unless it is not sure.
    known: Option<String>,
}

pub struct Summing {
    harness: Arc<Harness>,
    desk: Arc<Desk>,
    talk: AsyncMutex<Option<Talk>>,
    /// Dropped, it stops the reply being written.
    going: Mutex<Option<oneshot::Sender<()>>>,
}

impl Summing {
    pub fn new(harness: Arc<Harness>, desk: Arc<Desk>) -> Self {
        Self { harness, desk, talk: AsyncMutex::default(), going: Mutex::default() }
    }

    /// Has the agent write a draft, telling the plugin as it does. Null when it was stopped.
    pub async fn draft(&self, agent: &str) -> Result<Value> {
        let stopped = self.begin();
        let mut talk = self.talk.lock().await;
        *talk = None;
        let mut items = vec![input(COMPACT.into())];
        let completion = tokio::select! {
            completion = self.ask(agent, &items) => completion?,
            _ = stopped => return Ok(Value::Null),
        };
        let said: Vec<&str> = (completion.items.iter())
            .filter_map(|item| if let Item::Assistant { text } = item { Some(text.trim()) } else { None })
            .collect();
        let draft = said.join("\n").trim().to_owned();
        ensure!(!draft.is_empty(), "The agent wrote no summary. Try again.");
        items.push(Item::Assistant { text: draft.clone() });
        *talk = Some(Talk { items, known: Some(draft.clone()) });
        Ok(json!(draft))
    }

    /// Gives the agent a message about the draft, which now reads `summary`, and returns once it
    /// has answered. A message that failed is as if it was never sent, so it can be sent again.
    pub async fn discuss(&self, agent: &str, text: &str, summary: &str) -> Result<()> {
        ensure!(!text.trim().is_empty(), "Write something first.");
        let stopped = self.begin();
        let mut talk = self.talk.lock().await;
        let Some(talk) = talk.as_mut() else {
            bail!("The agent has lost track of this summary. You can still compact with it, or cancel.");
        };
        let before = talk.items.len();
        let parts = [Part::Message { text: text.to_owned(), place: None }];
        let mut message = Message { parts: &parts, read: &|_| true, changes: &[], stopped: false }.compose();
        if before == 2 {
            message.push_str(ABOUT);
        }
        if talk.known.as_deref() != Some(summary) {
            message.push_str(&format!("\n{SUMMARY} as it is now:\n\n<summary>\n{summary}\n</summary>\n"));
            talk.known = Some(summary.to_owned());
        }
        let message = input(message);
        self.tell(before, &message);
        talk.items.push(message);
        let result = tokio::select! {
            result = self.answer(agent, talk) => Some(result),
            _ = stopped => None,
        };
        match result {
            Some(Ok(())) => {}
            // It may have changed the draft in what is not kept.
            None => talk.known = None,
            Some(Err(error)) => {
                talk.items.truncate(before);
                talk.known = None;
                return Err(error);
            }
        }
        Ok(())
    }

    /// Stops the reply being written, if there is one.
    pub fn stop(&self) {
        self.going.lock().unwrap().take();
    }

    /// The draft was put in place, or given up.
    pub async fn end(&self) {
        self.stop();
        *self.talk.lock().await = None;
    }

    /// Whatever was still being written stops for what is about to be.
    fn begin(&self) -> oneshot::Receiver<()> {
        let (going, stopped) = oneshot::channel();
        *self.going.lock().unwrap() = Some(going);
        stopped
    }

    /// Runs model calls and tools until the agent is done answering.
    async fn answer(&self, agent: &str, talk: &mut Talk) -> Result<()> {
        loop {
            let mut items = self.ask(agent, &talk.items).await?.items;
            let calls: Vec<(String, String, String)> = (items.iter())
                .filter_map(|item| match item {
                    Item::ToolCall { call_id, name, arguments } => {
                        Some((call_id.clone(), name.clone(), arguments.clone()))
                    }
                    _ => None,
                })
                .collect();
            let first = talk.items.len();
            for (index, item) in items.iter().enumerate() {
                self.tell(first + index, item);
            }
            for (call_id, name, arguments) in &calls {
                let output = match self.run(&mut talk.known, name, arguments).await {
                    Ok(text) => ToolOutput::text(text),
                    Err(error) => ToolOutput::error(error),
                };
                let result = Item::ToolResult { call_id: call_id.clone(), output };
                self.tell(first + items.len(), &result);
                items.push(result);
            }
            // All at once, so that no call is ever left without its result.
            talk.items.extend(items);
            if calls.is_empty() {
                return Ok(());
            }
        }
    }

    async fn run(&self, known: &mut Option<String>, name: &str, arguments: &str) -> Result<String, String> {
        let args = parse_arguments(arguments).map_err(|error| format!("Invalid JSON arguments: {error}."))?;
        let change = match name {
            "edit" if args["note"] == SUMMARY => json!({"old": args["old"], "new": args["new"]}),
            "write" if args["to"] == SUMMARY => json!({"text": args["text"]}),
            "read" if args["note"] == SUMMARY => json!({}),
            _ => return tools::aside(&self.desk, name, &args).await,
        };
        let asked = self.bridge().ask(json!({"summary": change})).await;
        let answer = asked.map_err(|error| format!("{error:#}"))?;
        let text = |key: &str| answer[key].as_str().unwrap_or_default();
        if name == "read" {
            *known = Some(text("after").to_owned());
            return Ok(text("after").to_owned());
        }
        // What the writer changed meanwhile, the agent reads with their next message.
        if known.as_deref() == Some(text("before")) {
            *known = Some(text("after").to_owned());
        }
        Ok("Changed.".into())
    }

    async fn ask(&self, agent: &str, items: &[Item]) -> Result<Completion> {
        let say = |of: Value| self.bridge().event("draft", json!({"of": of}));
        let progress = |progress: Progress| match progress {
            Progress::Text(text) => say(json!({"event": "says", "text": text})),
            Progress::Held(hold) => say(json!({"event": "held", "held": held(hold)})),
            Progress::Event(ProviderEvent::Retry { .. }) => say(json!({"event": "retry"})),
            _ => {}
        };
        self.harness.aside(agent, items, &progress).await
    }

    /// Shows the plugin an item of the talk, as the conversation's are.
    fn tell(&self, seq: usize, item: &Item) {
        let entry = Entry { seq: seq as u64, at: 0, event: None, item: item.clone() };
        if let Some(entry) = Shown::default().entry(&entry) {
            self.bridge().event("draft", json!({"of": {"event": "entry", "entry": entry}}));
        }
    }

    fn bridge(&self) -> &Bridge {
        &self.desk.bridge
    }
}

fn input(text: String) -> Item {
    Item::Input { from: "user".into(), text, images: Vec::new() }
}
