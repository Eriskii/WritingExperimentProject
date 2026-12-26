/** The notes the writer has in front of them: which are open where, and opening and closing them. */
import type { App, TFile, WorkspaceLeaf } from 'obsidian'

/** Where a note opens: in a tab of its own, in a pane beside the writer's, or in their tab. */
export const WHERE = ['tab', 'beside', 'here'] as const
export type Where = (typeof WHERE)[number]

export interface Tab {
  /** The note or other file in it, or what kind of tab it is. */
  shows: string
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
  /** Closes a note's tabs, and says how many there were. */
  close(note: string): number
}

export class WorkspaceTabs implements Tabs {
  constructor(
    private readonly app: App,
    private readonly file: (note: string) => TFile | null,
  ) {}

  /** The file a tab shows. A tab that was not looked at yet has no view, but knows its file. */
  private shows(leaf: WorkspaceLeaf): string | null {
    const file = leaf.getViewState().state?.file
    return typeof file === 'string' ? file : null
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
      pane.push({ shows: this.shows(leaf) ?? `(${leaf.getDisplayText()})`, front: leaf.view.containerEl.isShown(), here: leaf === here })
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

  close(note: string): number {
    const open = this.leaves().filter((leaf) => this.shows(leaf) === note)
    for (const leaf of open) leaf.detach()
    return open.length
  }
}
