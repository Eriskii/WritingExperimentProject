import { expect, it } from 'vitest'
import { Conversation, type Edit } from '../src/conversation'
import type { Entry } from '../src/protocol'
import { dotsOf, spread, type Dot } from '../src/rail'

it('puts dots where they belong, and only just apart', () => {
  const small = (...places: number[]) => spread(places, places.map(() => 7), 400)
  expect(small()).toEqual([])
  expect(small(100, 200, 300)).toEqual([100, 200, 300])
  // Too close together, they move apart around where they belong, and no others do.
  expect(small(100, 200, 200, 200, 300)).toEqual([100, 192, 200, 208, 300])
  // At the ends they stay on the line.
  expect(small(0, 0, 200, 400, 400)).toEqual([4, 12, 200, 388, 396])
  // Larger ones take more room.
  expect(spread([200, 200], [13, 7], 400)).toEqual([194.5, 205.5])
})

it('has changes share a dot only where the line has no room for them all', () => {
  const at = (...places: number[]) => places.map((at, index) => ({ at, edit: { call: String(index) } as Edit }))
  const calls = (dots: Dot[]) => dots.map(({ edits }) => edits.map(({ call }) => call).join(''))
  // A few are never too many, however little of the line is used.
  expect(calls(dotsOf(at(0.01, 0.01, 0.01, 0.02, 0.02), 0.02, 500))).toEqual(['0', '1', '2', '3', '4'])
  // Here there is room for six, so the closest go together, where they are.
  const dots = dotsOf(at(0.05, 0.1, 0.1, 0.1, 0.15, 0.2, 0.25, 0.29), 0.44, 500)
  expect(calls(dots)).toEqual(['0', '123', '4', '5', '6', '7'])
  expect(dots.map(({ top, size }) => [Math.round(top), size])).toEqual([[25, 7], [50, 10], [75, 7], [100, 7], [125, 7], [145, 7]])

  // However many there are, the line shows between them, and no change is lost.
  const many = dotsOf(at(...Array.from({ length: 400 }, (_, index) => (0.75 * index) / 400)), 0.75, 900)
  expect(many.length).toBe(18)
  expect(many.flatMap(({ edits }) => edits)).toHaveLength(400)
  expect(many.reduce((sum, { size }) => sum + size, 0)).toBeLessThan((0.75 * 900) / 2.5)
  for (const [index, { top, size }] of many.entries()) {
    if (index) expect(top - many[index - 1].top).toBeGreaterThan((size + many[index - 1].size) / 2)
  }
  // Nor do they run off a line with hardly any height.
  for (const height of [0, 20, 60]) expect(dotsOf(at(0.5, 0.5, 0.5, 0.5, 0.5, 0.5), 0.6, height).every(({ top }) => top >= 4 && top <= Math.max(4, height - 4))).toBe(true)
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
