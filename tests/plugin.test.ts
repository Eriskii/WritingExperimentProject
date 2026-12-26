/** The plugin itself, on a stand-in for Obsidian: from typing a command to what shows beside the note. */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { redo, undo } from '@codemirror/commands'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Plugin from '../src/main'
import { dataFolder, PROGRAM, servers } from './data'
import { call, Model, says } from './model'
import { App, MarkdownView, Notice, TFile } from './obsidian'
import { textOf, type } from './vault'

let base: string
let data: string
let model: Model
let app: App
let plugin: any

beforeEach(async () => {
  base = join(mkdtempSync(join(tmpdir(), 'wep-vault-')), 'Novel')
  mkdirSync(join(base, 'plugin'), { recursive: true })
  copyFileSync(PROGRAM, join(base, 'plugin/writing-experiment-agent'))
  data = dataFolder(base)
  model = await new Model().start()
  for (const [name, value] of Object.entries(servers(data, model.url))) vi.stubEnv(name, value)
  const main = document.createElement('main')
  document.body.append(main)
  app = new App(base, { 'Ch/3.md': 'She stopped. ', 'Cast.md': 'Anna is kind.' }, main)
  plugin = new Plugin(app as any, { dir: 'plugin' } as any)
  plugin.load()
  await vi.waitFor(() => expect(plugin.rail).toBeTruthy())
})

afterEach(() => {
  plugin.unload()
  model.stop()
  vi.unstubAllEnvs()
  document.body.replaceChildren()
  for (const folder of [dirname(base), data]) rmSync(folder, { recursive: true, force: true })
})

const open = async (note: string) => {
  await app.workspace.getLeaf().openFile(app.vault.getAbstractFileByPath(note) as TFile)
  return (app.workspace.getLeavesOfType('markdown')[0].view as MarkdownView).editor.cm
}
const rail = () => document.querySelector<HTMLElement>('.wep-rail')!
const button = (text: string) => [...document.querySelectorAll('button')].find((found) => found.textContent?.startsWith(text))!

it('runs a typed command, shows what it did, and reverts it', async () => {
  const view = await open('Ch/3.md')
  model.scripts.push(
    call('write', { to: '@1', text: 'The letter lay on the mat.' }),
    call('edit', { note: 'Cast', old: 'kind', new: 'cold' }),
    says('Anna reads colder now.'),
  )
  type(view, 13, '!!she finds it!!')
  await vi.waitFor(() => expect(rail().textContent).toContain('Anna reads colder now.'))
  await vi.waitFor(() => expect(button('Revert 2 changes')).toBeTruthy())
  expect(textOf(view)).toBe('She stopped. The letter lay on the mat.')
  expect(app.vault.texts.get('Cast.md')).toBe('Anna is cold.')
  expect(rail().querySelector('.wep-command .wep-bubble')?.textContent).toBe('she finds it')
  expect([...rail().querySelectorAll('.wep-does')].map((line) => line.textContent)).toEqual(['Wrote 6 words in Ch/3', 'Edited Cast'])
  expect(rail().querySelector<HTMLElement>('.wep-now')).toBeNull()

  // Its note opens where the change is.
  button('Edited Cast').click()
  await vi.waitFor(() => expect(textOf((app.workspace.getLeavesOfType('markdown')[0].view as MarkdownView).editor.cm)).toBe('Anna is cold.'))

  button('Revert 2 changes').click()
  await vi.waitFor(() => expect(app.vault.texts.get('Ch/3.md')).toBe('She stopped. '))
  expect(app.vault.texts.get('Cast.md')).toBe('Anna is kind.')
  await vi.waitFor(() => expect(button('Revert')).toBeUndefined())
  expect(rail().querySelectorAll('.wep-dot.is-reverted')).toHaveLength(2)
})

it('has a dot for each change, which shows what changed', async () => {
  const view = await open('Ch/3.md')
  model.scripts.push(
    call('write', { to: '@1', text: 'The letter lay on the mat.' }),
    call('edit', { note: 'Cast', old: 'Anna is kind.', new: 'Anna is cold.' }),
    call('edit', { note: 'Cast', old: 'nowhere', new: 'x' }),
    says('Done.'),
  )
  type(view, 13, '!!she finds it!!')
  await vi.waitFor(() => expect(rail().textContent).toContain('Done.'))
  const dots = [...rail().querySelectorAll<HTMLElement>('.wep-dot')]
  // The edit that failed changed nothing, and has none.
  expect(dots.map((dot) => [dot.getAttribute('aria-label'), dot.classList.contains('is-here')])).toEqual([
    ['Wrote 6 words in Ch/3', true],
    ['Edited Cast', false],
  ])
  dots[1].click()
  const diff = () => rail().querySelector('.wep-diff')
  expect(diff()?.querySelector('.wep-diff-for')?.textContent).toBe('she finds it')
  expect(diff()?.querySelector('.wep-diff-text')?.innerHTML).toBe('Anna is <del>kind</del><ins>cold</ins>.')
  // Another dot shows its own, and the same one again closes it.
  dots[0].click()
  expect(diff()?.querySelector('ins')?.textContent).toBe('The letter lay on the mat.')
  dots[0].click()
  expect(diff()).toBeNull()
  // Which dots are this note's goes with the note.
  await open('Cast.md')
  expect(dots.map((dot) => dot.classList.contains('is-here'))).toEqual([false, true])
})

