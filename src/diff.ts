/** Shows a change to a passage: what went struck through, what came tinted, and the words around them. */
import type { Diff } from './protocol'
import { changesBetween } from './revise'

/** How much of an unchanged stretch shows on each side of a change. */
const AROUND = 120

export function showDiff(parent: HTMLElement, { old, new: next }: Diff): void {
  const changes = changesBetween(old, next)
  const same = (from: number, to: number, first: boolean, last: boolean) => {
    const text = old.slice(from, to)
    const [head, tail] = [first ? 0 : AROUND, last ? 0 : AROUND]
    const long = text.length > head + tail + 20
    parent.append(long ? `${text.slice(0, head)} … ${tail ? text.slice(-tail) : ''}`.trim() + (tail ? '' : ' ') : text)
  }
  let at = 0
  for (const [index, { from, to, insert }] of changes.entries()) {
    same(at, from, index === 0, false)
    if (to > from) parent.createEl('del', { text: old.slice(from, to) })
    if (insert) parent.createEl('ins', { text: insert })
    at = to
  }
  same(at, old.length, false, true)
}
