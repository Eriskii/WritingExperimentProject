/** The plugin itself, on a stand-in for Obsidian: from typing a command to what shows beside the note. */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { undo } from '@codemirror/commands'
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
  expect([space(), plugin.data]).toEqual(['428px', { layout: { open: true, width: 400 } }])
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
  expect(names).toEqual(['ChatGPT', 'Claude', 'Model', 'Thinking', 'Start over'])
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