it('has many changes made close together share a dot, which goes through them', async () => {
  const view = await open('Ch/3.md')
  const words = ['kind', 'cold', 'tired', 'late', 'lost', 'sure', 'sorry', 'home']
  const changes = words.slice(1).map((word, index) => call('edit', { note: 'Cast', old: words[index], new: word }))
  model.scripts.push(call('write', { to: '@1', text: 'Rain.' }), ...changes, says('Done.'))
  type(view, 13, '!!go on!!')
  await settled('Done.')
  const dots = [...rail().querySelectorAll<HTMLElement>('.wep-dot')]
  expect(dots.length).toBeLessThan(8)
  const shared = dots.find((dot) => dot.classList.contains('is-many') && !dot.classList.contains('is-here'))!
  const [, size] = /^(\d) changes in Cast$/.exec(shared.getAttribute('aria-label')!)!
  shared.click()
  const steps = () => [...rail().querySelectorAll<HTMLButtonElement>('.wep-diff-steps button')]
  const now = () => [rail().querySelector('.wep-diff-steps')?.textContent, rail().querySelector('.wep-diff-text')?.textContent]
  const [, text] = now()
  expect([now()[0], steps().map(({ disabled }) => disabled), shared.classList.contains('is-shown')]).toEqual([`1 of ${size}`, [true, false], true])
  steps()[1].click()
  expect([now()[0], rail().querySelectorAll('.wep-diff').length, shared.classList.contains('is-shown')]).toEqual([`2 of ${size}`, 1, true])
  expect(now()[1]).not.toBe(text)
  // The keyboard goes on from the same button, unless that was the last of them.
  expect(document.activeElement).toBe(steps()[Number(size) > 2 ? 1 : 0])
  steps()[0].click()
  expect(now()).toEqual([`1 of ${size}`, text])
  shared.click()
  expect(rail().querySelector('.wep-diff')).toBeNull()
}, 15000)

it('slides open and shut, by its handle, by dragging and by itself, and stays as it was left', async () => {
  await open('Ch/3.md')
  const host = document.querySelector<HTMLElement>('.view-content')!
  const space = () => host.style.getPropertyValue('--wep-space')
  const strip = rail().querySelector<HTMLElement>('.wep-strip')!
  const handle = rail().querySelector<HTMLElement>('.wep-handle')!
  strip.setPointerCapture = () => {}
  let under: HTMLElement | null = null
  document.elementFromPoint = () => under
  const pointer = (kind: string, x: number) => strip.dispatchEvent(new MouseEvent(`pointer${kind}`, { clientX: x, bubbles: true }))
  const drag = (from: number, to: number) => [pointer('down', from), pointer('move', to), pointer('up', to)]
  expect(space()).toBe('28px')
  under = handle
  drag(900, 900)
  expect([space(), handle.getAttribute('aria-expanded')]).toEqual(['368px', 'true'])
  drag(900, 840)
  expect([space(), plugin.data]).toEqual(['428px', { layout: { open: true, width: 400 }, queue: [] }])
  // Pushed nearly shut, it shuts, and opens again as wide as it was.
  drag(500, 780)
  expect(space()).toBe('28px')
  handle.click()
  expect(space()).toBe('428px')
  handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
  expect(space()).toBe('388px')
  handle.click()
  // A command that cannot be sent opens it, to say why.
  await vi.waitFor(() => plugin.helper.call('logout', { provider: 'openai' }))
  await plugin.send('Hi')
  expect([space(), rail().querySelector('.wep-error')?.textContent]).toEqual(['388px', expect.stringContaining('Sign in')])
})

it('takes one undo for the words and another for the command', async () => {
  const view = await open('Ch/3.md')
  model.scripts.push(call('write', { to: '@1', text: 'She turned.' }), says('Done.'))
  type(view, 13, '!!go on!!')
  await vi.waitFor(() => expect(rail().textContent).toContain('Done.'))
  undo(view)
  expect(textOf(view)).toBe('She stopped. ')
  undo(view)
  expect(textOf(view)).toBe('She stopped. !!go on!!')
})

it('opens the messages when it asks, and sends the answer', async () => {
  const view = await open('Ch/3.md')
  model.scripts.push(call('ask', { question: 'Who wrote it?' }), says(''))
  type(view, 13, '!!the letter!!')
  await vi.waitFor(() => expect(rail().querySelector('.wep-asks')?.textContent).toBe('Who wrote it?'))
  const input = rail().querySelector('textarea')!
  await vi.waitFor(() => expect([plugin.layout.open, input.placeholder]).toEqual([true, 'Your answer']))
  await vi.waitFor(() => expect(plugin.conversation.running).toBe(false))
  model.scripts.push(says('Good.'))
  input.value = 'Her brother.'
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
  await vi.waitFor(() => expect(rail().textContent).toContain('Good.'))
  expect(model.read()).toContain('<message note="Ch/3.md" line="1" mark="@2">\nHer brother.\n</message>')
})

it('puts the command back when it cannot be sent, and says why', async () => {
  const view = await open('Ch/3.md')
  await vi.waitFor(() => plugin.helper.call('logout', { provider: 'openai' }))
  type(view, 13, '!!go on!!')
  await vi.waitFor(() => expect(rail().querySelector('.wep-error')?.textContent).toContain('Sign in with ChatGPT or Claude first'))
  expect(textOf(view)).toBe('She stopped. !!go on!!')
  expect(view.dom.querySelector('.wep-dots')).toBeNull()
})

it('shows the logins and the model in the settings', async () => {
  const [tab] = plugin.settingTabs
  document.body.append(tab.containerEl)
  tab.display()
  await vi.waitFor(() => expect(tab.containerEl.querySelectorAll('select')).toHaveLength(2))
  const names = [...tab.containerEl.querySelectorAll('.setting-item-name')].map((name: any) => name.textContent)
  expect(names).toEqual(['ChatGPT', 'Claude', 'Model', 'Thinking', 'Clear the conversation'])
  const [models] = tab.containerEl.querySelectorAll('select')
  models.value = 'codex/two'
  models.dispatchEvent(new Event('change'))
  await vi.waitFor(async () => expect((await plugin.helper.call('models')).choice).toEqual({ provider: 'codex', model: 'two', effort: 'medium' }))
  expect(Notice.shown).toEqual([])
})

/** What is open, by pane; the one that shows is in brackets, and the writer's has a star. */
const desk = () =>
  app.workspace.panes
    .filter(({ leaves }) => leaves.length)
    .map(({ leaves }) =>
      leaves.map((leaf) => {
        const note = `${(leaf.view as MarkdownView).file!.path}${leaf === app.workspace.getMostRecentLeaf() ? '*' : ''}`
        return leaf.view.containerEl.isConnected ? `[${note}]` : note
      }),
    )

