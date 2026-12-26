import { expect, it } from 'vitest'
import { applied } from '../src/positions'
import { changesBetween, steps } from '../src/revise'

/** The new text with each change shown as [old|new]. */
function shown(before: string, after: string): string {
  let [text, at] = ['', 0]
  for (const { from, to, insert } of changesBetween(before, after)) {
    text += `${before.slice(at, from)}[${before.slice(from, to)}|${insert}]`
    at = to
  }
  return text + before.slice(at)
}

it('changes only the words that differ, whole', () => {
  expect(shown('The hall was dark, and it smelled of rain.', 'The hall was dark and smelled of old rain.')).toBe(
    'The hall was dark[,|] and[ it|] smelled of[| old] rain.',
  )
  expect(shown('She kept wondering who had sent it.', 'She did wonder who had sent it.')).toBe('She [kept|did] [wondering|wonder] who had sent it.')
  // “had” is in both by chance.
  expect(shown('She turned it over, wondering who had sent it.', 'She did not look down. Nobody had been in.')).toBe(
    'She [turned it over, wondering who had sent it|did not look down. Nobody had been in].',
  )
  expect(shown('Same.', 'Same.')).toBe('Same.')
  expect(shown('', 'New.')).toBe('[|New.]')
  expect(shown('Old.', '')).toBe('[Old.|]')
})

it('makes the new text, whatever the two are', () => {
  const texts = ['', 'She left.', 'She left the house, and the rain began.', 'The rain began. She left the house.', '“No,” said Anna’s brother.\n\n“No.”', 'ab', 'abc cab']
  for (const before of texts) {
    for (const after of texts) {
      const made = changesBetween(before, after).reduceRight((text, change) => applied(text, change), before)
      expect(made).toBe(after)
    }
  }
})

const old = 'Anna stopped at the door. The hall was dark. She put down her keys and listened.'

it('takes each finished sentence to the one it comes from', () => {
  expect(steps(old, 'Anna stood at the door. The hall')).toEqual([{ old: 26, text: 'Anna stood at the door. ' }])
  expect(steps(old, 'Anna stood at the')).toEqual([])
})

it('puts an added sentence in between', () => {
  expect(steps(old, 'Rain again, all night. Anna stopped at the door. The')).toEqual([
    { old: 0, text: 'Rain again, all night. ' },
    { old: 26, text: 'Anna stopped at the door. ' },
  ])
})

it('lets a rewritten sentence take the place of an old one, once the next shows it is one', () => {
  const rewritten = 'Nobody answered. Water ran somewhere above. '
  expect(steps(old, `${rewritten.slice(0, 17)}Wat`)).toEqual([])
  expect(steps(old, `${rewritten}Sh`)).toEqual([{ old: 26, text: 'Nobody answered. ' }])
})

it('drops sentences that were left out', () => {
  expect(steps(old, 'She put down her keys and listened. Then')).toEqual([
    { old: 45, text: '' },
    { old: 35, text: 'She put down her keys and listened. ' },
  ])
})
