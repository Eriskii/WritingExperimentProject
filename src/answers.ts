/** Answers what the agent's tools ask of the notes, and of the tabs they are in. */
import type { Desk } from './desk'
import type { Question } from './protocol'
import type { Shelf } from './shelf'
import type { Draft } from './summary'
import { WHERE, type Tabs, type Where } from './tabs'

const MATCHES = 50
/** How much of a line a match shows on each side. */
const AROUND = 120

export async function answer(question: Question, desk: Desk, shelf: Shelf, tabs: Tabs, draft: Draft | null): Promise<unknown> {
  if ('texts' in question) {
    return Object.fromEntries(await Promise.all(question.texts.map(async (note) => [note, await desk.text(note)])))
  }
  if ('prompt' in question) {
    const own = shelf.list().find(({ note }) => note.toLowerCase() === 'prompt.md')
    return own ? await desk.text(own.note) : null
  }
  if ('summary' in question) {
    if (!draft) throw new Error('The writer is done with the summary.')
    return draft.change(question.summary)
  }
  if ('read' in question) {
    const note = shelf.resolve(question.read.note)
    const text = await desk.text(note)
    if (text === null) throw new Error(`There is no note ${note}.`)
    return { note, text }
  }
  if ('list' in question) return shelf.list(question.list.folder)
  if ('search' in question) return await search(question.search, desk, shelf)
  if ('write' in question) return await desk.settle(question.call, 'write', question.write)
  if ('edit' in question) return await desk.settle(question.call, 'edit', question.edit)
  if ('move' in question) return await desk.move(question.call, question.move.from, question.move.to)
  if ('tabs' in question) return tabs.panes()
  if ('open' in question) {
    const { note: name, where = 'tab', at_line: line } = question.open
    if (!WHERE.includes(where as Where)) throw new Error(`\`where\` is one of ${WHERE.join(', ')}.`)
    const note = shelf.resolve(name)
    await tabs.open(note, where as Where, typeof line === 'number' && line > 0 ? line : undefined)
    return { note }
  }
  if ('close' in question) {
    const { which } = question.close
    // What `tabs` calls it, or a note by any of its names.
    const done = tabs.close(which)
    if (done.closed.length || done.pinned.length || which === 'all' || which === 'others') return done
    const note = shelf.resolve(which)
    const found = tabs.close(note)
    if (!found.closed.length) throw new Error(`${note} is not open. \`tabs\` lists what is.`)
    return found
  }
  throw new Error('The notes have no answer to that.')
}

async function search({ query, folder }: { query: string; folder?: string | null }, desk: Desk, shelf: Shelf) {
  const matches: { note: string; line: number; text: string }[] = []
  const sought = query.trim().toLowerCase()
  if (!sought) throw new Error('Give `query`.')
  for (const { note } of shelf.list(folder)) {
    const lines = ((await desk.text(note)) ?? '').split('\n')
    for (const [index, line] of lines.entries()) {
      const at = line.toLowerCase().indexOf(sought)
      if (at < 0) continue
      if (matches.length === MATCHES) return { matches, more: true }
      const from = Math.max(0, at - AROUND)
      const to = Math.min(line.length, at + sought.length + AROUND)
      const text = `${from ? '…' : ''}${line.slice(from, to)}${to < line.length ? '…' : ''}`
      matches.push({ note, line: index + 1, text })
    }
  }
  return { matches, more: false }
}
