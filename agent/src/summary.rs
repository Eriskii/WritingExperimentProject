//! Compacting by hand. The agent drafts the summary that would take the conversation's place, the
//! writer changes it as they like, by themselves or by talking with the agent about it, and what
//! they confirm goes in. The talk is beside the conversation, which it can see but which keeps
//! nothing of it; the draft itself is in the plugin, where both of them change it.

use crate::aside::{Aside, Hands, input};
use crate::message::{Message, Part};
use crate::tools::{self, Desk};
use anyhow::{Result, bail, ensure};
use erisharness::agent::Item;
use erisharness::{COMPACT, Harness};
use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::Mutex;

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
    /// A way to the notes that keeps nothing of what the agent sees in them, since it will not
    /// remember it either.
    desk: Desk,
    aside: Aside,
    talk: Mutex<Option<Talk>>,
}

impl Summing {
    pub fn new(harness: Arc<Harness>, desk: &Desk) -> Self {
        let bridge = desk.bridge.clone();
        let desk = Desk { bridge: bridge.clone(), seen: Mutex::default() };
        Self { desk, aside: Aside::new(harness, bridge, "draft"), talk: Mutex::default() }
    }

    /// Has the agent write a draft, telling the plugin as it does. Null when it was stopped.
    pub async fn draft(&self, agent: &str) -> Result<Value> {
        let stopped = self.aside.begin();
        let mut talk = self.talk.lock().await;
        *talk = None;
        let mut items = vec![input(COMPACT.into())];
        let completion = tokio::select! {
            completion = self.aside.ask(agent, &items) => completion?,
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
        let stopped = self.aside.begin();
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
        self.aside.tell(before, &message);
        talk.items.push(message);
        let mut hands = Drafting { desk: &self.desk, known: &mut talk.known };
        let result = tokio::select! {
            result = self.aside.answer(agent, &mut talk.items, None, &mut hands) => Some(result),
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
        self.aside.stop();
    }

    /// The draft was put in place, or given up.
    pub async fn end(&self) {
        self.stop();
        *self.talk.lock().await = None;
    }
}

/// The agent's tools on the draft. The others only read.
struct Drafting<'a> {
    desk: &'a Desk,
    known: &'a mut Option<String>,
}

impl Hands for Drafting<'_> {
    fn run<'a>(&'a mut self, name: &'a str, args: &'a Value) -> BoxFuture<'a, Result<String, String>> {
        const NOT_NOW: &str = "Not now: until the writer is done with the summary, only @summary can be changed.";
        Box::pin(async move {
            let change = match name {
                "edit" if args["note"] == SUMMARY => json!({"old": args["old"], "new": args["new"]}),
                "write" if args["to"] == SUMMARY => json!({"text": args["text"]}),
                "read" if args["note"] == SUMMARY => json!({}),
                _ => return tools::look(self.desk, name, args, NOT_NOW).await,
            };
            let asked = self.desk.bridge.ask(json!({"summary": change})).await;
            let answer = asked.map_err(|error| format!("{error:#}"))?;
            let text = |key: &str| answer[key].as_str().unwrap_or_default().to_owned();
            if name == "read" {
                *self.known = Some(text("after"));
                return Ok(text("after"));
            }
            // What the writer changed meanwhile, the agent reads with their next message.
            if *self.known == Some(text("before")) {
                *self.known = Some(text("after"));
            }
            Ok("Changed.".into())
        })
    }
}
