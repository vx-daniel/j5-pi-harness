// A run whose request asks for telemetry exports it as OTLP over HTTP to a capturing collector,
// under OpenTelemetry's GenAI names, as docker-agent's `--otel` writes them: a client `chat <model>`
// span per model request with its usage, finish reason and agent; an `execute_tool <tool>` span
// per tool call; an `invoke_agent <agent>` span per delegation, which the task's own trace links
// to; the `gen_ai.client.*` metrics per agent and token type. With content capture on, the chat
// spans carry their messages and answers and the tool spans their arguments and results. Every
// span arrives before the ending, the last answer's included. A collector that never answers
// costs the run a bounded wait, not its ending.

import { afterEach, describe, expect, test } from 'bun:test'

import { HELPER, LEAD } from '@viaanix/number-5/packages/harness/src/conformance/case-building.ts'
import type { CaseRunOptions } from '@viaanix/number-5/packages/harness/src/conformance/case-building.ts'

import { runOnAdapter } from './support.ts'

/** The variable the collector's key is read from, and its value. */
const KEY_VARIABLE = 'J5_TEST_COLLECTOR_KEY'
const KEY_VALUE = 'j5-test-collector-key-notarealsecret'

/** An OTLP/JSON value. */
interface OtlpValue {
  stringValue?: string
  intValue?: string | number
  doubleValue?: number
  boolValue?: boolean
  arrayValue?: { values?: OtlpValue[] }
}

/** An OTLP/JSON attribute. */
interface OtlpAttribute {
  key: string
  value: OtlpValue
}

/** One span as the collector got it, with its resource's attributes. */
interface CollectedSpan {
  name: string
  kind: number
  spanId: string
  linkedSpanIds: string[]
  attributes: Record<string, unknown>
  resource: Record<string, unknown>
}

/** One metric data point. */
interface CollectedPoint {
  metric: string
  attributes: Record<string, unknown>
  sum: number
}

/** What a capturing collector received. */
interface Collected {
  spans: CollectedSpan[]
  points: CollectedPoint[]
  authorizations: Set<string>
}

/**
 * An OTLP/JSON value as a plain one.
 * @param value - The value.
 * @returns it
 */
function plainValue(value: OtlpValue): unknown {
  if (value.arrayValue !== undefined) {
    return (value.arrayValue.values ?? []).map(plainValue)
  }
  const number = value.intValue ?? value.doubleValue
  return value.stringValue ?? (number === undefined ? value.boolValue : Number(number))
}

/**
 * OTLP/JSON attributes as a plain object.
 * @param attributes - The attributes.
 * @returns name to value
 */
function plain(attributes: readonly OtlpAttribute[] | undefined): Record<string, unknown> {
  return Object.fromEntries((attributes ?? []).map(({ key, value }) => [key, plainValue(value)]))
}

/** A delegation: the lead hands a task to the helper, which calls a tool; four model requests. */
const DELEGATION: CaseRunOptions = {
  agents: [{ ...LEAD, delegatesTo: [HELPER.name] }, { ...HELPER, probeTools: ['wait'] }],
  message: 'J5-RUN-MESSAGE delegate.',
  answers: {
    [LEAD.name]: [{ tool: 'transfer_task', arguments: { agent: HELPER.name, task: 'J5-TASK wait.' } }, { text: 'J5-LEAD-DONE' }],
    [HELPER.name]: [{ tool: 'probe_wait', arguments: { seconds: 0 } }, { text: 'J5-HELPER-DONE' }]
  },
  contentMarkers: [],
  preApproved: { [LEAD.name]: ['transfer_task'], [HELPER.name]: ['probe_wait'] }
}

const servers: { stop: (force?: boolean) => unknown }[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop(true)))
})

/** The OTLP/JSON body of a trace or metric export, as far as the tests read it. */
interface ExportBody {
  resourceSpans?: {
    resource?: { attributes?: OtlpAttribute[] }
    scopeSpans?: {
      spans?: { name: string; kind: number; spanId: string; links?: { spanId: string }[]; attributes?: OtlpAttribute[] }[]
    }[]
  }[]
  resourceMetrics?: {
    scopeMetrics?: {
      metrics?: { name: string; histogram?: { dataPoints?: { attributes?: OtlpAttribute[]; sum?: number }[] } }[]
    }[]
  }[]
}

