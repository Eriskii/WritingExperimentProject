/**
 * The line down the right of a note: the agent's context window, filling from the top. Its
 * stretches are what the agent read, thought and was told, as long as the room they take, with a
 * dot for each change it made to a note, or for several close together. It is also the edge of the message area, which slides out
 * from behind it.
 */
import type { EditorView } from '@codemirror/view'
import { Component, MarkdownView, setIcon, setTooltip, type App } from 'obsidian'
import { AsideView, type Siding } from './aside'
import type { Edit, Kind, Line, Stretch } from './conversation'
import { showDiff } from './diff'
import { Messages, type Talk } from './messages'
import { waiting, type Queuing } from './queue'
import { count, SummaryView, type Draft, type Summing } from './summary'

/** How wide the line's own strip is; styles.css has the same. */
const STRIP = 28
const NARROWEST = 240
/** Let go of narrower than this, the message area closes. */
const CLOSES = 160
/** How large the dot of one change is, and how large one of many gets. */
const DOT = 7
const BIGGEST = 13
/** How far dots stay from the ends of the line. */
const EDGE = 4
/** How much of the used line there is for each dot, and how many dots there can be whatever is used. */
const ROOM = 36
const FEW = 5
/** How tall a dot's button is when there is room. */
const REACH = 16
/** A selection has to stand this long, in milliseconds, before the button that quotes it shows. */
const SETTLED = 150

/** What the parts of the context are called. */
const PARTS: Record<Kind, string> = { base: 'Instructions', talk: 'Messages', thinking: 'Thinking', reading: 'Reading', writing: 'Writing' }

/** What the line and the messages can have done. */
export interface Actions extends Talk, Queuing {
  /** Queues what is selected in the note, for the writer to say something about. */
  quote(): void
  /** Shows the prompt the agent runs on. */
  showPrompt(): Promise<void>
  /** Has the agent sum the conversation up, for the writer to look over. */
  compact(): Promise<void>
  /** Ends the conversation, once the writer has confirmed it. */
  clear(): void
  /** The note an edit is in now. */
  noteOf(edit: Edit): string | null
  /** The message area as it was left. */
  layout: { open: boolean; width: number }
  keepLayout(): void
}

/** A dot on the line: a change, or several made close together. */
export interface Dot {
  edits: Edit[]
  top: number
  size: number
}

/**
 * The dots for the changes on a line of some height, used down to `end`. Where there are more
 * changes than the line has room for, those closest together share a dot, so that the line still
 * shows between them.
 */
export function dotsOf(edits: Line['edits'], end: number, height: number): Dot[] {
  const groups = edits.map(({ edit, at }) => ({ edits: [edit], from: at * height, to: at * height }))
  const most = Math.max(1, Math.min(Math.max(FEW, Math.floor((end * height) / ROOM)), Math.floor((height - 2 * EDGE) / (BIGGEST + 1))))
  while (groups.length > most) {
    let closest = 1
    const length = (index: number) => groups[index].to - groups[index - 1].from
    for (let index = 2; index < groups.length; index++) if (length(index) < length(closest)) closest = index
    const [{ edits, to }] = groups.splice(closest, 1)
    groups[closest - 1].edits.push(...edits)
    groups[closest - 1].to = to
  }
  const sizes = groups.map(({ edits }) => Math.min(BIGGEST, Math.round(DOT + 2 * Math.log2(edits.length))))
  const places = groups.map(({ from, to }) => (from + to) / 2)
  return spread(places, sizes, height).map((top, index) => ({ edits: groups[index].edits, top, size: sizes[index] }))
}

/**
 * Where dots of some sizes go down a line: where they belong, unless they would touch. Then they
 * are moved apart around it, no further than they have to be.
 */
