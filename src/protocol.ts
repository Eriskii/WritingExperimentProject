/** What the plugin and its helper (agent/) say to each other, as `agent/src/bridge.rs` has it. */

/** Where a message was written. */
export interface Place {
  note: string
  line: number
  mark: string
  before: string
  after: string
}

/** One thing the writer asks; several can go together. A quote's text is what they say about it. */
export type Part =
  | { kind: 'command' | 'message'; text: string; place: Place | null }
  | { kind: 'quote'; text: string; passage: string; note: string; line: number | null }

/** The same, as the conversation has it. */
export interface Asked {
  kind: 'command' | 'message' | 'quote'
  text: string
  note?: string
  line?: number | null
  quote?: string
}

/** What a change put in place of what. */
export interface Diff {
  old: string
  new: string
}

/** What was said and done, as `agent/src/shown.rs` has it. `size` is about how many tokens of the context it takes. */
export type Entry = { seq: number; size: number } & (
  /** With `parts` when there was more than one thing, or a quote. */
  | { kind: 'command' | 'message'; text: string; note?: string; line?: number; parts?: Asked[] }
  | { kind: 'says' | 'thinks' | 'asks'; text: string; call?: string }
  | { kind: 'does'; text: string; note?: string | null; call?: string; change?: Diff }
  /** The summary that took the place of everything before it in the context. */
  | { kind: 'sums'; text: string }
  | { kind: 'result'; call: string; failed: boolean }
)

/** How full the agent's context is, in tokens. At `limit` the conversation is summed up. */
export interface Context {
  /** After which entry it held how many, counted at every model call since the conversation was last summed up. */
  points: [after: number, tokens: number][]
  limit: number
  /** About how many of them are its instructions. */
  instructions: number
}

export interface Account {
  providerId: 'openai' | 'anthropic'
  providerLabel: string
  status: 'signed-out' | 'login-pending' | 'connected' | 'error'
  email: string | null
  plan: string | null
  detail: string | null
}

export interface Choice {
  provider: string
  model: string
  effort: string | null
}

export interface Model {
  provider: string
  id: string
  name: string
  efforts: string[]
}

/** The next piece of a write or an edit the model is still making. */
export interface Writes {
  call: string
  tool: 'write' | 'edit'
  field: string
  text: string
  done: boolean
}

/** What is said beside the conversation, as it would be in it. */
export type TalkEvent = Extract<HelperEvent, { event: 'entry' | 'says' | 'retry' | 'held' }>

/** How the agent changes that summary: a passage of it, all of it, or not at all, to read it. */
export type SummaryChange = { old: unknown; new: unknown } | { text: unknown } | Record<string, never>

export type HelperEvent =
  /** About the summary being drafted. */
  | { event: 'draft'; of: TalkEvent }
  /** Asked on the side. */
  | { event: 'aside'; of: TalkEvent }
  | { event: 'state'; state: 'idle' | 'running' | 'failed'; error: string | null }
  | { event: 'entry'; entry: Entry }
  | { event: 'context'; context: Context }
  | { event: 'says'; text: string }
  | ({ event: 'writes' } & Writes)
  | { event: 'retry' }
  | { event: 'held'; held: { until: number | null } | null }
  | { event: 'account'; account: Account }
  | { event: 'login'; ok: boolean; error: string | null }
  | { event: 'ended'; error: string }

/** All the agent is told before the conversation, in the order it is sent. */
export interface Prompt {
  pieces: { by: 'login' | 'plugin' | 'writer' | 'harness'; text: string }[]
  tools: { name: string; description: string; parameters: { properties: Record<string, { description: string }>; required: string[] } }[]
}

/** What the helper asks of the notes, for the agent's tools and its prompt. */
export type Question =
  | { texts: string[] }
  /** The writer's standing instructions. */
  | { prompt: true }
  | { summary: SummaryChange }
  | { read: { note: string } }
  | { list: { folder?: string | null } }
  | { search: { query: string; folder?: string | null } }
  | { call: string; write: { to?: unknown; text?: unknown } }
  | { call: string; edit: { note?: unknown; old?: unknown; new?: unknown } }
  | { call: string; move: { from?: unknown; to?: unknown } }
  | { tabs: true }
  | { open: { note: string; where?: unknown; at_line?: unknown } }
  | { close: { which: string } }
