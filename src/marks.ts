/** What the agent's work looks like in the text: new words that fade in, a line under what it is revising, and dots where it is about to write. */
import { StateEffect, StateField, type EditorState, type Extension, type Range as Ranged } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view'
import { setTooltip } from 'obsidian'
import { mapRange, type Range } from './positions'

/** How long new words stay marked; styles.css fades them over the same time. */
export const FRESH_MS = 3000

/** New words, and when they were written. */
export interface Fresh {
  from: number
  to: number
  id: number
  born: number
}

export const showFresh = StateEffect.define<Fresh>()
export const dropFresh = StateEffect.define<number>()
export const showWaiting = StateEffect.define<{ mark: string; at: number }>()
export const dropWaiting = StateEffect.define<string | null>()
/** The text a call is still revising; empty once it is done. */
export const showRevising = StateEffect.define<{ call: string; from: number; to: number }>()

/** What is queued in a note: where a command stood, or a passage that is quoted. It replaces what was shown before. */
export const showQueued = StateEffect.define<Queued[]>({ map: (queued, changes) => queued.map((one) => ({ ...one, ...mapRange(one, changes) })) })

export interface Queued extends Range {
  id: number
  text: string
  /** The writer clicked it. */
  open: () => void
}

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧']

export function dots(parent: HTMLElement): HTMLElement {
  const span = parent.ownerDocument.createElement('span')
  span.className = 'wep-dots'
  let frame = 0
  const tick = () => {
    span.textContent = FRAMES[frame++ % FRAMES.length]
    // Ends by itself once it is taken out of the page.
    if (frame === 1 || span.isConnected) window.setTimeout(tick, 100)
  }
  tick()
  return span
}

class Waiting extends WidgetType {
  constructor(readonly mark: string) {
    super()
  }
  override eq(other: Waiting): boolean {
    return other.mark === this.mark
  }
  toDOM(view: EditorView): HTMLElement {
    return dots(view.dom)
  }
}

/** Where a queued command stood. */
class Later extends WidgetType {
  constructor(private readonly queued: Queued) {
    super()
  }
  override eq(other: Later): boolean {
    return other.queued.id === this.queued.id && other.queued.text === this.queued.text
  }
  toDOM(view: EditorView): HTMLElement {
    const button = view.dom.ownerDocument.createElement('button')
    button.className = 'wep-later'
    setTooltip(button, this.queued.text)
    button.addEventListener('click', this.queued.open)
    return button
  }
}

const queuedMark = (queued: Queued): Decoration =>
  queued.from < queued.to
    ? Decoration.mark({ class: 'wep-quoted', queued })
    : Decoration.widget({ widget: new Later(queued), side: 1, queued })

/** New words, as far into their fade as they are old. */
const freshMark = ({ id, born }: Fresh) =>
  Decoration.mark({ class: 'wep-fresh', attributes: { style: `animation-delay: ${Math.min(0, born - Date.now())}ms` }, id, born })

const field = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(shown, transaction) {
    let next = shown.map(transaction.changes)
    const without = (drop: (spec: Record<string, unknown>) => boolean) => {
      next = next.update({ filter: (_from, _to, value) => !drop(value.spec) })
    }
    for (const effect of transaction.effects) {
      const add: Ranged<Decoration>[] = []
      if (effect.is(showFresh)) {
        const { from, to } = effect.value
        if (from < to) add.push(freshMark(effect.value).range(from, to))
      } else if (effect.is(showWaiting)) {
        const { mark, at } = effect.value
        add.push(Decoration.widget({ widget: new Waiting(mark), side: 1, mark }).range(at))
      } else if (effect.is(showRevising)) {
        const { call, from, to } = effect.value
        without((spec) => spec.call === call)
        if (from < to) add.push(Decoration.mark({ class: 'wep-revising', call }).range(from, to))
      } else if (effect.is(showQueued)) {
        without((spec) => Boolean(spec.queued))
        for (const queued of effect.value) add.push(queuedMark(queued).range(queued.from, queued.to))
      } else if (effect.is(dropFresh)) {
        without((spec) => spec.id === effect.value)
      } else if (effect.is(dropWaiting)) {
        without((spec) => Boolean(spec.mark) && (effect.value === null || spec.mark === effect.value))
      }
      if (add.length) next = next.update({ add, sort: true })
    }
    return next
  },
  provide: (self) => EditorView.decorations.from(self),
})

export const marks: Extension = field

let last = 0

/** Marks a range as new with the transaction this effect goes on, and unmarks it once it has faded. */
export function freshen(view: EditorView, from: number, to: number): StateEffect<unknown> {
  const id = ++last
  window.setTimeout(() => {
    if (view.dom.isConnected) view.dispatch({ effects: dropFresh.of(id) })
  }, FRESH_MS)
  return showFresh.of({ from, to, id, born: Date.now() })
}

/** What of the queue shows in a note, and where. */
export function queuedIn(state: EditorState): (Range & { id: number; text: string })[] {
  const found: (Range & { id: number; text: string })[] = []
  state.field(field, false)?.between(0, state.doc.length, (from, to, { spec }) => {
    if (spec.queued) found.push({ from, to, id: spec.queued.id, text: spec.queued.text })
  })
  return found
}

/** The new words in a range that are still fading. */
export function freshIn(state: EditorState, from: number, to: number): Fresh[] {
  const found: Fresh[] = []
  state.field(field, false)?.between(from, to, (start, end, { spec }) => {
    if (spec.id) found.push({ from: Math.max(from, start), to: Math.min(to, end), id: spec.id, born: spec.born })
  })
  return found
}
