//! WritingExperimentProject's agent, run by the Obsidian plugin and spoken to over stdin and
//! stdout (see `bridge`). It keeps the agent, its conversation and the logins; the notes stay
//! the plugin's, which the agent's tools ask for them (see `tools`).

mod aside;
mod bridge;
mod btw;
mod fill;
mod message;
mod seen;
mod shown;
mod stream;
mod summary;
mod tools;
mod writer;

use anyhow::{Context, Result, anyhow, bail};
use bridge::Bridge;
use erisagentauth::{Accounts, App, Event, claude, openai};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, BufReader};
use writer::Writer;

const NAME: &str = "WritingExperimentProject";

/// Where the vault's agent is kept: outside the vault, so its logins are never synced with it.
fn data_folder(vault: &Path) -> Result<PathBuf> {
    let root = match std::env::var_os("WEP_DATA") {
        Some(root) => PathBuf::from(root),
        None => {
            let home = PathBuf::from(std::env::var_os("HOME").context("HOME is not set")?);
            let data = if cfg!(target_os = "macos") { "Library/Application Support" } else { ".local/share" };
            home.join(data).join(NAME)
        }
    };
    let digest = format!("{:x}", Sha256::digest(vault.as_os_str().as_encoded_bytes()));
    let name = vault.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    Ok(root.join(format!("{name}-{}", &digest[..12])))
}

/// A server's address, or the stand-in tests name.
fn endpoint(variable: &str, default: &str) -> String {
    std::env::var(variable).unwrap_or_else(|_| default.into())
}

#[tokio::main]
async fn main() -> Result<()> {
    let vault = match (std::env::args().nth(1).as_deref(), std::env::args().nth(2)) {
        (Some("--vault"), Some(vault)) => PathBuf::from(vault),
        _ => bail!("usage: writing-experiment-agent --vault <the vault's folder>"),
    };
    let dir = data_folder(&vault)?;
    std::fs::create_dir_all(&dir).with_context(|| format!("making {}", dir.display()))?;
    let bridge = Bridge::default();
    let accounts = Accounts::load_from(
        &dir.join("accounts"),
        App { name: NAME, originator: "writingexperimentproject" },
        &endpoint("WEP_OPENAI_AUTH", openai::AUTH),
        &endpoint("WEP_ANTHROPIC_API", claude::API),
        &endpoint("WEP_CLAUDE_AUTH", claude::AUTH),
    )?;
    let mut events = accounts.subscribe();
    let announce = bridge.clone();
    tokio::spawn(async move {
        while let Ok(event) = events.recv().await {
            match event {
                Event::Account(account) => announce.event("account", json!({"account": account})),
                Event::LoginCompleted { ok, error, .. } => announce.event("login", json!({"ok": ok, "error": error})),
            }
        }
    });
    let writer =
        Writer::open(dir, accounts.clone(), endpoint("WEP_CODEX_API", openai::CODEX_API), bridge.clone()).await?;

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
        if message.get("answer").is_some() {
            bridge.answer(message);
            continue;
        }
        let Some(id) = message["id"].as_u64() else { continue };
        let (writer, accounts, bridge) = (writer.clone(), accounts.clone(), bridge.clone());
        tokio::spawn(async move {
            let result = handle(&writer, &accounts, &message).await;
            bridge.reply(id, result);
        });
    }
    // Obsidian closed the vault.
    writer.close().await;
    accounts.shutdown().await;
    Ok(())
}

fn field<T: DeserializeOwned>(message: &Value, key: &str) -> Result<T> {
    serde_json::from_value(message[key].clone()).with_context(|| format!("a malformed {key}"))
}

async fn handle(writer: &Arc<Writer>, accounts: &Accounts, message: &Value) -> Result<Value> {
    let text = |key: &str| message[key].as_str().ok_or_else(|| anyhow!("missing {key}"));
    match text("command")? {
        "conversation" => writer.conversation(),
        "prompt" => writer.prompt().await,
        "send" => {
            writer.send(field(message, "parts")?).await?;
            Ok(Value::Null)
        }
        "stop" => writer.stop().map(|()| Value::Null),
        "clear" => writer.clear().await.map(|()| Value::Null),
        "draft" => writer.draft().await,
        "discuss" => writer.discuss(text("text")?, text("summary")?).await.map(|()| Value::Null),
        "stop-draft" => {
            writer.stop_draft();
            Ok(Value::Null)
        }
        "drop-draft" => {
            writer.drop_draft().await;
            Ok(Value::Null)
        }
        "aside" => writer.ask_aside(field(message, "parts")?).await.map(|()| Value::Null),
        "stop-aside" => {
            writer.stop_aside();
            Ok(Value::Null)
        }
        "drop-aside" => {
            writer.drop_aside().await;
            Ok(Value::Null)
        }
        "fold-aside" => writer.fold_aside().await.map(|()| Value::Null),
        "compact" => writer.compact(text("summary")?).await.map(|()| Value::Null),
        "accounts" => Ok(json!(accounts.snapshots())),
        "models" => writer.models().await,
        "choose" => writer.choose(field(message, "choice")?).await,
        "login" => match text("method")? {
            "keychain" => Ok(json!(accounts.claude.import_keychain().await?)),
            "credentials-file" => Ok(json!(accounts.claude.bind(&claude::claude_code_credentials()?).await?)),
            method => Ok(json!(accounts.openai.login(method.parse()?).await?)),
        },
        "cancel-login" => {
            accounts.openai.cancel().await;
            Ok(Value::Null)
        }
        "logout" => {
            match text("provider")? {
                "openai" => accounts.openai.logout().await?,
                "anthropic" => accounts.claude.logout().await?,
                other => bail!("unknown account {other}"),
            }
            Ok(Value::Null)
        }
        other => bail!("unknown command {other}"),
    }
}
