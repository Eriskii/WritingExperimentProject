/**
 * The agent's hands. It writes into notes the writer is typing in, so everything here holds
 * places rather than positions: marks and passages move with the text around them.
 *
 * A write or an edit shows while the model is still making it (`stream`) and is settled when the
 * finished call runs (`settle`). An edit works its way through the old passage, sentence by
 * sentence, changing only the words that change. Until then it is provisional: a call that never
 * runs is taken out again. Once settled, one undo takes it back in its note, and `revert` takes back
 * everything one message led to, in every note.
 */
import { isolateHistory } from '@codemirror/commands'
import { ChangeSet, Text, Transaction, type ChangeDesc, type StateEffect } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { dropFresh, dropWaiting, freshen, freshIn, showFresh, showRevising, showWaiting } from './marks'
import { applied, changeSet, findPassage, lineAt, mapRange, type Change, type Range } from './positions'
import type { Writes } from './protocol'
import { changesBetween, steps } from './revise'
import type { Shelf } from './shelf'

/** One change of the agent's: `inserted` stands at `from` to `to`, in place of `removed`. */
interface Passage extends Range {
  note: string
  removed: string
  inserted: string
  /** The note did not exist before. */
  created: boolean
  /** The message it was made for. */
  message: number
  call: string
}

/** A note or folder the agent moved or renamed. */
interface Move {
  source: string
  target: string
  message: number
  call: string
}

/** A call the model is still making. */
interface Live {
  tool: 'write' | 'edit'
  fields: Record<string, string>
  /** Its passage in an open note, once the model has said where. */
  passage?: Passage
  /** Text to add that has come but is not in the note yet. */
  pending: string
  /** For an edit, how far it has got through its passage. */
  revision?: Revision
}

/** An edit under way: new text up to `at`, and from there the old text still to be revised. */
interface Revision {
  at: number
  /** How much of the new text is in the note. */
  taken: number
  rest: string
}

export interface Settled {
  note: string
  /** The note without and with the change; `before` is null for a new note. */
  before: string | null
  after: string
  line: number
}

/** How often streamed text goes into the note. */
const FLUSH_MS = 40

export class Desk {
  private marks = new Map<string, { note: string; at: number }>()
  /** Places kept for the queue. */
  private held = new Set<Range & { note: string }>()
  private live = new Map<string, Live>()
  /** Calls that have run; late pieces of them are ignored. */
  private ran = new Set<string>()
  /** What the agent did that can be taken back, in order. */
  private done: (Passage | Move)[] = []
  private message = 0
  private flushing: number | undefined
  /** Set while a change is replayed that leaves the text, and so every place, as it was. */
  private still = false

  constructor(private readonly shelf: Shelf) {}

  // Places

  /** Keeps every place in a note where it belongs. The plugin calls it for each change in an open note. */
  moved(note: string, changes: ChangeDesc): void {
    if (this.still) return
    for (const mark of this.marks.values()) {
      if (mark.note === note) mark.at = changes.mapPos(Math.min(mark.at, changes.length), 1)
    }
    for (const place of this.held) if (place.note === note) Object.assign(place, mapRange(place, changes))
    for (const { passage, revision } of this.live.values()) {
      if (revision && passage?.note === note) revision.at = changes.mapPos(revision.at, 1)
    }
    for (const passage of this.all()) if (passage.note === note) Object.assign(passage, mapRange(passage, changes))
  }

  /** A note was renamed or moved. */
  renamed(from: string, to: string): void {
    for (const mark of [...this.marks.values(), ...this.held]) if (mark.note === from) mark.note = to
    for (const passage of this.all()) if (passage.note === from) passage.note = to
  }

  private *all(): Iterable<Passage> {
    for (const done of this.done) if ('inserted' in done) yield done
    for (const { passage } of this.live.values()) if (passage) yield passage
  }

  /** Keeps a place up to date from here on, until it is let go. */
  hold(place: Range & { note: string }): void {
    this.held.add(place)
  }

  release(place: Range & { note: string }): void {
    this.held.delete(place)
  }

  mark(name: string, note: string, at: number, waiting: boolean): void {
    this.marks.set(name, { note, at })
    if (waiting) this.shelf.editor(note)?.dispatch({ effects: showWaiting.of({ mark: name, at }) })
  }

  markAt(name: string): { note: string; at: number } | undefined {
    return this.marks.get(name)
  }

