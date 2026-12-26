//! The vault's agent: one ErisHarness agent, with one conversation, for every note in it. What
//! it needs between runs is in the vault's folder under WritingExperimentProject's data:
//!
//! ```text
//! harness.db, transcripts/   the agent and its conversation
//! seen.json                  the notes as it last saw them
//! context.json               how its context filled up
//! model.json                 the model it runs on
//! accounts/                  the ChatGPT and Claude logins, readable only by the user
//! ```

use crate::bridge::Bridge;
use crate::btw::Btw;
use crate::fill::Fill;
use crate::message::Part;
use crate::seen::{Seen, write_whole};
use crate::shown::{Shown, held, tokens};
use crate::stream::Arguments;
use crate::summary::Summing;
use crate::tools::{self, Desk, TOOLS_SIZE};
use anyhow::{Context, Result, bail, ensure};
use erisagentauth::models::{ANTHROPIC, CODEX, Model};
use erisagentauth::{Accounts, claude::ClaudeAccount};
use erisharness::Harness;
use erisharness::agent::{AgentRecord, AgentSpec, AgentState, Item, Observation};
use erisharness::machine::{DirectSpec, MachineSpec};
use erisharness::provider::anthropic::fingerprint;
use erisharness::provider::{Anthropic, Completion, Progress, Provider, ProviderEvent, RateGate, Request};
use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use tokio::sync::Mutex as AsyncMutex;
use tokio::sync::broadcast::{Receiver, error::RecvError};

/// The effort a model runs at until the writer picks one, if it takes it.
const EFFORT: &str = "medium";
const MAX_RETRIES: u32 = 5;
/// What the agent is told whatever the vault.
const INSTRUCTIONS: &str = include_str!("prompt.md");
/// What comes between those and the writer's own.
const FROM_THE_WRITER: &str = "# From the writer's prompt.md

These are the writer's standing instructions for this vault. Where they say something else about how to write or work \
than what is above, go by these.";
/// The context window of a model that does not say.
const CONTEXT_WINDOW: u64 = 200_000;

/// The model the writer picked, and the effort it thinks at.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Choice {
    pub provider: String,
    pub model: String,
    pub effort: Option<String>,
}

pub struct Writer {
    dir: PathBuf,
    accounts: Accounts,
    codex_api: String,
    harness: Arc<Harness>,
    desk: Arc<Desk>,
    shown: Arc<Mutex<Shown>>,
    fill: Arc<Mutex<Fill>>,
    summing: Summing,
    btw: Btw,
    /// The last turn was cut off, which the next message says.
    stopped: AtomicBool,
    /// Messages go out one at a time, in the order they were written.
    sending: AsyncMutex<()>,
}

impl Writer {
    pub async fn open(dir: PathBuf, accounts: Accounts, codex_api: String, bridge: Bridge) -> Result<Arc<Self>> {
        let desk = Arc::new(Desk { bridge, seen: AsyncMutex::new(Seen::load(dir.join("seen.json"))) });
        let codex = accounts.openai.codex(&codex_api, RateGate::new(4, 8), MAX_RETRIES);
        let claude = Claude { account: accounts.claude.clone(), made: AsyncMutex::default() };
        let harness = Harness::builder(&dir)
            .provider(CODEX, Arc::new(codex))
            .provider(ANTHROPIC, Arc::new(claude))
            .tools(tools::all(&desk))
            .open()
            .await?;
        let shown = Arc::new(Mutex::new(Shown::default()));
        let fill = Arc::new(Mutex::new(Fill::load(dir.join("context.json"))));
        let summing = Summing::new(harness.clone(), &desk);
        let btw = Btw::new(harness.clone(), desk.clone());
        let writer = Arc::new(Self {
            dir,
            accounts,
            codex_api,
            harness,
            desk,
            shown,
            fill,
            summing,
            btw,
            stopped: AtomicBool::new(false),
            sending: AsyncMutex::default(),
        });
        // Only the writer sets it to work: a turn that a crash cut off does not go on by itself.
        writer.stop()?;
        let harness = Arc::downgrade(&writer.harness);
        tokio::spawn(forward(
            harness,
            writer.desk.clone(),
            writer.shown.clone(),
            writer.fill.clone(),
            writer.harness.subscribe(),
        ));
        Ok(writer)
    }

    fn agent(&self) -> Result<Option<String>> {
        Ok(self.harness.agents()?.first().map(|agent| agent.id.clone()))
    }

