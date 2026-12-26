/** A data folder for the helper with a ChatGPT login already in it. */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

export const PROGRAM = join(import.meta.dirname, '../agent/target/debug/writing-experiment-agent')

export function dataFolder(vault: string): string {
  if (!existsSync(PROGRAM)) throw new Error('Build the helper first: cargo build --manifest-path agent/Cargo.toml')
  const data = mkdtempSync(join(tmpdir(), 'wep-'))
  const accounts = join(data, `${basename(vault)}-${createHash('sha256').update(vault).digest('hex').slice(0, 12)}`, 'accounts')
  mkdirSync(accounts, { recursive: true })
  const credential = { access: 'test-access', refresh: 'test-refresh', expires: Date.now() + 1e9, accountId: 'test-account' }
  writeFileSync(join(accounts, 'chatgpt.json'), JSON.stringify({ version: 1, credential }))
  return data
}

/** The helper's servers, all at one stand-in. */
export const servers = (data: string, url: string): Record<string, string> => ({
  WEP_DATA: data,
  WEP_CODEX_API: url,
  WEP_OPENAI_AUTH: url,
  WEP_ANTHROPIC_API: url,
  WEP_CLAUDE_AUTH: url,
})