  unmark(name: string): void {
    this.written(name)
    this.marks.delete(name)
  }

  /** Takes away the dots at a mark, or at every mark. */
  private written(name: string | null): void {
    const notes = name ? [this.marks.get(name)?.note] : [...this.marks.values()].map((mark) => mark.note)
    for (const note of new Set(notes)) if (note) this.shelf.editor(note)?.dispatch({ effects: dropWaiting.of(name) })
  }

  // Texts

  /** A note as it stands, open or not. */
  async raw(note: string): Promise<string | null> {
    return this.shelf.editor(note)?.state.doc.toString() ?? (await this.shelf.text(note))
  }

  /** A note without what is still being written in it. */
  async text(note: string): Promise<string | null> {
    const text = await this.raw(note)
    return text === null ? null : this.without(note, text)
  }

  private without(note: string, text: string, also?: Passage): string {
    const undo = [...this.live.values()].flatMap(({ passage }) => (passage?.note === note ? [{ ...passage }] : []))
    if (also) undo.push({ ...also })
    for (let passage = undo.pop(); passage; passage = undo.pop()) {
      const change = { from: passage.from, to: passage.to, insert: passage.removed }
      const changes = changeSet(change, text.length)
      for (const other of undo) Object.assign(other, mapRange(other, changes))
      text = applied(text, change)
    }
    return text
  }

  // Changes

  /** Changes a note wherever it is, keeping every place in it. `fresh` marks the new words where they show. */
  private async change(note: string, change: Change, fresh: boolean): Promise<void> {
    const view = this.shelf.editor(note)
    if (view) {
      this.swap(view, change, { record: true, fresh })
      return
    }
    await this.shelf.change(note, (text) => {
      this.moved(note, changeSet(change, text.length))
      return applied(text, change)
    })
  }

  /** Puts one text in place of another in an open note, touching only the words that differ. */
  private swap(view: EditorView, { from, to, insert }: Change, { record, fresh }: { record: boolean; fresh: boolean }): void {
    const changes = changesBetween(view.state.sliceDoc(from, to), insert).map((c) => ({ ...c, from: from + c.from, to: from + c.to }))
    let shift = 0
    const effects: StateEffect<unknown>[] = []
    for (const change of changes) {
      // The words, without the space around them.
      const start = change.from + shift + change.insert.search(/\S|$/)
      const words = change.insert.trim().length
      if (fresh && words) effects.push(freshen(view, start, start + words))
      shift += change.insert.length - (change.to - change.from)
    }
    view.dispatch({ changes, effects, annotations: record ? isolateHistory.of('full') : Transaction.addToHistory.of(false) })
  }

  /** Puts more text at the end of a passage in an open note, and keeps it in view if it was. */
  private grow(view: EditorView, passage: Passage, text: string): void {
    if (!text) return
    const { from, to } = passage
    const effects = [freshen(view, to, to + text.length)]
    if (shows(view, to)) effects.push(EditorView.scrollIntoView(to + text.length, { y: 'nearest', yMargin: 60 }))
    view.dispatch({ changes: { from: to, insert: text }, effects, annotations: Transaction.addToHistory.of(false) })
    Object.assign(passage, { from, to: to + text.length, inserted: passage.inserted + text })
  }

  // Streaming

  stream({ call, tool, field, text, done }: Writes): void {
    if (this.ran.has(call)) return
    let live = this.live.get(call)
    if (!live) this.live.set(call, (live = { tool, fields: {}, pending: '' }))
    live.fields[field] = (live.fields[field] ?? '') + text
    const words = tool === 'write' ? 'text' : 'new'
    if (field === words) {
      if (!live.passage) return
      if (tool === 'write') live.pending += text
      this.flushing ??= window.setTimeout(() => this.flush(), FLUSH_MS)
    } else if (done && field === (tool === 'write' ? 'to' : 'old')) {
      this.begin(call, live)
    }
  }

  /** Opens a passage for a call whose place is known, if its note is open. */
  private begin(call: string, live: Live): void {
    let place: ReturnType<Desk['place']>
    try {
      place = this.place(live.tool, live.fields)
    } catch {
      // The finished call will say what is wrong.
      return
    }
    const view = this.shelf.editor(place.note)
    if (!view) return
    const text = view.state.doc.toString()
    const at = place.find(text)
    if (typeof at === 'string') return
    // A revision begins as the old passage, all of it still to be revised.
    const removed = text.slice(at.from, at.to)
    live.passage = { note: place.note, ...at, removed, inserted: removed, created: false, message: this.message, call }
    if (live.tool === 'edit') {
      live.revision = { at: at.from, taken: 0, rest: removed }
      view.dispatch({ effects: showRevising.of({ call, ...at }) })
      return
    }
    if (place.mark) this.written(place.mark)
    this.grow(view, live.passage, place.lead(text))
    live.pending = live.fields.text ?? ''
  }

