/** Asking on the side: the agent answers from the conversation as it is, and changes nothing. */
import { Component, setTooltip, type App } from 'obsidian'
import type { Conversation, SideTalk } from './conversation'
import { Messages, type Talk } from './messages'
import { isQuote, type Queuing } from './queue'

/** What the writer can do with a talk on the side. */
export interface Siding extends Talk {
  conversation: SideTalk
  /** Adds it to the conversation, and is done with it. */
  fold(): Promise<void>
  close(): Promise<void>
}

/** Shows a talk on the side, over the end of the messages. */
export class AsideView extends Component {
  readonly messages: Messages

  constructor(app: App, parent: HTMLElement, siding: Siding, queuing: Queuing, main: Conversation) {
    super()
    const el = parent.createDiv({ cls: 'wep-messages wep-aside' })
    this.register(() => el.remove())
    const head = el.createDiv({ cls: 'wep-head' })
    head.createDiv({ cls: 'wep-title', text: 'By the way' })
    const fold = head.createEl('button', { text: 'Add to chat' })
    const close = head.createEl('button', { text: 'Close' })
    setTooltip(close, 'Drop this: the agent forgets it')
    this.messages = this.addChild(new Messages(app, el, siding, { hint: 'Ask more', queuing, only: isQuote }))
    this.registerDomEvent(fold, 'click', () => void siding.fold())
    this.registerDomEvent(close, 'click', () => void siding.close())
    const talk = siding.conversation
    const show = () => {
      fold.disabled = talk.running || main.running || !talk.entries.some(({ kind }) => kind === 'says')
      setTooltip(fold, main.running ? 'You can add this once the agent is done' : 'Keep this in the conversation')
    }
    this.register(talk.on(show))
    this.register(main.on(show))
    show()
  }
}
