import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pieces, redo, textOf, type, undo, Vault } from './vault'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  document.body.replaceChildren()
})

const flush = () => vi.advanceTimersByTime(50)

describe('writing to a mark', () => {
  it('shows the words as they come, and is one undo once it is done', async () => {
    const vault = new Vault({ 'a.md': 'She stopped. \n\nMorning.' })
    const view = vault.open('a.md')
    vault.desk.mark('@1', 'a.md', 13, true)
    expect(view.dom.querySelector('.wep-dots')).toBeTruthy()
    const args = { to: '@1', text: 'The letter lay on the mat.' }
    const all = pieces('c', 'write', args)
    for (const piece of all.slice(0, 3)) vault.desk.stream(piece)
    flush()
    expect(textOf(view)).toBe('She stopped. The letter\n\nMorning.')
    expect(view.dom.querySelector('.wep-dots')).toBeNull()
    expect(view.dom.querySelector('.wep-fresh')).toBeTruthy()
    for (const piece of all.slice(3)) vault.desk.stream(piece)
    flush()
    const settled = await vault.desk.settle('c', 'write', args)
    const after = 'She stopped. The letter lay on the mat.\n\nMorning.'
    expect(settled).toEqual({ note: 'a.md', before: 'She stopped. \n\nMorning.', after, line: 1 })
    expect(textOf(view)).toBe(after)
    undo(view)
    expect(textOf(view)).toBe('She stopped. \n\nMorning.')
    redo(view)
    expect(textOf(view)).toBe(after)
  })

  it('keeps its place while the writer types elsewhere, and leaves their cursor and undo alone', async () => {
    const vault = new Vault({ 'a.md': 'One.\n\n\n\nFour.' })
    const view = vault.open('a.md')
    vault.desk.mark('@1', 'a.md', 6, true)
    const args = { to: '@1', text: 'Two, at some length.' }
    const all = pieces('c', 'write', args)
    for (const piece of all.slice(0, 3)) vault.desk.stream(piece)
    flush()
    type(view, 0, 'Zero. ')
    for (const piece of all.slice(3)) vault.desk.stream(piece)
    flush()
    type(view, textOf(view).length, ' Five.')
    const cursor = view.state.selection.main.head
    await vault.desk.settle('c', 'write', args)
    expect(textOf(view)).toBe('Zero. One.\n\nTwo, at some length.\n\nFour. Five.')
    expect(view.state.selection.main.head).toBe(cursor)
    undo(view)
    expect(textOf(view)).toBe('Zero. One.\n\n\n\nFour. Five.')
    undo(view)
    expect(textOf(view)).toBe('Zero. One.\n\n\n\nFour.')
  })

  it('goes on after what it wrote there before', async () => {
    const vault = new Vault({ 'a.md': 'A B' })
    const view = vault.open('a.md')
    vault.desk.mark('@1', 'a.md', 2, true)
    await vault.desk.settle('c1', 'write', { to: '@1', text: 'one ' })
    await vault.desk.settle('c2', 'write', { to: '@1', text: 'two ' })
    expect(textOf(view)).toBe('A one two B')
  })

  it('keeps what the writer types into the passage while it is being written', async () => {
    const vault = new Vault({ 'a.md': '' })
    const view = vault.open('a.md')
    vault.desk.mark('@1', 'a.md', 0, true)
    const args = { to: '@1', text: 'She left the house.' }
    const all = pieces('c', 'write', args, 8)
    for (const piece of all.slice(0, 2)) vault.desk.stream(piece)
    flush()
    expect(textOf(view)).toBe('She left')
    type(view, 3, ' never')
    for (const piece of all.slice(2)) vault.desk.stream(piece)
    const { after } = await vault.desk.settle('c', 'write', args)
    expect(textOf(view)).toBe('She never left the house.')
    // The agent is told its own words, so the writer's show as a change to them.
    expect(after).toBe('She left the house.')
  })

  it('says so when the mark is not known', async () => {
    const vault = new Vault({ 'a.md': '' })
    await expect(vault.desk.settle('c', 'write', { to: '@9', text: 'x' })).rejects.toThrow('no mark @9')
  })
})