  /**
   * Takes an edit further through its passage: as far as its finished sentences go, or to the
   * end once it is `whole`. False when the writer has changed what was still to be revised.
   */
  private revise(view: EditorView, live: Live, words: string, whole: boolean): boolean {
    const { passage, revision } = live
    if (!passage || !revision || view.state.sliceDoc(revision.at, passage.to) !== revision.rest) return false
    const ahead = words.slice(revision.taken)
    for (const { old, text } of whole ? [{ old: revision.rest.length, text: ahead }] : steps(revision.rest, ahead)) {
      const { from, to } = passage
      const at = revision.at
      this.swap(view, { from: at, to: at + old, insert: text }, { record: false, fresh: true })
      revision.at = at + text.length
      revision.taken += text.length
      revision.rest = revision.rest.slice(old)
      Object.assign(passage, { from, to: to - old + text.length, inserted: words.slice(0, revision.taken) + revision.rest })
      view.dispatch({ effects: showRevising.of({ call: passage.call, from: revision.at, to: passage.to }) })
    }
    return true
  }

  private flush(): void {
    window.clearTimeout(this.flushing)
    this.flushing = undefined
    for (const live of this.live.values()) {
      const view = live.passage && this.shelf.editor(live.passage.note)
      if (!view || !live.passage) continue
      if (live.tool === 'edit') {
        this.revise(view, live, live.fields.new ?? '', false)
        continue
      }
      this.grow(view, live.passage, live.pending)
      live.pending = ''
    }
  }

  /** Where a call's text goes: the note, and how to find the place in its text. */
  private place(tool: 'write' | 'edit', args: Record<string, unknown>) {
    if (tool === 'edit') {
      if (typeof args.note !== 'string' || typeof args.old !== 'string') throw new Error('Give `note`, `old` and `new`.')
      const old = args.old
      return { note: this.shelf.resolve(args.note), find: (text: string) => findPassage(text, old), lead: () => '' }
    }
    if (typeof args.to !== 'string') throw new Error('Give `to`, and then `text`.')
    const name = args.to.trim().replace(/^⟦(.*)⟧$/, '$1')
    if (name.startsWith('@')) {
      const mark = this.marks.get(name)
      if (!mark) throw new Error(`There is no mark ${name} any more. Write to a note's path, or use edit.`)
      const find = (text: string): Range => ({ from: Math.min(mark.at, text.length), to: Math.min(mark.at, text.length) })
      return { note: mark.note, mark: name, find, lead: () => '' }
    }
    const find = (text: string): Range => ({ from: text.length, to: text.length })
    return { note: this.shelf.resolve(name), find, lead: (text: string) => (text && !text.endsWith('\n') ? '\n' : '') }
  }

  // Settling

  /** Leaves the note as a finished call says. */
  async settle(call: string, tool: 'write' | 'edit', args: Record<string, unknown>): Promise<Settled> {
    this.flush()
    this.ran.add(call)
    const live = this.live.get(call)
    const words = args[tool === 'write' ? 'text' : 'new']
    if (typeof words !== 'string') {
      await this.takeBack(call)
      throw new Error(`Give \`${tool === 'write' ? 'text' : 'new'}\`.`)
    }
    const passage = live?.passage
    const view = passage && this.shelf.editor(passage.note)
    if (passage && view) {
      const streamed = live.fields[tool === 'write' ? 'text' : 'new'] ?? ''
      if (words.startsWith(streamed)) {
        if (tool === 'write') {
          this.grow(view, passage, words.slice(streamed.length))
        } else if (!this.revise(view, live, words, true)) {
          await this.takeBack(call)
          throw new Error('The writer changed that passage while you were editing it, so your edit was undone.')
        }
        this.live.delete(call)
        this.keep(view, passage)
        return await this.report(passage)
      }
    }
    await this.takeBack(call)
    return await this.apply(call, tool, args, words)
  }