    /// The conversation so far, and where the agent stands.
    pub fn conversation(&self) -> Result<Value> {
        let mut shown = self.shown.lock().unwrap();
        *shown = Shown::default();
        let mut entries = Vec::new();
        let mut running = false;
        let mut context = Value::Null;
        if let Some(agent) = self.agent()? {
            let transcript = self.harness.transcript(&agent)?;
            entries.extend(transcript.iter().filter_map(|entry| shown.entry(entry)));
            let record = self.harness.agent(&agent)?;
            running = record.state == AgentState::Running;
            context = fullness(&record, self.fill.lock().unwrap().points(&agent));
        }
        Ok(json!({"entries": entries, "running": running, "nextMark": shown.next_mark(), "context": context}))
    }

    /// Gives the agent everything the writer asks at once, with what changed in the notes it knows.
    pub async fn send(&self, mut parts: Vec<Part>) -> Result<()> {
        parts.retain(|part| !part.is_empty());
        ensure!(!parts.is_empty(), "Write something first.");
        let _one = self.sending.lock().await;
        let agent = self.ready().await?;
        let mut seen = self.desk.seen.lock().await;
        let failed = self.harness.agent(&agent)?.state == AgentState::Failed;
        let stopped = self.stopped.load(Ordering::Relaxed) || failed;
        let message = self.desk.compose(&mut seen, &parts, stopped).await?;
        self.stopped.store(false, Ordering::Relaxed);
        self.harness.send(&agent, "user", &message)?;
        Ok(())
    }

    /// Stops the agent where it is.
    pub fn stop(&self) -> Result<()> {
        if let Some(agent) = self.agent()?
            && self.harness.agent(&agent)?.state == AgentState::Running
        {
            self.stopped.store(true, Ordering::Relaxed);
            self.harness.interrupt(&agent);
        }
        Ok(())
    }

    /// Ends the conversation, so the next message starts a new one. The notes stay as they are.
    pub async fn clear(&self) -> Result<()> {
        self.summing.end().await;
        self.btw.end().await;
        let _one = self.sending.lock().await;
        if let Some(agent) = self.agent()? {
            self.harness.remove_agent(&agent).await?;
        }
        self.stopped.store(false, Ordering::Relaxed);
        self.desk.seen.lock().await.clear()
    }

    /// Has the agent draft a summary to take the conversation's place. Null when it was stopped.
    pub async fn draft(&self) -> Result<Value> {
        let agent = {
            let _one = self.sending.lock().await;
            let said = self.agent()?.map(|agent| self.harness.transcript(&agent)).transpose()?.unwrap_or_default();
            let compacted = said.last().is_none_or(|last| matches!(last.item, Item::Compaction { .. }));
            ensure!(!compacted, "There is nothing to compact yet.");
            let agent = self.ready().await?;
            ensure!(!self.harness.is_busy(&agent), "The agent is still working. Compact once it is done.");
            agent
        };
        self.summing.draft(&agent).await
    }

    /// Talks with the agent about the draft, which now reads `summary`.
    pub async fn discuss(&self, text: &str, summary: &str) -> Result<()> {
        let agent = self.agent()?.context("There is no conversation to compact.")?;
        self.summing.discuss(&agent, text, summary).await
    }

    pub fn stop_draft(&self) {
        self.summing.stop();
    }

    pub async fn drop_draft(&self) {
        self.summing.end().await;
    }

    /// Puts a summary in the conversation's place, for the agent. It is still there to look back on.
    pub async fn compact(&self, summary: &str) -> Result<()> {
        ensure!(!summary.trim().is_empty(), "The summary is empty.");
        self.summing.end().await;
        let _one = self.sending.lock().await;
        let agent = self.agent()?.context("There is no conversation to compact.")?;
        self.harness.compact(&agent, summary.trim())
    }

    /// Asks the agent something on the side.
    pub async fn ask_aside(&self, mut parts: Vec<Part>) -> Result<()> {
        parts.retain(|part| !part.is_empty());
        ensure!(!parts.is_empty(), "Write something first.");
        let agent = {
            let _one = self.sending.lock().await;
            self.ready().await?
        };
        self.btw.ask(&agent, &parts).await
    }

    pub fn stop_aside(&self) {
        self.btw.stop();
    }

    pub async fn drop_aside(&self) {
        self.btw.end().await;
    }

