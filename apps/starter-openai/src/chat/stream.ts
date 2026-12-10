import type OpenAI from 'openai'
import { HISTORY_LIMIT, INSTRUCTIONS, MAX_OUTPUT_TOKENS, MODEL } from './settings'

export type ChatMessage = { role: 'user' | 'assistant'; content: string }
export type ReplyResult = { status: 'completed' | 'incomplete'; text: string }

export async function streamReply(
  client: OpenAI,
  history: ChatMessage[],
  options: { signal?: AbortSignal; onDelta?: (text: string) => void } = {},
): Promise<ReplyResult> {
  const input = history
    .filter(message => message.content.trim())
    .slice(-HISTORY_LIMIT)
    .map(({ role, content }) => ({ role, content }))
  const stream = await client.responses.create(
    {
      model: MODEL,
      instructions: INSTRUCTIONS,
      input,
      max_output_tokens: MAX_OUTPUT_TOKENS,
      store: false,
      stream: true,
    },
    { signal: options.signal },
  )

  let text = ''
  for await (const event of stream) {
    if (event.type === 'response.output_text.delta') {
      text += event.delta
      options.onDelta?.(text)
    } else if (event.type === 'response.completed') {
      return { status: 'completed', text }
    } else if (event.type === 'response.failed' || event.type === 'response.incomplete' || event.type === 'error') {
      return { status: 'incomplete', text }
    }
  }
  return { status: 'incomplete', text }
}
