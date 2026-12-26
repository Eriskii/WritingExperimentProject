/** Asks before something that cannot be taken back. */
import { Modal, Setting, type App } from 'obsidian'

export class Confirm extends Modal {
  constructor(
    app: App,
    private readonly about: { title: string; text: string; action: string },
    private readonly run: () => void,
  ) {
    super(app)
  }

  override onOpen(): void {
    const { title, text, action } = this.about
    this.setTitle(title)
    this.contentEl.createEl('p', { text })
    new Setting(this.contentEl)
      .addButton((button) =>
        button
          .setButtonText(action)
          .setClass('mod-warning')
          .onClick(() => {
            this.close()
            this.run()
          }),
      )
      .addButton((button) => button.setButtonText('Cancel').onClick(() => this.close()))
  }

  override onClose(): void {
    this.contentEl.empty()
  }
}
