/**
 * Writing with an agent in Obsidian. A `!!command!!` in a note, or a message beside it, goes to
 * the vault's one agent, which the helper (agent/) runs; its tools come back here, to the
 * notes.
 */
import { join } from 'node:path'
import { isolateHistory } from '@codemirror/commands'
import { EditorView } from '@codemirror/view'
import { FileSystemAdapter, MarkdownView, Notice, Plugin, TFile } from 'obsidian'
import { answer } from './answers'
import { commands, type Command } from './commands'
import { Conversation, type Edit } from './conversation'
import { Desk } from './desk'
import { Helper } from './helper'
import { freshen, marks } from './marks'
import { lineAt } from './positions'
import { PromptModal } from './prompt'
import type { Context, Entry, HelperEvent, Place, Prompt } from './protocol'
import { Rail, type Actions } from './rail'
import { Settings } from './settings'
import { WorkspaceTabs } from './tabs'
import { editorOf, VaultShelf } from './vault'

/** How much of the text around a mark a message carries. */
const BEFORE = 1200
const AFTER = 400

export default class WritingExperiment extends Plugin implements Actions {
  readonly conversation = new Conversation()
  layout = { open: false, width: 340 }
  private shelf!: VaultShelf
  private desk!: Desk
  private tabs!: WorkspaceTabs
  private helper!: Helper
  private tab!: Settings
  private rail!: Rail
  private nextMark = 1
  /** Settles once the conversation so far is known, and with it which marks are taken. */
  private recalled = Promise.resolve()
  /** What the helper tells is taken in one at a time, since taking text back can wait on a file. */
  private events = Promise.resolve()

  override async onload(): Promise<void> {
    const { adapter } = this.app.vault
    if (!(adapter instanceof FileSystemAdapter)) return
    const vault = adapter.getBasePath()
    this.layout = { ...this.layout, ...(await this.loadData())?.layout }
    this.shelf = new VaultShelf(this.app)
    this.desk = new Desk(this.shelf)
    this.tabs = new WorkspaceTabs(this.app, (note) => this.shelf.file(note))
    this.helper = new Helper({
      program: join(vault, this.manifest.dir ?? '', 'writing-experiment-agent'),
      vault,
      event: (event) => (this.events = this.events.then(() => this.take(event)).catch((error) => console.error(error))),
      answer: (question) => answer(question, this.desk, this.shelf, this.tabs),
    })
    this.tab = new Settings(this.app, this, this.helper, () => this.startOver())
    this.addSettingTab(this.tab)
    this.registerEditorExtension([
      marks,
      commands((view, command) => void this.command(view, command)),
      EditorView.updateListener.of((update) => {
        const note = update.docChanged && this.shelf.noteOf(update.view)
        // A note open twice is followed in one of its editors; Obsidian copies its changes to the other.
        if (note && this.shelf.editor(note) === update.view) this.desk.moved(note, update.changes)
      }),
    ])
    this.registerEvent(this.app.vault.on('rename', (file, from) => file instanceof TFile && this.desk.renamed(from, file.path)))
    this.addRibbonIcon('feather', 'Messages with the writing agent', () => this.messages(() => this.rail.toggle()))
    this.addCommand({ id: 'messages', name: 'Open or close the messages', callback: () => this.messages(() => this.rail.toggle()) })
    this.addCommand({ id: 'talk', name: 'Write a message to the agent', callback: () => this.messages(() => this.rail.open(true, true)) })
    this.addCommand({ id: 'prompt', name: 'Show the agent’s prompt', callback: () => void this.showPrompt() })
    this.addCommand({ id: 'stop', name: 'Stop the agent', callback: () => this.stop() })
    this.app.workspace.onLayoutReady(() => {
      // Where the messages were before they moved into the note.
      this.app.workspace.detachLeavesOfType('writing-experiment-project')
      this.rail = this.addChild(new Rail(this.app, this))
      this.rail.open(this.layout.open)
      this.recalled = this.recall()
    })
  }

  override onunload(): void {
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
    this.conversation.fail(message(error))
    this.rail.open(true)
  }

  // From the helper

  private async take(event: HelperEvent): Promise<void> {
    if (event.event === 'writes') return this.desk.stream(event)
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
  private place(view: EditorView, note: string, at: number, waiting: boolean): Place {
    const mark = `@${this.nextMark++}`
    this.desk.mark(mark, note, at, waiting)
    const { doc } = view.state
    return {
      note,
      line: lineAt(doc.toString(), at),
      mark,
      before: doc.sliceString(Math.max(0, at - BEFORE), at),
      after: doc.sliceString(at, Math.min(doc.length, at + AFTER)),
    }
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
    const place = this.place(view, note, from, true)
    try {
      await this.helper.call('send', { kind: 'command', text, place })
    } catch (error) {
      // Nothing was asked of the agent, so the command goes back to where it was.
      const mark = this.desk.markAt(place.mark)
      if (mark && this.shelf.editor(mark.note) === view) view.dispatch({ changes: { from: mark.at, insert: written } })
      this.desk.unmark(place.mark)
      this.fail(error)
    }
  }

  async send(text: string): Promise<boolean> {
    await this.recalled
    // The note the writer was last in, wherever their cursor is in it.
    const last = this.app.workspace.getMostRecentLeaf()?.view
    const view = last instanceof MarkdownView && last.getMode() === 'source' ? editorOf(last) : null
    const note = view && this.shelf.noteOf(view)
    const place = view && note ? this.place(view, note, view.state.selection.main.head, false) : null
    try {
      await this.helper.call('send', { kind: 'message', text, place })
      return true
    } catch (error) {
      this.fail(error)
      return false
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

  private async startOver(): Promise<void> {
    await this.helper.call('start-over')
    this.desk.forget()
    this.conversation.load([], false, null)
  }

  // For the line and the messages

  keepLayout(): void {
    void this.saveData({ layout: this.layout })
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
    let file: TFile | null = null
    try {
      file = this.shelf.file(change?.note ?? this.shelf.resolve(note ?? ''))
    } catch {
      // Not a note the vault has.
    }
    if (!file) return void new Notice('That note is not there any more.')
    await this.tabs.open(file.path, 'here', line)
    const view = this.shelf.editor(file.path)
    if (!view) return
    const { doc } = view.state
    const from = change ? Math.min(change.from, doc.length) : line ? doc.line(Math.min(line, doc.lines)).from : null
    if (from === null) return
    const to = change ? Math.min(change.to, doc.length) : from
    view.dispatch({ effects: [EditorView.scrollIntoView(from, { y: 'center' }), freshen(view, from, to)] })
  }
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))
