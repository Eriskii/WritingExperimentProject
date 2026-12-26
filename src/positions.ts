/** Finding passages in a note, and keeping places in it while it changes. */
import { ChangeSet, type ChangeDesc } from '@codemirror/state'

export interface Change {
  from: number
  to: number
  insert: string
}

export interface Range {
  from: number
  to: number
}

export const changeSet = (change: Change | Change[], length: number): ChangeSet => ChangeSet.of(change, length)

export const applied = (text: string, { from, to, insert }: Change): string => text.slice(0, from) + insert + text.slice(to)

/** Where a range is after a change. Text added at either end stays outside it. */
export function mapRange({ from, to }: Range, changes: ChangeDesc): Range {
  const start = changes.mapPos(from, 1)
  return { from: start, to: Math.max(start, changes.mapPos(to, -1)) }
}

/** Characters models swap for one another, one for one, so places in the text stay the same. */
const alike: Record<string, string> = {
  '\u2018': "'",
  '\u2019': "'",
  '\u201c': '"',
  '\u201d': '"',
  '\u2013': '-',
  '\u2014': '-',
  '\u00a0': ' ',
}
const plain = (text: string): string => text.replace(/[\u2018\u2019\u201c\u201d\u2013\u2014\u00a0]/g, (c) => alike[c])

const count = (text: string, passage: string): number[] => {
  const found: number[] = []
  for (let at = text.indexOf(passage); at >= 0 && found.length < 2; at = text.indexOf(passage, at + 1)) found.push(at)
  return found
}

/** The one place a passage stands: word for word, or else with plain quotes and dashes for curly ones. */
export function findPassage(text: string, passage: string): Range | 'missing' | 'several' {
  if (!passage) return 'missing'
  let found = count(text, passage)
  if (!found.length) found = count(plain(text), plain(passage))
  if (!found.length) return 'missing'
  return found.length > 1 ? 'several' : { from: found[0], to: found[0] + passage.length }
}

export const lineAt = (text: string, position: number): number => text.slice(0, position).split('\n').length
