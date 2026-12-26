/**
 * Writing with an agent in Obsidian. A `!!command!!` in a note, or a message beside it, goes to
 * the vault's one agent, which the helper (agent/) runs; its tools come back here, to the
 * notes.
 */
import { join } from 'node:path'
import { isolateHistory } from '@codemirror/commands'
import { EditorView } from '@codemirror/view'
import { debounce, FileSystemAdapter, MarkdownView, Notice, Plugin, TFile } from 'obsidian'
import { answer } from './answers'
import { commands, type Command } from './commands'
import { Confirm } from './confirm'
import { Conversation, SideTalk, type Edit } from './conversation'
import { Desk } from './desk'
import { Helper } from './helper'
import { freshen, marks, queuedIn, showQueued } from './marks'
import { lineAt, type Range } from './positions'
import { PromptModal } from './prompt'
import type { Context, Entry, HelperEvent, Part, Place, Prompt } from './protocol'
import { isQuote, Queue, type Item, type Kept } from './queue'
import { Rail, type Actions } from './rail'
import { Settings } from './settings'
import { Draft, type Summing } from './summary'
import { WorkspaceTabs } from './tabs'
import { editorOf, VaultShelf } from './vault'

/** How much of the text around a mark a message carries. */
const BEFORE = 1200
const AFTER = 400

export default class WritingExperiment extends Plugin implements Actions {
  readonly conversation = new Conversation()
  layout = { open: false, width: 340 }
  queue!: Queue
  /** The queue as it is kept for the next run. */
  private kept: Kept[] = []
  private readonly saveSoon = debounce(() => this.save(), 500)
  private shelf!: VaultShelf
  private desk!: Desk
  private tabs!: WorkspaceTabs
  private helper!: Helper
  private tab!: Settings
  private rail!: Rail
  /** The summary the writer is looking over, and until then nothing else is asked of the agent. */
  private draft: Draft | null = null
  /** What is being asked on the side. */
  private sideTalk: SideTalk | null = null
  private nextMark = 1
  /** Settles once the conversation so far is known, and with it which marks are taken. */
  private recalled = Promise.resolve()
  /** What the helper tells is taken in one at a time, since taking text back can wait on a file. */
  private events = Promise.resolve()

