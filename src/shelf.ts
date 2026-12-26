/** The way to the vault's notes: the editor a note is open in, or its file. */
import type { EditorView } from '@codemirror/view'

export interface Shelf {
  /**
   * The note a name means, or an error saying why there is none it could mean. The note may not
   * exist yet. Every note the agent names goes through here, so nothing outside the vault's
   * notes can be reached.
   */
  resolve(name: string): string
  /** The path a new name stands for: never another note that happens to have it. */
  path(name: string): string
  /** The path of a folder, whether or not it exists; empty for the vault itself. */
  folder(name: string): string
  exists(note: string): boolean
  hasFolder(folder: string): boolean
  /** The editor a note is open in, when it is being edited. */
  editor(note: string): EditorView | null
  /** The text in a note's file; null when there is no such note. */
  text(note: string): Promise<string | null>
  /** Changes a note's file: `change` gets its text as it is and returns the new one. */
  change(note: string, change: (text: string) => string): Promise<void>
  create(note: string, text: string): Promise<void>
  /** Moves or renames a note or a folder, with the links to it. */
  move(from: string, to: string): Promise<void>
  /** Puts a note in the trash. */
  remove(note: string): Promise<void>
  /** The notes, or those in a folder, with their sizes in bytes. */
  list(folder?: string | null): { note: string; size: number }[]
}

const KINDS = ['md', 'txt']

/**
 * A path as the vault has it. It is the vault's own: nothing above it, nothing absolute, and no
 * hidden folders (Obsidian's settings and plugins live in one).
 */
function vaultPath(name: string, configFolder: string, what: string): string {
  const path = name.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/{2,}/g, '/')
  if (path.startsWith('/') || /^[a-z]:/i.test(path) || `${path}/`.startsWith(`${configFolder}/`) || path.split('/').some((part) => part.startsWith('.'))) {
    throw new Error(`${name} is not a ${what} in this vault.`)
  }
  return path
}

/** The folder a path means; empty for the vault itself, which is `/`. */
export function folderPath(name: string, configFolder: string): string {
  return /^[./\\]?$/.test(name.trim()) ? '' : vaultPath(name, configFolder, 'folder').replace(/\/$/, '')
}

/** The note a path means: only text notes. */
export function notePath(name: string, configFolder: string): string {
  const path = vaultPath(name, configFolder, 'note')
  if (!path || path.endsWith('/')) throw new Error('Give a note, such as `Chapters/3.md`.')
  const parts = path.split('/')
  const kind = /\.([a-z0-9]{1,8})$/i.exec(parts[parts.length - 1])?.[1].toLowerCase()
  if (kind && KINDS.includes(kind)) return path
  if (kind && /^(canvas|base|pdf|png|jpe?g|gif|svg|webp|mp[34]|wav|m4a|js|json|css|html?|sh|py)$/.test(kind)) {
    throw new Error(`${name} is not a text note.`)
  }
  return `${path}.md`
}
