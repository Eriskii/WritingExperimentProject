/**
 * What the writer has asked for but not sent yet: `!~commands!!`, and passages they quoted. All of
 * it goes with the next thing they do send. It outlives Obsidian, so each thing remembers what
 * stood around it, to find its place again.
 */
import { invertedEffects, isolateHistory } from '@codemirror/commands'
import { StateEffect, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { Component, setIcon, setTooltip } from 'obsidian'
import type { Desk } from './desk'
import { findPassage, type Range } from './positions'

/** What is kept of the queue between runs. */
export interface Kept extends Range {
  note: string
  /** The command, or what the writer says about the quote. */
  text: string
  /** The passage, as it is now. */
  quote?: string
  before: string
  after: string
}

export interface Item extends Kept {
  id: number
}

/** How much of the text around it a place is found again by. */
const AROUND = 60

/** A command was taken out of its note and queued; undoing that brings it back and unqueues it. */
const queued = StateEffect.define<{ id: number; text: string; at: number }>({ map: (value, changes) => ({ ...value, at: changes.mapPos(value.at) }) })
const unqueued = StateEffect.define<{ id: number; text: string; at: number }>({ map: (value, changes) => ({ ...value, at: changes.mapPos(value.at) }) })

/** Where something is in a note that may have changed since. */
function locate({ from, to, quote, before, after }: Kept, text: string): Range {
  if (quote !== undefined) {
    if (text.slice(from, to) === quote) return { from, to }
    const found = findPassage(text, quote)
    // It is not there any more, but it can still be quoted.
    return typeof found === 'string' ? { from: 0, to: 0 } : found
  }
  if (text.slice(0, from).endsWith(before) && text.slice(from).startsWith(after)) return { from, to: from }
  const whole = text.indexOf(before + after)
  const start = before ? text.lastIndexOf(before) : -1
  const end = after ? text.indexOf(after) : -1
  const at = whole >= 0 ? whole + before.length : start >= 0 ? start + before.length : end >= 0 ? end : Math.min(from, text.length)
  return { from: at, to: at }
}

export class Queue {
  private list: Item[] = []
  private last = 0
  private listeners = new Set<() => void>()

  constructor(
    private readonly desk: Desk,
    /** Keeps it for the next run. */
    private readonly keep: (items: Kept[]) => void,
  ) {}

  get items(): readonly Item[] {
    return this.list
  }

  on(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed(): void {
    this.save()
    for (const listener of this.listeners) listener()
  }

  private save(): void {
    this.keep(this.list.map(({ id: _, ...kept }) => kept))
  }

  /** Finds again what was queued when Obsidian closed. */
  async load(kept: Kept[]): Promise<void> {
    for (const one of kept) {
      const text = await this.desk.raw(one.note)
      this.put({ ...one, ...(text === null ? { from: 0, to: 0 } : locate(one, text)), id: ++this.last })
    }
    if (kept.length) this.changed()
  }

  private put(item: Item): void {
    this.desk.hold(item)
    this.list.push(item)
  }

  /** Queues a passage, for the writer to say something about. */
  quote(note: string, range: Range, text: string): Item {
    const item = { id: ++this.last, note, ...range, text: '', quote: '', before: '', after: '' }
    this.look(item, text)
    this.put(item)
    this.changed()
    return item
  }

  /** Takes a command out of its note and queues it, as one step to undo. */
  command(view: EditorView, { from, to, text }: Range & { text: string }): void {
    view.dispatch({ changes: { from, to }, effects: queued.of({ id: ++this.last, text, at: from }), annotations: isolateHistory.of('full') })
  }

  remove(id: number): void {
    const item = this.list.find((item) => item.id === id)
    if (!item) return
    this.list.splice(this.list.indexOf(item), 1)
    this.desk.release(item)
    this.changed()
  }

  write(id: number, text: string): void {
    const item = this.list.find((item) => item.id === id)
    if (!item) return
    item.text = text
    this.changed()
  }

  /** Takes everything out to be sent, or only some of it. Until that is settled it is neither here nor lost. */
  take(which: (item: Item) => boolean = () => true): Item[] {
    const items = this.list.filter(which)
    this.list = this.list.filter((item) => !items.includes(item))
    for (const listener of this.listeners) listener()
    return items
  }

  /** It was sent, or else it goes back to where it was. */
  settle(items: Item[], sent: boolean): void {
    if (sent) for (const item of items) this.desk.release(item)
    else this.list = [...items, ...this.list].sort((a, b) => a.id - b.id)
    this.changed()
  }

  /** Remembers what stands in and around a place now. */
  private look(item: Item, text: string): void {
    const { from, to } = item
    item.before = text.slice(Math.max(0, from - AROUND), from)
    item.after = text.slice(to, to + AROUND)
    if (item.quote !== undefined) item.quote = text.slice(from, to) || item.quote
  }

  /** Follows what the writer does in an open note, once the desk has moved the places in it. */
  readonly follows = (noteOf: (view: EditorView) => string | null): Extension => [
    invertedEffects.of(({ effects }) =>
      effects.flatMap((effect) => (effect.is(queued) ? [unqueued.of(effect.value)] : effect.is(unqueued) ? [queued.of(effect.value)] : [])),
    ),
    EditorView.updateListener.of(({ view, state, docChanged, transactions }) => {
      if (!docChanged) return
      const note = noteOf(view)
      if (!note) return
      const text = () => state.doc.toString()
      for (const effect of transactions.flatMap(({ effects }) => effects)) {
        if (effect.is(unqueued)) this.remove(effect.value.id)
        if (!effect.is(queued) || this.list.some(({ id }) => id === effect.value.id)) continue
        const { id, text: words, at } = effect.value
        const item = { id, note, from: at, to: at, text: words, before: '', after: '' }
        this.look(item, text())
        this.put(item)
        this.changed()
      }
      const here = this.list.filter((item) => item.note === note)
      if (!here.length) return
      const now = text()
      for (const item of here) this.look(item, now)
      this.save()
    }),
  ]
}

/** What the writer can do with the queue where the messages are. */
export interface Queuing {
  queue: Queue
  /** Shows where something queued is. */
  showQueued(item: Item): Promise<void>
  /** Goes back to the note something is queued in. */
  leaveQueued(item: Item): void
}

export const isQuote = (item: Item): boolean => item.quote !== undefined
/** What can be sent: a quote, or a command that still says something. */
const ready = (item: Item): boolean => isQuote(item) || Boolean(item.text.trim())
export const waiting = (queue: Queue, which = (_item: Item) => true): number => queue.items.filter((item) => which(item) && ready(item)).length

export class QueueView extends Component {
  private readonly list: HTMLElement
  private readonly button: HTMLElement

  constructor(
    private readonly el: HTMLElement,
    private readonly queuing: Queuing,
    private readonly send: () => void,
    /** What of it is shown, and sent. */
    private readonly only?: (item: Item) => boolean,
  ) {
    super()
    this.list = el.createDiv({ cls: 'wep-queue-list' })
    this.button = el.createEl('button', { cls: 'mod-cta wep-queue-send' })
  }

  override onload(): void {
    this.registerDomEvent(this.button, 'click', this.send)
    this.register(this.queuing.queue.on(() => this.draw()))
    this.draw()
  }

  focus(id: number): void {
    this.list.querySelector<HTMLElement>(`[data-queued="${id}"] textarea`)?.focus({ preventScroll: true })
  }

  private draw(): void {
    const { queue } = this.queuing
    const rows = new Map([...this.list.children].map((row) => [(row as HTMLElement).dataset.queued, row as HTMLElement]))
    const items = queue.items.filter(this.only ?? (() => true))
    for (const [index, item] of items.entries()) {
      const row = rows.get(String(item.id)) ?? this.row(item)
      rows.delete(String(item.id))
      // Moved only when it has to be, since that takes the cursor out of it.
      if (this.list.children[index] !== row) this.list.insertBefore(row, this.list.children[index] ?? null)
      const place = row.find('.wep-queued-place')
      const shown = item.quote ?? `in ${item.note.replace(/\.md$/, '')}`
      if (place.textContent !== shown) place.setText(shown)
      const input = row.querySelector('textarea')!
      if (input.value !== item.text) input.value = item.text
      fit(input)
    }
    for (const gone of rows.values()) gone.remove()
    this.el.toggleClass('is-empty', !items.length)
    const count = waiting(queue, this.only)
    this.button.setText(count > 1 ? `Send all ${count}` : 'Send')
    this.button.toggleAttribute('disabled', !count)
  }

  private row(item: Item): HTMLElement {
    const { queue } = this.queuing
    const quoted = isQuote(item)
    const row = createDiv({ cls: `wep-queued ${quoted ? 'is-quote' : 'is-command'}` })
    row.dataset.queued = String(item.id)
    const place = row.createEl('button', { cls: 'wep-link wep-queued-place' })
    setTooltip(place, 'Show in note')
    place.addEventListener('click', () => void this.queuing.showQueued(item))
    const input = row.createEl('textarea', { attr: { rows: 1, 'aria-label': quoted ? 'About this passage' : 'Command' } })
    if (quoted) input.placeholder = 'Say something about it'
    input.addEventListener('input', () => queue.write(item.id, input.value))
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
      event.preventDefault()
      this.queuing.leaveQueued(item)
    })
    const drop = row.createEl('button', { cls: 'clickable-icon wep-queued-drop' })
    setIcon(drop, 'x')
    setTooltip(drop, 'Take out of the queue')
    drop.addEventListener('click', () => queue.remove(item.id))
    return row
  }
}

/** Makes a box as tall as what is in it. */
export function fit(input: HTMLTextAreaElement): void {
  input.style.height = 'auto'
  input.style.height = `${input.scrollHeight + 2}px`
}