export function spread(places: number[], sizes: number[], height: number): number[] {
  // How far each dot is at least from the first.
  const offsets = sizes.map(() => 0)
  for (let index = 1; index < sizes.length; index++) offsets[index] = offsets[index - 1] + (sizes[index - 1] + sizes[index]) / 2 + 1
  // With each dot moved up by its offset, dots that are too close are out of order, and such a run
  // goes to its middle.
  const runs: { sum: number; dots: number }[] = []
  const middle = ({ sum, dots }: { sum: number; dots: number }) => sum / dots
  for (const [index, place] of places.entries()) {
    let run = { sum: place - offsets[index], dots: 1 }
    while (runs.length && middle(runs.at(-1)!) > middle(run)) {
      const { sum, dots } = runs.pop()!
      run = { sum: run.sum + sum, dots: run.dots + dots }
    }
    runs.push(run)
  }
  const last = height - EDGE - (offsets.at(-1) ?? 0)
  const starts = runs.flatMap((run) => Array<number>(run.dots).fill(Math.max(EDGE, Math.min(last, middle(run)))))
  return starts.map((start, index) => start + offsets[index])
}

function welcome(log: HTMLElement): void {
  const empty = createDiv({ cls: 'wep-empty' })
  empty.createEl('p', { text: 'Write a command in any note, right where you want it:' })
  empty.createEl('p').createEl('code', { text: '!!she finds the letter, but doesn’t open it!!' })
  empty.createEl('p', { text: 'It runs when you type the closing marks. Or write a message here.' })
  empty.createEl('p', { text: 'What it should always go by, such as voice or tense, goes in a note called prompt.md at the top of the vault.' })
  log.prepend(empty)
}

export class Rail extends Component {
  private readonly el = createDiv({ cls: 'wep-rail' })
  private readonly strip = this.el.createDiv({ cls: 'wep-strip' })
  private readonly track = this.strip.createDiv({ cls: 'wep-track' })
  private readonly stretches = this.track.createDiv()
  private readonly end = this.track.createDiv({ cls: 'wep-end' })
  private readonly dots = this.track.createDiv()
  private drawn: Dot[] = []
  private readonly handle = this.strip.createEl('button', { cls: 'wep-handle clickable-icon' })
  /** Sends what is queued while the messages, where the queue is, are shut. */
  private readonly sender = this.strip.createEl('button', { cls: 'wep-sender mod-cta' })
  /** How full the context is, as a ring. */
  private readonly gauge = this.strip.createEl('button', { cls: 'wep-gauge' })
  private readonly quoter = this.el.createEl('button', { cls: 'wep-quoter clickable-icon' })
  private offering: number | undefined
  private readonly area = this.el.createDiv({ cls: 'wep-area' })
  readonly messages: Messages
  private readonly compact: HTMLButtonElement
  private readonly clear: HTMLButtonElement
  /** The summary being looked over, in place of the messages. */
  private summary: SummaryView | null = null
  /** What is asked on the side, over the end of the messages. */
  private aside: AsideView | null = null
  private host: HTMLElement | null = null
  private view: MarkdownView | null = null
  /** What pops up beside the line: the diff of an edit, by its call, or without one how full the context is. */
  private shown: { call: string | null; el: HTMLElement } | null = null
  private news = false
  /** The pane changed size: the line is redrawn, and the message area leaves the text enough room. */
  private readonly resized = new ResizeObserver(() => {
    if (!this.el.hasClass('is-dragging')) this.resize(this.space, false)
    this.el.style.setProperty('--wep-covered', `${this.covered}px`)
    this.draw()
  })

  constructor(
    private readonly app: App,
    private readonly actions: Actions,
  ) {
    super()
    const el = this.area.createDiv({ cls: 'wep-messages' })
    const head = el.createDiv({ cls: 'wep-head' })
    const link = (text: string, about: string, run: () => void) => {
      const button = head.createEl('button', { cls: 'wep-link', text })
      setTooltip(button, about)
      this.registerDomEvent(button, 'click', run)
      return button
    }
    link('Prompt', 'Show everything the agent is told before the conversation', () => void actions.showPrompt())
    this.compact = link('Compact', 'Put a summary in place of the conversation, once you have looked it over', () => void actions.compact())
    this.clear = link('Clear', 'Start a new conversation', () => actions.clear())
    this.messages = this.addChild(new Messages(app, el, actions, { hint: 'Message', empty: welcome, queuing: actions }))
    setIcon(this.quoter, 'quote')
    setTooltip(this.quoter, 'Quote to the agent', { placement: 'left' })
    this.quoter.hide()
  }