it('opens, lines up, closes and moves notes', async () => {
  const view = await open('Ch/3.md')
  const ran = async (said: string) => {
    model.scripts.push(says(said))
    type(view, 0, '!!go on!!')
    await vi.waitFor(() => expect(rail().textContent).toContain(said), 3000)
    await vi.waitFor(() => expect(plugin.conversation.running).toBe(false))
  }
  model.scripts.push(call('open', { note: 'Cast' }), call('tabs', {}))
  await ran('In a tab.')
  expect(desk()).toEqual([['Ch/3.md', '[Cast.md*]']])
  expect(model.read()).toContain('Pane 1:\n- Ch/3.md\n- Cast.md — the writer is here')

  // Open already, it comes to the front instead of opening again.
  model.scripts.push(call('open', { note: 'Ch/3.md', at_line: 1 }))
  await ran('Back.')
  expect(desk()).toEqual([['[Ch/3.md*]', 'Cast.md']])

  // Beside, the writer stays where they are, and so do the messages.
  model.scripts.push(call('open', { note: 'Cast', where: 'beside' }), call('open', { note: 'Cast', where: 'beside' }))
  await ran('Side by side.')
  expect(desk()).toEqual([['[Ch/3.md*]', 'Cast.md'], ['[Cast.md]']])
  expect(rail().closest('.view-content')!.contains(view.dom)).toBe(true)

  model.scripts.push(call('close', { which: 'Cast' }), call('close', { which: 'Cast' }), call('open', { note: 'Nobody' }), call('open', { note: 'Cast', where: 'window' }))
  await ran('Closed.')
  expect(desk()).toEqual([['[Ch/3.md*]']])
  expect(model.read()).toMatch(/Closed: Cast\.md, Cast\.md\.[^]*Cast\.md is not open\.[^]*There is no note Nobody\.md\.[^]*`where` is one of tab, beside, here/)

  // Moved, a note it has read is still known, and the one the writer is in stays open.
  model.scripts.push(call('read', { note: 'Ch/3.md' }), call('move', { from: 'Ch', to: 'Chapters' }), call('move', { from: 'Cast', to: 'People/' }))
  await ran('Tidied.')
  expect([...app.vault.files.keys()].sort()).toEqual(['Chapters/3.md', 'People/Cast.md'])
  expect(desk()).toEqual([['[Chapters/3.md*]']])
  expect(model.read()).toContain('Ch is now Chapters.')
  const last = [...rail().querySelectorAll('.wep-does')].slice(-3).map((line) => line.textContent)
  expect(last).toEqual(['Read Ch/3', 'Moved Ch to Chapters', 'Moved Cast to People/'])
  await ran('Nothing changed.')
  expect(model.requests.at(-1).input.at(-1).content[0].text).not.toContain('gone')

  button('Revert 2 changes').click()
  await vi.waitFor(() => expect([...app.vault.files.keys()].sort()).toEqual(['Cast.md', 'Ch/3.md']))
}, 15000)

it('closes every tab, whatever is in it, but those that are pinned', async () => {
  const view = await open('Ch/3.md')
  const { workspace } = app
  // An empty tab, and one whose note the writer pinned.
  await workspace.getLeaf('tab').setViewState({ type: 'empty' })
  const pinned = workspace.getLeaf('tab')
  await pinned.openFile(app.vault.getAbstractFileByPath('Cast.md') as TFile, { active: false })
  pinned.pinned = true
  const isOpen = () => workspace.panes.flatMap(({ leaves }) => leaves.map((leaf) => leaf.getViewState().state.file ?? leaf.getDisplayText()))
  expect(isOpen()).toEqual(['Ch/3.md', 'New tab', 'Cast.md'])
  model.scripts.push(call('tabs', {}), call('close', { which: '(New tab)' }), says('One.'))
  type(view, 0, '!!close the empty one!!')
  await vi.waitFor(() => expect(rail().textContent).toContain('One.'), 3000)
  expect(model.read()).toContain('- (New tab)\n- Cast.md — pinned')
  expect(isOpen()).toEqual(['Ch/3.md', 'Cast.md'])

  await workspace.getLeaf('tab').setViewState({ type: 'empty' })
  model.scripts.push(call('close', { which: 'others' }), call('close', { which: 'all' }), says('All.'))
  type(view, 0, '!!close all tabs!!')
  await vi.waitFor(() => expect(plugin.conversation.entries.at(-1)).toMatchObject({ text: 'All.' }), 3000)
  expect(isOpen()).toEqual(['Cast.md'])
  expect(model.read()).toMatch(/Closed: \(New tab\)\. Still open, since the writer pinned them: Cast\.md\.[^]*Closed: Ch\/3\.md\. Still open/)
  expect(plugin.conversation.entries.map(({ text }: any) => text).slice(-3)).toEqual(['Closed the other tabs', 'Closed all tabs', 'All.'])
}, 10000)

it('goes by prompt.md, and shows the whole prompt just as it is sent', async () => {
  const view = await open('Ch/3.md')
  const ask = async (text: string, said: string) => {
    model.scripts.push(says(said))
    type(view, 0, `!!${text}!!`)
    await vi.waitFor(() => expect(plugin.conversation.entries.at(-1)).toMatchObject({ text: said }), 3000)
    await vi.waitFor(() => expect(plugin.conversation.running).toBe(false))
    return model.requests.at(-1)
  }
  const shown = async () => {
    button('Prompt').click()
    await vi.waitFor(() => expect(document.querySelector('.wep-prompt')).toBeTruthy())
    const modal = document.querySelector('.wep-prompt')!
    modal.remove()
    return {
      text: [...modal.querySelectorAll('pre')].map((piece) => piece.textContent).join('\n\n'),
      tools: [...modal.querySelectorAll('.wep-prompt-tool')].map((tool) => [tool.querySelector('strong')!.textContent, tool.querySelector('p')!.textContent]),
      heads: [...modal.querySelectorAll('h3')].map((head) => head.textContent),
    }
  }
  const { instructions } = await ask('go on', 'One.')
  expect(instructions).not.toContain('# From the writer')
  let prompt = await shown()
  expect(prompt.text).toBe(instructions)
  expect(prompt.heads).toEqual(['Built in', 'Added by ErisHarness', 'Tools'])

  // It applies from the next message, and so do changes to it.
  await app.vault.create('Prompt.md', 'Present tense.\n\nNo dreams.\n')
  prompt = await shown()
  expect(prompt.heads).toEqual(['Built in', 'Your prompt.md', 'Added by ErisHarness', 'Tools'])
  const next = await ask('go on', 'Two.')
  expect(next.instructions).toContain('go by these.\n\nPresent tense.\n\nNo dreams.\n\nYour agent id is')
  expect(prompt.text).toBe(next.instructions)
  expect(prompt.tools).toEqual(next.tools.map(({ name, description }: any) => [name, description]))

  // Only the one at the top of the vault.
  app.vault.rename('Prompt.md', 'Notes/prompt.md')
  expect((await ask('go on', 'Three.')).instructions).toBe(instructions)
}, 15000)