describe('writing to a note', () => {
  it('adds to the end of one that is closed, and creates one that is not there', async () => {
    const vault = new Vault({ 'Cast.md': 'Anna' })
    expect(await vault.desk.settle('c1', 'write', { to: 'Cast', text: 'Ben' })).toMatchObject({ after: 'Anna\nBen', line: 2 })
    expect(await vault.desk.settle('c2', 'write', { to: 'New/Plan.md', text: 'One.' })).toMatchObject({ before: null, line: 1 })
    expect([...vault.files]).toEqual([['Cast.md', 'Anna\nBen'], ['New/Plan.md', 'One.']])
  })

  it('cannot leave the vault or reach what is hidden in it', async () => {
    const vault = new Vault({})
    for (const to of ['../out.md', '/etc/hosts', '.obsidian/plugins/x/main.md', 'a/../../b.md', 'a/.git/x.md', 'C:\\x.md', 'run.sh', 'board.canvas', ' ']) {
      await expect(vault.desk.settle('c', 'write', { to, text: 'x' }), to).rejects.toThrow()
    }
    expect(vault.files.size).toBe(0)
    expect(vault.resolve('Mr. Hale')).toBe('Mr. Hale.md')
    expect(vault.resolve('./Notes/v1.2')).toBe('Notes/v1.2.md')
  })
})

