import { expect, it } from 'vitest'
import { Conversation } from '../src/conversation'
import type { Entry } from '../src/protocol'
import { spread } from '../src/rail'

it('puts dots where they belong, and only just apart', () => {
  expect(spread([], 400)).toEqual({ tops: [], gap: 8 })
  expect(spread([0.25, 0.5, 0.75], 400).tops).toEqual([100, 200, 300])
  // Too close together, they move apart around where they belong, and no others do.
  expect(spread([0.25, 0.5, 0.5, 0.5, 0.75], 400).tops).toEqual([100, 192, 200, 208, 300])
  // At the ends they stay on the line.
  expect(spread([0, 0, 0.5, 1, 1], 400).tops).toEqual([4, 12, 200, 388, 396])
  const many = spread(Array.from({ length: 101 }, () => 0.5), 208)
  expect([many.gap, many.tops[0], many.tops[100]]).toEqual([2, 4, 204])
})

const does = (seq: number, size: number, call: string, change = true): Entry => ({
  seq, size, call, kind: 'does', text: 'Edited', note: 'a.md', ...(change && { change: { old: 'a', new: 'b' } }),
})

const context = (...points: [number, number][]) => ({ points, limit: 10_000, instructions: 1000 })
const stretches = ({ line }: Conversation) => line.stretches.map(({ kind, from, to }) => [kind, Math.round(from * 1000) / 10, Math.round(to * 1000) / 10])
const go: Entry = { seq: 1, size: 100, kind: 'command', text: 'go' }

it('makes every stretch as long as the room it really takes', () => {
  const conversation = new Conversation()
  // The first call was given 2000 tokens, so what was estimated at 1100 is 2000.
  const thought: Entry = { seq: 2, size: 300, kind: 'thinks', text: '' }
  conversation.load([go, thought, does(3, 100, 'a', false)], true, context([1, 2000]))
  conversation.take({ event: 'entry', entry: { seq: 4, size: 1600, kind: 'result', call: 'a', failed: false } })
  // The next call was given 6000: thinking and reading share the 4000 between.
  conversation.take({ event: 'context', context: context([1, 2000], [4, 6000]) })
  expect(stretches(conversation)).toEqual([
    ['base', 0, 18.2],
    ['talk', 18.2, 20],
    ['thinking', 20, 26],
    ['reading', 26, 60],
  ])
  expect(conversation.line.stretches[3]).toMatchObject({ tokens: 3400, did: ['Edited'] })
  // A change ends where its dot is. Until it is counted, it goes by how the estimates did so far.
  conversation.take({ event: 'entry', entry: does(5, 500, 'b') })
  expect(conversation.line.edits[0].at).toBe(conversation.line.end)
  expect(conversation.tokens).toBe(Math.round(6000 + 500 * (6000 / 3100)))
  conversation.take({ event: 'context', context: context([1, 2000], [4, 6000], [6, 6400]) })
  expect([conversation.tokens, conversation.line.edits[0].at]).toEqual([6400, 0.64])
})

it('has no dot for a change that failed, and shrinks when the provider drops something', () => {
  const conversation = new Conversation()
  conversation.load([go, does(2, 900, 'a'), does(4, 900, 'b')], false, context([1, 1100], [3, 2000]))
  expect(conversation.line.edits.map(({ at }) => at)).toEqual([0.2, 0.29])
  conversation.take({ event: 'entry', entry: { seq: 5, size: 0, kind: 'result', call: 'b', failed: true } })
  expect(conversation.line.edits).toHaveLength(1)
  conversation.take({ event: 'context', context: context([1, 1100], [3, 2000], [5, 1450]) })
  expect([conversation.tokens, conversation.line.edits[0].at]).toEqual([1450, 0.1])
})

it('stands for more of the context each time it fills up', () => {
  const conversation = new Conversation()
  const line = (tokens: number) => {
    conversation.load([go], false, { points: [[1, tokens]], limit: 100_000, instructions: 1000 })
    return [Math.round(conversation.line.end * 100), conversation.line.whole]
  }
  expect([10_000, 38_000, 44_000, 90_000, 200_000].map(line)).toEqual([[25, false], [95, false], [55, false], [90, true], [100, true]])
})

it('starts again when the conversation is summed up', () => {
  const conversation = new Conversation()
  conversation.load([go, does(2, 900, 'a')], true, context([1, 9000]))
  conversation.take({ event: 'entry', entry: { seq: 3, size: 1000, kind: 'sums', text: 'Summed up' } })
  // The counts from before are not of this.
  expect([conversation.line.edits, conversation.tokens]).toEqual([[], 2000])
  conversation.take({ event: 'context', context: context([3, 3000]) })
  expect(stretches(conversation)).toEqual([['base', 0, 30]])
})
