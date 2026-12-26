/** The whole of it but Obsidian: real editors, the real helper and its harness, and a stand-in model. */
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { answer } from '../src/answers'
import { Conversation } from '../src/conversation'
import { Helper } from '../src/helper'
import type { HelperEvent } from '../src/protocol'
import { dataFolder, PROGRAM, servers } from './data'
import { call, Model, says } from './model'
import { textOf, type, undo, Vault } from './vault'

const VAULT = '/vaults/Novel'

let data: string
let model: Model
let vault: Vault
let helper: Helper
let conversation: Conversation
let mark = 0
const tabs = { panes: () => [], open: async () => {}, close: () => ({ closed: [], pinned: [] }) }

const start = () => {
  conversation = new Conversation()
  let events = Promise.resolve()
  // As main.ts takes them in.
  const take = async (event: HelperEvent) => {
    if (event.event === 'writes') return vault.desk.stream(event)
    if (event.event === 'retry') await vault.desk.retry()
    if (event.event === 'state' && event.state !== 'running') await vault.desk.rest()
    if (event.event === 'entry') {
      if (event.entry.kind === 'command' || event.entry.kind === 'message') vault.desk.begun(event.entry.seq)
      if (event.entry.kind === 'result' && event.entry.failed) await vault.desk.takeBack(event.entry.call)
    }
    conversation.take(event)
  }
  helper = new Helper({
    program: PROGRAM,
    vault: VAULT,
    env: servers(data, model.url),
    event: (event) => (events = events.then(() => take(event))),
    answer: (question) => answer(question, vault.desk, vault, tabs, null),
  })
}

beforeEach(async () => {
  data = dataFolder(VAULT)
  model = await new Model().start()
  mark = 0
})

afterEach(() => {
  helper.close()
  model.stop()
  document.body.replaceChildren()
  rmSync(data, { recursive: true, force: true })
})

const command = async (note: string, at: number, text: string) => {
  const name = `@${++mark}`
  const doc = vault.files.get(note)!
  vault.desk.mark(name, note, at, true)
  const place = { note, line: doc.slice(0, at).split('\n').length, mark: name, before: doc.slice(0, at), after: doc.slice(at) }
  await helper.call('send', { parts: [{ kind: 'command', text, place }] })
}
const settled = (said: string) =>
  vi.waitFor(() => {
    expect(conversation.error).toBeNull()
    expect(conversation.running).toBe(false)
    expect(conversation.entries.at(-1)).toMatchObject({ text: said })
  }, 5000)

