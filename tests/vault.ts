/** A vault in memory: notes, some of them open in real editors, and the desk that works on them. */
import { history, redo, undo } from '@codemirror/commands'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { Desk } from '../src/desk'
import { marks } from '../src/marks'
import { folderPath, notePath, type Shelf } from '../src/shelf'
import type { Writes } from '../src/protocol'

export class Vault implements Shelf {
  readonly files = new Map<string, string>()
  readonly trashed: string[] = []
  readonly editors = new Map<string, EditorView>()
  readonly desk = new Desk(this)

  constructor(notes: Record<string, string>) {
    for (const [note, text] of Object.entries(notes)) this.files.set(note, text)
  }

  open(note: string, extensions: Extension = []): EditorView {
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: this.files.get(note),
        extensions: [
          history(),
          marks,
          extensions,
          EditorView.updateListener.of((update) => {
            if (!update.docChanged) return
            // It may have been moved since it was opened.
            const [name] = [...this.editors].find(([, editor]) => editor === update.view)!
            this.files.set(name, update.state.doc.toString())
            this.desk.moved(name, update.changes)
          }),
        ],
      }),
    })
    this.editors.set(note, view)
    return view
  }

  close(note: string): void {
    this.editors.get(note)?.destroy()
    this.editors.delete(note)
  }

  resolve = (name: string) => notePath(name, '.obsidian')
  path = (name: string) => notePath(name, '.obsidian')
  folder = (name: string) => folderPath(name, '.obsidian')
  hasFolder = (folder: string) => !folder || [...this.files.keys()].some((note) => note.startsWith(`${folder}/`))
  move = async (from: string, to: string) => {
    for (const [note, text] of [...this.files]) {
      if (note !== from && !note.startsWith(`${from}/`)) continue
      const moved = to + note.slice(from.length)
      this.files.delete(note)
      this.files.set(moved, text)
      const editor = this.editors.get(note)
      if (editor) this.editors.set(moved, editor)
      this.editors.delete(note)
      this.desk.renamed(note, moved)
    }
  }
  exists = (note: string) => this.files.has(note)
  editor = (note: string) => this.editors.get(note) ?? null
  text = async (note: string) => this.files.get(note) ?? null
  change = async (note: string, change: (text: string) => string) => void this.files.set(note, change(this.files.get(note)!))
  create = async (note: string, text: string) => void this.files.set(note, text)
  remove = async (note: string) => {
    this.files.delete(note)
    this.trashed.push(note)
  }
  list = (folder?: string | null) =>
    [...this.files].filter(([note]) => !folder || note.startsWith(`${folder}/`)).map(([note, text]) => ({ note, size: text.length }))
}

/** Types text into a view at a position, as the writer would. */
export function type(view: EditorView, at: number, text: string): void {
  for (const [index, character] of [...text].entries()) {
    const from = at + index
    view.dispatch({ changes: { from, insert: character }, selection: { anchor: from + 1 }, userEvent: 'input.type' })
  }
}

export const textOf = (view: EditorView): string => view.state.doc.toString()
export { redo, undo }

/** The pieces a model's call arrives in. */
export function pieces(call: string, tool: 'write' | 'edit', args: Record<string, string>, size = 5): Writes[] {
  return Object.entries(args).flatMap(([field, value]) => {
    const parts = value.match(new RegExp(`[^]{1,${size}}`, 'g')) ?? ['']
    return parts.map((text, index) => ({ call, tool, field, text, done: index === parts.length - 1 }))
  })
}