const settled = async (said: string) => {
  await vi.waitFor(() => expect(plugin.conversation.entries.at(-1)).toMatchObject({ text: said }), 3000)
  await vi.waitFor(() => expect(plugin.conversation.running).toBe(false))
}
const inputs = () => model.requests.at(-1).input.map((item: any) => item.content?.[0]?.text ?? item.output ?? item.name)
const summing = () => rail().querySelector<HTMLElement>('.wep-summary')
const ask = (text: string) => {
  const box = (summing() ?? rail()).querySelector<HTMLTextAreaElement>('.wep-box textarea')!
  box.value = text
  box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
}
const confirm = () => [...summing()!.querySelectorAll('button')].find((found) => found.textContent === 'Compact')!

it('drafts a summary, which both change and talk about, and compacts with what it says then', async () => {
  const view = await open('Ch/3.md')
  const compact = () => button('Compact')
  expect([compact().disabled, button('Clear').disabled]).toEqual([true, true])
  model.scripts.push(call('write', { to: '@1', text: 'The letter lay there.' }), says('Written.'))
  type(view, 13, '!!she finds it!!')
  await settled('Written.')
  const talked = plugin.conversation.entries.length

  let go = () => {}
  model.scripts.push(async (say, body) => {
    say({ type: 'response.output_text.delta', delta: 'Anna finds ' })
    await new Promise<void>((resolve) => (go = resolve))
    await says('Anna finds the letter. She is kind.')(say, body)
  })
  compact().click()
  await vi.waitFor(() => expect(plugin.draft.text).toBe('Anna finds '))
  expect(plugin.layout.open).toBe(true)
  expect([confirm().disabled, plugin.draft.editor.state.readOnly]).toEqual([true, true])
  // Nothing else is asked of the agent meanwhile, and the command stays where it was.
  type(view, 0, '!!go on!!')
  await vi.waitFor(() => expect(summing()!.querySelector('.wep-error')?.textContent).toContain('Finish with the summary first'))
  expect(textOf(view)).toBe('!!go on!!She stopped. The letter lay there.')
  // The stand-in's last piece repeats the first, as no model does; what counts is the finished text.
  go()
  await vi.waitFor(() => expect([plugin.draft.writing, plugin.draft.text]).toEqual([false, 'Anna finds the letter. She is kind.']))
  expect([confirm().disabled, plugin.draft.editor.state.readOnly]).toEqual([false, false])
  const drafted = model.requests.at(-1)
  expect(drafted.input.at(-1).content[0].text).toContain('replaced by a summary you write now')

  // The writer changes it, and asks for more.
  const { editor } = plugin.draft
  editor.dispatch({ changes: { from: 0, to: 4, insert: 'Ana' } })
  model.scripts.push(
    call('edit', { note: '@summary', old: 'She is kind.', new: 'She is cold.' }),
    call('edit', { note: '@summary', old: 'nowhere', new: 'x' }),
    call('write', { to: 'Cast', text: 'x' }),
    call('read', { note: 'Cast' }),
    says('She is cold now.'),
  )
  ask('she is cold, not kind')
  await vi.waitFor(() => expect(summing()!.textContent).toContain('She is cold now.'), 3000)
  await vi.waitFor(() => expect(confirm().disabled).toBe(false))
  expect(plugin.draft.text).toBe('Ana finds the letter. She is cold.')
  expect(model.requests.at(-1).input.slice(0, drafted.input.length)).toEqual(drafted.input)
  const read = model.read()
  expect(read).toMatch(/<message>\nshe is cold, not kind\n<\/message>\n\nThe writer is looking over your summary[^]*<summary>\nAna finds the letter\. She is kind\.\n<\/summary>/)
  expect(read).toMatch(/Changed\.\n+The summary has no such passage[^]*only @summary can be changed\.\n+Anna is kind\./)
  expect([...summing()!.querySelectorAll('.wep-does')].map((line) => [line.textContent, line.classList.contains('is-undone')])).toEqual([
    ['Changed the summary', false],
    ['Changed the summary', true],
    ['Wrote 1 word in Cast', true],
    ['Read Cast', false],
  ])
  undo(editor)
  expect(plugin.draft.text).toBe('Ana finds the letter. She is kind.')

  // It is told how the summary stands only when that is not how it left it.
  model.scripts.push(call('write', { to: '@summary', text: 'Ana has the letter.' }), says('Shorter.'))
  ask('shorter')
  await vi.waitFor(() => expect(summing()!.textContent).toContain('Shorter.'), 3000)
  expect(inputs().findLast((text: string) => text?.startsWith('<message>'))).toContain('<summary>\nAna finds the letter. She is kind.\n</summary>')
  await vi.waitFor(() => expect(confirm().disabled).toBe(false))
  model.scripts.push(says('You are welcome.'))
  ask('thanks')
  await vi.waitFor(() => expect(summing()!.textContent).toContain('You are welcome.'), 3000)
  expect(inputs().at(-1)).toBe('<message>\nthanks\n</message>\n')
  await vi.waitFor(() => expect(confirm().disabled).toBe(false))

  editor.dispatch({ changes: { from: editor.state.doc.length, insert: ' It is blue.' } })
  confirm().click()
  await vi.waitFor(() => expect(summing()).toBeNull())
  // The conversation is still there to look back on, without what was said beside it.
  expect(plugin.conversation.entries).toHaveLength(talked + 1)
  expect(rail().querySelector('.wep-sums')?.textContent).toBe('Compacted the conversation so farAna has the letter. It is blue.')
  expect(compact().disabled).toBe(true)
  expect(app.vault.texts.get('Cast.md')).toBe('Anna is kind.')
  model.scripts.push(says('On we go.'))
  ask('Go on')
  await settled('On we go.')
  expect(inputs()).toHaveLength(2)
  expect(inputs()[0]).toContain('Summary:\n\nAna has the letter. It is blue.\n\n')
  expect(inputs()[1]).toContain('Go on')
}, 20000)

