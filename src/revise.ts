/** Revising a passage as a person would: words that stay are left where they are. */
import { presentableDiff } from '@codemirror/merge'
import type { Change } from './positions'

/** How far ahead in the old text a new sentence looks for the one it comes from. */
const AHEAD = 6
/** Diffing a long passage settles for a rougher answer after this many milliseconds. */
const TIMEOUT = 50

const inWord = (text: string, at: number): boolean => at > 0 && at < text.length && /[\p{L}\p{N}]{2}/u.test(text.slice(at - 1, at + 1))

const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []

/** The changes that turn one text into another, in whole words. */
export function changesBetween(before: string, after: string): Change[] {
  const changes: { from: number; to: number; start: number; end: number }[] = []
  for (const { fromA, toA, fromB, toB } of presentableDiff(before, after, { timeout: TIMEOUT })) {
    const change = { from: fromA, to: toA, start: fromB, end: toB }
    // The text on either side of a change is the same in both, so both widen alike.
    while (inWord(before, change.from) || inWord(after, change.start)) {
      change.from--
      change.start--
    }
    while (inWord(before, change.to) || inWord(after, change.end)) {
      change.to++
      change.end++
    }
    const last = changes.at(-1)
    // A word alone between two rewrites is the same by chance.
    const size = ({ from, to, start, end }: typeof change) => Math.max(words(before.slice(from, to)).length, words(after.slice(start, end)).length)
    const chance = last && size(last) + size(change) >= 6 && words(before.slice(last.to, change.from)).length === 1
    if (last && (chance || change.from <= last.to)) Object.assign(last, { to: Math.max(last.to, change.to), end: Math.max(last.end, change.end) })
    else changes.push(change)
  }
  return changes.map(({ from, to, start, end }) => ({ from, to, insert: after.slice(start, end) }))
}

const splitter = new Intl.Segmenter(undefined, { granularity: 'sentence' })

/** A text's sentences, each with the space after it. */
function sentences(text: string): string[] {
  const found: string[] = []
  for (const { segment } of splitter.segment(text)) {
    if (segment.trim() || !found.length) found.push(segment)
    else found[found.length - 1] += segment
  }
  return found
}

/** Whether one sentence is a version of the other: they share at least half their words. */
function alike(a: string, b: string): boolean {
  const [left, right] = [words(a), words(b)]
  if (!left.length || !right.length) return a.trim() === b.trim()
  const total = left.length + right.length
  let shared = 0
  for (const word of left) {
    const at = right.indexOf(word)
    if (at < 0) continue
    right.splice(at, 1)
    shared++
  }
  return (2 * shared) / total >= 0.5
}

/** One step of a revision: so many characters at the start of the old text give way to these. */
export interface Step {
  old: number
  text: string
}

/**
 * How far a revision has got while its new text is still being written: each finished sentence
 * takes the place of the old one it comes from, and a new one goes in between. A sentence like
 * none of those coming up waits for the next, which tells an added sentence from a rewritten one.
 */
export function steps(old: string, written: string): Step[] {
  const rest = sentences(old)
  const done: Step[] = []
  let held: string | null = null
  for (const sentence of sentences(written).slice(0, -1)) {
    const like = rest.slice(0, AHEAD).findIndex((other) => alike(other, sentence))
    if (like < 0) {
      if (held !== null) done.push({ old: rest.shift()?.length ?? 0, text: held })
      held = sentence
      continue
    }
    const passed = rest.splice(0, like).join('')
    if (held !== null || passed) done.push({ old: passed.length, text: held ?? '' })
    done.push({ old: rest.shift()!.length, text: sentence })
    held = null
  }
  return done
}
