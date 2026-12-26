import { undo } from '@codemirror/commands'
import { expect, it, vi } from 'vitest'
import { commandAt, commands } from '../src/commands'
import { textOf, type, Vault } from './vault'

const text = (line: string) => commandAt(line, line.length)?.text ?? null

it('a command is what stands between !! and !!', () => {
  expect(text('!!keep going!!')).toBe('keep going')
  expect(text('She stopped. !!she finds the letter, but don\'t open it!!')).toBe("she finds the letter, but don't open it")
  expect(text('“!!what does he say?!!')).toBe('what does he say?')
  expect(text('!!one!! then !!two!!')).toBe('two')
  expect(commandAt('ab !!go!! c', 9)).toEqual({ from: 3, to: 9, text: 'go', later: false })
})

it('one that opens with !~ is for later, and closes like any other', () => {
  expect(commandAt('ab !~go on!!', 12)).toEqual({ from: 3, to: 12, text: 'go on', later: true })
  expect(commandAt('!~one!! and !!two!!', 7)).toMatchObject({ text: 'one', later: true })
  expect(commandAt('!~one!! and !!two!!', 19)).toMatchObject({ text: 'two', later: false })
  expect(commandAt('!!one, !~two!!', 14)).toMatchObject({ text: 'two', later: true })
  for (const line of ['a!~b!!', '!~ b!!', '!~!!', '!~b !!', '!~b~!', '!~b!~', '!~b']) expect(text(line), line).toBeNull()
})

it('shouting is not a command', () => {
  for (const line of ['“No!!” she said. “Stop!!', 'What!! He ran!!', '!!!!', '!! !!', '!!', '!!!', 'Oh !!', '!!wait !!', 'a!!b!!', '!!no close!']) {
    expect(text(line), line).toBeNull()
  }
})

it('runs when its closing marks are typed, and only then', async () => {
  const run = vi.fn()
  const vault = new Vault({ 'a.md': 'She stopped. ' })
  const view = vault.open('a.md', commands((view, command) => {
    run(command.text)
    view.dispatch({ changes: { from: command.from, to: command.to } })
  }))
  type(view, 13, '!!go on!')
  await Promise.resolve()
  expect(run).not.toHaveBeenCalled()
  expect(view.dom.querySelector('.wep-typing')?.textContent).toBe('!!go on!')
  type(view, 21, '!')
  await Promise.resolve()
  expect(run.mock.calls).toEqual([['go on']])
  expect(textOf(view)).toBe('She stopped. ')
  // Undoing brings the command back without running it again, and pasting one does not run it.
  undo(view)
  view.dispatch({ changes: { from: 0, insert: '!!pasted!!' }, selection: { anchor: 10 }, userEvent: 'input.paste' })
  await Promise.resolve()
  expect(run).toHaveBeenCalledTimes(1)
})
