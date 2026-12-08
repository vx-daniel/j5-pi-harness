/**
 * OpenTelemetry's GenAI semantic conventions for what pi records: the names, the message shapes
 * and the metric instruments j5's observability reads (Langfuse, and OpenObserve's "Agents and
 * models" panels in Viaanix/j5-ops), written as docker-agent's `--otel` writes them
 * (`pkg/telemetry/genai` in docker/docker-agent) so a dashboard reads both harnesses alike.
 */

import type { AssistantMessage, Message } from '@earendil-works/pi-ai'

/** The variable that opts in to message content, as docker-agent and OpenTelemetry read it. */
export const CAPTURE_CONTENT_VARIABLE = 'OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT'

/**
 * Whether the environment opts in to message content.
 * @param environment - The environment.
 * @returns true for `true`, `1`, `yes` or `on`
 */
export function contentCaptureRequested(environment: NodeJS.ProcessEnv): boolean {
  return ['true', '1', 'yes', 'on'].includes((environment[CAPTURE_CONTENT_VARIABLE] ?? '').trim().toLowerCase())
}

/** The span pi-ai records one model call in. */
export const PI_REQUEST_SPAN = 'pi.ai.request'

/** The event pi-ai adds at a call's first streamed chunk. */
export const PI_FIRST_CHUNK_EVENT = 'pi.ai.first_chunk'

/**
 * The provider every model is reached through: j5's endpoint speaks OpenAI's chat completions,
 * whatever model is behind it.
 */
export const PROVIDER_NAME = 'openai'

/** Attribute names (`gen_ai.*`). */
export const GENAI = {
  operation: 'gen_ai.operation.name',
  provider: 'gen_ai.provider.name',
  requestModel: 'gen_ai.request.model',
  responseId: 'gen_ai.response.id',
  finishReasons: 'gen_ai.response.finish_reasons',
  agent: 'gen_ai.agent.name',
  inputTokens: 'gen_ai.usage.input_tokens',
  outputTokens: 'gen_ai.usage.output_tokens',
  cacheReadTokens: 'gen_ai.usage.cache_read.input_tokens',
  cacheCreationTokens: 'gen_ai.usage.cache_creation.input_tokens',
  tokenType: 'gen_ai.token.type',
  toolName: 'gen_ai.tool.name',
  toolCallId: 'gen_ai.tool.call.id',
  toolType: 'gen_ai.tool.type',
  toolArguments: 'gen_ai.tool.call.arguments',
  toolResult: 'gen_ai.tool.call.result',
  systemInstructions: 'gen_ai.system_instructions',
  inputMessages: 'gen_ai.input.messages',
  outputMessages: 'gen_ai.output.messages',
  timeToFirstChunk: 'gen_ai.response.time_to_first_chunk'
} as const

/** Operation names. */
export const OPERATION = { chat: 'chat', executeTool: 'execute_tool', invokeAgent: 'invoke_agent' } as const

/** Metric instruments, their units and bucket advice (the semantic conventions'). */
export const METRICS = {
  duration: {
    name: 'gen_ai.client.operation.duration',
    unit: 's',
    description: 'GenAI operation duration.',
    boundaries: [0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92]
  },
  timeToFirstChunk: {
    name: 'gen_ai.client.operation.time_to_first_chunk',
    unit: 's',
    description: 'Time from the start of a GenAI request to its first streamed chunk.',
    boundaries: [0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92]
  },
  tokens: {
    name: 'gen_ai.client.token.usage',
    unit: '{token}',
    description: 'Number of tokens used in a GenAI client request, broken down by token type.',
    boundaries: [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864]
  }
} as const

/**
 * Token types of `gen_ai.client.token.usage`, docker-agent's, with each value as the provider
 * reported it: `input` leaves out the cached part, so the types sum to the whole.
 */