    /// Adds what was said on the side to the conversation.
    pub async fn fold_aside(&self) -> Result<()> {
        let _one = self.sending.lock().await;
        let agent = self.agent()?.context("There is no conversation to add this to.")?;
        self.btw.fold(&agent).await
    }

    /// Stops the agent and closes its files.
    pub async fn close(&self) {
        let _ = self.stop();
        if let Ok(Some(agent)) = self.agent() {
            let settled = self.harness.wait_for(&agent, AgentState::Idle);
            let _ = tokio::time::timeout(std::time::Duration::from_secs(2), settled).await;
        }
        self.harness.shutdown().await;
    }

    /// The models the logins offer that agents can run on, and the one picked.
    pub async fn models(&self) -> Result<Value> {
        let models = self.offered().await?;
        let chosen = self.choice(&models).ok();
        Ok(json!({"models": models, "choice": chosen.map(|(choice, _)| choice)}))
    }

    pub async fn choose(&self, choice: Choice) -> Result<Value> {
        write_whole(&self.dir.join("model.json"), &serde_json::to_vec(&choice)?)?;
        self.models().await
    }

    async fn offered(&self) -> Result<Vec<Model>> {
        let mut models = self.accounts.models(&self.codex_api).await?;
        models.retain(|model| model.cannot_run.is_none());
        Ok(models)
    }

    /// The model picked, or the first one offered when none was, or it is no longer there.
    fn choice(&self, models: &[Model]) -> Result<(Choice, Option<u64>)> {
        let kept: Option<Choice> =
            std::fs::read(self.dir.join("model.json")).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok());
        let picked = kept
            .as_ref()
            .and_then(|kept| models.iter().find(|model| model.provider == kept.provider && model.id == kept.model));
        let Some(model) = picked.or(models.first()) else {
            bail!("Sign in with ChatGPT or Claude first, in the settings for Writing Experiment Project.");
        };
        let takes = |effort: &String| model.efforts.contains(effort);
        let effort = kept.and_then(|kept| kept.effort).filter(takes).or_else(|| Some(EFFORT.to_owned()).filter(takes));
        Ok((Choice { provider: model.provider.clone(), model: model.id.clone(), effort }, model.context_window))
    }

    /// The writer's `prompt.md`, if there is one with something in it.
    async fn writers_prompt(&self) -> Result<Option<String>> {
        let answer = self.desk.bridge.ask(json!({"prompt": true})).await?;
        Ok(answer.as_str().map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned))
    }

    /// Everything the agent is told before the conversation, from here on: the pieces of its prompt
    /// in the order they are sent, each with who wrote it, and its tools.
    pub async fn prompt(&self) -> Result<Value> {
        let mut pieces = Vec::new();
        let models = self.offered().await.unwrap_or_default();
        // On a Claude login the requests are Claude Code's, and say so before everything else.
        if self.choice(&models).is_ok_and(|(choice, _)| choice.provider == ANTHROPIC) {
            pieces.push(json!({"by": "login", "text": fingerprint::IDENTITY}));
        }
        pieces.push(json!({"by": "plugin", "text": INSTRUCTIONS.trim_end()}));
        if let Some(text) = self.writers_prompt().await? {
            pieces.push(json!({"by": "plugin", "text": FROM_THE_WRITER}));
            pieces.push(json!({"by": "writer", "text": text}));
        }
        if let Some(agent) = self.agent()? {
            pieces.push(json!({"by": "harness", "text": format!("Your agent id is {agent}.")}));
        }
        let tools: Vec<Value> = (tools::all(&self.desk).iter())
            .map(
                |tool| json!({"name": tool.name(), "description": tool.description(), "parameters": tool.parameters()}),
            )
            .collect();
        Ok(json!({"pieces": pieces, "tools": tools}))
    }

    /// The agent, made if there is none, set to run on the model picked and to go by the writer's
    /// `prompt.md` as it is now.
    async fn ready(&self) -> Result<String> {
        let (choice, context_window) = self.choice(&self.offered().await?)?;
        let instructions = match self.writers_prompt().await? {
            Some(text) => format!("{}\n\n{FROM_THE_WRITER}\n\n{text}", INSTRUCTIONS.trim_end()),
            None => INSTRUCTIONS.into(),
        };
        let spec = AgentSpec {
            system_prompt: instructions,
            tools: tools::NAMES.map(str::to_owned).to_vec(),
            provider: choice.provider,
            model: choice.model,
            reasoning_effort: choice.effort,
            context_window,
            metadata: Value::Null,
            // None of its tools use the machine.
            machine: MachineSpec::Direct(DirectSpec { cwd: self.dir.display().to_string(), env: Some(Vec::new()) }),
        };
        match self.agent()? {
            Some(agent) => {
                self.harness.update_agent(&agent, |current| *current = spec)?;
                Ok(agent)
            }
            None => self.harness.create_agent(spec).context("starting the agent"),
        }
    }
}