  /** Makes a change that did not stream, all at once. */
  private async apply(call: string, tool: 'write' | 'edit', args: Record<string, unknown>, words: string): Promise<Settled> {
    const place = this.place(tool, args)
    const { note } = place
    const text = await this.raw(note)
    const base = { note, message: this.message, call }
    if (text === null) {
      if (tool === 'edit') throw new Error(`There is no note ${note}.`)
      await this.shelf.create(note, words)
      const passage = { ...base, from: 0, to: words.length, removed: '', inserted: words, created: true }
      this.done.push(passage)
      return { note, before: null, after: words, line: 1 }
    }
    const at = place.find(text)
    if (at === 'missing') throw new Error(`${note} has no such passage. \`old\` has to be the passage as it stands now, word for word.`)
    if (at === 'several') throw new Error(`${note} has that passage more than once. Give more of the text around it in \`old\`.`)
    const inserted = place.lead(text) + words
    const passage = { ...base, ...at, removed: text.slice(at.from, at.to), inserted, created: false }
    if (place.mark) this.written(place.mark)
    await this.change(note, { ...at, insert: inserted }, true)
    this.done.push(Object.assign(passage, { to: at.from + inserted.length }))
    return await this.report(passage)
  }

  private async report(passage: Passage): Promise<Settled> {
    const { note, from, inserted } = passage
    const raw = (await this.raw(note)) ?? ''
    // `after` has the agent's own words, so that what the writer did to them meanwhile shows as a change.
    const after = this.without(note, raw, { ...passage, removed: inserted })
    const line = lineAt(raw, from + /^\n*/.exec(inserted)![0].length)
    return { note, before: this.without(note, raw, passage), after, line }
  }

  /**
   * Makes a streamed passage one step in the note's undo history. Its pieces were kept out of
   * the history as they came; here its words are taken out and put back at once, and only the
   * putting back is recorded. The text is the same afterwards, and so are the cursor, every
   * place, and the fading of its words.
   */
  private keep(view: EditorView, passage: Passage): void {
    this.done.push(passage)
    const { from, to, removed } = passage
    // With whatever the writer typed inside it meanwhile.
    const { doc, selection } = view.state
    const before = doc.replace(from, to, Text.of(removed.split('\n')))
    const changes = changesBetween(removed, view.state.sliceDoc(from, to)).map((c) => ({ ...c, from: from + c.from, to: from + c.to }))
    const forth = ChangeSet.of(changes, before.length)
    const fading = freshIn(view.state, from, to)
    this.still = true
    try {
      view.dispatch({ changes: forth.invert(before), annotations: Transaction.addToHistory.of(false) })
      view.dispatch({
        changes: forth,
        selection,
        effects: [
          showRevising.of({ call: passage.call, from, to: from }),
          ...fading.map(({ id }) => dropFresh.of(id)),
          ...fading.map((fresh) => showFresh.of(fresh)),
        ],
        annotations: isolateHistory.of('full'),
      })
    } finally {
      this.still = false
    }
  }

  // Taking back

  /** Takes a provisional call's text out again. If the writer has typed in it, it stays, and one undo takes it back. */
  async takeBack(call: string): Promise<void> {
    const { passage, revision } = this.live.get(call) ?? {}
    this.live.delete(call)
    if (!passage) return
    const view = this.shelf.editor(passage.note)
    if (!view) return void (await this.undo(passage))
    // Whatever the writer did to the part not yet revised is theirs, and none of this call's doing.
    const { from, removed, inserted } = passage
    const to = revision?.at ?? passage.to
    const mine = revision ? inserted.slice(0, revision.taken) : inserted
    if (view.state.sliceDoc(from, to) !== mine) return this.keep(view, passage)
    const insert = revision ? removed.slice(0, removed.length - revision.rest.length) : removed
    this.swap(view, { from, to, insert }, { record: false, fresh: false })
    view.dispatch({ effects: showRevising.of({ call, from, to: from }) })
  }

  /** The model call was dropped and starts again: nothing it was writing counts. */
  async retry(): Promise<void> {
    for (const call of [...this.live.keys()].reverse()) await this.takeBack(call)
  }

  /**
   * The agent's turn is over. If it was cut off, what it was adding stays as far as it got, and
   * an edit it was in the middle of is undone, so no half-replaced passage is left behind.
   */
  async rest(): Promise<void> {
    this.flush()
    this.ran.clear()
    for (const [call, { tool, passage }] of [...this.live].reverse()) {
      const view = passage && this.shelf.editor(passage.note)
      if (tool === 'write' && view && passage?.inserted) {
        this.live.delete(call)
        this.keep(view, passage)
      } else {
        await this.takeBack(call)
      }
    }
    this.written(null)
  }

