// A run whose request asks for telemetry exports it as OTLP over HTTP to a capturing collector:
// every model request's span, the last included, each phase span naming its agent, the request's
// resource attributes and the run's id, a header read from the run's secrets, and the metrics. A
// collector that never answers costs the run a bounded wait, not its ending.

import { afterEach, describe, expect, test } from 'bun:test'

import { HELPER, LEAD } from '@viaanix/number-5/packages/harness/src/conformance/case-building.ts'
import type { CaseRunOptions } from '@viaanix/number-5/packages/harness/src/conformance/case-building.ts'

import { runOnAdapter } from './support.ts'

/** The variable the collector's key is read from, and its value. */
const KEY_VARIABLE = 'J5_TEST_COLLECTOR_KEY'
const KEY_VALUE = 'j5-test-collector-key-notarealsecret'

/** An OTLP/JSON attribute. */
interface OtlpAttribute {
  key: string
  value: { stringValue?: string; intValue?: string | number; doubleValue?: number; boolValue?: boolean }
}

/** One span as the collector got it, with its resource's attributes. */
interface CollectedSpan {
  name: string
  attributes: Record<string, unknown>
  resource: Record<string, unknown>
}

/** What a capturing collector received. */
interface Collected {
  spans: CollectedSpan[]
  metricNames: Set<string>
  authorizations: Set<string>
}

/**
 * OTLP/JSON attributes as a plain object.
 * @param attributes - The attributes.
 * @returns name to value
 */
function plain(attributes: readonly OtlpAttribute[] | undefined): Record<string, unknown> {
  return Object.fromEntries(
    (attributes ?? []).map(({ key, value }) => [key, value.stringValue ?? value.intValue ?? value.doubleValue ?? value.boolValue])
  )
}

/** A delegation: the lead hands a task to the helper, which calls a tool; four model requests. */
const DELEGATION: CaseRunOptions = {
  agents: [{ ...LEAD, delegatesTo: [HELPER.name] }, { ...HELPER, probeTools: ['wait'] }],
  message: 'Delegate.',
  answers: {
    [LEAD.name]: [{ tool: 'transfer_task', arguments: { agent: HELPER.name, task: 'Wait.' } }, { text: 'J5-LEAD-DONE' }],
    [HELPER.name]: [{ tool: 'probe_wait', arguments: { seconds: 0 } }, { text: 'J5-HELPER-DONE' }]
  },
  contentMarkers: [],
  preApproved: { [LEAD.name]: ['transfer_task'], [HELPER.name]: ['probe_wait'] }
}

const servers: { stop: (force?: boolean) => unknown }[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop(true)))
})

/**
 * A collector that keeps what it is sent and answers each export at once.
 * @returns its endpoint and what it received
 */
function startCollector(): { endpoint: string; collected: Collected } {
  const collected: Collected = { spans: [], metricNames: new Set(), authorizations: new Set() }
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      collected.authorizations.add(request.headers.get('authorization') ?? '')
      const body = (await request.json()) as {
        resourceSpans?: { resource?: { attributes?: OtlpAttribute[] }; scopeSpans?: { spans?: { name: string; attributes?: OtlpAttribute[] }[] }[] }[]
        resourceMetrics?: { scopeMetrics?: { metrics?: { name: string }[] }[] }[]
      }
      for (const resourceSpans of body.resourceSpans ?? []) {
        const resource = plain(resourceSpans.resource?.attributes)
        for (const span of (resourceSpans.scopeSpans ?? []).flatMap((scope) => scope.spans ?? [])) {
          collected.spans.splice(collected.spans.length, 0, { name: span.name, attributes: plain(span.attributes), resource })
        }
      }
      for (const metric of (body.resourceMetrics ?? []).flatMap((resource) => resource.scopeMetrics ?? []).flatMap((scope) => scope.metrics ?? [])) {
        collected.metricNames.add(metric.name)
      }
      return Response.json({})
    }
  })
  servers.splice(servers.length, 0, server)
  return { endpoint: `http://127.0.0.1:${server.port}`, collected }
}

describe('a run that asks for telemetry', () => {
  test('exports every model request, each phase naming its agent, with its resource and its key', async () => {
    process.env[KEY_VARIABLE] = KEY_VALUE
    const { endpoint, collected } = startCollector()
    const ran = await runOnAdapter(DELEGATION, {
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

    // Read at once: the run's ending comes after its last export, not before.
    expect(ran.ending).toEqual({ kind: 'answered', answer: 'J5-LEAD-DONE' })
    const requests = collected.spans.filter((span) => span.name === 'pi.ai.request')
    expect(requests.map((span) => span.attributes['model']).sort()).toEqual(['helper-model', 'helper-model', 'lead-model', 'lead-model'])
    const generationAgents = collected.spans
      .filter((span) => span.attributes['task.name'] === 'pi.generation' && span.attributes['phase'] === 'request')
      .map((span) => span.attributes['j5.agent'])
    expect(generationAgents.sort()).toEqual(['helper', 'helper', 'lead', 'lead'])
    const toolAgents = collected.spans
      .filter((span) => span.attributes['task.name'] === 'pi.tool')
      .map((span) => `${span.attributes['tool.name']}:${span.attributes['j5.agent']}`)
    expect(toolAgents.sort()).toEqual(['probe_wait:helper', 'transfer_task:lead'])
    expect(collected.spans.every((span) => span.resource['j5.job'] === 'J5-JOB-KEY' && span.resource['j5.run'] === 'conformance-adapter-test')).toBe(true)
    expect(collected.metricNames).toContain('pi.ai.tokens')
    expect([...collected.authorizations]).toEqual([`Bearer ${KEY_VALUE}`])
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
