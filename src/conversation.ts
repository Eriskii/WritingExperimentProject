/** The conversation with the agent: what was said and done, and how much of the context it fills. */
import type { Context, Diff, Entry, HelperEvent } from './protocol'

export type Shown = Entry & { failed?: boolean; reverted?: boolean }

/** A change to a note, among what was said and done. */
export type Edit = Shown & { kind: 'does'; change: Diff; call: string }

export type Update = { kind: 'entry'; entry: Shown } | { kind: 'changed' } | { kind: 'reset' } | { kind: 'status' }

/** What a stretch of the context is: its instructions, what the two said, or what the agent thought, read or wrote. */
export type Kind = 'base' | 'talk' | 'thinking' | 'reading' | 'writing'

export interface Stretch {
  kind: Kind
  from: number
  to: number
  tokens: number
  /** What was read or written in it. */
  did: string[]
}

/** The context as a line, from 0 to 1: what each stretch of it is, and where on it each change to a note was made. */
export interface Line {
  /** The line stands for the whole context, and not only the first part of it. */
  whole: boolean
  end: number
  stretches: Stretch[]
  edits: { edit: Edit; at: number }[]
}

/** How many tokens the line stands for at first. It takes in twice as many whenever it is full, up to the whole context. */
const FIRST = 40_000

/** The room an entry takes, in tokens from the top of the context. The first has no entry: the instructions. */
interface Room {
  entry: Shown | null
  from: number
  to: number
}

const kindOf = (entry: Shown | null): Kind => {
  switch (entry?.kind) {
    case 'thinks':
      return 'thinking'
    case 'does':
      return entry.change ? 'writing' : 'reading'
    case undefined:
    case 'sums':
      return 'base'
    default:
      return 'talk'
  }
}

const isEdit = (entry: Shown): entry is Edit => entry.kind === 'does' && Boolean(entry.change && entry.call) && !entry.failed

export class Conversation {
  entries: Shown[] = []
  /** What the agent is saying, until it has said it. */
  saying = ''
  running = false
  held: { until: number | null } | null = null
  error: string | null = null
  context: Context | null = null
  private listeners = new Set<(update: Update) => void>()