it('leaves the conversation as it was when a summary is cancelled, stopped or fails', async () => {
  await open('Ch/3.md')
  plugin.rail.open(true)
  model.scripts.push(says('Hello.'))
  ask('Hi')
  await settled('Hello.')
  const cancel = () => [...summing()!.querySelectorAll('button')].find((found) => found.textContent === 'Cancel')!.click()

  // It cannot be written.
  button('Compact').click()
  await vi.waitFor(() => expect(rail().querySelector('.wep-error')?.textContent).toContain('no script'))
  expect(summing()).toBeNull()

  // Cancelled while it is being written, and again, once it could not be talked about.
  model.scripts.push(() => new Promise(() => {}))
  button('Compact').click()
  await vi.waitFor(() => expect(model.requests).toHaveLength(3))
  cancel()
  await vi.waitFor(() => expect(summing()).toBeNull())
  model.scripts.push(says('A summary.'))
  button('Compact').click()
  await vi.waitFor(() => expect(plugin.draft?.text).toBe('A summary.'))
  await vi.waitFor(() => expect(confirm().disabled).toBe(false))
  ask('longer')
  await vi.waitFor(() => expect(summing()!.querySelector('.wep-error')?.textContent).toContain('no script'))
  expect([summing()!.querySelector('textarea')!.value, summing()!.querySelector('.wep-bubble')]).toEqual(['longer', null])

  // Stopped halfway through an answer, what the agent changed stays, and it is told so.
  model.scripts.push(call('edit', { note: '@summary', old: 'A summary.', new: 'A long summary.' }), () => new Promise(() => {}))
  ask('longer')
  await vi.waitFor(() => expect(model.requests).toHaveLength(7))
  expect(confirm().disabled).toBe(true)
  summing()!.querySelector<HTMLElement>('.wep-stop')!.click()
  await vi.waitFor(() => expect(confirm().disabled).toBe(false))
  model.scripts.push(says('Yes.'))
  ask('is it?')
  await vi.waitFor(() => expect(summing()!.textContent).toContain('Yes.'))
  expect(inputs().filter((text: string) => text?.includes('longer'))).toHaveLength(1)
  expect(inputs().at(-1)).toContain('<summary>\nA long summary.\n</summary>')
  cancel()
  await vi.waitFor(() => expect(summing()).toBeNull())

  model.scripts.push(says('Fine.'))
  ask('Go on')
  await settled('Fine.')
  expect(inputs().map((text: string) => text.replace(/<message.*>\n([^]*?)\n<[^]*/, '$1'))).toEqual(['Hi', 'Hello.', 'Go on'])
}, 20000)

it('clears the conversation once that is confirmed', async () => {
  await open('Ch/3.md')
  plugin.rail.open(true)
  model.scripts.push(says('Hello.'))
  ask('Hi')
  await settled('Hello.')
  const modal = () => document.querySelector('.modal')
  const answer = (text: string) => [...modal()!.querySelectorAll('button')].find((found) => found.textContent === text)!.click()
  button('Clear').click()
  expect(modal()?.textContent).toContain('This can’t be undone.')
  answer('Cancel')
  expect([modal(), plugin.conversation.entries.length]).toEqual([null, 2])

  // Even while a summary is being looked over.
  model.scripts.push(says('A summary.'))
  button('Compact').click()
  await vi.waitFor(() => expect(plugin.draft?.writing).toBe(false))
  plugin.commands.get('clear')()
  answer('Clear')
  await vi.waitFor(() => expect([plugin.conversation.entries.length, summing()]).toEqual([0, null]))
  expect(rail().querySelector('.wep-empty')).toBeTruthy()
  model.scripts.push(says('Hello again.'))
  ask('Hi')
  await settled('Hello again.')
  expect(inputs()).toHaveLength(1)
}, 20000)

const queue = () => rail().querySelector<HTMLElement>('.wep-queue')!
const rows = () => [...queue().querySelectorAll<HTMLElement>('.wep-queued')]
const row = (at: number) => ({
  place: rows()[at].querySelector('.wep-queued-place')!.textContent,
  text: rows()[at].querySelector('textarea')!.value,
})
const write = (at: number, text: string) => {
  const box = rows()[at].querySelector('textarea')!
  box.value = text
  box.dispatchEvent(new Event('input'))
}
const saved = () => plugin.data?.queue?.length
const select = (view: any, words: string) => {
  const from = textOf(view).indexOf(words)
  view.dispatch({ selection: { anchor: from, head: from + words.length } })
}

