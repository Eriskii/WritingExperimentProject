/** The messages: what the writer asked, what the agent says and does, and a box to write to it. */
import { Component, MarkdownRenderer, setIcon, setTooltip, type App } from 'obsidian'
import type { Shown, Update } from './conversation'
import { dots } from './marks'
import type { Actions } from './rail'

export class Messages extends Component {
  private readonly log: HTMLElement
  /** What the agent is saying right now, at the end of the log. */
  private readonly saying: HTMLElement
  private readonly status: HTMLElement
  private readonly input: HTMLTextAreaElement
  private readonly submit: HTMLButtonElement

  constructor(
    private readonly app: App,
    private readonly actions: Actions,
    parent: HTMLElement,
  ) {
    super()
    const el = parent.createDiv({ cls: 'wep-messages' })
    const prompt = el.createDiv({ cls: 'wep-head' }).createEl('button', { cls: 'wep-link', text: 'Prompt' })
    setTooltip(prompt, 'Show everything the agent is told before the conversation')
    this.registerDomEvent(prompt, 'click', () => void actions.showPrompt())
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
    this.register(this.actions.conversation.on((update) => this.update(update)))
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
    if (await this.actions.send(text)) return
    this.input.value ||= text
    this.fitInput()
  }

  private update(update: Update): void {
    const { conversation } = this.actions
    // Stays at the end, unless the writer has scrolled up to read.
    const following = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 40
    if (update.kind === 'reset') {
      this.log.replaceChildren(this.saying)
      for (const entry of conversation.entries) this.add(entry)
      if (!conversation.entries.length) this.welcome()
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
    this.input.placeholder = conversation.asked ? 'Your answer' : 'Message'
    this.showStatus()
    this.showReverts()
    if (following || update.kind === 'reset') this.log.scrollTop = this.log.scrollHeight
  }

  private welcome(): void {
    const empty = createDiv({ cls: 'wep-empty' })
    empty.createEl('p', { text: 'Write a command in any note, right where you want it:' })
    empty.createEl('p').createEl('code', { text: '!!she finds the letter, but doesn’t open it!!' })
    empty.createEl('p', { text: 'It runs when you type the closing marks. Or write a message here.' })
    empty.createEl('p', { text: 'What it should always go by, such as voice or tense, goes in a note called prompt.md at the top of the vault.' })
    this.log.prepend(empty)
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
        if (note && entry.kind === 'command') link(`in ${note.replace(/\.md$/, '')}`, () => this.actions.show(note, undefined, at))
        break
      }
      case 'says':
      case 'asks':
        void MarkdownRenderer.render(this.app, entry.text, line, '', this)
        break
      case 'thinks': {
        const thought = line.createEl('details')
        thought.createEl('summary', { text: 'Thought about it' })
        void MarkdownRenderer.render(this.app, entry.text, thought, '', this)
        break
      }
      case 'does': {
        const { note, call } = entry
        if (note) link(entry.text, () => this.actions.show(note, call))
        else line.setText(entry.text)
        break
      }
      case 'sums':
        line.setText(entry.text)
    }
  }

  /** What is going on now, and what can be done about it. */
  private showStatus(): void {
    const { running, held, error } = this.actions.conversation
    this.status.empty()
    if (error) this.status.createDiv({ cls: 'wep-error', text: error })
    if (!running) return
    const now = this.status.createDiv({ cls: 'wep-now' })
    now.append(dots(now))
    const until = held?.until && new Date(held.until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    now.createSpan({ text: until ? `Rate limited until ${until}` : held ? 'Waiting its turn' : 'Working' })
    now.createEl('button', { cls: 'wep-stop', text: 'Stop' }).addEventListener('click', () => this.actions.stop())
  }

  /** A button to take back what a message led to, once the agent is done and while there is something to take back. */
  private showReverts(): void {
    for (const line of this.log.findAll('[data-message]')) {
      line.find('.wep-revert')?.remove()
      const message = Number(line.dataset.message)
      const changes = this.actions.changes(message)
      if (!changes || this.actions.conversation.running) continue
      const revert = line.createEl('button', { cls: 'wep-link wep-revert', text: changes === 1 ? 'Revert 1 change' : `Revert ${changes} changes` })
      revert.addEventListener('click', () => void this.actions.revert(message))
    }
  }
}
