/** The shelf as Obsidian has it: its vault's text notes, and the editors they are open in. */
import type { EditorView } from '@codemirror/view'
import { editorInfoField, MarkdownView, TFile, TFolder, type App } from 'obsidian'
import { folderPath, notePath, type Shelf } from './shelf'

/** The CodeMirror editor under Obsidian's, which its API leaves out. */
export const editorOf = (view: MarkdownView): EditorView => (view.editor as unknown as { cm: EditorView }).cm

export class VaultShelf implements Shelf {
  constructor(private readonly app: App) {}

  /** The note an editor holds. */
  noteOf(view: EditorView): string | null {
    return view.state.field(editorInfoField, false)?.file?.path ?? null
  }

  file(note: string): TFile | null {
    const file = this.app.vault.getAbstractFileByPath(note)
    return file instanceof TFile ? file : null
  }

  resolve(name: string): string {
    const plain = name.trim().replace(/^\[\[([^\]|#]+).*\]\]$/, '$1')
    const path = notePath(plain, this.app.vault.configDir)
    if (this.file(path)) return path
    // A name without its folder, as links between notes have it.
    const linked = plain.includes('/') ? null : this.app.metadataCache.getFirstLinkpathDest(plain, '')
    return linked && ['md', 'txt'].includes(linked.extension) ? linked.path : path
  }

  path(name: string): string {
    return notePath(name, this.app.vault.configDir)
  }

  folder(name: string): string {
    return folderPath(name, this.app.vault.configDir)
  }

  exists(note: string): boolean {
    return this.file(note) !== null
  }

  hasFolder(folder: string): boolean {
    return !folder || this.app.vault.getAbstractFileByPath(folder) instanceof TFolder
  }

  editor(note: string): EditorView | null {
    for (const { view } of this.app.workspace.getLeavesOfType('markdown')) {
      // In reading view the editor behind it is not the note's text; its file is.
      if (view instanceof MarkdownView && view.file?.path === note && view.getMode() === 'source') return editorOf(view)
    }
    return null
  }

  async text(note: string): Promise<string | null> {
    const file = this.file(note)
    return file && (await this.app.vault.cachedRead(file))
  }

  async change(note: string, change: (text: string) => string): Promise<void> {
    const file = this.file(note)
    if (!file) throw new Error(`There is no note ${note}.`)
    await this.app.vault.process(file, change)
  }

  /** Makes the folder something is to be in, unless it is there. */
  private async folderFor(path: string): Promise<void> {
    const folder = path.slice(0, Math.max(0, path.lastIndexOf('/')))
    if (!this.hasFolder(folder)) await this.app.vault.createFolder(folder)
  }

  async create(note: string, text: string): Promise<void> {
    await this.folderFor(note)
    await this.app.vault.create(note, text)
  }

  async move(from: string, to: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(from)
    if (!file) throw new Error(`There is no ${from}.`)
    await this.folderFor(to)
    await this.app.fileManager.renameFile(file, to)
  }

  async remove(note: string): Promise<void> {
    const file = this.file(note)
    if (file) await this.app.fileManager.trashFile(file)
  }

  list(folder?: string | null): { note: string; size: number }[] {
    const inside = folder?.trim().replace(/^\.?\/+|\/+$/g, '')
    return this.app.vault
      .getFiles()
      .filter((file) => ['md', 'txt'].includes(file.extension) && (!inside || file.path.startsWith(`${inside}/`)))
      .map((file) => ({ note: file.path, size: file.stat.size }))
      .sort((a, b) => a.note.localeCompare(b.note, undefined, { numeric: true }))
  }
}