it('queues commands that open with !~, and sends them with the next one that runs', async () => {
  const view = await open('Ch/3.md')
  type(view, 13, 'It rained. !~what does she hear?!!')
  await vi.waitFor(() => expect(rows()).toHaveLength(1))
  expect(textOf(view)).toBe('She stopped. It rained. ')
  expect(view.dom.querySelector('.wep-later')?.getAttribute('aria-label')).toBe('what does she hear?')
  expect([model.requests.length, plugin.layout.open]).toEqual([0, false])
  const sender = rail().querySelector<HTMLElement>('.wep-sender')!
  expect([sender.textContent, sender.classList.contains('is-shown')]).toEqual(['1', true])

  // One undo brings it back to the note and out of the queue, and redoing queues it again.
  undo(view)
  await vi.waitFor(() => expect(rows()).toHaveLength(0))
  expect(textOf(view)).toBe('She stopped. It rained. !~what does she hear?!!')
  redo(view)
  await vi.waitFor(() => expect(rows()).toHaveLength(1))
  expect(textOf(view)).toBe('She stopped. It rained. ')

  // Its place moves with the text, and it can still be reworded.
  type(view, 0, '!~a line before this!!')
  await vi.waitFor(() => expect(rows()).toHaveLength(2))
  view.dispatch({ changes: { from: 0, insert: 'Dusk. ' } })
  await vi.waitFor(() => expect(view.dom.querySelectorAll('.wep-later')).toHaveLength(2))
  write(0, 'what does she smell?')
  expect([row(0), row(1)]).toEqual([{ place: 'in Ch/3', text: 'what does she smell?' }, { place: 'in Ch/3', text: 'a line before this' }])

  model.scripts.push(call('write', { to: '@2', text: 'Wet wool. ' }), call('write', { to: '@3', text: 'It was late. ' }), says('All three.'))
  type(view, 0, '!!start earlier!!')
  await settled('All three.')
  expect(model.requests).toHaveLength(3)
  const sent = model.requests[0].input[0].content[0].text
  expect(sent.match(/<command[^>]*>\n.*/g)).toEqual([
    '<command note="Ch/3.md" line="1" mark="@2">\nwhat does she smell?',
    '<command note="Ch/3.md" line="1" mark="@3">\na line before this',
    '<command note="Ch/3.md" line="1" mark="@1">\nstart earlier',
  ])
  expect(sent).toContain('Dusk. She stopped. It rained. ⟦@2⟧\n</around>')
  expect(textOf(view)).toBe('Dusk. It was late. She stopped. It rained. Wet wool. ')
  expect([rows().length, queue().classList.contains('is-empty'), sender.classList.contains('is-shown'), view.dom.querySelector('.wep-later')]).toEqual([0, true, false, null])
  expect([...rail().querySelectorAll('.wep-bubble')].map((bubble) => bubble.textContent)).toEqual(['what does she smell?', 'a line before this', 'start earlier'])
  await vi.waitFor(() => expect(button('Revert 2 changes')).toBeTruthy())
  await vi.waitFor(() => expect(saved()).toBe(0))
}, 20000)

it('quotes what is selected, with something said about it, and sends it all from the messages', async () => {
  const view = await open('Cast.md')
  const quoter = rail().querySelector<HTMLElement>('.wep-quoter')!
  view.focus()
  view.coordsAtPos = () => ({ top: 10, bottom: 20, left: 0, right: 0 })
  rail().getBoundingClientRect = () => ({ top: 0, bottom: 500 }) as DOMRect
  expect(quoter.style.display).toBe('none')
  select(view, 'is kind')
  await vi.waitFor(() => expect([quoter.style.display, quoter.style.top]).toEqual(['', '15px']))
  quoter.click()
  expect([plugin.layout.open, quoter.style.display]).toEqual([true, 'none'])
  expect(document.activeElement).toBe(rows()[0].querySelector('textarea'))
  await vi.waitFor(() => expect(view.dom.querySelector('.wep-quoted')?.textContent).toBe('is kind'))
  write(0, 'colder')
  rows()[0].querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
  expect([view.hasFocus, model.requests.length]).toEqual([true, 0])

  // The passage goes as it reads when it is sent, and one that is gone as it last read.
  view.dispatch({ changes: { from: 8, insert: 'very ' } })
  select(view, '.')
  plugin.commands.get('quote')()
  view.dispatch({ changes: { from: 17, to: 18 } })
  await vi.waitFor(() => expect(rows()).toHaveLength(2))
  expect([row(0).place, button('Send all 2')]).toEqual(['is very kind', expect.anything()])

  // One that fails to go stays queued.
  button('Send all 2').click()
  await vi.waitFor(() => expect(plugin.conversation.error).toContain('no script'))
  expect(plugin.conversation.entries).toHaveLength(1)
  await vi.waitFor(() => plugin.helper.call('logout', { provider: 'openai' }))
  view.dispatch({ selection: { anchor: 0, head: 4 } })
  plugin.commands.get('quote')()
  button('Send').click()
  await vi.waitFor(() => expect(plugin.conversation.error).toContain('Sign in'))
  expect([rows().length, row(0).place]).toEqual([1, 'Anna'])
  rows()[0].querySelector<HTMLElement>('.wep-queued-drop')!.click()
  expect(rows()).toHaveLength(0)

  const [{ parts, kind }] = plugin.conversation.entries
  expect([kind, parts]).toEqual(['message', [
    { kind: 'quote', text: 'colder', quote: 'is very kind', note: 'Cast.md', line: 1 },
    { kind: 'quote', text: '', quote: '.', note: 'Cast.md', line: null },
  ]])
  expect(rail().querySelector('.wep-bubble')?.innerHTML).toBe('<blockquote>is very kind</blockquote>colder')
  expect(model.read()).toContain('<quote note="Cast.md" line="1">\nis very kind\n</quote>\n<remark>\ncolder\n</remark>\n\n<quote note="Cast.md">\n.\n</quote>\n')
}, 20000)

it('sends what is queued with a message, and by itself, and keeps it while a summary is open', async () => {
  const view = await open('Ch/3.md')
  type(view, 13, '!~go on!!')
  await vi.waitFor(() => expect(rows()).toHaveLength(1))
  plugin.rail.open(true)
  model.scripts.push(says('Both.'))
  ask('and keep it short')
  await settled('Both.')
  expect(inputs()[0]).toMatch(/^<command [^>]*mark="@2">\ngo on\n<\/command>[^]*\n\n<message [^>]*mark="@1">\nand keep it short\n/)

  type(view, 0, '!~more!!')
  await vi.waitFor(() => expect(rows()).toHaveLength(1))
  model.scripts.push(says('A summary.'))
  button('Compact').click()
  await vi.waitFor(() => expect(plugin.draft?.writing).toBe(false))
  await plugin.send('')
  expect(summing()!.querySelector('.wep-error')?.textContent).toContain('Finish with the summary first')
  expect([rows().length, view.dom.querySelector('.wep-dots')]).toEqual([1, null])
  confirm().click()
  await vi.waitFor(() => expect(summing()).toBeNull())
  // An empty box sends the queue alone. A command that was emptied asks for nothing.
  type(view, 0, '!~nothing!!')
  await vi.waitFor(() => expect(rows()).toHaveLength(2))
  write(1, ' ')
  model.scripts.push(says('More.'))
  ask('')
  await settled('More.')
  expect(inputs().at(-1)).toMatch(/^<command [^>]*>\nmore\n<\/command>/)
  expect(inputs().at(-1).match(/<command/g)).toHaveLength(1)
  expect(rows()).toHaveLength(0)
}, 20000)

