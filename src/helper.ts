/** The helper process (agent/): started when it is first needed, and spoken to a line at a time. */
import { spawn, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { HelperEvent, Question } from './protocol'

export interface HelperOptions {
  program: string
  vault: string
  env?: NodeJS.ProcessEnv
  event: (event: HelperEvent) => void
  /** Answers what the agent's tools ask of the notes. */
  answer: (question: Question) => Promise<unknown>
}

type Reply = { ok: true; value: unknown } | { ok: false; error: string }

export class Helper {
  private process: ChildProcess | undefined
  private next = 1
  private replies = new Map<number, (reply: Reply) => void>()

  constructor(private readonly options: HelperOptions) {}

  async call<T = null>(command: string, fields: Record<string, unknown> = {}): Promise<T> {
    this.process ??= this.start()
    const id = this.next++
    const reply = await new Promise<Reply>((resolve) => {
      this.replies.set(id, resolve)
      this.write({ ...fields, command, id })
    })
    if (!reply.ok) throw new Error(reply.error)
    return reply.value as T
  }

  /** Lets the helper stop its agent and end. */
  close(): void {
    const process = this.process
    this.process = undefined
    process?.stdin?.end()
  }

  private write(message: unknown): void {
    this.process?.stdin?.write(`${JSON.stringify(message)}\n`)
  }

  private start(): ChildProcess {
    const { program, vault, env, event, answer } = this.options
    const started = spawn(program, ['--vault', vault], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } })
    let complaint = ''
    started.stderr.on('data', (data: Buffer) => (complaint = (complaint + data.toString()).slice(-2000)))
    // Writing to a helper that has just ended is not an error of its own.
    started.stdin.on('error', () => {})
    createInterface({ input: started.stdout }).on('line', (line) => {
      const message = JSON.parse(line)
      if (typeof message.reply === 'number') {
        this.replies.get(message.reply)?.(message)
        this.replies.delete(message.reply)
      } else if (typeof message.ask === 'number') {
        const { ask, ...question } = message
        answer(question).then(
          (value) => this.write({ answer: ask, value }),
          (error: unknown) => this.write({ answer: ask, error: error instanceof Error ? error.message : String(error) }),
        )
      } else {
        event(message)
      }
    })
    const ended = (error: string) => {
      const expected = this.process !== started
      if (!expected) this.process = undefined
      for (const reply of this.replies.values()) reply({ ok: false, error })
      this.replies.clear()
      if (!expected) event({ event: 'ended', error })
    }
    started.on('error', (error) => ended(`The agent's helper could not start: ${error.message}`))
    started.on('exit', (code, signal) => ended(`The agent's helper stopped (${signal ?? code}). ${complaint}`.trim()))
    return started
  }
}