it('reads, looks things up, writes where it was called, edits another note, and hears what the writer changed', async () => {
  vault = new Vault({ 'Ch/3.md': 'She stopped at the door. \n\nMorning.', 'Cast.md': 'Anna: trusts no one.', '.obsidian/app.md': 'secret' })
  const view = vault.open('Ch/3.md')
  start()
  let midway = ''
  model.scripts.push(
    call('read', { note: 'Ch/3.md' }),
    call('search', { query: 'anna' }),
    call('write', { to: '@1', text: 'The letter lay on the mat, face down, as if it were ashamed.' }, async () => {
      await vi.waitFor(() => expect(textOf(view).length).toBeGreaterThan(50))
      midway = textOf(view)
      type(view, 0, 'Night. ')
    }),
    call('edit', { note: 'Cast.md', old: 'trusts no one.', new: 'trusts no one. Has the letter.' }),
    says('Cast has the letter now.'),
  )
  await command('Ch/3.md', 25, 'she finds the letter')
  await settled('Cast has the letter now.')

  // It was in the note before the model had finished writing it, and the writer could type meanwhile.
  expect(midway).toMatch(/^She stopped at the door\. The letter lay on the mat.*\n\nMorning\.$/)
  const written = 'Night. She stopped at the door. The letter lay on the mat, face down, as if it were ashamed.\n\nMorning.'
  expect(textOf(view)).toBe(written)
  expect(vault.files.get('Cast.md')).toBe('Anna: trusts no one. Has the letter.')
  expect(conversation.entries.map((entry) => ('text' in entry ? entry.text : ''))).toEqual([
    'she finds the letter',
    'Read Ch/3',
    'Searched for “anna”',
    'Wrote 13 words in Ch/3',
    'Edited Cast',
    'Cast has the letter now.',
  ])

  // How full its context is, and what it changed where.
  expect(conversation.context).toMatchObject({ limit: 160000 })
  expect(conversation.context!.points.map(([, tokens]) => tokens)).toEqual([10, 20, 30, 40, 50])
  expect(conversation.line.stretches.map(({ kind }) => kind)).toEqual(['base', 'talk', 'reading', 'writing', 'talk'])
  const { points } = (await helper.call<any>('conversation')).context
  expect(points).toEqual(conversation.context!.points)
  expect(conversation.line.edits.map(({ edit }) => edit.change)).toEqual([
    { old: '', new: 'The letter lay on the mat, face down, as if it were ashamed.' },
    { old: 'trusts no one.', new: 'trusts no one. Has the letter.' },
  ])

  // What it was given.
  const [first] = model.requests
  expect(first).toMatchObject({ model: 'one', reasoning: { effort: 'medium' } })
  expect(first.tools.map((tool: any) => tool.name)).toEqual(['read', 'list', 'search', 'write', 'edit', 'move', 'tabs', 'open', 'close', 'ask'])
  expect(first.input[0].content[0].text).toBe(
    '<command note="Ch/3.md" line="1" mark="@1">\nshe finds the letter\n</command>\n\n<around>\nShe stopped at the door. ⟦@1⟧\n\nMorning.\n</around>\n\nYou have not read "Ch/3.md" yet.\n',
  )
  const read = model.read()
  expect(read).toContain('Cast.md:1: Anna: trusts no one.')
  // The writer typed while it wrote, and it was told with the result.
  expect(read).toMatch(/Written in Ch\/3\.md, line 1\.\n\n<changed note="Ch\/3\.md"[^]*\+Night\. She stopped/)

  // The writer changes its words; the next command says so, and only that.
  view.dispatch({ changes: { from: written.indexOf(', as if'), to: written.indexOf('.\n\nMorning') } })
  model.scripts.push(says('Noted.'))
  await command('Ch/3.md', 7, 'keep going')
  await settled('Noted.')
  const said = model.requests.at(-1).input.at(-1).content[0].text
  expect(said).toContain('-Night. She stopped at the door. The letter lay on the mat, face down, as if it were ashamed.\n+Night. She stopped at the door. The letter lay on the mat, face down.')
  expect(said).not.toContain('You have not read')

  // Everything the first command led to comes back out, and the writer's own words stay.
  const [{ seq }] = conversation.entries
  expect(vault.desk.changes(seq)).toBe(2)
  expect(await vault.desk.revert(seq)).toMatchObject({ undone: [expect.any(String)], kept: 1 })
  expect(vault.files.get('Cast.md')).toBe('Anna: trusts no one.')
})

it('refuses to leave the vault, and tells the model why', async () => {
  vault = new Vault({ 'a.md': '' })
  vault.open('a.md')
  start()
  model.scripts.push(call('read', { note: '../../.ssh/config' }), call('write', { to: '.obsidian/plugins/x.md', text: 'x' }), says('I can’t.'))
  await command('a.md', 0, 'look around')
  await settled('I can’t.')
  expect(model.read()).toMatch(/config is not a note in this vault\.[^]*x\.md is not a note in this vault\./)
  expect([...vault.files.keys()]).toEqual(['a.md'])
  expect(conversation.entries.filter((entry) => entry.failed)).toHaveLength(2)
})

it('stops in the middle of a sentence, keeps it as one undo, and says so next time', async () => {
  vault = new Vault({ 'a.md': 'One. ' })
  const view = vault.open('a.md')
  start()
  let stopped!: () => void
  const wait = new Promise<void>((resolve) => (stopped = resolve))
  model.scripts.push(call('write', { to: '@1', text: 'Two, and then a good deal more than two, going on.' }, () => wait))
  await command('a.md', 5, 'go on')
  await vi.waitFor(() => expect(textOf(view)).toMatch(/^One\. Two, and then/))
  await helper.call('stop')
  await vi.waitFor(() => expect(conversation.running).toBe(false))
  stopped()
  const kept = textOf(view)
  expect(kept).toMatch(/^One\. Two, and then a good/)
  model.scripts.push(says('Right.'))
  await helper.call('send', { parts: [{ kind: 'message', text: 'shorter next time', place: null }] })
  await settled('Right.')
  expect(model.requests.at(-1).input.at(-1).content[0].text).toMatch(/^<message>\nshorter next time\n<\/message>\n\nYour last turn was cut off/)
  undo(view)
  expect(textOf(view)).toBe('One. ')
})

