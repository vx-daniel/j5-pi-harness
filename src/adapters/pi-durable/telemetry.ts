/**
 * The run's telemetry: pi-telemetry's `TelemetryContext`, which pi-durable and pi-ai record their
 * spans and metrics through, implemented on OpenTelemetry's SDK and exported as OTLP over HTTP to
 * where the run request says (`telemetry`: endpoint, headers, resource attributes).
 *
 * pi-telemetry ships the contract and no exporter. The contract (its README, "Adapter Contract")
 * is checked by its own conformance suite in `test/telemetry-adapter.test.ts`: callbacks admitted
 * once and synchronously, results and rejections kept, the last explicit status winning, calls
 * after settlement inert (a settled span starts no children), links copied, and W3C
 * `traceparent` carriers for propagation.
 *
 * Unlike docker-agent's `--otel`, which loses the last batch (number-5's gotchas, "`--otel` loses
 * the last batch of a run's trace"), the run flushes before its ending resolves, bounded so an
 * unreachable collector never holds the run.
 */

import {
  type AttributeValue as OtelAttributeValue,
  type Attributes,
  type Context as OtelContext,
  type Link,
  ROOT_CONTEXT,
  type Span as OtelSpan,
  type SpanContext,
  SpanStatusCode,
  type Tracer,
  trace
} from '@opentelemetry/api'
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { type MetricReader, MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import { BatchSpanProcessor, type SpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import type {
  SpanAttributes,
  SpanLink,
  SpanOptions,
  SpanStatus,
  TelemetryCarrier,
  TelemetryContext,
  TelemetryMetrics,
  TelemetryPropagation,
  TelemetrySpan
} from '@earendil-works/pi-telemetry'

import type { RunRequest } from '@viaanix/number-5/packages/harness/src/run-request.ts'

/** The attribute a span's error name is kept in: OpenTelemetry's status holds a message only. */
export const ERROR_TYPE_ATTRIBUTE = 'error.type'

/** The span attribute naming the j5 agent whose model request or tool call a phase span is. */
export const AGENT_ATTRIBUTE = 'j5.agent'

/** The resource attribute naming the run, beside those the request gives. */
export const RUN_ATTRIBUTE = 'j5.run'

/** The service name, unless the request's resource attributes give one. */
const SERVICE_NAME = 'j5-pi-durable'

/** The instrumentation scope of every span and instrument. */
const SCOPE = 'j5-pi-harness'

/**
 * How long one export may take, which also bounds the final flush: an unreachable or silent
 * collector costs the run's ending this long, once per signal, in parallel.
 */
const EXPORT_LIMIT_MILLISECONDS = 4000

/** A W3C `traceparent`: version, trace id, span id, flags. */
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u

/** A run's telemetry: the context to record through, and its final flush. */
export interface RunTelemetry {
  context: TelemetryContext
  /** Exports what is left and closes the exporters, within a bounded time; never rejects. */
  shutdown(): Promise<void>
}

/** Where the SDK sends what it records: injected by tests, OTLP for a run. */
export interface TelemetrySinks {
  resource: Attributes
  spanProcessor: SpanProcessor
  metricReader?: MetricReader
}

/**
 * Copies pi-telemetry attributes to OpenTelemetry's, dropping undefined and copying arrays, so a
 * caller's later change does not reach a recorded value.
 * @param attributes - The attributes.
 * @returns the copy
 */
function copyAttributes(attributes: SpanAttributes | undefined): Attributes {
  const copied: Attributes = {}
  for (const [name, value] of Object.entries(attributes ?? {})) {
    if (value !== undefined) {
      copied[name] = (Array.isArray(value) ? [...value] : value) as OtelAttributeValue
    }
  }
  return copied
}

/**
 * The span context a pi-telemetry context stands for, if it is one of this adapter's.
 * @param context - Any context.
 * @returns the span context, or undefined for a root, a no-op or another adapter's context
 */
function spanContextOf(context: TelemetryContext): SpanContext | undefined {
  return context instanceof OtelTelemetryContext ? trace.getSpanContext(context.otelContext) : undefined
}

/**
 * Links as OpenTelemetry takes them, leaving out targets that are not spans of this adapter.
 * @param links - The links.
 * @returns the links
 */
function otelLinks(links: readonly SpanLink[] | undefined): Link[] {
  return (links ?? []).flatMap((link) => {
    const target = spanContextOf(link.context)
    return target === undefined ? [] : [{ context: target, attributes: copyAttributes(link.attributes) }]
  })
}

/** The capabilities every context of one adapter shares. */
interface Shared {
  tracer: Tracer
  metrics: TelemetryMetrics
  propagation: TelemetryPropagation
}

/** A context: the root, an extracted parent, or (as `OtelTelemetrySpan`) a span. */
class OtelTelemetryContext implements TelemetryContext {
  readonly metrics: TelemetryMetrics
  readonly propagation: TelemetryPropagation

  constructor(
    readonly otelContext: OtelContext,
    protected readonly shared: Shared
  ) {
    this.metrics = shared.metrics
    this.propagation = shared.propagation
  }

  startSpan<T>(options: SpanOptions, callback: (span: TelemetrySpan) => T | Promise<T>): Promise<T> {
    const span = this.shared.tracer.startSpan(
      options.name,
      { attributes: copyAttributes(options.attributes), links: otelLinks(options.links) },
      this.otelContext
    )
    const recorded = new OtelTelemetrySpan(span, trace.setSpan(this.otelContext, span), this.shared)
    return recorded.run(callback)
  }
}

/** A span: recording until its callback settles, inert after. */
class OtelTelemetrySpan extends OtelTelemetryContext implements TelemetrySpan {
  private settled = false
  /** The last explicit status, applied when the span settles: OpenTelemetry cannot take an attribute back. */
  private explicit: SpanStatus | undefined

  constructor(
    private readonly span: OtelSpan,
    otelContext: OtelContext,
    shared: Shared
  ) {
    super(otelContext, shared)
  }

  /**
   * Runs the callback with this span, settling it when the callback's value or promise settles.
   * @param callback - The work.
   * @returns its result, or its rejection
   */
  async run<T>(callback: (span: TelemetrySpan) => T | Promise<T>): Promise<T> {
    try {
      const result = await callback(this)
      this.settle(this.explicit ?? { status: 'ok' })
      return result
    } catch (error) {
      this.settle(
        this.explicit ?? {
          status: 'error',
          ...(error instanceof Error ? { error: { name: error.name, message: error.message } } : {})
        }
      )
      throw error
    }
  }

  /**
   * Ends the span with its status: an error's name in `error.type`, its message in the status.
   * @param status - The status it ended with.
   */
  private settle(status: SpanStatus): void {
    if (this.settled) {
      return
    }
    this.settled = true
    if (status.status === 'ok') {
      this.span.setStatus({ code: SpanStatusCode.OK })
    } else {
      if (status.error !== undefined) {
        this.span.setAttribute(ERROR_TYPE_ATTRIBUTE, status.error.name)
      }
      this.span.setStatus({
        code: SpanStatusCode.ERROR,
        ...(status.error === undefined ? {} : { message: status.error.message })
      })
    }
    this.span.end()
  }

  override startSpan<T>(options: SpanOptions, callback: (span: TelemetrySpan) => T | Promise<T>): Promise<T> {
    if (!this.settled) {
      return super.startSpan(options, callback)
    }
    // A settled span starts nothing: the callback still runs, once, with an inert span.
    const inert = new OtelTelemetrySpan(this.span, this.otelContext, this.shared)
    inert.settled = true
    return inert.run(callback)
  }

  addLink(link: SpanLink): void {
    const target = spanContextOf(link.context)
    if (!this.settled && target !== undefined) {
      this.span.addLink({ context: target, attributes: copyAttributes(link.attributes) })
    }
  }

  addEvent(name: string, attributes?: SpanAttributes): void {
    if (!this.settled) {
      this.span.addEvent(name, copyAttributes(attributes))
    }
  }

  setAttributes(attributes: SpanAttributes): void {
    if (!this.settled) {
      this.span.setAttributes(copyAttributes(attributes))
    }
  }

  setStatus(status: SpanStatus): void {
    if (!this.settled) {
      this.explicit = status
    }
  }
}

/**
 * Metrics on OpenTelemetry instruments, one per name.
 * @param provider - The meter provider.
 * @returns the metrics capability
 */
function createMetrics(provider: MeterProvider): TelemetryMetrics {
  const meter = provider.getMeter(SCOPE)
  const instruments = new Map<string, unknown>()
  const once = <I>(key: string, make: () => I): I => {
    const known = instruments.get(key) as I | undefined
    if (known !== undefined) {
      return known
    }
    const made = make()
    instruments.set(key, made)
    return made
  }
  return {
    counter: (name, options) => {
      const instrument = once(`counter:${name}`, () => meter.createCounter(name, { ...options }))
      return { add: (value, attributes) => instrument.add(value, copyAttributes(attributes)) }
    },
    upDownCounter: (name, options) => {
      const instrument = once(`upDownCounter:${name}`, () => meter.createUpDownCounter(name, { ...options }))
      return { add: (value, attributes) => instrument.add(value, copyAttributes(attributes)) }
    },
    histogram: (name, options) => {
      const instrument = once(`histogram:${name}`, () =>
        meter.createHistogram(name, {
          ...(options?.description === undefined ? {} : { description: options.description }),
          ...(options?.unit === undefined ? {} : { unit: options.unit }),
          ...(options?.boundaries === undefined ? {} : { advice: { explicitBucketBoundaries: [...options.boundaries] } })
        })
      )
      return { record: (value, attributes) => instrument.record(value, copyAttributes(attributes)) }
    }
  }
}

/**
 * Propagation as W3C `traceparent` carriers.
 * @param shared - The adapter's capabilities, completed once this returns.
 * @returns the propagation capability
 */
function createPropagation(shared: () => Shared): TelemetryPropagation {
  return {
    inject: (context) => {
      const span = spanContextOf(context)
      if (span === undefined || !trace.isSpanContextValid(span)) {
        return undefined
      }
      return { traceparent: `00-${span.traceId}-${span.spanId}-${span.traceFlags.toString(16).padStart(2, '0')}` }
    },
    extract: (carrier: TelemetryCarrier | undefined) => {
      const match = TRACEPARENT.exec(carrier?.['traceparent'] ?? '')
      if (match === null) {
        return new OtelTelemetryContext(ROOT_CONTEXT, shared())
      }
      const [, traceId = '', spanId = '', flags = '00'] = match
      const parent: SpanContext = { traceId, spanId, traceFlags: Number.parseInt(flags, 16), isRemote: true }
      return trace.isSpanContextValid(parent)
        ? new OtelTelemetryContext(trace.setSpanContext(ROOT_CONTEXT, parent), shared())
        : new OtelTelemetryContext(ROOT_CONTEXT, shared())
    }
  }
}

/**
 * A run's telemetry over the given sinks.
 * @param sinks - The resource and where spans and metrics go.
 * @returns the telemetry
 */
export function createRunTelemetry(sinks: TelemetrySinks): RunTelemetry {
  const resource = resourceFromAttributes({ 'service.name': SERVICE_NAME, ...sinks.resource })
  const tracerProvider = new TracerProvider({ resource, spanProcessors: [sinks.spanProcessor] })
  const meterProvider = new MeterProvider({ resource, readers: sinks.metricReader === undefined ? [] : [sinks.metricReader] })
  const shared: Shared = {
    tracer: tracerProvider.getTracer(SCOPE),
    metrics: createMetrics(meterProvider),
    propagation: createPropagation(() => shared)
  }
  const context = new OtelTelemetryContext(ROOT_CONTEXT, shared)
  return {
    context,
    shutdown: async () => {
      await Promise.allSettled([tracerProvider.shutdown(), meterProvider.shutdown()])
    }
  }
}

/**
 * The request's telemetry as OTLP over HTTP (JSON): traces and metrics under the request's
 * endpoint, each header written out or read from the run's secrets by name.
 * @param telemetry - The request's `telemetry`.
 * @param runId - The run's id, kept as the resource's `j5.run`.
 * @returns the run's telemetry
 */
export function telemetryForRequest(telemetry: NonNullable<RunRequest['telemetry']>, runId: string): RunTelemetry {
  const headers = Object.fromEntries(
    Object.entries(telemetry.headers).map(([name, value]) => [
      name,
      typeof value === 'string' ? value : `${value.prefix}${process.env[value.fromSecret] ?? ''}`
    ])
  )
  const base = telemetry.endpoint.replace(/\/+$/u, '')
  const options = { headers, timeoutMillis: EXPORT_LIMIT_MILLISECONDS }
  return createRunTelemetry({
    resource: { [RUN_ATTRIBUTE]: runId, ...telemetry.resourceAttributes },
    spanProcessor: new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ ...options, url: `${base}/v1/traces` }) }),
    metricReader: new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({ ...options, url: `${base}/v1/metrics` }),
      exportTimeoutMillis: EXPORT_LIMIT_MILLISECONDS
    })
  })
}