/**
 * A collector that keeps what it is sent and answers each export at once.
 * @returns its endpoint and what it received
 */
function startCollector(): { endpoint: string; collected: Collected } {
  const collected: Collected = { spans: [], points: [], authorizations: new Set() }
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      collected.authorizations.add(request.headers.get('authorization') ?? '')
      const body = (await request.json()) as ExportBody
      for (const resourceSpans of body.resourceSpans ?? []) {
        const resource = plain(resourceSpans.resource?.attributes)
        for (const span of (resourceSpans.scopeSpans ?? []).flatMap((scope) => scope.spans ?? [])) {
          collected.spans.splice(collected.spans.length, 0, {
            name: span.name,
            kind: span.kind,
            spanId: span.spanId,
            linkedSpanIds: (span.links ?? []).map((link) => link.spanId),
            attributes: plain(span.attributes),
            resource
          })
        }
      }
      const metrics = (body.resourceMetrics ?? []).flatMap((resource) => resource.scopeMetrics ?? []).flatMap((scope) => scope.metrics ?? [])
      for (const metric of metrics) {
        for (const point of metric.histogram?.dataPoints ?? []) {
          collected.points.splice(collected.points.length, 0, { metric: metric.name, attributes: plain(point.attributes), sum: point.sum ?? 0 })
        }
      }
      return Response.json({})
    }
  })
  servers.splice(servers.length, 0, server)
  return { endpoint: `http://127.0.0.1:${server.port}`, collected }
}

/**
 * Runs the delegation with telemetry to a fresh collector.
 * @param captureContent - Whether content goes on the spans.
 * @returns what the collector received, read once the run has ended
 */
async function runDelegation(captureContent: boolean): Promise<Collected> {
  process.env[KEY_VARIABLE] = KEY_VALUE
  const { endpoint, collected } = startCollector()
  const ran = await runOnAdapter(DELEGATION, {
    adapter: { captureContent },
    request: (request) => ({
      ...request,
      secrets: [KEY_VARIABLE],
      telemetry: {
        endpoint,
        headers: { authorization: { fromSecret: KEY_VARIABLE, prefix: 'Bearer ' } },
        resourceAttributes: { 'j5.job': 'J5-JOB-KEY' }
      }
    })
  })
  expect(ran.ending).toEqual({ kind: 'answered', answer: 'J5-LEAD-DONE' })
  return collected
}

/**
 * The spans of one name.
 * @param collected - What the collector received.
 * @param name - The name.
 * @returns them, in arrival order
 */
function spansNamed(collected: Collected, name: string): CollectedSpan[] {
  return collected.spans.filter((span) => span.name === name)
}

/** OTLP's span kind for a client span. */
const CLIENT_KIND = 3