  override onload(): void {
    const { workspace } = this.app
    this.registerEvent(workspace.on('active-leaf-change', () => this.attach()))
    this.registerEvent(workspace.on('layout-change', () => this.attach()))
    this.registerEvent(workspace.on('file-open', () => this.draw()))
    this.resized.observe(this.track)
    const bar = document.querySelector('.status-bar')
    if (bar) this.resized.observe(bar)
    this.register(() => this.resized.disconnect())
    this.register(
      this.actions.conversation.on((update) => {
        const said = update.kind === 'entry' && (update.entry.kind === 'says' || update.entry.kind === 'asks')
        if (said && !this.actions.layout.open) this.news = true
        this.draw()
      }),
    )
    this.register(this.actions.queue.on(() => this.draw()))
    this.registerDomEvent(this.sender, 'click', () => void this.actions.send(''))
    this.registerDomEvent(this.gauge, 'click', () => (this.shown?.call === null ? this.hideDiff() : this.showContext()))
    // Pressing it takes neither the selection nor the focus from the note.
    this.registerDomEvent(this.quoter, 'pointerdown', (event) => event.preventDefault())
    this.registerDomEvent(this.quoter, 'mousedown', (event) => event.preventDefault())
    this.registerDomEvent(this.quoter, 'click', () => {
      this.quoter.hide()
      this.actions.quote()
    })
    this.drags()
    this.registerDomEvent(document, 'pointerdown', (event) => {
      if (this.shown && ![this.shown.el, this.dots, this.gauge].some((el) => el.contains(event.target as Node))) this.hideDiff()
    })
    this.registerDomEvent(document, 'keydown', (event) => event.key === 'Escape' && this.hideDiff())
    this.attach()
  }

  override onunload(): void {
    this.leave()
    this.el.remove()
  }

  /** Offers to quote what is selected in a note, level with where the selection ends. */
  offer(view: EditorView): void {
    window.clearTimeout(this.offering)
    const { from, to, head } = view.state.selection.main
    const selected = view.hasFocus && this.host?.contains(view.dom) && view.state.sliceDoc(from, to).trim()
    if (!selected) return this.quoter.hide()
    this.offering = window.setTimeout(() => {
      const at = view.dom.isConnected && this.host ? view.coordsAtPos(head) : null
      const pane = this.el.getBoundingClientRect()
      const middle = at && (at.top + at.bottom) / 2
      if (middle === null || middle < pane.top || middle > pane.bottom - this.covered) return this.quoter.hide()
      this.quoter.style.top = `${middle - pane.top}px`
      this.quoter.show()
    }, SETTLED)
  }

  // Where it is

  /** Goes to the note the writer was last in. */
  attach(): void {
    const recent = this.app.workspace.getMostRecentLeaf()?.view
    if (recent instanceof MarkdownView && recent.contentEl !== this.host) {
      this.leave()
      this.view = recent
      this.host = recent.contentEl
      this.host.addClass('wep-host')
      this.host.append(this.el)
      this.resized.observe(this.host)
      // It is simply there: only opening and closing slide.
      this.resize(this.space, true)
      void this.host.offsetWidth
      this.resize(this.space, false)
    }
    this.draw()
  }

  private leave(): void {
    this.hideDiff()
    this.quoter.hide()
    if (this.host) {
      this.resized.unobserve(this.host)
      this.host.removeClass('wep-host')
      this.host.style.removeProperty('--wep-space')
    }
    this.host = this.view = null
  }

  /** How much of the pane's end Obsidian's status bar lies over, in its corner. */
  private get covered(): number {
    const bar = document.querySelector('.status-bar')?.getBoundingClientRect()
    const pane = this.host?.getBoundingClientRect()
    if (!bar?.height || !pane || bar.left >= pane.right || bar.right <= pane.left) return 0
    return Math.max(0, pane.bottom - bar.top)
  }

  /** Whether there is a note for it to be in. */
  get attached(): boolean {
    return Boolean(this.host?.isConnected)
  }

  // The message area

  private get space(): number {
    const { open, width } = this.actions.layout
    return open ? this.fit(width) : 0
  }

  private fit(width: number): number {
    const most = Math.max(NARROWEST, (this.host?.clientWidth || Infinity) * 0.7 - STRIP)
    return Math.round(Math.min(most, Math.max(NARROWEST, width)))
  }