  on(listener: (update: Update) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private tell(update: Update): void {
    for (const listener of this.listeners) listener(update)
  }

  load(entries: Entry[], running: boolean, context: Context | null): void {
    this.entries = []
    this.saying = ''
    this.running = running
    this.held = this.error = null
    this.context = context
    for (const entry of entries) this.add(entry)
    this.tell({ kind: 'reset' })
  }

  /** Whether the last thing said is a question of the agent's. */
  get asked(): boolean {
    return this.entries.findLast((entry) => entry.kind === 'asks' || this.asks(entry))?.kind === 'asks'
  }

  private asks = (entry: Shown): entry is Shown & { kind: 'command' | 'message' } => entry.kind === 'command' || entry.kind === 'message'

  /** What the writer asked for that led to an entry. */
  askedFor(entry: Shown): string | null {
    const before = this.entries.slice(0, this.entries.indexOf(entry)).findLast(this.asks)
    return before?.text ?? null
  }

  fail(error: string): void {
    this.error = error
    this.tell({ kind: 'status' })
  }

  /** These calls' changes were taken back. */
  revert(calls: string[]): void {
    for (const entry of this.entries) if ('call' in entry && entry.call && calls.includes(entry.call)) entry.reverted = true
    this.tell({ kind: 'changed' })
  }

  private add(entry: Entry): Update | null {
    if (entry.kind !== 'result') {
      this.entries.push(entry)
      return { kind: 'entry', entry }
    }
    // A result shows on its call: whether it failed, and the room it takes.
    const call = this.entries.findLast((shown) => 'call' in shown && shown.call === entry.call)
    if (!call) return null
    call.size += entry.size
    if (entry.failed) call.failed = true
    return { kind: 'changed' }
  }

  // The context

  /**
   * Where in the context each entry is, since the conversation was last summed up. The tokens
   * between two counts are real, and what came between them shares those by its estimated size.
   */
  private rooms(): Room[] {
    const start = Math.max(0, this.entries.findLastIndex((entry) => entry.kind === 'sums'))
    const entries = this.entries.slice(start)
    if (!entries.length || !this.context) return []
    const points = this.context.points.filter(([after]) => after >= entries[0].seq)
    let rooms: Room[] = []
    let waiting: { entry: Shown | null; size: number }[] = [{ entry: null, size: this.context.instructions }]
    let [at, estimated] = [0, 0]
    const place = (share: number) => {
      for (const { entry, size } of waiting) {
        rooms.push({ entry, from: at, to: (at += size * share) })
        estimated += size
      }
      waiting = []
    }
    // What has not been counted yet goes by how the estimates did so far.
    const usual = () => (at && estimated ? Math.min(4, Math.max(0.25, at / estimated)) : 1)
    const count = (tokens: number) => {
      const size = waiting.reduce((sum, { size }) => sum + size, 0)
      if (size && tokens > at) return place((tokens - at) / size)
      // Fewer than before: the provider dropped something, such as old reasoning.
      place(usual())
      const scale = at ? tokens / at : 1
      rooms = rooms.map(({ entry, from, to }) => ({ entry, from: from * scale, to: to * scale }))
      at *= scale
    }
    for (const entry of entries) {
      while (points.length && points[0][0] < entry.seq) count(points.shift()![1])
      waiting.push({ entry, size: entry.size })
    }
    for (const [, tokens] of points) count(tokens)
    place(usual())
    return rooms
  }

  get tokens(): number {
    return Math.round(this.rooms().at(-1)?.to ?? 0)
  }

  get line(): Line {
    const rooms = this.rooms()
    const limit = this.context?.limit ?? 0
    let length = FIRST
    while (length < (rooms.at(-1)?.to ?? 0) && length < limit) length *= 2
    length = Math.min(length, limit)
    const line: Line = { whole: length === limit, end: 0, stretches: [], edits: [] }
    const part = (tokens: number) => Math.min(1, tokens / length)
    for (const { entry, from, to } of rooms) {
      const kind = kindOf(entry)
      let stretch = line.stretches.at(-1)
      if (stretch?.kind !== kind) line.stretches.push((stretch = { kind, from: part(from), to: 0, tokens: 0, did: [] }))
      stretch.to = line.end = part(to)
      stretch.tokens += to - from
      if (entry?.kind === 'does') stretch.did.push(entry.text)
      if (entry && isEdit(entry)) line.edits.push({ edit: entry, at: line.end })
    }
    return line
  }

  take(event: HelperEvent): void {
    switch (event.event) {
      case 'entry': {
        if (event.entry.kind === 'says') this.saying = ''
        const update = this.add(event.entry)
        if (update) this.tell(update)
        return
      }
      case 'context':
        this.context = event.context
        this.tell({ kind: 'changed' })
        return
      case 'says':
        this.saying += event.text
        break
      case 'retry':
        this.saying = ''
        break
      case 'held':
        this.held = event.held
        break
      case 'state':
        this.running = event.state === 'running'
        this.saying = ''
        this.held = null
        this.error = event.state === 'failed' ? (event.error ?? 'The agent failed.') : this.running ? null : this.error
        break
      case 'ended':
        this.running = false
        this.saying = ''
        this.held = null
        this.error = event.error
        break
      default:
        return
    }
    this.tell({ kind: 'status' })
  }
}

/** A talk beside the conversation. Each thing said in it is one call, which lasts until it is answered. */
export class SideTalk extends Conversation {
  private said = 0

  /**
   * Says something. What fails was never said, and gives false. Something said while the agent is
   * still answering stops that, and is answered instead.
   */
  async say(call: () => Promise<unknown>): Promise<boolean> {
    const turn = ++this.said
    const before = [...this.entries]
    this.take({ event: 'state', state: 'running', error: null })
    try {
      await call()
      if (turn === this.said) this.take({ event: 'state', state: 'idle', error: null })
      return true
    } catch (error) {
      this.load(before, false, null)
      this.fail(error instanceof Error ? error.message : String(error))
      return false
    }
  }
}