describe('editing', () => {
  const text = 'He said, “Don’t.”\n\nShe laughed loudly at him.\n\nHe left.'

  const old = 'Anna stopped at the door. The hall was dark. She put down her keys and listened.'
  const next = 'Anna stood at the door. The hall was dark. She put down her wet keys and listened.'
  const around = (passage: string) => `One.\n\n${passage}\n\nTwo.`
  const args = { note: 'a.md', old, new: next }
  /** Streams an edit up to some words of its new text. */
  const upTo = (vault: Vault, words: string) => {
    for (const piece of pieces('c', 'edit', args, 400).slice(0, -1)) vault.desk.stream(piece)
    vault.desk.stream({ call: 'c', tool: 'edit', field: 'new', text: next.slice(0, next.indexOf(words) + words.length), done: false })
    flush()
  }
  const lit = (view: { dom: HTMLElement }) => [...view.dom.querySelectorAll('.wep-fresh')].map((mark) => mark.textContent)
  const underlined = (view: { dom: HTMLElement }) => [...view.dom.querySelectorAll('.wep-revising')].map((mark) => mark.textContent).join('')

  it('works through a passage in place, touching only the words that change', async () => {
    const vault = new Vault({ 'a.md': around(old) })
    const view = vault.open('a.md')
    upTo(vault, 'Anna stood')
    // Nothing changes until there is a sentence to change.
    expect(textOf(view)).toBe(around(old))
    expect(underlined(view)).toBe(old)
    vault.desk.stream({ call: 'c', tool: 'edit', field: 'new', text: ' at the door. The hall', done: false })
    flush()
    expect(textOf(view)).toBe(around(old.replace('stopped', 'stood')))
    expect(lit(view)).toEqual(['stood'])
    expect(underlined(view)).toBe('The hall was dark. She put down her keys and listened.')
    // Whoever asks for the note meanwhile gets it without the half-made edit.
    expect(await vault.desk.text('a.md')).toBe(around(old))
    const settled = await vault.desk.settle('c', 'edit', args)
    expect(settled).toMatchObject({ before: around(old), after: around(next), line: 3 })
    expect(textOf(view)).toBe(around(next))
    expect([lit(view), underlined(view)]).toEqual([['stood', 'wet'], ''])
    undo(view)
    expect(textOf(view)).toBe(around(old))
    redo(view)
    expect(textOf(view)).toBe(around(next))
  })

  it('lets new words go on fading when it settles, and then forgets them', async () => {
    const vault = new Vault({ 'a.md': around(old) })
    const view = vault.open('a.md')
    upTo(vault, 'at the door. The')
    vi.advanceTimersByTime(1000)
    await vault.desk.settle('c', 'edit', args)
    const [stood, wet] = [...view.dom.querySelectorAll<HTMLElement>('.wep-fresh')].map((mark) => mark.style.animationDelay)
    expect(stood).toMatch(/^-10\d\dms$/)
    expect(wet).toBe('0ms')
    vi.advanceTimersByTime(2100)
    expect(lit(view)).toEqual(['wet'])
    vi.advanceTimersByTime(1000)
    expect(lit(view)).toEqual([])
  })

  it('gives way when the writer changes what it had still to revise', async () => {
    const vault = new Vault({ 'a.md': around(old) })
    const view = vault.open('a.md')
    upTo(vault, 'at the door. The')
    type(view, textOf(view).indexOf('listened'), 'only ')
    await expect(vault.desk.settle('c', 'edit', args)).rejects.toThrow('The writer changed that passage')
    expect(textOf(view)).toBe(around(old.replace('listened', 'only listened')))
    expect(underlined(view)).toBe('')
  })

  it('goes on when the writer types in what it has already revised', async () => {
    const vault = new Vault({ 'a.md': around(old) })
    const view = vault.open('a.md')
    upTo(vault, 'at the door. The')
    type(view, textOf(view).indexOf(' stood'), ' just')
    const { after } = await vault.desk.settle('c', 'edit', args)
    expect(textOf(view)).toBe(around(next.replace('stood', 'just stood')))
    expect(after).toBe(around(next))
  })

  it('finds a passage whose quotes the model typed plainly', async () => {
    const vault = new Vault({ 'a.md': text })
    await vault.desk.settle('c', 'edit', { note: 'a', old: '"Don\'t."', new: '“Go.”' })
    expect(vault.files.get('a.md')).toContain('He said, “Go.”')
  })

  it('refuses a passage that is missing or not the only one', async () => {
    const vault = new Vault({ 'a.md': 'yes yes' })
    await expect(vault.desk.settle('c', 'edit', { note: 'a.md', old: 'no', new: '' })).rejects.toThrow('no such passage')
    await expect(vault.desk.settle('c', 'edit', { note: 'a.md', old: 'yes', new: '' })).rejects.toThrow('more than once')
    await expect(vault.desk.settle('c', 'edit', { note: 'b.md', old: 'yes', new: '' })).rejects.toThrow('no note b.md')
  })

  it('never loses the original when the writer types into a half-made edit that is then dropped', async () => {
    const vault = new Vault({ 'a.md': around(old) })
    const view = vault.open('a.md')
    upTo(vault, 'at the door. The')
    type(view, textOf(view).indexOf(' stood'), ' just')
    await vault.desk.rest()
    expect(textOf(view)).toContain('Anna just stood at the door.')
    undo(view)
    expect(textOf(view)).toBe(around(old))
  })

  it('puts a half-made edit back when it is dropped', async () => {
    const vault = new Vault({ 'a.md': around(old) })
    const view = vault.open('a.md')
    upTo(vault, 'at the door. The')
    await vault.desk.rest()
    expect([textOf(view), underlined(view)]).toEqual([around(old), ''])
  })
})