  /** Gives the message area some width; the note's text makes room for it. */
  private resize(width: number, dragging: boolean): void {
    this.el.toggleClass('is-dragging', dragging)
    this.host?.toggleClass('is-dragging', dragging)
    this.host?.style.setProperty('--wep-space', `${STRIP + width}px`)
    // Its contents keep their width while it slides, so they are uncovered, not squeezed.
    if (width) this.area.style.setProperty('--wep-width', `${Math.max(width, NARROWEST)}px`)
  }

  open(open: boolean, focus = false): void {
    const { layout } = this.actions
    const changed = layout.open !== open
    layout.open = open
    if (open) this.news = false
    this.hideDiff()
    this.resize(this.space, false)
    this.area.inert = !open
    if (changed) this.actions.keepLayout()
    if (open) this.current.arrive(focus)
    this.draw()
  }

  /** Where the writer writes to the agent now. */
  get current(): Messages {
    return (this.summary ?? this.aside ?? this).messages
  }

  /** Shows a talk on the side, or no longer. */
  side(siding: Siding | null): void {
    if (this.aside) this.removeChild(this.aside)
    this.aside = siding && this.addChild(new AsideView(this.app, this.area, siding, this.actions, this.actions.conversation))
    this.area.toggleClass('is-aside', Boolean(siding))
    this.open(siding ? true : this.actions.layout.open, true)
  }

  /** Shows a summary to look over in place of the messages, or the messages again. */
  look(draft: Draft, summing: Summing): void
  look(draft: null): void
  look(draft: Draft | null, summing?: Summing): void {
    if (this.summary) this.removeChild(this.summary)
    this.summary = draft && summing ? this.addChild(new SummaryView(this.app, this.area, draft, summing)) : null
    this.area.toggleClass('is-summing', Boolean(this.summary))
    this.open(draft ? true : this.actions.layout.open)
  }

  toggle(): void {
    this.open(!this.actions.layout.open, true)
  }

  /** The strip and its handle drag the message area open, wider, narrower and shut. */
  private drags(): void {
    let from: { x: number; width: number } | null = null
    let dragged = false
    this.registerDomEvent(this.strip, 'pointerdown', (event) => {
      if (event.button || [this.dots, this.sender, this.gauge].some((el) => el.contains(event.target as Node))) return
      from = { x: event.clientX, width: this.space }
      dragged = false
      this.strip.setPointerCapture(event.pointerId)
    })
    this.registerDomEvent(this.strip, 'pointermove', (event) => {
      if (!from) return
      const moved = from.x - event.clientX
      if (!dragged && Math.abs(moved) < 4) return
      dragged = true
      this.hideDiff()
      const width = from.width + moved
      this.resize(width < NARROWEST ? Math.max(0, width) : this.fit(width), true)
    })
    const drop = (event: PointerEvent) => {
      const start = from
      from = null
      if (!start) return
      if (dragged) {
        const width = start.width + start.x - event.clientX
        if (width >= CLOSES) this.actions.layout.width = this.fit(width)
        this.open(width >= CLOSES)
        this.actions.keepLayout()
      } else if (this.handle.contains(document.elementFromPoint(event.clientX, event.clientY))) {
        this.toggle()
      }
    }
    this.registerDomEvent(this.strip, 'pointerup', drop)
    this.registerDomEvent(this.strip, 'pointercancel', drop)
    // The pointer is dealt with above; this is the keyboard's click, which has no pointer.
    this.registerDomEvent(this.handle, 'click', (event) => {
      if (!event.detail) this.toggle()
    })
    this.registerDomEvent(this.handle, 'keydown', (event) => {
      const step = { ArrowLeft: 40, ArrowRight: -40 }[event.key]
      if (!step || !this.actions.layout.open) return
      event.preventDefault()
      this.actions.layout.width = this.fit(this.actions.layout.width + step)
      this.open(true)
      this.actions.keepLayout()
    })
  }

  // The line

