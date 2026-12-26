/**
 * Compacting by hand: the agent's summary, before it takes the conversation's place. The writer
 * and the agent can both change it, and talk about it below. What stands in it when the writer
 * confirms is what the agent goes on with.
 */
import { defaultKeymap, history, historyKeymap, isolateHistory } from '@codemirror/commands'
import { Compartment, EditorState, Transaction } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { Component, type App } from 'obsidian'
import { SideTalk } from './conversation'
import { freshen, marks } from './marks'
import { Messages, type Talk } from './messages'
import { applied, changeSet, findPassage } from './positions'
import type { SummaryChange, TalkEvent } from './protocol'
import { changesBetween } from './revise'

/** The summary, and what is said about it. */
export class Draft {
  readonly talk = new SideTalk()
  readonly editor: EditorView
  /** The agent is still writing it, and nobody can change it yet. */
  writing = true
  /** Told when the text changes. */
  changed = () => {}
  private readonly locked = new Compartment()

  constructor() {
    this.editor = new EditorView({
      extensions: [
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ 'aria-label': 'Summary', spellcheck: 'true' }),
        EditorView.updateListener.of((update) => update.docChanged && this.changed()),
        this.locked.of(EditorState.readOnly.of(true)),
        marks,
      ],
    })
    this.talk.take({ event: 'state', state: 'running', error: null })
  }

  get text(): string {
    return this.editor.state.doc.toString()
  }

  take(event: TalkEvent): void {
    // Its first words are the summary itself.
    if (this.writing && event.event === 'says') return this.put(this.text + event.text)
    if (this.writing && event.event === 'retry') return this.put('')
    this.talk.take(event)
  }

  /** The agent has written it. */
  written(text: string): void {
    this.put(text)
    this.writing = false
    this.editor.dispatch({ effects: this.locked.reconfigure([]) })
    this.talk.take({ event: 'state', state: 'idle', error: null })
    this.changed()
  }

  /** Changes it as the agent's tools ask, and gives it as it was and as it is. */
  change(change: SummaryChange): { before: string; after: string } {
    const before = this.text
    if ('text' in change) {
      if (typeof change.text !== 'string') throw new Error('Give `to`, and then `text`.')
      this.put(change.text.trim(), true)
    } else if ('old' in change) {
      if (typeof change.old !== 'string' || typeof change.new !== 'string') throw new Error('Give `note`, `old` and `new`.')
      const at = findPassage(before, change.old)
      if (at === 'missing') throw new Error('The summary has no such passage. `read` it to see how it stands now.')
      if (at === 'several') throw new Error('The summary has that passage more than once. Give more of the text around it in `old`.')
      this.put(applied(before, { ...at, insert: change.new }), true)
    }
    return { before, after: this.text }
  }

  /** Makes the text read so, touching only the words that differ. One undo takes a `step` back. */
  private put(text: string, step = false): void {
    const { editor } = this
    const before = this.text
    if (text === before) return
    const added = text.startsWith(before) && { from: before.length, to: before.length, insert: text.slice(before.length) }
    const changes = changeSet(added || changesBetween(before, text), before.length)
    const effects: ReturnType<typeof freshen>[] = []
    changes.iterChanges((_from, _to, from, to) => {
      if (step && !effects.length) effects.push(EditorView.scrollIntoView(from, { y: 'nearest', yMargin: 40 }))
      effects.push(freshen(editor, from, to))
    })
    editor.dispatch({ changes, effects, annotations: step ? isolateHistory.of('full') : Transaction.addToHistory.of(false) })
  }
}

/** What the writer can do with a draft. */
export interface Summing extends Talk {
  /** What the conversation it takes the place of holds, in tokens. */
  replaces: number
  confirm(): Promise<void>
  cancel(): Promise<void>
}

/** A number of tokens, in short. */
export const count = (number: number) => (number < 1000 ? String(number) : number < 999_500 ? `${Math.round(number / 1000)}k` : `${+(number / 1e6).toFixed(1)}M`)

/** Shows a draft where the messages are. */
export class SummaryView extends Component {
  readonly messages: Messages

  constructor(app: App, parent: HTMLElement, draft: Draft, summing: Summing) {
    super()
    const el = parent.createDiv({ cls: 'wep-messages wep-summary' })
    this.register(() => el.remove())
    const head = el.createDiv({ cls: 'wep-head' })
    head.createDiv({ cls: 'wep-title', text: 'Summary' })
    const cancel = head.createEl('button', { text: 'Cancel' })
    const confirm = head.createEl('button', { cls: 'mod-cta', text: 'Compact' })
    const about = el.createDiv({ cls: 'wep-summary-about' })
    el.createDiv({ cls: 'wep-summary-text' }).append(draft.editor.dom)
    this.messages = this.addChild(new Messages(app, el, summing, { hint: 'Ask for changes' }))
    this.registerDomEvent(cancel, 'click', () => void summing.cancel())
    this.registerDomEvent(confirm, 'click', () => void summing.confirm())
    const show = () => {
      // As it is while the agent is changing it is not what the writer has read.
      confirm.disabled = draft.talk.running || !draft.text.trim()
      const size = count(Math.max(1, Math.round(draft.text.length / 4)))
      about.setText(
        draft.writing
          ? 'The agent is summing up the conversation.'
          : `This takes the place of the conversation: about ${size} tokens instead of ${count(summing.replaces)}. Edit it here, or ask for changes below.`,
      )
    }
    draft.changed = show
    this.register(draft.talk.on(show))
    show()
  }
}
