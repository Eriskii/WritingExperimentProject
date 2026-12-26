/** The settings: the logins the agent runs on, its model, and starting over. */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Notice, Platform, PluginSettingTab, Setting, type App, type Plugin } from 'obsidian'
import type { Helper } from './helper'
import type { Account, Choice, Model } from './protocol'

export class Settings extends PluginSettingTab {
  constructor(
    app: App,
    plugin: Plugin,
    private readonly helper: Helper,
    private readonly startOver: () => Promise<void>,
  ) {
    super(app, plugin)
  }

  override display(): void {
    void this.show()
  }

  /** Shows it again if it is open: an account changed. */
  refresh(): void {
    if (this.containerEl.isShown()) void this.show()
  }

  private async show(): Promise<void> {
    // Asked for before anything is cleared, so that a refresh does not flicker.
    const failed = (error: unknown) => (error instanceof Error ? error.message : String(error))
    const accounts = await this.helper.call<Account[]>('accounts').catch(failed)
    const models = await this.helper.call<{ models: Model[]; choice: Choice | null }>('models').catch(failed)
    this.containerEl.empty()
    if (typeof accounts === 'string') {
      new Setting(this.containerEl).setName('The agent’s helper is not running').setDesc(accounts)
      return
    }
    for (const account of accounts) this.account(account)
    if (typeof models === 'string') new Setting(this.containerEl).setName('Model').setDesc(models)
    else if (models.choice) this.model(models.models, models.choice)
    new Setting(this.containerEl)
      .setName('Start over')
      .setDesc('The agent forgets the conversation and what it has read. Your notes stay as they are.')
      .addButton((button) => button.setButtonText('Start over').onClick(() => this.run(this.startOver)))
  }

  private async run(action: () => Promise<unknown>): Promise<void> {
    try {
      await action()
    } catch (error) {
      new Notice(error instanceof Error ? error.message : String(error), 8000)
    }
    await this.show()
  }

  private account(account: Account): void {
    const { providerId, providerLabel, status, email, plan, detail } = account
    const setting = new Setting(this.containerEl).setName(providerLabel)
    if (status === 'connected') {
      setting.setDesc([email ?? 'Signed in', plan].filter(Boolean).join(', '))
      setting.addButton((button) =>
        button.setButtonText('Sign out').onClick(() => this.run(() => this.helper.call('logout', { provider: providerId }))),
      )
      return
    }
    if (status === 'login-pending') {
      setting.setDesc('Finish signing in in your browser.')
      setting.addButton((button) => button.setButtonText('Cancel').onClick(() => this.run(() => this.helper.call('cancel-login'))))
      return
    }
    const claude = providerId === 'anthropic'
    const file = existsSync(join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), '.credentials.json'))
    const how = !claude
      ? 'Signs in with your ChatGPT subscription, in your browser.'
      : file
        ? 'Uses the login Claude Code keeps on this computer.'
        : 'Copies Claude Code’s login from the Keychain. Once either of them renews it, the other has to sign in again.'
    setting.setDesc(detail ? `${detail} ${how}` : how)
    if (claude && !file && !Platform.isMacOS) return
    setting.addButton((button) =>
      button.setButtonText(claude ? 'Use Claude Code’s login' : 'Sign in').onClick(() =>
        this.run(async () => {
          const method = !claude ? 'browser' : file ? 'credentials-file' : 'keychain'
          const start = await this.helper.call<{ url?: string }>('login', { method })
          if (!claude && start.url?.startsWith('https://')) window.open(start.url)
        }),
      ),
    )
  }

  private model(models: Model[], choice: Choice): void {
    const key = (model: { provider: string }, id: string) => `${model.provider}/${id}`
    const choose = (next: Choice) => this.run(() => this.helper.call('choose', { choice: next }))
    new Setting(this.containerEl)
      .setName('Model')
      .setDesc('What the agent runs on from its next turn.')
      .addDropdown((dropdown) => {
        for (const model of models) dropdown.addOption(key(model, model.id), model.name)
        dropdown.setValue(key(choice, choice.model)).onChange((value) => {
          const model = models.find((offered) => key(offered, offered.id) === value)
          if (model) void choose({ provider: model.provider, model: model.id, effort: choice.effort })
        })
      })
    const efforts = models.find((model) => key(model, model.id) === key(choice, choice.model))?.efforts ?? []
    if (!efforts.length) return
    new Setting(this.containerEl)
      .setName('Thinking')
      .setDesc('How much it thinks before it writes. More is slower and uses more of your subscription.')
      .addDropdown((dropdown) => {
        for (const effort of efforts) dropdown.addOption(effort, effort[0].toUpperCase() + effort.slice(1))
        dropdown.setValue(choice.effort ?? '').onChange((effort) => void choose({ ...choice, effort }))
      })
  }
}