  private draw(): void {
    if (!this.attached) return
    const { conversation, layout } = this.actions
    const { whole, end, stretches, edits } = conversation.line
    const height = this.track.clientHeight
    this.drawn = dotsOf(edits, end, height)
    this.track.toggleClass('is-part', !whole)
    this.drawStretches(stretches, height)
    this.end.style.top = `${end * height}px`
    const here = this.view?.file?.path
    const dots = new Map([...this.dots.children].map((dot) => [(dot as HTMLElement).dataset.call, dot as HTMLElement]))
    for (const [index, { edits, top, size }] of this.drawn.entries()) {
      const [{ call }] = edits
      const dot = dots.get(call) ?? this.dot(call)
      dots.delete(call)
      dot.style.top = `${top}px`
      const apart = Math.min(top - (this.drawn[index - 1]?.top ?? -Infinity), (this.drawn[index + 1]?.top ?? Infinity) - top)
      dot.style.setProperty('--wep-reach', `${Math.min(REACH, apart)}px`)
      dot.style.setProperty('--wep-dot', `${size}px`)
      const stands = edits.filter(({ reverted }) => !reverted)
      dot.toggleClass('is-many', edits.length > 1)
      dot.toggleClass('is-here', (stands.length ? stands : edits).some((edit) => this.actions.noteOf(edit) === here))
      dot.toggleClass('is-reverted', !stands.length)
      dot.toggleClass('is-shown', edits.some(({ call }) => call === this.shown?.call))
      setTooltip(dot, this.about(edits), { placement: 'left' })
    }
    for (const gone of dots.values()) gone.remove()

    const last = conversation.entries.at(-1)
    this.compact.disabled = conversation.running || !last || last.kind === 'sums'
    this.clear.disabled = !last

    const queued = waiting(this.actions.queue)
    this.sender.setText(String(queued))
    this.sender.toggleClass('is-shown', queued > 0 && !layout.open)
    setTooltip(this.sender, queued === 1 ? 'Send what is queued' : `Send all ${queued} queued`, { placement: 'left' })

    this.el.toggleClass('is-running', conversation.running)
    this.el.toggleClass('is-asking', conversation.asked)
    this.el.toggleClass('is-failed', Boolean(conversation.error))
    this.el.toggleClass('has-news', this.news)
    setIcon(this.handle, layout.open ? 'chevron-right' : 'chevron-left')
    this.handle.setAttr('aria-expanded', String(layout.open))
    setTooltip(this.handle, layout.open ? 'Close the messages' : 'Open the messages', { placement: 'left' })
    const { context, tokens } = conversation
    const full = context && tokens ? `${count(tokens)} of ${count(context.limit)} tokens, then it compacts the conversation` : 'Nothing in the context yet'
    setTooltip(this.track, full, { placement: 'left' })
    setTooltip(this.gauge, full, { placement: 'left' })
    this.gauge.style.setProperty('--wep-full', `${this.percent}%`)
    if (this.shown?.call === null) this.fillContext(this.shown.el)
  }

  /** How full the context is, in percent. */
  private get percent(): number {
    const { context, tokens } = this.actions.conversation
    return context ? Math.min(100, Math.round((100 * tokens) / context.limit)) : 0
  }

  private drawStretches(stretches: Stretch[], height: number): void {
    for (const [index, { kind, from, to, tokens, did }] of stretches.entries()) {
      const el = (this.stretches.children[index] as HTMLElement | undefined) ?? this.stretches.createDiv()
      el.className = `wep-stretch is-${kind}`
      el.style.top = `${from * height}px`
      el.style.height = `${(to - from) * height}px`
      const more = did.length > 3 ? `, and ${did.length - 3} more` : ''
      const what = did.length ? did.slice(0, 3).join(', ') + more : PARTS[kind]
      setTooltip(el, `${what}: about ${count(Math.round(tokens))} tokens`, { placement: 'left' })
    }
    while (this.stretches.children.length > stretches.length) this.stretches.lastElementChild!.remove()
  }

  /** A dot, known by the first of its changes. */
  private dot(call: string): HTMLElement {
    const dot = this.dots.createEl('button', { cls: 'wep-dot' })
    dot.dataset.call = call
    dot.addEventListener('click', () => {
      if (dot.hasClass('is-shown')) return this.hideDiff()
      this.showDiffs(this.drawn.find(({ edits }) => edits[0].call === call)!.edits, dot)
    })
    return dot
  }

