/** As much of Obsidian as the plugin uses, over a vault in memory. Only for tests. */
import { history } from '@codemirror/commands'
import { EditorState, StateField, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

type Options = { cls?: string; text?: string; attr?: Record<string, string | number> }
const helpers = {
  createEl(this: HTMLElement, tag: string, { cls, text, attr }: Options = {}) {
    const el = document.createElement(tag)
    if (cls) el.className = cls
    if (text) el.textContent = text
    for (const [name, value] of Object.entries(attr ?? {})) el.setAttribute(name, String(value))
    this.append(el)
    return el
  },
  createDiv(this: any, options?: Options) {
    return this.createEl('div', options)
  },
  createSpan(this: any, options?: Options) {
    return this.createEl('span', options)
  },
  empty(this: HTMLElement) {
    this.replaceChildren()
  },
  setText(this: HTMLElement, text: string) {
    this.textContent = text
  },
  addClass(this: HTMLElement, name: string) {
    this.classList.add(name)
  },
  removeClass(this: HTMLElement, name: string) {
    this.classList.remove(name)
  },
  toggleClass(this: HTMLElement, name: string, on: boolean) {
    this.classList.toggle(name, on)
  },
  hasClass(this: HTMLElement, name: string) {
    return this.classList.contains(name)
  },
  setAttr(this: HTMLElement, name: string, value: string) {
    this.setAttribute(name, value)
  },
  find(this: HTMLElement, selector: string) {
    return this.querySelector(selector)
  },
  findAll(this: HTMLElement, selector: string) {
    return [...this.querySelectorAll(selector)]
  },
  hide(this: HTMLElement) {
    this.style.display = 'none'
  },
  show(this: HTMLElement) {
    this.style.display = ''
  },
  isShown(this: HTMLElement) {
    return this.isConnected
  },
}
Object.assign(HTMLElement.prototype, helpers)
Object.assign(globalThis, { createDiv: (options?: Options) => (document.createElement('div') as any).createDiv(options) })

class Events {
  private listeners: [string, (...args: any[]) => void][] = []
  on(name: string, listener: (...args: any[]) => void) {
    this.listeners.push([name, listener])
  }
  trigger(name: string, ...args: unknown[]) {
    for (const [of, listener] of this.listeners) if (of === name) listener(...args)
  }
}

export class TFile {
  constructor(public path: string) {}
  get extension() {
    return this.path.split('.').at(-1)!
  }
  stat = { size: 2048 }
}

export class TFolder {
  constructor(readonly path: string) {}
}

export class FileSystemAdapter {
  constructor(private readonly base: string) {}
  getBasePath = () => this.base
}

export class Vault extends Events {
  readonly texts = new Map<string, string>()
  readonly files = new Map<string, TFile>()
  readonly configDir = '.obsidian'
  readonly adapter: FileSystemAdapter
  constructor(base: string, notes: Record<string, string>) {
    super()
    this.adapter = new FileSystemAdapter(base)
    for (const [note, text] of Object.entries(notes)) this.put(note, text)
  }
  private put(note: string, text: string) {
    this.files.set(note, new TFile(note))
    this.texts.set(note, text)
  }
  getAbstractFileByPath = (path: string) =>
    this.files.get(path) ?? ([...this.files.keys()].some((note) => note.startsWith(`${path}/`)) ? new TFolder(path) : null)
  rename(from: string, to: string) {
    for (const [note, file] of [...this.files]) {
      if (note !== from && !note.startsWith(`${from}/`)) continue
      const text = this.texts.get(note)!
      this.files.delete(note)
      this.texts.delete(note)
      file.path = to + note.slice(from.length)
      this.files.set(file.path, file)
      this.texts.set(file.path, text)
      this.trigger('rename', file, note)
    }
  }
  getFiles = () => [...this.files.values()]
  cachedRead = async (file: TFile) => this.texts.get(file.path)!
  process = async (file: TFile, change: (text: string) => string) => void this.texts.set(file.path, change(this.texts.get(file.path)!))
  createFolder = async () => {}
  create = async (note: string, text: string) => this.put(note, text)
}

export const editorInfoField = StateField.define<{ file: TFile | null }>({ create: () => ({ file: null }), update: (value) => value })

export class Component {
  private loaded = false
  private children: Component[] = []
  private ends: (() => void)[] = []
  onload() {}
  onunload() {}
  load() {
    if (this.loaded) return
    this.loaded = true
    this.onload()
    for (const child of this.children) child.load()
  }
  unload() {
    for (const child of this.children) child.unload()
    for (const end of this.ends) end()
    this.onunload()
  }
  addChild<T extends Component>(child: T): T {
    this.children.push(child)
    if (this.loaded) child.load()
    return child
  }
  removeChild<T extends Component>(child: T): T {
    this.children.splice(this.children.indexOf(child), 1)
    child.unload()
    return child
  }
  register(end: () => void) {
    this.ends.push(end)
  }
  registerDomEvent(el: EventTarget, name: string, listener: (event: any) => void) {
    el.addEventListener(name, listener)
    this.register(() => el.removeEventListener(name, listener))
  }
  registerEvent() {}
}

export class ItemView extends Component {
  readonly containerEl = document.createElement('div')
  readonly contentEl = document.createElement('div')
  readonly app: App
  constructor(readonly leaf: WorkspaceLeaf) {
    super()
    this.app = leaf.app
    this.contentEl.className = 'view-content'
    this.containerEl.append(this.contentEl)
  }
}

export class MarkdownView extends ItemView {
  editor!: { cm: EditorView }
  file: TFile | null = null
  mode = 'source'
  getMode = () => this.mode
  show(file: TFile) {
    this.file = file
    this.editor?.cm.destroy()
    const { vault, workspace } = this.app
    const state = EditorState.create({
      doc: vault.texts.get(file.path),
      extensions: [
        history(),
        EditorView.lineWrapping,
        editorInfoField.init(() => ({ file })),
        workspace.extensions,
        EditorView.updateListener.of((update) => update.docChanged && vault.texts.set(file.path, update.state.doc.toString())),
      ],
    })
    this.editor = { cm: new EditorView({ parent: this.contentEl, state }) }
  }
}

/** The tabs of one pane, of which one shows. */
class Pane {
  readonly el = document.createElement('div')
  readonly leaves: WorkspaceLeaf[] = []
  select(leaf: WorkspaceLeaf) {
    this.el.replaceChildren(...(leaf.view ? [leaf.view.containerEl] : []))
  }
}

export class WorkspaceLeaf {
  view!: ItemView
  type = ''
  eState: unknown
  constructor(
    readonly app: App,
    readonly parent: Pane,
  ) {}
  async setViewState({ type }: { type: string }) {
    this.type = type
    this.view = this.app.workspace.views.get(type)!(this)
  }
  pinned = false
  getViewState = () => ({ type: this.type, pinned: this.pinned || undefined, state: { file: (this.view as MarkdownView).file?.path } })
  setEphemeralState = (state: unknown) => void (this.eState = state)
  getDisplayText = () => 'New tab'
  async openFile(file: TFile, { active, eState }: { active?: boolean; eState?: unknown } = {}) {
    if (!(this.view instanceof MarkdownView)) await this.setViewState({ type: 'markdown' })
    ;(this.view as MarkdownView).show(file)
    this.eState = eState
    const { workspace } = this.app
    if (active ?? true) workspace.setActiveLeaf(this)
    workspace.trigger('file-open', file)
  }
  detach() {
    const { leaves } = this.parent
    leaves.splice(leaves.indexOf(this), 1)
    this.view.containerEl.remove()
    if (leaves[0]) this.parent.select(leaves[0])
    this.app.workspace.closed(this)
  }
}

export class Workspace extends Events {
  readonly panes: Pane[] = []
  readonly extensions: Extension[] = []
  readonly views = new Map<string, (leaf: WorkspaceLeaf) => ItemView>([['markdown', (leaf) => new MarkdownView(leaf)],
    ['empty', (leaf) => new ItemView(leaf)],
  ])
  private active: WorkspaceLeaf | null = null
  constructor(
    private readonly app: App,
    readonly main: HTMLElement,
  ) {
    super()
  }
  private leaf(pane?: Pane) {
    if (!pane) {
      pane = new Pane()
      this.panes.push(pane)
      this.main.append(pane.el)
    }
    const leaf = new WorkspaceLeaf(this.app, pane)
    pane.leaves.push(leaf)
    return leaf
  }
  iterateRootLeaves = (each: (leaf: WorkspaceLeaf) => void) => this.panes.flatMap(({ leaves }) => leaves).forEach(each)
  getLeavesOfType = (type: string) => this.panes.flatMap(({ leaves }) => leaves).filter((leaf) => leaf.type === type)
  getLeaf = (kind?: unknown) => (this.active ? (kind === 'tab' ? this.leaf(this.active.parent) : this.active) : this.leaf())
  createLeafBySplit = () => (this.active = this.leaf())
  getMostRecentLeaf = () => this.active
  getActiveViewOfType = (type: any) => (this.active?.view instanceof type ? this.active!.view : null)
  revealLeaf = async (leaf: WorkspaceLeaf) => leaf.parent.select(leaf)
  setActiveLeaf(leaf: WorkspaceLeaf) {
    this.active = leaf
    leaf.parent.select(leaf)
    this.trigger('active-leaf-change', leaf)
  }
  closed(leaf: WorkspaceLeaf) {
    if (this.active === leaf) this.active = leaf.parent.leaves[0] ?? null
    this.trigger('layout-change')
  }
  detachLeavesOfType() {}
  onLayoutReady = (ready: () => void) => ready()
}

export class App {
  readonly vault: Vault
  readonly workspace: Workspace
  readonly metadataCache = {
    getFirstLinkpathDest: (name: string) => this.vault.getFiles().find((file) => file.path.split('/').at(-1) === `${name}.md`) ?? null,
  }
  readonly fileManager = {
    trashFile: async (file: TFile) => void this.vault.files.delete(file.path),
    renameFile: async (file: TFile | TFolder, to: string) => this.vault.rename(file.path, to),
  }
  constructor(base: string, notes: Record<string, string>, main: HTMLElement) {
    this.vault = new Vault(base, notes)
    this.workspace = new Workspace(this, main)
  }
}

export class Plugin extends Component {
  readonly commands = new Map<string, () => void>()
  settingTabs: PluginSettingTab[] = []
  data: unknown = null
  constructor(
    readonly app: App,
    readonly manifest: { dir: string },
  ) {
    super()
  }
  addSettingTab(tab: PluginSettingTab) {
    this.settingTabs.push(tab)
  }
  loadData = async () => this.data
  saveData = async (data: unknown) => void (this.data = JSON.parse(JSON.stringify(data)))
  registerEditorExtension(extension: Extension) {
    this.app.workspace.extensions.push(extension)
  }
  addRibbonIcon() {}
  addCommand({ id, callback }: { id: string; callback: () => void }) {
    this.commands.set(id, callback)
  }
}

export class PluginSettingTab {
  readonly containerEl = document.createElement('div')
  constructor(readonly app: App) {}
}

export class Setting {
  readonly settingEl: HTMLElement
  private readonly info: HTMLElement
  private readonly control: HTMLElement
  constructor(parent: HTMLElement) {
    this.settingEl = parent.createDiv({ cls: 'setting-item' })
    this.info = this.settingEl.createDiv({ cls: 'setting-item-info' })
    this.control = this.settingEl.createDiv({ cls: 'setting-item-control' })
  }
  setName(text: string) {
    this.info.createDiv({ cls: 'setting-item-name', text })
    return this
  }
  setDesc(text: string) {
    this.info.createDiv({ cls: 'setting-item-description', text })
    return this
  }
  addButton(set: (button: any) => void) {
    const el = this.control.createEl('button')
    const button = { setButtonText: (text: string) => (el.setText(text), button), setClass: (name: string) => (el.classList.add(name), button), onClick: (run: () => void) => (el.addEventListener('click', run), button) }
    set(button)
    return this
  }
  addDropdown(set: (dropdown: any) => void) {
    const el = this.control.createEl('select', { cls: 'dropdown' })
    const dropdown = {
      addOption: (value: string, text: string) => (el.append(new Option(text, value)), dropdown),
      setValue: (value: string) => ((el.value = value), dropdown),
      onChange: (run: (value: string) => void) => (el.addEventListener('change', () => run(el.value)), dropdown),
    }
    set(dropdown)
    return this
  }
}

export class Modal {
  readonly modalEl = document.createElement('div')
  readonly titleEl: HTMLElement
  readonly contentEl: HTMLElement
  constructor(readonly app: App) {
    this.modalEl.className = 'modal'
    this.titleEl = (this.modalEl as any).createDiv({ cls: 'modal-title' })
    this.contentEl = (this.modalEl as any).createDiv({ cls: 'modal-content' })
  }
  onOpen() {}
  onClose() {}
  setTitle(text: string) {
    this.titleEl.textContent = text
  }
  open() {
    document.body.append(this.modalEl)
    this.onOpen()
  }
  close() {
    this.modalEl.remove()
    this.onClose()
  }
}

export class Notice {
  static readonly shown: string[] = []
  constructor(text: string) {
    Notice.shown.push(text)
  }
}

export function debounce(run: () => void, wait: number) {
  let waiting: ReturnType<typeof setTimeout> | undefined
  const soon = () => {
    clearTimeout(waiting)
    waiting = setTimeout(run, wait)
  }
  return Object.assign(soon, { cancel: () => clearTimeout(waiting) })
}

export const Platform = { isMacOS: true }
export const MarkdownRenderer = { render: async (_app: App, text: string, el: HTMLElement) => void el.createEl('p', { text }) }
export const setTooltip = (el: HTMLElement, text: string) => el.setAttribute('aria-label', text)
export function setIcon(el: HTMLElement) {
  el.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>'
}
