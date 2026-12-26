/** A stand-in for the Codex endpoint: each call is answered by the next script, piece by piece. */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export type Script = (say: (event: Record<string, unknown>) => void, body: any) => Promise<void> | void

export class Model {
  readonly requests: any[] = []
  readonly scripts: Script[] = []
  /** How many tokens a call says it was given, if not a few more every time. */
  tokens: number | null = null
  private server!: Server
  url = ''

  async start(): Promise<this> {
    this.server = createServer(async (request, response) => {
      if (request.url?.startsWith('/models')) {
        const model = (slug: string) => ({ slug, display_name: slug.toUpperCase(), visibility: 'list', context_window: 200000, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }] })
        response.end(JSON.stringify({ models: [model('one'), model('two')] }))
        return
      }
      let text = ''
      for await (const chunk of request) text += chunk
      const body = JSON.parse(text)
      this.requests.push(body)
      const script = this.scripts.shift()
      if (!script) {
        response.writeHead(400).end('{"error":{"message":"no script"}}')
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      await script((event) => response.write(`data: ${JSON.stringify(event)}\n\n`), body)
      const usage = { input_tokens: this.tokens ?? 10 * this.requests.length, output_tokens: 5 }
      response.end(`data: ${JSON.stringify({ type: 'response.completed', response: { usage } })}\n\n`)
    })
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
    return this
  }

  stop(): void {
    this.server.closeAllConnections()
    this.server.close()
  }

  /** What the last call was given to read: its messages and tool results. */
  read(): string {
    return this.requests.at(-1).input.map((item: any) => item.output ?? item.content?.[0]?.text ?? '').join('\n')
  }
}

let calls = 0

/** A tool call, streamed in small pieces; `half` runs in the middle of them. */
export const call = (name: string, args: Record<string, unknown>, half?: () => Promise<void> | void): Script => async (say) => {
  const id = `call_${++calls}`
  const item = { type: 'function_call', id: `fc_${id}`, call_id: id, name }
  const json = JSON.stringify(args)
  say({ type: 'response.output_item.added', output_index: 1, item: { ...item, arguments: '' } })
  for (let at = 0; at < json.length; at += 7) {
    if (half && at >= json.length * 0.75) {
      await half()
      half = undefined
    }
    say({ type: 'response.function_call_arguments.delta', output_index: 1, delta: json.slice(at, at + 7) })
  }
  say({ type: 'response.output_item.done', output_index: 1, item: { ...item, arguments: json } })
}

export const says = (text: string): Script => (say) => {
  say({ type: 'response.output_text.delta', delta: text })
  say({ type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } })
}