it('asks, waits for an answer, and remembers it all in a new run', async () => {
  vault = new Vault({ 'a.md': '' })
  vault.open('a.md')
  start()
  model.scripts.push(call('ask', { question: 'Who wrote the letter?' }), says(''))
  await command('a.md', 0, 'write the letter')
  await vi.waitFor(() => expect(conversation.running).toBe(false))
  await vi.waitFor(() => expect(conversation.asked).toBe(true))
  helper.close()
  start()
  const { entries, running, nextMark, context } = await helper.call<any>('conversation')
  conversation.load(entries, running, context)
  expect([conversation.asked, running, nextMark]).toEqual([true, false, 2])
  model.scripts.push(says('Then I will.'))
  await helper.call('choose', { choice: { provider: 'codex', model: 'two', effort: 'low' } })
  await helper.call('send', { parts: [{ kind: 'message', text: 'Her brother.', place: null }] })
  await settled('Then I will.')
  expect(model.requests.at(-1)).toMatchObject({ model: 'two', reasoning: { effort: 'low' } })
  expect(model.read()).toMatch(/write the letter[^]*Asked\. End your turn now[^]*Her brother\./)

  await helper.call('clear')
  model.scripts.push(says('Hello.'))
  await helper.call('send', { parts: [{ kind: 'message', text: 'Hi', place: null }] })
  await settled('Hello.')
  expect(model.requests.at(-1).input).toHaveLength(1)
})

it('says what went wrong when the model cannot be reached, or no one is signed in', async () => {
  vault = new Vault({ 'a.md': '' })
  start()
  await helper.call('send', { parts: [{ kind: 'message', text: 'Hi', place: null }] })
  await vi.waitFor(() => expect(conversation.error).toContain('no script'))
  expect(conversation.running).toBe(false)
  await helper.call('logout', { provider: 'openai' })
  await expect(helper.call('send', { parts: [{ kind: 'message', text: 'Hi', place: null }] })).rejects.toThrow('Sign in with ChatGPT or Claude first')
})

it('compacts by itself once the context is nearly full, and goes on with what it was asked', async () => {
  vault = new Vault({ 'a.md': 'One.' })
  vault.open('a.md')
  start()
  model.scripts.push(call('read', { note: 'a' }), says('It is short.'))
  // The model's window is 200k, and 80% of it is the limit.
  model.tokens = 159_000
  await helper.call('send', { parts: [{ kind: 'message', text: 'Read it', place: null }] })
  await settled('It is short.')
  expect(conversation.context?.limit).toBe(160_000)
  expect(conversation.entries.map(({ kind }) => kind)).toEqual(['message', 'does', 'says'])

  model.tokens = 161_000
  model.scripts.push(says('Go on then.'))
  await helper.call('send', { parts: [{ kind: 'message', text: 'And now?', place: null }] })
  await settled('Go on then.')
  model.scripts.push((say, body) => {
    model.tokens = 900
    return says('They read a.md together.')(say, body)
  }, says('Fresh again.'))
  await helper.call('send', { parts: [{ kind: 'message', text: 'Once more', place: null }] })
  await settled('Fresh again.')
  const [asked, after] = model.requests.slice(-2)
  expect(asked.input.at(-1).content[0].text).toContain('replaced by a summary')
  const texts = after.input.map((item: any) => item.content[0].text)
  expect(texts[0]).toContain('Summary:\n\nThey read a.md together.')
  expect(asked.input.length).toBeGreaterThan(texts.length)
  // Its own question is answered, whichever side of the summary it fell on.
  expect([...asked.input.map((item: any) => item.content?.[0]?.text ?? ''), ...texts].join()).toContain('Once more')
  await vi.waitFor(() => expect(conversation.tokens).toBeLessThan(1000))
  const { entries } = await helper.call<any>('conversation')
  expect(entries.find((entry: any) => entry.kind === 'sums').text).toBe('They read a.md together.')
})