describe('a turn that is cut off', () => {
  it('keeps what was being added and undoes a half-made edit', async () => {
    const vault = new Vault({ 'a.md': 'One. ', 'b.md': 'Old words.' })
    const [a, b] = [vault.open('a.md'), vault.open('b.md')]
    vault.desk.mark('@1', 'a.md', 5, true)
    for (const piece of pieces('c1', 'write', { to: '@1', text: 'Two and three' }).slice(0, -1)) vault.desk.stream(piece)
    for (const piece of pieces('c2', 'edit', { note: 'b.md', old: 'Old words.', new: 'New words.' }).slice(0, -1)) vault.desk.stream(piece)
    await vault.desk.rest()
    expect(textOf(a)).toBe('One. Two and th')
    expect(textOf(b)).toBe('Old words.')
    undo(a)
    expect(textOf(a)).toBe('One. ')
  })

  it('takes everything back when the model starts again', async () => {
    const vault = new Vault({ 'a.md': 'One. ' })
    const view = vault.open('a.md')
    vault.desk.mark('@1', 'a.md', 5, true)
    const args = { to: '@1', text: 'Two.' }
    for (const piece of pieces('c1', 'write', { to: '@1', text: 'Something else' })) vault.desk.stream(piece)
    flush()
    await vault.desk.retry()
    expect(textOf(view)).toBe('One. ')
    for (const piece of pieces('c2', 'write', args)) vault.desk.stream(piece)
    await vault.desk.settle('c2', 'write', args)
    expect(textOf(view)).toBe('One. Two.')
  })

  it('ignores pieces that arrive after their call has run', async () => {
    const vault = new Vault({ 'a.md': '' })
    const view = vault.open('a.md')
    vault.desk.mark('@1', 'a.md', 0, true)
    const args = { to: '@1', text: 'The whole of it.' }
    const all = pieces('c', 'write', args)
    for (const piece of all.slice(0, 2)) vault.desk.stream(piece)
    await vault.desk.settle('c', 'write', args)
    for (const piece of all.slice(2)) vault.desk.stream(piece)
    flush()
    expect(textOf(view)).toBe('The whole of it.')
  })
})

describe('moving', () => {
  const start = () => new Vault({ 'Ch/1.md': 'One.', 'Ch/2.md': 'Two.', 'Notes.txt': 'n', 'Old/1.md': 'old' })
  const notes = (vault: Vault) => [...vault.files.keys()].sort()

  it('moves and renames notes and folders', async () => {
    const vault = start()
    expect(await vault.desk.move('a', 'Ch/1.md', 'Ch/The Door')).toEqual({ from: 'Ch/1.md', to: 'Ch/The Door.md' })
    // A note keeps its kind, a folder that is there takes it in, and one that is not is made.
    expect(await vault.desk.move('b', 'Notes.txt', 'Ideas')).toEqual({ from: 'Notes.txt', to: 'Ideas.txt' })
    expect(await vault.desk.move('c', 'Ideas.txt', 'Old')).toEqual({ from: 'Ideas.txt', to: 'Old/Ideas.txt' })
    expect(await vault.desk.move('d', 'Ch', 'Part 1/Chapters')).toEqual({ from: 'Ch', to: 'Part 1/Chapters' })
    expect(await vault.desk.move('e', 'Old/1.md', '/')).toEqual({ from: 'Old/1.md', to: '1.md' })
    expect(notes(vault)).toEqual(['1.md', 'Old/Ideas.txt', 'Part 1/Chapters/2.md', 'Part 1/Chapters/The Door.md'])
  })

  it('overwrites nothing, and cannot leave the vault or reach what is hidden in it', async () => {
    const vault = start()
    const before = notes(vault)
    const refused = [
      ['Ch/1.md', 'Ch/2.md'], ['Ch/1.md', 'Old/'], ['Ch/1.md', 'Ch/1.md'], ['Ch', 'Ch/Inner'], ['Nothing.md', 'x.md'], ['Nothing/', 'x/'],
      ['Ch/1.md', '../1.md'], ['Ch/1.md', '.obsidian/'], ['Ch', '../Ch'], ['.obsidian', 'Settings'], ['.obsidian/', 'Settings'], ['../Else', 'Else'],
      ['Ch', '/etc/x'], ['/', 'All'], ['Ch/1.md', 'run.sh'], ['Ch/1.md', 'a/../../b/'],
    ]
    for (const [from, to] of refused) await expect(vault.desk.move('c', from, to), `${from} to ${to}`).rejects.toThrow()
    expect(notes(vault)).toEqual(before)
  })

  it('is taken back with the rest of its message, in order', async () => {
    const vault = start()
    const view = vault.open('Ch/1.md')
    vault.desk.begun(1)
    await vault.desk.settle('a', 'edit', { note: 'Ch/1.md', old: 'One', new: 'First' })
    await vault.desk.move('b', 'Ch/1.md', 'Opening.md')
    // Something new goes where the note was.
    await vault.desk.settle('c', 'write', { to: 'Ch/1.md', text: 'New.' })
    await vault.desk.move('d', 'Ch', 'Part 1')
    type(view, view.state.doc.length, ' Mine.')
    expect(vault.desk.changes(1)).toBe(4)
    expect(await vault.desk.revert(1)).toEqual({ undone: ['d', 'c', 'b', 'a'], kept: 0 })
    expect(notes(vault)).toEqual(notes(start()))
    expect(textOf(view)).toBe('One. Mine.')
  })

  it('leaves alone what the writer has moved since', async () => {
    const vault = start()
    vault.desk.begun(1)
    await vault.desk.move('a', 'Ch/1.md', 'x.md')
    await vault.move('x.md', 'y.md')
    expect(await vault.desk.revert(1)).toEqual({ undone: [], kept: 1 })
    expect(vault.files.has('y.md')).toBe(true)
  })
})

