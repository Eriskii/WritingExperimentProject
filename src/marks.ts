/** What the agent's work looks like in the text: new words that fade in, a line under what it is revising, and dots where it is about to write. */
import { StateEffect, StateField, type EditorState, type Extension, type Range } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view'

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
      const add: Range<Decoration>[] = []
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

/** The new words in a range that are still fading. */
export function freshIn(state: EditorState, from: number, to: number): Fresh[] {
  const found: Fresh[] = []
  state.field(field, false)?.between(from, to, (start, end, { spec }) => {
    if (spec.id) found.push({ from: Math.max(from, start), to: Math.min(to, end), id: spec.id, born: spec.born })
  })
  return found
}