export const TOKEN_TYPES = {
  input: 'input',
  output: 'output',
  cacheRead: 'cache_read.input',
  cacheCreation: 'cache_creation.input'
} as const

/** pi-ai's stop reasons as the conventions' finish reasons. */
const FINISH_REASONS: Record<string, string> = {
  stop: 'stop',
  toolUse: 'tool_calls',
  length: 'length',
  error: 'error',
  aborted: 'cancelled'
}

/**
 * A pi-ai stop reason as a finish reason.
 * @param stop - pi-ai's reason.
 * @returns the conventions' word, or the reason as given
 */
export function finishReason(stop: string): string {
  return FINISH_REASONS[stop] ?? stop
}

/** The most characters one content attribute keeps, with a marker when cut. */
const CONTENT_CHARACTERS = 65_536

/**
 * A content attribute's text, cut to its limit.
 * @param value - Any JSON value.
 * @returns its JSON, cut with a marker past the limit
 */
export function contentText(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length <= CONTENT_CHARACTERS ? text : `${text.slice(0, CONTENT_CHARACTERS)}…[cut at ${CONTENT_CHARACTERS} characters]`
}

/** One part of a message, as the conventions' examples shape it. */
interface MessagePart {
  type: string
  content?: string
  id?: string
  name?: string
  arguments?: unknown
  result?: unknown
  mime_type?: string
}

/** One message: its role and parts. */
interface StructuredMessage {
  role: string
  parts: MessagePart[]
}

/**
 * The parts of a text-or-parts content.
 * @param content - A string, or text and image parts.
 * @returns the parts; an image as its type only
 */
function contentParts(content: string | readonly ({ type: string; text?: string; mimeType?: string })[]): MessagePart[] {
  if (typeof content === 'string') {
    return [{ type: 'text', content }]
  }
  return content.map((part) =>
    part.type === 'text' ? { type: 'text', content: part.text ?? '' } : { type: 'blob', mime_type: part.mimeType ?? '' }
  )
}

/**
 * An assistant message's parts: its text, reasoning and tool calls.
 * @param message - The message.
 * @returns the parts
 */
function assistantParts(message: AssistantMessage): MessagePart[] {
  return message.content.map((block) => {
    if (block.type === 'text') {
      return { type: 'text', content: block.text }
    }
    if (block.type === 'thinking') {
      return { type: 'reasoning', content: block.thinking }
    }
    return { type: 'tool_call', id: block.id, name: block.name, arguments: block.arguments }
  })
}

/**
 * pi-ai messages as the conventions' input messages; system messages apart.
 * @param messages - What a request sends.
 * @returns the system instructions and the other messages
 */
export function structuredInput(messages: readonly Message[]): { system: StructuredMessage[]; input: StructuredMessage[] } {
  const system: StructuredMessage[] = []
  const input: StructuredMessage[] = []
  for (const message of messages) {
    if (message.role === 'system') {
      // pi-durable keeps the system prompt in named sections and leaves `content` empty.
      const sections = Object.values(message.sections ?? {}).filter((text): text is string => typeof text === 'string')
      const text = sections.length > 0 ? sections.join('\n\n') : message.content
      system.splice(system.length, 0, { role: 'system', parts: contentParts(text) })
    } else if (message.role === 'user') {
      input.splice(input.length, 0, { role: 'user', parts: contentParts(message.content) })
    } else if (message.role === 'assistant') {
      input.splice(input.length, 0, { role: 'assistant', parts: assistantParts(message) })
    } else {
      const text = message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')
      input.splice(input.length, 0, {
        role: 'tool',
        parts: [{ type: 'tool_call_response', id: message.toolCallId, result: text }]
      })
    }
  }
  return { system, input }
}

/**
 * An answer as the conventions' output messages.
 * @param message - The answer.
 * @returns one assistant message
 */
export function structuredOutput(message: AssistantMessage): StructuredMessage[] {
  return [{ role: 'assistant', parts: assistantParts(message) }]
}