  /** Puts back what a settled passage replaced. False when the writer has changed it since. */
  private async undo(passage: Passage): Promise<boolean> {
    const text = await this.raw(passage.note)
    if (text === null) return false
    const { inserted, removed, note } = passage
    if (passage.created) {
      if (text !== inserted) return false
      await this.shelf.remove(note)
      return true
    }
    let at: Range = passage
    if (text.slice(at.from, at.to) !== inserted) {
      const found = findPassage(text, inserted)
      if (typeof found === 'string') return false
      at = found
    }
    await this.change(note, { from: at.from, to: at.to, insert: removed }, false)
    return true
  }

  // Moving

  /** Whether there is a note or a folder at a path. */
  private taken(path: string): boolean {
    return this.shelf.exists(path) || this.shelf.hasFolder(path)
  }

  /** Moves or renames a note, or a folder with all that is in it. `to` can be a folder to put it in. */
  async move(call: string, from: unknown, to: unknown): Promise<{ from: string; to: string }> {
    if (typeof from !== 'string' || typeof to !== 'string') throw new Error('Give `from` and `to`.')
    const isFolder = /[\\/]\s*$/.test(from) || (!/\.(md|txt)\s*$/i.test(from) && this.isFolder(from))
    const source = isFolder ? this.shelf.folder(from) : this.shelf.resolve(from)
    if (!source || !(isFolder ? this.shelf.hasFolder(source) : this.shelf.exists(source))) throw new Error(`There is no note or folder ${from}.`)
    let target: string
    if (/^\s*\.?\s*$|[\\/]\s*$/.test(to) || this.isFolder(to)) {
      const folder = this.shelf.folder(to)
      target = `${folder}${folder && '/'}${source.split('/').at(-1)}`
    } else if (isFolder) {
      target = this.shelf.folder(to)
    } else {
      // A new name without its kind keeps the one it has.
      target = this.shelf.path(to)
      if (!/\.(md|txt)\s*$/i.test(to)) target = target.replace(/md$/, source.split('.').at(-1)!)
    }
    if (target === source) throw new Error(`${source} is there already.`)
    if (target.startsWith(`${source}/`)) throw new Error('A folder cannot go into itself.')
    if (this.taken(target)) throw new Error(`There is already something at ${target}.`)
    await this.shelf.move(source, target)
    this.done.push({ source, target, message: this.message, call })
    return { from: source, to: target }
  }

  private isFolder(name: string): boolean {
    try {
      return this.shelf.hasFolder(this.shelf.folder(name))
    } catch {
      return false
    }
  }

  /** Puts a note or folder back where it was. False when the writer has moved it since, or something else is there now. */
  private async moveBack({ source, target }: Move): Promise<boolean> {
    if (!this.taken(target) || this.taken(source)) return false
    await this.shelf.move(target, source)
    return true
  }

  // Messages

  /** What the agent does from here on is for this message. */
  begun(message: number): void {
    this.message = message
  }

  /** How many changes a message led to that can be taken back. */
  changes(message: number): number {
    return this.done.filter((done) => done.message === message).length
  }

  /** Takes back everything a message led to, last first. Gives the calls undone, and how many changes the writer has since made their own. */
  async revert(message: number): Promise<{ undone: string[]; kept: number }> {
    const mine = this.done.filter((done) => done.message === message)
    const undone: string[] = []
    for (const done of mine.reverse()) {
      if (await ('inserted' in done ? this.undo(done) : this.moveBack(done))) undone.push(done.call)
      // Until its turn comes, a passage stays listed, so that it keeps its place.
      this.done.splice(this.done.indexOf(done), 1)
    }
    return { undone, kept: mine.length - undone.length }
  }

  /** Where a call's change is now. */
  where(call: string): { note: string; from: number; to: number } | undefined {
    return [...this.all()].find((passage) => passage.call === call)
  }

  /** The conversation was started over. */
  forget(): void {
    this.marks.clear()
    this.done = []
  }
}

/** Whether a place in the text is on screen. */
function shows(view: EditorView, at: number): boolean {
  const place = view.coordsAtPos(at)
  if (!place) return false
  const box = view.scrollDOM.getBoundingClientRect()
  return place.top >= box.top && place.bottom <= box.bottom
}