  override async onload(): Promise<void> {
    const { adapter } = this.app.vault
    if (!(adapter instanceof FileSystemAdapter)) return
    const vault = adapter.getBasePath()
    const data = await this.loadData()
    this.layout = { ...this.layout, ...data?.layout }
    this.kept = data?.queue ?? []
    this.shelf = new VaultShelf(this.app)
    this.desk = new Desk(this.shelf)
    this.queue = new Queue(this.desk, (kept) => {
      this.kept = kept
      this.saveSoon()
    })
    this.tabs = new WorkspaceTabs(this.app, (note) => this.shelf.file(note))
    this.helper = new Helper({
      program: join(vault, this.manifest.dir ?? '', 'writing-experiment-agent'),
      vault,
      event: (event) => (this.events = this.events.then(() => this.take(event)).catch((error) => console.error(error))),
      answer: (question) => answer(question, this.desk, this.shelf, this.tabs, this.draft),
    })
    this.tab = new Settings(this.app, this, this.helper, () => this.clear())
    this.addSettingTab(this.tab)
    this.registerEditorExtension([
      marks,
      commands((view, command) => (command.later ? this.queue.command(view, command) : void this.command(view, command))),
      EditorView.updateListener.of((update) => {
        const note = update.docChanged && this.shelf.noteOf(update.view)
        // A note open twice is followed in one of its editors; Obsidian copies its changes to the other.
        if (note && this.shelf.editor(note) === update.view) this.desk.moved(note, update.changes)
        if (update.docChanged || update.selectionSet || update.focusChanged || update.geometryChanged) this.rail?.offer(update.view)
      }),
      EditorView.domEventObservers({ scroll: (_event, view) => this.rail?.offer(view) }),
      this.queue.follows((view) => this.shelf.noteOf(view)),
    ])
    this.registerEvent(this.app.vault.on('rename', (file, from) => file instanceof TFile && this.desk.renamed(from, file.path)))
    this.addRibbonIcon('feather', 'Messages with the writing agent', () => this.messages(() => this.rail.toggle()))
    this.addCommand({ id: 'messages', name: 'Open or close the messages', callback: () => this.messages(() => this.rail.toggle()) })
    this.addCommand({ id: 'talk', name: 'Write a message to the agent', callback: () => this.messages(() => this.rail.open(true, true)) })
    this.addCommand({ id: 'quote', name: 'Quote the selection to the agent', callback: () => this.quote() })
    this.addCommand({ id: 'send-queue', name: 'Send everything queued', callback: () => void this.send('') })
    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu, editor) => {
        if (editor.somethingSelected()) menu.addItem((item) => item.setTitle('Quote to the agent').setIcon('quote').onClick(() => this.quote()))
      }),
    )
    this.addCommand({ id: 'prompt', name: 'Show the agent’s prompt', callback: () => void this.showPrompt() })
    this.addCommand({ id: 'compact', name: 'Compact the conversation', callback: () => this.messages(() => void this.compact()) })
    this.addCommand({ id: 'clear', name: 'Clear the conversation', callback: () => this.clear() })
    this.addCommand({ id: 'stop', name: 'Stop the agent', callback: () => this.stop() })
    this.app.workspace.onLayoutReady(() => {
      // Where the messages were before they moved into the note.
      this.app.workspace.detachLeavesOfType('writing-experiment-project')
      this.rail = this.addChild(new Rail(this.app, this))
      this.rail.open(this.layout.open)
      this.recalled = this.recall()
      const show = () => queueMicrotask(() => this.showQueue())
      this.register(this.queue.on(show))
      this.registerEvent(this.app.workspace.on('file-open', show))
      this.registerEvent(this.app.workspace.on('layout-change', show))
      void this.queue.load(this.kept)
    })
  }

  override onunload(): void {
    this.saveSoon.cancel()
    if (this.queue) this.save()
    this.helper?.close()
  }

  private async recall(): Promise<void> {
    try {
      type Recalled = { entries: Entry[]; running: boolean; nextMark: number; context: Context | null }
      const { entries, running, nextMark, context } = await this.helper.call<Recalled>('conversation')
      this.nextMark = nextMark
      this.conversation.load(entries, running, context)
    } catch (error) {
      this.fail(error)
    }
  }

  /** The messages are part of a note's pane, so there has to be one. */
  private messages(run: () => void): void {
    if (this.rail.attached) run()
    else new Notice('Open a note first: the messages are beside it.')
  }

  /** Says what went wrong where the writer will see it. */
  private fail(error: unknown): void {
    const { talk } = this.draft ?? { talk: this.conversation }
    talk.fail(message(error))
    this.rail.open(true)
  }

  // From the helper

  private async take(event: HelperEvent): Promise<void> {
    if (event.event === 'writes') return this.desk.stream(event)
    if (event.event === 'draft') return this.draft?.take(event.of)
    if (event.event === 'aside') return this.sideTalk?.take(event.of)
    if (event.event === 'account' || event.event === 'login') {
      if (event.event === 'login' && !event.ok) new Notice(event.error ?? 'Signing in failed.', 8000)
      return this.tab.refresh()
    }
    if (event.event === 'retry') await this.desk.retry()
    if (event.event === 'ended' || (event.event === 'state' && event.state !== 'running')) await this.desk.rest()
    if (event.event === 'entry') {
      const { entry } = event
      if (entry.kind === 'command' || entry.kind === 'message') this.desk.begun(entry.seq)
      // A call that failed before it reached the notes leaves nothing behind in them.
      if (entry.kind === 'result' && entry.failed) await this.desk.takeBack(entry.call)
    }
    this.conversation.take(event)
    // It needs the writer: to answer it, or to see what stopped it.
    const asks = event.event === 'entry' && event.entry.kind === 'asks'
    if (asks || event.event === 'ended' || (event.event === 'state' && event.state === 'failed')) this.rail.open(true)
  }

  // To the helper

  /** Marks a place and describes it. */
  private place(text: string, note: string, at: number, waiting: boolean): Place {
    const mark = `@${this.nextMark++}`
    this.desk.mark(mark, note, at, waiting)
    return { note, line: lineAt(text, at), mark, before: text.slice(Math.max(0, at - BEFORE), at), after: text.slice(at, at + AFTER) }
  }

  /** Sends everything queued, and after it what the writer has just asked. */
  private async submit(last: Part | null): Promise<boolean> {
    try {
      await this.give('send', last)
      return true
    } catch (error) {
      this.fail(error)
      return false
    }
  }

  /** Gives the agent what is queued, only the quotes on the side, and one thing more. What fails is queued as it was. */
  private async give(how: 'send' | 'aside', last: Part | null): Promise<void> {
    const items = this.queue.take(how === 'aside' ? isQuote : undefined)
    const parts: Part[] = []
    try {
      this.free()
      for (const item of items) {
        const part = await this.part(item)
        if (part) parts.push(part)
      }
      if (last) parts.push(last)
      await this.helper.call(how, { parts })
      this.queue.settle(items, true)
    } catch (error) {
      for (const part of parts) if (part !== last && 'place' in part && part.place) this.desk.unmark(part.place.mark)
      this.queue.settle(items, false)
      throw error
    }
  }

  /** Something queued, as it is sent. A command that was emptied asks for nothing. */
  private async part({ note, from, to, text, quote }: Item): Promise<Part | null> {
    const now = await this.desk.raw(note)
    if (quote === undefined) {
      if (!text.trim()) return null
      return { kind: 'command', text, place: now === null ? null : this.place(now, note, Math.min(from, now.length), true) }
    }
    const passage = now?.slice(from, to).trim()
    return passage ? { kind: 'quote', text, passage, note, line: lineAt(now!, from) } : { kind: 'quote', text, passage: quote, note, line: null }
  }

  private async command(view: EditorView, { from, to, text }: Command): Promise<void> {
    const written = view.state.sliceDoc(from, to)
    await this.recalled
    // The writer may have typed on while that took a moment.
    if (view.state.sliceDoc(from, to) !== written) from = view.state.doc.toString().indexOf(written)
    const note = this.shelf.noteOf(view)
    if (!note || from < 0) return
    // A step of its own to undo, so that undoing past the agent's words brings the command back.
    view.dispatch({ changes: { from, to: from + written.length }, annotations: isolateHistory.of('full') })
    const place = this.place(view.state.doc.toString(), note, from, true)
    if (await this.submit({ kind: 'command', text, place })) return
    // Nothing was asked of the agent, so the command goes back to where it was.
    const mark = this.desk.markAt(place.mark)
    if (mark && this.shelf.editor(mark.note) === view) view.dispatch({ changes: { from: mark.at, insert: written } })
    this.desk.unmark(place.mark)
  }

  async send(text: string): Promise<boolean> {
    await this.recalled
    return await this.submit(this.message(text))
  }

  /** What the writer wrote beside the notes, if they did. */
  private message(text: string): Part | null {
    if (!text) return null
    // The note they were last in, wherever their cursor is in it.
    const last = this.app.workspace.getMostRecentLeaf()?.view
    const view = last instanceof MarkdownView && last.getMode() === 'source' ? editorOf(last) : null
    const note = view && this.shelf.noteOf(view)
    const place = view && note ? this.place(view.state.doc.toString(), note, view.state.selection.main.head, false) : null
    return { kind: 'message', text, place }
  }

  // On the side

  async aside(text: string): Promise<boolean> {
    await this.recalled
    const talk = (this.sideTalk ??= this.beside())
    const said = await talk.say(() => this.heard(this.give('aside', this.message(text))))
    // With nothing said there yet, the writer is still where they asked it.
    if (!said && !talk.entries.length && this.sideTalk === talk) {
      this.alone()
      this.fail(talk.error)
    }
    return said
  }

  /** Waits for a call, and until everything the helper told before it ended has been taken in. */
  private async heard(call: Promise<unknown>): Promise<void> {
    try {
      await call
    } finally {
      await this.events
    }
  }

  /** Opens a talk on the side. */
  private beside(): SideTalk {
    const talk = new SideTalk()
    const end = async (command: string) => {
      try {
        await this.helper.call(command)
        await this.events
        if (this.sideTalk === talk) this.alone()
      } catch (error) {
        talk.fail(message(error))
      }
    }
    this.rail.side({
      conversation: talk,
      send: (text) => this.aside(text),
      stop: () => void this.helper.call('stop-aside').catch((error) => talk.fail(message(error))),
      fold: () => end('fold-aside'),
      close: () => end('drop-aside'),
      show: (note, call, line) => this.show(note, call, line),
      changes: () => 0,
      revert: async () => {},
    })
    return talk
  }

  /** Back to the conversation alone. */
  private alone(): void {
    if (!this.sideTalk) return
    this.sideTalk = null
    this.rail.side(null)
  }

  // The queue

  /** Queues what is selected in the note the writer is in, and asks what it is about. */
  quote(): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView)
    const editor = view?.getMode() === 'source' ? editorOf(view) : null
    const note = editor && this.shelf.noteOf(editor)
    if (!editor || !note) return void new Notice('Select something in a note first.')
    const { from, to } = editor.state.selection.main
    const text = editor.state.doc.toString()
    const selected = text.slice(from, to)
    if (!selected.trim()) return void new Notice('Select something in the note first.')
    const start = from + selected.search(/\S/)
    this.edit(this.queue.quote(note, { from: start, to: start + selected.trim().length }, text).id)
  }

  /** Opens the queue at one of the things in it. */
  private edit(id: number): void {
    this.rail.open(true)
    this.rail.current.queue?.focus(id)
  }

  async showQueued(item: Item): Promise<void> {
    await this.reveal(item.note, () => item)
  }

  leaveQueued({ note }: Item): void {
    this.shelf.editor(note)?.focus()
  }

  /** Marks what is queued in every open note. */
  private showQueue(): void {
    for (const { view } of this.app.workspace.getLeavesOfType('markdown')) {
      if (!(view instanceof MarkdownView) || view.getMode() !== 'source') continue
      const editor = editorOf(view)
      const { length } = editor.state.doc
      const here = this.queue.items
        // A quote whose passage is gone has no place any more.
        .filter(({ note, quote, from, to }) => note === view.file?.path && to <= length && (quote === undefined || from < to))
        .map(({ id, from, to, text }) => ({ id, from, to, text }))
      const same = (a: object[], b: object[]) => JSON.stringify(a) === JSON.stringify(b)
      const order = (list: typeof here) => list.toSorted((a, b) => a.id - b.id)
      if (same(order(here), order(queuedIn(editor.state)))) continue
      editor.dispatch({ effects: showQueued.of(here.map((one) => ({ ...one, open: () => this.edit(one.id) }))) })
    }
  }

  stop(): void {
    void this.helper.call('stop').catch((error) => this.fail(error))
  }

  async showPrompt(): Promise<void> {
    try {
      new PromptModal(this.app, await this.helper.call<Prompt>('prompt')).open()
    } catch (error) {
      this.fail(error)
    }
  }

  clear(): void {
    const text = 'The agent forgets it, and what it has read. Your notes stay as they are. This can’t be undone.'
    new Confirm(this.app, { title: 'Clear the conversation?', text, action: 'Clear' }, () => void this.cleared()).open()
  }

  private async cleared(): Promise<void> {
    try {
      await this.helper.call('clear')
      await this.events
      this.look(null)
      this.alone()
      this.desk.forget()
      this.conversation.load([], false, null)
    } catch (error) {
      this.fail(error)
    }
  }

  // Compacting

  /** The conversation stays as it is while a summary of it is being looked over. */
  private free(): void {
    if (this.draft) throw new Error('Finish with the summary first: compact, or cancel.')
  }

  async compact(): Promise<void> {
    if (this.draft) return this.rail.open(true)
    const draft = new Draft()
    this.look(draft)
    // The writer may cancel it while it is being written.
    const wanted = () => this.draft === draft
    try {
      const text = await this.helper.call<string | null>('draft')
      await this.events
      if (wanted() && text !== null) draft.written(text)
    } catch (error) {
      if (!wanted()) return
      this.look(null)
      this.fail(error)
    }
  }

  private look(draft: Draft | null): void {
    this.draft = draft
    if (draft) this.rail.look(draft, this.summing(draft))
    else this.rail.look(null)
  }

  private summing(draft: Draft): Summing {
    const { talk } = draft
    const { conversation } = this
    const end = async (command: string, fields?: Record<string, unknown>) => {
      try {
        await this.helper.call(command, fields)
        await this.events
        if (this.draft === draft) this.look(null)
      } catch (error) {
        talk.fail(message(error))
      }
    }
    const cancel = () => end('drop-draft')
    return {
      conversation: talk,
      replaces: Math.max(0, conversation.tokens - (conversation.context?.instructions ?? 0)),
      confirm: () => end('compact', { summary: draft.text }),
      cancel,
      stop: () => void (draft.writing ? cancel() : this.helper.call('stop-draft').catch((error) => talk.fail(message(error)))),
      send: async (text) => {
        if (draft.writing) return false
        return await talk.say(() => this.heard(this.helper.call('discuss', { text, summary: draft.text })))
      },
      show: (note, call, line) => this.show(note, call, line),
      changes: () => 0,
      revert: async () => {},
    }
  }

  // For the line and the messages

  keepLayout(): void {
    this.save()
  }

  private save(): void {
    void this.saveData({ layout: this.layout, queue: this.kept })
  }

  noteOf({ call, note }: Edit): string | null {
    try {
      return this.desk.where(call)?.note ?? this.shelf.resolve(note ?? '')
    } catch {
      return null
    }
  }

  changes(seq: number): number {
    return this.desk.changes(seq)
  }

  async revert(seq: number): Promise<void> {
    const { undone, kept } = await this.desk.revert(seq)
    this.conversation.revert(undone)
    if (kept) new Notice(`${kept === 1 ? 'One change was' : `${kept} changes were`} left alone, since you have edited ${kept === 1 ? 'it' : 'them'} since.`, 8000)
  }

  async show(note: string | null, call?: string, line?: number): Promise<void> {
    const change = call ? this.desk.where(call) : undefined
    let path = change?.note ?? note ?? ''
    try {
      path = this.shelf.resolve(path)
    } catch {
      // Not a note the vault has.
    }
    await this.reveal(path, ({ state: { doc } }) => {
      const from = line && doc.line(Math.min(line, doc.lines)).from
      return change ?? (from === undefined ? null : { from, to: from })
    }, line)
  }

  /** Opens a note and shows a place in it. */
  private async reveal(note: string, place: (view: EditorView) => Range | null, line?: number): Promise<void> {
    const file = this.shelf.file(note)
    if (!file) return void new Notice('That note is not there any more.')
    await this.tabs.open(file.path, 'here', line)
    const view = this.shelf.editor(file.path)
    const at = view && place(view)
    if (!at) return
    const { length } = view.state.doc
    const [from, to] = [Math.min(at.from, length), Math.min(at.to, length)]
    view.dispatch({ effects: [EditorView.scrollIntoView(from, { y: 'center' }), freshen(view, from, to)] })
  }
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))