describe('a run that asks for telemetry', () => {
  test('exports GenAI spans and metrics per agent, with its resource and its key, before its ending', async () => {
    const collected = await runDelegation(false)

    const leadChats = spansNamed(collected, 'chat lead-model')
    const helperChats = spansNamed(collected, 'chat helper-model')
    expect(leadChats).toHaveLength(2)
    expect(helperChats).toHaveLength(2)
    for (const [span, agent] of [...leadChats.map((span) => [span, LEAD.name] as const), ...helperChats.map((span) => [span, HELPER.name] as const)]) {
      expect(span.kind).toBe(CLIENT_KIND)
      expect(span.attributes).toMatchObject({
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'openai',
        'gen_ai.agent.name': agent,
        // The scripted model reports 10 prompt tokens, 2 of them cached, and 5 completion tokens.
        'gen_ai.usage.input_tokens': 10,
        'gen_ai.usage.cache_read.input_tokens': 2,
        'gen_ai.usage.output_tokens': 5
      })
      expect(span.attributes['gen_ai.input.messages']).toBeUndefined()
    }
    expect(leadChats.map((span) => span.attributes['gen_ai.response.finish_reasons'])).toEqual([['tool_calls'], ['stop']])
    expect(spansNamed(collected, 'execute_tool transfer_task')[0]?.attributes).toMatchObject({ 'gen_ai.operation.name': 'execute_tool', 'gen_ai.agent.name': LEAD.name })
    expect(spansNamed(collected, 'execute_tool probe_wait')[0]?.attributes).toMatchObject({ 'gen_ai.tool.call.id': expect.any(String), 'gen_ai.agent.name': HELPER.name })
    const invoke = spansNamed(collected, 'invoke_agent helper')
    expect(invoke.map((span) => span.attributes['gen_ai.agent.name'])).toEqual([HELPER.name])
    // The helper's task is its own trace, linked to the delegation's span.
    expect(collected.spans.some((span) => span.linkedSpanIds.includes(invoke[0]?.spanId ?? 'none'))).toBe(true)

    const tokens = (agent: string, type: string): number =>
      collected.points
        .filter((point) => point.metric === 'gen_ai.client.token.usage' && point.attributes['gen_ai.agent.name'] === agent && point.attributes['gen_ai.token.type'] === type)
        .reduce((total, point) => total + point.sum, 0)
    expect([tokens(LEAD.name, 'input'), tokens(LEAD.name, 'cache_read.input'), tokens(HELPER.name, 'output')]).toEqual([16, 4, 10])
    const durations = collected.points.filter((point) => point.metric === 'gen_ai.client.operation.duration')
    expect(new Set(durations.map((point) => `${point.attributes['gen_ai.agent.name']}/${point.attributes['gen_ai.request.model']}/${point.attributes['gen_ai.provider.name']}`))).toEqual(
      new Set(['lead/lead-model/openai', 'helper/helper-model/openai'])
    )
    expect(collected.points.some((point) => point.metric === 'gen_ai.client.operation.time_to_first_chunk')).toBe(true)

    expect(collected.spans.every((span) => span.resource['j5.job'] === 'J5-JOB-KEY' && span.resource['j5.run'] === 'conformance-adapter-test')).toBe(true)
    expect([...collected.authorizations]).toEqual([`Bearer ${KEY_VALUE}`])
  })

  test('with content capture on, chat spans carry messages and answers, tool spans arguments and results', async () => {
    const collected = await runDelegation(true)
    const [firstLead, lastLead] = spansNamed(collected, 'chat lead-model')
    const [, lastHelper] = spansNamed(collected, 'chat helper-model')

    expect(String(firstLead?.attributes['gen_ai.system_instructions'])).toContain(LEAD.marker)
    expect(JSON.parse(String(firstLead?.attributes['gen_ai.input.messages']))).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'J5-RUN-MESSAGE delegate.' }] }
    ])
    expect(JSON.parse(String(firstLead?.attributes['gen_ai.output.messages']))).toEqual([
      {
        role: 'assistant',
        parts: [{ type: 'tool_call', id: expect.any(String), name: 'transfer_task', arguments: { agent: HELPER.name, task: 'J5-TASK wait.' } }]
      }
    ])
    // The run's last answer is on the last span, which arrived before the ending.
    expect(String(lastLead?.attributes['gen_ai.output.messages'])).toContain('J5-LEAD-DONE')
    expect(String(lastLead?.attributes['gen_ai.input.messages'])).toContain('J5-HELPER-DONE')
    expect(String(lastHelper?.attributes['gen_ai.input.messages'])).toContain('WAITED 0s')
    expect(spansNamed(collected, 'execute_tool probe_wait')[0]?.attributes).toMatchObject({
      'gen_ai.tool.call.arguments': '{"seconds":0}',
      'gen_ai.tool.call.result': 'WAITED 0s'
    })
  })

  test('a collector that never answers delays the ending by a bounded time and does not change it', async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => undefined) })
    servers.splice(servers.length, 0, server)
    const started = Date.now()
    const ran = await runOnAdapter(DELEGATION, {
      request: (request) => ({
        ...request,
        telemetry: { endpoint: `http://127.0.0.1:${server.port}`, headers: {}, resourceAttributes: {} }
      })
    })

    expect(ran.ending).toEqual({ kind: 'answered', answer: 'J5-LEAD-DONE' })
    expect(Date.now() - started).toBeLessThan(9000)
  }, 20_000)
})