it('keeps the queue for the next run, and finds its places again', async () => {
  let view = await open('Ch/3.md')
  type(view, 13, '!~go on!!')
  await vi.waitFor(() => expect(rows()).toHaveLength(1))
  await open('Cast.md')
  view = (app.workspace.getMostRecentLeaf()!.view as MarkdownView).editor.cm
  select(view, 'kind')
  plugin.commands.get('quote')()
  write(1, 'colder')
  await vi.waitFor(() => expect(saved()).toBe(2))
  plugin.unload()
  const { data } = plugin
  document.querySelector('.wep-rail')?.remove()
  // Something else changed the notes meanwhile.
  app.vault.texts.set('Ch/3.md', 'A new beginning. She stopped. ')
  plugin = new Plugin(app as any, { dir: 'plugin' } as any)
  plugin.data = data
  plugin.load()
  await vi.waitFor(() => expect(rows()).toHaveLength(2))
  expect([row(0), row(1)]).toEqual([{ place: 'in Ch/3', text: 'go on' }, { place: 'kind', text: 'colder' }])
  // Places are followed in notes that are not open too.
  app.vault.rename('Ch/3.md', 'Ch/4.md')
  model.scripts.push(says('Done.'))
  await plugin.send('')
  await settled('Done.')
  expect(inputs()[0]).toContain('note="Ch/4.md" line="1"')
  expect(inputs()[0]).toContain('A new beginning. She stopped. ⟦@1⟧')
  expect(inputs()[0]).toContain('<quote note="Cast.md" line="1">\nkind\n</quote>\n<remark>\ncolder\n</remark>')
}, 20000)

const aside = () => rail().querySelector<HTMLElement>('.wep-aside')
const askAside = (text: string) => {
  const box = aside()?.querySelector<HTMLElement>('.wep-box')
  if (box) {
    const input = box.querySelector('textarea')!
    input.value = text
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    return
  }
  const main = rail().querySelector<HTMLElement>('.wep-box')!
  main.querySelector('textarea')!.value = text
  main.querySelector<HTMLElement>('.wep-ask-aside')!.click()
}
const inAside = (text: string) => [...aside()!.querySelectorAll('button')].find((found) => found.textContent === text)!
const answered = async (said: string) => {
  await vi.waitFor(() => expect(aside()?.querySelector('.wep-log')?.textContent).toContain(said), 3000)
  await vi.waitFor(() => expect(plugin.sideTalk.running).toBe(false))
}

it('asks on the side, where the agent only reads, and leaves nothing in the conversation', async () => {
  await open('Ch/3.md')
  plugin.rail.open(true)
  model.scripts.push(says('Hello.'))
  ask('Hi')
  await settled('Hello.')
  const main = model.requests[0].input
  model.scripts.push(
    call('read', { note: 'Cast' }),
    call('edit', { note: 'Cast', old: 'kind', new: 'cold' }),
    call('close', { which: 'all' }),
    call('ask', { question: 'Which one?' }),
    says('Her brother, perhaps.'),
  )
  askAside('who wrote it?')
  await answered('Her brother, perhaps.')
  expect([app.vault.texts.get('Cast.md'), app.workspace.getLeavesOfType('markdown').length]).toEqual(['Anna is kind.', 1])
  expect([...aside()!.querySelectorAll('.wep-does')].map((line) => [line.textContent, line.classList.contains('is-undone')])).toEqual([
    ['Read Cast', false],
    ['Edited Cast', true],
    ['Closed all tabs', true],
  ])
  expect(aside()!.querySelector('.wep-bubble')?.textContent).toBe('who wrote it?')
  // It saw the conversation, and the conversation saw nothing of it.
  const first = model.requests[1]
  expect(first.input.slice(0, main.length)).toEqual(main)
  expect([first.tools, first.instructions]).toEqual([model.requests[0].tools, model.requests[0].instructions])
  expect(first.input.at(-1).content[0].text).toMatch(/^<message [^>]*>\nwho wrote it\?\n<\/message>[^]*This is asked on the side/)
  expect(model.read()).toMatch(/Anna is kind\.\n+Nothing can be changed on the side[^]*Nothing can be changed on the side[^]*Ask them in your reply/)
  expect(plugin.conversation.entries).toHaveLength(2)

  // It goes on where it was, and is told what changed in what it read there.
  app.vault.texts.set('Cast.md', 'Anna is tired.')
  const before = model.requests.at(-1).input
  model.scripts.push(says('Or her aunt.'))
  askAside('who else?')
  await answered('Or her aunt.')
  expect(model.requests.at(-1).input.slice(0, before.length)).toEqual(before)
  expect(inputs().at(-1)).toMatch(/who else\?[^]*<changed note="Cast.md"[^]*\+Anna is tired\./)
  expect(inputs().at(-1)).not.toContain('This is asked on the side')

  inAside('Close').click()
  await vi.waitFor(() => expect(aside()).toBeNull())
  model.scripts.push(says('Fine.'))
  ask('Go on')
  await settled('Fine.')
  const now = inputs()
  expect(now).toHaveLength(3)
  expect(now.join()).not.toMatch(/who wrote it|Cast|brother/)
}, 20000)

