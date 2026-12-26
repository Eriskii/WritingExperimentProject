/** The messages: what the writer asked, what the agent says and does, and a box to write to it. */
import { Component, MarkdownRenderer, setIcon, setTooltip, type App } from 'obsidian'
import type { Conversation, Shown, Update } from './conversation'
import { dots } from './marks'

/** A conversation, and what the writer can do in it. */
export interface Talk {
  conversation: Conversation
  send(text: string): Promise<boolean>
  stop(): void
  revert(message: number): Promise<void>
  /** How many of a message's changes can be taken back. */
  changes(message: number): number
  /** Shows a change where it is now, or a place in a note. */
  show(note: string | null, call?: string, line?: number): Promise<void>
}

export class Messages extends Component {
  private readonly log: HTMLElement
  /** What the agent is saying right now, at the end of the log. */
  private readonly saying: HTMLElement
  private readonly status: HTMLElement
  private readonly input: HTMLTextAreaElement
  private readonly submit: HTMLButtonElement

  constructor(
    private readonly app: App,
    el: HTMLElement,
    private readonly talk: Talk,
    /** What the box is for, when the agent has asked nothing. */
    private readonly hint: string,
    /** What the log says while it is empty. */
    private readonly empty?: (log: HTMLElement) => void,
  ) {
    super()
    this.log = el.createDiv({ cls: 'wep-log' })
    this.saying = this.log.createDiv({ cls: 'wep-says' })
    const foot = el.createDiv({ cls: 'wep-foot' })
    this.status = foot.createDiv({ cls: 'wep-status', attr: { role: 'status' } })
    const box = foot.createDiv({ cls: 'wep-box' })
    this.input = box.createEl('textarea', { attr: { rows: 1, 'aria-label': 'Message to the agent' } })
    this.submit = box.createEl('button', { cls: 'wep-send mod-cta' })
    setIcon(this.submit, 'arrow-up')
    setTooltip(this.submit, 'Send')
  }

  override onload(): void {
    this.registerDomEvent(this.submit, 'click', () => void this.send())
    this.registerDomEvent(this.input, 'input', () => this.fitInput())
    this.registerDomEvent(this.input, 'keydown', (event) => {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
      event.preventDefault()
      void this.send()
    })
    this.register(this.talk.conversation.on((update) => this.update(update)))
    this.update({ kind: 'reset' })
  }

  /** It has just been opened. */
  arrive(focus: boolean): void {
    if (focus) this.input.focus({ preventScroll: true })
    this.log.scrollTop = this.log.scrollHeight
  }

  private fitInput(): void {
    this.input.style.height = 'auto'
    this.input.style.height = `${this.input.scrollHeight + 2}px`
  }

  private async send(): Promise<void> {
    const text = this.input.value.trim()
    if (!text) return
    this.input.value = ''
    this.fitInput()
    if (await this.talk.send(text)) return
    this.input.value ||= text
    this.fitInput()
  }

  private update(update: Update): void {
    const { conversation } = this.talk
    // Stays at the end, unless the writer has scrolled up to read.
    const following = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 40
    if (update.kind === 'reset') {
      this.log.replaceChildren(this.saying)
      for (const entry of conversation.entries) this.add(entry)
      if (!conversation.entries.length) this.empty?.(this.log)
    } else if (update.kind === 'entry') {
      this.log.find('.wep-empty')?.remove()
      this.add(update.entry)
    } else if (update.kind === 'changed') {
      for (const entry of conversation.entries) {
        if (!('call' in entry) || !entry.call || !(entry.failed || entry.reverted)) continue
        this.log.find(`[data-call="${CSS.escape(entry.call)}"]`)?.addClass('is-undone')
      }
    }
    this.saying.setText(conversation.saying)
    this.input.placeholder = conversation.asked ? 'Your answer' : this.hint
    this.showStatus()
    this.showReverts()
    if (following || update.kind === 'reset') this.log.scrollTop = this.log.scrollHeight
  }

  private add(entry: Shown): void {
    // Not every model says what it thought.
    if (entry.kind === 'thinks' && !entry.text) return
    const line = createDiv({ cls: `wep-${entry.kind}` })
    this.saying.before(line)
    if ('call' in entry && entry.call) line.dataset.call = entry.call
    line.toggleClass('is-undone', Boolean(entry.failed || entry.reverted))
    const link = (text: string, run: () => Promise<void>) =>
      line.createEl('button', { cls: 'wep-link', text }).addEventListener('click', () => void run())
    switch (entry.kind) {
      case 'command':
      case 'message': {
        line.dataset.message = String(entry.seq)
        line.createDiv({ cls: 'wep-bubble', text: entry.text })
        const { note, line: at } = entry
        if (note && entry.kind === 'command') link(`in ${note.replace(/\.md$/, '')}`, () => this.talk.show(note, undefined, at))
        break
      }
      case 'says':
      case 'asks':
        void MarkdownRenderer.render(this.app, entry.text, line, '', this)
        break
      case 'thinks':
      case 'sums': {
        const more = line.createEl('details')
        more.createEl('summary', { text: entry.kind === 'thinks' ? 'Thought about it' : 'Compacted the conversation so far' })
        void MarkdownRenderer.render(this.app, entry.text, more, '', this)
        break
      }
      case 'does': {
        const { note, call } = entry
        if (note) link(entry.text, () => this.talk.show(note, call))
        else line.setText(entry.text)
      }
    }
  }

  /** What is going on now, and what can be done about it. */
  private showStatus(): void {
    const { running, held, error } = this.talk.conversation
    this.status.empty()
    if (error) this.status.createDiv({ cls: 'wep-error', text: error })
    if (!running) return
    const now = this.status.createDiv({ cls: 'wep-now' })
    now.append(dots(now))
    const until = held?.until && new Date(held.until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    now.createSpan({ text: until ? `Rate limited until ${until}` : held ? 'Waiting its turn' : 'Working' })
    now.createEl('button', { cls: 'wep-stop', text: 'Stop' }).addEventListener('click', () => this.talk.stop())
  }

  /** A button to take back what a message led to, once the agent is done and while there is something to take back. */
  private showReverts(): void {
    for (const line of this.log.findAll('[data-message]')) {
      line.find('.wep-revert')?.remove()
      const message = Number(line.dataset.message)
      const changes = this.talk.changes(message)
      if (!changes || this.talk.conversation.running) continue
      const revert = line.createEl('button', { cls: 'wep-link wep-revert', text: changes === 1 ? 'Revert 1 change' : `Revert ${changes} changes` })
      revert.addEventListener('click', () => void this.talk.revert(message))
    }
  }
}