  /** What a dot is of. */
  private about(edits: Edit[]): string {
    if (edits.length === 1) return edits[0].text
    const notes = [...new Set(edits.map((edit) => (this.actions.noteOf(edit) ?? edit.note ?? '').replace(/\.md$/, '')))].filter(Boolean)
    const more = notes.length > 3 ? `, and ${notes.length - 3} more` : ''
    return `${edits.length} changes in ${notes.slice(0, 3).join(', ')}${more}`
  }

  /** Shows what a dot's changes changed, one at a time. */
  private showDiffs(edits: Edit[], dot: HTMLElement): void {
    this.hideDiff()
    const el = this.el.createDiv({ cls: 'wep-pop wep-diff' })
    const show = (index: number) => {
      el.empty()
      if (edits.length > 1) {
        const steps = el.createDiv({ cls: 'wep-diff-steps' })
        const step = (icon: string, name: string, to: number) => {
          const button = steps.createEl('button', { cls: 'clickable-icon' })
          setIcon(button, icon)
          setTooltip(button, name)
          button.disabled = !edits[to]
          button.addEventListener('click', () => {
            show(to)
            // The same button again, to go on with.
            const again = el.querySelectorAll<HTMLButtonElement>('.wep-diff-steps button')
            ;[again[Number(to > index)], again[Number(to < index)]].find(({ disabled }) => !disabled)?.focus()
          })
        }
        step('chevron-left', 'The change before', index - 1)
        steps.createSpan({ text: `${index + 1} of ${edits.length}` })
        step('chevron-right', 'The change after', index + 1)
      }
      this.fillDiff(el, edits[index])
      this.pop(edits[index].call, el, dot)
    }
    show(0)
  }

  private fillDiff(el: HTMLElement, edit: Edit): void {
    const head = el.createDiv({ cls: 'wep-diff-head' })
    head.createDiv({ cls: 'wep-diff-title', text: edit.reverted ? `${edit.text} (reverted)` : edit.text })
    const show = head.createEl('button', { cls: 'wep-link', text: 'Show in note' })
    show.addEventListener('click', () => {
      this.hideDiff()
      void this.actions.show(edit.note ?? null, edit.call)
    })
    const asked = this.actions.conversation.askedFor(edit)
    if (asked) el.createDiv({ cls: 'wep-diff-for', text: asked })
    showDiff(el.createDiv({ cls: 'wep-diff-text' }), edit.change)
  }

  /** Pops something up level with what it belongs to, as far as the pane allows. */
  private pop(call: string | null, el: HTMLElement, by: HTMLElement): void {
    const middle = by.getBoundingClientRect().top - this.el.getBoundingClientRect().top
    // Once up, it only moves if it has to, so what the writer clicks in it stays under the pointer.
    const level = this.shown?.el === el ? parseFloat(el.style.top) : middle - 24
    el.style.top = `${Math.max(8, Math.min(level, this.el.clientHeight - this.covered - el.offsetHeight - 8))}px`
    this.shown = { call, el }
    this.draw()
  }

  private showContext(): void {
    this.hideDiff()
    const el = this.el.createDiv({ cls: 'wep-pop wep-context' })
    this.fillContext(el)
    this.pop(null, el, this.gauge)
  }

  /** How full the context is, and with what. */
  private fillContext(el: HTMLElement): void {
    const { context, tokens, line, entries } = this.actions.conversation
    el.empty()
    if (!context || !tokens) return void el.createDiv({ text: 'Nothing in the context yet.' })
    el.createDiv({ cls: 'wep-context-full', text: `${this.percent}% full` })
    el.createDiv({ text: `${count(tokens)} of ${count(context.limit)} tokens` })
    const parts = el.createDiv({ cls: 'wep-context-parts' })
    for (const [kind, name] of Object.entries(PARTS)) {
      const size = line.stretches.reduce((sum, stretch) => (stretch.kind === kind ? sum + stretch.tokens : sum), 0)
      if (!size) continue
      const summed = kind === 'base' && entries.some((entry) => entry.kind === 'sums')
      parts.createSpan({ text: summed ? 'Instructions and summary' : name })
      parts.createSpan({ text: count(Math.round(size)) })
    }
    el.createDiv({ text: `At ${count(context.limit)} it compacts by itself.` })
  }

  private hideDiff(): void {
    if (!this.shown) return
    this.shown.el.remove()
    this.shown = null
    this.draw()
  }
}
