/** Commands in the text: `!!like this!!` runs when its closing `!!` is typed, and `!~like this!!` waits for the next one that does. */
import { syntaxTree } from '@codemirror/language'
import type { EditorState, Extension } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view'

const FENCE = '!!'
/** What a command to be sent later opens with. It closes like any other. */
const LATER = '!~'

export interface Command {
  from: number
  to: number
  text: string
  later: boolean
}

/** Where a command could begin: at the start of a line, or after a space, an opening quote, a bracket or a dash. */
const opens = (line: string, at: number): boolean => at === 0 || /[\s("'“‘[{—–-]/.test(line[at - 1])

/**
 * The start of the command still open at `end`. A `!!` after a word is just emphasis, and so is
 * one before a space, so shouting in dialogue starts nothing.
 */
function opening(line: string, end: number): number | null {
  const before = (at: number) => (at < 0 ? -1 : Math.max(line.lastIndexOf(FENCE, at), line.lastIndexOf(LATER, at)))
  for (let at = before(end - FENCE.length); at >= 0; at = before(at - 1)) {
    if (opens(line, at) && /[^\s!]/.test(line[at + FENCE.length] ?? '')) return at
  }
  return null
}

/** The command whose closing `!!` ends at `column` of a line. */
export function commandAt(line: string, column: number): Command | null {
  if (!line.slice(0, column).endsWith(FENCE)) return null
  const close = column - FENCE.length
  const from = opening(line, close)
  if (from === null || from + FENCE.length >= close) return null
  const text = line.slice(from + FENCE.length, close)
  // "!!Stop !!" is someone about to say more.
  return text.includes(FENCE) || /\s$/.test(text) ? null : { from, to: column, text, later: line.startsWith(LATER, from) }
}

function inCode(state: EditorState, at: number): boolean {
  for (let node = syntaxTree(state).resolveInner(at, 1); ; node = node.parent) {
    if (/code/i.test(node.name)) return true
    if (!node.parent) return false
  }
}

const typing = Decoration.mark({ class: 'wep-typing' })

/** The command being typed, styled until it closes. */
function open(view: EditorView): DecorationSet {
  const { state } = view
  const head = state.selection.main.head
  const line = state.doc.lineAt(head)
  const from = opening(line.text, head - line.from + FENCE.length)
  if (from === null || from + line.from >= head) return Decoration.none
  if (line.text.slice(from + FENCE.length, head - line.from).includes(FENCE) || inCode(state, line.from + from)) return Decoration.none
  return Decoration.set(typing.range(line.from + from, head))
}

export function commands(run: (view: EditorView, command: Command) => void): Extension {
  return [
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet
        constructor(view: EditorView) {
          this.decorations = open(view)
        }
        update(update: ViewUpdate) {
          if (update.docChanged || update.selectionSet) this.decorations = open(update.view)
        }
      },
      { decorations: (plugin) => plugin.decorations },
    ),
    EditorView.updateListener.of((update) => {
      // Only typing runs a command: not pasting, undoing, syncing, or the agent's own writing.
      if (!update.docChanged || !update.transactions.some((transaction) => transaction.isUserEvent('input.type'))) return
      const { state, view } = update
      const head = state.selection.main.head
      const line = state.doc.lineAt(head)
      const found = commandAt(line.text, head - line.from)
      if (!found || inCode(state, line.from + found.from)) return
      const command = { ...found, from: line.from + found.from, to: line.from + found.to }
      // The editor takes no changes in the middle of an update.
      queueMicrotask(() => {
        if (view.state.sliceDoc(command.from, command.to) === `${command.later ? LATER : FENCE}${command.text}${FENCE}`) run(view, command)
      })
    }),
  ]
}
