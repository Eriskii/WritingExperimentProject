/** The notes the writer has in front of them: which are open where, and opening and closing them. */
import type { App, TFile, WorkspaceLeaf } from 'obsidian'

/** Where a note opens: in a tab of its own, in a pane beside the writer's, or in their tab. */
export const WHERE = ['tab', 'beside', 'here'] as const
export type Where = (typeof WHERE)[number]

export interface Tab {
  /** The path of the note or other file in it, or its title in brackets. */
  shows: string
  /** Pinned tabs stay when all are closed, as with Obsidian's own Close all. */
  pinned: boolean
  /** It is the one of its pane that can be seen. */
  front: boolean
  /** The writer is in it, or was last. */
  here: boolean
}

export interface Tabs {
  /** The tabs of each pane. */
  panes(): Tab[][]
  /** Shows a note, from a line on if one is given. The writer's cursor stays where it is. */
  open(note: string, where: Where, line?: number): Promise<void>
  /** Closes the tabs that show something, `all`, or all `others` than the writer's. Gives what they showed, and what stays open for being pinned. */
  close(which: string): { closed: string[]; pinned: string[] }
}

export class WorkspaceTabs implements Tabs {
  constructor(
    private readonly app: App,
    private readonly file: (note: string) => TFile | null,
  ) {}

  /** What a tab shows. A tab that was not looked at yet has no view, but knows its file. */
  private shows(leaf: WorkspaceLeaf): string {
    const file = leaf.getViewState().state?.file
    return typeof file === 'string' ? file : `(${leaf.getDisplayText()})`
  }

  private leaves(): WorkspaceLeaf[] {
    const leaves: WorkspaceLeaf[] = []
    this.app.workspace.iterateRootLeaves((leaf) => void leaves.push(leaf))
    return leaves
  }

  panes(): Tab[][] {
    const here = this.app.workspace.getMostRecentLeaf()
    const panes = new Map<unknown, Tab[]>()
    for (const leaf of this.leaves()) {
      const pane = panes.get(leaf.parent) ?? []
      panes.set(leaf.parent, pane)
      const pinned = Boolean(leaf.getViewState().pinned)
      pane.push({ shows: this.shows(leaf), pinned, front: leaf.view.containerEl.isShown(), here: leaf === here })
    }
    return [...panes.values()]
  }

  async open(note: string, where: Where, line?: number): Promise<void> {
    const file = this.file(note)
    if (!file) throw new Error(`There is no note ${note}.`)
    const { workspace } = this.app
    const here = workspace.getMostRecentLeaf()
    const eState = line ? { line: line - 1 } : undefined
    // Where it is open already will do, unless it is to be beside a tab of the same pane.
    const open = this.leaves().filter((leaf) => this.shows(leaf) === note && (where !== 'beside' || leaf.parent !== here?.parent))
    const found = open.find((leaf) => leaf === here) ?? open[0]
    if (found) {
      await workspace.revealLeaf(found)
      if (eState) found.setEphemeralState(eState)
      // In a pane of its own it can be seen without the writer leaving theirs.
      if (found.parent === here?.parent) workspace.setActiveLeaf(found, { focus: false })
      return
    }
    const beside = where === 'beside' && here
    const leaf = beside ? workspace.createLeafBySplit(here, 'vertical') : workspace.getLeaf(where !== 'here' && here ? 'tab' : false)
    await leaf.openFile(file, { active: false, eState })
    // A new pane takes over from the writer's, which gets it back.
    workspace.setActiveLeaf(beside || leaf, { focus: false })
  }

  close(which: string): { closed: string[]; pinned: string[] } {
    const here = this.app.workspace.getMostRecentLeaf()
    const many = which === 'all' || which === 'others'
    const meant = this.leaves().filter((leaf) => (many ? which === 'all' || leaf !== here : this.shows(leaf) === which))
    const pinned = many ? meant.filter((leaf) => leaf.getViewState().pinned) : []
    const closing = meant.filter((leaf) => !pinned.includes(leaf))
    const shown = (leaves: WorkspaceLeaf[]) => leaves.map((leaf) => this.shows(leaf))
    const done = { closed: shown(closing), pinned: shown(pinned) }
    for (const leaf of closing) leaf.detach()
    return done
  }
}
