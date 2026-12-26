//! Asking the agent something on the side. It answers from the conversation as it is, even while
//! it is at work in it, and can look things up but change nothing. The writer drops the talk when
//! they are done with it, or adds it to the conversation as if it had been said there.

use crate::aside::{Aside, Hands, input};
use crate::message::Part;
use crate::seen::Seen;
use crate::tools::{self, Desk};
use anyhow::{Context, Result, ensure};
use erisharness::Harness;
use erisharness::agent::Item;
use futures_util::future::BoxFuture;
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::Mutex;

/// What the agent is told with the first question, as long as the talk is on the side.
const ON_THE_SIDE: &str = "
This is asked on the side. Whatever you were in the middle of goes on by itself, so leave it alone here. You can look \
things up with `read`, `list`, `search` and `tabs`, but you can change nothing here, in the notes or the tabs. If they \
ask for a change, say what you would do. Answer at the length the question deserves: this is the place to weigh \
options, think ahead, and write out a line or two to show what you mean. They may add this talk to the conversation \
afterwards, or drop it.
";

struct Talk {
    items: Vec<Item>,
    /// The way to the notes, with what the agent has seen of them here.
    desk: Desk,
    /// What it had seen of them in the conversation, to tell what it saw only here.
    base: Seen,
}

pub struct Btw {
    harness: Arc<Harness>,
    desk: Arc<Desk>,
    aside: Aside,
    talk: Mutex<Option<Talk>>,
}

struct Reading<'a>(&'a Desk);

impl Hands for Reading<'_> {
    fn run<'a>(&'a mut self, name: &'a str, args: &'a Value) -> BoxFuture<'a, Result<String, String>> {
        const NOT_HERE: &str = "Nothing can be changed on the side. Say what you would do instead.";
        Box::pin(tools::look(self.0, name, args, NOT_HERE))
    }
}

impl Btw {
    pub fn new(harness: Arc<Harness>, desk: Arc<Desk>) -> Self {
        let aside = Aside::new(harness.clone(), desk.bridge.clone(), "aside");
        Self { harness, desk, aside, talk: Mutex::default() }
    }

    /// Asks something, and returns once it is answered, or stopped. A question that failed is as if
    /// it was never asked.
    pub async fn ask(&self, agent: &str, parts: &[Part]) -> Result<()> {
        let stopped = self.aside.begin();
        let now = self.desk.seen.lock().await.aside();
        let mut talk = self.talk.lock().await;
        let Talk { items, desk, base } = talk.get_or_insert_with(|| Talk {
            items: Vec::new(),
            desk: Desk { bridge: self.desk.bridge.clone(), seen: Mutex::new(now.aside()) },
            base: now.aside(),
        });
        let (before, known) = {
            let mut seen = desk.seen.lock().await;
            // The conversation, which it sees too, may have gone on since the last question.
            for note in seen.follow(base, &now)? {
                base.like(&note, &now)?;
            }
            let known = seen.aside();
            let message = input(desk.compose(&mut seen, parts, false).await?);
            self.aside.tell(items.len(), &message);
            items.push(message);
            (items.len() - 1, known)
        };
        let mut hands = Reading(desk);
        let result = tokio::select! {
            result = self.aside.answer(agent, items, Some(ON_THE_SIDE), &mut hands) => result,
            _ = stopped => Ok(()),
        };
        if result.is_err() {
            items.truncate(before);
            *desk.seen.lock().await = known;
        }
        result
    }

    /// Adds the talk to the conversation, up to its last answer.
    pub async fn fold(&self, agent: &str) -> Result<()> {
        let mut talk = self.talk.lock().await;
        let Talk { items, desk, base } = talk.as_ref().context("The agent has lost track of this. Ask it again.")?;
        let answer = |item: &Item| matches!(item, Item::Assistant { text } if !text.trim().is_empty());
        let last = items.iter().rposition(answer).context("There is no answer to add yet.")?;
        ensure!(!self.harness.is_busy(agent), "The agent is still working. Add this once it is done.");
        self.harness.extend(agent, items[..=last].to_vec())?;
        // It remembers now what it read here.
        self.desk.seen.lock().await.follow(base, &*desk.seen.lock().await)?;
        *talk = None;
        Ok(())
    }

    pub fn stop(&self) {
        self.aside.stop();
    }

    /// Drops the talk.
    pub async fn end(&self) {
        self.stop();
        *self.talk.lock().await = None;
    }
}
