// The adapter from pi-telemetry's contract to OpenTelemetry, checked by pi-telemetry's own adapter
// conformance suite: spans recorded through it, read back from OpenTelemetry's in-memory exporter
// and turned into the suite's normalized form. Metrics are not in the fixture: OpenTelemetry
// aggregates them, and the suite reads a measurement log; the export test checks they arrive.

import { describe, test } from 'bun:test'

import { SpanStatusCode, type SpanContext } from '@opentelemetry/api'
import { InMemorySpanExporter, type ReadableSpan, SimpleSpanProcessor } from '@opentelemetry/sdk-trace'
import type { RecordedTelemetrySpan } from '@earendil-works/pi-telemetry'
import { createTelemetryAdapterConformance } from '@earendil-works/pi-telemetry/testing'

import { createRunTelemetry, ERROR_TYPE_ATTRIBUTE } from '../src/adapters/pi-durable/telemetry.ts'

/**
 * A span context as the adapter's carrier writes it.
 * @param context - The context.
 * @returns the carrier
 */
function carrierOf(context: SpanContext): Record<string, string> {
  return { traceparent: `00-${context.traceId}-${context.spanId}-${context.traceFlags.toString(16).padStart(2, '0')}` }
}

/**
 * Finished spans in the suite's normalized form: ids by start order, the end order as recorded,
 * an error's name read back from `error.type`.
 * @param finished - The spans, in the order they ended.
 * @returns the normalized spans
 */
function normalize(finished: readonly ReadableSpan[]): RecordedTelemetrySpan[] {
  const byStart = [...finished].sort((a, b) => a.startTime[0] - b.startTime[0] || a.startTime[1] - b.startTime[1])
  const idOf = new Map(byStart.map((span, index) => [span.spanContext().spanId, index + 1]))
  return byStart.map((span) => {
    const { [ERROR_TYPE_ATTRIBUTE]: errorType, ...attributes } = span.attributes
    const parent = span.parentSpanContext
    const failed = span.status.code === SpanStatusCode.ERROR
    return {
      id: idOf.get(span.spanContext().spanId) ?? 0,
      parentId: parent === undefined ? null : (idOf.get(parent.spanId) ?? null),
      context: carrierOf(span.spanContext()),
      parentContext: parent === undefined ? null : carrierOf(parent),
      links: span.links.map((link) => ({ context: carrierOf(link.context), attributes: { ...link.attributes } })),
      name: span.name,
      attributes: failed ? attributes : span.attributes,
      events: span.events.map((event) => ({ name: event.name, attributes: { ...event.attributes } })),
      status: !failed
        ? { status: 'ok' }
        : typeof errorType === 'string'
          ? { status: 'error', error: { name: errorType, message: span.status.message ?? '' } }
          : { status: 'error' },
      settled: true,
      endSequence: finished.indexOf(span)
    } as RecordedTelemetrySpan
  })
}

const conformance = createTelemetryAdapterConformance(async () => {
  const exporter = new InMemorySpanExporter()
  const telemetry = createRunTelemetry({ resource: {}, spanProcessor: new SimpleSpanProcessor({ exporter }), captureContent: false })
  return {
    context: telemetry.context,
    ...(telemetry.context.propagation === undefined ? {} : { propagation: telemetry.context.propagation }),
    getSpans: async () => normalize(exporter.getFinishedSpans()),
    [Symbol.asyncDispose]: () => telemetry.shutdown()
  }
})

for (const group of new Set(conformance.map((testCase) => testCase.group))) {
  describe(group, () => {
    for (const testCase of conformance.filter((candidate) => candidate.group === group)) {
      test(testCase.name, () => testCase.run())
    }
  })
}