it('adds what was asked on the side to the conversation, once the agent is done', async () => {
  const view = await open('Ch/3.md')
  plugin.rail.open(true)
  let go = () => {}
  model.scripts.push(async (say, body) => {
    await new Promise<void>((resolve) => (go = resolve))
    await call('write', { to: '@1', text: 'Rain.' })(say, body)
  })
  type(view, 13, '!!go on!!')
  await vi.waitFor(() => expect(model.requests).toHaveLength(1))

  // Asked while the agent is at work, which goes on.
  model.scripts.push(call('read', { note: 'Cast' }), says('She is kind.'))
  askAside('what is Anna like?')
  await answered('She is kind.')
  expect([plugin.conversation.running, inAside('Add to chat').disabled]).toEqual([true, true])
  model.scripts.push(says('Written.'))
  go()
  await settled('Written.')
  expect(textOf(view)).toBe('She stopped. Rain.')
  expect(inAside('Add to chat').disabled).toBe(false)
  const asked = model.requests.length
  inAside('Add to chat').click()
  await vi.waitFor(() => expect(aside()).toBeNull())
  const kinds = ['command', 'does', 'says', 'message', 'does', 'says']
  expect(plugin.conversation.entries.map(({ kind }: any) => kind)).toEqual(kinds)
  expect([plugin.conversation.running, model.requests.length]).toEqual([false, asked])
  // What it did there is no change to revert, and what it did for the command still is.
  await vi.waitFor(() => expect([...rail().querySelectorAll('.wep-revert')].map((found) => found.textContent)).toEqual(['Revert 1 change']))

  // It remembers it, and the note it read there.
  app.vault.texts.set('Cast.md', 'Anna is tired.')
  model.scripts.push(says('I know.'))
  ask('as we said')
  await settled('I know.')
  expect(model.read()).toMatch(/Written\.\n<message [^]*what is Anna like\?[^]*Anna is kind\.[^]*She is kind\.\n<message [^]*as we said[^]*<changed note="Cast.md"/)
  expect(model.read()).not.toContain('This is asked on the side')
  const { entries } = await plugin.helper.call('conversation')
  expect(entries.filter(({ kind }: any) => kind !== 'result').map(({ kind }: any) => kind)).toEqual([...kinds, 'message', 'says'])
}, 20000)

it('gives back what could not be asked on the side, and stops an answer', async () => {
  const view = await open('Ch/3.md')
  plugin.rail.open(true)
  askAside('who?')
  await vi.waitFor(() => expect(rail().querySelector('.wep-error')?.textContent).toContain('no script'))
  const box = rail().querySelector<HTMLTextAreaElement>('.wep-box textarea')!
  expect([aside(), box.value]).toEqual([null, 'who?'])

  // Quotes go along. A command that is queued asks for a change, so it stays.
  type(view, 13, '!~go on!!')
  await vi.waitFor(() => expect(rows()).toHaveLength(1))
  select(view, 'She stopped')
  plugin.commands.get('quote')()
  model.scripts.push(says('Because of the letter.'))
  askAside('why?')
  await answered('Because of the letter.')
  expect(inputs().at(-1)).toMatch(/^<quote note="Ch\/3.md" line="1">\nShe stopped\n<\/quote>\n\n<message [^>]*>\nwhy\?/)
  expect([rows().length, row(0).text, aside()!.querySelectorAll('.wep-queued').length]).toEqual([1, 'go on', 0])
  plugin.commands.get('quote')()
  await vi.waitFor(() => expect(aside()!.querySelectorAll('.wep-queued')).toHaveLength(1))
  expect(document.activeElement).toBe(aside()!.querySelector('.wep-queued textarea'))

  askAside('and then?')
  await vi.waitFor(() => expect(aside()!.querySelector('.wep-error')?.textContent).toContain('no script'))
  expect([aside()!.querySelector<HTMLTextAreaElement>('.wep-box textarea')!.value, aside()!.querySelectorAll('.wep-queued').length]).toEqual(['and then?', 1])
  expect(aside()!.querySelectorAll('.wep-message')).toHaveLength(1)

  model.scripts.push(() => new Promise(() => {}))
  askAside('and then?')
  const count = model.requests.length
  await vi.waitFor(() => expect(model.requests).toHaveLength(count + 1))
  expect(inAside('Add to chat').disabled).toBe(true)
  aside()!.querySelector<HTMLElement>('.wep-stop')!.click()
  await vi.waitFor(() => expect(plugin.sideTalk.running).toBe(false))
  // Only what was answered is added.
  inAside('Add to chat').click()
  await vi.waitFor(() => expect(aside()).toBeNull())
  expect(plugin.conversation.entries.map(({ text }: any) => text)).toEqual(['She stopped\nwhy?'.replace('She stopped', '“She stopped”'), 'Because of the letter.'])

  // Clearing the conversation closes one too.
  model.scripts.push(says('Yes.'))
  askAside('really?')
  await answered('Yes.')
  plugin.clear()
  ;[...document.querySelectorAll<HTMLElement>('.modal button')].find((found) => found.textContent === 'Clear')!.click()
  await vi.waitFor(() => expect([aside(), plugin.conversation.entries.length]).toEqual([null, 0]))
}, 20000)

it('has a ring that fills with the context, and says with what', async () => {
  const view = await open('Ch/3.md')
  const gauge = rail().querySelector<HTMLElement>('.wep-gauge')!
  const pop = () => rail().querySelector<HTMLElement>('.wep-pop')
  const full = () => [gauge.style.getPropertyValue('--wep-full'), gauge.getAttribute('aria-label')]
  expect(full()).toEqual(['0%', 'Nothing in the context yet'])
  model.tokens = 40_000
  model.scripts.push(call('read', { note: 'Cast' }), says('Read.'))
  type(view, 13, '!!look!!')
  await settled('Read.')
  await vi.waitFor(() => expect(full()).toEqual(['25%', '40k of 160k tokens, then it compacts the conversation']))
  gauge.click()
  const parts = () => [...pop()!.querySelectorAll('.wep-context-parts span')].map((part) => part.textContent)
  expect(pop()!.textContent).toMatch(/^25% full40k of 160k tokensInstructions.*Messages.*Reading.*At 160k it compacts by itself\.$/)
  expect(parts().filter((_, index) => index % 2 === 0)).toEqual(['Instructions', 'Messages', 'Reading'])

  // It keeps up while it is open.
  model.tokens = 80_000
  model.scripts.push(says('Again.'))
  await plugin.send('And again')
  await settled('Again.')
  await vi.waitFor(() => expect(pop()!.textContent).toMatch(/^50% full80k of/))
  gauge.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
  gauge.click()
  expect(pop()).toBeNull()
  gauge.click()
  document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
  expect(pop()).toBeNull()
}, 15000)