/// How full the agent's context is: its tokens as they were counted, how many there can be before
/// ErisHarness sums the conversation up (80% of the window), and about how many of them are its
/// instructions and tools.
fn fullness(record: &AgentRecord, points: &[(u64, u64)]) -> Value {
    let window = record.spec.context_window.unwrap_or(CONTEXT_WINDOW);
    let instructions = tokens(&record.spec.system_prompt) + TOOLS_SIZE;
    json!({"points": points, "limit": window * 8 / 10, "instructions": instructions})
}

/// Claude on the login there is when it is called: a login's requests name its account, so one
/// made after the helper started needs a provider of its own.
struct Claude {
    account: ClaudeAccount,
    made: AsyncMutex<Option<(Option<String>, Arc<Anthropic>)>>,
}

impl Provider for Claude {
    fn complete<'a>(
        &'a self,
        request: Request<'a>,
        progress: &'a (dyn Fn(Progress) + Send + Sync),
    ) -> BoxFuture<'a, Result<Completion>> {
        Box::pin(async move {
            let account = self.account.current().await?.account_id;
            let provider = {
                let mut made = self.made.lock().await;
                match &*made {
                    Some((of, provider)) if *of == account => provider.clone(),
                    _ => made.insert((account, Arc::new(self.account.anthropic(MAX_RETRIES).await?))).1.clone(),
                }
            };
            provider.complete(request, progress).await
        })
    }
}

/// Tells the plugin what the agent does as it does it.
async fn forward(
    harness: Weak<Harness>,
    desk: Arc<Desk>,
    shown: Arc<Mutex<Shown>>,
    fill: Arc<Mutex<Fill>>,
    mut observations: Receiver<Observation>,
) {
    let bridge = &desk.bridge;
    let mut writing: HashMap<String, Arguments> = HashMap::new();
    let mut last = 0;
    loop {
        let observation = match observations.recv().await {
            Ok(observation) => observation,
            // Whatever was missed of a call's words comes when the call runs.
            Err(RecvError::Lagged(_)) => continue,
            Err(RecvError::Closed) => return,
        };
        match observation {
            Observation::State { agent, state } => {
                writing.clear();
                let record = harness.upgrade().and_then(|harness| harness.agent(&agent).ok());
                let state = match state {
                    AgentState::Idle => "idle",
                    AgentState::Running => "running",
                    AgentState::Failed => "failed",
                };
                bridge.event("state", json!({"state": state, "error": record.and_then(|record| record.error)}));
            }
            Observation::Item { entry, .. } => {
                last = entry.seq;
                if matches!(entry.item, Item::Compaction { .. }) {
                    let _ = desk.seen.lock().await.clear();
                    let _ = fill.lock().unwrap().clear();
                }
                let shown = shown.lock().unwrap().entry(&entry);
                if let Some(entry) = shown {
                    bridge.event("entry", json!({"entry": entry}));
                }
            }
            // It comes before what the call answered, so it counts everything up to `last`.
            Observation::Usage { agent, usage } => {
                let mut fill = fill.lock().unwrap();
                let _ = fill.add(&agent, last, usage.input);
                if let Some(record) = harness.upgrade().and_then(|harness| harness.agent(&agent).ok()) {
                    bridge.event("context", json!({"context": fullness(&record, fill.points(&agent))}));
                }
            }
            Observation::TextDelta { text, .. } => bridge.event("says", json!({"text": text})),
            Observation::ToolArgumentsDelta { call_id, name, delta, .. } if tools::writes(&name) => {
                for piece in writing.entry(call_id.clone()).or_default().push(&delta) {
                    bridge.event(
                        "writes",
                        json!({"call": call_id, "tool": name, "field": piece.field, "text": piece.text, "done": piece.done}),
                    );
                }
            }
            Observation::Provider { event: ProviderEvent::Retry { .. }, .. } => {
                writing.clear();
                bridge.event("retry", json!({}));
            }
            Observation::Held { hold, .. } => {
                bridge.event("held", json!({"held": held(hold)}));
            }
            _ => {}
        }
    }
}