describe('reverting a message', () => {
  it('takes back all it led to, in every note, around what the writer did since', async () => {
    const vault = new Vault({ 'a.md': 'One. ', 'Cast.md': 'Anna is kind.' })
    const view = vault.open('a.md')
    vault.desk.begun(1)
    vault.desk.mark('@1', 'a.md', 5, true)
    await vault.desk.settle('c1', 'write', { to: '@1', text: 'Two is here. Three.' })
    await vault.desk.settle('c2', 'edit', { note: 'a.md', old: 'Two is here.', new: 'Two was there.' })
    await vault.desk.settle('c3', 'edit', { note: 'Cast.md', old: 'kind', new: 'cold' })
    await vault.desk.settle('c4', 'write', { to: 'Plan.md', text: 'Plan.' })
    vault.desk.begun(2)
    await vault.desk.settle('c5', 'edit', { note: 'a.md', old: 'One.', new: 'First.' })
    type(view, 0, 'Zero. ')
    expect(textOf(view)).toBe('Zero. First. Two was there. Three.')
    expect(vault.desk.changes(1)).toBe(4)
    expect(await vault.desk.revert(1)).toEqual({ undone: ['c4', 'c3', 'c2', 'c1'], kept: 0 })
    expect(textOf(view)).toBe('Zero. First. ')
    expect(vault.files.get('Cast.md')).toBe('Anna is kind.')
    expect(vault.trashed).toEqual(['Plan.md'])
    expect([vault.desk.changes(1), vault.desk.changes(2)]).toEqual([0, 1])
    undo(view)
    expect(textOf(view)).toBe('Zero. First. Two is here. Three.')
  })

  it('leaves alone what the writer has made their own', async () => {
    const vault = new Vault({ 'a.md': '' })
    const view = vault.open('a.md')
    vault.desk.mark('@1', 'a.md', 0, true)
    await vault.desk.settle('c', 'write', { to: '@1', text: 'She left.' })
    type(view, 3, ' had')
    expect(await vault.desk.revert(0)).toEqual({ undone: [], kept: 1 })
    expect(textOf(view)).toBe('She had left.')
  })

  it('finds its passages in notes that were closed in between', async () => {
    const vault = new Vault({ 'a.md': 'One. ' })
    vault.open('a.md')
    vault.desk.mark('@1', 'a.md', 5, true)
    await vault.desk.settle('c', 'write', { to: '@1', text: 'Two.' })
    vault.close('a.md')
    vault.files.set('a.md', 'Changed elsewhere. One. Two. More.')
    expect(await vault.desk.revert(0)).toEqual({ undone: ['c'], kept: 0 })
    expect(vault.files.get('a.md')).toBe('Changed elsewhere. One.  More.')
  })
})
