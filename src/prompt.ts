/** Shows everything the agent is told before the conversation, as it is sent. */
import { Modal, type App } from 'obsidian'
import type { Prompt } from './protocol'

const BY = {
  login: 'Added by the Claude login',
  plugin: 'Built in',
  writer: 'Your prompt.md',
  harness: 'Added by ErisHarness',
}

export class PromptModal extends Modal {
  constructor(
    app: App,
    private readonly prompt: Prompt,
  ) {
    super(app)
  }

  override onOpen(): void {
    const { pieces, tools } = this.prompt
    this.modalEl.addClass('wep-prompt')
    this.setTitle('The agent’s prompt')
    this.contentEl.createEl('p', {
      cls: 'wep-prompt-about',
      text: pieces.some(({ by }) => by === 'writer')
        ? 'This goes to the model ahead of the conversation, from your next message on.'
        : 'This goes to the model ahead of the conversation, from your next message on. To add instructions of your own, write them in a note called prompt.md at the top of the vault.',
    })
    let last: string | undefined
    for (const { by, text } of pieces) {
      if (by !== last) this.contentEl.createEl('h3', { text: BY[by] })
      last = by
      this.contentEl.createEl('pre', { cls: `is-${by}`, text })
    }
    this.contentEl.createEl('h3', { text: 'Tools' })
    for (const { name, description, parameters } of tools) {
      const tool = this.contentEl.createDiv({ cls: 'wep-prompt-tool' })
      tool.createEl('strong', { text: name })
      tool.createEl('p', { text: description })
      const list = tool.createEl('ul')
      for (const [parameter, { description }] of Object.entries(parameters.properties)) {
        const item = list.createEl('li')
        item.createEl('code', { text: parameter })
        item.append(`${parameters.required.includes(parameter) ? '' : ' (optional)'}: ${description}`)
      }
    }
  }

  override onClose(): void {
    this.contentEl.empty()
  }
}
